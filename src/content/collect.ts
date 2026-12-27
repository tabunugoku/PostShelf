import { bookmarkListIndex, isBookmarksPath, queryAllFirst, usesEngagementLayout } from '../shared/selectors';
import { t } from '../shared/strings';
import { addCollected, getSavedIds, onDataChanged, repairCollected } from '../shared/storage';
import { requestCache, requestFullTextBatch } from '../shared/cacheRequest';
import { getSettings, onSettingsChanged, recordPending, type Settings } from '../shared/settings';
import { closeAutoCollectDialog, openAutoCollectDialog } from './autocollectDialog';
import { xTheme } from './theme';
import { getCurrentAccount, subscribeAccount } from './account';
import { ensureContextValid } from './context';
import { extractTweet, tweetIdOf, type Extracted } from './snapshot';

export const isBookmarksPage = (path = location.pathname) => isBookmarksPath(path);

/** 今画面に表示されているポストだけを読む (自動スクロール・API 呼び出しはしない) */
export function collectVisible(root: ParentNode = document, manualImport = false): Extracted[] {
  const seen = new Map<string, Extracted>();
  const tweets = queryAllFirst(root, 'tweet');
  // メディア補完では順序が不要。手動取り込みでは新規分だけを並べ、保存日時補正用の位置は渡さない。
  const positions = manualImport && usesEngagementLayout(tweets.index) ? new Map<string, number>() : null;
  for (const a of tweets.els) {
    const ex = extractTweet(a);
    if (!ex) continue;
    if (positions) {
      const index = bookmarkListIndex(a, ex.tweetId);
      if (index !== undefined) positions.set(ex.tweetId, index);
    }
    seen.set(ex.tweetId, ex);
  }
  const entries = [...seen.values()];
  if (positions && positions.size === entries.length) {
    entries.sort((x, y) => positions.get(x.tweetId)! - positions.get(y.tweetId)!);
  }
  return entries;
}

/** 画面に出ているポストのうち、PostShelf に未保存のもの (どのフォルダにも入っていない = 保存済みに含まれない) */
export function unsavedItems(visible: Extracted[], savedIds: Set<string>): Extracted[] {
  return visible.filter((x) => !savedIds.has(x.tweetId));
}

let flashing = false; // 取り込み完了メッセージの表示中は件数表示で上書きしない
let refreshSequence = 0;

/** 保存済み ID は 30 秒まで使い回し、データの変更・アカウントの切り替えで捨てる。 */
export const SAVED_TTL_MS = 30_000;
type CollectSource = {
  savedIds(account: string): Promise<Set<string>>;
  manual(account: string, items: Extracted[]): Promise<number | 'pending'>;
  open(): Promise<void>;
};
let source: CollectSource | undefined;

/** 試用版の一覧と同意画面を選択中の登録に結び付ける。 */
export function setCollectSource(remote: CollectSource) {
  source = remote;
  dropSavedCache();
}

let savedCache: { account: string; at: number; ids: Promise<Set<string>> } | null = null;
export const dropSavedCache = (): void => void (savedCache = null);
async function cachedSavedIds(account: string): Promise<Set<string>> {
  const now = Date.now();
  if (savedCache && savedCache.account === account && now - savedCache.at < SAVED_TTL_MS) return savedCache.ids;
  const entry = { account, at: Infinity, ids: source ? source.savedIds(account) : getSavedIds(account) };
  savedCache = entry;
  // 読み込み中も共有する。変更で破棄した古い結果は、新しいキャッシュを上書きしない。
  entry.ids.then(
    () => { entry.at = Date.now(); },
    () => { if (savedCache === entry) savedCache = null; },
  );
  return entry.ids;
}

