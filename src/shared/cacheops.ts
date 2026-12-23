/**
 * 画像キャッシュの方針 (どの画像を、いつ、どれだけ残すか)。記憶装置そのものは imagecache.ts。
 * 通信は画像の取得 (pbs.twimg.com) だけ。X の非公開 API は呼ばない。取得した画像はこの PC の中にだけ置く。
 */
import {
  DirStore,
  IdbIndex,
  IdbStore,
  PermissionNeededError,
  NotOurFolderError,
  dirPermission,
  loadDirHandle,
  usageOf,
  type DirHandleLike,
  type ImageStore,
  type PostInfo,
} from './imagecache';
import { isTwimgUrl, withImageSize } from './media';
import type { Bookmark, Snapshot } from './models';
import {
  MAX_FETCH_FAILURES,
  clearCacheFailure,
  clearFullTextTries,
  getCacheFailures,
  getSettings,
  recordCacheFailure,
  resetCacheFailures,
  setCacheCleanupNeeded,
  type ImageCacheSettings,
} from './settings';
import { deleteAccountData, deleteAllData, exportData, getBookmarkOf, listAllBookmarks, listAllTweetIds } from './storage';
import { cleanRestored, deleteWithImages, imageKey, restoredIndex } from './restoredImages';
import { hasImagePermission } from './permissions';

export interface CacheDeps {
  fetch: typeof fetch;
  delay: (ms: number) => Promise<void>;
}
export const defaultDeps: CacheDeps = { fetch: (...a) => fetch(...a), delay: (ms) => new Promise((r) => setTimeout(r, ms)) };

/** 画像を 1 枚取得する。画像でない応答・エラー応答は例外 */
export async function fetchImageBlob(url: string, f: typeof fetch = defaultDeps.fetch): Promise<Blob> {
  const res = await f(url, { credentials: 'omit' });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const blob = await res.blob();
  if (!blob.type.startsWith('image/')) throw new Error('not an image');
  return blob;
}

export interface Target {
  /** キャッシュ上の名前 ('1', '2', … / 'video-thumb') */
  name: string;
  url: string;
}

/** ポストのキャッシュ対象: 画像は画質の設定に合わせた URL、動画はサムネイルだけ。pbs.twimg.com 以外は対象にしない (表示は URL のまま) */
export function targetsOf(snapshot: Snapshot, quality: ImageCacheSettings['quality']): Target[] {
  const out: Target[] = snapshot.media.map((u, i) => ({ name: String(i + 1), url: withImageSize(u, quality) }));
  if (snapshot.videoPoster) out.push({ name: 'video-thumb', url: snapshot.videoPoster });
  return out.filter((t) => isTwimgUrl(t.url));
}

export const postInfoOf = (b: Bookmark): PostInfo => ({ tweetId: b.tweetId, handle: b.snapshot.handle, displayName: b.snapshot.author, url: b.snapshot.url, savedAt: b.savedAt });

// ---- 記憶装置を開く ----

export type StoreStatus = 'ok' | 'unsupported' | 'no-folder' | 'needs-permission';
export interface OpenedStore {
  status: StoreStatus;
  store: ImageStore | null;
  /** dir のとき: 選んだフォルダ (許可が必要なときも返す。「許可する」ボタンで使う) */
  handle?: DirHandleLike | null;
}

export async function openStore(backend: ImageCacheSettings['backend']): Promise<OpenedStore> {
  if (typeof indexedDB === 'undefined') return { status: 'unsupported', store: null };
  if (backend === 'idb') return { status: 'ok', store: new IdbStore() };
  const handle = await loadDirHandle();
  if (!handle) return { status: 'no-folder', store: null, handle: null };
  if ((await dirPermission(handle)) !== 'granted') return { status: 'needs-permission', store: null, handle };
  return { status: 'ok', store: new DirStore(handle, new IdbIndex()), handle };
}

// ---- 容量 ----

interface PostEntry {
  tweetId: string;
  bytes: number;
  postSavedAt: number;
}

async function postsOldestFirst(store: ImageStore): Promise<{ posts: PostEntry[]; total: number }> {
  const byPost = new Map<string, PostEntry>();
  for (const m of await store.list()) {
    const e = byPost.get(m.tweetId) ?? { tweetId: m.tweetId, bytes: 0, postSavedAt: m.postSavedAt };
    e.bytes += m.size;
    e.postSavedAt = Math.min(e.postSavedAt, m.postSavedAt);
    byPost.set(m.tweetId, e);
  }
  const posts = [...byPost.values()].sort((a, b) => a.postSavedAt - b.postSavedAt);
  return { posts, total: posts.reduce((n, p) => n + p.bytes, 0) };
}

