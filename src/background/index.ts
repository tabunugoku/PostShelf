import { applyActionMode, openManager } from '../shared/panel';
import { getSettings, onSettingsChanged, type ActionMode } from '../shared/settings';
import { afterPostsRemoved, cachePostById } from '../shared/cacheops';
import { runStorageMigration, setLocalMigrationRunner } from '../shared/storage';
import { AUTO_CAP, FullTextQueue, MANUAL_CAP, cleanupAtStartup, cleanupLegacyTabs, manualItems } from './fulltext';
import { McpBridge } from './mcpbridge';
import { isTrustedControlSender } from './mcpsender';
import { handleStorageOp, isTrustedStorageSender } from './storageOps';
import { overlayGrant } from './overlay';
import { readMessages } from '../shared/strings';

// AI エージェント連携 (MCP、v86)。設定がオンで権限があるときだけ、ホストへ接続する (src/background/mcpbridge.ts)
const mcpBridge = new McpBridge();
const startMcpBridge = () => {
  void mcpBridge.start().catch(() => {});
};

// 長いポストの全文の取得 (v24)。保存した時点で、たたまれたポストのページを裏のタブで開いて読む (src/background/fulltext.ts)
const fullText = new FullTextQueue();
const migrateStorage = () => {
  void runStorageMigration().catch((error) => console.error(error));
};
// service worker 自身の ensureMigrated から再試行するときは、Promise を直接返して失敗も即座に伝える
setLocalMigrationRunner(() => runStorageMigration());
migrateStorage();
// 前回の閉じ忘れのタブを閉じる。終わる前に新しい取得が始まると、古い running の記録の更新が新しい状態を上書きするので、
// 取得・停止の依頼はこの完了を待ってから処理する (失敗しても受け付けは止めない)
const startupCleanup = cleanupAtStartup().catch(() => {});

// ツールバーアイコンの動作 (popup / サイドパネル) は再起動で失われるので、service worker の起動ごとに反映する
let lastActionMode: ActionMode | undefined;
/** 反映を依頼した値を記録する。API の完了待ちの間も、同じ設定通知では呼び直さない。 */
const applyMode = (mode: ActionMode): Promise<void> => {
  lastActionMode = mode;
  return applyActionMode(mode).catch((error) => {
    if (lastActionMode === mode) lastActionMode = undefined;
    throw error;
  });
};
// 読み出しと反映の途中に届いた起動イベント (コールド起動時の onInstalled / onStartup など) は、同じ処理を共有して重ねない。
// 終わったあとの起動イベントは、同じ値でも必ず反映し直す (通知を経ずに変わった保存値や、ブラウザ側で失われた状態に備える)
let applying: Promise<void> | undefined;
const apply = () => {
  applying ??= getSettings()
    .then((s) => applyMode(s.actionMode))
    .catch(() => {})
    .finally(() => {
      applying = undefined;
    });
};
apply();

const installHandlers = [
  apply,
  migrateStorage,
  // 旧版の裏のタブの記録は更新時だけ片付ける。
  (details: chrome.runtime.InstalledDetails) => {
    if (details.reason === 'update') void cleanupLegacyTabs().catch(() => {});
  },
  startMcpBridge,
];
for (const handler of installHandlers) chrome.runtime.onInstalled.addListener(handler);

/** ベータの保存先確認中に届いたインストール通知を同じ順で処理する。 */
export function installed(details: chrome.runtime.InstalledDetails) {
  for (const handler of installHandlers) handler(details);
}

onSettingsChanged((s) => {
  if (s.actionMode !== lastActionMode) void applyMode(s.actionMode);
  // 実行中に「長いポストの全文を取得する」をオフにされたら、即座にキューを止める
  if (!s.fullText && fullText.busy) void fullText.stop('user').catch(() => {});
});
// 接続の開始は、起動・インストール・ブラウザの起動のたびに試す。設定の変更は、mcpBridge が自分で購読する
startMcpBridge();
/** 起動通知はブラウザ内保存を選択しているときだけ処理する。 */
export function startup() {
  apply();
  startMcpBridge();
}
chrome.runtime.onStartup?.addListener(startup);

/** 全文の取得の依頼 (設定がオフなら、キューが何もしない)。save: 保存した 1 件 / auto: 自動取り込みで取り込んだ分 (最大 30 件) / manual: 設定の「いま取得する」(最大 50 件) */
function requestFullText(
  accountId: string,
  msg: { tweetId?: unknown; kind?: unknown; ids?: unknown; scan?: unknown },
): void {
  if (typeof msg.tweetId === 'string') {
    void fullText.enqueue([{ accountId, tweetId: msg.tweetId }], 'save').catch(() => {});
  } else if (msg.kind === 'auto' && Array.isArray(msg.ids)) {
    const ids = (msg.ids as unknown[]).filter((x): x is string => typeof x === 'string');
    // scan: 引き継いだ取り込み。ID が足りないので、保存してある truncated のポスト (手動と同じ関数) から作り足す
    const build = msg.scan === true
      ? manualItems(accountId, AUTO_CAP).then((stored) => [...new Set([...ids, ...stored.map((i) => i.tweetId)])])
      : Promise.resolve(ids);
    void build
      .then((all) => fullText.enqueue(all.slice(0, AUTO_CAP).map((tweetId) => ({ accountId, tweetId })), 'auto'))
      .catch(() => {});
  } else if (msg.kind === 'manual') {
    void manualItems(accountId, MANUAL_CAP).then((items) => fullText.enqueue(items, 'manual')).catch(() => {});
  }
}

