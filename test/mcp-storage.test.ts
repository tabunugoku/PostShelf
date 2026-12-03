// 版: v86
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import * as storage from '../src/shared/storage';
import type { Bookmark, Folder } from '../src/shared/models';
import { ALL_FOLDER_ID, INBOX_ID } from '../src/shared/models';
import { installChromeMock } from './chrome-mock';
import { seedBookmarks } from './stored-bookmarks';

const snapshot = {
  text: '架空の本文', author: 'Sample', handle: '@sample_author', media: [],
  url: 'https://x.com/sample_author/status/1', truncated: true,
};
const bookmark = (tweetId: string, accountId: string, folderIds: string[]): Bookmark => ({
  accountId, tweetId, savedAt: 100, folderIds, snapshot,
});
const folder = (id: string, accountId: string, order: number, parentId?: string): Folder => ({
  id, accountId, name: `架空の棚 ${id}`, icon: 'ti-folder', order, ...(parentId ? { parentId } : {}),
});

let data: Record<string, any>;
beforeEach(async () => {
  data = installChromeMock();
  // sample_p > sample_c > sample_g (3 段)。sample_r は別の 1 段目。sample_x は sample_b のフォルダ
  data.folders = [
    folder('sample_p', 'sample_a', 0),
    folder('sample_c', 'sample_a', 0, 'sample_p'),
    folder('sample_g', 'sample_a', 0, 'sample_c'),
    folder('sample_r', 'sample_a', 1),
    folder('sample_x', 'sample_b', 0),
  ];
  seedBookmarks(data, [
    bookmark('1', 'sample_a', ['sample_g', 'sample_c', 'sample_p']),
    bookmark('2', 'sample_a', ['sample_r']),
    bookmark('3', 'sample_b', ['sample_x']),
  ]);
  storage.setAccountScope('sample_a');
  // 初回の読み出しで保存形式を移行させる (他のテストと同じ手順)
  await storage.listFolders();
});
afterEach(() => vi.restoreAllMocks());

it('createFolderOf は指定したアカウントに作り、画面の範囲 (scope) を変えない', async () => {
  const created = await storage.createFolderOf('sample_b', { name: '架空の新しい棚' });
  expect(created.accountId).toBe('sample_b');
  expect(storage.getAccountScope()).toBe('sample_a');
  expect((data.folders as Folder[]).filter((f) => f.accountId === 'sample_b').map((f) => f.name)).toContain('架空の新しい棚');
});

it('createFolder は scope のアカウントに作る (従来どおり)', async () => {
  const created = await storage.createFolder({ name: '架空の棚' });
  expect(created.accountId).toBe('sample_a');
});

it('createFolderOf は 3 段を超える位置には作れない', async () => {
  await expect(storage.createFolderOf('sample_a', { name: '四段目', parentId: 'sample_g' }))
    .rejects.toBeInstanceOf(storage.StorageError);
});

it('createFolderOf は別のアカウントのフォルダの下には作れない', async () => {
  await expect(storage.createFolderOf('sample_a', { name: '他人の下', parentId: 'sample_x' }))
    .rejects.toBeInstanceOf(storage.StorageError);
});

it('changeFoldersOf は追加するとき祖先も足す', async () => {
  const result = await storage.changeFoldersOf('sample_a', ['2'], { add: ['sample_g'] });
  expect(result).toEqual({ updated: 1, missingTweetIds: [] });
  expect(data['bm:sample_a:2'].folderIds.sort()).toEqual(['sample_c', 'sample_g', 'sample_p', 'sample_r'].sort());
});

it('changeFoldersOf は外すフォルダの子孫も同時に外し、親は残す', async () => {
  await storage.changeFoldersOf('sample_a', ['1'], { remove: ['sample_c'] });
  // sample_c と、その子 sample_g は外れる。祖先の sample_p は戻さずに残る
  expect(data['bm:sample_a:1'].folderIds).toEqual(['sample_p']);
});

it('changeFoldersOf は所属がなくなったら「未分類」の受け皿を作って付ける', async () => {
  await storage.changeFoldersOf('sample_a', ['2'], { remove: ['sample_r'] });
  expect(data['bm:sample_a:2'].folderIds).toEqual([INBOX_ID]);
  expect((data.folders as Folder[]).some((f) => f.id === INBOX_ID && f.accountId === 'sample_a')).toBe(true);
});

it('changeFoldersOf は保存されていないポストを作らず、missingTweetIds に返す', async () => {
  // 投稿 2 は sample_r に入っていないので、sample_p を足すと 1 件更新される
  const result = await storage.changeFoldersOf('sample_a', ['2', '999'], { add: ['sample_p'] });
  expect(result).toEqual({ updated: 1, missingTweetIds: ['999'] });
  expect(data['bm:sample_a:999']).toBeUndefined();
});

it('changeFoldersOf は保存の中身 (savedAt・本文) を変えない', async () => {
  const before = { ...data['bm:sample_a:2'] };
  await storage.changeFoldersOf('sample_a', ['2'], { add: ['sample_p'] });
  expect(data['bm:sample_a:2']).toEqual({ ...before, folderIds: expect.any(Array) });
  expect(data['bm:sample_a:2'].savedAt).toBe(before.savedAt);
  expect(data['bm:sample_a:2'].snapshot).toEqual(before.snapshot);
});

