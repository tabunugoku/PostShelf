import type { SortKey } from './query';
import { displayLanguage, type DisplayLanguage } from './strings';
import { ALL_FOLDER_ID, INBOX_ID } from './models';
import { isValidMcpProfileId, MCP_DEFAULT_PORT, MCP_MAX_PORT, MCP_MIN_PORT } from './mcpprotocol';

/** 設定ストア。chrome.storage.local の別キー (`settings`)。storage.ts と同様、直接 chrome.storage を触るのはここだけ。 */
export interface Settings {
  showXSidebar: boolean;
  language: DisplayLanguage;
  /** フォルダ保存に合わせて X 本来のブックマークも付ける/外す (既定オフ) */
  syncNative: boolean;
  /** x.com の標準ブックマークボタンの扱い。separate: 横に PostShelf のボタンを足す / replace: 標準ボタンのクリックを PostShelf のフォルダ選択に差し替える */
  buttonMode: ButtonMode;
  /** ツールバーアイコンのクリック時の動作。popup: ポップアップ / sidepanel: サイドパネルを開く */
  actionMode: ActionMode;
  /** サイドパネルの「タブで開く」には適用しない */
  managerMode: 'tab' | 'window';
  managerBounds?: Pick<chrome.windows.Window, 'left' | 'top' | 'width' | 'height'>;
  /** manager の表示状態 (最後に開いたビュー / 表示形式 / 並べ替え)。chrome.storage.local に保存 (localStorage は使わない) */
  lastFolderId: string;
  viewMode: ViewMode;
  sortKey: SortKey;
  /** 手動で選んだ表示アカウントの ID。'' = 選んでいない (最後に x.com で読み取ったアカウントを使う) */
  viewAccount: string;
  /** 画像のキャッシュ (v11)。初期値はオフ */
  imageCache: ImageCacheSettings;
  /** ブックマークの自動取り込み (v15)。ユーザーが確認ダイアログで同意して始めたときだけ動く */
  autoCollect: AutoCollectSettings;
  /**
   * 長いポストの全文を取得する (v24)。既定はオン。保存した時点で、たたまれたポストのページを裏のタブで開いて読む
   * (間隔・上限あり。AGENTS.md の「守ること」の例外)。オフのときは、たたまれた分だけを保存する。保存データに無くても、オンとして扱う
   */
  fullText: boolean;
  fullTextSpeed: 'slow' | 'standard';
  fullTextTabs: 1 | 2 | 3 | 4 | 5;
  /** 仕分けで複数のフォルダを選び、Enter で確定する (省略時はオフ) */
  triageMulti?: boolean;
  triageKeyMode?: 'auto' | 'manual';
  /** 数字キー 1〜9 の手動の対象。フォルダが無くなっても、その番号は空きのままにして、後ろを詰めない */
  triageKeyFolders?: string[];
  /** たたんでいる親フォルダの ID。端末ごとの設定 */
  folderTreeCollapsed?: string[];
  /** 親・祖先のフォルダにも表示する。端末ごとの表示設定で、保存済みの所属は変えない */
  showInAncestors: boolean;
  /** タブの管理画面のサイドバーの幅 (px)。端末ごとの設定 */
  sidebarWidth?: number;
  /** x.com の保存ポップオーバーの「最近使った」フォルダ (v28)。最大 RECENT_FOLDERS 件、新しい順。無い・不正な値は空として扱う */
  recentFolderIds?: string[];
  /** 新しいバージョンを確かめる (v73)。既定はオフ。オンのときだけ GitHub の決まった URL を読む (AGENTS.md の「守ること」の例外) */
  updateCheck: boolean;
  /** AI エージェント連携 (MCP、v86)。既定はオフ。オンにすると、任意の権限 nativeMessaging を求めて、ホストを起動する */
  mcpBridge: boolean;
  /** AI エージェントに、フォルダの作成と、ポストのフォルダ分けを許す (v86)。既定はオフ。ホストの判定とは別に、拡張側でも検査する */
  mcpAllowWrite: boolean;
  /** フォルダ分けとは独立してアーカイブと解除を許す (v90)。既定はオフ */
  mcpAllowArchive: boolean;
  /** Tailscale (tailnet) の IP でも待ち受ける (v86)。既定はオフ。オフのときは 127.0.0.1 だけ */
  mcpTailscale: boolean;
  /** MCP HTTP サーバーのポート (v86)。MCP_MIN_PORT..MCP_MAX_PORT の整数。不正な値は既定に戻す */
  mcpPort: number;
}

/** 不正・重複・組み込みの ID は空き ("") にする。後ろの番号は詰めない。最大 9 枠 */
export function normalizeTriageKeyFolders(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  return raw.slice(0,9).map(id => {
    if (typeof id !== 'string' || !id || id === INBOX_ID || id === ALL_FOLDER_ID || seen.has(id)) return '';
    seen.add(id);
    return id;
  });
}

export const RECENT_FOLDERS = 3;

/** 「最近使った」を更新する: used を先頭へ入れ直す (重複なし。「未分類」と「すべて」は入れない。最大 RECENT_FOLDERS 件) */
export function pushRecentFolders(list: readonly string[], used: readonly string[]): string[] {
  const skip = new Set([INBOX_ID, ALL_FOLDER_ID]);
  const next = [...used.filter((id) => !skip.has(id)), ...list];
  return [...new Set(next)].slice(0, RECENT_FOLDERS);
}

export type CollectSpeed = 'slow' | 'normal';
/** 1 回の上限 (件)。0 = 止めない。通常の選択肢は 300 / 100 / 0 で、開発者用の裏モードでは 1〜CAP_MAX の整数も入る */
export type CollectCap = number;

/** 1 回の上限の最大 (件) */
export const CAP_MAX = 100000;

/** 上限の検証。0 (止めない) と 1〜CAP_MAX の整数はそのまま。それ以外 (非数・負・小数・巨大) は既定の 300 に戻す */
export function normalizeCap(v: unknown): CollectCap {
  return typeof v === 'number' && Number.isInteger(v) && v >= 0 && v <= CAP_MAX ? v : 300;
}