/** 複数のポストの画像を消す。まとめて消せる保存先は 1 回で、できない保存先は 1 件ずつ */
async function removePostsOf(store: ImageStore, tweetIds: readonly string[]): Promise<void> {
  if (tweetIds.length === 0) return;
  if (store.removePosts) {
    await store.removePosts(tweetIds);
    return;
  }
  for (const id of tweetIds) await store.removePost(id);
}

/** 読み込み済みの一覧 (古い順) から、合計を limit 以下にするまで消す。消したポストの数と、残りの合計を返す */
async function evictFrom(
  store: ImageStore,
  posts: readonly PostEntry[],
  total: number,
  limit: number,
  keep?: string,
): Promise<{ removed: number; bytes: number }> {
  let bytes = total;
  const victims: string[] = [];
  for (const p of posts) {
    if (bytes <= limit) break;
    if (p.tweetId === keep) continue;
    victims.push(p.tweetId);
    bytes -= p.bytes;
  }
  await removePostsOf(store, victims);
  return { removed: victims.length, bytes };
}

/** 保存日が古いポストの画像から消して、合計を limit 以下にする (keep のポストは消さない)。消したポストの数を返す */
export async function evictToFit(store: ImageStore, limit: number, keep?: string): Promise<number> {
  const { posts, total } = await postsOldestFirst(store);
  return (await evictFrom(store, posts, total, limit, keep)).removed;
}

/** 最大容量を newMax に下げたとき、消えるポストの数 (確認ダイアログ用。まだ消さない) */
export async function previewEviction(store: ImageStore, newMax: number): Promise<number> {
  const { posts, total } = await postsOldestFirst(store);
  let bytes = total;
  let n = 0;
  for (const p of posts) {
    if (bytes <= newMax) break;
    bytes -= p.bytes;
    n++;
  }
  return n;
}

/** size バイトを足せるか。足りなければ onFull に従う (evict: 古いものから消す / stop: false) */
export async function ensureRoom(store: ImageStore, cfg: ImageCacheSettings, size: number, keep?: string): Promise<boolean> {
  const { bytes } = await store.usage();
  if (bytes + size <= cfg.maxBytes) return true;
  if (cfg.onFull === 'stop') return false;
  await evictToFit(store, cfg.maxBytes - size, keep);
  return (await store.usage()).bytes + size <= cfg.maxBytes;
}

/** 1 回の取得の間、保存先の合計バイトを手元で数える (画像 1 枚ごとに保存先の全件を読み直さない) */
interface RoomTracker {
  bytes: number;
}

/**
 * size バイトを足せるか (ensureRoom と同じ規則)。手元の合計で足りるうちは保存先を読まない。
 * 手元の合計が上限を超えるときだけ、保存先の実際の一覧を 1 回読み直し (別の画面の削除なども反映する)、必要なら古いものから消す
 */
async function ensureRoomTracked(
  store: ImageStore,
  cfg: ImageCacheSettings,
  size: number,
  keep: string,
  room: RoomTracker,
): Promise<boolean> {
  if (room.bytes + size <= cfg.maxBytes) return true;
  const { posts, total } = await postsOldestFirst(store);
  room.bytes = total;
  if (total + size <= cfg.maxBytes) return true;
  if (cfg.onFull === 'stop') return false;
  room.bytes = (await evictFrom(store, posts, total, cfg.maxBytes - size, keep)).bytes;
  return room.bytes + size <= cfg.maxBytes;
}

// ---- キャッシュする ----

export interface CacheResult {
  cached: number;
  failed: number;
  skipped: number;
  /** 容量がいっぱいで保存できなかった (onFull: stop など) */
  full: boolean;
  /** フォルダの許可が無い / PostShelf のフォルダではないので書き込みを保留した */
  blocked: boolean;
}

/** まだキャッシュに無く、失敗が上限に達していない対象 */
export async function missingTargets(
  store: ImageStore,
  b: Bookmark,
  cfg: ImageCacheSettings,
  have?: Set<string>,
  failures?: Record<string, number>,
  restored?: ReadonlyMap<string, string>,
): Promise<Target[]> {
  const h = have ?? new Set((await store.list()).map((m) => `${m.tweetId}/${m.name}`));
  const f = failures ?? (await getCacheFailures());
  const local = restored ?? await restoredIndex();
  return targetsOf(b.snapshot, cfg.quality).filter((t) => {
    const key = `${b.tweetId}/${t.name}`;
    return !h.has(key) && !local.has(imageKey(t.url)) && (f[key] ?? 0) < MAX_FETCH_FAILURES;
  });
}

