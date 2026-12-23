/**
 * 保存層。chrome.storage.local へのアクセスはこのファイルに集約する。
 * 組み込みフォルダ「すべて」は保存せず、listFolders が先頭に付与する。
 *
 * v83 (スキーマ 3): ポストは bm:<accountId>:<tweetId> のキーに 1 件ずつ保存する。
 * folders・accounts・lastSeenAccount の形はスキーマ 2 と同じ。
 * 移行と旧版の bookmarks の回収は service worker だけで行い、他の画面は完了を待つ。
 * 「いま見ているアカウント」は実行環境ごとの scope (setAccountScope) で指定する。
 *
 * 同時書き込みについて (v83): 別のポストは別のキーなので、他の実行環境の変更を消さない。
 * 同じポストやフォルダの同時更新は後の書き込みが残る。同じ実行環境の中では serial() で順に行い、
 * ポストを読んだあと書くまでの間に、別の読み出しの await を挟まない。
 */
import { isEmojiImageUrl } from './avatar';
import {
  ALL_FOLDER,
  COLORS,
  FOLDER_ICON,
  ICONS,
  INBOX_ID,
  UNKNOWN_ACCOUNT_ID,
  accountIdOf,
  bookmarkKey,
  isBuiltinFolder,
  type Account,
  type Bookmark,
  type Folder,
  type QuoteSnapshot,
  type Snapshot,
} from './models';
import { t } from './strings';
import { getSettings, updateSettings, withPortableSettings, withSettingsLock } from './settings';
import {
  ancestors,
  canParent,
  descendants,
  flattenFolders,
  leafMemberFolders,
  normalizeFolderIds,
  reparentedFolderResolver,
  sanitizeParents,
  withAncestors,
  withAncestorResolver,
  withoutDeletedFolders,
  withoutDescendantsResolver,
} from './folderTree';
import { isXImageUrl } from './media';
import { assignOrder, COLLECT_BATCH_SIZE } from './ordering';
import { sanitizeSegments, type Segment } from './segments';
import { MCP_WRITE_MAX_POSTS, isValidMcpId } from './mcpprotocol';

export { normalizeFolderIds };

const KEY_FOLDERS = 'folders';
const KEY_BOOKMARKS = 'bookmarks';
const KEY_ACCOUNTS = 'accounts';
const KEY_LAST_ACCOUNT = 'lastSeenAccount';
const KEY_SCHEMA = 'schemaVersion';
const KEY_REPAIRED = 'folderIdsRepaired';
/** 空文字フォルダ ID を置換した際のアカウントごとの割当先 ID の対応表 (同一由来の再取り込みだけで再利用するため) */
const KEY_EMPTY_FOLDER_MAP = 'emptyFolderIdMap';
/** assignAccount の set 後・remove 失敗時の再試行で、移動済みフォルダ ID の対応を引き継ぐ一時記録 */
const KEY_ASSIGN_REMAP = 'assignAccountRemap';
/** 削除・取り込み上書きごとにキー単位で増やす世代番号 (同じ savedAt の再保存・復元を別世代と区別する) */
const KEY_GEN_MAP = 'bookmarkGenMap';
/** 全データ削除や世代表の圧縮時に増やす全体世代番号 */
const KEY_GEN_EPOCH = 'bookmarkGenEpoch';
const KEY_IMAGES = 'restoredImageIndex';

/** 画像の参照表の切り替えは、ポストと同じ書き込みで確定する。 */
export function restoredImageVersion(): Promise<string> {
  return read(KEY_IMAGES, '');
}

/** 別の管理画面が一括復元したときだけ画像の参照表を読み直す。 */
export function onImagesRestored(callback: () => void) {
  const events = chrome.storage.onChanged;
  const listener = (changes: Record<string, chrome.storage.StorageChange>, area: string) => {
    if (area === 'local' && KEY_IMAGES in changes) callback();
  };
  events?.addListener(listener);
  return () => events?.removeListener(listener);
}
const GEN_MAP_MAX_KEYS = 5_000;
export const SCHEMA_VERSION = 3;

const formatBookmarkGen = (epoch: number, keyGen: number, savedAt: number): string =>
  `${epoch}:${keyGen}:${savedAt}`;

async function readGenState(): Promise<{ epoch: number; genMap: Record<string, number> }> {
  const res = (await chrome.storage.local.get([KEY_GEN_EPOCH, KEY_GEN_MAP])) as Record<string, unknown>;
  const epoch = typeof res[KEY_GEN_EPOCH] === 'number' && Number.isFinite(res[KEY_GEN_EPOCH]) ? res[KEY_GEN_EPOCH] : 0;
  const raw = res[KEY_GEN_MAP];
  const genMap = raw && typeof raw === 'object' && !Array.isArray(raw) ? { ...(raw as Record<string, number>) } : {};
  return { epoch, genMap };
}

/** 削除または取り込み上書きされたキーの世代番号を進め、書き込むべき追加項目を返す (上限超え時は epoch を進めて表を圧縮) */
function bumpGenState(
  epoch: number,
  genMap: Record<string, number>,
  keys: readonly string[],
): { epoch: number; genMap: Record<string, number>; extra: Record<string, unknown> } {
  if (keys.length === 0) return { epoch, genMap, extra: {} };
  // 増やすキーだけで上限を超えるなら、表を写す前に圧縮する (5 万件の表の複製を作らない)
  if (keys.length > GEN_MAP_MAX_KEYS && new Set(keys).size > GEN_MAP_MAX_KEYS) {
    const nextEpoch = epoch + 1;
    return { epoch: nextEpoch, genMap: {}, extra: { [KEY_GEN_EPOCH]: nextEpoch, [KEY_GEN_MAP]: {} } };
  }
  const next = { ...genMap };
  for (const key of keys) {
    const cur = typeof next[key] === 'number' && Number.isFinite(next[key]) ? next[key] : 0;
    next[key] = cur + 1;
  }
  if (Object.keys(next).length > GEN_MAP_MAX_KEYS) {
    const nextEpoch = epoch + 1;
    return { epoch: nextEpoch, genMap: {}, extra: { [KEY_GEN_EPOCH]: nextEpoch, [KEY_GEN_MAP]: {} } };
  }
  return { epoch, genMap: next, extra: { [KEY_GEN_MAP]: next } };
}

export class StorageError extends Error {}

/** MCP の書き込み (changeFoldersOf など) の失敗。mcpbridge が code を RPC のエラーコードに変える */
export type FolderOpErrorCode = 'INVALID_PARAMS' | 'NOT_FOUND' | 'FORBIDDEN_FOLDER';

export class FolderOpError extends StorageError {
  code: FolderOpErrorCode;
  constructor(code: FolderOpErrorCode, message: string) {
    super(message);
    this.code = code;
  }
}

type BookmarkMap = Record<string, Bookmark>;

async function read<T>(key: string, fallback: T): Promise<T> {
  const res = await chrome.storage.local.get(key);
  return (res[key] as T | undefined) ?? fallback;
}

async function write(key: string, value: unknown): Promise<void> {
  await chrome.storage.local.set({ [key]: value });
}

let chain: Promise<unknown> = Promise.resolve();
/**
 * 同じオリジンの別の実行環境 (manager・sidepanel・service worker) との排他に使う Web Locks の名前。
 * navigator.locks が無い環境 (テストの jsdom など) では、この排他は行わず、同じ実行環境の chain だけで順に行う。
 */
const STORAGE_LOCK = 'postshelf:storage';

/** 移行完了確認なしでチェーンと Web Lock を取得する (runStorageMigration 内の修復専用) */
function serialRaw<T>(fn: () => Promise<T>): Promise<T> {
  const locked = () => withStorageLock(fn);
  const run = chain.then(locked, locked);
  chain = run.catch(() => undefined);
  return run;
}

/** 同じ実行環境の中で、保存データを書き換える処理を 1 つずつ順に行う (失敗しても次の処理は止めない)。移行完了を待ってからロックを取る */
async function serial<T>(fn: () => Promise<T>): Promise<T> {
  await ensureMigrated();
  return serialRaw(fn);
}

/**
 * x.com / twitter.com の content script から呼ばれた書き込みか。
 * content script は x.com オリジンで動くため、chrome-extension: の navigator.locks を共有できない。
 * そこで、書き込みを background service worker の同じキュー (serial + postshelf:storage) へ委譲する。
 */
function shouldRelayToBackground(): boolean {
  return globalThis.location?.protocol === 'https:' && typeof chrome?.runtime?.sendMessage === 'function';
}

export type StorageOpName =
  | 'createFolder'
  | 'updateFolder'
  | 'setBookmarkFolders'
  | 'patchBookmarkFolders'
  | 'removeBookmark'
  | 'addCollected'
  | 'repairCollected'
  | 'fillMissing'
  | 'refreshFullText'
  | 'noteAccount';

export type StorageOpReply<T = unknown> =
  | { ok: true; value: T }
  | { ok: false; message: string; storageError?: boolean };

async function relayStorageOp<T>(op: StorageOpName, payload: Record<string, unknown>): Promise<T> {
  const reply = (await chrome.runtime.sendMessage({ type: 'storageOp', op, payload })) as StorageOpReply<T> | undefined;
  if (!reply || typeof reply !== 'object') {
    throw new Error(t('errorStorage'));
  }
  if (!reply.ok) {
    if (reply.storageError) throw new StorageError(reply.message || t('errorStorage'));
    throw new Error(reply.message || t('errorStorage'));
  }
  return reply.value;
}

/** Web Locks があれば、その中で処理する (実行環境をまたいで排他する)。無ければそのまま処理する */
function withStorageLock<T>(fn: () => Promise<T>): Promise<T> {
  const locks = globalThis.navigator?.locks;
  // x.com のページ上の content script は、拡張のページとは別のロック領域なので直接ロックせず、書き込み自体を worker へ委譲する
  if (!locks || globalThis.location?.protocol !== 'chrome-extension:') return fn();
  return locks.request(STORAGE_LOCK, () => fn()) as Promise<T>;
}

// ---- アカウントの範囲 ----

let scope = UNKNOWN_ACCOUNT_ID;
/** 以降のフォルダ/ブックマーク操作の対象アカウントを切り替える */
export const setAccountScope = (id: string): void => {
  scope = id || UNKNOWN_ACCOUNT_ID;
};
export const getAccountScope = (): string => scope;

// ---- 移行 (スキーマ 1 → 2 → 3) ----

const jsonEq = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

/**
 * 旧データ (accountId なし、ブックマークのキーは tweetId) を新しい形へ変換する純粋関数。冪等。
 * 結果をメモリ上で検証し、1 件でも欠けたり変わったりしていたら StorageError (呼び出し側は何も書き込まない)。
 */
export function migrateToV2(raw: { folders?: unknown; bookmarks?: unknown }): { folders: Folder[]; bookmarks: BookmarkMap } {
  const inFolders = (Array.isArray(raw.folders) ? raw.folders : []) as Folder[];
  const inMap = (raw.bookmarks && typeof raw.bookmarks === 'object' && !Array.isArray(raw.bookmarks) ? raw.bookmarks : {}) as Record<string, Bookmark>;
  const folders = inFolders.map((f) => ({ ...f, accountId: isStr(f.accountId) && f.accountId ? f.accountId : UNKNOWN_ACCOUNT_ID }));
  const bookmarks: BookmarkMap = {};
  for (const [k, b] of Object.entries(inMap)) {
    const tweetId = isStr(b?.tweetId) ? b.tweetId : k;
    const accountId = isStr(b?.accountId) && b.accountId ? b.accountId : UNKNOWN_ACCOUNT_ID;
    bookmarks[bookmarkKey(accountId, tweetId)] = { ...b, tweetId, accountId };
  }
  // 検証: 件数、ID、中身 (accountId 以外) が元と同じ
  const bad = () => new StorageError('migration check failed');
  if (folders.length !== inFolders.length || Object.keys(bookmarks).length !== Object.keys(inMap).length) throw bad();
  inFolders.forEach((f, i) => {
    const { accountId: _a, ...rest } = folders[i];
    const { accountId: _b, ...orig } = f;
    if (!jsonEq(rest, orig)) throw bad();
  });
  for (const [k, b] of Object.entries(inMap)) {
    const tweetId = isStr(b?.tweetId) ? b.tweetId : k;
    const out = bookmarks[bookmarkKey(isStr(b?.accountId) && b.accountId ? b.accountId : UNKNOWN_ACCOUNT_ID, tweetId)];
    const { accountId: _a, ...rest } = out ?? ({} as Bookmark);
    const { accountId: _b, ...orig } = { ...b, tweetId };
    if (!out || !jsonEq(rest, orig)) throw bad();
  }
  return { folders, bookmarks };
}

/** スキーマ 2 の map を、ポストごとの保存キーに変換する純粋関数。 */
export function migrateToV3(map: BookmarkMap): BookmarkMap {
  return Object.fromEntries(Object.entries(map).map(([key, b]) => ['bm:' + key, b]));
}

/** 保存キーを一か所で組み立て、公開 API の map のキーと区別する。 */
const storageKey = (accountId: string, tweetId: string) => 'bm:' + bookmarkKey(accountId, tweetId);

function verifyMigration(map: BookmarkMap, converted: BookmarkMap): void {
  if (Object.keys(map).length !== Object.keys(converted).length) throw new StorageError('migration check failed');
  for (const [key, b] of Object.entries(map)) {
    if (key !== bookmarkKey(b.accountId, b.tweetId) || !jsonEq(converted['bm:' + key], b)) {
      throw new StorageError('migration check failed');
    }
  }
}

/**
 * スキーマ 3 に残る旧空 ID フォルダと所属参照を修復し、木を正規化して祖先を補ったうえで保存する。
 * runStorageMigration の内部から呼ばれるため、ensureMigrated を通す readAllFolders / readMap は使わず
 * chrome.storage.local.get(null) で直接読み出す (自分の移行完了を待ってデッドロックしないため)。
 */
async function repairStoredEmptyFolderIds(): Promise<void> {
  await serialRaw(async () => {
    const all = (await chrome.storage.local.get(null)) as Record<string, unknown>;
    const curFolders = (Array.isArray(all[KEY_FOLDERS]) ? all[KEY_FOLDERS] : []) as Folder[];
    if (!curFolders.some((f) => f.id === '')) return;
    const curMap: BookmarkMap = Object.fromEntries(
      Object.entries(all)
        .filter(([k]) => k.startsWith('bm:'))
        .map(([k, v]) => [k.slice(3), v as Bookmark]),
    );
    const provenance = (all[KEY_EMPTY_FOLDER_MAP] && typeof all[KEY_EMPTY_FOLDER_MAP] === 'object'
      ? all[KEY_EMPTY_FOLDER_MAP]
      : {}) as Record<string, string>;
    const replaced = replaceEmptyFolderIds(curFolders, Object.values(curMap), [], provenance, 'stored');
    if (!replaced.changed) return;
    const repairedFolders = sanitizeParents(replaced.folders);
    const resolverOf = ancestorResolvers(foldersByAccount(repairedFolders));
    const nextMap: BookmarkMap = Object.fromEntries(
      Object.keys(curMap).map((k, i) => {
        const b = replaced.bookmarks[i];
        return [k, { ...b, folderIds: b.archived ? [] : resolverOf(b.accountId)(b.folderIds) }];
      }),
    );
    await writeBookmarkChanges(curMap, nextMap, {
      [KEY_FOLDERS]: repairedFolders,
      [KEY_EMPTY_FOLDER_MAP]: replaced.provenance,
    });
  });
}

let storageMigration: Promise<void> | undefined;
/** 裏方だけが旧データを移し、書き込みの検証後に古いキーを削除する。 */
export function runStorageMigration(): Promise<void> {
  // 完了の印 (migrationReady) を、途中で外から戻されたスキーマの印と取り違えないよう、始めた時点の版を覚える
  watchMigration();
  const startedVersion = migrationVersion;
  storageMigration ??= (async () => {
    const raw = await chrome.storage.local.get<Record<string, any>>([KEY_SCHEMA, KEY_REPAIRED, KEY_FOLDERS, KEY_BOOKMARKS, KEY_EMPTY_FOLDER_MAP]);
    const version = raw[KEY_SCHEMA] ?? 0;
    const rawFoldersList = (Array.isArray(raw[KEY_FOLDERS]) ? raw[KEY_FOLDERS] : []) as Folder[];
    const hasEmptyFolder = rawFoldersList.some((f) => f.id === '');
    if (version >= SCHEMA_VERSION && !(KEY_BOOKMARKS in raw)) {
      if (hasEmptyFolder) await repairStoredEmptyFolderIds();
      return;
    }
    let folders: Folder[] = raw[KEY_FOLDERS] ?? [];
    let map: BookmarkMap = raw[KEY_BOOKMARKS] ?? {};
    const rawProv = raw[KEY_EMPTY_FOLDER_MAP];
    const provenance: Record<string, string> = (
      rawProv && typeof rawProv === 'object' ? rawProv : {}
    ) as Record<string, string>;
    let nextProvenance: Record<string, string> | undefined;
    if (version < 2) {
      ({ folders, bookmarks: map } = migrateToV2({ folders, bookmarks: map }));
    } else {
      // スキーマ 1 からの移行が、schemaVersion: 3 を書いたあと旧キーを消す前に止まると、旧キーはスキーマ 1 の形
      // (キーが tweetId、accountId なし) のまま残る。回収の前に同じ規則で整える (スキーマ 2 の形なら変わらない)
      map = migrateToV2({ bookmarks: map }).bookmarks;
    }
    if (version < SCHEMA_VERSION && (!raw[KEY_REPAIRED] || hasEmptyFolder)) {
      const repaired = repairedFolderData(map, folders, provenance);
      folders = repaired.folders;
      map = repaired.map;
      if (repaired.provenanceChanged) nextProvenance = repaired.provenance;
    }
    const converted = migrateToV3(map);
    verifyMigration(map, converted);
    let additions = converted;
    if (version >= SCHEMA_VERSION) {
      // 旧版に戻した間の保存分は、新形式に無いポストだけを足す。
      const existing = await chrome.storage.local.get(Object.keys(converted));
      additions = Object.fromEntries(Object.entries(converted).filter(([key]) => !(key in existing)));
    }
    const items: Record<string, unknown> = { ...additions };
    if (version < SCHEMA_VERSION) {
      items[KEY_SCHEMA] = SCHEMA_VERSION;
      items[KEY_REPAIRED] = true;
      if (!jsonEq(folders, raw[KEY_FOLDERS] ?? [])) items[KEY_FOLDERS] = folders;
      if (nextProvenance) items[KEY_EMPTY_FOLDER_MAP] = nextProvenance;
    }
    if (Object.keys(items).length) await chrome.storage.local.set(items);
    const written = await chrome.storage.local.get(Object.keys(additions));
    if (!Object.keys(additions).every((key) => jsonEq(written[key], additions[key]))) {
      throw new StorageError('migration readback failed');
    }
    // 旧 bookmarks キーを消す前に空 ID 修復を済ませ、どの旧スキーマ経路からでも移行完了の瞬間に空 ID が残らないようにする
    await repairStoredEmptyFolderIds();
    if (KEY_BOOKMARKS in raw) await chrome.storage.local.remove(KEY_BOOKMARKS);
  })()
    .then(() => {
      // 正常に終われば完了の状態なので、この実行環境の ensureMigrated は確かめ直さない (起動直後の 2 回目の確認を省く)
      if (startedVersion === migrationVersion) migrationReady = true;
    })
    .finally(() => { storageMigration = undefined; });
  return storageMigration;
}

