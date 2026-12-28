import 'fake-indexeddb/auto';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { imageScope, maintainCache, readImage, serverStore, supplementPage } from '../server/chrome/imageCache';
import type { Page } from '../server/chrome/session';
import { installChromeMock } from './chrome-mock';
import { FakeDir } from './fake-fs';
import * as cache from '../src/shared/imagecache';
import { DEFAULT_IMAGE_CACHE } from '../src/shared/settings';

const gif = new Blob(['GIF89a', 'sample'], { type: 'image/gif' });
const target = { tweet: '11', key: 'https://pbs.twimg.com/media/sample?name=large', generation: 'g', revision: 1 };
const cfg = { ...DEFAULT_IMAGE_CACHE, enabled: true, quality: 'orig' as const };
const signal = new AbortController().signal;
const fetchImage = vi.fn();
function connection() {
  return {
    image: vi.fn(() => async () => gif),
    missing: vi.fn(async () => false),
    check: vi.fn(async () => {}),
    profile: vi.fn(async () => ({ key: 'https://pbs.twimg.com/profile_images/sample.jpg', generation: 'one' })),
  };
}
beforeEach(() => {
  installChromeMock().settings = { imageCache: cfg };
  Object.assign(chrome, { permissions: { contains: async () => true } });
  vi.stubGlobal('navigator', { locks: { request: (_: string, ...args: any[]) => args.at(-1)() } });
  vi.stubGlobal('fetch', fetchImage.mockReset());
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it.each(['idb', 'dir'] as const)('無効時も収録済み画像を再表示し通常版と別の世代に混ぜない（%s）', async backend => {
  const root = new FakeDir();
  await cache.prepareDirectory(root, '', async () => false);
  vi.spyOn(cache, 'loadDirHandle').mockResolvedValue(root);
  const page = { serverId: 's', epoch: '1', account: 'a' };
  const key = await imageScope('test', page);
  const store = await serverStore(key, backend);
  expect(store).toBeTruthy();
  const client = connection();
  for (const ref of [target, null]) {
    const load = async (offline: boolean, scope = key) =>
      readImage(client, await serverStore(scope, backend), ref, DEFAULT_IMAGE_CACHE, offline, true, signal, 1);
    expect(await (await load(false))?.text()).toBe(await gif.text());
    expect(await (await load(true))?.text()).toBe(await gif.text());
    for (const change of [{ epoch: '2' }, { account: 'b' }, { serverId: 'another' }]) {
      expect(await load(true, await imageScope('test', { ...page, ...change }))).toBeUndefined();
    }
  }
  const other = await imageScope('test', { ...page, account: 'b' });
  await readImage(client, await serverStore(other, backend), target, cfg, false, false, signal, 1);
  const active = { ...client, cacheIdentity: () => ({ endpoint: 'test', ...page }) };
  const second = { ...client, cacheIdentity: () => ({ endpoint: 'test', ...page, account: 'b' }) };
  await store!.put('99', 'legacy', gif);
  await store!.put('99', 'tagged', gif, { serverScope: key });
  expect(await maintainCache(active, backend)).toMatchObject({ files: 2 });
  expect(await maintainCache(active, backend, gif.size)).toMatchObject({ files: 1 });
  expect(await maintainCache(active, backend, 0)).toMatchObject({ files: 0 });
  expect(await maintainCache(second, backend)).toMatchObject({ files: 1 });
  expect(client.image).toHaveBeenCalledTimes(3);
  expect(fetchImage).not.toHaveBeenCalled();
  expect(await new cache.IdbStore().list()).toHaveLength(0);
  expect(root.children.has('images')).toBe(false);
});

it.each([
  'https://pbs.twimg.com.example.org/media/sample',
  'http://pbs.twimg.com/media/sample',
  'https://sample.demo.ts.net/media/sample',
])('未収録でも許可外の画像 %s は取得しない', async key => {
  const client = connection();
  client.image.mockImplementation(() => async () => { throw new Error('404'); });
  client.missing.mockResolvedValue(true);
  await readImage(client, null, { ...target, key }, cfg, false, true, signal, 1);
  expect(fetchImage).not.toHaveBeenCalled();
});

it('サーバーが未収録を明示した画像だけを指定画質で取得し追加する', async () => {
  const client = connection();
  const load = () => readImage(client, null, target, cfg, false, true, signal, 1);
  client.image.mockImplementation(() => async () => { throw new Error('404'); });
  await load();
  expect(fetchImage).not.toHaveBeenCalled();
  client.missing.mockResolvedValue(true);
  client.image.mockImplementationOnce(() => async () => { throw new Error('404'); })
    .mockImplementation(() => async () => gif);
  fetchImage.mockResolvedValue(new Response(gif));
  expect(await (await load())?.text()).toBe(await gif.text());
  expect(fetchImage).toHaveBeenCalledWith(target.key.replace('large', 'orig'),
    expect.objectContaining({ credentials: 'omit', redirect: 'error' }));
  expect(client.image).toHaveBeenLastCalledWith(target, expect.any(Blob), signal);
});

it.each(['OFFLINE', '403', '409', '404'])('切断・拒否・許可なしで X へ問い合わせない（%s）', async code => {
  chrome.permissions.contains = vi.fn().mockResolvedValue(false);
  const client = connection();
  client.missing.mockResolvedValue(true);
  client.image.mockImplementation(() => async () => { throw new Error(code); });
  const result = readImage(client, null, target, cfg, false, true, signal, 1);
  if (code === '404') expect(await result).toBeUndefined();
  else await expect(result).rejects.toThrow(code);
  expect(fetchImage).not.toHaveBeenCalled();
});

it('追加の失敗後、閲覧では再送せず次の補完で手元の画像だけを送る', async () => {
  const client = connection();
  const store = new cache.MemoryStore();
  const load = (save: boolean) => readImage(client, store, target, cfg, false, save, signal, 1);
  client.missing.mockResolvedValue(true);
  client.image.mockImplementationOnce(() => async () => { throw new Error('404'); })
    .mockImplementationOnce(() => async () => { throw new Error('429'); });
  fetchImage.mockResolvedValue(new Response(gif));
  await expect(load(true)).rejects.toThrow('429');
  expect(await (await load(false))?.text()).toBe(await gif.text());
  expect(client.image).toHaveBeenCalledTimes(2);
  await load(true);
  expect(client.image).toHaveBeenCalledTimes(3);
  expect(client.image).toHaveBeenLastCalledWith(target, expect.any(Blob), signal);
  expect(fetchImage).toHaveBeenCalledTimes(1);
});

it.each([403, 429])('X の取得制限で補完を打ち切り、次の画像は要求しない（%s）', async status => {
  const client = connection();
  client.missing.mockResolvedValue(true);
  client.image.mockImplementation(() => async () => { throw new Error('404'); });
  fetchImage.mockResolvedValue(new Response(null, { status }));
  const page = { posts: [{ tweetId: '10', snapshot: { media: [target.key] } }] } as Page;
  const progress = vi.fn();
  const result = await supplementPage(client, 'limit', page, signal, progress);
  expect(result).toContain(String(status));
  expect(fetchImage).toHaveBeenCalledTimes(1);
  expect(progress).toHaveBeenCalledTimes(1);
});

it('満杯時は表示だけを行い、切替済みの応答は端末に残さない', async () => {
  const client = connection();
  const store = new cache.MemoryStore();
  await store.put('1', 'image', gif);
  const limit = { ...cfg, maxBytes: gif.size, onFull: 'stop' as const };
  expect(await readImage(client, store, target, limit, false, false, signal, 1)).toBe(gif);
  expect(await store.list()).toHaveLength(1);
  client.image.mockImplementation(() => async () => {
    client.check.mockRejectedValue(new Error('401'));
    return gif;
  });
  await expect(readImage(client, store, target, cfg, false, true, signal, 1)).rejects.toThrow('401');
  expect(await store.list()).toHaveLength(1);
});

it('指定フォルダの変更後は元の画像と索引を残し、元の保存先で消去する', async () => {
  const root = new FakeDir();
  const other = new FakeDir();
  for (const dir of [root, other]) await cache.prepareDirectory(dir, '', async () => false);
  const load = vi.spyOn(cache, 'loadDirHandle').mockResolvedValue(root);
  const identity = { endpoint: 'test', epoch: 'picked', serverId: 's', account: 'a' };
  const active = { ...connection(), cacheIdentity: () => identity };
  const serverScope = await imageScope('test', identity);
  const store = await serverStore(serverScope, 'dir');
  await store!.put('111', '1', gif, { serverScope });
  load.mockResolvedValue(other);
  await expect(maintainCache(active, 'dir', 0)).rejects.toThrow('CACHE_UNAVAILABLE');
  expect((await maintainCache(active, 'dir')).files).toBe(1);
  load.mockResolvedValue(root);
  expect((await maintainCache(active, 'dir', 0)).files).toBe(0);
});
