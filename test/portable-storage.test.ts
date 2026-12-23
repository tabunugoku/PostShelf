// 版: v92
import { beforeEach, expect, it, vi } from 'vitest';
import {
  type ExportData,
  exportData,
  getBookmarkState,
  importData,
  restorePortableData,
  setAccountScope,
  validatePortableData,
} from '../src/shared/storage';
import { installChromeMock } from './chrome-mock';

function backup(accountId: string): ExportData {
  return {
    app: 'PostShelf',
    version: 2,
    exportedAt: 100,
    accounts: [{ id: accountId, handle: accountId, lastSeenAt: 10 }],
    folders: [{ accountId, id: 'notes', name: '資料', icon: 'ti-star', order: 0 }],
    bookmarks: [{
      accountId,
      tweetId: '1',
      folderIds: ['notes'],
      savedAt: 20,
      snapshot: {
        author: 'Sample',
        handle: '@sample_a',
        text: '架空の記録',
        url: 'https://x.com/sample_a/status/1',
        media: [],
      },
    }],
  };
}

let local: Record<string, unknown>;
it('外部のプロフィール画像と予約名を含むファイルを拒否する', () => {
  const data = backup('sample_a');
  data.accounts[0].avatar = 'https://example.invalid/track.png';
  expect(() => validatePortableData(data)).toThrow();
  expect(() => validatePortableData(backup('__proto__'))).toThrow();
});

beforeEach(async () => {
  local = installChromeMock();
  const old = backup('sample_old');
  await importData(old);
  await chrome.storage.local.set({
    lastSeenAccount: old.accounts[0],
    settings: { theme: 'dark' },
    unrelated: 42,
  });
});

it.each(['accounts', 'folders', 'bookmarks'] as const)('%s の不正な行を読み飛ばさない', (key) => {
  const data = backup('sample_a');
  expect(() => validatePortableData({ ...data, [key]: [...data[key], null] })).toThrow();
});

it.each(['accounts', 'folders', 'bookmarks'] as const)('%s の正規化後の保存キーの重複を拒む', (key) => {
  const data = backup('sample_a');
  const other = backup('@Sample_A');
  expect(() => validatePortableData({ ...data, [key]: [...data[key], ...other[key]] })).toThrow();
});

it('不正な復元では書き込まず、通常の JSON 取り込みでは不正な行だけ除く', async () => {
  const data = backup('sample_a');
  data.bookmarks.push({
    ...data.bookmarks[0],
    tweetId: '2',
    snapshot: { ...data.bookmarks[0].snapshot, url: 'https://example.com/' },
  });
  const set = vi.spyOn(chrome.storage.local, 'set');
  const remove = vi.spyOn(chrome.storage.local, 'remove');
  await expect(restorePortableData(data, true)).rejects.toThrow();
  expect(set).not.toHaveBeenCalled();
  expect(remove).not.toHaveBeenCalled();
  expect(await importData(data)).toBe(1);
});

it('統合では別アカウントの同じ ID を残し、同一アカウントのポストを更新する', async () => {
  const data = backup('sample_a');
  expect(await restorePortableData(data, false)).toBe(1);
  data.bookmarks[0].snapshot.text = '更新後';
  await restorePortableData(data, false);
  const result = await exportData();
  expect(result.accounts).toHaveLength(2);
  expect(result.folders).toHaveLength(2);
  expect(result.bookmarks).toHaveLength(2);
  expect(result.bookmarks.find((b) => b.accountId === 'sample_a')?.snapshot.text).toBe('更新後');
});

it('置き換えではアーカイブの所属を空にし、旧データを消して設定と無関係なキーを残す', async () => {
  const data = backup('sample_a');
  data.bookmarks[0].archived = true;
  data.bookmarks[0].archivedAt = 50;
  expect(await restorePortableData(data, true)).toBe(1);
  expect(await exportData()).toMatchObject({
    accounts: data.accounts,
    folders: data.folders,
    bookmarks: [{ ...data.bookmarks[0], folderIds: [] }],
  });
  expect(local).not.toHaveProperty('lastSeenAccount');
  expect(local).toMatchObject({ settings: { theme: 'dark' }, unrelated: 42 });
});

it('同じ内容を置き換えても古い画面の世代番号は無効になる', async () => {
  setAccountScope('sample_old');
  const before = await getBookmarkState('1');
  await restorePortableData(await exportData(), true);
  expect((await getBookmarkState('1'))?.gen).not.toBe(before?.gen);
});

it('アカウント未設定のポストと、継承プロパティと同名のアカウントを失わない', async () => {
  const data = backup('constructor');
  data.bookmarks.push(...backup('unknown').bookmarks);
  data.folders.push(...backup('unknown').folders);
  await restorePortableData(data, true);
  const result = await exportData();
  expect(result.accounts).toEqual(data.accounts);
  expect(result.bookmarks).toEqual(expect.arrayContaining(data.bookmarks));
});

it('削除途中の失敗では復元対象だけを戻し、並行して書かれた設定や新しいキーは残す', async () => {
  const before = structuredClone(local);
  const remove = chrome.storage.local.remove.bind(chrome.storage.local);
  vi.spyOn(chrome.storage.local, 'remove').mockImplementationOnce(async (keys) => {
    await remove(keys);
    await chrome.storage.local.set({ settings: { theme: 'light' }, concurrent: 1 });
    throw new Error('remove failed');
  });
  await expect(restorePortableData(backup('sample_a'), true)).rejects.toThrow('remove failed');
  expect(local).toEqual({ ...before, settings: { theme: 'light' }, concurrent: 1 });
});

it('統合の書き込みが途中で失敗したら新しいポストを取り除き、上書きした内容も戻す', async () => {
  const before = structuredClone(local);
  const set = chrome.storage.local.set.bind(chrome.storage.local);
  vi.spyOn(chrome.storage.local, 'set').mockImplementationOnce(async (items) => {
    await set(items);
    throw new Error('set failed');
  });
  await expect(restorePortableData(backup('sample_a'), false)).rejects.toThrow('set failed');
  expect(local).toEqual(before);
});
