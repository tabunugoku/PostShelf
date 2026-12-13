// 版: v87
import { expect, it } from 'vitest';
import { countFolder, countFolders, inView, matchesFilters, queryBookmarks, type SortKey } from '../src/shared/query';
import type { Bookmark } from '../src/shared/models';

const make = (index: number, patch: Partial<Bookmark> = {}, createdAt?: string): Bookmark => ({
  accountId: 'me',
  tweetId: String(index),
  folderIds: index % 3 === 0 ? ['inbox'] : index % 3 === 1 ? ['a'] : ['a', 'b', 'c'],
  // 同値を多めに作り、安定ソートの確認にする
  savedAt: (index * 7) % 5,
  snapshot: {
    text: `架空の本文 ${index}`,
    author: `Sample ${index % 4}`,
    handle: `@Sample_${index % 3}`,
    media: index % 2 ? ['https://example.invalid/x.png'] : [],
    url: '',
    hasLink: index % 4 === 0,
    createdAt,
  },
  ...patch,
});
const dates = [undefined, '2026-01-02T00:00:00Z', 'invalid', '2026-01-02T00:00:00Z', '2025-05-05T00:00:00Z'];
const build = () => Array.from({ length: 40 }, (_, index) => make(index, {}, dates[index % dates.length]));
const sorts: SortKey[] = ['savedDesc', 'savedAsc', 'postedDesc', 'postedAsc'];
const descendantsOf = new Map([['a', new Set(['b', 'c'])], ['b', new Set(['c'])]]);

/** 変更前の queryBookmarks (絞り込んでから、安定ソート) */
function reference(all: Bookmark[], sort: SortKey, folderId: string, search: string, handle?: string): Bookmark[] {
  const posted = (b: Bookmark) => (b.snapshot.createdAt ? Date.parse(b.snapshot.createdAt) : 0) || 0;
  const key = (b: Bookmark) => (sort.startsWith('posted') ? posted(b) : b.savedAt);
  const direction = sort.endsWith('Desc') ? -1 : 1;
  const q = search.toLowerCase();
  return all
    .filter((b) => inView(b, folderId, 0, descendantsOf))
    .filter((b) => !handle || matchesFilters(b, { handle }))
    .filter((b) => !q || [b.snapshot.text, b.snapshot.author, b.snapshot.handle].join('\u0000').toLowerCase().includes(q))
    .sort((a, b) => direction * (key(a) - key(b)));
}

it('並べ替え・フォルダ・検索・ハンドルのどの組み合わせでも、変更前と同じ順番', () => {
  const all = build();
  for (const sort of sorts) {
    for (const folderId of ['all', 'inbox', 'a', 'b', 'c']) {
      for (const search of ['', '本文 1', 'sample 2', '@sample_1']) {
        for (const handle of [undefined, '@SAMPLE_1']) {
          const actual = queryBookmarks(all, { folderId, search, sort, filters: handle ? { handle } : undefined, now: 0, descendantsOf });
          expect(actual).toEqual(reference(all, sort, folderId, search, handle));
          actual.forEach((b, index) => expect(b).toBe(reference(all, sort, folderId, search, handle)[index]));
        }
      }
    }
  }
});

it('同じ配列で繰り返し検索しても、結果の配列は毎回新しい', () => {
  const all = build();
  const options = { folderId: 'all', search: '', sort: 'savedDesc' as const };
  const first = queryBookmarks(all, options);
  const second = queryBookmarks(all, options);
  expect(second).not.toBe(first);
  first.reverse();
  expect(queryBookmarks(all, options)).toEqual(reference(all, 'savedDesc', 'all', ''));
});

it('同じ配列の中身が書き換えられたら、並べ替えをやり直す', () => {
  const all = build();
  const options = { folderId: 'all', search: '', now: 0 };
  for (const sort of sorts) queryBookmarks(all, { ...options, sort });
  all[0].savedAt = 999;
  all[1].snapshot.createdAt = '2030-01-01T00:00:00Z';
  for (const sort of sorts) {
    expect(queryBookmarks(all, { ...options, sort })).toEqual(reference(all, sort, 'all', ''));
  }
  all.push(make(100, { savedAt: -5 }, '2020-01-01T00:00:00Z'));
  all[2] = make(101, { savedAt: 1000 });
  for (const sort of sorts) {
    expect(queryBookmarks(all, { ...options, sort })).toEqual(reference(all, sort, 'all', ''));
  }
});

it('createdAt が変わったら、投稿日時を解析し直す', () => {
  const all = [make(0, {}, '2026-01-01T00:00:00Z'), make(1, {}, '2026-02-01T00:00:00Z')];
  const options = { folderId: 'all', search: '', sort: 'postedDesc' as const };
  expect(queryBookmarks(all, options).map((b) => b.tweetId)).toEqual(['1', '0']);
  all[0].snapshot.createdAt = '2026-03-01T00:00:00Z';
  expect(queryBookmarks(all, options).map((b) => b.tweetId)).toEqual(['0', '1']);
});

it('countFolders は、変更前の「所属ごとに inView で数える」方法と同じ件数', () => {
  const all = build();
  all.push(make(200, { folderIds: ['a', 'a', 'b'] }), make(201, { folderIds: ['all', '@recent', 'c'] }), make(202, { folderIds: ['x'] }));
  for (const map of [undefined, descendantsOf]) {
    const expected = new Map<string, number>([['all', all.length]]);
    for (const b of all) {
      for (const id of new Set(b.folderIds)) {
        if (id === 'all' || id === '@recent') continue;
        if (inView(b, id, 0, map)) expected.set(id, (expected.get(id) ?? 0) + 1);
      }
    }
    expect(countFolders(all, map)).toEqual(expected);
  }
});

it('countFolder は inView を満たす件数を数える', () => {
  const all = build();
  for (const folderId of ['all', 'inbox', 'a', 'b', 'c', '@recent', 'none']) {
    expect(countFolder(all, folderId, 0, descendantsOf)).toBe(all.filter((b) => inView(b, folderId, 0, descendantsOf)).length);
  }
});