export interface AutoCollectSettings {
  /** 「自動取り込みを使う」。オフなら、案内も開始ボタンも出さない (既定はオン。ただし自動では始まらない) */
  enabled: boolean;
  speed: CollectSpeed;
  cap: CollectCap;
  /** 開始前の 3 秒カウントダウンを行う (既定はオン。オフにすると同意後すぐに始める) */
  countdown: boolean;
  /** アカウントごとの案内の記録。dismissed = 「このアカウントでは表示しない」/ done = 取り込みが終わった */
  offers: Record<string, 'dismissed' | 'done'>;
}

export const DEFAULT_AUTO_COLLECT: AutoCollectSettings = {
  enabled: true,
  speed: 'slow',
  cap: 300,
  countdown: true,
  offers: {},
};

function normalizeAutoCollect(raw: unknown): AutoCollectSettings {
  const r = (raw && typeof raw === 'object' ? raw : {}) as Partial<AutoCollectSettings>;
  const offers: AutoCollectSettings['offers'] = {};
  if (r.offers && typeof r.offers === 'object') {
    for (const [id, v] of Object.entries(r.offers)) if (v === 'dismissed' || v === 'done') offers[id] = v;
  }
  return {
    enabled: r.enabled !== false,
    speed: r.speed === 'normal' ? 'normal' : 'slow',
    cap: normalizeCap(r.cap),
    countdown: r.countdown !== false,
    offers,
  };
}

export type CacheBackend = 'idb' | 'dir';

export interface ImageCacheSettings {
  enabled: boolean;
  /** idb: ブラウザの中 (IndexedDB) / dir: 自分で選んだフォルダ */
  backend: CacheBackend;
  /** 最大容量 (バイト) */
  maxBytes: number;
  /** 保存する画質: large = 標準 / orig = 元のサイズ */
  quality: 'large' | 'orig';
  /** 容量がいっぱいのとき: evict = 古いポストの画像から消す / stop = 新しい画像を保存しない */
  onFull: 'evict' | 'stop';
}

export const MB = 1024 * 1024;
export const GB = 1024 * MB;
/** 選べる最大容量 (指定 = 任意の MB。最小 100 MB) */
export const CACHE_SIZE_CHOICES = [500 * MB, 1 * GB, 2 * GB, 5 * GB, 10 * GB] as const;
export const CACHE_MIN_BYTES = 100 * MB;

export const DEFAULT_IMAGE_CACHE: ImageCacheSettings = { enabled: false, backend: 'idb', maxBytes: 1 * GB, quality: 'large', onFull: 'evict' };

function normalizeImageCache(raw: unknown): ImageCacheSettings {
  const r = (raw && typeof raw === 'object' ? raw : {}) as Partial<ImageCacheSettings>;
  const d = DEFAULT_IMAGE_CACHE;
  return {
    enabled: r.enabled === true,
    backend: r.backend === 'dir' ? 'dir' : d.backend,
    maxBytes: typeof r.maxBytes === 'number' && Number.isFinite(r.maxBytes) && r.maxBytes >= CACHE_MIN_BYTES ? Math.floor(r.maxBytes) : d.maxBytes,
    quality: r.quality === 'orig' ? 'orig' : d.quality,
    onFull: r.onFull === 'stop' ? 'stop' : d.onFull,
  };
}

export type ViewMode = 'post' | 'list' | 'grid';

export type ActionMode = 'popup' | 'sidepanel';

export type ButtonMode = 'separate' | 'replace';

export const DEFAULT_SIDEBAR_WIDTH = 240;

export const DEFAULT_SETTINGS: Settings = { showXSidebar: false, language: 'auto', syncNative: false, buttonMode: 'separate', actionMode: 'popup', managerMode: 'tab', lastFolderId: 'all', viewMode: 'post', sortKey: 'savedDesc', viewAccount: '', imageCache: DEFAULT_IMAGE_CACHE, autoCollect: DEFAULT_AUTO_COLLECT, fullText: true, fullTextSpeed: 'slow', fullTextTabs: 1, triageMulti: false, triageKeyMode: 'auto', triageKeyFolders: [], folderTreeCollapsed: [], showInAncestors: true, sidebarWidth: DEFAULT_SIDEBAR_WIDTH, recentFolderIds: [], updateCheck: false, mcpBridge: false, mcpAllowWrite: false, mcpAllowArchive: false, mcpTailscale: false, mcpPort: MCP_DEFAULT_PORT };

export interface FullTextPlan { gapMinMs: number; gapMaxMs: number; tabs: 1 | 2 | 3 | 4 | 5 }
/** 「ゆっくり」は、保存されたタブ数にかかわらず従来の間隔・1 タブを使う。 */
export function fullTextPlan(s: Pick<Settings, 'fullTextSpeed' | 'fullTextTabs'>): FullTextPlan {
  return s.fullTextSpeed === 'standard'
    ? { gapMinMs: 2000, gapMaxMs: 5000, tabs: s.fullTextTabs }
    : { gapMinMs: 4000, gapMaxMs: 8000, tabs: 1 };
}

const KEY = 'settings';