let migrating: Promise<void> | undefined;
let migrationReady = false;
let migrationVersion = 0;
let recoveryRequested = false;
let migrationEvents: typeof chrome.storage.onChanged | undefined;
let unwatchMigration: (() => void) | undefined;

/**
 * 移行の済んでいない状態が外から書かれた場合だけ、実行環境内の判定を無効にする。
 * スキーマの印が戻された、旧キー bookmarks が書かれた (旧版に戻して保存した)、空 ID のフォルダが書かれた、のどれか。
 * schemaVersion が 3 のままでも、旧キーや空 ID が残ったまま完了扱いにすると、書き出しなどが回収前のポストを落とすため
 */
function watchMigration(): void {
  if (migrationEvents === chrome.storage.onChanged) return;
  unwatchMigration?.();
  migrationEvents = chrome.storage.onChanged;
  migrationReady = false;
  recoveryRequested = false;
  migrating = undefined;
  migrationVersion++;
  const listener = (changes: Record<string, chrome.storage.StorageChange>, area: string) => {
    if (area !== 'local') return;
    const schema = changes[KEY_SCHEMA];
    const schemaRolledBack = !!schema && ((schema.newValue as number | undefined) ?? 0) < SCHEMA_VERSION;
    const legacyWritten = changes[KEY_BOOKMARKS]?.newValue !== undefined;
    const folders = changes[KEY_FOLDERS]?.newValue;
    const emptyFolderWritten = Array.isArray(folders) && (folders as Folder[]).some((f) => f?.id === '');
    if (schemaRolledBack || legacyWritten || emptyFolderWritten) {
      migrationReady = false;
      recoveryRequested = false;
      migrationVersion++;
    }
  };
  const events = migrationEvents;
  events.addListener(listener);
  unwatchMigration = () => events.removeListener(listener);
}

let localMigrationRunner: (() => Promise<void>) | null = null;
/** background service worker 自身が移行を再試行できるよう、起動時に登録する (worker から自分への sendMessage は届かないため) */
export function setLocalMigrationRunner(fn: (() => Promise<void>) | null): void {
  localMigrationRunner = fn;
}

function requestStorageMigration(onLocalError?: (error: unknown) => void): void {
  if (recoveryRequested) return;
  recoveryRequested = true;
  if (localMigrationRunner) {
    void localMigrationRunner().catch((error) => {
      recoveryRequested = false;
      onLocalError?.(error);
    });
    return;
  }
  void chrome.runtime.sendMessage({ type: 'migrateStorage' }).catch((error) => console.error(error));
}

/** スキーマが 3 以上で、旧キー bookmarks も未修復の空 ID フォルダも残っていなければ完了。 */
async function migrationDone(): Promise<boolean> {
  // 全キーの一覧 (ポストの数だけある) は取らず、旧キー bookmarks の有無は同じ get で確かめる
  const flags = await chrome.storage.local.get<Record<string, any>>([KEY_SCHEMA, KEY_FOLDERS, KEY_BOOKMARKS]);
  const version = (flags[KEY_SCHEMA] as number | undefined) ?? 0;
  const hasEmptyFolder = Array.isArray(flags[KEY_FOLDERS]) && (flags[KEY_FOLDERS] as Folder[]).some((f) => f.id === '');
  return version >= SCHEMA_VERSION && !(KEY_BOOKMARKS in flags) && !hasEmptyFolder;
}

function waitForMigration(): Promise<void> {
  return new Promise((resolve, reject) => {
    const events = chrome.storage.onChanged;
    const finish = (error?: unknown) => {
      clearTimeout(timer);
      events.removeListener(listener);
      if (error) reject(error);
      else resolve();
    };
    const check = () => void migrationDone().then((done) => {
      if (done) finish();
    }, finish);
    const listener = (changes: Record<string, chrome.storage.StorageChange>, area: string) => {
      if (area === 'local' && (KEY_SCHEMA in changes || KEY_BOOKMARKS in changes || KEY_FOLDERS in changes)) check();
    };
    // 時間切れのあとの操作では、裏方へもう一度頼む (裏方の移行が失敗して止まっている場合に備える)
    const timer = setTimeout(() => {
      recoveryRequested = false;
      finish(new StorageError('migration timed out'));
    }, 30_000);
    events.addListener(listener);
    requestStorageMigration((error) => finish(error));
    // 最初の読み出しと購読の間に完了した場合も取りこぼさない。
    check();
  });
}

/**
 * 裏方に移行を頼み、スキーマ 3 の完了を待つ。移すデータの無い保存領域だけは自分で初期化する。
 * スキーマ 3 でも旧キー bookmarks が残っていれば (旧版に戻して保存した)、回収が終わるまで待つ。
 * 待たずに進むと、書き出しが回収前のポストを落とし、全削除のあとに旧キーから復活するため。
 */
async function ensureMigrated(): Promise<void> {
  watchMigration();
  if (migrationReady) return;
  migrating ??= (async () => {
    while (!migrationReady) {
      const version = migrationVersion;
      // bookmarks の値まで読むのは、移行前か旧キーが残っているときだけ (ふだんはキーが無い)
      const flags = await chrome.storage.local.get<Record<string, any>>([KEY_SCHEMA, KEY_FOLDERS, KEY_BOOKMARKS]);
      if (version !== migrationVersion) continue;
      const hasEmptyFolder = Array.isArray(flags[KEY_FOLDERS]) && (flags[KEY_FOLDERS] as Folder[]).some((f) => f.id === '');
      if ((flags[KEY_SCHEMA] ?? 0) >= SCHEMA_VERSION) {
        if (KEY_BOOKMARKS in flags || hasEmptyFolder) await waitForMigration();
      } else if (!(KEY_BOOKMARKS in flags) && !hasEmptyFolder && (flags[KEY_SCHEMA] === 2 || !(KEY_FOLDERS in flags))) {
        await chrome.storage.local.set({ [KEY_SCHEMA]: SCHEMA_VERSION, [KEY_REPAIRED]: true });
      } else {
        await waitForMigration();
      }
      if (version === migrationVersion) migrationReady = true;
    }
  })().finally(() => { migrating = undefined; });
  await migrating;
}

/** 新形式のポストの所属だけを修復し、変わったキーと受け皿を保存する。 */
export async function repairFolderIds(): Promise<void> {
  await serial(async () => {
    const folders = await readAllFolders();
    const map = await readMap();
    const repaired = repairedFolderData(map, folders);
    await chrome.storage.local.set({
      ...changedBookmarks(map, repaired.map),
      ...(jsonEq(folders, repaired.folders) ? {} : { [KEY_FOLDERS]: repaired.folders }),
      [KEY_REPAIRED]: true,
    });
  });
}

/** 空文字のフォルダ ID を安定して置き換える ID の基本名 (同じバックアップを再取り込みしても重複しない) */
export const EMPTY_FOLDER_ID_FALLBACK = 'imported_empty_folder';

/** オブジェクトのキーを辞書順に揃えた決定的な JSON 文字列を作る (バックアップ出典指紋用) */
function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map((item) => (item === undefined ? 'null' : canonicalJson(item))).join(',')}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(',')}}`;
}

/** 文字列から衝突しにくい決定的な 128bit 指紋 (32 桁 hex) を作る (同一バックアップ再取り込みの識別用) */
function fingerprintText(input: string): string {
  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b9;
  let h3 = 0x243f6a88;
  let h4 = 0xb7e15162;
  for (let i = 0; i < input.length; i++) {
    const ch = input.charCodeAt(i);
    h1 = Math.imul(h1 ^ ch, 0x01000193) >>> 0;
    h2 = Math.imul(h2 ^ ((ch + i) & 0xffff), 0x85ebca6b) >>> 0;
    h3 = Math.imul((h3 ^ ch) + (h1 & 0xff), 0xc2b2ae35) >>> 0;
    h4 = Math.imul(h4 ^ ((ch * 31 + i) & 0xffff), 0x27d4eb2f) >>> 0;
  }
  return [h1, h2, h3, h4].map((n) => n.toString(16).padStart(8, '0')).join('');
}

const cmpStr = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

/** 取り込み JSON の正規化データ全体 (snapshot を含む) と exportedAt から、同一バックアップの再取り込みだけ一致する出典印を作る */
function buildImportSourceTag(exportedAt: unknown, folders: readonly Folder[], bookmarks: readonly Bookmark[]): string {
  const sortedFolders = [...folders].sort((a, b) =>
    cmpStr(
      `${a.accountId ?? UNKNOWN_ACCOUNT_ID}\u0000${a.id}\u0000${a.name}\u0000${a.order}`,
      `${b.accountId ?? UNKNOWN_ACCOUNT_ID}\u0000${b.id}\u0000${b.name}\u0000${b.order}`,
    ),
  );
  const sortedBookmarks = [...bookmarks]
    .map((b) => ({ ...b, folderIds: [...b.folderIds].sort(cmpStr) }))
    .sort((a, b) =>
      cmpStr(
        `${a.accountId}\u0000${a.tweetId}\u0000${a.savedAt}`,
        `${b.accountId}\u0000${b.tweetId}\u0000${b.savedAt}`,
      ),
    );
  const exp = typeof exportedAt === 'number' && Number.isFinite(exportedAt) ? exportedAt : null;
  const payload = canonicalJson({ exportedAt: exp, folders: sortedFolders, bookmarks: sortedBookmarks });
  return `import:${exp ?? 'none'}:${fingerprintText(payload)}`;
}

/** 空 ID フォルダの出典キー (アカウント + バックアップの出典印 + フォルダ属性。別バックアップの同名空 ID と区別する) */
const emptyFolderOriginKey = (accountId: string, folder: Folder, sourceTag: string): string =>
  `${accountId}\u0000${sourceTag}\u0000${folder.name}\u0000${folder.icon}\u0000${folder.color ?? ''}`;

/**
 * フォルダ配列とブックマークの空文字フォルダ ID ('') を、アカウント・出典単位で衝突しない非空 ID へ置き換える。
 * - `provenance` に同じ出典 (`sourceTag` + アカウント + 名前・アイコン・色) の割当先 ID が記録されており、
 *   他出典に所有されていなければ同一バックアップの再取り込みとして再利用する。
 * - 別バックアップ (別 `sourceTag`) や未記録の場合は、既存フォルダ ID・同一セット ID・他出典の割当先 ID をすべて避けて
 *   新しい ID を割り当て、同名・同色・同アイコンの別バックアップでも既存フォルダを上書きしない。
 */
function replaceEmptyFolderIds(
  folders: Folder[],
  bookmarks: Bookmark[],
  existingFolders: readonly Folder[] = [],
  provenance: Readonly<Record<string, string>> = {},
  sourceTag = 'stored',
): { folders: Folder[]; bookmarks: Bookmark[]; provenance: Record<string, string>; changed: boolean } {
  const emptyEntries: { index: number; accountId: string; folder: Folder; occurrence: number }[] = [];
  const countByAccount = new Map<string, number>();
  for (let i = 0; i < folders.length; i++) {
    const f = folders[i];
    if (f.id !== '') continue;
    const accountId = f.accountId ?? UNKNOWN_ACCOUNT_ID;
    const occurrence = countByAccount.get(accountId) ?? 0;
    countByAccount.set(accountId, occurrence + 1);
    emptyEntries.push({ index: i, accountId, folder: f, occurrence });
  }
  const nextProvenance: Record<string, string> = { ...provenance };
  if (emptyEntries.length === 0) return { folders, bookmarks, provenance: nextProvenance, changed: false };

  // 同一アカウントに空 ID フォルダが複数あっても、1 件ごとに衝突しない別の ID を割り当てる (重複 ID を作らない)
  const chosenByIndex = new Map<number, string>();
  const primaryByAccount = new Map<string, string>();
  const usedIdsByAccount = new Map<string, Set<string>>();
  for (const entry of emptyEntries) {
    const { index, accountId, folder: emptyFolder, occurrence } = entry;
    let sameSetIds = usedIdsByAccount.get(accountId);
    if (!sameSetIds) {
      sameSetIds = new Set(
        folders.filter((f) => (f.accountId ?? UNKNOWN_ACCOUNT_ID) === accountId && f.id !== '').map((f) => f.id),
      );
      usedIdsByAccount.set(accountId, sameSetIds);
    }
    const existingIds = new Set(
      existingFolders.filter((f) => (f.accountId ?? UNKNOWN_ACCOUNT_ID) === accountId && f.id !== '').map((f) => f.id),
    );
    const originTag = occurrence === 0 ? sourceTag : `${sourceTag}#${occurrence}`;
    const originKey = emptyFolderOriginKey(accountId, emptyFolder, originTag);
    const reservedByOtherOrigins = new Set(
      Object.entries(nextProvenance)
        .filter(([k]) => k.startsWith(`${accountId}\u0000`) && k !== originKey)
        .map(([, v]) => v),
    );
    const recorded = nextProvenance[originKey];
    let chosen: string;
    if (typeof recorded === 'string' && recorded !== '' && !sameSetIds.has(recorded) && !reservedByOtherOrigins.has(recorded)) {
      chosen = recorded;
    } else {
      let suffix = 1;
      let candidate = EMPTY_FOLDER_ID_FALLBACK;
      while (sameSetIds.has(candidate) || existingIds.has(candidate) || reservedByOtherOrigins.has(candidate)) {
        suffix++;
        candidate = `${EMPTY_FOLDER_ID_FALLBACK}_${suffix}`;
      }
      chosen = candidate;
      nextProvenance[originKey] = chosen;
    }
    sameSetIds.add(chosen);
    chosenByIndex.set(index, chosen);
    if (!primaryByAccount.has(accountId)) primaryByAccount.set(accountId, chosen);
  }

  const remapRef = (accountId: string, id: string): string =>
    id === '' ? (primaryByAccount.get(accountId) ?? id) : id;
  const nextFolders = folders.map((f, i) => {
    const accountId = f.accountId ?? UNKNOWN_ACCOUNT_ID;
    const id = chosenByIndex.get(i) ?? f.id;
    const parentId = f.parentId === '' ? (primaryByAccount.get(accountId) ?? f.parentId) : f.parentId;
    if (id === f.id && parentId === f.parentId) return f;
    return { ...f, id, ...(parentId !== undefined ? { parentId } : {}) };
  });
  const nextBookmarks = bookmarks.map((b) => {
    const accountId = b.accountId ?? UNKNOWN_ACCOUNT_ID;
    if (!b.folderIds.includes('')) return b;
    const remapped = b.folderIds.map((id) => remapRef(accountId, id)).filter((id) => id !== '');
    return { ...b, folderIds: normalizeFolderIds(remapped) };
  });
  return { folders: nextFolders, bookmarks: nextBookmarks, provenance: nextProvenance, changed: true };
}

/** 移行前にも書き込まずに所属を修復し、ポストの内容が変わらないことを検証する。 */
function repairedFolderData(
  raw: unknown,
  rawFolders: unknown,
  provenance: Readonly<Record<string, string>> = {},
): { map: BookmarkMap; folders: Folder[]; provenance: Record<string, string>; provenanceChanged: boolean } {
  const map = (raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}) as BookmarkMap;
  const origFolders = (Array.isArray(rawFolders) ? rawFolders : []) as Folder[];
  const replaced = replaceEmptyFolderIds(origFolders, Object.values(map), [], provenance);
  const folders = replaced.changed ? sanitizeParents(replaced.folders) : replaced.folders;
  const resolverOf = replaced.changed ? ancestorResolvers(foldersByAccount(folders)) : undefined;
  const workMap: BookmarkMap = replaced.changed
    ? Object.fromEntries(Object.keys(map).map((k, i) => [k, replaced.bookmarks[i]]))
    : map;
  const out: BookmarkMap = {};
  let changed = replaced.changed ? 1 : 0;
  const needInbox = new Set<string>();
  for (const [k, b] of Object.entries(workMap)) {
    const normalized = normalizeFolderIds(Array.isArray(b?.folderIds) ? b.folderIds : []);
    const memberships = resolverOf ? resolverOf(b.accountId ?? UNKNOWN_ACCOUNT_ID)(normalized) : normalized;
    const ids = b.archived ? [] : memberships;
    const same = Array.isArray(b?.folderIds) && jsonEq(ids, b.folderIds);
    out[k] = same ? b : { ...b, folderIds: ids };
    if (!same) changed++;
    if (ids.includes(INBOX_ID)) needInbox.add(b.accountId ?? UNKNOWN_ACCOUNT_ID);
  }
  const bad = () => new StorageError('repair check failed');
  const keys = Object.keys(map);
  if (keys.length !== Object.keys(out).length) throw bad();
  for (const k of keys) {
    const { folderIds: _a, ...rest } = out[k];
    const { folderIds: _b, ...orig } = map[k];
    if (!jsonEq(rest, orig)) throw bad();
  }
  if (changed === 0) {
    return { map: out, folders, provenance: replaced.provenance, provenanceChanged: replaced.changed };
  }
  // 「未分類」に入ったポストがあるアカウントには、受け皿のフォルダ (名前なし = 表示時に解決) を用意する
  const nextFolders = [...folders];
  for (const accountId of needInbox) {
    const mineF = nextFolders.filter((f) => (f.accountId ?? UNKNOWN_ACCOUNT_ID) === accountId);
    if (mineF.some((f) => f.id === INBOX_ID)) continue;
    nextFolders.push({ id: INBOX_ID, name: '', icon: 'ti-star', order: mineF.reduce((m, f) => Math.max(m, f.order), -1) + 1, accountId });
  }
  return { map: out, folders: nextFolders, provenance: replaced.provenance, provenanceChanged: replaced.changed };
}

// ---- 読み書きの共通部品 (scope のデータだけを扱う) ----

async function readAllFolders(): Promise<Folder[]> {
  await ensureMigrated();
  return read<Folder[]>(KEY_FOLDERS, []);
}
/** 指定したアカウントのポストの保存キー (省略時は全アカウント)。アカウント ID と tweetId の区切りが曖昧なキーは値で確かめる */
async function keysOf(accountId?: string): Promise<string[]> {
  await ensureMigrated();
  const keys = (await chrome.storage.local.getKeys()).filter((key) => key.startsWith('bm:'));
  return accountId === undefined ? keys : exactKeysOf(keys, accountId);
}

/**
 * ':' が 2 個以上ある保存キー。旧版の取り込みで受け付けた ':' 入りの ID (例: アカウント 'sample:old') があると、
 * キーだけでは、どこまでがアカウント ID か決まらない (bm:sample:old:1 は sample の old:1 かもしれない)
 */
const ambiguousKey = (key: string): boolean => key.indexOf(':', 3) !== key.lastIndexOf(':');

/**
 * 保存キーごとのアカウント ID (キーの並びの順)。ふつうのキーはキーから決め (値は読まない)、
 * 曖昧なキーだけ値を読んで accountId を確かめる。値の無いキーは undefined
 */