/** 管理画面から来る AI エージェント連携の制御メッセージ */
const MCP_CONTROL_TYPES: readonly unknown[] = ['mcpStatus', 'mcpConnect', 'mcpDisconnect', 'mcpRotateToken'];

let trustedPages: { pageUrls: string[]; selfOrigin: string } | undefined;
/** 制御メッセージを受けてよいページの URL と自分のオリジン。拡張の ID は実行中に変わらないので、最初の 1 回だけ求める */
function controlPages(): { pageUrls: string[]; selfOrigin: string } {
  trustedPages ??= {
    pageUrls: [chrome.runtime.getURL('manager.html'), chrome.runtime.getURL('sidepanel.html')],
    selfOrigin: chrome.runtime.getURL('').replace(/\/$/, ''),
  };
  return trustedPages;
}

/** 管理画面の接続の制御。結果には、今の接続の状態 (トークンを含む) を付けて返す */
async function handleMcpControl(type: string, force: boolean): Promise<Record<string, unknown>> {
  // force は、管理画面の「つなぎ直す」の明示クリックだけが付ける (既定は、つながっていれば何もしない)
  if (type === 'mcpConnect') await mcpBridge.connect(force);
  else if (type === 'mcpDisconnect') await mcpBridge.disconnect();
  const ok = type === 'mcpRotateToken' ? await mcpBridge.rotateToken() : true;
  return { ok, status: mcpBridge.getStatus() };
}

// x.com のポップオーバーからの「サイドパネルで開く」。content script からは直接開けないので、ユーザー操作の直後にここで開く
/** ベータ版の起動中に届いた要求も同じ検証を通す。 */
export function handleMessage(...args: Parameters<Parameters<typeof chrome.runtime.onMessage.addListener>[0]>) {
  const [msg, sender, sendResponse] = args;
  if (msg?.type === 'languageMessages' && isTrustedStorageSender(sender, chrome.runtime.id)) {
    void readMessages(msg.language).then(sendResponse, () => sendResponse(null));
    return true;
  }
  if (msg?.type === 'overlayGrant') {
    sendResponse(overlayGrant(sender, msg.key));
    return;
  }
  // 管理画面の AI エージェント連携の節から (mcpStatus / mcpConnect / mcpDisconnect / mcpRotateToken)。非同期に応答する
  const mcpType = msg?.type;
  if (MCP_CONTROL_TYPES.includes(mcpType)) {
    // 管理画面とサイドパネルからだけ受ける。それ以外には、トークンも接続の状態も返さない (src/background/mcpsender.ts)
    const { pageUrls, selfOrigin } = controlPages();
    if (!isTrustedControlSender(sender, chrome.runtime.id, pageUrls, selfOrigin)) {
      sendResponse({ ok: false, error: 'forbidden' });
      return false;
    }
    const run = mcpType === 'mcpStatus'
      ? Promise.resolve({ ok: true, status: mcpBridge.getStatus() })
      : handleMcpControl(mcpType, msg?.force === true);
    void run.then(sendResponse, (error: unknown) => sendResponse({ ok: false, error: String(error) }));
    return true;
  }
  // x.com / twitter.com の content script からの保存書き込みを、service worker の同じ排他キューで代理実行する
  if (msg?.type === 'storageOp') {
    if (!isTrustedStorageSender(sender, chrome.runtime.id)) {
      sendResponse({ ok: false, message: 'forbidden' });
      return false;
    }
    void handleStorageOp(msg.op, msg.payload).then(
      sendResponse,
      (error: unknown) => sendResponse({ ok: false, message: String(error) }),
    );
    return true;
  }
  if (msg?.type === 'migrateStorage') migrateStorage();
  // 画像のキャッシュ (オフなら何もしない) と、保存から外したポストの画像の掃除
  if (msg?.type === 'cacheImages' && typeof msg.tweetId === 'string' && typeof msg.accountId === 'string') void cachePostById(msg.tweetId, msg.accountId).catch(() => {});
  if (msg?.type === 'pruneCache') void afterPostsRemoved().catch(() => {});
  if (msg?.type === 'fetchFullText' && typeof msg.accountId === 'string') {
    void startupCleanup.then(() => requestFullText(msg.accountId, msg));
  }
  if (msg?.type === 'stopFullText') void startupCleanup.then(() => fullText.stop('user')).catch(() => {});
  // x.com の進捗パネルの「管理画面を開く」: 管理画面を開く (開いていればそれを前面に出す)
  if (msg?.type === 'openManager') void openManager(msg.hash === '#triage' ? '#triage' : '', true); // 開く先は、決まったものだけ (仕分けモード)
  if (msg?.type === 'openSidePanel' && sender.tab?.id !== undefined && chrome.sidePanel?.open) {
    void chrome.sidePanel.open({ tabId: sender.tab.id }).catch(() => {});
  }
}
chrome.runtime.onMessage.addListener(handleMessage);
