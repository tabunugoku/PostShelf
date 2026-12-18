// 版: v90
import { beforeEach, expect, it, vi } from 'vitest';
import { installChromeMock } from './chrome-mock';
import { ARCHIVE_ID, countFolder, countFolders, queryBookmarks, RECENT_ID } from '../src/shared/query';
import {
  addCollected, addToFolders, assignAccount, listTruncated, changeArchiveOf, changeFoldersOf, createFolder, deleteBookmarks, deleteFolder,
  exportData, getBookmark, getBookmarkState, importData, listBookmarks, patchBookmarkFolders, removeBookmarkChecked,
  restoreBookmarks, setAccountScope, setArchived, setBookmarkFolders,
} from '../src/shared/storage';

const snapshot = {
  text: '架空の記録', author: 'Sample', handle: '@sample_a', url: 'https://x.com/sample_a/status/1', media: [],
};
let ids: string[];
beforeEach(async () => {
  installChromeMock();
  setAccountScope('me');
  const first = await createFolder({ name: '資料' });
  const second = await createFolder({ name: '調査' });
  ids = [first.id, second.id];
  await setBookmarkFolders('1', ids, snapshot);
  await setBookmarkFolders('2', [], snapshot);
});

it('一括で全所属を外し、解除では未分類へ戻す', async () => {
  const undo = await setArchived(['1', '2', '1'], true);
  expect(Object.keys(undo)).toHaveLength(2);
  for (const b of await listBookmarks()) {
    expect(b).toMatchObject({ archived: true, archivedAt: expect.any(Number), folderIds: [] });
  }
  const revert = await setArchived(['1'], false);
  expect((await getBookmark('1'))?.folderIds).toEqual(['inbox']);
  await restoreBookmarks(revert);
  expect(await getBookmark('1')).toMatchObject({ archived: true, folderIds: [] });
});

it('直後の取り消しでは元の複数所属を復元する', async () => {
  const before = await getBookmark('1');
  await restoreBookmarks(await setArchived(['1'], true));
  expect(await getBookmark('1')).toEqual(before);
});

it('フォルダを削除してもアーカイブを保ち、取り消しで削除済みの所属を戻さない', async () => {
  const undo = await setArchived(['1'], true);
  await deleteFolder(ids[0]);
  expect((await getBookmark('1'))?.folderIds).toEqual([]);
  await restoreBookmarks(undo);
  expect((await getBookmark('1'))?.folderIds).toEqual([ids[1]]);
});

it('通常の検索と件数から除外し、専用ビューではアーカイブ日時で並べる', async () => {
  await setArchived(['1'], true);
  const posts = await listBookmarks();
  const counts = countFolders(posts);
  expect(counts.get('all')).toBe(1);
  expect(counts.get(ARCHIVE_ID)).toBe(1);
  expect(countFolder(posts, RECENT_ID)).toBe(1);
  expect(countFolder(posts, ids[0])).toBe(0);
  const opts = { search: '架空', sort: 'archivedDesc' as const };
  expect(queryBookmarks(posts, { ...opts, folderId: 'all' }).map((b) => b.tweetId)).toEqual(['2']);
  const newer = { ...posts[0], tweetId: '3', archived: true, archivedAt: Date.now() + 1000, folderIds: [] };
  const results = queryBookmarks([...posts, newer], { ...opts, folderId: ARCHIVE_ID });
  expect(results.map((b) => b.tweetId)).toEqual(['3', '1']);
});

it('再取り込みや古い画面からの追加・削除では復活も消失もしない', async () => {
  const gen = (await getBookmarkState('1'))!.gen;
  await setArchived(['1'], true);
  const post = await getBookmark('1');
  expect(await addCollected([{ tweetId: '1', snapshot }])).toBe(0);
  await setBookmarkFolders('1', ids, snapshot);
  expect(await addToFolders(['1'], ids)).toEqual({});
  expect((await patchBookmarkFolders('1', { add: ids }, snapshot)).status).toBe('conflict');
  expect((await removeBookmarkChecked('1', gen)).status).toBe('conflict');
  expect(await getBookmark('1')).toEqual(post);
});

