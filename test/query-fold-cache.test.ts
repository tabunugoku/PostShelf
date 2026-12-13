// 版: v76
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { Bookmark } from '../src/shared/models';

const bookmark = (tweetId = '1', accountId = 'me'): Bookmark => ({
  accountId, tweetId, folderIds: ['sample'], savedAt: 1,
  snapshot: { text: '架空の Needle ＡＢＣ', author: 'Sample Author', handle: '@sample_search', media: [], url: '' },
});
const options = { folderId: 'all', search: 'needle', sort: 'savedDesc' as const };

beforeEach(() => vi.resetModules());
afterEach(() => vi.restoreAllMocks());

it('同じ Bookmark は正規化し直さず、各欄の変更で作り直す', async () => {
  const folding = await import('../src/shared/fold');
  const fold = vi.spyOn(folding, 'foldText');
  const { queryBookmarks } = await import('../src/shared/query');
  const current = bookmark();
  queryBookmarks([current], options);
  expect(fold).toHaveBeenCalledTimes(4);
  fold.mockClear();
  queryBookmarks([current], options);
  expect(fold).toHaveBeenCalledTimes(1); // 検索語だけ
  // 投稿者名は別のキャッシュに残るので、同じ投稿者名なら本文とハンドルだけ作り直す。新しい投稿者名なら 3 欄とも
  const expected = { text: 3, author: 4, handle: 3 };
  for (const field of ['text', 'author', 'handle'] as const) {
    fold.mockClear();
    current.snapshot[field] += ' changed';
    queryBookmarks([current], options);
    expect(fold).toHaveBeenCalledTimes(expected[field]);
  }
});

it('同じ投稿者名は、別のポストでも一度だけ正規化する', async () => {
  const folding = await import('../src/shared/fold');
  const fold = vi.spyOn(folding, 'foldText');
  const { queryBookmarks } = await import('../src/shared/query');
  queryBookmarks([bookmark('1'), bookmark('2'), bookmark('3')], options);
  // 検索語 1 + 本文 3 + ハンドル 3 + 投稿者名 1
  expect(fold).toHaveBeenCalledTimes(8);
});

it('検索結果は変更前の区切りと正規化による検索と一致する', async () => {
  const { foldText, queryBookmarks } = await import('../src/shared/query');
  const all = [bookmark(), bookmark('2'), bookmark('1', 'sample_other')];
  all[1].snapshot = { ...all[1].snapshot, text: '別の架空の本文', author: 'Another Sample' };
  for (const search of ['needle', 'abc', 'AUTHOR', '@SAMPLE', '本文', 'missing', '']) {
    // 変更前の foldedOf と同じ検索対象。欄をまたぐ一致も比較する。
    const query = foldText(search.trim());
    const previous = all.filter((b) => [b.snapshot.text, b.snapshot.author, b.snapshot.handle]
      .map(foldText).join('\u0000').includes(query));
    expect(queryBookmarks(all, { ...options, search })).toEqual(previous);
  }
  all[0].snapshot.text = '更新後の架空の本文';
  expect(queryBookmarks(all, options)).toEqual([all[2]]);
});

it('2 万件を超えても、未変更のポストは正規化し直さない', async () => {
  const folding = await import('../src/shared/fold');
  const fold = vi.spyOn(folding, 'foldText');
  const { queryBookmarks } = await import('../src/shared/query');
  const all = Array.from({ length: 20001 }, (_, index) => bookmark(String(index)));
  queryBookmarks(all, options);
  fold.mockClear();
  queryBookmarks(all, options);
  expect(fold).toHaveBeenCalledTimes(1);
  all[0].snapshot.text += ' changed';
  fold.mockClear();
  queryBookmarks(all, options);
  expect(fold).toHaveBeenCalledTimes(3); // 検索語 + 変えたポストの本文とハンドル
});

it('アカウントをまたいで、同じポスト ID の本文を取り違えない', async () => {
  const { queryBookmarks } = await import('../src/shared/query');
  const mine = bookmark('1', 'me');
  const other = bookmark('1', 'other');
  other.snapshot = { ...other.snapshot, text: '別アカウントの架空の本文' };
  expect(queryBookmarks([mine, other], options)).toEqual([mine]);
  expect(queryBookmarks([mine, other], { ...options, search: '別アカウント' })).toEqual([other]);
});

it('削除や別オブジェクトへの置換のあとに、古い値が残らない', async () => {
  const { queryBookmarks } = await import('../src/shared/query');
  const first = bookmark('1');
  expect(queryBookmarks([first], options)).toEqual([first]);
  const replaced = bookmark('1');
  replaced.snapshot = { ...replaced.snapshot, text: '置き換えた架空の本文' };
  expect(queryBookmarks([replaced], options)).toEqual([]);
  expect(queryBookmarks([], options)).toEqual([]);
  expect(queryBookmarks([first], options)).toEqual([first]);
});