it('changeFoldersOf は他のアカウントのフォルダを指定すると拒否し、何も書かない', async () => {
  const before = structuredClone(data['bm:sample_a:2']);
  const set = vi.spyOn(chrome.storage.local, 'set');
  await expect(storage.changeFoldersOf('sample_a', ['2'], { add: ['sample_x'] }))
    .rejects.toMatchObject({ code: 'NOT_FOUND' });
  expect(data['bm:sample_a:2']).toEqual(before);
  expect(set).not.toHaveBeenCalled();
});

it('changeFoldersOf は組み込みの「すべて」と「未分類」を指定すると拒否する', async () => {
  const forbidden = { code: 'FORBIDDEN_FOLDER' };
  await expect(storage.changeFoldersOf('sample_a', ['2'], { add: [ALL_FOLDER_ID] })).rejects.toMatchObject(forbidden);
  await expect(storage.changeFoldersOf('sample_a', ['2'], { add: [INBOX_ID] })).rejects.toMatchObject(forbidden);
  await expect(storage.changeFoldersOf('sample_a', ['2'], { remove: [INBOX_ID] })).rejects.toMatchObject(forbidden);
});

it('changeFoldersOf は 1 回に 500 件を超えると拒否し、500 件までは通す', async () => {
  const ids501 = Array.from({ length: 501 }, (_, i) => String(i + 1));
  await expect(storage.changeFoldersOf('sample_a', ids501, { add: ['sample_r'] }))
    .rejects.toMatchObject({ code: 'INVALID_PARAMS' });
  const ids500 = Array.from({ length: 500 }, (_, i) => String(i + 1));
  const result = await storage.changeFoldersOf('sample_a', ids500, { add: ['sample_r'] });
  // 投稿 1 だけが変わる (投稿 2 は sample_r に入ったままなので書かない)
  expect(result.updated).toBe(1);
  expect(result.missingTweetIds).toHaveLength(498);
});

it('changeFoldersOf は別のアカウントを指定しても、画面の範囲 (scope) を変えない', async () => {
  await storage.changeFoldersOf('sample_b', ['3'], { add: ['sample_x'] });
  expect(storage.getAccountScope()).toBe('sample_a');
});

it('changeFoldersOf は変更のない投稿を書かない (所属が同じなら set を呼ばない)', async () => {
  const set = vi.spyOn(chrome.storage.local, 'set');
  const result = await storage.changeFoldersOf('sample_a', ['2'], { add: ['sample_r'] });
  expect(result).toEqual({ updated: 0, missingTweetIds: [] });
  expect(set).not.toHaveBeenCalled();
});

it('changeFoldersOf は受け皿の作成と投稿の更新を 1 回の set にまとめる', async () => {
  const set = vi.spyOn(chrome.storage.local, 'set');
  await storage.changeFoldersOf('sample_a', ['2'], { remove: ['sample_r'] });
  expect(set).toHaveBeenCalledTimes(1);
  const written = set.mock.calls[0][0] as Record<string, unknown>;
  expect(Object.keys(written).sort()).toEqual(['bm:sample_a:2', 'folders'].sort());
});

it('changeFoldersOf は guard が失敗すると、何も書かない', async () => {
  const before = structuredClone(data['bm:sample_a:2']);
  const set = vi.spyOn(chrome.storage.local, 'set');
  const guard = async () => {
    throw new Error('書き込みは許可されていない');
  };
  await expect(storage.changeFoldersOf('sample_a', ['2'], { add: ['sample_p'] }, guard)).rejects.toThrow();
  expect(data['bm:sample_a:2']).toEqual(before);
  expect(set).not.toHaveBeenCalled();
});

it('changeFoldersOf は空の ID と「:」を含む ID を INVALID_PARAMS で拒否する', async () => {
  const invalid = { code: 'INVALID_PARAMS' };
  await expect(storage.changeFoldersOf('', ['2'], { add: ['sample_r'] })).rejects.toMatchObject(invalid);
  await expect(storage.changeFoldersOf('sample_a', ['a:b'], { add: ['sample_r'] })).rejects.toMatchObject(invalid);
  await expect(storage.changeFoldersOf('sample_a', [''], { add: ['sample_r'] })).rejects.toMatchObject(invalid);
});

it('createFolderOf は guard が失敗すると、フォルダを作らない', async () => {
  const before = (data.folders as Folder[]).length;
  const guard = async () => {
    throw new Error('書き込みは許可されていない');
  };
  await expect(storage.createFolderOf('sample_a', { name: '架空の棚' }, guard)).rejects.toThrow();
  expect((data.folders as Folder[]).length).toBe(before);
});

it('getBookmarkOf は、保存の中の accountId / tweetId が違う記録を返さない', async () => {
  // キーは sample_a:5 だが、中身は sample_b のポスト
  data['bm:sample_a:5'] = bookmark('5', 'sample_b', ['sample_x']);
  expect(await storage.getBookmarkOf('sample_a', '5')).toBeUndefined();
  expect((await storage.getBookmarkOf('sample_b', '3'))?.tweetId).toBe('3');
});

it('changeFoldersOf は、中身の accountId が違う記録を更新せず missingTweetIds に返す', async () => {
  data['bm:sample_a:5'] = bookmark('5', 'sample_b', ['sample_x']);
  const before = structuredClone(data['bm:sample_a:5']);
  const result = await storage.changeFoldersOf('sample_a', ['5'], { add: ['sample_r'] });
  expect(result).toEqual({ updated: 0, missingTweetIds: ['5'] });
  expect(data['bm:sample_a:5']).toEqual(before);
});