/** ボタンの表示を「未取り込み N 件」/「すべて取り込み済み」に更新する */
export async function refreshCollectButton(): Promise<void> {
  if (!ensureContextValid()) return;
  const sequence = ++refreshSequence;
  const btn = document.querySelector<HTMLButtonElement>('.postshelf-collect');
  if (!btn || flashing || isAutoPanelShown()) return;
  const account = getCurrentAccount();
  if (!account) {
    // アカウントを判定できないときは、どのアカウントのデータか分からないので取り込まない
    btn.textContent = t('collectNoAccount');
    btn.dataset.pending = '0';
    btn.disabled = true;
    btn.style.opacity = '.7';
    btn.style.cursor = 'default';
    btn.title = t('accountUnknown');
    return;
  }
  const visibleIds = new Set(queryAllFirst(document, 'tweet').els
    .map(tweetIdOf).filter((id): id is string => id !== null));
  const reading = cachedSavedIds(account.id);
  const entry = savedCache;
  const savedIds = await reading;
  if (!ensureContextValid()) return;
  // より後の更新と、待機中のキャッシュ破棄・取り込み完了表示を優先する。
  if (sequence !== refreshSequence || savedCache !== entry || flashing || isAutoPanelShown()) return;
  const n = [...visibleIds].filter((id) => !savedIds.has(id)).length;
  if (account.id !== getCurrentAccount()?.id) return;
  // manager の取り込み案内バナー用に、最後に観測した件数を残す (アカウントごと)
  if (!source) void recordPending(account.id, n).catch(() => {});
  btn.textContent = n > 0 ? t('collectPending', n) : t('collectAllDone');
  btn.dataset.pending = String(n);
  btn.disabled = n === 0;
  btn.style.opacity = n === 0 ? '.7' : '1';
  btn.style.cursor = n === 0 ? 'default' : 'pointer';
  btn.title = t('collectTitle');
}

/** ブックマーク一覧 (/i/history など。判定は selectors.ts) 上に収集ボタンを出す。ユーザーが押したときだけ取り込む。 */
export function ensureCollectButton(): void {
  if (!ensureContextValid()) return;
  const existing = document.querySelector('.postshelf-collect');
  if (!isBookmarksPage()) {
    document.querySelector('.postshelf-autocollect')?.remove();
    closeAutoCollectDialog(); // ブックマーク以外のページに移ったら、開いたままの確認ダイアログも閉じる
    return existing?.remove();
  }
  if (existing) return;
  const btn = document.createElement('button');
  btn.className = 'postshelf-collect';
  btn.type = 'button';
  btn.textContent = t('collectTitle');
  // 画面右下に固定。配色は X のテーマ (ライト/ダーク/ダーク青) に合わせる
  const th = xTheme();
  btn.style.cssText = `position:fixed;right:16px;bottom:16px;z-index:2147483646;min-height:36px;padding:6px 14px;border-radius:18px;border:.5px solid ${th.border};background:${th.bg};color:${th.fg};color-scheme:${th.scheme};font:14px/1.4 system-ui,sans-serif;box-shadow:0 4px 16px rgba(0,0,0,.25);cursor:pointer`;
  btn.addEventListener('click', async event => {
    if (source && !event.isTrusted) return;
    const account = getCurrentAccount();
    if (!account) return; // アカウント不明のときは何もしない (ボタンも無効)
    flashing = true;
    let message: string;
    try {
      const items = collectVisible(document, true);
      if (source) {
        const count = await source.manual(account.id, items);
        message = count === 'pending' ? t('serverPending') : t('collectDone', count);
      } else {
        // 今回新しく保存されるものを求めるため、保存の前に保存済みの ID を読む
        const savedBefore = await getSavedIds(account.id);
        const n = await addCollected(items, Date.now(), account.id);
        const prior = items.filter((x) => savedBefore.has(x.tweetId));
        const repaired = await repairCollected(prior, account.id).catch(() => []);
        const fresh = items.filter((x) => !savedBefore.has(x.tweetId));
        // 押した時点の保存なので、たたまれたポストの全文 (上限 30 件は requestFullTextBatch) と画像のキャッシュも頼む
        requestFullTextBatch(account.id, fresh.filter((x) => x.snapshot.truncated).map((x) => x.tweetId).concat(repaired));
        fresh.forEach((x) => requestCache(x.tweetId, account.id));
        message = t('collectDone', n);
      }
    } catch {
      message = t('errorStorage');
    }
    dropSavedCache();
    btn.textContent = message;
    setTimeout(() => {
      flashing = false;
      void refreshCollectButton().catch(() => {});
    }, 3000);
  });
  document.body.append(btn);
  // 「いま見えている分だけ取り込む」(上のボタン) と「自動で取り込む…」の 2 つの選択。後者は、x.com の上の確認ダイアログで同意したときだけ動く
  document.querySelector('.postshelf-autocollect')?.remove();
  const auto = document.createElement('button');
  auto.className = 'postshelf-autocollect';
  auto.type = 'button';
  auto.textContent = t('acBtnAuto');
  auto.title = t('acBtnAutoTitle');
  auto.style.cssText = `position:fixed;right:16px;bottom:60px;z-index:2147483646;min-height:36px;padding:6px 14px;border-radius:18px;border:.5px solid ${th.border};background:${th.bg};color:${th.fg};color-scheme:${th.scheme};font:14px/1.4 system-ui,sans-serif;box-shadow:0 4px 16px rgba(0,0,0,.25);cursor:pointer;display:none`;
  auto.addEventListener('click', event => {
    if (source && !event.isTrusted) return;
    void (source ? source.open() : openAutoCollectDialog()).catch(() => {});
  });
  document.body.append(auto);
  void refreshCollectButton().catch(() => {});
  void refreshAutoButton().catch(() => {});
}

