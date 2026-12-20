import { readFileSync } from 'node:fs';
import { beforeEach, expect, it } from 'vitest';
import { handleStorageOp } from '../src/background/storageOps';
import { collectVisible } from '../src/content/collect';
import { getBookmark, setAccountScope, setBookmarkFolders } from '../src/shared/storage';
import { installChromeMock } from './chrome-mock';
import { collectorWorld, loadFixture } from './collector-helpers';

beforeEach(() => {
  installChromeMock();
  setAccountScope('me');
  loadFixture('tweet-engagement.html');
  const card = readFileSync('test/fixtures/quote-author-badge.html', 'utf8');
  document.querySelector('[role="group"]')!.insertAdjacentHTML('beforebegin', card);
});

it.each([['en', 'Sample text'], ['ja', '見本の本文']])('%s の引用で認証バッジを翻訳と誤認しない', (lang, text) => {
  const body = document.querySelector<HTMLElement>('.letterforms-chirp')!;
  body.lang = lang;
  body.textContent = text;
  const [post] = collectVisible();
  expect(post.snapshot.quote?.text).toBe(text);
  expect(post.snapshot.quote?.translated).toBeUndefined();
  expect(post.quoteAuthorBadge).toBe(true);
});

it('翻訳元の帯が認証バッジと本文の間にあれば引用だけに印を付ける', () => {
  document.querySelector('.letterforms-chirp')!.insertAdjacentHTML(
    'beforebegin', '<div dir="ltr"><svg viewBox="0 0 33 32"></svg><span>翻訳の見本</span></div>',
  );
  const [post] = collectVisible();
  expect(post.snapshot.quote?.translated).toBe(true);
  expect(post.snapshot.translated).toBeUndefined();
  expect(post.quoteAuthorBadge).toBeUndefined();
});

it('自動で再取り込みすると同一の引用の誤った印だけを外す', async () => {
  const [post] = collectVisible();
  const quote = { ...post.snapshot.quote!, author: '保存時の名前' };
  await setBookmarkFolders(post.tweetId, [], { ...post.snapshot, translated: true, quote: { ...quote, translated: true } });
  await collectorWorld().read();
  const saved = await getBookmark(post.tweetId);
  expect(saved?.snapshot.quote).toEqual(quote);
  expect(saved?.snapshot.translated).toBe(true);
});

it.each(['一致', '別の本文', '別の引用先', '認証バッジなし'])('裏方で引用の照合結果を反映する（%s）', async (kind) => {
  const [post] = collectVisible();
  const quote = { ...post.snapshot.quote!, translated: true as const };
  if (kind === '別の本文') quote.text = '保存した翻訳文';
  if (kind === '別の引用先') quote.url = 'https://x.com/sample_other/status/789';
  if (kind === '認証バッジなし') delete post.quoteAuthorBadge;
  await setBookmarkFolders(post.tweetId, [], { ...post.snapshot, quote });
  const result = await handleStorageOp('repairCollected', { accountId: 'me', items: [post] });
  expect(result.ok).toBe(true);
  expect((await getBookmark(post.tweetId))?.snapshot.quote?.translated).toBe(kind === '一致' ? undefined : true);
});
