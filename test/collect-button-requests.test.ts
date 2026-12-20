// 版: v67-b
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { resetAccount, setCurrentAccount } from '../src/content/account';
import { installChromeMock, installPanelMock } from './chrome-mock';
import { collectVisible, dropSavedCache, ensureCollectButton } from '../src/content/collect';
import * as storage from '../src/shared/storage';
import { createFolder, getBookmark, refreshFullText, setBookmarkFolders } from '../src/shared/storage';
import { collectorWorld } from './collector-helpers';

const article = (id: number, folded = false) =>
  `<article data-testid="tweet"><div data-testid="User-Name"><span>U${id}</span><a href="/sample_${id}/status/${id}">` +
  `<time datetime="2026-10-01T00:00:00Z"></time></a></div><div data-testid="tweetText">t${id}</div>` +
  `${folded ? '<span data-testid="tweet-text-show-more-link">さらに表示</span>' : ''}</article>`;
const snap = { text: 't', author: 'a', handle: '@a', media: [], url: 'u' };
const btn = () => document.querySelector<HTMLButtonElement>('.postshelf-collect')!;
let calls: ReturnType<typeof installPanelMock>;

beforeEach(() => {
  installChromeMock();
  calls = installPanelMock();
  dropSavedCache();
  resetAccount();
  setCurrentAccount({ id: 'me', handle: 'me', lastSeenAt: 0 });
  history.pushState({}, '', '/i/history');
  vi.useFakeTimers({ toFake: ['setTimeout'] });
});
afterEach(() => {
  document.querySelector('.postshelf-collect')?.remove();
  history.pushState({}, '', '/');
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const press = async () => {
  ensureCollectButton();
  await vi.advanceTimersByTimeAsync(10);
  btn().click();
  await vi.advanceTimersByTimeAsync(10);
};

it('たたまれたポストの ID で全文の取得を依頼する', async () => {
  document.body.innerHTML = article(1, true) + article(2);
  await press();
  expect(calls.messages).toContainEqual({ type: 'fetchFullText', accountId: 'me', ids: ['1'], kind: 'auto' });
});

const longPost = readFileSync(resolve('test/fixtures/tweet-engagement-long.html'), 'utf8');

it('旧版でボタンまで保存した投稿を再取り込みし、保存順と所属先を保ったまま全文に更新する', async () => {
  document.body.innerHTML = longPost;
  const folder = await createFolder({ name: '見本' });
  const text = document.querySelector('div[lang]')!.textContent!.trim();
  await setBookmarkFolders('321', [folder.id], { ...snap, text });
  const before = await getBookmark('321');
  await press();
  expect(calls.messages).toContainEqual({ type: 'fetchFullText', accountId: 'me', ids: ['321'], kind: 'auto' });
  expect(await refreshFullText('me', '321', { text: '続きのある投稿です。' })).toBe(true);
  expect(await getBookmark('321')).toMatchObject({
    savedAt: before!.savedAt,
    folderIds: [folder.id],
    snapshot: { text: '続きのある投稿です。', truncated: false },
  });
});

it('自動取り込みで既存分だけの画面でも全文取得の対象に戻す', async () => {
  document.body.innerHTML = longPost;
  await setBookmarkFolders('321', [], { ...snap, text: '続きのある投稿' });
  const world = collectorWorld();
  await world.read();
  expect(world.collector.takeTruncated().ids).toEqual(['321']);
  expect(world.collector.state?.imported).toBe(0);
});

it('新しい X の「さらに表示」を押さず、本文とリンクからボタンの文言を除いて全文を依頼する', async () => {
  document.body.innerHTML = longPost;
  const click = vi.spyOn(document.querySelector('button')!, 'click');
  const [post] = collectVisible();
  expect(post.snapshot.text).toBe('続きのある投稿');
  expect(post.snapshot.segments?.map((s) => s.v).join('')).toBe(post.snapshot.text);
  await press();
  expect(click).not.toHaveBeenCalled();
  expect(calls.messages).toContainEqual({ type: 'fetchFullText', accountId: 'me', ids: ['321'], kind: 'auto' });
});

it('本文の外のボタンは全文取得の対象にしない', () => {
  document.body.innerHTML = longPost;
  document.body.append(document.querySelector('button')!);
  expect(collectVisible()[0].snapshot.truncated).toBeUndefined();
});

it('新しく保存した各ポストについて画像のキャッシュを依頼する', async () => {
  document.body.innerHTML = article(1) + article(2);
  await press();
  expect(calls.messages).toContainEqual({ type: 'cacheImages', tweetId: '1', accountId: 'me' });
  expect(calls.messages).toContainEqual({ type: 'cacheImages', tweetId: '2', accountId: 'me' });
});

it('保存済みだったポストは依頼しない', async () => {
  document.body.innerHTML = article(1, true) + article(2, true);
  const f = await createFolder({ name: 'a' });
  await setBookmarkFolders('1', [f.id], snap);
  await press();
  expect(calls.messages).toContainEqual({ type: 'fetchFullText', accountId: 'me', ids: ['2'], kind: 'auto' });
  expect(calls.messages).not.toContainEqual({ type: 'cacheImages', tweetId: '1', accountId: 'me' });
});

it('既存分の補完が失敗しても新規保存したポストの全文取得とキャッシュ依頼は行う', async () => {
  document.body.innerHTML = article(1, true) + article(2, true);
  const f = await createFolder({ name: 'a' });
  await setBookmarkFolders('1', [f.id], snap);
  vi.spyOn(storage, 'repairCollected').mockRejectedValueOnce(new Error('repair failed'));
  await press();
  expect(calls.messages).toContainEqual({ type: 'fetchFullText', accountId: 'me', ids: ['2'], kind: 'auto' });
  expect(calls.messages).toContainEqual({ type: 'cacheImages', tweetId: '2', accountId: 'me' });
  expect(btn().textContent).not.toBe(chrome.i18n.getMessage('errorStorage'));
});

it('保存に失敗すると errorStorage を 3 秒だけ出して、依頼もしない', async () => {
  document.body.innerHTML = article(1, true);
  ensureCollectButton();
  await vi.advanceTimersByTimeAsync(10);
  vi.spyOn(chrome.storage.local, 'set').mockRejectedValue(new Error('quota'));
  btn().click();
  await vi.advanceTimersByTimeAsync(10);
  expect(btn().textContent).toBe(chrome.i18n.getMessage('errorStorage'));
  expect(calls.messages).toEqual([]);
  vi.restoreAllMocks();
  await vi.advanceTimersByTimeAsync(3100);
  expect(btn().textContent).toBe('未取り込み 1 件');
});