/** 保存値を既定値と合わせ、不正な項目を補正する。 */
function normalizeSettings(raw: unknown): Settings {
  const stored = (raw ?? {}) as Partial<Settings>;
  const merged = { ...DEFAULT_SETTINGS, ...stored };
  merged.showXSidebar = stored.showXSidebar === true;
  merged.language = displayLanguage(stored.language);
  if (merged.buttonMode !== 'replace') merged.buttonMode = 'separate'; // 不正値は既定に戻す
  if (merged.managerMode !== 'window') merged.managerMode = 'tab';
  if (merged.actionMode !== 'sidepanel') merged.actionMode = 'popup';
  if (!['post', 'list', 'grid'].includes(merged.viewMode)) merged.viewMode = 'post';
  if (!['savedDesc', 'savedAsc', 'postedDesc', 'postedAsc'].includes(merged.sortKey)) merged.sortKey = 'savedDesc';
  if (typeof merged.lastFolderId !== 'string') merged.lastFolderId = 'all';
  if (typeof merged.viewAccount !== 'string') merged.viewAccount = '';
  merged.imageCache = normalizeImageCache(stored.imageCache);
  merged.autoCollect = normalizeAutoCollect(stored.autoCollect);
  merged.fullText = stored.fullText !== false; // 省略できる項目: 無ければオン
  merged.fullTextSpeed = stored.fullTextSpeed === 'standard' ? 'standard' : 'slow';
  merged.fullTextTabs = stored.fullTextTabs === 2 || stored.fullTextTabs === 3 || stored.fullTextTabs === 4 || stored.fullTextTabs === 5
    ? stored.fullTextTabs
    : 1;
  merged.triageMulti = stored.triageMulti === true;
  merged.triageKeyMode = stored.triageKeyMode === 'manual' ? 'manual' : 'auto';
  merged.triageKeyFolders = normalizeTriageKeyFolders(stored.triageKeyFolders);
  merged.folderTreeCollapsed = Array.isArray(stored.folderTreeCollapsed)
    ? [...new Set(stored.folderTreeCollapsed.filter((id): id is string => typeof id === 'string'))]
    : [];
  merged.showInAncestors = stored.showInAncestors !== false;
  const width = stored.sidebarWidth;
  merged.sidebarWidth = typeof width === 'number' && Number.isFinite(width) && width >= 180 ? Math.round(width) : DEFAULT_SIDEBAR_WIDTH;
  merged.recentFolderIds = Array.isArray(stored.recentFolderIds)
    ? [...new Set(stored.recentFolderIds.filter((x): x is string => typeof x === 'string'))].slice(0, RECENT_FOLDERS)
    : [];
  merged.updateCheck = stored.updateCheck === true;
  merged.mcpBridge = stored.mcpBridge === true;
  merged.mcpAllowWrite = stored.mcpAllowWrite === true;
  merged.mcpAllowArchive = stored.mcpAllowArchive === true;
  merged.mcpTailscale = stored.mcpTailscale === true;
  // 整数で範囲内のポートだけ使う。それ以外は既定に戻す
  const port = stored.mcpPort;
  const validPort = typeof port === 'number' && Number.isInteger(port) && port >= MCP_MIN_PORT && port <= MCP_MAX_PORT;
  merged.mcpPort = validPort ? port : MCP_DEFAULT_PORT;
  return merged;
}

/**
 * AI エージェント連携 (MCP) の 5 項目は、`settings` とは別の `mcpSettings` キーにも保存する。
 * 別の文脈 (x.com の content script など) が古い `settings` を丸ごと書いても、MCP 設定が巻き戻らないようにするため。
 * `mcpSettings` があれば、その値を正とする。旧版の 4 項目だけは `settings` からも引き継ぐ。
 */
const MCP_KEY = 'mcpSettings';
const MCP_FIELDS = ['mcpBridge', 'mcpAllowWrite', 'mcpAllowArchive', 'mcpTailscale', 'mcpPort'] as const;

/** MCP の 5 項目だけを取り出す (mcpSettings に保存する形) */
function pickMcp(s: Partial<Settings>): Partial<Settings> {
  const out: Partial<Settings> = {};
  for (const field of MCP_FIELDS) {
    if (s[field] !== undefined) (out as Record<string, unknown>)[field] = s[field];
  }
  return out;
}

/** 保存済みの設定を読み、欠けた項目と不正値を補正する。MCP の 5 項目は mcpSettings を優先する。 */
export async function getSettings(): Promise<Settings> {
  const res = await chrome.storage.local.get([KEY, MCP_KEY]);
  const mcp = res[MCP_KEY];
  const stored = (res[KEY] ?? {}) as Partial<Settings>;
  const authoritative = mcp && typeof mcp === 'object' ? pickMcp(mcp as Partial<Settings>) : {};
  // 旧版にはアーカイブ許可がないため、正本に値がないときは古い settings から許可しない。
  return normalizeSettings({ ...stored, mcpAllowArchive: false, ...authoritative });
}

type StorageEvents = typeof chrome.storage.onChanged;

/** 設定の変更の購読者と、それらが共有する 1 本の storage.onChanged のリスナー */
interface SettingsChannel {
  events: StorageEvents;
  subscribers: Set<{ cb: (s: Settings) => void }>;
  listener: (changes: Record<string, unknown>, area: string) => void;
}
/** storage.onChanged ごとの窓口。chrome が A → B → A と入れ替わっても、A のリスナーを二重に付けない */
const settingsChannels = new WeakMap<StorageEvents, SettingsChannel>();

/** chrome.storage.onChanged ごとに 1 つの購読の窓口を作る (テストなどで chrome が入れ替わったら、別の窓口を使う) */
function settingsChannelOf(events: StorageEvents): SettingsChannel {
  const existing = settingsChannels.get(events);
  if (existing) return existing;
  const subscribers: SettingsChannel['subscribers'] = new Set();
  const listener = (changes: Record<string, unknown>, area: string) => {
    if (area !== 'local' || !(KEY in changes || MCP_KEY in changes)) return;
    // 通知の時点の購読者に配る。1 回の変更につき読み出しは 1 回だけにし、全員に同じ値を渡す
    const targets = [...subscribers];
    // 読み出しに失敗しても、未処理の拒否を残さず、次の変更で追いつく
    void getSettings()
      .then((s) => {
        for (const target of targets) {
          // 1 人の購読者の失敗 (async の拒否を含む) で、ほかの購読者への通知を止めず、未処理の拒否も残さない
          try {
            const result = target.cb(s) as unknown;
            if (result instanceof Promise) result.catch(() => undefined);
          } catch {
            // 上と同じく、握りつぶして次の購読者へ進む
          }
        }
      })
      .catch(() => undefined);
  };
  const channel = { events, subscribers, listener };
  settingsChannels.set(events, channel);
  return channel;
}

/** 設定が変わったら呼ばれる (別タブ・manager からの変更も拾う)。`settings` と `mcpSettings` のどちらでも通知する。解除関数を返す */
export function onSettingsChanged(cb: (s: Settings) => void): () => void {
  const events = chrome.storage.onChanged;
  if (!events) return () => {};
  const channel = settingsChannelOf(events);
  const entry = { cb };
  // 最初の購読者でリスナーを付け、最後の購読者が抜けたら外す
  if (channel.subscribers.size === 0) events.addListener(channel.listener as never);
  channel.subscribers.add(entry);
  return () => {
    if (!channel.subscribers.delete(entry)) return;
    if (channel.subscribers.size === 0) channel.events.removeListener(channel.listener as never);
  };
}