async function cacheOne(
  store: ImageStore,
  cfg: ImageCacheSettings,
  b: Bookmark,
  t: Target,
  deps: CacheDeps,
  r: CacheResult,
  room: RoomTracker,
): Promise<'stop' | 'next'> {
  const key = `${b.tweetId}/${t.name}`;
  let blob: Blob;
  try {
    blob = await fetchImageBlob(t.url, deps.fetch);
  } catch {
    await recordCacheFailure(key); // 失敗は記録して次の機会に再試行 (3 回失敗したら再試行を止める)
    r.failed++;
    return 'next';
  }
  try {
    if (!(await ensureRoomTracked(store, cfg, blob.size, b.tweetId, room))) {
      r.full = true;
      return 'stop';
    }
    await store.put(b.tweetId, t.name, blob, { postSavedAt: b.savedAt, post: postInfoOf(b) });
    // 対象はキャッシュに無い画像だけなので、書いた分をそのまま足す
    room.bytes += blob.size;
    await clearCacheFailure(key);
    r.cached++;
  } catch (e) {
    if (e instanceof PermissionNeededError || e instanceof NotOurFolderError) {
      r.blocked = true; // 書き込みを保留。失敗には数えない
      return 'stop';
    }
    await recordCacheFailure(key);
    r.failed++;
  }
  return 'next';
}

/** 1 ポスト分をキャッシュする (ポストを保存したとき)。キャッシュがオフなら呼び出し側が呼ばない */
export async function cachePost(store: ImageStore, cfg: ImageCacheSettings, b: Bookmark, deps: CacheDeps = defaultDeps): Promise<CacheResult> {
  const r: CacheResult = { cached: 0, failed: 0, skipped: 0, full: false, blocked: false };
  const all = targetsOf(b.snapshot, cfg.quality);
  // 一覧は 1 回だけ読み、あるかどうかの判定と容量の計算の両方に使う
  const list = await store.list();
  const todo = await missingTargets(store, b, cfg, new Set(list.map((m) => `${m.tweetId}/${m.name}`)));
  r.skipped = all.length - todo.length;
  const room: RoomTracker = { bytes: usageOf(list).bytes };
  for (const t of todo) if ((await cacheOne(store, cfg, b, t, deps, r, room)) === 'stop') break;
  return r;
}

export interface Progress {
  done: number;
  total: number;
}

/**
 * 画像キャッシュへの書き込みを、実行環境をまたいで 1 つずつにする Web Locks の名前 (管理画面のまとめての取得と、裏方の保存時の取得)。
 * まとめての取得は合計を手元で数えるので、その間に別の書き込みが入ると、onFull: stop でも上限を超えてしまう
 */
const IMAGE_CACHE_LOCK = 'postshelf:imagecache';
let imageCacheChain: Promise<unknown> = Promise.resolve();

/**
 * 画像キャッシュへ書く処理を、同じ実行環境の中では順に、拡張のページと service worker の間では Web Locks で排他して行う。
 * navigator.locks が無い環境 (テストなど) は、この実行環境の中の順番だけ。前の処理の失敗では止めない
 */
function withImageCacheLock<T>(fn: () => Promise<T>): Promise<T> {
  const locks = globalThis.navigator?.locks;
  const extensionPage = globalThis.location?.protocol === 'chrome-extension:';
  const locked = () => (locks && extensionPage ? (locks.request(IMAGE_CACHE_LOCK, () => fn()) as Promise<T>) : fn());
  const run = imageCacheChain.then(locked, locked);
  imageCacheChain = run.catch(() => undefined);
  return run;
}

/**
 * 保存済みのポストの未キャッシュの画像を、1 枚ずつ順に取得する。間隔を空ける (既定 300 ms)。いつでも中止できる。
 * 中断しても、キャッシュに入った分は残るので、次に呼ぶと続きから (未キャッシュのものだけ) 始まる。
 * 取得の間は、保存時の取得 (cachePostById) を待たせる (手元で数える合計を、別の書き込みでずらさないため)
 */
