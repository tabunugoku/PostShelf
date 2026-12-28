import { IDBFactory, IDBKeyRange } from 'fake-indexeddb';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { IdbIndex } from '../src/shared/imagecache';
let deviceData: typeof import('../server/chrome/deviceData')['deviceData'];
let eraseCopy: typeof import('../server/chrome/deviceData')['eraseCopy'];
let imageScope: typeof import('../server/chrome/imageCache')['imageScope'];
let serverStore: typeof import('../server/chrome/imageCache')['serverStore'];
import { pendingCount } from '../server/chrome/sync';

const registered = vi.hoisted(() => vi.fn());
vi.mock('../server/chrome/session', () => ({ isRegistered: registered }));

const target = { endpoint: 'test', serverId: 's', account: 'a', epoch: 'old' };
beforeEach(async () => {
  vi.resetModules();
  ({ deviceData, eraseCopy } = await import('../server/chrome/deviceData'));
  ({ imageScope, serverStore } = await import('../server/chrome/imageCache'));
  vi.stubGlobal('IDBKeyRange', IDBKeyRange);
  vi.stubGlobal('indexedDB', new IDBFactory());
  vi.stubGlobal('navigator', { locks: { request: (_: string, run: () => unknown) => run() } });
  registered.mockResolvedValue(false);
});
afterEach(() => vi.unstubAllGlobals());

async function seed(epoch: string, operation: string) {
  const name = 'postshelf:sync:' + JSON.stringify(['test', 's', epoch, 'a']);
  await pendingCount('test', { ...target, epoch });
  await new Promise<void>((resolve, reject) => {
    const req = indexedDB.open(name);
    req.onerror = () => reject(req.error);
    req.onsuccess = () => {
      const db = req.result;
      const tx = db.transaction('state', 'readwrite');
      tx.objectStore('state').put([{ operation }], 'pending');
      tx.oncomplete = () => {
        db.close();
        resolve();
      };
    };
  });
}

it('解除後の消去は指定した旧世代の未送信と画像だけを消す', async () => {
  const scope = await imageScope('test', target);
  const store = await serverStore(scope, 'idb');
  for (const [epoch, id] of [['old', '1'], ['new', '2']]) {
    await seed(epoch, id);
    const serverScope = await imageScope('test', { ...target, epoch });
    await store!.put(id, 'avatar', new Blob(['sample'], { type: 'image/png' }), { postSavedAt: 1, serverScope });
  }
  const old = (await deviceData()).find(row => row.target.epoch === 'old')!;
  expect(old.pending).toEqual(['1']);
  expect(old.usage.idb.files).toBe(1);
  await eraseCopy(old);
  await expect(eraseCopy(old)).rejects.toThrow('409');
  expect((await deviceData()).map(row => row.pending)).toEqual([['2']]);
  expect((await store!.list()).map(row => row.tweetId)).toEqual(['2']);
});

it('確認後の再登録と同数の未送信操作の入れ替わりを拒否する', async () => {
  await seed('old', 'first');
  const [row] = await deviceData();
  registered.mockResolvedValue(true);
  await expect(eraseCopy(row)).rejects.toThrow('409');
  registered.mockResolvedValue(false);
  await seed('old', 'second');
  await expect(eraseCopy(row)).rejects.toThrow('409');
  expect((await deviceData())[0].pending).toEqual(['second']);
});

it('同じ画像用 ID に別世代の行が混在したら両方の画像と複製を残す', async () => {
  await seed('old', 'first');
  const store = await serverStore(await imageScope('test', target), 'idb');
  for (const epoch of ['old', 'new']) {
    const serverScope = await imageScope('test', { ...target, epoch });
    await store!.put('1', epoch, new Blob(['sample'], { type: 'image/png' }), { serverScope });
  }
  await expect(eraseCopy((await deviceData())[0])).rejects.toThrow('409');
  expect((await deviceData())[0].pending).toEqual(['first']);
  expect(await store!.list()).toHaveLength(2);
});

it('指定フォルダを開けないときは未送信と画像の索引を残す', async () => {
  await seed('old', 'first');
  const index = new IdbIndex({ open: (_, version) => indexedDB.open('postshelf-server-images', version) });
  await index.set({
    tweetId: '1', name: '1', type: 'image/png', size: 7, savedAt: 1, postSavedAt: 1,
    serverScope: await imageScope('test', target),
  });
  const [row] = await deviceData();
  expect(row.usage.dir.files).toBe(1);
  await expect(eraseCopy(row)).rejects.toThrow('CACHE_UNAVAILABLE');
  expect((await deviceData())[0].pending).toEqual(['first']);
  expect(await index.all()).toHaveLength(1);
});