// 読み出し → 書き込みの途中で別の更新が入って、片方の変更が消えないよう、更新は 1 つずつ順に行う
let queue: Promise<unknown> = Promise.resolve();

/**
 * 設定の書き込みを 1 つずつ行う。Web Locks があれば、manager と sidepanel のような別の拡張ページとも排他する
 * (それぞれが古い値を読んで全項目を書き戻し、MCP 設定などを上書きしないように)。無い環境は、この実行環境の queue だけで順に行う。
 * ロックの順序は「postshelf:storage (外) → postshelf:settings (内)」だけ。この中から storage の関数を呼ばない (デッドロック防止)。
 * fn の中で updateSettings などを呼ぶと、同じ queue で待つので止まる。fn の中では chrome.storage を直接読み書きする。
 */
export function withSettingsLock<T>(fn: () => Promise<T>): Promise<T> {
  const locks = globalThis.navigator?.locks;
  // x.com のページ上の content script は、拡張のページとは別の領域として扱う (x.com の上でロックを待たせない)
  const extensionPage = typeof globalThis.location === 'undefined' || globalThis.location.protocol === 'chrome-extension:';
  const locked = () => (locks && extensionPage ? locks.request('postshelf:settings', () => fn()) as Promise<T> : fn());
  const run = queue.then(locked);
  queue = run.catch(() => undefined);
  return run;
}

/**
 * 「最近使った」を更新する (v31)。読み・計算・書きを、updateSettings と同じ直列化の中の 1 回の操作にする
 * (続けて呼んでも、後の書き込みが先の追加を消さない)。失敗は呑み込まず、返す。
 */
export function updateRecentFolders(used: string[]): Promise<void> {
  const run = withSettingsLock(async () => {
    const cur = await getSettings();
    await chrome.storage.local.set({ [KEY]: { ...cur, recentFolderIds: pushRecentFolders(cur.recentFolderIds ?? [], used) } });
  });
  return run;
}

/** 端末固有の許可や通信設定を移行しない。復元時も同じ許可リストを通す。 */
export function portableSettings(raw: unknown) {
  const s = normalizeSettings(raw);
  return {
    showXSidebar: s.showXSidebar,
    language: s.language,
    buttonMode: s.buttonMode,
    actionMode: s.actionMode,
    managerMode: s.managerMode,
    viewMode: s.viewMode,
    sortKey: s.sortKey,
    lastFolderId: s.lastFolderId,
    showInAncestors: s.showInAncestors,
    sidebarWidth: s.sidebarWidth,
    folderTreeCollapsed: s.folderTreeCollapsed,
    triageMulti: s.triageMulti,
    triageKeyMode: s.triageKeyMode,
    triageKeyFolders: s.triageKeyFolders,
  };
}

/** 保存データと同じ書き込みで設定を復元する。変更対象外の設定は移行先の値を維持する。 */
export function withPortableSettings(raw: unknown, write: (items: Record<string, unknown>) => Promise<void>) {
  return withSettingsLock(async () => {
    const current = await getSettings();
    await write({ [KEY]: { ...current, ...portableSettings(raw) } });
  });
}

export function updateSettings(patch: Partial<Settings>): Promise<Settings> {
  return updateSettingsIf(patch, async () => true).then((s) => s as Settings);
}

/**
 * 保存の直前に guard を確かめ、通ったときだけ更新する。確かめと保存は同じロックの中で行う (途中で権限や設定が変わらない)。
 * guard が false のときは何も保存せず null を返す。
 */
export function updateSettingsIf(patch: Partial<Settings>, guard: () => Promise<boolean>): Promise<Settings | null> {
  return withSettingsLock(async () => {
    // 確かめの前に読み、確かめた後の保存まで同じ値を使う (読みと書きの間に別の変更が割り込まない)
    const current = await getSettings();
    if (!(await guard())) return null;
    const next = { ...current, ...patch };
    const items: Record<string, unknown> = { [KEY]: next };
    // MCP の項目を含むときだけ mcpSettings も更新する (MCP に無関係な更新は触らない)
    if (MCP_FIELDS.some((field) => field in patch)) items[MCP_KEY] = pickMcp(next);
    await chrome.storage.local.set(items);
    return next;
  });
}

/** 画像キャッシュの設定だけを更新する (他の設定は変えない。更新は 1 つずつ順に行う) */
export function updateImageCache(patch: Partial<ImageCacheSettings>): Promise<Settings> {
  const run = withSettingsLock(async () => {
    const cur = await getSettings();
    const next = { ...cur, imageCache: normalizeImageCache({ ...cur.imageCache, ...patch }) };
    await chrome.storage.local.set({ [KEY]: next });
    return next;
  });
  return run;
}

/** 自動取り込みの設定だけを更新する (他の設定は変えない。更新は 1 つずつ順に行う) */
export function updateAutoCollect(patch: Partial<AutoCollectSettings>): Promise<Settings> {
  const run = withSettingsLock(async () => {
    const cur = await getSettings();
    const next = { ...cur, autoCollect: normalizeAutoCollect({ ...cur.autoCollect, ...patch }) };
    await chrome.storage.local.set({ [KEY]: next });
    return next;
  });
  return run;
}

/** アカウントごとの案内の記録を 1 つ書き換える (null で消す) */
export function setCollectOffer(accountId: string, value: 'dismissed' | 'done' | null): Promise<Settings> {
  const run = withSettingsLock(async () => {
    const cur = await getSettings();
    const offers = { ...cur.autoCollect.offers };
    if (value) offers[accountId] = value;
    else delete offers[accountId];
    const next = { ...cur, autoCollect: normalizeAutoCollect({ ...cur.autoCollect, offers }) };
    await chrome.storage.local.set({ [KEY]: next });
    return next;
  });
  return run;
}

// ---- 取り込み案内 (manager のバナー用) ----
// ブックマーク一覧 (/i/history) を開いたときに content script が「画面に出ている未取り込みの件数」を記録する。manager はそれを読んで案内を出す。
// 閉じた時点の件数 (dismissed) を保存し、記録された件数がそれを超えたときだけ再表示する。