export function cacheMissing(
  store: ImageStore,
  cfg: ImageCacheSettings,
  bookmarks: Bookmark[],
  opts: { signal?: { aborted: boolean }; onProgress?: (p: Progress) => void; delayMs?: number; deps?: CacheDeps } = {},
): Promise<Progress & CacheResult & { aborted: boolean }> {
  return withImageCacheLock(() => cacheMissingNow(store, cfg, bookmarks, opts));
}

async function cacheMissingNow(
  store: ImageStore,
  cfg: ImageCacheSettings,
  bookmarks: Bookmark[],
  opts: { signal?: { aborted: boolean }; onProgress?: (p: Progress) => void; delayMs?: number; deps?: CacheDeps },
): Promise<Progress & CacheResult & { aborted: boolean }> {
  const deps = opts.deps ?? defaultDeps;
  const list = await store.list();
  const have = new Set(list.map((m) => `${m.tweetId}/${m.name}`));
  // 合計は手元で数え、上限を超えそうなときだけ保存先を読み直す (画像ごとに全件を読む O(M²) を避ける)
  const room: RoomTracker = { bytes: usageOf(list).bytes };
  const failures = await getCacheFailures();
  const plan: { b: Bookmark; t: Target }[] = [];
  const restored = await restoredIndex();
  for (const b of [...bookmarks].sort((x, y) => y.savedAt - x.savedAt)) {
    for (const t of await missingTargets(store, b, cfg, have, failures, restored)) plan.push({ b, t });
  }
  const r: CacheResult = { cached: 0, failed: 0, skipped: 0, full: false, blocked: false };
  let done = 0;
  opts.onProgress?.({ done, total: plan.length });
  let aborted = false;
  for (const { b, t } of plan) {
    if (opts.signal?.aborted) {
      aborted = true;
      break;
    }
    const res = await cacheOne(store, cfg, b, t, deps, r, room);
    done++;
    opts.onProgress?.({ done, total: plan.length });
    if (res === 'stop') break;
    if (done < plan.length) await deps.delay(opts.delayMs ?? 300);
  }
  return { ...r, done, total: plan.length, aborted };
}

// ---- 掃除 ----

/** どのアカウントにも保存されていないポストの画像を消す。消したポストの数を返す */
export async function pruneOrphans(store: ImageStore, live: Set<string>): Promise<number> {
  return removeOrphans(store, await cachedPostIds(store), live);
}

/** キャッシュに画像があるポストの ID */
async function cachedPostIds(store: ImageStore): Promise<Set<string>> {
  return new Set((await store.list()).map((m) => m.tweetId));
}

/** 読み込み済みの ID のうち、live に無いポストの画像をまとめて消す。消したポストの数を返す */
async function removeOrphans(store: ImageStore, cached: Set<string>, live: Set<string>): Promise<number> {
  const orphans = [...cached].filter((id) => !live.has(id));
  await removePostsOf(store, orphans);
  return orphans.length;
}

/**
 * ポスト / アカウントのデータを削除したあとに呼ぶ。対応する画像を消す。
 * 失敗 (フォルダの許可が無い、など) してもポストの削除は成功のまま。後で整理が必要なことを記録して、設定画面に表示する。
 */
export async function afterPostsRemoved(): Promise<boolean> {
  try {
    await cleanRestored(exportData);
    const s = await getSettings();
    // 保存済みの ID は、キャッシュに画像があるときだけ、キーの一覧から作る (ポストの値は読まない)
    let live: Promise<Set<string>> | undefined;
    let ok = true;
    for (const backend of ['idb', 'dir'] as const) {
      const opened = await openStore(backend);
      if (opened.status === 'unsupported') continue;
      if (!opened.store) {
        // 使っている保存先に届かないときだけ「整理が必要」。使っていない保存先は気にしない
        if (backend === s.imageCache.backend && opened.status === 'needs-permission') ok = false;
        continue;
      }
      const cached = await cachedPostIds(opened.store);
      if (cached.size === 0) continue;
      live ??= listAllTweetIds();
      await removeOrphans(opened.store, cached, await live);
    }
    await setCacheCleanupNeeded(!ok);
    return ok;
  } catch {
    await setCacheCleanupNeeded(true).catch(() => {});
    return false;
  }
}

