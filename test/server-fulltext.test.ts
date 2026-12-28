import { afterEach, expect, it, vi } from 'vitest';
import type { FullTextDeps, FullTextItem } from '../src/background/fulltext';
import { browserWrites } from '../src/shared/libraryAccess';
import { handleCollect } from '../server/chrome/collectWorker';

const state = vi.hoisted(() => ({} as { deps: FullTextDeps }));
let binding = 'a';
const queue: FullTextItem[] = [];
const pending: { conflict: boolean; input: { tweetId: string } }[] = [];
const skipped: string[] = [];
const sync = vi.fn(async () => ({
  skipped,
  pending,
  page: { writes: browserWrites, scopes: ['save'], handle: 'sample_' + binding }, offline: true,
}));
const saved = vi.fn(async () => ({
  snapshot: {
    author: '見本', handle: '@sample_post', media: [], text: '短文', truncated: true,
    createdAt: 'legacy', quote: { url: 'https://x.com/sample_quote/status/2?s=20' },
  },
  version: { generation: 'one', revision: 1 },
}));

vi.mock('../server/chrome/session', () => ({
  current: async () => binding,
  registrationBinding: (value: string) => value,
  connection: () => ({ saved, sync }),
}));
vi.mock('../src/shared/settings', () => ({
  getSettings: async () => ({ autoCollect: { enabled: true } }),
  getFullTextTries: async () => ({ 'a:100': Date.now() }),
}));
vi.mock('../src/background/fulltext', () => ({
  AUTO_CAP: 30,
  MANUAL_CAP: 50,
  RETRY_MS: 3600000,
  defaultDeps: () => ({}),
  FullTextQueue: class {
    constructor(value: FullTextDeps) { state.deps = value; }
    async enqueue(items: FullTextItem[]) { queue.push(...items); }
  },
}));

async function enqueue(account: string) {
  binding = account;
  vi.stubGlobal('chrome', { runtime: { id: 'test' } });
  const sender = { id: 'test', frameId: 0, url: 'https://x.com/i/bookmarks', tab: {} as chrome.tabs.Tab };
  const message = { type: 'serverCollect', binding, handle: 'sample_' + binding, full: ['100'] };
  expect(await new Promise(resolve => handleCollect(message, sender, resolve))).toEqual({ ok: true });
}

afterEach(() => {
  pending.length = 0;
  skipped.length = 0;
  queue.length = 0;
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

it('表示分の手動取り込みでは全文取得済みの投稿を30件の枠に含めない', async () => {
  binding = 'a';
  vi.stubGlobal('chrome', { runtime: { id: 'test' } });
  const sender = { id: 'test', frameId: 0, url: 'https://x.com/i/history', tab: {} as chrome.tabs.Tab };
  const full = Array.from({ length: 32 }, (_, i) => String(100 + i));
  const message = { type: 'serverCollect', binding, handle: 'sample_a', full, manual: true };
  const first = await saved();
  saved.mockResolvedValueOnce({ ...first, snapshot: { ...first.snapshot, truncated: false } });
  expect(await new Promise(resolve => handleCollect(message, sender, resolve))).toEqual({ ok: true });
  expect(queue.map(item => item.tweetId)).toEqual(full.slice(1, 31));
});

it('パネルの保存が依頼した一件をバックグラウンドの取得待ちに加える', async () => {
  binding = 'a';
  const getURL = (file: string) => 'chrome-extension://test/' + file;
  vi.stubGlobal('chrome', { runtime: { id: 'test', getURL } });
  const sender = { id: 'test', url: getURL('sidepanel.html') };
  const message = { type: 'serverFullText', binding, handle: 'sample_a', saved: '100' };
  expect(await new Promise(resolve => handleCollect(message, sender, resolve))).toEqual({ ok: true });
  expect(queue).toEqual([{ accountId: binding, tweetId: '100' }]);
});

it('手動の全文取得は管理画面からのみ受け、登録を照合して50件で切る', async () => {
  binding = 'a';
  const getURL = (file: string) => 'chrome-extension://test/' + file;
  vi.stubGlobal('chrome', { runtime: { id: 'test', getURL } });
  const full = Array.from({ length: 51 }, (_, i) => String(100 + i));
  const message = { type: 'serverFullText', binding, handle: 'sample_a', full };
  const sender = { id: 'test', frameId: 0, url: 'https://x.com/i/bookmarks', tab: {} as chrome.tabs.Tab };
  expect(handleCollect(message, sender, vi.fn())).toBeUndefined();
  sender.url = getURL('manager.html#inbox');
  expect(await new Promise(resolve => handleCollect({ ...message, binding: 'old' }, sender, resolve))).toEqual({
    ok: false,
  });
  expect(queue).toHaveLength(0);
  expect(await new Promise(resolve => handleCollect(message, sender, resolve))).toEqual({ ok: true });
  expect(queue.map(item => item.tweetId)).toEqual(full.slice(1));
});

it('日時の基準行だけに競合がある場合は新規分の取り込みが成功する', async () => {
  binding = 'a';
  vi.stubGlobal('chrome', { runtime: { id: 'test' } });
  const sender = { id: 'test', frameId: 0, url: 'https://x.com/i/bookmarks', tab: {} as chrome.tabs.Tab };
  const handle = 'sample_a';
  const posts = [{ handle, tweetId: '100' }, { handle, tweetId: '200', snapshot: { text: '見本' } }];
  const message = { type: 'serverCollect', binding, handle, posts, startedAt: 9000 };
  const send = () => new Promise(resolve => handleCollect(message, sender, resolve));
  pending.push({ conflict: true, input: { tweetId: '100' } });
  expect(await send()).toEqual({ ok: true });
  pending.push({ conflict: true, input: { tweetId: '200' } });
  expect(await send()).toEqual({ ok: false });
  posts.push({ handle, tweetId: '300', snapshot: { text: '新規' } });
  skipped.push('100', '200');
  expect(await send()).toEqual({ ok: true, skipped: ['200'] });
});

it('切替前の要求だけを飛ばし、次の登録の同じ投稿を取得する', async () => {
  await enqueue('a');
  await enqueue('b');
  expect(await state.deps.isCurrent!(queue[0])).toBe(false);
  expect(await state.deps.isCurrent!(queue[1])).toBe(true);
  expect(await state.deps.lookup(queue[0])).toBeUndefined();
  expect(await state.deps.lookup(queue[1])).toBeDefined();
  expect(saved).toHaveBeenCalledTimes(1);
});

it('保存済みの古い日時や引用を再送せず、切断時も全文と補完情報を一緒に渡す', async () => {
  await enqueue('a');
  const [item] = queue;
  await state.deps.lookup(item);
  const fill = { author: '見本', handle: '@sample_post', media: [], hasLink: true };
  await state.deps.refreshWithFill!(item, { ok: true, text: '全文', translated: true, fill });
  expect(sync).toHaveBeenCalledTimes(3);
  expect(sync).toHaveBeenLastCalledWith(expect.anything(), { add: expect.objectContaining({
    kind: 'enrich', input: { handle: 'sample_a', tweetId: '100', snapshot: { ...fill, text: '全文', translated: true } },
  }) });
});