export interface ImportHint {
  /** 最後に観測した未取り込み件数 */
  pending: number;
  /** バナーを閉じた時点の件数 */
  dismissed: number;
}

const HINT_KEY = 'importHint';

/** アカウントごとの記録 (v9)。旧形式 (アカウントなしの { pending, dismissed }) は読み飛ばす = 一時的な値なので次の観測で作り直される */
type HintMap = Record<string, Partial<ImportHint>>;

/** 保存値をアカウントごとの記録として読む。旧形式や不正な値は空 */
function hintsOf(raw: unknown): HintMap {
  if (!raw || typeof raw !== 'object' || 'pending' in raw || 'dismissed' in raw) return {};
  return raw as HintMap;
}

async function readHints(): Promise<HintMap> {
  return hintsOf((await chrome.storage.local.get(HINT_KEY))[HINT_KEY]);
}

/** 読み込み済みの記録から、1 つのアカウントの件数を取り出す */
function hintOf(hints: HintMap, accountId: string): ImportHint {
  const h = hints[accountId] ?? {};
  return { pending: Number(h.pending) || 0, dismissed: Number(h.dismissed) || 0 };
}

export async function getImportHint(accountId: string): Promise<ImportHint> {
  return hintOf(await readHints(), accountId);
}

/** 観測した件数を記録する。件数が減ったら (取り込んだ等)、閉じた時点の件数も下げて、次の増加で再び案内できるようにする */
export function recordPending(accountId: string, pending: number): Promise<void> {
  return updateHints(accountId, (h) => (
    h.pending === pending && h.dismissed <= pending ? null : { pending, dismissed: Math.min(h.dismissed, pending) }
  ));
}

export function dismissImportHint(accountId: string): Promise<void> {
  return updateHints(accountId, (h) => ({ ...h, dismissed: h.pending }));
}

/**
 * 1 つのアカウントの案内の記録を書き換える (null なら書かない)。記録は全アカウント分を 1 つのキーに丸ごと書くので、
 * 読み出しから書き込みまでを設定と同じ排他の中で行い、その間に書かれた別のアカウントの記録を古い値で消さない
 */
function updateHints(accountId: string, next: (h: ImportHint) => ImportHint | null): Promise<void> {
  return withSettingsLock(async () => {
    const hints = await readHints();
    const value = next(hintOf(hints, accountId));
    if (value) await chrome.storage.local.set({ [HINT_KEY]: { ...hints, [accountId]: value } });
  });
}

export const shouldShowImportHint = (h: ImportHint): boolean => h.pending > h.dismissed;

export function onImportHintChanged(cb: () => void): () => void {
  const listener = (changes: Record<string, unknown>, area: string) => {
    if (area === 'local' && HINT_KEY in changes) cb();
  };
  chrome.storage.onChanged?.addListener(listener as never);
  return () => chrome.storage.onChanged?.removeListener(listener as never);
}

// ---- X の画面構造の自己診断結果 (content script が保存し、popup / 設定が表示する。外部には送らない) ----

export type HealthState = 'ok' | 'degraded' | 'broken';

export interface Health {
  state: HealthState;
  /** 検査時刻 (ms) */
  checkedAt: number;
  /** 見つからなかった要素のキー (broken のとき) */
  missing: string[];
  /** 2 番目以降の候補 (フォールバック) で見つかった要素のキー (degraded のとき) */
  fallback: string[];
  /** 検査したときの x.com のパス (クエリなし。ユーザー名・ID は ? に伏せる = safePath 済み) */
  path?: string;
}

const HEALTH_KEY = 'health';

export async function getHealth(): Promise<Health | null> {
  const res = await chrome.storage.local.get(HEALTH_KEY);
  const h = res[HEALTH_KEY] as Partial<Health> | undefined;
  if (!h || !['ok', 'degraded', 'broken'].includes(h.state as string)) return null;
  return { state: h.state as HealthState, checkedAt: Number(h.checkedAt) || 0, missing: h.missing ?? [], fallback: h.fallback ?? [], path: typeof h.path === 'string' ? h.path : undefined };
}

export async function saveHealth(h: Health): Promise<void> {
  await chrome.storage.local.set({ [HEALTH_KEY]: h });
}

export function onHealthChanged(cb: () => void): () => void {
  const listener = (changes: Record<string, unknown>, area: string) => {
    if (area === 'local' && HEALTH_KEY in changes) cb();
  };
  chrome.storage.onChanged?.addListener(listener as never);
  return () => chrome.storage.onChanged?.removeListener(listener as never);
}


// ---- 設定の初期化 (v9-F) ----

/** 初期化の取り消し用: 初期化前の保存内容 (undefined = キーがなかった) */
export interface SettingsBackup {
  settings: unknown;
  hints: unknown;
  /** mcpSettings の初期化前の内容 (undefined = キーがなかった) */
  mcp: unknown;
}

/**
 * 設定を DEFAULT_SETTINGS (唯一の初期値) に戻し、取り込みバナーの非表示記録 (dismissed) も 0 に戻す。
 * 戻さないもの: フォルダ、保存したポスト、アカウント情報、lastSeenAccount (どれも別のキーなので、ここでは触らない)。
 * `settings` キーの内容を丸ごと置き換えるので、設定の項目が増えても漏れない。取り消し用に初期化前の内容を返す。
 */
export async function resetSettings(): Promise<SettingsBackup> {
  // バックアップの読み出しから保存までを 1 つの排他の中で行い、途中で別の書き込みが挟まらないようにする
  return withSettingsLock(async () => {
    const saved = await chrome.storage.local.get([KEY, MCP_KEY, HINT_KEY]);
    const backup: SettingsBackup = { settings: saved[KEY], hints: saved[HINT_KEY], mcp: saved[MCP_KEY] };
    // 記録はバックアップと同じ 1 回の読み出しから作る
    const cleared = Object.fromEntries(
      Object.entries(hintsOf(saved[HINT_KEY])).map(([id, h]) => [id, { pending: Number(h.pending) || 0, dismissed: 0 }]),
    );
    await chrome.storage.local.set({
      [KEY]: { ...DEFAULT_SETTINGS },
      [MCP_KEY]: pickMcp(DEFAULT_SETTINGS),
      [HINT_KEY]: cleared,
    });
    return backup;
  });
}