it('MCP の通常操作は解除できず、アーカイブは対象アカウントだけで冪等に動く', async () => {
  setAccountScope('other');
  await setBookmarkFolders('1', [], snapshot);
  const result = await changeArchiveOf('me', ['1', '1', '3'], true);
  expect(result).toEqual({ updated: 1, missingTweetIds: ['3'] });
  expect((await changeArchiveOf('me', ['1'], true)).updated).toBe(0);
  expect((await changeFoldersOf('me', ['1'], { add: ids })).updated).toBe(0);
  expect((await getBookmark('1'))?.archived).toBeUndefined();
  setAccountScope('me');
  expect((await getBookmark('1'))?.folderIds).toEqual([]);
});

it('保存直前の許可撤回や接続終了で書き込まない', async () => {
  const stop = vi.fn(() => { throw new Error('停止'); });
  await expect(changeArchiveOf('me', ['1'], true, stop)).rejects.toThrow('停止');
  await expect(changeArchiveOf('me', ['1'], true, undefined, stop)).rejects.toThrow('停止');
  expect((await getBookmark('1'))?.folderIds).toEqual(ids);
});

it('古い取り消しで MCP の解除と再アーカイブを上書きしない', async () => {
  const undo = await setArchived(['1'], true);
  await changeArchiveOf('me', ['1'], false);
  await changeArchiveOf('me', ['1'], true);
  await restoreBookmarks(undo);
  expect(await getBookmark('1')).toMatchObject({ folderIds: [], archived: true });
});

it('削除の確認中にアーカイブ状態が変わったポストを消さない', async () => {
  await setArchived(['1'], true);
  expect(await deleteBookmarks(['1'], false)).toEqual({});
  await setArchived(['1'], false);
  expect(await deleteBookmarks(['1'], true)).toEqual({});
  expect((await getBookmark('1'))?.folderIds).toEqual(['inbox']);
});

it('専用一覧からの削除を取り消してもアーカイブのままにする', async () => {
  await setArchived(['1'], true);
  await restoreBookmarks(await deleteBookmarks(['1']));
  expect(await getBookmark('1')).toMatchObject({ archived: true, folderIds: [] });
});

it.each([true, false])('アカウント統合で通常の所属を残す（移動元のアーカイブ %s）', async (fromArchived) => {
  setAccountScope('other');
  await setBookmarkFolders('1', [], snapshot);
  await changeArchiveOf('other', ['1'], true);
  const [from, to] = fromArchived ? ['other', 'me'] : ['me', 'other'];
  await assignAccount(from, to);
  setAccountScope(to);
  const merged = await getBookmark('1');
  expect(merged?.archived).toBeFalsy();
  expect(merged?.folderIds).toHaveLength(2);
});

it('両方がアーカイブなら最新のアーカイブ日時を残す', async () => {
  await setArchived(['1'], true);
  setAccountScope('other');
  await setBookmarkFolders('1', [], snapshot);
  const time = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 1000);
  try {
    await setArchived(['1'], true);
  } finally {
    time.mockRestore();
  }
  const latest = await getBookmark('1');
  await assignAccount('other', 'me');
  setAccountScope('me');
  expect(await getBookmark('1')).toMatchObject({ archived: true, archivedAt: latest?.archivedAt, folderIds: [] });
});

it('全文の取得対象は解除後に戻る', async () => {
  await setBookmarkFolders('3', [], { ...snapshot, truncated: true });
  await setArchived(['3'], true);
  expect(await listTruncated()).toHaveLength(0);
  await setArchived(['3'], false);
  expect(await listTruncated()).toHaveLength(1);
});

it('JSON で日時と状態を復元し、矛盾するフォルダ所属は除去する', async () => {
  await setArchived(['1'], true);
  const archived = await getBookmark('1');
  const backup = await exportData();
  backup.bookmarks.find((b) => b.tweetId === '1')!.folderIds = ids;
  installChromeMock();
  await importData(JSON.parse(JSON.stringify(backup)));
  expect(await getBookmark('1')).toEqual(archived);
  expect((await getBookmark('2'))?.folderIds).toEqual(['inbox']);
});