/** 設定「自動取り込みを使う」がオフなら、開始のボタンを出さない */
export async function refreshAutoButton(loaded?: Settings): Promise<void> {
  if (!ensureContextValid()) return;
  const auto = document.querySelector<HTMLElement>('.postshelf-autocollect');
  if (!auto) return;
  const settings = loaded ?? await getSettings();
  const on = settings.autoCollect.enabled && !!getCurrentAccount();
  auto.style.display = on ? '' : 'none';
}

let timer: ReturnType<typeof setTimeout> | undefined;
/** DOM の変化 (スクロールで増えたポスト) に合わせて件数を更新する。連続変化は 300ms にまとめる */
export function scheduleCollectRefresh(): void {
  if (!ensureContextValid()) {
    clearTimeout(timer);
    timer = undefined;
    return;
  }
  // ブックマーク一覧以外では、取り込みボタンが残っていないかぎり、毎回の変化で何も探さない
  if (!isBookmarksPage() && !document.querySelector('.postshelf-collect')) {
    clearTimeout(timer);
    timer = undefined;
    return;
  }
  ensureCollectButton();
  clearTimeout(timer);
  if (!document.querySelector('.postshelf-collect')) {
    timer = undefined;
    return;
  }
  timer = setTimeout(() => void refreshCollectButton().catch(() => {}), 300);
}

/** 拡張のコンテキスト無効化時に、取り込みボタンと待機中のタイマーを片付ける */
export function cleanupCollectUi(): void {
  clearTimeout(timer);
  timer = undefined;
  document.querySelector('.postshelf-collect')?.remove();
  document.querySelector('.postshelf-autocollect')?.remove();
  closeAutoCollectDialog();
}

/** 自動取り込みの進捗パネルが出ている間は、取り込みボタンが隠れているので、件数を数え直さない */
export const isAutoPanelShown = (): boolean => document.documentElement.hasAttribute('data-postshelf-panel');

export const watchCollectData = (): (() => void) => {
  const offs = [
    source ? () => {} : onDataChanged(() => {
      dropSavedCache();
      void refreshCollectButton().catch(() => {});
    }, 'ignore'),
    subscribeAccount(() => {
      dropSavedCache();
      void refreshCollectButton().catch(() => {});
      void refreshAutoButton().catch(() => {});
    }),
    onSettingsChanged((settings) => void refreshAutoButton(settings).catch(() => {})),
  ];
  return () => offs.forEach((o) => o());
};

/**
 * SPA 遷移 (pushState) で URL だけが変わり DOM の変化が少ない場合でも、ボタンを出し入れできるようにパスの変化を見張る。
 * content script は isolated world なので history.pushState を差し替えられない。軽い比較 (500ms ごと) と popstate で拾う。
 */
/** パスが変わったときに呼ばれる (自動取り込みが、ブックマークのタブに移ったあとで待っているコマンドを拾うのに使う) */
export const pathListeners = new Set<() => void>();

export function watchPath(intervalMs = 500): () => void {
  let last = location.pathname;
  const check = () => {
    if (!ensureContextValid()) return;
    if (location.pathname === last) return;
    last = location.pathname;
    ensureCollectButton();
    scheduleCollectRefresh();
    pathListeners.forEach((l) => l());
  };
  let id: ReturnType<typeof setInterval> | undefined;
  const start = () => {
    if (id === undefined) id = setInterval(check, intervalMs);
  };
  const stop = () => {
    clearInterval(id);
    id = undefined;
  };
  // 裏のタブでは見張りを止め、見えるようになったときに即時に確かめて再開する
  const onVisibility = () => {
    if (document.visibilityState === 'hidden') return stop();
    check();
    start();
  };
  if (document.visibilityState !== 'hidden') start();
  document.addEventListener('visibilitychange', onVisibility);
  window.addEventListener('popstate', check);
  return () => {
    stop();
    document.removeEventListener('visibilitychange', onVisibility);
    window.removeEventListener('popstate', check);
  };
}
