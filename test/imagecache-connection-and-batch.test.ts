// 版: v87
// 画像キャッシュの IndexedDB の接続の使い回し、まとめての削除、容量の手元での計算、保存時の取得の重複の排除を確かめる。
// まとめての取得と保存時の取得が同じ順番待ちを使うこと、重複の排除がアカウントを区別することも確かめる
import 'fake-indexeddb/auto';
import { IDBFactory } from 'fake-indexeddb';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { installChromeMock } from './chrome-mock';
import { IdbIndex, IdbStore, MemoryStore, setHandleStorage, type CacheMeta } from '../src/shared/imagecache';
import {
  afterPostsRemoved,
  cacheMissing,
  cachePostById,
  evictToFit,
  openStore,
  pruneOrphans,
  type CacheDeps,
} from '../src/shared/cacheops';
import { DEFAULT_IMAGE_CACHE, updateImageCache } from '../src/shared/settings';
import { addCollected, deleteBookmarks, setAccountScope } from '../src/shared/storage';
import type { Bookmark } from '../src/shared/models';

const blob = (n: number) => new Blob([new Uint8Array(n)], { type: 'image/jpeg' });
const img = (n: string) => `https://pbs.twimg.com/media/${n}?format=jpg&name=small`;
const bookmark = (tweetId: string, media: string[], savedAt = 1000): Bookmark => ({
  accountId: 'me',
  tweetId,
  folderIds: ['inbox'],
  savedAt,
  snapshot: {
    text: '架空の本文',
    author: 'Sample User',
    handle: '@sample_user',
    media,
    url: `https://x.com/sample_user/status/${tweetId}`,
  },
});

/** 画像の取得の偽物。呼ばれた URL を記録し、release まで応答を止められる */
function fakeDeps(size = 100): CacheDeps & { calls: string[]; hold: () => () => void } {
  const calls: string[] = [];
  let gate: Promise<void> = Promise.resolve();
  return {
    calls,
    delay: async () => {},
    hold: () => {
      let release!: () => void;
      gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      return release;
    },
    fetch: (async (url: string) => {
      calls.push(url);
      await gate;
      return { ok: true, status: 200, blob: async () => blob(size) };
    }) as unknown as typeof fetch,
  };
}

let factory: IDBFactory;
beforeEach(() => {
  installChromeMock();
  factory = new IDBFactory();
  (globalThis as any).indexedDB = factory;
  let kept: any = null;
  setHandleStorage({ save: async (h) => void (kept = h), load: async () => kept });
  setAccountScope('me');
});
afterEach(() => {
  vi.restoreAllMocks();
  setHandleStorage(null);
});

it('IdbStore・IdbIndex・openStore は同じ IDBFactory の接続を 1 つだけ開いて使い回す', async () => {
  const open = vi.spyOn(factory, 'open');
  await new IdbStore().put('1', '1', blob(10));
  await new IdbStore().list();
  await (await openStore('idb')).store!.usage();
  await new IdbIndex().all();
  await new IdbStore(factory).get('1', '1');
  expect(open).toHaveBeenCalledTimes(1);
});

it('indexedDB が別の IDBFactory に替わったら、新しい方で開き直す', async () => {
  await new IdbStore().put('1', '1', blob(10));
  const next = new IDBFactory();
  (globalThis as any).indexedDB = next;
  const open = vi.spyOn(next, 'open');
  expect(await new IdbStore().list()).toEqual([]);
  expect(open).toHaveBeenCalledTimes(1);
});

it('DB の削除 (versionchange) を止めずに接続を閉じ、次の操作で開き直す', async () => {
  const open = vi.spyOn(factory, 'open');
  await new IdbStore().put('1', '1', blob(10));
  await new Promise<void>((resolve, reject) => {
    const request = factory.deleteDatabase('postshelf-images');
    request.onsuccess = () => resolve();
    request.onerror = () => reject(request.error);
    request.onblocked = () => reject(new Error('blocked'));
  });
  expect(await new IdbStore().list()).toEqual([]);
  expect(open).toHaveBeenCalledTimes(2);
});