async function accountIdsOfKeys(keys: readonly string[]): Promise<(string | undefined)[]> {
  const ambiguous = keys.filter(ambiguousKey);
  const values = ambiguous.length ? await readMany(ambiguous.map((key) => key.slice(3))) : {};
  return keys.map((key) => (ambiguousKey(key) ? values[key.slice(3)]?.accountId : key.slice(3, key.indexOf(':', 3))));
}

/** キーの一覧から、指定したアカウントのものだけを選ぶ。前方一致だけでは 'sample' と 'sample:old' を区別できないため、曖昧なキーは値で確かめる */
async function exactKeysOf(keys: readonly string[], accountId: string): Promise<string[]> {
  const prefix = 'bm:' + accountId + ':';
  const candidates = keys.filter((key) => key.startsWith(prefix));
  if (!candidates.some(ambiguousKey)) return candidates;
  const owners = await accountIdsOfKeys(candidates);
  return candidates.filter((_, index) => owners[index] === accountId);
}

async function readMany(keys: string[]): Promise<BookmarkMap> {
  await ensureMigrated();
  if (!keys.length) return {};
  const data = await chrome.storage.local.get(keys.map((key) => 'bm:' + key));
  return Object.fromEntries(Object.entries(data).map(([key, b]) => [key.slice(3), b as Bookmark]));
}

async function readOne(accountId: string, tweetId: string): Promise<Bookmark | undefined> {
  await ensureMigrated();
  return read<Bookmark | undefined>(storageKey(accountId, tweetId), undefined);
}

async function readMap(accountId?: string): Promise<BookmarkMap> {
  const keys = await keysOf(accountId);
  return readMany(keys.map((key) => key.slice(3)));
}

/** フォルダと対象のポストを一緒に読み、別画面のフォルダ変更を待つ隙間を作らない。 */
async function readFoldersAndMap(keys: string[]): Promise<{ folders: Folder[]; map: BookmarkMap }> {
  await ensureMigrated();
  const data = await chrome.storage.local.get<Record<string, any>>([KEY_FOLDERS, ...keys.map((key) => 'bm:' + key)]);
  return {
    folders: data[KEY_FOLDERS] ?? [],
    map: Object.fromEntries(keys.filter((key) => data['bm:' + key]).map((key) => [key, data['bm:' + key]])),
  };
}

/**
 * アカウントごとの祖先の補い方を、必要になったアカウントの分だけ 1 回ずつ作る。
 * ポストのループで withAncestors を呼ぶと、ポストごとにフォルダの木をたどり直すため
 */
function ancestorResolvers(byAccount: Map<string, Folder[]>): (accountId: string) => (ids: readonly string[]) => string[] {
  const resolvers = new Map<string, (ids: readonly string[]) => string[]>();
  return (accountId) => {
    let resolve = resolvers.get(accountId);
    if (!resolve) {
      resolve = withAncestorResolver(byAccount.get(accountId) ?? []);
      resolvers.set(accountId, resolve);
    }
    return resolve;
  };
}

/** 同じ ID が同じ順に並んでいるか (同じなら、ポストを複製しない) */
const sameIdOrder = (a: readonly string[], b: readonly string[]): boolean =>
  a.length === b.length && a.every((id, index) => id === b[index]);

/** 値が変わったポストだけを set の項目にする。本文と画像の複製は行わない。 */
function changedBookmarks(before: BookmarkMap, after: BookmarkMap): BookmarkMap {
  const changed: BookmarkMap = {};
  for (const [key, b] of Object.entries(after)) {
    const prev = before[key];
    if (prev === b) continue;
    if (prev && prev.accountId === b.accountId && prev.tweetId === b.tweetId && prev.savedAt === b.savedAt
      && prev.archived === b.archived && prev.archivedAt === b.archivedAt
      && prev.snapshot === b.snapshot && prev.folderIds.length === b.folderIds.length
      && prev.folderIds.every((id, index) => id === b.folderIds[index])) continue;
    changed['bm:' + key] = b;
  }
  return changed;
}

/** set と削除を同時に行う場合は、途中停止でデータが消えない順にする。 */
async function writeBookmarkChanges(
  before: BookmarkMap,
  after: BookmarkMap,
  extra: Record<string, unknown> = {},
  extraRemove: string[] = [],
): Promise<void> {
  const removed = [...Object.keys(before).filter((key) => !(key in after)).map((key) => 'bm:' + key), ...extraRemove];
  const items = { ...changedBookmarks(before, after), ...extra };
  // 消すだけのときは、空の set を呼ばない (変更の通知と書き込みを 1 回減らす)
  if (Object.keys(items).length) await chrome.storage.local.set(items);
  if (removed.length) await chrome.storage.local.remove(removed);
}

/** ポストのループで全アカウントのフォルダを絞り直さず、同じ一覧を使い回す。 */
function foldersByAccount(folders: Folder[]): Map<string, Folder[]> {
  const groups = new Map<string, Folder[]>();
  for (const f of folders) {
    const accountId = f.accountId ?? UNKNOWN_ACCOUNT_ID;
    const group = groups.get(accountId);
    if (group) group.push(f);
    else groups.set(accountId, [f]);
  }
  return groups;
}
const mine = (f: Folder) => f.accountId === scope;
/** 指定したアカウントのフォルダだけを取る述語 (書き込みの範囲を、呼び出し時点の scope に固定するため) */
const mineOf = (accountId: string) => (f: Folder) => f.accountId === accountId;
/** scope のフォルダ */
const readFolders = async () => (await readAllFolders()).filter(mine);
/** 指定したアカウントのフォルダを差し替えて保存する (他のアカウントのフォルダは触らない。scope に依存しない) */
async function writeFoldersOf(accountId: string, all: Folder[], list: Folder[]): Promise<void> {
  const others = all.filter((f) => f.accountId !== accountId);
  await write(KEY_FOLDERS, [...others, ...list.map((f) => ({ ...f, accountId }))]);
}

