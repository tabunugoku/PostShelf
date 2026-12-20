import { beforeEach, expect, it } from 'vitest';
import { findArticle, handleMessage } from '../src/content/messages';
import { extractTweet, tweetIdOf } from '../src/content/snapshot';
import { loadFixture } from './collector-helpers';

beforeEach(() => {
  history.replaceState(null, '', '/sample_author/status/123');
  loadFixture('detail-video-link.html');
});

it('本文内の動画や出典よりも個別ページの時刻リンクから本体を識別する', () => {
  const article = document.querySelector('article')!;
  expect(tweetIdOf(article)).toBe('123');
  expect(extractTweet(article)?.snapshot.url).toBe('https://x.com/sample_author/status/123');
  expect(findArticle('456')).toBeNull();
});

it('動画リンクを含む本体の全文を待機せず返し、引用元の本文を混ぜない', () => {
  let response: unknown;
  handleMessage({ type: 'readFullText', tweetId: '123' }, (result) => {
    response = result;
  });
  expect(response).toMatchObject({ ok: true, text: '架空の動画を紹介します。動画' });
});
