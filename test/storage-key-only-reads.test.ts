// 版: v87
// 件数・アカウント一覧・アカウントの削除・取り込みが、要らないポストの値を読まず、結果も変わらないことを確かめる
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { installChromeMock } from './chrome-mock';
import { seedBookmarks, storedBookmarks } from './stored-bookmarks';
import * as storage from '../src/shared/storage';
import { manualItems } from '../src/background/fulltext';
import type { Account, Bookmark, Folder } from '../src/shared/models';

const bookmark = (accountId: string, tweetId: string, extra: Partial<Bookmark['snapshot']> = {}): Bookmark => ({
  accountId,
  tweetId,
  savedAt: Number(tweetId),
  folderIds: ['inbox'],
  snapshot: {
    text: '架空の本文',
    author: 'Sample User',
    handle: '@sample_user',
    media: [],
    url: `https://x.com/sample_user/status/${tweetId}`,
    ...extra,
  },
});
const account = (id: string, lastSeenAt: number): Account => ({ id, handle: id, lastSeenAt });

let data: Record<string, any>;
beforeEach(async () => {
  data = installChromeMock();
  seedBookmarks(data, [
    bookmark('sample_a', '1'),
    bookmark('sample_a', '2', { truncated: true }),
    bookmark('sample_b', '3', { truncated: true }),
    bookmark('unknown', '4'),
  ]);
  data.folders = [
    { id: 'inbox', name: '', icon: 'ti-star', order: 0, accountId: 'sample_a' },
    { id: 'f1', name: '架空の棚', icon: 'ti-folder', order: 1, accountId: 'sample_c' },
  ] satisfies Folder[];
  data.accounts = { sample_a: account('sample_a', 20), sample_b: account('sample_b', 10) };
  storage.setAccountScope('sample_a');
  await storage.listFolders(); // 最初の移行の確認は対象外
});
afterEach(() => vi.restoreAllMocks());

/** get で値を求めた保存キーのうち、ポストのもの */
const bookmarkReads = (get: ReturnType<typeof vi.spyOn>): string[] =>
  get.mock.calls
    .flatMap(([keys]: unknown[]) => (Array.isArray(keys) ? keys : [keys]))
    .filter((key: unknown): key is string => key === null || (typeof key === 'string' && key.startsWith('bm:')))
    .map((key: string | null) => key ?? 'null');

it('全体の件数はポストの値を読まずに数える', async () => {
  const get = vi.spyOn(chrome.storage.local, 'get');
  expect(await storage.countAllData()).toEqual({ folders: 2, posts: 4, accounts: 2 });
  expect(bookmarkReads(get)).toEqual([]);
});

it('アカウント一覧と MCP のアカウント一覧は、キーから件数を数え、並びと未設定の扱いを保つ', async () => {
  const get = vi.spyOn(chrome.storage.local, 'get');
  expect((await storage.listAccounts()).map((s) => [s.account.id, s.count])).toEqual([
    ['sample_a', 2],
    ['sample_b', 1],
    ['unknown', 1],
  ]);
  expect((await storage.listMcpAccounts()).map((s) => [s.account.id, s.count])).toEqual([
    ['sample_a', 2],
    ['sample_b', 1],
    ['sample_c', 0],
    ['unknown', 1],
  ]);
  expect(await storage.listedAccountIds()).toEqual(new Set(['sample_a', 'sample_b', 'unknown', 'sample_c']));
  expect(bookmarkReads(get)).toEqual([]);
});

it('管理画面の一覧は表示中のアカウントのポストの値だけを読み、件数は全アカウント分を返す', async () => {
  const get = vi.spyOn(chrome.storage.local, 'get');
  const { bookmarks, accounts } = await storage.listBookmarksWithAccounts();
  expect(bookmarks.map((b) => b.tweetId)).toEqual(['1', '2']);
  expect(accounts.map((s) => [s.account.id, s.count])).toEqual([
    ['sample_a', 2],
    ['sample_b', 1],
    ['unknown', 1],
  ]);
  expect(bookmarkReads(get)).toEqual(['bm:sample_a:1', 'bm:sample_a:2']);
});

it('管理画面の一覧は、読み出しの途中でアカウントが切り替わっても呼んだときのアカウントのまま', async () => {
  const pending = storage.listBookmarksWithAccounts();
  storage.setAccountScope('sample_b');
  expect((await pending).bookmarks.map((b) => b.accountId)).toEqual(['sample_a', 'sample_a']);
});

