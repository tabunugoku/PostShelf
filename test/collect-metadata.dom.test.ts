import { afterEach, beforeEach, expect, it } from 'vitest';
import { collectVisible } from '../src/content/collect';
import { getBookmark, setAccountScope } from '../src/shared/storage';
import { installChromeMock } from './chrome-mock';
import { collectorWorld, loadFixture } from './collector-helpers';
import { seedBookmarks } from './stored-bookmarks';

beforeEach(() => {
  setAccountScope('me');
  loadFixture('post-metadata.html');
});

afterEach(() => {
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
