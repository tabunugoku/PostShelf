import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { handleStorageOp } from '../src/background/storageOps';
import { collectVisible } from '../src/content/collect';
import type { Bookmark } from '../src/shared/models';
import * as storage from '../src/shared/storage';
import { getBookmark, getBookmarkOf, setAccountScope } from '../src/shared/storage';
import { installChromeMock } from './chrome-mock';
import { collectorWorld, loadFixture } from './collector-helpers';
import { seedBookmarks } from './stored-bookmarks';

afterEach(() => vi.restoreAllMocks());

function blank(tweetId: string): Bookmark {
  return {
    accountId: 'me', tweetId, savedAt: 100, folderIds: ['sample-folder'],
    snapshot: {
      text: '', author: '見本', handle: '@sample_author',
      url: 'https://x.com/sample_author/status/' + tweetId,
      media: ['https://pbs.twimg.com/media/sample.jpg'],
    },
  };
}

beforeEach(() => {
  setAccountScope('me');
  seedBookmarks(installChromeMock(), [
    blank('301'), blank('1234567890'), { ...blank('301'), accountId: 'other' },
  ]);
  loadFixture('tweet-engagement.html');
});

it('新規取り込みがなくても複数画面の空欄を補い、保存時の情報を保つ', async () => {
  const world = collectorWorld();
  await world.read();
  loadFixture('translated-engagement.html');
  await world.read();
  await world.flush();
  const saved = blank('1234567890');
  expect(await getBookmark(saved.tweetId)).toMatchObject({
    ...saved, snapshot: { ...saved.snapshot, text: '架空のポストです' },
  });
  expect((await getBookmark('301'))?.snapshot).toMatchObject({ text: '架空の#Sample 翻訳文', translated: true });
  expect((await getBookmarkOf('other', '301'))?.snapshot.text).toBe('');
  expect(world.collector.state).toMatchObject({ imported: 0, skipped: 2 });
});

it('一覧に遅れて本文が現れたときも待ち時間や二重計上なしに補う', async () => {
  const world = collectorWorld();
  const text = document.querySelector('span[id$="-text"]')!;
  text.textContent = '';
  await world.read();
  expect(await getBookmark('1234567890')).toEqual(blank('1234567890'));
  text.textContent = '遅れて表示された本文';
  await world.read();
  expect((await getBookmark('1234567890'))?.snapshot.text).toBe('遅れて表示された本文');
  expect(world.clock.sleeps).toEqual([]);
  expect(world.collector.state?.skipped).toBe(1);
});

it('折りたたまれた空欄は一覧の範囲だけ補い、裏タブ取得を依頼しない', async () => {
  document.querySelector('div[lang]')!.insertAdjacentHTML(
    'beforeend', '<button type="button" class="text-brand" lang="ja">さらに表示</button>',
  );
  const world = collectorWorld();
  await world.read();
  expect((await getBookmark('1234567890'))?.snapshot).toMatchObject({ text: '架空のポストです', truncated: true });
  expect(world.collector.takeTruncated()).toEqual({ ids: [], scan: false });
});

it('裏方での保存時にアーカイブ済みなら補完しない', async () => {
  const archived = { ...blank('1234567890'), archived: true as const };
  seedBookmarks(installChromeMock(), [archived]);
  const result = await handleStorageOp('repairCollected', { accountId: 'me', items: collectVisible() });
  expect(result).toEqual({ ok: true, value: [] });
  expect(await getBookmark(archived.tweetId)).toEqual(archived);
});

it('本文が空のまま画面に残る保存済みポストは再補完を反復せず、本文が出た回だけ補う', async () => {
  const repair = vi.spyOn(storage, 'repairCollected');
  const world = collectorWorld();
  const text = document.querySelector('span[id$="-text"]')!;
  text.textContent = '';
  await world.read();
  await world.read();
  expect(repair).toHaveBeenCalledTimes(1);
  text.textContent = '遅れて表示された本文';
  await world.read();
  expect(repair).toHaveBeenCalledTimes(2);
  expect((await getBookmark('1234567890'))?.snapshot.text).toBe('遅れて表示された本文');
});

it('再取り込みの補完が失敗しても自動取り込みを停止させず新規ポストを保存できる', async () => {
  vi.spyOn(storage, 'repairCollected').mockRejectedValueOnce(new Error('temporary repair failure'));
  const world = collectorWorld();
  const extra = document.querySelector('article')!.cloneNode(true) as HTMLElement;
  extra.querySelector('a[id$="-time"]')!.setAttribute('href', '/sample_author/status/999');
  document.body.append(extra);
  await world.read();
  await world.flush();
  expect(world.collector.state).toMatchObject({ status: 'running', imported: 1, skipped: 1 });
  expect((await getBookmark('999'))?.snapshot.text).toBe('架空のポストです');
});
