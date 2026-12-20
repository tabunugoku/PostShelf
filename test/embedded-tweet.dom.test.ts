import { readFileSync } from 'node:fs';
import { beforeEach, expect, it } from 'vitest';
import { collectVisible } from '../src/content/collect';
import { getBookmark, setAccountScope, setBookmarkFolders } from '../src/shared/storage';
import { installChromeMock } from './chrome-mock';
import { collectorWorld, loadFixture, markLoaded } from './collector-helpers';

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