/** resetSettings の取り消し */
/**
 * 初期化の取り消しで保存を戻す。permitted は、保存の直前 (同じロックの中) に権限を確かめる。
 * 権限が無ければ、連携をオフにした値で戻す (権限なしで連携をオンに戻さない)。
 * MCP の正本 (mcpSettings) は、戻す値が無いときも、既定か戻す設定から抜き出して必ず書く (古い settings の MCP 値を採用させない)。
 */
export function restoreSettings(b: SettingsBackup, permitted?: () => Promise<boolean>): Promise<void> {
  return withSettingsLock(async () => {
    const target = permitted && !(await permitted()) ? withMcpBridgeOff(b) : b;
    const items: Record<string, unknown> = {};
    if (target.settings !== undefined) items[KEY] = target.settings;
    if (target.hints !== undefined) items[HINT_KEY] = target.hints;
    items[MCP_KEY] = target.mcp !== undefined
      ? target.mcp
      : pickMcp({ ...DEFAULT_SETTINGS, ...(target.settings as Partial<Settings> | undefined), mcpAllowArchive: false });
    await chrome.storage.local.set(items);
    if (target.settings === undefined) await chrome.storage.local.remove?.(KEY);
    if (target.hints === undefined) await chrome.storage.local.remove?.(HINT_KEY);
  });
}

/** 連携をオフにした値の組 (権限が拒否されたときの取り消し先。権限なしで連携をオンに戻さない) */
export function withMcpBridgeOff(backup: SettingsBackup): SettingsBackup {
  return {
    ...backup,
    settings: { ...(backup.settings as object), mcpBridge: false },
    mcp: backup.mcp === undefined ? undefined : { ...(backup.mcp as object), mcpBridge: false },
  };
}

// ---- 画像キャッシュの状態 (v11-B) ----

const FAIL_KEY = 'imageCacheFailures';
/** 失敗が続く画像は、この回数失敗したら再試行を止める */
export const MAX_FETCH_FAILURES = 3;

/** 画像ごとの取得の失敗回数 (キー: `tweetId/名前`)。失敗は記録して、次の機会に再試行する */
export async function getCacheFailures(): Promise<Record<string, number>> {
  return ((await chrome.storage.local.get(FAIL_KEY))[FAIL_KEY] ?? {}) as Record<string, number>;
}
export async function recordCacheFailure(key: string): Promise<number> {
  const f = await getCacheFailures();
  f[key] = (f[key] ?? 0) + 1;
  await chrome.storage.local.set({ [FAIL_KEY]: f });
  return f[key];
}
export async function clearCacheFailure(key: string): Promise<void> {
  const f = await getCacheFailures();
  if (!(key in f)) return;
  delete f[key];
  await chrome.storage.local.set({ [FAIL_KEY]: f });
}
export async function resetCacheFailures(): Promise<void> {
  await chrome.storage.local.set({ [FAIL_KEY]: {} });
}

const CLEANUP_KEY = 'imageCacheCleanup';
/** ポストを消したときにキャッシュ側の削除に失敗した (フォルダの許可が無い、など)。後で整理が必要 */
export async function getCacheCleanupNeeded(): Promise<boolean> {
  return (await chrome.storage.local.get(CLEANUP_KEY))[CLEANUP_KEY] === true;
}
export async function setCacheCleanupNeeded(v: boolean): Promise<void> {
  await chrome.storage.local.set({ [CLEANUP_KEY]: v });
}

// ---- 更新の検出 (v13) ----
// 前回起動したときのバージョンを保存しておき、変わっていたら「更新しました」を 1 回だけ出す。
// 新しいバージョンが出ているかの問い合わせは、ここではしない (設定でオンにしたときだけ、下の更新の確認 v73 が行う)。設定の初期化 / 全削除の対象にはしない。
const VERSION_KEY = 'lastRunVersion';

/** 現在のバージョンを記録し、前回から変わっていれば前回のバージョンを返す。初回インストール (記録なし) と同じバージョンは null */
export async function noteRunVersion(current: string): Promise<string | null> {
  if (!current) return null;
  const res = await chrome.storage.local.get(VERSION_KEY);
  const prev = typeof res[VERSION_KEY] === 'string' ? (res[VERSION_KEY] as string) : null;
  if (prev !== current) await chrome.storage.local.set({ [VERSION_KEY]: current });
  return prev && prev !== current ? prev : null;
}

// ---- 更新の確認の記録 (v73) ----
// 最後に確かめた時刻と、そのとき見つけた最新のバージョン。設定の初期化の対象にはしない (初期化で設定はオフに戻るので、確かめなくなる)。
const UPDATE_CHECK_KEY = 'updateCheckState';

export interface UpdateCheckState {
  /** 最後に確かめに行った時刻 (ms)。失敗しても記録し、24 時間は再び問い合わせない */
  checkedAt: number;
  /** 最後に読めた最新のバージョン番号 (tag_name のまま。例: 'v1.1.8') */
  latest?: string;
}

export async function getUpdateCheckState(): Promise<UpdateCheckState> {
  const raw = (await chrome.storage.local.get(UPDATE_CHECK_KEY))[UPDATE_CHECK_KEY] as Partial<UpdateCheckState> | undefined;
  const checkedAt = typeof raw?.checkedAt === 'number' && Number.isFinite(raw.checkedAt) ? raw.checkedAt : 0;
  return typeof raw?.latest === 'string' ? { checkedAt, latest: raw.latest } : { checkedAt };
}

export async function saveUpdateCheckState(state: UpdateCheckState): Promise<void> {
  await chrome.storage.local.set({ [UPDATE_CHECK_KEY]: state });
}


// ---- ブックマークの自動取り込みの状態とコマンド (v15) ----
// manager と x.com のタブ (content script) は chrome.storage.local を介して連絡する (新しい権限は使わない)。
// collectRun: 取り込みの状態 (設定の初期化の対象外)。collectCommand: manager → x.com のタブへの 1 回限りの指示。