it('removePosts は複数のポストの画像を 1 つのトランザクションで消す', async () => {
  const store = new IdbStore();
  for (const id of ['1', '2', '3']) await store.put(id, '1', blob(10));
  await store.put('1', '2', blob(10));
  const tx = vi.spyOn(IDBDatabase.prototype, 'transaction');
  await store.removePosts(['1', '3']);
  expect(tx).toHaveBeenCalledTimes(1);
  expect((await store.list()).map((m) => m.tweetId)).toEqual(['2']);
});

it('evictToFit と pruneOrphans は、まとめて消せる保存先では 1 回の削除にする', async () => {
  const store = new MemoryStore();
  for (const [id, at] of [['1', 1], ['2', 2], ['3', 3], ['4', 4]] as const) {
    await store.put(id, '1', blob(100), { postSavedAt: at });
  }
  const many = vi.spyOn(store, 'removePosts');
  const one = vi.spyOn(store, 'removePost');
  expect(await evictToFit(store, 150)).toBe(3);
  expect(many).toHaveBeenCalledExactlyOnceWith(['1', '2', '3']);
  await store.put('5', '1', blob(100), { postSavedAt: 5 });
  expect(await pruneOrphans(store, new Set(['5']))).toBe(1);
  expect(many).toHaveBeenLastCalledWith(['4']);
  expect(one).not.toHaveBeenCalled();
});

it('まとめて消せない保存先では、これまでどおり 1 件ずつ消す', async () => {
  const removed: string[] = [];
  const list: CacheMeta[] = ['1', '2'].map((tweetId, i) => ({
    tweetId,
    name: '1',
    size: 100,
    savedAt: 0,
    type: 'image/jpeg',
    postSavedAt: i,
  }));
  const store = {
    kind: 'memory' as const,
    put: async () => {},
    get: async () => null,
    removePost: async (id: string) => void removed.push(id),
    usage: async () => ({ bytes: 200, files: 2, posts: 2 }),
    list: async () => list,
    clear: async () => {},
  };
  expect(await evictToFit(store, 0)).toBe(2);
  expect(removed).toEqual(['1', '2']);
});

it('cacheMissing は画像の枚数によらず、保存先の一覧を最初に 1 回だけ読む', async () => {
  const store = new MemoryStore();
  const list = vi.spyOn(store, 'list');
  const usage = vi.spyOn(store, 'usage');
  const bookmarks = Array.from({ length: 20 }, (_, i) => bookmark(String(i + 1), [img(`A${i}`), img(`B${i}`)], i));
  const result = await cacheMissing(store, { ...DEFAULT_IMAGE_CACHE, enabled: true }, bookmarks, { deps: fakeDeps() });
  expect(result).toMatchObject({ cached: 40, done: 40, total: 40, full: false });
  expect(list).toHaveBeenCalledTimes(1);
  expect(usage).not.toHaveBeenCalled();
});

it('cacheMissing は手元の合計が上限を超えるときだけ読み直し、古いポストから消して続ける', async () => {
  const store = new MemoryStore();
  const cfg = { ...DEFAULT_IMAGE_CACHE, enabled: true, maxBytes: 250 };
  const list = vi.spyOn(store, 'list');
  const bookmarks = [bookmark('1', [img('A')], 1), bookmark('2', [img('B')], 2), bookmark('3', [img('C')], 3)];
  const result = await cacheMissing(store, cfg, bookmarks, { deps: fakeDeps() });
  // 新しい順に 3 → 2 を入れ、1 を入れる前に上限を超えるので、いちばん古い 2 を消す (取得中のポストは残す)
  expect(result).toMatchObject({ cached: 3, full: false });
  expect(list).toHaveBeenCalledTimes(2);
  expect((await store.list()).map((m) => m.tweetId).sort()).toEqual(['1', '3']);
});

