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
vi.mock('../src/shared/settings', () => ({ getSettings: async () => ({ autoCollect: { enabled: true } }) }));
vi.mock('../src/background/fulltext', () => ({
  AUTO_CAP: 30,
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
