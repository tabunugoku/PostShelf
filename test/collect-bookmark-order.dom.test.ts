import { beforeEach, expect, it } from 'vitest';
import { handleStorageOp } from '../src/background/storageOps';
import { collectVisible } from '../src/content/collect';
import type { Bookmark } from '../src/shared/models';
import { COLLECT_BATCH_SIZE } from '../src/shared/ordering';
import { queryBookmarks } from '../src/shared/query';
import { addCollected, listBookmarks, setAccountScope } from '../src/shared/storage';
import { installChromeMock } from './chrome-mock';
import { collectorWorld, loadFixture } from './collector-helpers';
import { seedBookmarks } from './stored-bookmarks';

const ids = ['101', '102', '103', '104', '105', '106'];
const previous: Bookmark[] = ids.map((tweetId, i) => ({
  tweetId, accountId: 'me', folderIds: ['inbox'], savedAt: i === 5 ? 900 : 500 - i,
  snapshot: { text: '保存した本文', author: '見本', handle: '@sample', media: [], url: 'https://x.com/sample/status/' + tweetId },
}));

async function savedOrder() {
  return queryBookmarks(await listBookmarks(), { folderId: 'all', search: '', sort: 'savedDesc' });
}

async function collect() {
  const world = collectorWorld();
  await world.read();
  await world.flush();
  return world.collector.state;
}

beforeEach(() => {
  setAccountScope('me');
  loadFixture('bookmark-order.html');
});

it('先頭が新規でも直後の未分類の逆転を補正する', async () => {
  seedBookmarks(installChromeMock(), previous.slice(1));
  expect((await collect())?.imported).toBe(1);
  expect((await savedOrder()).map((b) => b.tweetId)).toEqual(ids);
});

it('先頭の新規分を既存の補正件数に含めない', async () => {
  const old = Array.from({ length: COLLECT_BATCH_SIZE }, (_, i) => ({
    ...previous[0], tweetId: String(200 + i), savedAt: 100 + i,
  }));
  seedBookmarks(installChromeMock(), old);
  const items = [previous[0], ...old].map(({ tweetId, snapshot }, listIndex) => ({ tweetId, snapshot, listIndex }));
  await addCollected(items, 1000);
  expect((await savedOrder()).map((b) => b.tweetId)).toEqual(items.map((item) => item.tweetId));
});

it('保存済みの行が DOM で先に出ても、新しい 5 件を X の先頭順で保存する', async () => {
  seedBookmarks(installChromeMock(), [previous[5]]);
  expect((await collect())?.imported).toBe(5);
  expect((await savedOrder()).map((b) => b.tweetId)).toEqual(ids);
});

it('保存済みだけの再取り込みで先頭の逆転を直し、次回は保存日時を動かさない', async () => {
  seedBookmarks(installChromeMock(), previous);
  expect((await collect())?.imported).toBe(0);
  const repaired = await savedOrder();
  expect(repaired.map((b) => b.tweetId)).toEqual(ids);
  expect(repaired[5]).toEqual(previous[5]);
  expect(repaired.map((b) => b.snapshot)).toEqual(previous.map((b) => b.snapshot));
  await collect();
  expect(await savedOrder()).toEqual(repaired);
});

it('先頭行の投稿 ID が一致しなければ保存日時を補正しない', async () => {
  seedBookmarks(installChromeMock(), previous);
  document.querySelector('[data-index="0"]')!.setAttribute('data-key', 'tweet-999');
  await collect();
  expect(await listBookmarks()).toEqual(expect.arrayContaining(previous));
});

it('一覧位置が飛んだ場合は欠けた行の先を基準にしない', async () => {
  seedBookmarks(installChromeMock(), previous);
  document.querySelector('[data-index="4"]')!.remove();
  await collect();
  expect(await listBookmarks()).toEqual(expect.arrayContaining(previous));
});

it('アーカイブ済みの行を基準にして未分類の日時を変更しない', async () => {
  const saved = [...previous.slice(0, 5), { ...previous[5], archived: true, folderIds: [] }];
  seedBookmarks(installChromeMock(), saved);
  await collect();
  expect(await listBookmarks()).toEqual(expect.arrayContaining(saved));
});

it('裏方で並びを補正しても仕分け済みの保存日時は変えない', async () => {
  const sorted = { ...previous[0], folderIds: ['sample-folder'] };
  seedBookmarks(installChromeMock(), [sorted, ...previous.slice(1)]);
  const items = ids.map((tweetId, listIndex) => ({ tweetId, listIndex }));
  const result = await handleStorageOp('addCollected', { accountId: 'me', items, startedAt: 1000 });
  expect(result).toEqual({ ok: true, value: 0 });
  expect((await savedOrder()).find((b) => b.tweetId === sorted.tweetId)).toEqual(sorted);
  expect((await savedOrder())[0].tweetId).toBe('102');
});

it('手動取り込みでも仮想リストの一覧位置で整列し、先頭順を保って保存する', async () => {
  seedBookmarks(installChromeMock(), [previous[5]]);
  const items = collectVisible(document, true);
  expect(items.map((item) => item.tweetId)).toEqual(ids);
  expect(await addCollected(items, 1000, 'me')).toBe(5);
  expect((await savedOrder()).map((b) => b.tweetId)).toEqual(ids);
});

it('手動取り込みでは既存の未分類の保存日時を補正しない', async () => {
  seedBookmarks(installChromeMock(), previous);
  const before = await savedOrder();
  await addCollected(collectVisible(document, true), 1000, 'me');
  expect(await savedOrder()).toEqual(before);
});
