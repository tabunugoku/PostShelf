import { beforeEach, expect, it } from 'vitest';
import { handleStorageOp } from '../src/background/storageOps';
import { resetAccount, setCurrentAccount } from '../src/content/account';
import { collectVisible } from '../src/content/collect';
import { updateFromStatusPage } from '../src/content/fulltext';
import { inspect } from '../src/content/health';
import { getBookmark, setAccountScope, setBookmarkFolders } from '../src/shared/storage';
import { installChromeMock } from './chrome-mock';
import { collectorWorld, loadFixture } from './collector-helpers';
import { seedBookmarks } from './stored-bookmarks';

beforeEach(() => {
  installChromeMock();
  setAccountScope('me');
  loadFixture('translated-engagement.html');
});

it('汎用の記事や言語指定が混ざっても翻訳本文を優先する', () => {
  document.body.insertAdjacentHTML('afterbegin', '<article role="article"></article>');
  document.querySelector('article:last-of-type')!.insertAdjacentHTML('afterbegin', '<div lang="ja">広告</div>');
  expect(inspect()).toMatchObject({ state: 'ok', articles: 1 });
  expect(collectVisible()[0].snapshot.text).toBe('架空の#Sample 翻訳文');
});

it('編集時刻と太字指定のない表示名を読み取る', () => {
  document.querySelector('article')!.insertAdjacentHTML('afterbegin',
    '<a href="/sample_author"><div dir="auto"></div><div dir="auto">@sample_author</div></a>');
  expect(collectVisible()[0]).toMatchObject({ inlineTimeLink: true, snapshot: { author: '見本' } });
});

it('翻訳元の言語がなく、翻訳を表示するボタンだけなら原文として扱う', () => {
  document.querySelector('.rating')!.remove();
  document.querySelector('.band > div > span + span')!.remove();
  document.querySelector('.band button span')!.textContent = '翻訳を表示';
  document.querySelector('.text-lead')!.setAttribute('lang', 'en');
  expect(collectVisible()[0].snapshot.translated).toBeUndefined();
});

function originalPreview() {
  document.querySelectorAll('.rating, .band').forEach((el) => el.remove());
  const body = document.querySelector('.text-lead')!;
  body.setAttribute('lang', 'en');
  body.innerHTML = '<span id="sample-text">Hello @Sample ' + 'A fictional example. '.repeat(10) + '</span>'
    + '<button class="text-brand" lang="ja" type="button">さらに表示</button>';
  return collectVisible()[0];
}

it('再取り込みでメンションの大小文字だけが異なる原文の印を外し、全文と仕分けを維持する', async () => {
  const item = originalPreview();
  const text = item.snapshot.text.replace('@Sample', '@sample') + ' More.';
  const snapshot = { ...item.snapshot, text, truncated: false };
  const saved = { accountId: 'me', tweetId: '301', folderIds: ['sample'], savedAt: 10, snapshot };
  seedBookmarks(installChromeMock(), [{ ...saved, snapshot: { ...snapshot, translated: true } }]);
  await collectorWorld().read();
  expect(await getBookmark('301')).toEqual(saved);
});

it.each(['different', 'short', 'unknown', 'translated', 'same'])('根拠が不足する場合は翻訳の印を残す (%s)', async (mode) => {
  const item = originalPreview();
  if (mode === 'short') item.snapshot.text = 'Hello';
  if (mode === 'unknown') delete item.originalPreview;
  if (mode === 'translated') item.snapshot.translated = true;
  let text = item.snapshot.text;
  if (mode !== 'same') text += ' 続き';
  if (mode === 'different') text = '翻訳された本文';
  const snapshot = { ...item.snapshot, text, translated: true as const, truncated: false };
  seedBookmarks(installChromeMock(), [{ accountId: 'me', tweetId: '301', folderIds: ['inbox'], savedAt: 10, snapshot }]);
  const result = await handleStorageOp('repairCollected', { accountId: 'me', items: [item] });
  expect(result).toEqual({ ok: true, value: [] });
  expect((await getBookmark('301'))?.snapshot.translated).toBe(true);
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

it.each(['image', 'original'])('個別ページで後から表示された翻訳文を補う (%s)', async (mode) => {
  resetAccount();
  setCurrentAccount({ id: mode, handle: mode, lastSeenAt: 0 });
  setAccountScope(mode);
  history.pushState(null, '', '/sample_author/status/301');
  const [post] = collectVisible();
  await setBookmarkFolders('301', [], { ...post.snapshot, text: '', translated: undefined, segments: undefined });
  document.querySelectorAll('.rating, .band').forEach((el) => el.remove());
  if (mode === 'image') {
    document.querySelector('.text-lead')!.remove();
    document.querySelector('article')!.insertAdjacentHTML('beforeend',
      '<a href="/sample_author/status/301/photo/1"><img src="https://pbs.twimg.com/media/sample.jpg"></a>');
  } else {
    document.querySelector('.text-lead')!.textContent = '表示切り替え前';
  }
  await updateFromStatusPage();
  await updateFromStatusPage();
  loadFixture('translated-engagement.html');
  await updateFromStatusPage();
  expect((await getBookmark('301'))?.snapshot.text).toBe(post.snapshot.text);
});