it('アカウントの削除は、そのアカウントのキーだけを消し、どのポストの値も読まない', async () => {
  const get = vi.spyOn(chrome.storage.local, 'get');
  await storage.deleteAccountData('sample_a');
  expect(bookmarkReads(get)).toEqual([]);
  expect(Object.keys(storedBookmarks(data)).sort()).toEqual(['sample_b:3', 'unknown:4']);
  expect(data.bookmarkGenMap).toEqual({ 'sample_a:1': 1, 'sample_a:2': 1 });
  expect(data.accounts).toEqual({ sample_b: account('sample_b', 10) });
});

it('上限を超える数のポストを消すと、世代表を写さずに全体の世代を進める', async () => {
  seedBookmarks(data, Array.from({ length: 5001 }, (_, i) => bookmark('sample_a', String(i + 1))));
  data.bookmarkGenMap = { 'sample_b:9': 3 };
  await storage.deleteAccountData('sample_a');
  expect(data.bookmarkGenEpoch).toBe(1);
  expect(data.bookmarkGenMap).toEqual({});
});

it('いま取得する の対象は、そのアカウントのポストの値だけを読んで作る', async () => {
  const get = vi.spyOn(chrome.storage.local, 'get');
  expect(await manualItems('sample_a')).toEqual([{ accountId: 'sample_a', tweetId: '2' }]);
  expect(bookmarkReads(get)).toEqual(['bm:sample_a:1', 'bm:sample_a:2']);
});

it('取り込みは、変わらない既存のポストを書き直さず、空 ID フォルダが無ければ出典印を作らない', async () => {
  data.folders.push({ id: 'p', name: '架空の親', icon: 'ti-folder', order: 2, accountId: 'sample_a' });
  const set = vi.spyOn(chrome.storage.local, 'set');
  const stringify = vi.spyOn(JSON, 'stringify');
  const count = await storage.importData({
    app: 'PostShelf',
    version: 2,
    exportedAt: 1,
    accounts: [],
    folders: [{ id: 'c', name: '架空の子', icon: 'ti-folder', order: 0, parentId: 'p', accountId: 'sample_a' }],
    bookmarks: [{ ...bookmark('sample_a', '5'), folderIds: ['c'] }],
  });
  expect(count).toBe(1);
  // 出典印 (正規化した全件の JSON) を作らない
  expect(stringify).not.toHaveBeenCalled();
  expect(set).toHaveBeenCalledTimes(1);
  expect(Object.keys(set.mock.calls[0][0]).filter((key) => key.startsWith('bm:'))).toEqual(['bm:sample_a:5']);
  expect(storedBookmarks(data)['sample_a:5'].folderIds).toEqual(['c', 'p']);
  expect(storedBookmarks(data)['sample_a:1']).toEqual(bookmark('sample_a', '1'));
});

it('空 ID フォルダを含む取り込みは、これまでどおり出典印で同じバックアップの再取り込みを見分ける', async () => {
  const backup = {
    app: 'PostShelf',
    version: 2,
    exportedAt: 1,
    accounts: [],
    folders: [{ id: '', name: '架空の空', icon: 'ti-folder', order: 0, accountId: 'sample_a' }],
    bookmarks: [{ ...bookmark('sample_a', '6'), folderIds: [''] }],
  };
  await storage.importData(backup);
  const firstId = storedBookmarks(data)['sample_a:6'].folderIds[0];
  expect(firstId).toBe(storage.EMPTY_FOLDER_ID_FALLBACK);
  await storage.importData(backup);
  expect(storedBookmarks(data)['sample_a:6'].folderIds).toEqual([firstId]);
  expect((data.folders as Folder[]).filter((f) => f.accountId === 'sample_a' && f.name === '架空の空')).toHaveLength(1);
});

it('裏方の移行が正常に終われば、同じ実行環境では移行の印を読み直さない', async () => {
  installChromeMock();
  const fresh = (globalThis as any).chrome.storage.local;
  await fresh.set({ schemaVersion: 3, folderIdsRepaired: true, 'bm:sample_a:1': bookmark('sample_a', '1') });
  await storage.runStorageMigration();
  const get = vi.spyOn(chrome.storage.local, 'get');
  await storage.getBookmarkOf('sample_a', '1');
  expect(get).toHaveBeenCalledExactlyOnceWith('bm:sample_a:1');
});

it('listAllTweetIds は旧 JSON 由来のコロン付き tweetId を実ポストの ID と取り違えない', async () => {
  const data = installChromeMock();
  data.schemaVersion = 3;
  data['bm:a:legacy:1'] = {
    accountId: 'a',
    tweetId: 'legacy:1',
    folderIds: ['inbox'],
    savedAt: 1,
    snapshot: { text: 'sample', author: 'Sample', handle: '@sample', media: [], url: 'https://x.com/sample/status/1' },
  };
  const { listAllTweetIds } = await import('../src/shared/storage');
  const ids = await listAllTweetIds();
  expect(ids.has('legacy:1')).toBe(true);
  expect(ids.has('1')).toBe(false);
});