it('容量がいっぱいで stop のときは、読み直しても入らなければ止める', async () => {
  const store = new MemoryStore();
  await store.put('9', '1', blob(200), { postSavedAt: 9 });
  const cfg = { ...DEFAULT_IMAGE_CACHE, enabled: true, maxBytes: 250, onFull: 'stop' as const };
  const result = await cacheMissing(store, cfg, [bookmark('1', [img('A'), img('B')])], { deps: fakeDeps() });
  expect(result).toMatchObject({ cached: 0, full: true });
  expect((await store.list()).map((m) => m.tweetId)).toEqual(['9']);
});

it('cachePostById は始まる前の同じポストの依頼を 1 回にまとめ、依頼を 1 件ずつ順に処理する', async () => {
  (globalThis as any).chrome.permissions = { contains: async () => true, request: async () => true };
  await updateImageCache({ enabled: true });
  await addCollected([
    { tweetId: '40', snapshot: bookmark('40', [img('A')]).snapshot },
    { tweetId: '41', snapshot: bookmark('41', [img('B')]).snapshot },
  ]);
  const deps = fakeDeps();
  const release = deps.hold();
  const first = cachePostById('40', 'me', deps);
  const second = cachePostById('41', 'me', deps);
  const again = cachePostById('41', 'me', deps);
  expect(again).toBe(second);
  await vi.waitFor(() => expect(deps.calls).toHaveLength(1));
  // 1 件目の取得が終わるまで、2 件目は始めない
  expect(deps.calls[0]).toContain('/media/A');
  release();
  expect(await first).toMatchObject({ cached: 1 });
  expect(await second).toMatchObject({ cached: 1 });
  expect(deps.calls).toHaveLength(2);
});

it('cachePostById は実行中に届いた同じポストの依頼を、もう 1 回分だけ後ろに並べる', async () => {
  (globalThis as any).chrome.permissions = { contains: async () => true, request: async () => true };
  await updateImageCache({ enabled: true });
  await addCollected([{ tweetId: '40', snapshot: bookmark('40', [img('A')]).snapshot }]);
  const deps = fakeDeps();
  const release = deps.hold();
  const running = cachePostById('40', 'me', deps);
  await vi.waitFor(() => expect(deps.calls).toHaveLength(1));
  const queued = cachePostById('40', 'me', deps);
  expect(cachePostById('40', 'me', deps)).toBe(queued);
  expect(queued).not.toBe(running);
  release();
  expect(await running).toMatchObject({ cached: 1 });
  // 2 回目は取得済みの画像を取り直さない
  expect(await queued).toMatchObject({ cached: 0, skipped: 1 });
  expect(deps.calls).toHaveLength(1);
});

// 手元で数えた合計 (onFull: stop の判定に使う) を、ほかの書き込みでずらさないための順番待ち
it('cacheMissing の取得中は、保存時の取得 (cachePostById) を始めない', async () => {
  (globalThis as any).chrome.permissions = { contains: async () => true, request: async () => true };
  const cfg = { ...DEFAULT_IMAGE_CACHE, enabled: true, onFull: 'stop' as const };
  await updateImageCache(cfg);
  await addCollected([{ tweetId: '40', snapshot: bookmark('40', [img('P')]).snapshot }]);
  const store = new IdbStore();
  const bulk = fakeDeps();
  const releaseBulk = bulk.hold();
  const missing = cacheMissing(store, cfg, [bookmark('1', [img('A')])], { deps: bulk });
  await vi.waitFor(() => expect(bulk.calls).toHaveLength(1));
  const single = fakeDeps();
  const byId = cachePostById('40', 'me', single);
  await new Promise((resolve) => setTimeout(resolve, 20));
  // まとめての取得が終わるまで、保存時の取得は画像を取りに行かない
  expect(single.calls).toEqual([]);
  releaseBulk();
  expect(await missing).toMatchObject({ cached: 1, full: false });
  expect(await byId).toMatchObject({ cached: 1 });
  expect(single.calls).toHaveLength(1);
});

