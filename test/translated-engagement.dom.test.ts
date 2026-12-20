import { beforeEach, expect, it } from 'vitest';
import { resetAccount, setCurrentAccount } from '../src/content/account';
import { collectVisible } from '../src/content/collect';
import { updateFromStatusPage } from '../src/content/fulltext';
import { getBookmark, setAccountScope, setBookmarkFolders } from '../src/shared/storage';
import { installChromeMock } from './chrome-mock';
import { collectorWorld, loadFixture } from './collector-helpers';

beforeEach(() => {
  installChromeMock();
  setAccountScope('me');
  loadFixture('translated-engagement.html');
});

it('翻訳文とハッシュタグを保存し、評価欄の文字を含めない', async () => {
  const world = collectorWorld();
  await world.read();
  await world.flush();
  const saved = await getBookmark('301');
  expect(saved?.snapshot).toMatchObject({
    text: '架空の#Sample 翻訳文',
    translated: true,
    segments: expect.arrayContaining([{ t: 'link', v: '#Sample', href: 'https://x.com/hashtag/Sample' }]),
  });
});

it.each(['.rating', '.band'])('%s がなくても残りの目印で翻訳を判定する', (selector) => {
  document.querySelector(selector)!.remove();
  expect(collectVisible()[0].snapshot.translated).toBe(true);
});

it('lang のない通常の返信を翻訳扱いせず、返信欄も読まない', () => {
  document.querySelectorAll('.rating, .band').forEach((el) => el.remove());
  const body = document.querySelector('.text-lead')!;
  body.innerHTML = '<span id="_sample_-text"><a href="https://example.com">見本</a></span>';
  const [post] = collectVisible();
  expect(post.snapshot.text).toBe('見本');
  expect(post.snapshot.translated).toBeUndefined();
  body.remove();
  expect(collectVisible()[0].snapshot.text).toBe('');
});

it.each(['', '保存済みの本文'])('再取り込みでは空欄だけを補う (%s)', async (text) => {
  const [post] = collectVisible();
  await setBookmarkFolders('301', [], { ...post.snapshot, text, translated: undefined, segments: undefined });
  await collectorWorld().read();
  const saved = await getBookmark('301');
  expect(saved?.snapshot.text).toBe(text || post.snapshot.text);
  expect(saved?.snapshot.translated).toBe(text ? undefined : true);
  expect(saved?.snapshot.segments).toEqual(text ? undefined : post.snapshot.segments);
});

it('保存済みの個別ページで後から表示された翻訳文を補う', async () => {
  resetAccount();
  setCurrentAccount({ id: 'me', handle: 'me', lastSeenAt: 0 });
  history.pushState(null, '', '/sample_author/status/301');
  const [post] = collectVisible();
  await setBookmarkFolders('301', [], { ...post.snapshot, text: '', translated: undefined, segments: undefined });
  document.querySelectorAll('.rating, .band').forEach((el) => el.remove());
  document.querySelector('.text-lead')!.textContent = '表示切り替え前';
  await updateFromStatusPage();
  loadFixture('translated-engagement.html');
  await updateFromStatusPage();
  expect((await getBookmark('301'))?.snapshot.text).toBe(post.snapshot.text);
});