/** 両方の保存先のキャッシュを空にする (届かない保存先は飛ばす)。すべて成功したら true */
export async function clearAllCaches(): Promise<boolean> {
  let ok = true;
  for (const backend of ['idb', 'dir'] as const) {
    try {
      const opened = await openStore(backend);
      if (opened.store) await opened.store.clear();
      else if (opened.status === 'needs-permission') ok = false;
    } catch {
      ok = false;
    }
  }
  await resetCacheFailures().catch(() => {});
  await setCacheCleanupNeeded(!ok).catch(() => {});
  return ok;
}

/** 「すべてのデータを削除」: データとキャッシュの両方を消す。キャッシュが消せなくてもデータの削除は成功。キャッシュが消えたかを返す */
export async function deleteAllDataAndCache(): Promise<boolean> {
  const cleared = await deleteWithImages(deleteAllData);
  await clearFullTextTries().catch(() => {});
  return (await clearAllCaches()) && cleared;
}

/** アカウントのデータを削除し、どのアカウントにも無くなったポストの画像を消す */
export async function deleteAccountDataAndCache(accountId: string): Promise<boolean> {
  await deleteAccountData(accountId);
  await clearFullTextTries(accountId).catch(() => {});
  return afterPostsRemoved();
}

// ---- 保存のきっかけ (background から) ----

/**
 * まだ始まっていない cachePostById の依頼 (`アカウント:ポスト ID` ごとに 1 つ)。始まる前に届いた同じ依頼は、これにまとめる。
 * アカウントもキーに含める (同じポストを別のアカウントで保存したとき、片方の依頼が消えないように)
 */
interface QueuedPostCache {
  deps: CacheDeps;
  result: Promise<CacheResult | null>;
}
const queuedPostCaches = new Map<string, QueuedPostCache>();

/**
 * ポストを保存したとき: キャッシュがオンで権限があれば、そのポストの画像を取得して保存する。
 * 依頼は、まとめての取得 (cacheMissing) と同じ順番待ちで 1 件ずつ処理する (同じ画像の二重の取得と、容量の計算の競合を防ぐ)。
 * 同じアカウントの同じポストの依頼が始まる前に重なったら 1 回にまとめる (deps は後の依頼のもの)。
 * 実行中に届いた同じ依頼は、画像が増えている (補われた) かもしれないので、もう 1 回分だけ後ろに並べる
 */
export function cachePostById(tweetId: string, accountId: string, deps: CacheDeps = defaultDeps): Promise<CacheResult | null> {
  const key = `${accountId}:${tweetId}`;
  const queued = queuedPostCaches.get(key);
  if (queued) {
    queued.deps = deps;
    return queued.result;
  }
  const entry = { deps } as QueuedPostCache;
  entry.result = withImageCacheLock(() => {
    // 始めた時点で待ちの印を外す。ここから後の依頼は、新しい 1 回分として並べる
    if (queuedPostCaches.get(key) === entry) queuedPostCaches.delete(key);
    return cachePostNow(tweetId, accountId, entry.deps);
  });
  queuedPostCaches.set(key, entry);
  return entry.result;
}

async function cachePostNow(tweetId: string, accountId: string, deps: CacheDeps): Promise<CacheResult | null> {
  const s = await getSettings();
  if (!s.imageCache.enabled || !(await hasImagePermission())) return null;
  // 画面のアカウントの範囲 (scope) は入れ替えない (await をまたぐので、別のアカウントの依頼と重なると戻らなくなる)。アカウントは引数で渡す
  const b = await getBookmarkOf(accountId, tweetId);
  if (!b) return null;
  const { store } = await openStore(s.imageCache.backend);
  return store ? await cachePost(store, s.imageCache, b, deps) : null;
}

// ---- 保存先の切り替え ----

/** from の画像を to へコピーする。進捗を通知する。from は消さない (設定を切り替えられたあとに、呼び出し側が消す) */
export function migrateStore(from: ImageStore, to: ImageStore, onProgress?: (p: Progress) => void): Promise<void> {
  // まとめて取得 (cacheMissing) や裏方の保存と並行すると onFull: stop の容量上限を超え得るため、同じ排他で直列化する
  return withImageCacheLock(async () => {
    const list = await from.list();
    const info = new Map((await listAllBookmarks()).map((b) => [b.tweetId, postInfoOf(b)]));
    let done = 0;
    onProgress?.({ done, total: list.length });
    for (const m of list) {
      const blob = await from.get(m.tweetId, m.name);
      if (blob) await to.put(m.tweetId, m.name, blob, { postSavedAt: m.postSavedAt, post: info.get(m.tweetId) });
      onProgress?.({ done: ++done, total: list.length });
    }
  });
}
