import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { collectVisible } from '../src/content/collect';
import * as selectors from '../src/shared/selectors';
import { getBookmark, setAccountScope, setBookmarkFolders } from '../src/shared/storage';
import { installChromeMock } from './chrome-mock';
import { collectorWorld, loadFixture, markLoaded } from './collector-helpers';

afterEach(() => vi.restoreAllMocks());

it('本体の動画リンク直下にあるサムネイルだけを動画として扱う', () => {
  loadFixture('video-thumbnail.html');
  expect(collectVisible()[0].snapshot).toMatchObject({
    hasVideo: true,
    videoPoster: 'https://pbs.twimg.com/amplify_video_thumb/302/img/sample.jpg',
  });
  document.querySelector<HTMLAnchorElement>('[data-engagement-action]')!.href = '/sample/status/303/video/1';
  expect(collectVisible()[0].snapshot.hasVideo).toBe(false);
});

it('動画の poster がなくても本体のサムネイルがあれば待たずに保存する', async () => {
  loadFixture('video-thumbnail.html');
  const article = document.querySelector('article')!;
  const avatar = document.createElement('img');
  avatar.src = 'https://pbs.twimg.com/profile_images/1/sample.jpg';
  avatar.alt = '@sample';
  markLoaded(avatar);
  article.append(avatar, document.createElement('video'));
  const world = collectorWorld();
  await world.read();
  await world.flush();
  expect(world.clock.now).toBe(0);
  expect((await getBookmark('302'))?.snapshot.videoPoster).toBe(
    'https://pbs.twimg.com/amplify_video_thumb/302/img/sample.jpg',
  );
});

it('動画の poster を優先し、動画が複数なら対応が曖昧な画像は使わない', () => {
  loadFixture('video-thumbnail.html');
  const article = document.querySelector('article')!;
  const video = document.createElement('video');
  video.poster = 'https://pbs.twimg.com/media/sample_poster.jpg';
  article.append(video);
  expect(collectVisible()[0].snapshot.videoPoster).toBe(video.poster);
  video.removeAttribute('poster');
  article.append(document.createElement('video'));
  expect(collectVisible()[0].mediaPending).toBe(true);
});

beforeEach(() => {
  installChromeMock();
  setAccountScope('me');
  loadFixture('tweet-engagement.html');
  const card = readFileSync('test/fixtures/embedded-tweet.html', 'utf8');
  document.querySelector('[role="group"]')!.insertAdjacentHTML('beforebegin', card);
  for (const img of document.querySelectorAll<HTMLImageElement>('[role="link"] img')) markLoaded(img);
});

it('引用元のリンク、投稿者、本文と動画を本体から分けて保存する', () => {
  const posts = collectVisible();
  expect(posts).toHaveLength(1);
  const [post] = posts;
  expect(post.quoteAvatarPending).toBeUndefined();
  expect(post.snapshot).toMatchObject({
    handle: '@sample_author',
    text: '架空のポストです',
    hasVideo: false,
    quote: {
      author: '引用元の見本',
      handle: '@sample_quote',
      text: '引用の本文参照',
      url: 'https://x.com/sample_quote/status/456',
      avatar: 'https://pbs.twimg.com/profile_images/456/quote_normal.jpg',
      hasVideo: true,
      videoPoster: 'https://pbs.twimg.com/amplify_video_thumb/456/img/sample.jpg',
    },
  });
});

it('再取り込みでは保存済みの本文を保ったまま引用を補う', async () => {
  const [post] = collectVisible();
  const text = '取得済みの全文';
  await setBookmarkFolders(post.tweetId, [], { ...post.snapshot, quote: undefined, text, truncated: false });
  await collectorWorld().read();
  const saved = await getBookmark(post.tweetId);
  expect(saved?.snapshot.text).toBe(text);
  expect(saved?.snapshot.quote?.url).toBe('https://x.com/sample_quote/status/456');
});

it('外部へのリンクは引用の投稿先にしない', () => {
  document.querySelector('[data-href]')!.setAttribute('data-href', 'https://example.com/sample_quote/status/456');
  expect(collectVisible()[0].snapshot.quote).toBeUndefined();
});

it('所属バッジなど非引用の role=link にある相対リンクを引用と誤認せず本物の引用も落とさない', () => {
  const article = document.querySelector('article')!;
  const badge = '<div role="link"><a href="/sample_org"><span>見本組織</span></a></div>';
  article.querySelector('[data-slot="embedded-tweet-frame"]')!.insertAdjacentHTML('beforebegin', badge);
  const [post] = collectVisible();
  expect(post.snapshot.quote?.url).toBe('https://x.com/sample_quote/status/456');
  expect(post.snapshot.quote?.author).toBe('引用元の見本');

  // 本物の引用がない場合、非引用の role=link だけでは引用を作らない。
  article.querySelector('[data-slot="embedded-tweet-frame"]')!.remove();
  expect(selectors.findQuote(article)).toBeNull();
  expect(collectVisible()[0].snapshot.quote).toBeUndefined();
});

it('動画のない引用カードでは動画サムネイルの探索を省く', () => {
  document.querySelector('img[src*="amplify_video_thumb"]')!.remove();
  const spy = vi.spyOn(selectors, 'queryFirstInQuote');
  const [post] = collectVisible();
  expect(post.snapshot.quote?.hasVideo).toBeUndefined();
  expect(spy.mock.calls.filter(([, key]) => key === 'quoteVideoPoster')).toHaveLength(0);
});
