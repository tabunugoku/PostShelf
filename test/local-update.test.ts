import { readFileSync } from 'node:fs';
import { IDBFactory } from 'fake-indexeddb';
import { afterEach, expect, it, vi } from 'vitest';
import { IdbStore } from '../src/shared/imagecache';
import { getSettings } from '../src/shared/settings';
import { exportData, runStorageMigration } from '../src/shared/storage';
import { installChromeMock, installPanelMock } from './chrome-mock';
import { parityViews } from './parity-library';

const previous = JSON.parse(readFileSync('test/fixtures/parity-update.json', 'utf8'));
const expected = JSON.parse(readFileSync('test/fixtures/parity-reference.json', 'utf8'));

// 現行の put や復元処理を通すと、DB 名やキー形式の変更を検出できない。
async function seedImages() {
  const { name, version, stores } = previous.images;
  vi.stubGlobal('indexedDB', new IDBFactory());
  await new Promise<void>((resolve, reject) => {
    const request = indexedDB.open(name, version);
    request.onupgradeneeded = () => {
      for (const storeName of Object.keys(stores)) {
        const store = request.result.createObjectStore(storeName);
        for (const [key, value] of stores[storeName]) {
          if (storeName === 'blobs') {
            store.put({ ...value, buf: Uint8Array.from(Buffer.from(value.buf, 'base64')).buffer }, key);
          } else {
            store.put(value, key);
          }
        }
      }
    };
    request.onerror = () => reject(request.error);
    request.onsuccess = () => {
      request.result.close();
      resolve();
    };
  });
}

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.resetModules();
});

it('通常版の更新後もスキーマ 3、端末設定、検索結果と画像の実体を保つ', async () => {
  vi.setSystemTime(expected.restored.exportedAt);
  const data = installChromeMock();
  Object.assign(data, structuredClone(previous.local));
  await seedImages();
  vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('NETWORK_FORBIDDEN')));
  await runStorageMigration();
  const exported = await exportData();
  expect(exported).toEqual(expected.restored);
  expect(parityViews(exported)).toEqual(expected.views);
  expect(await getSettings()).toMatchObject(previous.local.settings);
  expect(data).toEqual(previous.local);

  await expectImages();
  expect(fetch).not.toHaveBeenCalled();
});

async function expectImages() {
  const cache = new IdbStore();
  const { meta, blobs } = previous.images.stores;
  expect(await cache.list()).toEqual(meta.map(([, value]: [string, unknown]) => value));
  for (const [key, value] of blobs) {
    const [id, name] = key.split('/');
    const blob = await cache.get(id, name);
    expect(blob?.type).toBe(value.type);
    expect(Buffer.from(await blob!.arrayBuffer()).toString('base64')).toBe(value.buf);
  }
}

it.each([false, true])('未登録の通常版で起動と更新が権限や通信を要求しない（更新前データあり %s）', async (existing) => {
  const data = installChromeMock();
  if (existing) {
    Object.assign(data, structuredClone(previous.local));
    await seedImages();
  }
  const panel = installPanelMock();
  const request = vi.fn().mockResolvedValue(false);
  Object.assign(chrome, { permissions: { contains: vi.fn().mockResolvedValue(false), request } });
  Object.assign(chrome.runtime, { connectNative: vi.fn() });
  vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('NETWORK_FORBIDDEN')));
  vi.stubGlobal('WebSocket', vi.fn());
  const installed = vi.spyOn(chrome.runtime.onInstalled, 'addListener');
  const migration = vi.spyOn(await import('../src/shared/storage'), 'runStorageMigration');
  const background = await import('../src/background/index');
  expect(installed).toHaveBeenCalled();
  for (const [handler] of installed.mock.calls) {
    await handler(existing ? { reason: 'update', previousVersion: '2.2.2' } : { reason: 'install' });
  }
  background.startup();
  // onInstalled は移行の Promise を返さないため、実際に起動した処理の完了を待つ。
  expect(migration).toHaveBeenCalled();
  await Promise.all(migration.mock.results.map(result => result.value));
  await vi.waitFor(() => expect(panel.behavior.length).toBeGreaterThan(0));
  if (existing) {
    expect(data).toEqual(previous.local);
    await expectImages();
  }
  expect(request).not.toHaveBeenCalled();
  expect(chrome.runtime.connectNative).not.toHaveBeenCalled();
  expect(fetch).not.toHaveBeenCalled();
  expect(WebSocket).not.toHaveBeenCalled();
});

it('Server 対応版も保存先が未選択なら通常版だけを起動し、接続も権限要求もしない', async () => {
  vi.stubGlobal('__SERVER_BETA__', true);
  vi.stubGlobal('__SERVER_ENDPOINT__', 'http://127.0.0.1:17323');
  vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('NETWORK_FORBIDDEN')));
  vi.stubGlobal('WebSocket', vi.fn());
  const data = installChromeMock();
  Object.assign(data, structuredClone(previous.local));
  await seedImages();
  const panel = installPanelMock();
  const request = vi.fn().mockResolvedValue(false);
  Object.assign(chrome, { permissions: { contains: vi.fn().mockResolvedValue(false), request } });
  Object.assign(chrome.runtime, {
    connectNative: vi.fn(), onStartup: { addListener: vi.fn(), removeListener: vi.fn() },
  });
  Object.assign(chrome.runtime.onInstalled, { removeListener: vi.fn() });
  Object.assign(chrome.runtime.onMessage, { removeListener: vi.fn() });
  await import('../server/chrome/beta-background');
  await vi.waitFor(() => expect(chrome.runtime.onStartup.removeListener).toHaveBeenCalled());
  await vi.waitFor(() => expect(panel.behavior.length).toBeGreaterThan(0));
  expect(data).toEqual(previous.local);
  expect(request).not.toHaveBeenCalled();
  expect(chrome.runtime.connectNative).not.toHaveBeenCalled();
  expect(fetch).not.toHaveBeenCalled();
  expect(WebSocket).not.toHaveBeenCalled();
});
