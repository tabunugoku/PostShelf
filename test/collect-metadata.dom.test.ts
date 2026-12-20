import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { collectVisible } from '../src/content/collect';
import * as selectors from '../src/shared/selectors';
import { getBookmark, missingFields, repairCollected, setAccountScope } from '../src/shared/storage';
import { installChromeMock } from './chrome-mock';
import { collectorWorld, loadFixture } from './collector-helpers';
import { seedBookmarks } from './stored-bookmarks';

beforeEach(() => {
  setAccountScope('me');
  loadFixture('post-metadata.html');
});

afterEach(() => {
  vi.restoreAllMocks();
  document.head.replaceChildren();
});

it('表示名とカードを認識し、一覧の投稿 ID から日時を復元する', () => {
  expect(collectVisible().map((item) => item.snapshot)).toMatchObject([
    { author: '見本 一', hasLink: true, media: [], createdAt: '2025-01-01T00:00:00.000Z' },
    { author: '見本 二', hasLink: true, media: [], createdAt: '2025-01-01T00:00:01.000Z' },
  ]);
});

it('ページの公開日時は一致するポストだけに使う', () => {
  document.head.innerHTML = '<meta property="og:url" content="https://x.com/sample_one/status/1874244142494646272">'
    + '<meta property="article:published_time" content="2024-12-31T12:00:00.000Z">';
  const [main, reply] = collectVisible();
  expect(main.snapshot.createdAt).toBe('2024-12-31T12:00:00.000Z');
  expect(reply.snapshot.createdAt).toBe('2025-01-01T00:00:01.000Z');
});

it('twitter.com の公開日時も一致するポストに使い、表示名取得時は userName の探索を省く', () => {
  document.head.innerHTML = '<meta property="og:url" content="https://twitter.com/sample_one/status/1874244142494646272">'
    + '<meta property="article:published_time" content="2024-12-31T12:00:00.000Z">';
  const queryOwn = vi.spyOn(selectors, 'queryOwn');
  const [main] = collectVisible();
  expect(main.snapshot.createdAt).toBe('2024-12-31T12:00:00.000Z');
  expect(queryOwn.mock.calls.filter(([, key]) => key === 'userName')).toHaveLength(0);
});

it('大文字小文字が異なる @ハンドル仮値を補完し、仮値同士では上書きしない', () => {
  const base = { author: '@sample_one', handle: '@Sample_One', media: [] };
  expect(missingFields(base, { ...base, author: 'sample_one' })).toBeNull();
  expect(missingFields(base, { ...base, author: '見本 一' })).toEqual({ author: '見本 一' });
});

it('再取り込みの直接呼び出しでも引用の絵文字アバターを除外し、不正なリンクの segments を無害化する', async () => {
  const [item] = collectVisible();
  seedBookmarks(installChromeMock(), [{
    accountId: 'me', tweetId: item.tweetId, savedAt: 100, folderIds: ['sample-folder'],
    snapshot: { text: '', author: '見本 一', handle: item.snapshot.handle, url: item.snapshot.url, media: [] },
  }]);
  await repairCollected([{
    tweetId: item.tweetId,
    snapshot: {
      ...item.snapshot,
      text: '補完本文',
      segments: [{ t: 'link', v: 'bad', href: 'javascript:alert(1)' }],
      quote: {
        author: '引用見本', handle: '@sample_quote', text: '引用本文', media: [],
        url: 'https://x.com/sample_quote/status/456',
        avatar: 'https://abs-0.twimg.com/emoji/v2/svg/1f600.svg',
      },
    },
  }], 'me');
  const saved = await getBookmark(item.tweetId);
  expect(saved?.snapshot.text).toBe('補完本文');
  expect(saved?.snapshot.segments).toEqual([{ t: 'text', v: 'bad' }]);
  expect(saved?.snapshot.quote?.url).toBe('https://x.com/sample_quote/status/456');
  expect(saved?.snapshot.quote?.avatar).toBeUndefined();
});

it('新規保存のない自動取り込みでも本文や保存先を保って補完する', async () => {
  const items = collectVisible();
  const saved = items.map(({ tweetId, snapshot }, index) => ({
    accountId: 'me', tweetId, savedAt: 100, folderIds: ['sample-folder'],
    snapshot: {
      text: index ? '' : '取得済みの全文', handle: snapshot.handle, author: snapshot.handle,
      url: snapshot.url, media: [], hasLink: false,
    },
  }));
  seedBookmarks(installChromeMock(), saved);
  const world = collectorWorld();
  await world.read();
  await world.flush();
  for (const [index, item] of items.entries()) {
    const { author, createdAt } = item.snapshot;
    expect(await getBookmark(item.tweetId)).toEqual({
      ...saved[index], snapshot: { ...saved[index].snapshot, author, createdAt, hasLink: true },
    });
  }
});