function newId(): string {
  return `f_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
}

function normalizeName(name: string): string {
  const n = name.trim();
  if (!n) throw new StorageError(t('errEmptyName'));
  return n;
}

function checkIcon(icon: string): void {
  if (!(ICONS as readonly string[]).includes(icon)) throw new StorageError(t('errInvalidIcon'));
}

function checkColor(color: string): void {
  if (!(COLORS as readonly string[]).includes(color)) throw new StorageError(t('errInvalidColor'));
}

/** 「すべて」+ 保存済みフォルダ (order 昇順) */
export async function listFolders(): Promise<Folder[]> {
  return folderList(await readFolders());
}

/** 読み込み済みのフォルダを、組み込み・未分類・ツリーの表示順に並べる。 */
function folderList(folders: Folder[]): Folder[] {
  // 「未分類」は常に「すべて」の次。残りは、ツリーの表示順 (親 → 子 → 孫。同じ親の中は order 昇順)
  const userFolders = folders.filter(f => f.id !== INBOX_ID);
  return [ALL_FOLDER, ...folders.filter(f => f.id === INBOX_ID), ...flattenFolders(userFolders).map(r => r.folder)];
}

/** 指定したアカウントのフォルダを作る (scope は使わない。service worker の MCP 書き込みが画面の範囲を動かさないため) */
export function createFolderOf(
  accountId: string,
  input: { name: string; icon?: string; color?: string; parentId?: string },
  guard?: () => Promise<void> | void,
  requireExistingAccount = false,
  beforeWrite?: () => void,
): Promise<Folder> {
  return serial(async () => {
    const name = normalizeName(input.name);
    const icon = input.icon ?? FOLDER_ICON;
    checkIcon(icon);
    const all = await readAllFolders();
    const folders = all.filter(f => f.accountId === accountId);
    if (!canParent(folders, undefined, input.parentId, accountId)) throw new StorageError(t('errInvalidImport'));
    const folder: Folder = {
      id: newId(),
      name,
      icon,
      order: folders.filter(f => f.parentId === input.parentId).reduce((m, f) => Math.max(m, f.order), -1) + 1,
      ...(input.parentId ? { parentId: input.parentId } : {}),
      accountId,
    };
    if (input.color !== undefined) {
      checkColor(input.color);
      folder.color = input.color;
    }
    // 読み出しの前の確認 (失敗したら何も書かない)。アカウントが削除されていれば、その下にはフォルダを作らない
    if (guard) await guard();
    if (requireExistingAccount && !isValidMcpId(accountId)) {
      throw new FolderOpError('INVALID_PARAMS', 'accountId の値が正しくありません');
    }
    if (requireExistingAccount && !(await listedAccountIds(all)).has(accountId)) {
      throw new FolderOpError('NOT_FOUND', 'account not found');
    }
    // 設定の確認と保存を同じロックの中で行う。確認のあとに設定オフが確定しても、その後の保存は行われない
    await withSettingsLock(async () => {
      if (guard) await guard();
      // 保存の直前の同期の確認 (await を挟まず、続けて set を呼ぶ)
      beforeWrite?.();
      await writeFoldersOf(accountId, all, [...folders, folder]);
    });
    return folder;
  });
}

/** 保存済みのアカウント・ブックマーク・フォルダから、アカウント ID の集合を作る (全員が同じ判定を使うための唯一の定義) */
function accountIdsOf(accounts: Record<string, Account>, folders: Folder[], bookmarkAccountIds: Iterable<string>): Set<string> {
  const ids = new Set<string>(Object.values(accounts).map((a) => a.id));
  for (const id of bookmarkAccountIds) ids.add(id);
  for (const f of folders) ids.add(f.accountId ?? UNKNOWN_ACCOUNT_ID);
  // ':' を含む ID は保存キーを壊すので、一覧にも先にも出さない
  return new Set([...ids].filter((id) => isValidMcpId(id)));
}

/**
 * 保存キー bm:<accountId>:<tweetId> から、アカウントごとのポストの件数を数える (ふつうのキーは値を読まない)。
 * キーの並びの順に数える (値を読んで数えていたときと同じ順になり、同じ時刻のアカウントの並びも変わらない)。
 * ':' 入りの旧 ID で区切りが曖昧なキーだけ、値の accountId で数える
 */
async function countByAccount(keys: readonly string[]): Promise<Map<string, number>> {
  const counts = new Map<string, number>();
  for (const accountId of await accountIdsOfKeys(keys)) {
    if (accountId === undefined) continue;
    counts.set(accountId, (counts.get(accountId) ?? 0) + 1);
  }
  return counts;
}

/** フォルダ作成の先として有効なアカウントの ID の集合。listMcpAccounts と同じ集合を返す */
export async function listedAccountIds(folders?: Folder[]): Promise<Set<string>> {
  const [accounts, all, keys] = await Promise.all([
    read<Record<string, Account>>(KEY_ACCOUNTS, {}),
    folders ?? readAllFolders(),
    keysOf(),
  ]);
  return accountIdsOf(accounts, all, (await countByAccount(keys)).keys());
}

/**
 * MCP の list_accounts が返すアカウント。listedAccountIds と同じ集合 (保存のみのアカウントも、フォルダのみのアカウントも含む) を、
 * 1 回の読み出しで作る。画面の切替メニュー用の listAccounts は、これまでどおり変えない。
 */
export async function listMcpAccounts(): Promise<AccountSummary[]> {
  const [accounts, folders, keys] = await Promise.all([
    read<Record<string, Account>>(KEY_ACCOUNTS, {}),
    readAllFolders(),
    keysOf(),
  ]);
  // 件数はキーの一覧だけから数える (ポストの値は読まない)
  const counts = await countByAccount(keys);
  const byId = new Map(Object.values(accounts).map((a) => [a.id, a] as const));
  const out: AccountSummary[] = [...accountIdsOf(accounts, folders, counts.keys())].map((id) => ({
    account: id === UNKNOWN_ACCOUNT_ID ? UNKNOWN_ACCOUNT : byId.get(id) ?? { id, handle: id, lastSeenAt: 0 },
    count: counts.get(id) ?? 0,
  }));
  const rank = (a: AccountSummary) => (a.account.id === UNKNOWN_ACCOUNT_ID ? -Infinity : a.account.lastSeenAt);
  return out.sort((a, b) => rank(b) - rank(a));
}

export function createFolder(input: {
  name: string;
  icon?: string;
  color?: string;
  parentId?: string;
}): Promise<Folder> {
  const target = scope;
  if (shouldRelayToBackground()) return relayStorageOp<Folder>('createFolder', { accountId: target, input });
  return createFolderOf(target, input);
}

/** 指定したアカウントの保存済みフォルダ (省略時は全アカウント)。組み込みの「すべて」は含まない。「未分類」の受け皿の記録は含みうる */
export async function listFoldersOf(accountId?: string): Promise<Folder[]> {
  const all = await readAllFolders();
  return accountId === undefined ? all : all.filter(f => f.accountId === accountId);
}

export function updateFolder(
  id: string,
  patch: { name?: string; icon?: string; color?: string | null; parentId?: string | null },
): Promise<Folder> {
  const target = scope;
  if (shouldRelayToBackground()) return relayStorageOp<Folder>('updateFolder', { accountId: target, id, patch });
  return updateFolderOf(target, id, patch);
}

/** 指定したアカウントのフォルダを更新する (background の代理実行用。scope は使わない) */
export function updateFolderOf(
  target: string,
  id: string,
  patch: { name?: string; icon?: string; color?: string | null; parentId?: string | null },
): Promise<Folder> {
  const isMine = mineOf(target);
  return serial(async () => {
    if (isBuiltinFolder(id)) throw new StorageError(t('errBuiltinImmutable'));
    const all = await readAllFolders();
    const folders = all.filter(isMine);
    const idx = folders.findIndex((f) => f.id === id);
    if (idx < 0) throw new StorageError(t('errNotFound'));
    const next: Folder = { ...folders[idx] };
    if (patch.name !== undefined) next.name = normalizeName(patch.name);
    if (patch.icon !== undefined) {
      checkIcon(patch.icon);
      next.icon = patch.icon;
    }
    if (patch.color !== undefined) {
      if (patch.color === null) delete next.color;
      else {
        checkColor(patch.color);
        next.color = patch.color;
      }
    }
    // 付け替えの前の祖先。付け替えたあとの木からは求められない
    const oldAncestorIds = patch.parentId !== undefined ? ancestors(folders, id).map(f => f.id) : [];
    if (patch.parentId !== undefined) {
      if (!canParent(folders, id, patch.parentId, target)) throw new StorageError(t('errInvalidImport'));
      if (patch.parentId) next.parentId = patch.parentId; else delete next.parentId;
      // 親が変わったら、新しい親の子の末尾に置く
      if (next.parentId !== folders[idx].parentId) {
        next.order = folders.filter(f => f.parentId === next.parentId).reduce((m, f) => Math.max(m, f.order), -1) + 1;
      }
    }
    folders[idx] = next;
    if (patch.parentId !== undefined) await writeReparented(target, all, folders, id, oldAncestorIds);
    else await writeFoldersOf(target, all, folders);
    return next;
  });
}

/** フォルダを削除したときに消える、フォルダ (子・孫を含む) と、所属が外れるポストの数。保存は変えない */
export async function folderDeletionImpact(id: string): Promise<{ folders: number; posts: number }> {
  const folders = await readFolders();
  const ids = new Set([id, ...descendants(folders, id).map(f => f.id)]);
  const posts = (await listBookmarks()).filter(b => b.folderIds.some(fid => ids.has(fid))).length;
  return { folders: folders.filter(f => ids.has(f.id)).length, posts };
}

/**
 * 親を付け替えたときの保存。動かしたフォルダ (子孫を含む) に入っているポストだけ、新しい木で祖先に入れ直す。
 * 古い祖先のうち新しい祖先に含まれないものは外す。祖先への所属は、直接選んだものと区別できないため。
 * 他のフォルダの祖先として必要な ID は、withAncestors で戻る。フォルダとポストを 1 回の書き込みで保存する
 */
async function writeReparented(
  accountId: string,
  all: Folder[],
  folders: Folder[],
  movedId: string,
  oldAncestorIds: string[],
): Promise<void> {
  const resolveMemberships = reparentedFolderResolver(folders, movedId, oldAncestorIds);
  const map = await readMap(accountId);
  const before = { ...map };
  for (const [k, b] of Object.entries(map)) {
    if (b.accountId === accountId && !b.archived) map[k] = { ...b, folderIds: resolveMemberships(b.folderIds) };
  }
  await writeBookmarkChanges(before, map, { [KEY_FOLDERS]: [...all.filter(f => f.accountId !== accountId), ...folders] });
}

/** フォルダを、子・孫ごと 1 回の書き込みで削除する。残る祖先への所属は保つ。所属がすべて無くなったポストは、未分類に入る */
export function deleteFolder(id: string): Promise<void> {
  const target = scope;
  const isMine = mineOf(target);
  return serial(async () => {
    if (isBuiltinFolder(id)) throw new StorageError(t('errBuiltinImmutable'));
    const [all, provenance] = await Promise.all([
      readAllFolders(),
      read<Record<string, string>>(KEY_EMPTY_FOLDER_MAP, {}),
    ]);
    const folders = all.filter(isMine);
    if (!folders.some(f => f.id === id)) throw new StorageError(t('errNotFound'));
    const removed = new Set([id, ...descendants(folders, id).map(f => f.id)]);
    const next = all.filter(f => !isMine(f) || !removed.has(f.id));
    const map = await readMap(target);
    const before = { ...map };
    for (const [k, b] of Object.entries(map)) {
      if (b.accountId === target && !b.archived) {
        map[k] = { ...b, folderIds: normalizeFolderIds(withoutDeletedFolders(b.folderIds, removed)) };
      }
    }
    const needsInbox = Object.values(map).some(b => b.accountId === target && b.folderIds.includes(INBOX_ID));
    if (needsInbox && !next.some(f => isMine(f) && f.id === INBOX_ID)) {
      next.push({ id: INBOX_ID, name: '', icon: 'ti-star', order: 0, accountId: target });
    }
    // 削除したフォルダ ID に紐づく空 ID 出典対応を外し、後日その ID を別フォルダが使っても再取り込みで上書きされないようにする
    let provChanged = false;
    for (const [key, mappedId] of Object.entries(provenance)) {
      if (key.startsWith(`${target}\u0000`) && removed.has(mappedId)) {
        delete provenance[key];
        provChanged = true;
      }
    }
    await writeBookmarkChanges(before, map, {
      [KEY_FOLDERS]: next,
      ...(provChanged ? { [KEY_EMPTY_FOLDER_MAP]: provenance } : {}),
    });
  });
}

// ---- Bookmarks ----

export async function listBookmarks(): Promise<Bookmark[]> {
  return Object.values(await readMap(scope));
}

/** 全アカウントの保存済みポストの tweetId (画像キャッシュの掃除用: どのアカウントにも無いポストの画像は消してよい) */
export async function listAllTweetIds(): Promise<Set<string>> {
  const keys = await keysOf();
  const ids = new Set<string>();
  const ambiguous: string[] = [];
  for (const key of keys) {
    const body = key.slice(3);
    const first = body.indexOf(':');
    if (first === -1) continue;
    // 旧 JSON 取り込み等でコロンを含む ID が混ざる場合だけ実体を読んで厳密な tweetId を取る
    if (body.indexOf(':', first + 1) === -1) ids.add(body.slice(first + 1));
    else ambiguous.push(body);
  }
  if (ambiguous.length > 0) {
    const map = await readMany(ambiguous);
    for (const b of Object.values(map)) ids.add(b.tweetId);
  }
  return ids;
}

/** 全アカウントのブックマーク (画像キャッシュの post.json 用)。書き込み用ではない */
export async function listAllBookmarks(): Promise<Bookmark[]> {
  return Object.values(await readMap());
}

/** 保存済みポストの tweetId 一覧 (取り込み件数の計算用) */
export async function getSavedIds(accountId: string = scope): Promise<Set<string>> {
  const prefix = 'bm:' + accountId + ':';
  return new Set((await keysOf(accountId)).map((key) => key.slice(prefix.length)));
}

export async function getBookmark(tweetId: string): Promise<Bookmark | undefined> {
  return readOne(scope, tweetId);
}

/** 現在のアカウントのブックマークと保存世代を 1 回の読み出しで取得する (ポップオーバー用) */
export async function getBookmarkState(tweetId: string): Promise<{ bookmark: Bookmark; gen: string } | undefined> {
  await ensureMigrated();
  const key = bookmarkKey(scope, tweetId);
  const bmKey = storageKey(scope, tweetId);
  const res = (await chrome.storage.local.get([bmKey, KEY_GEN_EPOCH, KEY_GEN_MAP])) as Record<string, unknown>;
  const b = res[bmKey] as Bookmark | undefined;
  if (!b) return undefined;
  const epoch = typeof res[KEY_GEN_EPOCH] === 'number' && Number.isFinite(res[KEY_GEN_EPOCH]) ? res[KEY_GEN_EPOCH] : 0;
  const rawMap = res[KEY_GEN_MAP];
  const rawKeyGen = rawMap && typeof rawMap === 'object' && !Array.isArray(rawMap)
    ? (rawMap as Record<string, unknown>)[key]
    : undefined;
  const keyGen = typeof rawKeyGen === 'number' && Number.isFinite(rawKeyGen) ? rawKeyGen : 0;
  return { bookmark: b, gen: formatBookmarkGen(epoch, keyGen, b.savedAt) };
}

/** アカウントを引数で指定して読む。裏方 (service worker) が、画面のアカウントの範囲 (scope) を入れ替えずに読むための関数 */
export async function getBookmarkOf(accountId: string, tweetId: string): Promise<Bookmark | undefined> {
  const b = await readOne(accountId, tweetId);
  // キーと中身が食い違うレコードは、別のポストのものとして返さない
  return b && b.accountId === accountId && b.tweetId === tweetId ? b : undefined;
}

/** 指定したフォルダと、その子孫のすべての ID を返す。親子の Map を 1 回だけ作り、O(フォルダ数) で集める */
function collectWithDescendants(folders: readonly Folder[], ids: readonly string[]): Set<string> {
  const children = new Map<string, string[]>();
  for (const f of folders) {
    if (!f.parentId) continue;
    const list = children.get(f.parentId) ?? [];
    list.push(f.id);
    children.set(f.parentId, list);
  }
  const out = new Set<string>();
  const stack = [...ids];
  while (stack.length) {
    const id = stack.pop()!;
    if (out.has(id)) continue;
    out.add(id);
    for (const child of children.get(id) ?? []) stack.push(child);
  }
  return out;
}

/** 受け皿の作成を同期で計画し、ポストと同じ set にもまとめられるようにする。 */
function withInboxFolder(all: Folder[], accountId: string): Folder[] {
  const folders = all.filter((f) => f.accountId === accountId);
  if (folders.some((f) => f.id === INBOX_ID)) return all;
  const others = all.filter((f) => f.accountId !== accountId);
  return [...others, ...folders, {
    id: INBOX_ID, name: '', icon: 'ti-star',
    order: folders.reduce((m, f) => Math.max(m, f.order), -1) + 1, accountId,
  }];
}

/**
 * ポストの所属フォルダを設定する (保存)。INBOX_ID だけなら「未分類」として保存する。
 * 空配列も「未分類」として保存する (保存の解除は、明示的な removeBookmark だけ)。
 * 既存の savedAt / snapshot は、新規保存でなければ維持する。
 */
export function setBookmarkFolders(
  tweetId: string,
  folderIds: string[],
  snapshot: Bookmark['snapshot'],
  baseFolderIds?: string[],
): Promise<Bookmark> {
  const target = scope;
  if (shouldRelayToBackground()) {
    return relayStorageOp<Bookmark>('setBookmarkFolders', {
      accountId: target,
      tweetId,
      folderIds,
      snapshot,
      ...(baseFolderIds !== undefined ? { baseFolderIds } : {}),
    });
  }
  return setBookmarkFoldersOf(target, tweetId, folderIds, snapshot, baseFolderIds);
}

/** 指定したアカウントでポストの所属フォルダを設定する (background の代理実行用。scope は使わない) */
export function setBookmarkFoldersOf(
  target: string,
  tweetId: string,
  folderIds: string[],
  snapshot: Bookmark['snapshot'],
  baseFolderIds?: string[],
): Promise<Bookmark> {
  const isMine = mineOf(target);
  return serial(async () => {
    const { folders: all, map } = await readFoldersAndMap([bookmarkKey(target, tweetId)]);
    const accountFolders = all.filter(isMine);
    const prev = map[bookmarkKey(target, tweetId)];
    if (prev?.archived) return prev;
    // baseFolderIds が渡された既存ポストは差分適用とし、編集中に MCP 等が別フォルダへ追加した所属を消さない
    let targetIds = folderIds;
    if (baseFolderIds !== undefined && prev) {
      const baseSet = new Set(baseFolderIds.filter((id) => id !== INBOX_ID));
      const nextSet = new Set(folderIds.filter((id) => id !== INBOX_ID));
      const added = [...nextSet].filter((id) => !baseSet.has(id));
      const removed = new Set([...baseSet].filter((id) => !nextSet.has(id)));
      const kept = prev.folderIds.filter((id) => id !== INBOX_ID && !removed.has(id));
      targetIds = [...kept, ...added];
    }
    const ids = withAncestors(targetIds, accountFolders); // 「未分類」は他のフォルダと同時には持たない
    const nextFolders = ids.includes(INBOX_ID) ? withInboxFolder(all, target) : all;
    const b: Bookmark = {
      accountId: target,
      tweetId,
      folderIds: ids,
      savedAt: prev?.savedAt ?? Date.now(),
      snapshot: keepFullText(prev?.snapshot, snapshot),
    };
    await chrome.storage.local.set({
      [storageKey(target, tweetId)]: b,
      ...(nextFolders !== all ? { [KEY_FOLDERS]: nextFolders } : {}),
    });
    return b;
  });
}

/** patchBookmarkFolders の結果: 更新成功 / 別タブ削除 (未保存) / 別世代との競合 (最新の保存状態つき) */
export type PatchBookmarkResult =
  | { status: 'ok'; bookmark: Bookmark; gen: string }
  | { status: 'missing' }
  | { status: 'conflict'; current: Bookmark; gen: string };

/** removeBookmark の結果: 削除実行 / すでに未保存 / 別世代との競合 (最新の保存状態つき) */
export type RemoveBookmarkResult =
  | { status: 'removed' }
  | { status: 'missing' }
  | { status: 'conflict'; current: Bookmark; gen: string };

/**
 * ポストの所属フォルダに差分 (add / remove) を最新データへ排他下で適用する (x.com のポップオーバー用)。
 * - ポップオーバーを開いたあとに MCP や別タブが追加・解除したフォルダを上書きしない。
 * - `expectedGen` が渡されたとき、別タブで削除済みなら `missing`、別世代として再保存・復元済みなら `conflict` を返す。
 */
export function patchBookmarkFolders(
  tweetId: string,
  change: { add?: string[]; remove?: string[] },
  snapshot: Bookmark['snapshot'],
  expectedGen?: string,
): Promise<PatchBookmarkResult> {
  const target = scope;
  if (shouldRelayToBackground()) {
    return relayStorageOp<PatchBookmarkResult>('patchBookmarkFolders', {
      accountId: target,
      tweetId,
      change,
      snapshot,
      ...(expectedGen !== undefined ? { expectedGen } : {}),
    });
  }
  return patchBookmarkFoldersOf(target, tweetId, change, snapshot, expectedGen);
}

/** 指定したアカウントでポストの所属フォルダへ差分を適用する (background の代理実行用。scope は使わない) */
export function patchBookmarkFoldersOf(
  target: string,
  tweetId: string,
  change: { add?: string[]; remove?: string[] },
  snapshot: Bookmark['snapshot'],
  expectedGen?: string,
): Promise<PatchBookmarkResult> {
  const isMine = mineOf(target);
  return serial(async () => {
    const key = bookmarkKey(target, tweetId);
    const [{ folders: all, map }, { epoch, genMap }] = await Promise.all([
      readFoldersAndMap([key]),
      readGenState(),
    ]);
    const accountFolders = all.filter(isMine);
    const prev = map[key];
    const keyGen = typeof genMap[key] === 'number' && Number.isFinite(genMap[key]) ? genMap[key] : 0;
    if (prev?.archived) {
      return { status: 'conflict', current: prev, gen: formatBookmarkGen(epoch, keyGen, prev.savedAt) };
    }
    // 保存済みとして開いたポップオーバーからの遅延変更で、削除済みポストを復活させず、別世代も上書きしない
    if (expectedGen !== undefined) {
      if (!prev) return { status: 'missing' };
      const curGen = formatBookmarkGen(epoch, keyGen, prev.savedAt);
      if (curGen !== expectedGen) return { status: 'conflict', current: prev, gen: curGen };
    }
    // 画面が確定した解除 ID だけを差し引く (最新ツリーで子孫を再展開しない: 開いた後に MCP が親配下へ追加した子を消さないため)。
    // 未分類 (INBOX_ID) の明示追加時は、最新ツリーの葉の所属から解除対象を除き、付け替え後の親だけが残るのを防ぐ
    const removed = new Set(change.remove ?? []);
    const wantsInbox = (change.add ?? []).includes(INBOX_ID);
    const sourceIds = wantsInbox && prev
      ? leafMemberFolders(accountFolders, prev.folderIds.filter((id) => id !== INBOX_ID)).map((f) => f.id)
      : (prev?.folderIds ?? []);
    const base = sourceIds.filter((id) => !removed.has(id));
    // 追加先は最新ツリーに実在するフォルダ (または未分類) だけに絞る (開いている間に削除されたフォルダへ再所属させない)
    const liveIds = new Set(accountFolders.map((f) => f.id));
    const validAdd = (change.add ?? []).filter((id) => id === INBOX_ID || liveIds.has(id));
    const ids = withAncestors([...base, ...validAdd], accountFolders);
    const nextFolders = ids.includes(INBOX_ID) ? withInboxFolder(all, target) : all;
    const b: Bookmark = {
      accountId: target,
      tweetId,
      folderIds: ids,
      savedAt: prev?.savedAt ?? Date.now(),
      snapshot: keepFullText(prev?.snapshot, snapshot),
    };
    await chrome.storage.local.set({
      [storageKey(target, tweetId)]: b,
      ...(nextFolders !== all ? { [KEY_FOLDERS]: nextFolders } : {}),
    });
    return { status: 'ok', bookmark: b, gen: formatBookmarkGen(epoch, keyGen, b.savedAt) };
  });
}

/**
 * たたまれた状態の snapshot で保存し直すとき、すでに全文を取れている (truncated が偽で、本文が長い) 保存分の本文を、
 * たたまれた短い本文で上書きしない (v24)。引用は新しい snapshot に無ければ保存分を残す。翻訳の印は採用した本文に合わせる。
 */
export function keepFullText(prev: Bookmark['snapshot'] | undefined, next: Bookmark['snapshot']): Bookmark['snapshot'] {
  const merged = next.quote || !prev?.quote ? next : { ...next, quote: prev.quote };
  if (!prev || next.truncated !== true || prev.truncated === true || prev.text.length < next.text.length) return merged;
  const { truncated: _t, segments: _s, translated: _tr, ...rest } = merged;
  return { ...rest, text: prev.text, ...(prev.segments ? { segments: prev.segments } : {}), ...(prev.translated ? { translated: true } : {}), truncated: false };
}

/** 全文を取れていない (truncated が真の) 現在のアカウントのポスト */
export async function listTruncated(): Promise<Bookmark[]> {
  return (await listBookmarks()).filter((b) => !b.archived && b.snapshot.truncated === true);
}

/** 指定したアカウントの、全文を取れていないポスト (裏方の「いま取得する」用。他のアカウントの値は読まない。scope は使わない) */
export async function listTruncatedOf(accountId: string): Promise<Bookmark[]> {
  return Object.values(await readMap(accountId)).filter((b) => b.accountId === accountId && !b.archived && b.snapshot.truncated === true);
}

/** 全アカウントの、全文を取れていないポスト (裏方の取得用。書き込み用ではない) */
export async function listAllTruncated(): Promise<Bookmark[]> {
  return (await listAllBookmarks()).filter((b) => !b.archived && b.snapshot.truncated === true);
}

/**
 * 全文を取れたとき、保存してあるポストの text / segments / translated / truncated だけを更新する (v24)。
 * ほかの項目 (フォルダ、保存日時、メディアなど) は変えない。保存されていない / truncated が真でないポストは何もしない。
 * アカウントは引数で指定する (裏方は、画面のアカウントの範囲とは無関係に動かすため)。更新したら true
 */
export function refreshFullText(accountId: string, tweetId: string, full: { text: string; segments?: Segment[]; translated?: true }): Promise<boolean> {
  if (shouldRelayToBackground()) return relayStorageOp<boolean>('refreshFullText', { accountId, tweetId, full });
  return serial(async () => {
    const cur = await readOne(accountId, tweetId);
    if (!cur || cur.snapshot.truncated !== true || !full.text) return false;
    const { segments: _s, translated: _tr, ...rest } = cur.snapshot;
    const next = {
      ...cur,
      snapshot: {
        ...rest,
        text: full.text,
        ...(full.segments ? { segments: full.segments } : {}),
        ...(full.translated === true ? { translated: true } : {}),
        truncated: false,
      },
    };
    await write(storageKey(accountId, tweetId), next);
    return true;
  });
}

/**
 * 保存済みのポストの所属フォルダを、アカウントを引数で指定して足す・外す (MCP の書き込み v86)。
 * フォルダとポストは 1 回の読み出し (スナップショット) で取り、所属が実際に変わったポストだけを書く。
 * 未保存のポストは新しく作らず、missingTweetIds に返す。外すフォルダの子孫も一緒に外す (残すと withAncestors で親が戻るため)。
 * 空になったポストは「未分類」にし、必要なら受け皿のフォルダも変更したポストと同じ set で作る。scope は使わない (画面の範囲と競合しない)。
 * guard は、書き込みの直前に serial() の中で 1 回呼ぶ (失敗したら何も書かない。接続や設定が変わった古い要求を止めるため)。
 * updated は、所属が変わったポストの数。
 */
export function changeFoldersOf(
  accountId: string,
  tweetIds: string[],
  change: { add?: string[]; remove?: string[] },
  guard?: () => Promise<void> | void,
  beforeWrite?: () => void,
): Promise<{ updated: number; missingTweetIds: string[] }> {
  return changePostsOf(accountId, tweetIds, { add: change.add, remove: change.remove }, guard, beforeWrite);
}

/** MCP のアーカイブ操作。通常の所属変更からは呼べない独立した入口 */
export function changeArchiveOf(
  accountId: string,
  tweetIds: string[],
  archived: boolean,
  guard?: () => Promise<void> | void,
  beforeWrite?: () => void,
): Promise<{ updated: number; missingTweetIds: string[] }> {
  if (typeof archived !== 'boolean') throw new FolderOpError('INVALID_PARAMS', 'archived');
  return changePostsOf(accountId, tweetIds, { archived }, guard, beforeWrite);
}

function archiveTransition(b: Bookmark, archived: boolean, now: number): Bookmark {
  if (!!b.archived === archived) return b;
  if (archived) return { ...b, archived: true, archivedAt: now, folderIds: [] };
  const { archived: _flag, archivedAt: _time, ...active } = b;
  return { ...active, folderIds: [INBOX_ID] };
}

function changePostsOf(
  accountId: string,
  tweetIds: string[],
  change: { add?: string[]; remove?: string[]; archived?: boolean },
  guard?: () => Promise<void> | void,
  beforeWrite?: () => void,
): Promise<{ updated: number; missingTweetIds: string[] }> {
  return serial(async () => {
    assertKeyPart(accountId, 'accountId');
    const targets = [...new Set(tweetIds)];
    for (const tweetId of targets) assertKeyPart(tweetId, 'tweetId');
    if (targets.length > MCP_WRITE_MAX_POSTS) {
      throw new FolderOpError('INVALID_PARAMS', `1 回に扱えるのは ${MCP_WRITE_MAX_POSTS} 件までです`);
    }
    const add = [...new Set(change.add ?? [])];
    const remove = [...new Set(change.remove ?? [])];
    // フォルダと対象のポストを、1 回の読み出しでまとめて取る (間に別の書き込みが入らないように)
    const { folders: all, map } = await readFoldersAndMap(targets.map((tweetId) => bookmarkKey(accountId, tweetId)));
    const accountFolders = all.filter((f) => f.accountId === accountId);
    for (const id of [...add, ...remove]) {
      // 組み込み (すべて・未分類) は、フォルダ分けの対象にしない
      if (isBuiltinFolder(id) || id === INBOX_ID) {
        throw new FolderOpError('FORBIDDEN_FOLDER', `組み込みのフォルダは指定できません: ${id}`);
      }
      if (!accountFolders.some((f) => f.id === id)) throw new FolderOpError('NOT_FOUND', `フォルダが見つかりません: ${id}`);
    }
    // 外すフォルダの子孫も外す (残すと、withAncestors で親が戻るため)
    const removed = collectWithDescendants(accountFolders, remove);
    const items: Record<string, unknown> = {};
    const missingTweetIds: string[] = [];
    const archiveKeys: string[] = [];
    const now = Date.now();
    let updated = 0;
    let needInbox = false;
    for (const tweetId of targets) {
      const b = map[bookmarkKey(accountId, tweetId)];
      // 鍵と中身が食い違うレコードは、別のポストとして扱い、触らない
      if (!b || b.accountId !== accountId || b.tweetId !== tweetId) {
        missingTweetIds.push(tweetId);
        continue;
      }
      if (change.archived !== undefined) {
        const next = archiveTransition(b, change.archived, now);
        if (next === b) continue;
        items[storageKey(accountId, tweetId)] = next;
        archiveKeys.push(bookmarkKey(accountId, tweetId));
        needInbox = !change.archived;
        updated++;
        continue;
      }
      if (b.archived) continue;
      const kept = b.folderIds.filter((id) => !removed.has(id));
      const folderIds = withAncestors([...kept, ...add], accountFolders);
      if (sameIdSet(folderIds, b.folderIds)) continue;
      if (folderIds.includes(INBOX_ID)) needInbox = true;
      items[storageKey(accountId, tweetId)] = { ...b, folderIds };
      updated++;
    }
    if (archiveKeys.length) {
      const { epoch, genMap } = await readGenState();
      Object.assign(items, bumpGenState(epoch, genMap, archiveKeys).extra);
    }
    // 受け皿 (未分類) のフォルダが無ければ、変更したポストと同じ set にまとめる (1 回の書き込み)
    const nextFolders = needInbox ? withInboxFolder(all, accountId) : all;
    if (nextFolders !== all) items[KEY_FOLDERS] = nextFolders;
    // 設定の確認と保存を同じロックの中で行う (確認のあとに設定オフが確定しても、この保存は行われない)
    await withSettingsLock(async () => {
      if (guard) await guard();
      // 保存の直前の同期の確認 (await を挟まず、続けて set を呼ぶ)
      beforeWrite?.();
      if (Object.keys(items).length) await chrome.storage.local.set(items);
    });
    return { updated, missingTweetIds };
  });
}

/** キー (bookmarkKey) に使う ID の部品。空と、区切り文字 `:` を含むものは受け付けない */
function assertKeyPart(id: string, name: string): void {
  if (!isValidMcpId(id)) {
    throw new FolderOpError('INVALID_PARAMS', `${name} の値が正しくありません`);
  }
}

/** 同じ ID の集合か (順番は問わない) */
const sameIdSet = (a: readonly string[], b: readonly string[]): boolean =>
  a.length === b.length && a.every((id) => b.includes(id));

/** PostShelf から外す (明示的な操作。X 側のブックマークには触らない) */
export async function removeBookmark(tweetId: string): Promise<void> {
  await removeBookmarkChecked(tweetId);
}

/** 世代一致を確認しながら PostShelf から外し、結果を区別して返す (ポップオーバー用) */
export function removeBookmarkChecked(tweetId: string, expectedGen?: string): Promise<RemoveBookmarkResult> {
  const target = scope;
  if (shouldRelayToBackground()) {
    return relayStorageOp<RemoveBookmarkResult>('removeBookmark', {
      accountId: target,
      tweetId,
      ...(expectedGen !== undefined ? { expectedGen } : {}),
    });
  }
  return removeBookmarkOf(target, tweetId, expectedGen);
}

/** 指定したアカウントからポストを外す (background の代理実行用。scope は使わない) */
export function removeBookmarkOf(target: string, tweetId: string, expectedGen?: string): Promise<RemoveBookmarkResult> {
  return serial(async () => {
    const key = bookmarkKey(target, tweetId);
    const [prev, { epoch, genMap }] = await Promise.all([readOne(target, tweetId), readGenState()]);
    if (!prev) return { status: 'missing' };
    const keyGen = typeof genMap[key] === 'number' && Number.isFinite(genMap[key]) ? genMap[key] : 0;
    const curGen = formatBookmarkGen(epoch, keyGen, prev.savedAt);
    // 別タブで削除・再保存・復元された新しい世代のポストを、古い画面からの削除で消さない
    if (prev.archived || (expectedGen !== undefined && curGen !== expectedGen)) {
      return { status: 'conflict', current: prev, gen: curGen };
    }
    const bumped = bumpGenState(epoch, genMap, [key]);
    const remapExtra = await clearAssignWrittenExtra([key]);
    await chrome.storage.local.set({ ...bumped.extra, ...remapExtra });
    await chrome.storage.local.remove(storageKey(target, tweetId));
    return { status: 'removed' };
  });
}

// ---- Export / Import ----

export interface ExportData {
  app: 'PostShelf';
  /** 2: アカウント対応 (v9)。1: 旧形式 (accountId なし。インポートすると 'unknown' に入る) */
  version: 2;
  exportedAt: number;
  accounts: Account[];
  folders: Folder[];
  bookmarks: Bookmark[];
}

/** 全アカウントのデータを書き出す (バックアップ用) */
export function exportData(): Promise<ExportData> {
  // 1 回の読み出し (全キー) から、アカウント・フォルダ・ポストを同じスナップショットで作る。読み出しの途中に別の書き込みが挟まらない
  return serial(async () => {
    await ensureMigrated();
    const all = (await chrome.storage.local.get(null)) as Record<string, unknown>;
    return {
      app: 'PostShelf',
      version: 2,
      exportedAt: Date.now(),
      accounts: Object.values((all[KEY_ACCOUNTS] as Record<string, Account> | undefined) ?? {}),
      folders: (all[KEY_FOLDERS] as Folder[] | undefined) ?? [],
      bookmarks: Object.entries(all).filter(([k]) => k.startsWith('bm:')).map(([, v]) => v as Bookmark),
    };
  });
}

const isStr = (v: unknown): v is string => typeof v === 'string';

function validFolder(f: any): f is Folder {
  return f && isStr(f.id) && isStr(f.name) && isStr(f.icon) && typeof f.order === 'number' && !isBuiltinFolder(f.id);
}
/** 取り込んだフォルダの icon / color が候補に無ければ、icon は既定に、color は外す (CSS に入る値なので。フォルダ自体は残す) */
function cleanFolderLook<T extends Folder>(f: T): T {
  const { color, ...rest } = f;
  return {
    ...rest,
    icon: (ICONS as readonly string[]).includes(f.icon) ? f.icon : FOLDER_ICON,
    ...(isStr(color) && (COLORS as readonly string[]).includes(color) ? { color } : {}),
  } as T;
}
/** ポストの URL は x.com / twitter.com のものだけ (取り込んだ JSON が <a href> にそのまま使われるため) */
const X_URL = /^https:\/\/(x|twitter)\.com\//i;
const HTTPS_URL = /^https:\/\//i;
function validBookmark(b: any): b is Bookmark {
  return (
    b && isStr(b.tweetId) && Array.isArray(b.folderIds) && b.folderIds.every(isStr) &&
    typeof b.savedAt === 'number' && b.snapshot && isStr(b.snapshot.text) && isStr(b.snapshot.url) && X_URL.test(b.snapshot.url) &&
    isStr(b.snapshot.handle) && isStr(b.snapshot.author) && Array.isArray(b.snapshot.media)
  );
}
/** 引用が不正なら引用だけ落とす。翻訳の印と segments は独立に検証する。 */
export function cleanQuote(raw: unknown): Bookmark['snapshot']['quote'] {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const q = raw as Record<string, unknown>;
  if (!isStr(q.author) || !isStr(q.handle) || !isStr(q.text) || !Array.isArray(q.media) || (q.createdAt !== undefined && !isStr(q.createdAt)) ||
      (q.url !== undefined && (!isStr(q.url) || !X_URL.test(q.url)))) return undefined;
  const segments = sanitizeSegments(q.segments);
  return {
    author: q.author, handle: q.handle, text: q.text, media: q.media.filter(isXImageUrl),
    ...(q.hasVideo === true
      ? { hasVideo: true, ...(isXImageUrl(q.videoPoster) ? { videoPoster: q.videoPoster } : {}) }
      : {}),
    ...(isXImageUrl(q.avatar) ? { avatar: q.avatar } : {}), ...(isStr(q.createdAt) ? { createdAt: q.createdAt } : {}),
    ...(isStr(q.url) ? { url: q.url } : {}), ...(segments ? { segments } : {}), ...(q.translated === true ? { translated: true } : {}),
  };
}

/** 取り込んだ JSON の snapshot の、省略できる項目 (v24) を検証する。不正なら、その項目だけ捨てる (text で表示する) */
export function cleanSnapshot(s: Bookmark['snapshot']): Bookmark['snapshot'] {
  type RawSnapshot = Bookmark['snapshot'] & {
    segments?: unknown;
    truncated?: unknown;
    videoPoster?: unknown;
    hasVideo?: unknown;
    hasLink?: unknown;
    createdAt?: unknown;
  };
  const {
    segments,
    truncated,
    avatar,
    media,
    quote,
    translated,
    videoPoster,
    hasVideo,
    hasLink,
    createdAt,
    ...rest
  } = s as RawSnapshot;
  const seg = segments === undefined ? undefined : sanitizeSegments(segments);
  const clean = cleanQuote(quote);
  // 画像・アバターは X の画像の置き場の URL だけ (知らないサーバーへの勝手な要求や javascript: を通さない)。満たさない要素だけ捨てる
  return {
    ...rest,
    media: (media as unknown[]).filter(isXImageUrl),
    ...(isXImageUrl(avatar) ? { avatar } : {}),
    ...(isXImageUrl(videoPoster) ? { videoPoster } : {}),
    ...(typeof hasVideo === 'boolean' ? { hasVideo } : {}),
    ...(typeof hasLink === 'boolean' ? { hasLink } : {}),
    ...(isStr(createdAt) ? { createdAt } : {}),
    ...(seg ? { segments: seg } : {}),
    ...(typeof truncated === 'boolean' ? { truncated } : {}),
    ...(clean ? { quote: clean } : {}),
    ...(translated === true ? { translated: true } : {}),
  };
}
function validAccount(a: any): a is Account {
  return a && isStr(a.id) && a.id !== '' && isStr(a.handle) && typeof a.lastSeenAt === 'number';
}

/** 通常の JSON 取り込みでは読み飛ばす行や、同じ保存キーへの上書きがあれば復元を中止する。 */
export function validatePortableData(input: unknown): ExportData {
  const data = input as Partial<ExportData> | null;
  const invalid = () => new StorageError(t('errInvalidImport'));
  if (!data || data.app !== 'PostShelf' || data.version !== 2 || !Number.isFinite(data.exportedAt)
    || !Array.isArray(data.accounts) || !Array.isArray(data.folders) || !Array.isArray(data.bookmarks)) {
    throw invalid();
  }
  // アカウントの記録が無い所属先 (旧版の unknown など) も書き出しに含まれる。
  const owner = (value: unknown) => {
    if (!isStr(value)) throw invalid();
    const id = accountIdOf(value);
    if (!id || id === '__proto__' || id.includes(':') || id.includes('\0')) throw invalid();
    return id;
  };
  const seen = new Set<string>();
  const unique = (key: string) => {
    if (seen.has(key)) throw invalid();
    seen.add(key);
  };
  for (const a of data.accounts) {
    if (!validAccount(a) || !a.handle.trim() || !Number.isFinite(a.lastSeenAt)
      || (a.displayName !== undefined && !isStr(a.displayName))
      || (a.avatar !== undefined && !isXImageUrl(a.avatar))) throw invalid();
    const id = owner(a.id);
    if (id === UNKNOWN_ACCOUNT_ID) throw invalid();
    unique(id);
  }
  seen.clear();
  for (const f of data.folders) {
    if (!validFolder(f) || !f.id.trim() || !Number.isFinite(f.order)
      || (f.parentId !== undefined && !isStr(f.parentId))) throw invalid();
    unique(bookmarkKey(owner(f.accountId), f.id));
  }
  seen.clear();
  for (const b of data.bookmarks) {
    if (!validBookmark(b) || !b.tweetId.trim() || !Number.isFinite(b.savedAt)
      || (b.archived !== undefined && typeof b.archived !== 'boolean')) throw invalid();
    if (b.snapshot.quote !== undefined && !cleanQuote(b.snapshot.quote)) throw invalid();
    for (const s of [b.snapshot, b.snapshot.quote]) {
      if (!s) continue;
      if (!s.media.every(isXImageUrl) || (s.avatar !== undefined && !isXImageUrl(s.avatar))
        || (s.videoPoster !== undefined && !isXImageUrl(s.videoPoster))) throw invalid();
    }
    unique(bookmarkKey(owner(b.accountId), b.tweetId));
  }
  return data as ExportData;
}

/** 復元対象だけを退避する。設定など、別の処理が同時に書いたキーは巻き戻さない。 */
async function writePortableChanges(items: Record<string, unknown>, removed: string[]): Promise<void> {
  const keys = Object.keys(items);
  const previous = await chrome.storage.local.get([...keys, ...removed]);
  const added = keys.filter((key) => !Object.hasOwn(previous, key));
  try {
    await chrome.storage.local.set(items);
    if (removed.length) await chrome.storage.local.remove(removed);
  } catch (error) {
    try {
      if (added.length) await chrome.storage.local.remove(added);
    } finally {
      await chrome.storage.local.set(previous);
    }
    throw error;
  }
}

/** 全アカウントの書き出しを検証し、既存データに統合するか、丸ごと置き換える。 */
export async function restorePortableData(data: ExportData, replace: boolean, prefs?: unknown, images?: string): Promise<number> {
  // 書き込み待ちの間に呼び出し元が変更しても、検証した内容だけを取り込む。
  const snapshot = validatePortableData(structuredClone(data));
  return importRecords(snapshot, replace ? 'replace' : 'merge', prefs, images);
}

/**
 * JSON を検証してマージ取り込みする (同じアカウントの同 ID は上書き)。不正なら StorageError。
 * 新形式 (version 2) はアカウントごとに入る。旧形式 (version 1 / accountId なし) は 'unknown' に入る。
 */
export function importData(json: unknown): Promise<number> {
  return importRecords(json, 'json');
}

function importRecords(json: unknown, mode: 'json' | 'merge' | 'replace', prefs?: unknown, images?: string): Promise<number> {
  return serial(async () => {
    const replace = mode === 'replace';
    const d = json as (Partial<ExportData> & { version?: number }) | null;
    if (!d || d.app !== 'PostShelf' || !Array.isArray(d.folders) || !Array.isArray(d.bookmarks) || (d.version !== undefined && d.version > 2)) {
      throw new StorageError(t('errInvalidImport'));
    }
    const legacy = d.version === undefined || d.version < 2;
    const acc = (v: unknown) => (!legacy && isStr(v) && v ? (v === UNKNOWN_ACCOUNT_ID ? v : accountIdOf(v)) : UNKNOWN_ACCOUNT_ID);
    const rawFolders = d.folders.filter(validFolder).map((f) => cleanFolderLook({ ...f, accountId: acc(f.accountId) }));
    // 通常の空の所属は未分類。アーカイブ中だけは、取り込み元に所属が残っていても空にする。
    const rawBookmarks = d.bookmarks
      .filter(validBookmark)
      .map(({ archived, archivedAt, ...b }) => {
        const post = { ...b, snapshot: cleanSnapshot(b.snapshot), accountId: acc(b.accountId) };
        if (archived !== true) return { ...post, folderIds: normalizeFolderIds(b.folderIds) };
        const validTime = typeof archivedAt === 'number' && Number.isSafeInteger(archivedAt) && archivedAt >= 0;
        return { ...post, archived: true, archivedAt: validTime ? archivedAt : b.savedAt, folderIds: [] };
      });
    // 空文字のフォルダ ID は、移行元と割当 ID の対応表を使って同一由来の再取り込みだけで再利用し、既存フォルダを上書きしない
    const [existingFolders, existingMap, provenance] = await Promise.all([
      replace ? [] : readAllFolders(),
      replace ? {} as BookmarkMap : readMap(),
      replace ? {} as Record<string, string> : read<Record<string, string>>(KEY_EMPTY_FOLDER_MAP, {}),
    ]);
    // 出典印は空 ID フォルダの置き換えにだけ使う。全件の正規化 JSON と指紋は重いので、空 ID フォルダがあるときだけ作る
    // (無いときは replaceEmptyFolderIds が出典印を読まずに戻る)
    const hasEmptyFolder = rawFolders.some((f) => f.id === '') || existingFolders.some((f) => f.id === '');
    const importSourceTag = hasEmptyFolder ? buildImportSourceTag(d.exportedAt, rawFolders, rawBookmarks) : 'unused';
    const cleanedProvenance = { ...provenance };
    let provenanceCleared = false;
    // 明示的な非空 ID を持つフォルダが取り込まれた場合、その ID を指していた旧空 ID 出典の所有権を外す
    for (const f of rawFolders) {
      if (f.id === '') continue;
      const prefix = `${f.accountId ?? UNKNOWN_ACCOUNT_ID}\u0000`;
      for (const [key, mappedId] of Object.entries(cleanedProvenance)) {
        if (key.startsWith(prefix) && mappedId === f.id) {
          delete cleanedProvenance[key];
          provenanceCleared = true;
        }
      }
    }
    const existingReplaced = replaceEmptyFolderIds(existingFolders, Object.values(existingMap), [], cleanedProvenance, 'stored');
    const importedReplaced = replaceEmptyFolderIds(
      rawFolders,
      rawBookmarks,
      existingReplaced.folders,
      existingReplaced.provenance,
      importSourceTag,
    );
    const provenanceChanged = provenanceCleared || existingReplaced.changed || importedReplaced.changed;
    const folders = importedReplaced.folders;
    const bookmarks = importedReplaced.bookmarks;
    const curFolders = new Map(existingReplaced.folders.map((f) => [bookmarkKey(f.accountId ?? UNKNOWN_ACCOUNT_ID, f.id), f]));
    for (const f of folders) curFolders.set(bookmarkKey(f.accountId ?? UNKNOWN_ACCOUNT_ID, f.id), f);
    const repairedFolders = sanitizeParents([...curFolders.values()]);
    const accountFolders = foldersByAccount(repairedFolders);
    // 取り込むポストと既存のポストの両方で、同じアカウント別の祖先表を使い回す
    const resolverOf = ancestorResolvers(accountFolders);
    curFolders.clear();
    for (const f of repairedFolders) curFolders.set(bookmarkKey(f.accountId ?? UNKNOWN_ACCOUNT_ID, f.id), f);
    for (const b of bookmarks) {
      if (!b.archived) b.folderIds = resolverOf(b.accountId)(b.folderIds);
    }
    // 「未分類」に入るポストがあるアカウントには、受け皿のフォルダを用意する
    for (const b of bookmarks) {
      if (!b.folderIds.includes(INBOX_ID) || curFolders.has(bookmarkKey(b.accountId, INBOX_ID))) continue;
      const mineF = accountFolders.get(b.accountId) ?? [];
      curFolders.set(bookmarkKey(b.accountId, INBOX_ID), { id: INBOX_ID, name: '', icon: 'ti-star', order: mineF.reduce((m, f) => Math.max(m, f.order), -1) + 1, accountId: b.accountId });
    }
    const [storedAccounts, genState] = await Promise.all([
      replace ? {} as Record<string, Account> : read<Record<string, Account>>(KEY_ACCOUNTS, {}),
      readGenState(),
    ]);
    // 復元時は constructor などの名前でも継承したプロパティを既存のアカウントとみなさない。
    const accounts: Record<string, Account> = mode === 'json'
      ? storedAccounts
      : Object.assign(Object.create(null), storedAccounts);
    const before = { ...existingMap };
    const map: BookmarkMap = existingReplaced.changed
      ? Object.fromEntries(Object.keys(existingMap).map((k, i) => [k, existingReplaced.bookmarks[i]]))
      : existingMap;
    const overwrittenKeys: string[] = [];
    for (const b of bookmarks) {
      const k = bookmarkKey(b.accountId, b.tweetId);
      if (k in existingMap) overwrittenKeys.push(k);
      map[k] = b;
    }
    const bumped = bumpGenState(genState.epoch, genState.genMap, overwrittenKeys);
    for (const [k, b] of Object.entries(map)) {
      if (b.archived) continue;
      const folderIds = resolverOf(b.accountId)(b.folderIds);
      // 所属が変わらないポストは複製しない (changedBookmarks が同じ参照として書き込みから外す)
      if (!sameIdOrder(folderIds, b.folderIds)) map[k] = { ...b, folderIds };
    }
    if (!legacy && Array.isArray(d.accounts)) {
      for (const a of d.accounts.filter(validAccount)) {
        const id = accountIdOf(a.id);
        if (id === UNKNOWN_ACCOUNT_ID) continue;
        const { avatar, ...rest } = a;
        // アイコンは X の画像の置き場の URL だけ残す。満たさなければ項目ごと捨てる
        if (!accounts[id] || accounts[id].lastSeenAt < a.lastSeenAt) {
          accounts[id] = { ...rest, ...(isXImageUrl(avatar) ? { avatar } : {}), id };
        }
      }
    }
    const extra = {
      [KEY_FOLDERS]: [...curFolders.values()],
      [KEY_ACCOUNTS]: accounts,
      ...(provenanceChanged ? { [KEY_EMPTY_FOLDER_MAP]: importedReplaced.provenance } : {}),
      ...bumped.extra,
      ...await clearAssignWrittenExtra(overwrittenKeys),
    };
    if (mode === 'json') {
      await writeBookmarkChanges(before, map, extra);
    } else {
      const items: Record<string, unknown> = { ...changedBookmarks(before, map), ...extra };
      if (images) items[KEY_IMAGES] = images;
      const removed: string[] = [];
      if (replace) {
        // 旧データの取り消しや、古い画面からの削除を復元後のポストに適用させない。
        items[KEY_GEN_EPOCH] = genState.epoch + 1;
        items[KEY_GEN_MAP] = {};
        removed.push(KEY_ASSIGN_REMAP, KEY_EMPTY_FOLDER_MAP, KEY_LAST_ACCOUNT);
        for (const key of await keysOf()) {
          if (!Object.hasOwn(items, key)) removed.push(key);
        }
      }
      if (prefs) {
        await withPortableSettings(prefs, (settings) => writePortableChanges({ ...items, ...settings }, removed));
      } else {
        await writePortableChanges(items, removed);
      }
    }
    return bookmarks.length;
  });
}

export type FillItem = { tweetId: string; snapshot?: FillView };

/** 補えるかの判定に要る、保存側の項目 */
export type FillView = Pick<
  Snapshot,
  'author' | 'handle' | 'avatar' | 'media' | 'hasVideo' | 'hasLink' | 'videoPoster' | 'createdAt' | 'quote'
>;

const httpsUrl = (v: unknown): v is string => isStr(v) && HTTPS_URL.test(v);

/** 保存側の引用の、空の項目だけを画面側で埋める。補えるものが無ければ undefined */
function fillQuote(saved: QuoteSnapshot, incoming: QuoteSnapshot): QuoteSnapshot | undefined {
  const patch: Partial<QuoteSnapshot> = {};
  if ((!saved.avatar || isEmojiImageUrl(saved.avatar)) && incoming.avatar && !isEmojiImageUrl(incoming.avatar)) {
    patch.avatar = incoming.avatar;
  }
  if (!saved.media.length && !saved.hasVideo && incoming.media.length) patch.media = [...incoming.media];
  if (!saved.createdAt && incoming.createdAt) patch.createdAt = incoming.createdAt;
  if (saved.hasVideo && !saved.videoPoster && incoming.videoPoster) patch.videoPoster = incoming.videoPoster;
  return Object.keys(patch).length ? { ...saved, ...patch } : undefined;
}

// 通常の欠損補完と再取り込みで、旧版が表示名の代わりに保存したハンドルも補完する。
function missingMetadata(saved: FillView, incoming: FillView): Partial<Snapshot> {
  const patch: Partial<Snapshot> = {};
  const handle = saved.handle.replace(/^@/, '');
  const lowerHandle = handle.toLowerCase();
  const sameHandle = incoming.handle.replace(/^@/, '').toLowerCase() === lowerHandle;
  const lowerSaved = saved.author.trim().toLowerCase();
  const placeholder = !lowerSaved || lowerSaved === lowerHandle || lowerSaved === '@' + lowerHandle;
  const name = incoming.author.trim();
  const lowerName = name.toLowerCase();
  const incomingPlaceholder = lowerName === lowerHandle || lowerName === '@' + lowerHandle;
  if (placeholder && sameHandle && name && name !== saved.author && (!incomingPlaceholder || !lowerSaved)) {
    patch.author = name;
  }
  if (!saved.createdAt && incoming.createdAt) patch.createdAt = incoming.createdAt;
  if (!saved.hasLink && incoming.hasLink) patch.hasLink = true;
  return patch;
}

/**
 * 保存側が空で、画面側に値がある項目だけを返す。既にある値は上書きしない。補えるものが無ければ null。
 * 保存データの更新 (fillMissing) と、画面側での「補える項目があるか」の判定の両方が、この 1 か所の規則を使う。
 */
export function missingFields(saved: FillView, incoming: FillView): Partial<Snapshot> | null {
  const patch = missingMetadata(saved, incoming);
  if ((!saved.avatar || isEmojiImageUrl(saved.avatar)) && httpsUrl(incoming.avatar) && !isEmojiImageUrl(incoming.avatar)) {
    patch.avatar = incoming.avatar;
  }
  const media = incoming.media.filter(httpsUrl);
  if (!saved.media.length && !saved.hasVideo && media.length) patch.media = media;
  const poster = httpsUrl(incoming.videoPoster) ? incoming.videoPoster : undefined;
  if (saved.hasVideo && !saved.videoPoster && poster) patch.videoPoster = poster;
  if (!saved.hasVideo && !saved.media.length && incoming.hasVideo) {
    patch.hasVideo = true;
    if (poster) patch.videoPoster = poster;
  }
  // quote の有無は新規保存時に決める。後から見えた引用候補の誤検出を補完で固定しない。
  const quote = saved.quote ? cleanQuote(incoming.quote) : undefined;
  if (quote && isEmojiImageUrl(quote.avatar)) delete quote.avatar;
  if (quote && saved.quote) {
    const merged = fillQuote(saved.quote, quote);
    if (merged) patch.quote = merged;
  }
  return Object.keys(patch).length ? patch : null;
}

function fillViewOf(snapshot: Snapshot): FillView {
  const { author, handle, avatar, media, hasVideo, hasLink, videoPoster, createdAt, quote } = snapshot;
  return { author, handle, avatar, media, hasVideo, hasLink, videoPoster, createdAt, quote };
}

/** 画面側の判定用に、保存済みポストの補う対象の項目だけを返す (snapshot 全体は運ばない) */
export async function getFillViews(accountId: string = scope): Promise<Map<string, FillView>> {
  const views = new Map<string, FillView>();
  for (const b of Object.values(await readMap(accountId))) {
    if (b.accountId !== accountId) continue;
    views.set(b.tweetId, fillViewOf(b.snapshot));
  }
  return views;
}

/** 保存済みの欠けた項目だけを補う。既にある値・本文・所属先・時刻は変えず、未保存のものは作らない。変えたポストの件数を返す */
export function fillMissing(items: FillItem[], accountId: string = scope): Promise<number> {
  if (items.length === 0) return Promise.resolve(0);
  if (shouldRelayToBackground()) return relayStorageOp<number>('fillMissing', { accountId, items });
  return serial(async () => {
    const map = await readMany(items.map((item) => bookmarkKey(accountId, item.tweetId)));
    const before = { ...map };
    let changed = 0;
    for (const it of items) {
      const k = bookmarkKey(accountId, it.tweetId);
      const old = map[k];
      if (!old || !it.snapshot) continue;
      const patch = missingFields(old.snapshot, it.snapshot);
      if (!patch) continue;
      map[k] = { ...old, snapshot: { ...old.snapshot, ...patch } };
      changed++;
    }
    if (changed) await writeBookmarkChanges(before, map); // 読み込みから書き込みまで別の await を挟まない
    return changed;
  });
}

// 一覧と個別ページでメンションの大文字小文字が異なることがある。本文の他の部分は厳密に照合する。
function normalizeMentions(text: string): string {
  return text.replace(/@[A-Za-z0-9_]+/g, (mention) => mention.toLowerCase());
}

/** 再取り込みで保存済みポストの欠損を補い、全文取得の対象に戻した ID を返す。 */
export function repairCollected(
  items: {
    tweetId: string;
    snapshot: Snapshot;
    legacyText?: string;
    quoteAuthorBadge?: true;
    originalPreview?: true;
  }[],
  accountId: string,
): Promise<string[]> {
  // 画像だけのポストにも表示名・日時・リンクの補完が必要。
  if (!items.length) return Promise.resolve([]);
  if (shouldRelayToBackground()) {
    // 一覧の位置や画像の読み込み状態は補完には不要。
    const targets = items.map(({ tweetId, snapshot, legacyText, quoteAuthorBadge, originalPreview }) => ({
      tweetId, snapshot, legacyText, quoteAuthorBadge, originalPreview,
    }));
    return relayStorageOp<string[]>('repairCollected', { accountId, items: targets });
  }
  return serial(async () => {
    const map = await readMany(items.map((it) => bookmarkKey(accountId, it.tweetId)));
    const before = { ...map };
    const ids: string[] = [];
    let changed = false;
    for (const { tweetId, snapshot, legacyText, quoteAuthorBadge, originalPreview } of items) {
      const key = bookmarkKey(accountId, tweetId);
      const saved = map[key];
      if (!saved || saved.archived) continue;
      // 一覧には翻訳済みの印が出ない場合もある。保存直前に空欄か確かめ、表示中の本文と印を組で扱う。
      const fillText = !saved.snapshot.text.trim() && !!snapshot.text.trim();
      // 全文や編集後の本文を上書きしない。旧版で「さらに表示」まで保存した場合も照合する。
      const restore = !fillText && snapshot.truncated && snapshot.text && saved.snapshot.truncated === undefined
        && (saved.snapshot.text === snapshot.text || saved.snapshot.text === legacyText);
      // 通常の欠損補完と違い、一覧を再取り込みしたときだけ投稿先が分かる引用を追加する。
      const previous = saved.snapshot.quote;
      let quote = !previous && snapshot.quote?.url ? cleanQuote(snapshot.quote) : undefined;
      if (quote && isEmojiImageUrl(quote.avatar)) delete quote.avatar;
      // 翻訳表示が見当たらないだけでは印を消さない。旧版の誤判定と同じ構造で、引用先と本文も一致した場合だけ直す。
      if (quoteAuthorBadge && previous?.translated && previous.url && previous.text
        && snapshot.quote?.url === previous.url && snapshot.quote.text === previous.text && !snapshot.quote.translated) {
        quote = { ...previous };
        delete quote.translated;
      }
      const metadata = missingMetadata(saved.snapshot, snapshot);
      // 旧版が全文取得時に翻訳ボタンを誤認した場合。短い共通の書き出しだけで翻訳の印を消さない。
      const clearTranslation = originalPreview && snapshot.truncated && !snapshot.translated
        && saved.snapshot.translated && saved.snapshot.truncated === false
        && snapshot.url === saved.snapshot.url && snapshot.text.trim().length >= 120
        && saved.snapshot.text.length > snapshot.text.length
        && normalizeMentions(saved.snapshot.text.slice(0, snapshot.text.length)) === normalizeMentions(snapshot.text);
      if (!restore && !quote && !fillText && !clearTranslation && !Object.keys(metadata).length) continue;
      const next = { ...saved.snapshot, ...metadata };
      if (clearTranslation) delete next.translated;
      if (fillText) {
        next.text = snapshot.text;
        if (snapshot.translated) next.translated = true;
        else delete next.translated;
        const segments = snapshot.segments ? sanitizeSegments(snapshot.segments) : undefined;
        if (segments) next.segments = segments;
        else delete next.segments;
        // 一覧で見えた範囲だけを補い、空欄の補完から裏タブでの全文取得は依頼しない。
        if (snapshot.truncated) next.truncated = true;
        else delete next.truncated;
      }
      if (restore) {
        next.truncated = true;
        ids.push(tweetId);
      }
      if (quote) next.quote = quote;
      map[key] = { ...saved, snapshot: next };
      changed = true;
    }
    if (changed) await writeBookmarkChanges(before, map);
    return ids;
  });
}

type CollectedItem = { tweetId: string; snapshot?: Bookmark['snapshot']; listIndex?: number };

/** X の先頭から位置を照合できた最初の一括保存分で、逆転した未分類の保存順だけを直す。 */
function repairInboxOrder(items: CollectedItem[], map: BookmarkMap, accountId: string): boolean {
  const head: string[] = [];
  const seen = new Set<string>();
  for (const item of items) {
    if (head.length >= COLLECT_BATCH_SIZE || item.listIndex !== seen.size) break;
    const key = bookmarkKey(accountId, item.tweetId);
    if (seen.has(key) || map[key]?.archived) break;
    seen.add(key);
    // 先頭の新規分は補正後に日時を割り当てる。欠番や保存済みの間の新規行はまたがない。
    if (!map[key] && !head.length && item.snapshot) continue;
    if (!map[key]) break;
    head.push(key);
  }
  let changed = false;
  for (let i = head.length - 2; i >= 0; i--) {
    const upper = map[head[i]];
    const lower = map[head[i + 1]];
    if (upper.folderIds.length !== 1 || upper.folderIds[0] !== INBOX_ID) continue;
    if (upper.savedAt > lower.savedAt) continue;
    // 再取り込み日時にリセットせず、直下の投稿より 1 ミリ秒だけ新しくする。
    map[head[i]] = { ...upper, savedAt: lower.savedAt + 1 };
    changed = true;
  }
  return changed;
}

/**
 * フォルダ未所属で取り込む (ページ収集用)。既存分は X の先頭で確認した未分類の順序だけ補正する。
 * 取り込んだポストは専用の「未分類」フォルダへ入れる。
 *
 * items は x.com の一覧の並び (上から下 = 新しい追加順) のまま渡す。savedAt は取り込んだ時刻ではなく、
 * 一覧での位置から決めるので (src/shared/ordering.ts)、「保存が新しい順」が x.com のブックマークの並びと一致する。
 * 取り込み済みのポストは位置を確認できた先頭側の未分類だけ補正し、並びの基準にする。
 * @param startedAt 取り込みの開始時刻 (いちばん上の区間の基準)
 */
export function addCollected(
  items: CollectedItem[],
  startedAt: number = Date.now(),
  accountId: string = scope,
): Promise<number> {
  if (items.length === 0) return Promise.resolve(0);
  if (shouldRelayToBackground()) return relayStorageOp<number>('addCollected', { accountId, items, startedAt });
  // 取り込み中にアカウントが切り替わっても、保存先は開始時のアカウントのまま (v26)。モジュールの scope には頼らない
  const keyOf = (tweetId: string) => bookmarkKey(accountId, tweetId);
  return serial(async () => {
    // snapshot の無い項目は並び順の基準 (保存済みのもの) としてだけ使う。保存データに無ければ、基準にもしない
    const plan = (m: BookmarkMap) => {
      const usable = items.filter((it) => it.snapshot || m[keyOf(it.tweetId)]);
      const order = assignOrder(
        usable.map((it) => ({ id: it.tweetId, savedAt: m[keyOf(it.tweetId)]?.savedAt })),
        startedAt,
      );
      return { order, fresh: usable.filter((it) => !m[keyOf(it.tweetId)] && order.has(it.tweetId)) };
    };
    const folders = await readAllFolders();
    const map = await readMany(items.map((item) => keyOf(item.tweetId)));
    const before = { ...map };
    const reordered = repairInboxOrder(items, map, accountId);
    const { order, fresh } = plan(map);
    if (fresh.length === 0) {
      if (reordered) await writeBookmarkChanges(before, map);
      return 0;
    }
    let added = 0;
    for (const it of fresh) {
      if (map[keyOf(it.tweetId)]) continue;
      map[keyOf(it.tweetId)] = { accountId, tweetId: it.tweetId, folderIds: [INBOX_ID], savedAt: order.get(it.tweetId)!, snapshot: it.snapshot! };
      added++;
    }
    // map を読んだあと別の await を挟まない。受け皿が無い場合も同じ書き込みで作る。
    const nextFolders = withInboxFolder(folders, accountId);
    await writeBookmarkChanges(before, map, {
      ...(nextFolders !== folders ? { [KEY_FOLDERS]: nextFolders } : {}),
    });
    return added;
  });
}

/** 時刻以外のアカウント情報と、同順位を含む新しい順が同じかを比べる。 */
function sameAccountData(change: chrome.storage.StorageChange): boolean {
  const { oldValue, newValue } = change;
  if (!oldValue || !newValue || typeof oldValue !== 'object' || typeof newValue !== 'object') return false;
  const before = oldValue as Record<string, Account>;
  const after = newValue as Record<string, Account>;
  const ids = Object.keys(before);
  if (ids.length !== Object.keys(after).length) return false;
  for (const id of ids) {
    const prev = before[id];
    const next = after[id];
    if (!validAccount(prev) || !validAccount(next)) return false;
    if (prev.id !== next.id || prev.handle !== next.handle
      || prev.displayName !== next.displayName || prev.avatar !== next.avatar) return false;
  }
  // accountSummaries と同じく未設定は最後。同順位の変化も通知し、表示対象が絞られていても順を保つ。
  const rank = (a: Account) => a.id === UNKNOWN_ACCOUNT_ID ? -Infinity : a.lastSeenAt;
  const sorted = (accounts: Record<string, Account>) => Object.keys(accounts)
    .sort((a, b) => rank(accounts[b]) - rank(accounts[a]));
  const oldOrder = sorted(before);
  const newOrder = sorted(after);
  for (let i = 0; i < oldOrder.length; i++) {
    const id = oldOrder[i];
    if (id !== newOrder[i]) return false;
    if (i === 0) continue;
    const wasTied = rank(before[id]) === rank(before[oldOrder[i - 1]]);
    const isTied = rank(after[id]) === rank(after[newOrder[i - 1]]);
    if (wasTied !== isTied) return false;
  }
  return true;
}

/** onDataChangedDetail に渡す変更の概要 (1 回の storage.onChanged の分) */
export interface DataChange {
  /** フォルダの一覧 (全アカウント分) が変わった */
  folders: boolean;
  /** アカウントの情報が、時刻以外で変わった (または並び順が変わった) */
  accounts: boolean;
  /** 変わった (保存・更新・削除された) ポストの保存キー `<accountId>:<tweetId>` (`bm:` は付けない)。キーの通知の順 */
  bookmarkKeys: string[];
}

type DataChangeListener = (change: DataChange) => void;
type SnapshotListener = 'ignore' | ((updates: readonly { accountId: string; tweetId: string; view: FillView }[]) => void);

/** 新規保存だけの通知で、一覧を読み直さずに表示と保存済み ID を更新するための差分。 */
export type BookmarkAddition = Pick<Bookmark, 'accountId' | 'tweetId' | 'folderIds' | 'archived'> & { view: FillView };
type AdditionListener = (items: readonly BookmarkAddition[]) => void;

// 通常の追加だけを扱う。削除や更新を含む通知、曖昧な保存キー、大量の取り込みは再読込に戻す。
function bookmarkAdditions(change: DataChange, changes: Record<string, chrome.storage.StorageChange>) {
  if (change.folders || change.accounts || change.bookmarkKeys.length > 100) return null;
  const items: BookmarkAddition[] = [];
  for (const key of change.bookmarkKeys) {
    const { oldValue, newValue } = changes['bm:' + key];
    if (oldValue !== undefined || !validBookmark(newValue)) return null;
    const { accountId, tweetId, folderIds, archived, snapshot } = newValue;
    if (!isStr(accountId) || accountId.includes(':') || tweetId.includes(':')
      || bookmarkKey(accountId, tweetId) !== key) return null;
    items.push({ accountId, tweetId, folderIds, archived, view: fillViewOf(snapshot) });
  }
  return items;
}

// 作成・削除・仕分けが一件でも混ざれば通常の変更通知に戻す。補完と他タブの操作を時間で区別しない。
function snapshotUpdates(change: DataChange, changes: Record<string, chrome.storage.StorageChange>) {
  if (change.folders || change.accounts || change.bookmarkKeys.length > 100) return null;
  const updates = [];
  for (const key of change.bookmarkKeys) {
    const { oldValue: before, newValue: after } = changes['bm:' + key];
    if (!validBookmark(before) || !validBookmark(after)
      || before.accountId !== after.accountId || before.tweetId !== after.tweetId
      || bookmarkKey(after.accountId, after.tweetId) !== key
      || before.savedAt !== after.savedAt || before.archived !== after.archived
      || before.folderIds.length !== after.folderIds.length
      || before.folderIds.some((id, i) => id !== after.folderIds[i])) return null;
    updates.push({ accountId: after.accountId, tweetId: after.tweetId, view: fillViewOf(after.snapshot) });
  }
  return updates;
}

/** データの変更の購読者と、それらが共有する 1 本の storage.onChanged のリスナー */
interface DataChannel {
  events: typeof chrome.storage.onChanged;
  subscribers: Set<{ cb: DataChangeListener; snapshots?: SnapshotListener; additions?: AdditionListener }>;
  listener: (changes: Record<string, chrome.storage.StorageChange>, area: string) => void;
}
/** storage.onChanged ごとの窓口。chrome が A → B → A と入れ替わっても、A のリスナーを二重に付けない */
const dataChannels = new WeakMap<typeof chrome.storage.onChanged, DataChannel>();

/** 1 回の通知を、購読者の数によらず 1 回だけ調べる (5 万件の削除でも、キーをたどるのは 1 回) */
function dataChangeOf(changes: Record<string, chrome.storage.StorageChange>): DataChange | null {
  const bookmarkKeys: string[] = [];
  for (const key in changes) {
    if (key.startsWith('bm:')) bookmarkKeys.push(key.slice(3));
  }
  const folders = KEY_FOLDERS in changes;
  const accounts = KEY_ACCOUNTS in changes && !sameAccountData(changes[KEY_ACCOUNTS]);
  return folders || accounts || bookmarkKeys.length ? { folders, accounts, bookmarkKeys } : null;
}

/** chrome.storage.onChanged ごとに 1 つの購読の窓口を作る (テストなどで chrome が入れ替わったら、新しい窓口にする) */
function dataChannelOf(events: typeof chrome.storage.onChanged): DataChannel {
  const existing = dataChannels.get(events);
  if (existing) return existing;
  const subscribers: DataChannel['subscribers'] = new Set();
  const listener = (changes: Record<string, chrome.storage.StorageChange>, area: string) => {
    if (area !== 'local') return;
    const change = dataChangeOf(changes);
    if (!change) return;
    // 通知の中で読み出す購読者がいるので、これまでどおり同期で呼ぶ。1 人の失敗で、ほかの購読者を止めない
    let failure: { error: unknown } | undefined;
    let updates: ReturnType<typeof snapshotUpdates> | undefined;
    let added: ReturnType<typeof bookmarkAdditions> | undefined;
    for (const subscriber of [...subscribers]) {
      try {
        if (subscriber.snapshots) {
          if (updates === undefined) updates = snapshotUpdates(change, changes);
          if (updates) {
            if (subscriber.snapshots !== 'ignore') subscriber.snapshots(updates);
            continue;
          }
        }
        if (subscriber.additions) {
          if (added === undefined) added = bookmarkAdditions(change, changes);
          if (added) {
            subscriber.additions(added);
            continue;
          }
        }
        subscriber.cb(change);
      } catch (error) {
        failure ??= { error };
      }
    }
    if (failure) throw failure.error;
  };
  const channel = { events, subscribers, listener };
  dataChannels.set(events, channel);
  return channel;
}

/**
 * フォルダ/ブックマーク/アカウントが変わったら、変更の概要とともに呼ばれる (別タブ・manager からの変更も拾う)。解除関数を返す。
 * 概要と補完・追加の差分は購読者間で共有するので、配列も中身も書き換えない。
 */
export function onDataChangedDetail(
  cb: DataChangeListener,
  snapshots?: SnapshotListener,
  additions?: AdditionListener,
): () => void {
  const events = chrome.storage.onChanged;
  if (!events) return () => {};
  const channel = dataChannelOf(events);
  const entry = { cb, snapshots, additions };
  // 最初の購読者でリスナーを付け、最後の購読者が抜けたら外す
  if (channel.subscribers.size === 0) events.addListener(channel.listener as never);
  channel.subscribers.add(entry);
  return () => {
    if (!channel.subscribers.delete(entry)) return;
    if (channel.subscribers.size === 0) channel.events.removeListener(channel.listener as never);
  };
}

/** 保存データの変更を購読する。補完のみの通知は省略または共有の差分（変更不可）で受け取れる。 */
export function onDataChanged(cb: () => void, snapshots?: SnapshotListener, additions?: AdditionListener): () => void {
  return onDataChangedDetail(() => cb(), snapshots, additions);
}

// ---- Bulk operations (manager) ----
// どれも 1 回の書き込みにまとめ、取り消し用に変更前の状態 (BookmarkUndo) を返す。

/** 保存キー (accountId:tweetId) → 変更前のブックマーク (null は「もともと存在しなかった」) */
export type BookmarkUndo = Record<string, Bookmark | null>;

type UndoFolderDelta = { afterIds: string[]; added: string[]; removed: string[] };
/** 一括フォルダ操作ごとの差分 (Undo 時に MCP 等の並行変更を消さずに逆差分だけ適用するため) */
const undoFolderDeltas = new WeakMap<BookmarkUndo, Record<string, UndoFolderDelta>>();

// アーカイブ後に解除・再保存された場合は、古い「元に戻す」で新しい状態を消さない。
const archiveGenerations = new WeakMap<BookmarkUndo, Map<string, string>>();

function mutateBookmarks(
  tweetIds: string[],
  fn: (b: Readonly<Bookmark>, withoutRemoved: (ids: readonly string[]) => string[]) => Bookmark | null,
  removeIds: readonly string[] = [],
  operation: 'folders' | 'archive' | 'delete' = 'folders',
): Promise<BookmarkUndo> {
  if (tweetIds.length === 0) return Promise.resolve({});
  const target = scope;
  const isMine = mineOf(target);
  return serial(async () => {
    // 受け皿も同じ set に含め、ポストを読んだあとに別の読み出しを挟まない。
    const treeFolders = await readAllFolders();
    const mineFolders = treeFolders.filter(isMine);
    const includeAncestors = withAncestorResolver(mineFolders);
    const withoutRemoved = withoutDescendantsResolver(removeIds, mineFolders);
    const deltas: Record<string, UndoFolderDelta> = {};
    const apply = (map: BookmarkMap): BookmarkUndo => {
      const undo: BookmarkUndo = {};
      for (const tid of new Set(tweetIds)) {
        const k = bookmarkKey(target, tid);
        const prev = map[k];
        if (!prev || prev.accountId !== target || prev.tweetId !== tid) continue;
        if (prev.archived && operation === 'folders') continue;
        // fn は prev とその中身を変更せず、新しい所属を持つオブジェクトを返す。undo は変更前の参照を保つ。
        let next = fn(prev, withoutRemoved);
        if (next === prev) continue;
        if (next && !next.archived) next = { ...next, folderIds: includeAncestors(next.folderIds) };
        // 本文・画像を文字列化しない。所属以外を変える fn も、別の値・snapshot の参照なら変更として扱う。
        if (next && next.accountId === prev.accountId && next.tweetId === prev.tweetId &&
          next.savedAt === prev.savedAt && next.snapshot === prev.snapshot && next.archived === prev.archived &&
          next.folderIds.length === prev.folderIds.length && next.folderIds.every((id, i) => id === prev.folderIds[i])) continue;
        undo[k] = prev;
        if (next) {
          map[k] = next;
          deltas[k] = {
            afterIds: [...next.folderIds],
            added: next.folderIds.filter((id) => !prev.folderIds.includes(id)),
            removed: prev.folderIds.filter((id) => !next.folderIds.includes(id)),
          };
        } else {
          delete map[k];
        }
      }
      return undo;
    };
    const map = await readMany([...new Set(tweetIds)].map((tid) => bookmarkKey(target, tid)));
    const before = { ...map };
    const undo = apply(map);
    if (Object.keys(undo).length === 0) return undo;
    if (Object.keys(deltas).length > 0) undoFolderDeltas.set(undo, deltas);
    const hasInbox = Object.keys(undo).some((key) => map[key]?.folderIds.includes(INBOX_ID));
    const nextFolders = hasInbox ? withInboxFolder(treeFolders, target) : treeFolders;
    const archiveExtra: Record<string, unknown> = {};
    if (operation === 'archive') {
      const keys = Object.keys(undo);
      const { epoch, genMap } = await readGenState();
      const bumped = bumpGenState(epoch, genMap, keys);
      Object.assign(archiveExtra, bumped.extra);
      archiveGenerations.set(undo, new Map(keys.map((key) => [
        key, formatBookmarkGen(bumped.epoch, bumped.genMap[key] ?? 0, map[key].savedAt),
      ])));
    }
    const deletedKeys = Object.keys(undo).filter((key) => !(key in map));
    const [genExtra, remapExtra] = deletedKeys.length
      ? await Promise.all([
        readGenState().then(({ epoch, genMap }) => bumpGenState(epoch, genMap, deletedKeys).extra),
        clearAssignWrittenExtra(deletedKeys),
      ])
      : [{}, {}];
    await writeBookmarkChanges(before, map, {
      ...(nextFolders === treeFolders ? {} : { [KEY_FOLDERS]: nextFolders }),
      ...archiveExtra,
      ...genExtra,
      ...remapExtra,
    });
    return undo;
  });
}

const uniq = (a: string[]) => [...new Set(a)];
const realIds = (ids: string[]) => ids.filter((id) => !isBuiltinFolder(id));

/** 一括メニューの確定。追加と解除を同じ書き込み・同じ取り消しにまとめる。 */
export const changeBookmarkFolders = (tweetIds: string[], addIds: string[], removeIds: string[]) =>
  mutateBookmarks(tweetIds, (b, withoutRemoved) => ({
    ...b,
    folderIds: addIds.includes(INBOX_ID) ? [INBOX_ID]
      : uniq([...withoutRemoved(b.folderIds), ...realIds(addIds)]),
  }), removeIds);

export const addToFolders = (tweetIds: string[], folderIds: string[]) =>
  mutateBookmarks(tweetIds, (b) => ({ ...b, folderIds: uniq([...b.folderIds, ...realIds(folderIds)]) }));

/**
 * フォルダから外す。最後のフォルダを外してもポストは消さず「未分類」に移す
 * (ポストを消すのは明示的な deleteBookmarks だけ)。
 */
export const removeFromFolders = (tweetIds: string[], folderIds: string[]) =>
  mutateBookmarks(tweetIds, (b, withoutRemoved) => {
    const rest = withoutRemoved(b.folderIds);
    return { ...b, folderIds: rest.length ? rest : [INBOX_ID] };
  }, folderIds);

/** from から外して to に入れる。from が「すべて」(または未指定) なら追加のみ */
export const moveToFolder = (tweetIds: string[], fromId: string | null, toId: string) =>
  mutateBookmarks(tweetIds, (b, withoutRemoved) => {
    const rest = withoutRemoved(b.folderIds);
    if (toId === INBOX_ID) return { ...b, folderIds: [INBOX_ID] }; // 行き先が「未分類」なら、ほかのフォルダは外す
    return { ...b, folderIds: uniq([...rest, ...realIds([toId])]) };
  }, fromId && !isBuiltinFolder(fromId) && fromId !== toId ? [fromId] : []);

/** PostShelf から削除する (X 側のブックマークには触らない) */
export const deleteBookmarks = (tweetIds: string[], expectedArchived?: boolean) =>
  mutateBookmarks(tweetIds, (b) => {
    // 確認中に別の画面でアーカイブ状態が変わったものは削除しない。
    if (expectedArchived !== undefined && !!b.archived !== expectedArchived) return b;
    return null;
  }, [], 'delete');

/** 現在のアカウントのポストを一括でアーカイブ、または未分類へ戻す */
export function setArchived(tweetIds: string[], archived: boolean): Promise<BookmarkUndo> {
  const now = Date.now();
  return mutateBookmarks(tweetIds, (b) => archiveTransition(b, archived, now), [], 'archive');
}

/** BookmarkUndo の内容で変更前の状態に戻す (1 回の書き込み) */
export function restoreBookmarks(undo: BookmarkUndo): Promise<void> {
  if (Object.keys(undo).length === 0) return Promise.resolve();
  return serial(async () => {
    const folders = await readAllFolders();
    const resolverOf = ancestorResolvers(foldersByAccount(folders));
    const map = await readMany(Object.keys(undo));
    const before = { ...map };
    const deltas = undoFolderDeltas.get(undo);
    const expected = archiveGenerations.get(undo);
    const generation = expected ? await readGenState() : null;
    const available = new Set(folders.map((f) => bookmarkKey(f.accountId ?? UNKNOWN_ACCOUNT_ID, f.id)));
    let nextFolders = folders;
    const touchedKeys: string[] = [];
    for (const [k, prev] of Object.entries(undo)) {
      if (prev) {
        const cur = map[k];
        const delta = deltas?.[k];
        const includeAncestors = resolverOf(prev.accountId);
        if (generation && expected) {
          if (!cur || !delta || !sameIdSet(cur.folderIds, delta.afterIds)) continue;
          const gen = formatBookmarkGen(generation.epoch, generation.genMap[k] ?? 0, cur.savedAt);
          if (gen !== expected.get(k)) continue;
          // 全文取得で更新された本文を残し、削除済みのフォルダには戻さない。
          const ids = prev.folderIds.filter((id) => available.has(bookmarkKey(prev.accountId, id)));
          const folderIds = prev.archived ? [] : includeAncestors(ids);
          if (folderIds.includes(INBOX_ID)) nextFolders = withInboxFolder(nextFolders, prev.accountId);
          map[k] = { ...prev, snapshot: cur.snapshot, folderIds };
        } else if (cur?.archived || (cur && prev.archived) || (delta && !cur)) {
          continue;
        } else if (cur && delta && !sameIdSet(cur.folderIds, delta.afterIds)) {
          // 操作後に MCP 等が別フォルダを並行変更していた場合は全体を上書きせず、元操作の逆差分だけを適用する
          const addedSet = new Set(delta.added);
          const restoredIds = [...cur.folderIds.filter((id) => !addedSet.has(id)), ...delta.removed];
          map[k] = { ...cur, folderIds: includeAncestors(restoredIds) };
        } else {
          map[k] = { ...prev, folderIds: prev.archived ? [] : includeAncestors(prev.folderIds) };
        }
        touchedKeys.push(k);
      } else {
        if (k in before) touchedKeys.push(k);
        delete map[k];
      }
    }
    // Undo による復元・削除のどちらも世代を進め、同じ savedAt の古い画面からの遅延操作や assignAccount の移動済み印を無効化する
    const [genExtra, remapExtra] = touchedKeys.length
      ? await Promise.all([
        readGenState().then(({ epoch, genMap }) => bumpGenState(epoch, genMap, touchedKeys).extra),
        clearAssignWrittenExtra(touchedKeys),
      ])
      : [{}, {}];
    await writeBookmarkChanges(before, map, {
      ...genExtra,
      ...remapExtra,
      ...(nextFolders === folders ? {} : { [KEY_FOLDERS]: nextFolders }),
    });
  });
}

/** フォルダの並び順を更新する。orderedIds に無いフォルダは末尾に残す。「すべて」は無視、「未分類」は表示側で常に先頭 */
export function reorderFolders(orderedIds: string[], move?: { id:string; parentId:string | null }): Promise<void> {
  const target = scope;
  const isMine = mineOf(target);
  return serial(async () => {
    const all = await readAllFolders();
    const folders = all.filter(isMine);
    let oldAncestorIds: string[] = []; // 付け替えの前の祖先 (parentId を書き換える前に求める)
    if (move) {
      if (!canParent(folders, move.id, move.parentId, target)) throw new StorageError(t('errInvalidImport'));
      const f = folders.find(f => f.id === move.id)!;
      oldAncestorIds = ancestors(folders, move.id).map(a => a.id);
      if (move.parentId) f.parentId = move.parentId; else delete f.parentId;
    }
    const rank = new Map(realIds(orderedIds).map((id, i) => [id, i]));
    const sorted = [...folders].sort((a, b) => (rank.get(a.id) ?? Infinity) - (rank.get(b.id) ?? Infinity) || a.order - b.order);
    const counts = new Map<string,number>();
    // order は、同じ親の中での連番に振り直す
    const next = sorted.map(f => {
      const parent = f.parentId ?? '';
      const order = counts.get(parent) ?? 0;
      counts.set(parent, order + 1);
      return { ...f, order };
    });
    if (move) await writeReparented(target, all, next, move.id, oldAncestorIds);
    else await writeFoldersOf(target, all, next);
  });
}


// ---- Accounts (v9) ----

const ACCOUNT_REFRESH_MS = 60_000;

/**
 * content script が読み取ったアカウントを記録する (accounts と lastSeenAccount)。
 * 内容が変わっていなければ、最後の記録から 1 分以内は書き込まない (DOM の変化のたびに呼ばれるため)。
 */
export function noteAccount(input: { handle: string; displayName?: string; avatar?: string }, now = Date.now()): Promise<Account> {
  if (shouldRelayToBackground()) return relayStorageOp<Account>('noteAccount', { input, now });
  return serial(async () => {
    await ensureMigrated();
    const handle = input.handle.replace(/^@/, '').trim();
    const id = accountIdOf(handle);
    if (!id || id === UNKNOWN_ACCOUNT_ID) throw new StorageError(t('errInvalidImport'));
    const accounts = await read<Record<string, Account>>(KEY_ACCOUNTS, {});
    const prev = accounts[id];
    const last = await read<Account | null>(KEY_LAST_ACCOUNT, null);
    const next: Account = {
      id,
      handle,
      displayName: input.displayName ?? prev?.displayName,
      avatar: (isEmojiImageUrl(input.avatar) ? undefined : input.avatar)
        ?? (isEmojiImageUrl(prev?.avatar) ? undefined : prev?.avatar),
      lastSeenAt: now,
    };
    const same = prev && last?.id === id && prev.handle === next.handle && prev.displayName === next.displayName && prev.avatar === next.avatar;
    if (same && now - prev.lastSeenAt < ACCOUNT_REFRESH_MS) return prev;
    await chrome.storage.local.set({ [KEY_ACCOUNTS]: { ...accounts, [id]: next }, [KEY_LAST_ACCOUNT]: next });
    return next;
  });
}

/** content script が最後に読み取ったアカウント (manager / サイドパネル / popup の既定の表示アカウント) */
export async function getLastSeenAccount(): Promise<Account | null> {
  const a = await read<Account | null>(KEY_LAST_ACCOUNT, null);
  return a && validAccount(a) ? a : null;
}

/** accounts の変更を時刻だけの場合も通知する。保存データは読み直さず、解除関数を返す。 */
export function onAccountsTouched(cb: () => void): () => void {
  const listener = (changes: Record<string, unknown>, area: string) => {
    if (area === 'local' && KEY_ACCOUNTS in changes) cb();
  };
  chrome.storage.onChanged?.addListener(listener as never);
  return () => chrome.storage.onChanged?.removeListener(listener as never);
}

/** lastSeenAccount が変わったら呼ばれる (x.com でアカウントを切り替えた、など)。解除関数を返す */
export function onLastSeenAccountChanged(cb: () => void): () => void {
  const listener = (changes: Record<string, unknown>, area: string) => {
    if (area === 'local' && KEY_LAST_ACCOUNT in changes) cb();
  };
  chrome.storage.onChanged?.addListener(listener as never);
  return () => chrome.storage.onChanged?.removeListener(listener as never);
}

export interface AccountSummary {
  account: Account;
  /** 保存したポストの件数 */
  count: number;
}

/** 'unknown' を表す Account (保存はしない。表示名は accountLabel が解決する) */
export const UNKNOWN_ACCOUNT: Account = { id: UNKNOWN_ACCOUNT_ID, handle: '', lastSeenAt: 0 };

/**
 * 切替メニューに出すアカウント一覧: 保存履歴のあるアカウント + 最後に読み取ったアカウント (保存が 0 件でも)。
 * 「アカウント未設定」は、そのデータ (ポストかフォルダ) があるときだけ。新しく見たアカウントが先、未設定は最後。
 */
export async function listAccounts(): Promise<AccountSummary[]> {
  // 件数はキーの一覧だけから数える (ポストの値は読まない)
  return accountSummaries(await countByAccount(await keysOf()));
}

/**
 * 管理画面の一覧とアカウント別件数を、同じキーの一覧から作る。値を読むのは表示中のアカウントのポストだけ。
 * 表示中のアカウントは呼んだ時点で固定する (読み出しの途中で setAccountScope が呼ばれても、別のアカウントの一覧を混ぜない)
 */
export async function listBookmarksWithAccounts(): Promise<{ bookmarks: Bookmark[]; accounts: AccountSummary[] }> {
  const activeScope = scope;
  const [keys, folders] = await Promise.all([keysOf(), readAllFolders()]);
  const [map, accounts] = await Promise.all([
    exactKeysOf(keys, activeScope).then((own) => readMany(own.map((key) => key.slice(3)))),
    countByAccount(keys).then((counts) => accountSummaries(counts, folders)),
  ]);
  return { bookmarks: Object.values(map).filter((b) => b.accountId === activeScope), accounts };
}

/** 初期表示では全アカウントの件数をキーから集計し、選択後にそのアカウントの本文だけを読む。 */
export async function loadManagerData(): Promise<{
  accounts: AccountSummary[];
  forAccount: (accountId: string) => Promise<{ bookmarks: Bookmark[]; folders: Folder[] }>;
}> {
  const [keys, folders] = await Promise.all([keysOf(), readAllFolders()]);
  const accounts = await accountSummaries(await countByAccount(keys), folders);
  return {
    accounts,
    forAccount: async (accountId) => {
      const own = await exactKeysOf(keys, accountId);
      const rows = own.length ? await chrome.storage.local.get<Record<string, Bookmark>>(own) : {};
      return {
        bookmarks: Object.values(rows).filter((b) => b.accountId === accountId),
        folders: folderList(folders.filter((f) => f.accountId === accountId)),
      };
    },
  };
}

/** アカウントごとのポストの件数 (counts) から、切替メニューのアカウント一覧を作る */
async function accountSummaries(counts: Map<string, number>, loadedFolders?: Folder[]): Promise<AccountSummary[]> {
  const [accounts, folders, last] = await Promise.all([
    read<Record<string, Account>>(KEY_ACCOUNTS, {}),
    loadedFolders ?? readAllFolders(),
    getLastSeenAccount(),
  ]);
  const hasFolders = new Set(folders.map((f) => f.accountId));
  const out: AccountSummary[] = [];
  const ids = new Set([...Object.keys(accounts), ...counts.keys(), ...(last ? [last.id] : [])]);
  for (const id of ids) {
    const count = counts.get(id) ?? 0;
    if (id === UNKNOWN_ACCOUNT_ID) {
      if (count > 0 || hasFolders.has(id)) out.push({ account: UNKNOWN_ACCOUNT, count });
      continue;
    }
    const account = accounts[id] ?? (last?.id === id ? last : { id, handle: id, lastSeenAt: 0 });
    if (count > 0 || last?.id === id || hasFolders.has(id)) out.push({ account, count });
  }
  const rank = (a: AccountSummary) => (a.account.id === UNKNOWN_ACCOUNT_ID ? -Infinity : a.account.lastSeenAt);
  return out.sort((a, b) => rank(b) - rank(a));
}

/**
 * from アカウントのフォルダとポストを to アカウントへ移す (「アカウント未設定」の割り当て / ハンドル変更後の付け替え)。
 * 同じ tweetId が移動先にすでにあればフォルダを統合する (savedAt は古いほう、本文は移動先を残す)。
 * 「未分類」フォルダは移動先にあればそちらへ統合する。1 回の書き込み。
 */
type AssignWrittenEntry = {
  foldersSig: string;
  snapshotSig: string;
  folderIds: string[];
};

const assignFoldersSig = (b: Bookmark): string =>
  fingerprintText(canonicalJson({ savedAt: b.savedAt, folderIds: [...b.folderIds].sort(cmpStr) }));

const assignSnapshotSig = (b: Bookmark): string =>
  fingerprintText(canonicalJson(b.snapshot));

type SavedAssignRemap = {
  to: string;
  map: Record<string, string>;
  written?: Record<string, AssignWrittenEntry>;
};

/** 削除・Undo・上書きされたキーが assignAccount の移動済み印にあれば無効化する追加項目を返す */
async function clearAssignWrittenExtra(keys: readonly string[]): Promise<Record<string, unknown>> {
  if (keys.length === 0) return {};
  const savedRemaps = await read<Record<string, SavedAssignRemap>>(KEY_ASSIGN_REMAP, {});
  let changed = false;
  const nextRemaps: Record<string, SavedAssignRemap> = { ...savedRemaps };
  for (const [from, entry] of Object.entries(savedRemaps)) {
    if (!entry?.written) continue;
    let entryChanged = false;
    const nextWritten = { ...entry.written };
    for (const key of keys) {
      if (key in nextWritten) {
        delete nextWritten[key];
        entryChanged = true;
      }
    }
    if (entryChanged) {
      nextRemaps[from] = { ...entry, written: nextWritten };
      changed = true;
    }
  }
  return changed ? { [KEY_ASSIGN_REMAP]: nextRemaps } : {};
}

// 同じ投稿を統合するときは通常の所属を優先し、両方がアーカイブなら新しい日時を残す。
function mergeAssignedPost(destination: Bookmark, source: Bookmark, additions: string[]): Bookmark {
  const merged = {
    ...destination,
    savedAt: Math.min(destination.savedAt, source.savedAt),
    snapshot: keepFullText(source.snapshot, destination.snapshot),
  };
  if (destination.archived && source.archived) {
    const archivedAt = Math.max(destination.archivedAt ?? destination.savedAt, source.archivedAt ?? source.savedAt);
    return { ...merged, folderIds: [], archivedAt };
  }
  const { archived: _flag, archivedAt: _time, ...active } = merged;
  return { ...active, folderIds: [...new Set([...destination.folderIds, ...additions])] };
}

/** アカウントの保存内容を別のアカウントに統合する */
export function assignAccount(from: string, to: string): Promise<{ moved: number; merged: number }> {
  return serial(async () => {
    if (!to || from === to) throw new StorageError(t('errNotFound'));
    const [folders, map, accounts, provenance, savedRemaps, genState] = await Promise.all([
      readAllFolders(),
      readMap(),
      read<Record<string, Account>>(KEY_ACCOUNTS, {}),
      read<Record<string, string>>(KEY_EMPTY_FOLDER_MAP, {}),
      read<Record<string, SavedAssignRemap>>(KEY_ASSIGN_REMAP, {}),
      readGenState(),
    ]);
    const before = { ...map };
    const dest = folders.filter((f) => f.accountId === to);
    const destIds = new Set(dest.map((f) => f.id));
    const hasInbox = destIds.has(INBOX_ID);
    let order = dest.reduce((m, f) => Math.max(m, f.order), -1);
    const sourceFolders = folders.filter((x) => x.accountId === from).sort((a, b) => a.order - b.order);
    const prevRemap = savedRemaps[from]?.to === to ? savedRemaps[from] : undefined;
    // 前回の assignAccount で set 成功・remove 失敗した再試行なら、移動先に存在する割当先 ID と項目別の移動済み印を引き継ぐ
    const idRemap = new Map<string, string>(
      prevRemap ? Object.entries(prevRemap.map).filter(([, mapped]) => destIds.has(mapped)) : [],
    );
    const prevWritten: Record<string, AssignWrittenEntry> = prevRemap?.written ? { ...prevRemap.written } : {};
    const written: Record<string, AssignWrittenEntry> = { ...prevWritten };
    for (const f of sourceFolders) {
      if (f.id === INBOX_ID && hasInbox) continue;
      if (f.id !== INBOX_ID && destIds.has(f.id)) {
        const nextId = newId();
        idRemap.set(f.id, nextId);
        destIds.add(nextId);
      } else {
        destIds.add(f.id);
      }
    }
    const remapId = (id: string): string => idRemap.get(id) ?? id;
    const movedFolders: Folder[] = [];
    for (const f of sourceFolders) {
      if (f.id === INBOX_ID && hasInbox) continue; // 移動先の「未分類」に統合
      const id = remapId(f.id);
      const parentId = f.parentId !== undefined ? remapId(f.parentId) : undefined;
      movedFolders.push({ ...f, id, ...(parentId !== undefined ? { parentId } : {}), accountId: to, order: ++order });
    }
    let moved = 0;
    let merged = 0;
    let destTouched = false;
    const movedSourceKeys: string[] = [];
    for (const [k, b] of Object.entries(map)) {
      if (b.accountId !== from) continue;
      delete map[k];
      const fSig = assignFoldersSig(b);
      const sSig = assignSnapshotSig(b);
      const prevEntry = prevWritten[k];
      const nk = bookmarkKey(to, b.tweetId);
      const ex = map[nk];
      if (prevEntry) {
        const foldersUnchanged = prevEntry.foldersSig === fSig;
        const snapshotUnchanged = prevEntry.snapshotSig === sSig;
        if (foldersUnchanged && snapshotUnchanged) continue;
        // すでに移動済みだったポストが移動先で削除されている場合、本文更新だけでは復活させない
        if (!ex) {
          if (foldersUnchanged) continue;
        } else if (foldersUnchanged) {
          // 移動元の本文 (全文取得など) だけが変わった場合は、移動先の所属を巻き戻さず本文だけを反映する
          const nextSnap = keepFullText(b.snapshot, ex.snapshot);
          if (nextSnap !== ex.snapshot) {
            map[nk] = { ...ex, snapshot: nextSnap };
            destTouched = true;
          }
          written[k] = { foldersSig: fSig, snapshotSig: sSig, folderIds: [...b.folderIds] };
          continue;
        } else {
          // 移動元に後から足されたフォルダ差分と本文だけを残存する移動先へ反映し、移動先で外した旧フォルダは戻さない
          const prevSet = new Set(prevEntry.folderIds);
          const addedOnly = b.folderIds.filter((id) => !prevSet.has(id)).map(remapId);
          map[nk] = mergeAssignedPost(ex, b, addedOnly);
          merged++;
          written[k] = { foldersSig: fSig, snapshotSig: sSig, folderIds: [...b.folderIds] };
          movedSourceKeys.push(k);
          destTouched = true;
          continue;
        }
      }
      const remappedFolderIds = b.folderIds.map(remapId);
      if (ex) {
        map[nk] = mergeAssignedPost(ex, b, remappedFolderIds);
        merged++;
      } else {
        map[nk] = { ...b, accountId: to, folderIds: remappedFolderIds };
        moved++;
      }
      written[k] = { foldersSig: fSig, snapshotSig: sSig, folderIds: [...b.folderIds] };
      movedSourceKeys.push(k);
      destTouched = true;
    }
    const bumped = bumpGenState(genState.epoch, genState.genMap, movedSourceKeys);
    if (destTouched || movedFolders.length > 0) {
      // 移動先の木 (既存 + 移したフォルダ) の祖先表は、ループの外で 1 回だけ作る
      const includeAncestors = withAncestorResolver([...dest, ...movedFolders]);
      for (const [k, b] of Object.entries(map)) {
        if (b.accountId === to) map[k] = { ...b, folderIds: b.archived ? [] : includeAncestors(b.folderIds) };
      }
    }
    delete accounts[from];
    let provChanged = false;
    for (const key of Object.keys(provenance)) {
      if (key.startsWith(`${from}\u0000`)) {
        delete provenance[key];
        provChanged = true;
      }
    }
    const nextRemaps = { ...savedRemaps };
    const hadRemap = from in nextRemaps;
    const shouldSaveRemap = idRemap.size > 0 || Object.keys(written).length > 0;
    if (shouldSaveRemap) nextRemaps[from] = { to, map: Object.fromEntries(idRemap), written };
    const remainingRemaps = { ...nextRemaps };
    delete remainingRemaps[from];
    // 他アカウントの保留記録が無ければ remove と同じ 1 回の呼び出しで一時記録を消す (remove 失敗時は set 側の記録がそのまま残る)
    const removeRemapAtomically = (shouldSaveRemap || hadRemap) && Object.keys(remainingRemaps).length === 0;
    await writeBookmarkChanges(
      before,
      map,
      {
        [KEY_FOLDERS]: [...folders.filter((f) => f.accountId !== from), ...movedFolders],
        [KEY_ACCOUNTS]: accounts,
        ...(provChanged ? { [KEY_EMPTY_FOLDER_MAP]: provenance } : {}),
        ...(shouldSaveRemap ? { [KEY_ASSIGN_REMAP]: nextRemaps } : {}),
        ...bumped.extra,
      },
      removeRemapAtomically ? [KEY_ASSIGN_REMAP] : [],
    );
    if ((shouldSaveRemap || hadRemap) && !removeRemapAtomically) {
      await chrome.storage.local.set({ [KEY_ASSIGN_REMAP]: remainingRemaps });
    }
    return { moved, merged };
  });
}

/** 1 つのアカウントのフォルダ・ポスト・アカウント情報を削除する (取り消し不可。X 側には触らない) */
export function deleteAccountData(accountId: string): Promise<void> {
  return serial(async () => {
    // 消すポストはキーの一覧から決める (このアカウントのキーだけ。ポストの値も、他のアカウントのデータも読まない)
    const [folders, storedKeys, accounts, provenance, savedRemaps, genState] = await Promise.all([
      readAllFolders(),
      keysOf(accountId),
      read<Record<string, Account>>(KEY_ACCOUNTS, {}),
      read<Record<string, string>>(KEY_EMPTY_FOLDER_MAP, {}),
      read<Record<string, SavedAssignRemap>>(KEY_ASSIGN_REMAP, {}),
      readGenState(),
    ]);
    // 世代表のキーは bm: を付けない accountId:tweetId
    const deletedKeys = storedKeys.map((key) => key.slice(3));
    const bumped = bumpGenState(genState.epoch, genState.genMap, deletedKeys);
    delete accounts[accountId];
    let hasProv = false;
    for (const key of Object.keys(provenance)) {
      if (key === accountId || key.startsWith(`${accountId}\u0000`)) {
        delete provenance[key];
        hasProv = true;
      }
    }
    const nextRemaps = { ...savedRemaps };
    let remapChanged = false;
    for (const [fromKey, entry] of Object.entries(nextRemaps)) {
      if (fromKey === accountId || entry.to === accountId) {
        delete nextRemaps[fromKey];
        remapChanged = true;
      }
    }
    const removeRemapKey = remapChanged && Object.keys(nextRemaps).length === 0;
    // writeBookmarkChanges と同じく、set のあとに消す (これまでと同じ書き込みの順)
    await chrome.storage.local.set({
      [KEY_FOLDERS]: folders.filter((f) => f.accountId !== accountId),
      [KEY_ACCOUNTS]: accounts,
      ...(hasProv ? { [KEY_EMPTY_FOLDER_MAP]: provenance } : {}),
      ...(remapChanged && !removeRemapKey ? { [KEY_ASSIGN_REMAP]: nextRemaps } : {}),
      ...bumped.extra,
    });
    const removed = [...storedKeys, ...(removeRemapKey ? [KEY_ASSIGN_REMAP] : [])];
    if (removed.length) await chrome.storage.local.remove(removed);
  });
}

export interface DataCounts {
  folders: number;
  posts: number;
  accounts: number;
}

/** 保存データの総数 (「すべてのデータを削除」の確認表示用) */
export async function countAllData(): Promise<DataCounts> {
  // ポストの数はキーの一覧だけから数える (値は読まない)
  const [folders, keys, accounts] = await Promise.all([
    readAllFolders(),
    keysOf(),
    read<Record<string, Account>>(KEY_ACCOUNTS, {}),
  ]);
  return { folders: folders.length, posts: keys.length, accounts: Object.keys(accounts).length };
}

/** フォルダ・保存したポスト・アカウント情報 (lastSeenAccount を含む) をすべて削除する。設定は残す。取り消し不可 */
export function deleteAllData(): Promise<void> {
  return serial(async () => {
    const [keys, { epoch }] = await Promise.all([keysOf(), readGenState()]);
    await chrome.storage.local.set({
      [KEY_FOLDERS]: [],
      [KEY_ACCOUNTS]: {},
      [KEY_SCHEMA]: SCHEMA_VERSION,
      [KEY_REPAIRED]: true,
      [KEY_GEN_EPOCH]: epoch + 1,
    });
    // 旧キー bookmarks も消す (残すと、次の起動で裏方が回収して、消したポストが戻る)
    await chrome.storage.local.remove([
      ...keys, KEY_LAST_ACCOUNT, KEY_BOOKMARKS, KEY_EMPTY_FOLDER_MAP, KEY_ASSIGN_REMAP, KEY_GEN_MAP, KEY_IMAGES,
    ]);
  });
}

/** ツリーの開閉は端末ごとの設定。呼び出し側は chrome.storage を直接触らず、この 2 つを使う */
export const getCollapsedFolders = async (): Promise<string[]> => (await getSettings()).folderTreeCollapsed ?? [];
export const setCollapsedFolders = async (ids: string[]): Promise<void> => {
  await updateSettings({ folderTreeCollapsed: [...new Set(ids)] });
};
