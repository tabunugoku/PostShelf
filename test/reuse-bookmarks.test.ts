// 版: v87
import { expect, it } from 'vitest';
import { bookmarkEquals, folderEquals, reuseBookmarks, reuseFolders } from '../src/manager/reuse';
import type { Bookmark, Folder } from '../src/shared/models';

const sample = (tweetId = '1', accountId = 'me'): Bookmark => ({
  accountId,
  tweetId,
  folderIds: ['sample_a', 'sample_b'],
  savedAt: 10,
  snapshot: {
    text: '架空の本文',
    author: 'Sample',
    handle: '@sample_one',
    avatar: 'https://example.invalid/a.png',
    media: ['https://example.invalid/1.png'],
    createdAt: '2026-01-01T00:00:00.000Z',
    url: 'https://x.com/sample_one/status/1',
    hasVideo: false,
    hasLink: true,
    videoPoster: 'https://example.invalid/p.png',
    truncated: false,
    translated: true,
    segments: [{ type: 'text', text: '架空の本文' }] as never,
    quote: {
      author: 'Quoted',
      handle: '@sample_two',
      text: '引用の架空の本文',
      media: ['https://example.invalid/q.png'],
      segments: [{ type: 'text', text: '引用' }] as never,
      createdAt: '2026-01-02T00:00:00.000Z',
      url: 'https://x.com/sample_two/status/2',
      translated: true,
      hasVideo: true,
      videoPoster: 'https://example.invalid/qp.png',
    },
  },
});

/** 変更前の判定 */
const referenceEquals = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b);

it('同じ中身のポストは等しい', () => {
  expect(bookmarkEquals(sample(), structuredClone(sample()))).toBe(true);
});

it('どの項目が変わっても、変更前の JSON 比較と同じく等しくない', () => {
  const mutations: Array<(b: Bookmark) => void> = [
    (b) => { b.accountId = 'other'; },
    (b) => { b.tweetId = '2'; },
    (b) => { b.savedAt = 11; },
    (b) => { b.folderIds = ['sample_a']; },
    (b) => { b.folderIds = ['sample_b', 'sample_a']; },
    (b) => { b.snapshot.text += 'x'; },
    (b) => { b.snapshot.author += 'x'; },
    (b) => { b.snapshot.handle += 'x'; },
    (b) => { b.snapshot.avatar = undefined; },
    (b) => { b.snapshot.media = []; },
    (b) => { b.snapshot.media.push('https://example.invalid/2.png'); },
    (b) => { b.snapshot.createdAt = '2026-01-03T00:00:00.000Z'; },
    (b) => { b.snapshot.url += 'x'; },
    (b) => { b.snapshot.hasVideo = true; },
    (b) => { b.snapshot.hasLink = false; },
    (b) => { b.snapshot.videoPoster = 'x'; },
    (b) => { b.snapshot.truncated = true; },
    (b) => { b.snapshot.translated = undefined; },
    (b) => { b.snapshot.segments = []; },
    (b) => { delete b.snapshot.segments; },
    (b) => { delete b.snapshot.quote; },
    (b) => { b.snapshot.quote!.text += 'x'; },
    (b) => { b.snapshot.quote!.media = []; },
    (b) => { b.snapshot.quote!.hasVideo = undefined; },
    (b) => { b.snapshot.quote!.segments = []; },
  ];
  for (const [index, mutate] of mutations.entries()) {
    const changed = structuredClone(sample());
    mutate(changed);
    expect(bookmarkEquals(sample(), changed), `変更 ${index}`).toBe(referenceEquals(sample(), changed));
    expect(bookmarkEquals(sample(), changed), `変更 ${index}`).toBe(false);
  }
});

it('値が undefined の項目は、無い項目と同じに扱う (JSON と同じ)', () => {
  const withUndefined = sample();
  withUndefined.snapshot.avatar = undefined;
  const without = sample();
  delete without.snapshot.avatar;
  expect(bookmarkEquals(withUndefined, without)).toBe(true);
  expect(referenceEquals(withUndefined, without)).toBe(true);
});

it('フォルダの全項目を比べる', () => {
  const folder: Folder = { id: 'f1', name: 'Sample', icon: 'ti-folder', color: '#E24B4A', order: 0, parentId: 'p', accountId: 'me' };
  expect(folderEquals(folder, { ...folder })).toBe(true);
  for (const change of [{ name: 'x' }, { icon: 'ti-star' }, { color: undefined }, { order: 1 }, { parentId: undefined }, { accountId: 'x' }]) {
    expect(folderEquals(folder, { ...folder, ...change })).toBe(false);
  }
});

it('中身が同じ要素と順序が同じ配列は使い回し、変わった要素だけ差し替える', () => {
  const previous = [sample('1'), sample('2')];
  const same = reuseBookmarks(previous, previous.map((b) => structuredClone(b)));
  expect(same).toBe(previous);
  const incoming = previous.map((b) => structuredClone(b));
  incoming[1].snapshot.text = '更新後の架空の本文';
  const result = reuseBookmarks(previous, incoming);
  expect(result).not.toBe(previous);
  expect(result[0]).toBe(previous[0]);
  expect(result[1]).toBe(incoming[1]);
});

it('アカウントが違えば、同じポスト ID でも別のポストとして扱う', () => {
  const previous = [sample('1', 'a'), sample('1', 'b')];
  const incoming = [structuredClone(previous[1]), structuredClone(previous[0])];
  const result = reuseBookmarks(previous, incoming);
  expect(result[0]).toBe(previous[1]);
  expect(result[1]).toBe(previous[0]);
  expect(result).not.toBe(previous);
});

it('フォルダも同じ規則で使い回す', () => {
  const previous: Folder[] = [
    { id: 'f1', name: 'A', icon: 'ti-folder', order: 0, accountId: 'me' },
    { id: 'f1', name: 'A', icon: 'ti-folder', order: 0, accountId: 'other' },
  ];
  expect(reuseFolders(previous, previous.map((f) => ({ ...f })))).toBe(previous);
  const incoming = previous.map((f) => ({ ...f }));
  incoming[0].name = 'B';
  const result = reuseFolders(previous, incoming);
  expect(result[0]).toBe(incoming[0]);
  expect(result[1]).toBe(previous[1]);
});