export type CollectStatus = 'countdown' | 'running' | 'paused' | 'limit' | 'stopped' | 'done';
export type CollectReason = 'user' | 'hidden' | 'account' | 'cap' | 'time' | 'reload' | 'limit' | 'page' | 'refused-account' | 'refused-unknown';

export interface CollectRun {
  serverBinding?: string;
  status: CollectStatus;
  accountId: string;
  startedAt: number;
  imported: number;
  skipped: number;
  failed: number;
  /** 読み込んだ中でいちばん古い投稿の日時 (ISO) */
  oldestSeenPostDate?: string;
  /** 直近に読んだ 10 件の投稿日時の中央値 (ISO)。実行中の「いま ○○ ごろ」に使う (v27) */
  recentPostDate?: string;
  speed: CollectSpeed;
  cap: CollectCap;
  reason?: CollectReason;
  updatedAt: number;
  /** 取り込みを動かしているタブの ID (タブごとに作る乱数)。複数のタブで同じ取り込みを動かさないための印 (v18) */
  owner?: string;
  /** この取り込みを始めた開始コマンドの ID。同じコマンドで二重に始めないための印 (v18) */
  commandId?: string;
}

const RUN_KEY = 'collectRun';
const CMD_KEY = 'collectCommand';

export async function getCollectRun(): Promise<CollectRun | null> {
  const r = (await chrome.storage.local.get(RUN_KEY))[RUN_KEY] as Partial<CollectRun> | undefined;
  if (!r || typeof r.status !== 'string' || !['countdown', 'running', 'paused', 'limit', 'stopped', 'done'].includes(r.status)) return null;
  return {
    status: r.status as CollectStatus,
    accountId: String(r.accountId ?? ''),
    startedAt: Number(r.startedAt) || 0,
    imported: Number(r.imported) || 0,
    skipped: Number(r.skipped) || 0,
    failed: Number(r.failed) || 0,
    oldestSeenPostDate: typeof r.oldestSeenPostDate === 'string' ? r.oldestSeenPostDate : undefined,
    recentPostDate: typeof r.recentPostDate === 'string' ? r.recentPostDate : undefined,
    speed: r.speed === 'normal' ? 'normal' : 'slow',
    cap: normalizeCap(r.cap),
    reason: r.reason,
    updatedAt: Number(r.updatedAt) || 0,
    ...(typeof r.serverBinding === 'string' ? { serverBinding: r.serverBinding } : {}),
    owner: typeof r.owner === 'string' ? r.owner : undefined,
    commandId: typeof r.commandId === 'string' ? r.commandId : undefined,
  };
}
export const saveCollectRun = (r: CollectRun): Promise<void> => chrome.storage.local.set({ [RUN_KEY]: r });
/** 結果の記録 (done / stopped) を表示する期間。これを過ぎた結果は、管理画面を開いても出さない (記録は次の取り込みで上書きされる) */
export const RESULT_TTL_MS = 24 * 60 * 60 * 1000;
export const staleResult = (r: CollectRun, now = Date.now()): boolean => (r.status === 'done' || r.status === 'stopped') && now - r.updatedAt > RESULT_TTL_MS;
export const clearCollectRun = (): Promise<void> => chrome.storage.local.remove(RUN_KEY);

export function onCollectRunChanged(cb: () => void): () => void {
  const listener = (changes: Record<string, unknown>, area: string) => {
    if (area === 'local' && RUN_KEY in changes) cb();
  };
  chrome.storage.onChanged?.addListener(listener as never);
  return () => chrome.storage.onChanged?.removeListener(listener as never);
}

export interface CollectCommand {
  serverBinding?: string;
  id: string;
  type: 'start' | 'pause' | 'resume' | 'stop';
  /** start のとき必須: 確認ダイアログで同意して「始める」を押した印。true でなければ、content script は始めない */
  consent?: boolean;
  speed?: CollectSpeed;
  cap?: CollectCap;
  /** 開始前の 3 秒カウントダウンを行うか (省略時は設定に従い、未設定なら true) */
  countdown?: boolean;
  accountId?: string;
  at: number;
}

/** コマンドを書く。書いたコマンドの ID を返す (始まったかどうかの確認に使う) */
export async function sendCollectCommand(c: Omit<CollectCommand, 'id' | 'at'>): Promise<string> {
  const id = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  await chrome.storage.local.set({ [CMD_KEY]: { ...c, id, at: Date.now() } satisfies CollectCommand });
  return id;
}

/** 待っているコマンドを読む (消さない) */
export async function peekCollectCommand(): Promise<CollectCommand | null> {
  const c = (await chrome.storage.local.get(CMD_KEY))[CMD_KEY] as Partial<CollectCommand> | undefined;
  if (!c || typeof c.id !== 'string' || !['start', 'pause', 'resume', 'stop'].includes(c.type as string)) return null;
  return {
    id: c.id,
    type: c.type as CollectCommand['type'],
    consent: c.consent === true,
    speed: c.speed === 'normal' ? 'normal' : 'slow',
    cap: normalizeCap(c.cap),
    ...(typeof c.countdown === 'boolean' ? { countdown: c.countdown } : {}),
    ...(typeof c.serverBinding === 'string' ? { serverBinding: c.serverBinding } : {}),
    accountId: typeof c.accountId === 'string' ? c.accountId : undefined,
    at: Number(c.at) || 0,
  };
}
export const clearCollectCommand = (): Promise<void> => chrome.storage.local.remove(CMD_KEY);

export function onCollectCommand(cb: () => void): () => void {
  const listener = (changes: Record<string, { newValue?: unknown }>, area: string) => {
    if (area === 'local' && CMD_KEY in changes && changes[CMD_KEY].newValue) cb();
  };
  chrome.storage.onChanged?.addListener(listener as never);
  return () => chrome.storage.onChanged?.removeListener(listener as never);
}

// ---- 長いポストの全文の取得 (v24) の状態 ----
// 裏方 (service worker) が書き、管理画面の設定が読む。キューそのものは保存せず (保存してある truncated のポストから作り直せる)、進み具合と止めた理由だけを残す。