it('拡張のページと裏方では、まとめての取得も保存時の取得も postshelf:imagecache のロックの中で行う', async () => {
  (globalThis as any).chrome.permissions = { contains: async () => true, request: async () => true };
  await updateImageCache({ enabled: true });
  await addCollected([{ tweetId: '40', snapshot: bookmark('40', [img('P')]).snapshot }]);
  vi.stubGlobal('location', { protocol: 'chrome-extension:' });
  let inside = 0;
  const request = vi.fn(async (_name: string, callback: () => Promise<unknown>) => {
    inside++;
    try {
      return await callback();
    } finally {
      inside--;
    }
  });
  Object.defineProperty(navigator, 'locks', { value: { request }, configurable: true });
  try {
    const deps = fakeDeps();
    const fetchImage = deps.fetch;
    const insideAtFetch: number[] = [];
    deps.fetch = (async (...args: Parameters<typeof fetch>) => {
      insideAtFetch.push(inside);
      return fetchImage(...args);
    }) as typeof fetch;
    await cacheMissing(new MemoryStore(), { ...DEFAULT_IMAGE_CACHE, enabled: true }, [bookmark('1', [img('A')])], { deps });
    await cachePostById('40', 'me', deps);
    expect(request.mock.calls.filter(([name]) => name === 'postshelf:imagecache')).toHaveLength(2);
    // どちらの取得も、ロックを持っている間に行う
    expect(insideAtFetch).toHaveLength(2);
    expect(insideAtFetch.every((n) => n > 0)).toBe(true);
  } finally {
    delete (navigator as { locks?: unknown }).locks;
    vi.unstubAllGlobals();
  }
});

it('cachePostById は同じポストでもアカウントが違えば、まとめずに両方を処理する', async () => {
  (globalThis as any).chrome.permissions = { contains: async () => true, request: async () => true };
  await updateImageCache({ enabled: true });
  await addCollected([{ tweetId: '40', snapshot: bookmark('40', [img('X')]).snapshot }]);
  await addCollected([{ tweetId: '50', snapshot: bookmark('50', [img('A')]).snapshot }], 1, 'sample_a');
  await addCollected([{ tweetId: '50', snapshot: bookmark('50', [img('B')]).snapshot }], 1, 'sample_b');
  const deps = fakeDeps();
  const release = deps.hold();
  const running = cachePostById('40', 'me', deps);
  await vi.waitFor(() => expect(deps.calls).toHaveLength(1));
  const first = cachePostById('50', 'sample_a', deps);
  const second = cachePostById('50', 'sample_b', deps);
  expect(second).not.toBe(first);
  release();
  await running;
  expect(await first).toMatchObject({ cached: 1 });
  await second;
  // 後の依頼のアカウントで上書きされず、sample_a のポストの画像も取りに行く
  expect(deps.calls.some((url) => url.includes('/media/A'))).toBe(true);
});

it('afterPostsRemoved はポストの値を読まず、キーの一覧だけで消えたポストの画像を消す', async () => {
  await addCollected([
    { tweetId: '1', snapshot: bookmark('1', []).snapshot },
    { tweetId: '2', snapshot: bookmark('2', []).snapshot },
  ]);
  const store = new IdbStore();
  await store.put('1', '1', blob(10));
  await store.put('2', '1', blob(10));
  await deleteBookmarks(['1']);
  const get = vi.spyOn(chrome.storage.local, 'get');
  expect(await afterPostsRemoved()).toBe(true);
  expect((await store.list()).map((m) => m.tweetId)).toEqual(['2']);
  const requested = get.mock.calls.flatMap(([keys]) => (Array.isArray(keys) ? keys : [keys]));
  expect(requested.filter((key) => typeof key === 'string' && key.startsWith('bm:'))).toEqual([]);
  expect(requested).not.toContain(null);
});

it('afterPostsRemoved はキャッシュが空なら保存済みのキーの一覧も読まない', async () => {
  await addCollected([{ tweetId: '1', snapshot: bookmark('1', []).snapshot }]);
  const keys = vi.spyOn(chrome.storage.local, 'getKeys');
  expect(await afterPostsRemoved()).toBe(true);
  expect(keys).not.toHaveBeenCalled();
});