export type FullTextKind = 'save' | 'auto' | 'manual';
export type FullTextStop = 'limit' | 'failures' | 'user';
export interface FullTextRun {
  running: boolean;
  kind: FullTextKind;
  total: number;
  done: number;
  failed: number;
  /** 飛ばした件数 (取得済み / 削除済み / 1 時間以内に試した)。done には数えない */
  skipped?: number;
  /** 止めた理由 (limit: X が制限や警告を出した / failures: 連続で 3 件失敗 / user: 止めるボタン) */
  stopReason?: FullTextStop;
  updatedAt: number;
}
const FT_RUN_KEY = 'fullTextRun';
const FT_TAB_KEY = 'fullTextTab';
const FT_TRY_KEY = 'fullTextTries';

export async function getFullTextRun(): Promise<FullTextRun | null> {
  const r = (await chrome.storage.local.get(FT_RUN_KEY))[FT_RUN_KEY] as Partial<FullTextRun> | undefined;
  if (!r || typeof r.running !== 'boolean') return null;
  return {
    running: r.running,
    kind: r.kind === 'auto' || r.kind === 'manual' ? r.kind : 'save',
    total: Number(r.total) || 0,
    done: Number(r.done) || 0,
    failed: Number(r.failed) || 0,
    skipped: Number(r.skipped) || 0,
    stopReason: r.stopReason === 'limit' || r.stopReason === 'failures' || r.stopReason === 'user' ? r.stopReason : undefined,
    updatedAt: Number(r.updatedAt) || 0,
  };
}
export const saveFullTextRun = (r: FullTextRun): Promise<void> => chrome.storage.local.set({ [FT_RUN_KEY]: r });
export function onFullTextRunChanged(cb: () => void): () => void {
  const listener = (changes: Record<string, unknown>, area: string) => {
    if (area === 'local' && FT_RUN_KEY in changes) cb();
  };
  chrome.storage.onChanged?.addListener(listener as never);
  return () => chrome.storage.onChanged?.removeListener(listener as never);
}

/** 記録の値から、タブ ID (0 以上の整数) だけを重複なしで取り出す。数値 1 つ (旧形式) も受ける。それ以外は空 */
function tabIdsOf(value: unknown): number[] {
  const ids = Array.isArray(value) ? value : [value];
  return [...new Set(ids.filter((id): id is number => typeof id === 'number' && Number.isInteger(id) && id >= 0))];
}

/**
 * 取得のために開いた裏のタブの記録 (閉じ忘れを、service worker の再起動時に閉じるため)。
 * タブ ID は 1 回のブラウザの起動の中でだけ一意なので、終了で消える storage.session に置く。
 */
export async function getFullTextTab(): Promise<number[]> {
  return tabIdsOf((await chrome.storage.session.get(FT_TAB_KEY))[FT_TAB_KEY]);
}
/** 旧版が storage.local に残した、裏のタブの記録。更新のときだけ読む。v1.1.6 より前の版は数値 1 つで残した */
export async function getLegacyFullTextTab(): Promise<number[]> {
  return tabIdsOf((await chrome.storage.local.get(FT_TAB_KEY))[FT_TAB_KEY]);
}
/** 旧版の記録を消す */
export async function clearLegacyFullTextTab(): Promise<void> {
  await chrome.storage.local.remove(FT_TAB_KEY);
}
let tabQueue: Promise<unknown> = Promise.resolve();
/** ID 1 つの追加 / 削除を直列化。他のワーカーの記録を消さない。 */
export function setFullTextTab(id: number, present = true): Promise<void> {
  const run = tabQueue.then(async () => {
    const ids = await getFullTextTab();
    const next = present ? [...new Set([...ids, id])] : ids.filter(x => x !== id);
    await chrome.storage.session.set({ [FT_TAB_KEY]: next });
  });
  tabQueue = run.catch(() => {});
  return run;
}

/** ポストごとの、最後に取りに行った時刻 (同じポストの再試行は 1 時間に 1 回まで)。古い記録は書くときに捨てる */
export async function getFullTextTries(): Promise<Record<string, number>> {
  return ((await chrome.storage.local.get(FT_TRY_KEY))[FT_TRY_KEY] ?? {}) as Record<string, number>;
}
let tryQueue: Promise<unknown> = Promise.resolve();
export function recordFullTextTry(key: string, now: number, keepMs: number): Promise<void> {
  const run = tryQueue.then(async () => {
    const cur = await getFullTextTries();
    const next = Object.fromEntries(Object.entries(cur).filter(([, t]) => now - t < keepMs));
    next[key] = now;
    await chrome.storage.local.set({ [FT_TRY_KEY]: next });
  });
  tryQueue = run.catch(() => {});
  return run;
}

/** 指定アカウント (省略時は全アカウント) の全文取得の再試行記録を消す (アカウント削除・全削除後の再取り込みでスキップさせない) */
export function clearFullTextTries(accountId?: string): Promise<void> {
  const run = tryQueue.then(async () => {
    if (!accountId) {
      await chrome.storage.local.remove?.(FT_TRY_KEY);
      return;
    }
    const cur = await getFullTextTries();
    const prefix = `${accountId}:`;
    const next = Object.fromEntries(Object.entries(cur).filter(([k]) => !k.startsWith(prefix)));
    await chrome.storage.local.set({ [FT_TRY_KEY]: next });
  });
  tryQueue = run.catch(() => {});
  return run;
}

const KEY_MCP_PROFILE_ID = 'mcpProfileId';

/**
 * この Chrome プロファイル専用の非秘密 ID を返す (未作成なら UUID を作って保存する)。
 * Bearer トークンファイルをプロファイル間で分離するために Native Messaging ホストへ渡す。
 */
export async function getOrCreateMcpProfileId(): Promise<string | undefined> {
  try {
    const stored = (await chrome.storage?.local?.get?.(KEY_MCP_PROFILE_ID))?.[KEY_MCP_PROFILE_ID];
    if (isValidMcpProfileId(stored)) return stored;
    const generated = globalThis.crypto?.randomUUID?.();
    if (!isValidMcpProfileId(generated)) return undefined;
    await chrome.storage?.local?.set?.({ [KEY_MCP_PROFILE_ID]: generated });
    return generated;
  } catch {
    return undefined;
  }
}
