// 版: v87
// 全文の取得のワーカーが要らない記録を読まないこと、起動時の掃除、アクティブタブの監視の絞り込みを確かめる
import { beforeEach, expect, it, vi } from 'vitest';
import { installChromeMock, sessionDataOf } from './chrome-mock';
import { FullTextQueue, RETRY_MS, cleanupAtStartup, defaultDeps, type FullTextDeps } from '../src/background/fulltext';
import { watchActivePost, type ActivePost } from '../src/shared/activeTab';
import { getFullTextRun } from '../src/shared/settings';
import type { Bookmark } from '../src/shared/models';

beforeEach(() => {
  installChromeMock();
});

const truncated = (tweetId: string): Bookmark => ({
  accountId: 'me',
  tweetId,
  savedAt: 1,
  folderIds: ['inbox'],
  snapshot: {
    text: '架空の短い本文',
    author: 'Sample User',
    handle: '@sample_user',
    media: [],
    url: `https://x.com/sample_user/status/${tweetId}`,
    truncated: true,
  },
});

/** 時計を進めるだけの sleep と、試した記録の読み出しの回数を持つ偽の依存 */
function fake(stored: Record<string, Bookmark>, tries: Record<string, number> = {}) {
  const w = { t: 10 * RETRY_MS, tries: 0, opened: [] as string[] };
  let next = 1;
  const d: FullTextDeps = {
    ...defaultDeps(),
    now: () => w.t,
    sleep: async (ms) => {
      w.t += ms;
    },
    random: () => 0.5,
    openTab: async (url) => {
      w.opened.push(url);
      return next++;
    },
    closeTab: async () => {},
    ask: async (_tab, id) => ({ ok: true, text: `架空の全文 ${id}` }),
    enabled: async () => true,
    plan: async () => ({ gapMinMs: 4000, gapMaxMs: 8000, tabs: 1 }),
    collectActive: async () => false,
    lookup: async (it) => stored[it.tweetId],
    refresh: async () => true,
    fill: async () => 0,
    tries: async () => {
      w.tries++;
      return tries;
    },
    recordTry: async () => {},
    saveRun: async () => {},
    setTab: async () => {},
  };
  return { w, d };
}

it('保存されていないポストと手動の依頼では、試した記録を読まない', async () => {
  const { w, d } = fake({ '2': truncated('2') });
  await new FullTextQueue(d).enqueue([{ accountId: 'me', tweetId: '1' }], 'save');
  expect(w.tries).toBe(0);
  await new FullTextQueue(d).enqueue([{ accountId: 'me', tweetId: '2' }], 'manual');
  expect(w.tries).toBe(0);
  expect(w.opened).toEqual(['https://x.com/sample_user/status/2']);
});

it('自動の依頼では試した記録を読み、1 時間以内に試したポストは開かない', async () => {
  const { w, d } = fake({ '1': truncated('1') }, { 'me:1': 10 * RETRY_MS - 1000 });
  const queue = new FullTextQueue(d);
  await queue.enqueue([{ accountId: 'me', tweetId: '1' }], 'auto');
  expect(w.tries).toBe(1);
  expect(w.opened).toEqual([]);
  expect(queue.state.skipped).toBe(1);
});

it('試した記録を読む間に手動の依頼になったポストは、1 時間以内に試していても開く', async () => {
  const { w, d } = fake({ '1': truncated('1') }, { 'me:1': 10 * RETRY_MS - 1000 });
  let release!: () => void;
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  const readTries = d.tries;
  let reading = false;
  d.tries = async () => {
    reading = true;
    await held;
    return readTries();
  };
  const queue = new FullTextQueue(d);
  const auto = queue.enqueue([{ accountId: 'me', tweetId: '1' }], 'auto');
  await vi.waitFor(() => expect(reading).toBe(true));
  // 記録の読み出しを待っている間に「いま取得する」で同じポストを頼む
  const manual = queue.enqueue([{ accountId: 'me', tweetId: '1' }], 'manual');
  await new Promise((resolve) => setTimeout(resolve, 0));
  release();
  await Promise.all([auto, manual]);
  expect(w.opened).toEqual(['https://x.com/sample_user/status/1']);
});

it('起動時の掃除は、タブの記録と実行の記録を並べて読む', async () => {
  sessionDataOf().fullTextTab = [57];
  await chrome.storage.local.set({ fullTextRun: { running: true, kind: 'save', total: 1, done: 0, failed: 0 } });
  let releaseSession!: () => void;
  const held = new Promise<void>((resolve) => {
    releaseSession = resolve;
  });
  const session = chrome.storage.session as unknown as { get: (key: unknown) => Promise<Record<string, unknown>> };
  const sessionGet = session.get.bind(session);
  // 最初の読み出し (タブの記録) だけを止める
  vi.spyOn(session, 'get').mockImplementationOnce(async (key) => {
    await held;
    return sessionGet(key);
  });
  const localGet = vi.spyOn(chrome.storage.local, 'get');
  const closed: number[] = [];
  const cleanup = cleanupAtStartup({ ...defaultDeps(), closeTab: async (id) => void closed.push(id) });
  // タブの記録の読み出しを待っている間に、実行の記録も読み始めている
  await vi.waitFor(() => expect(localGet).toHaveBeenCalledWith('fullTextRun'));
  releaseSession();
  await cleanup;
  expect(closed).toEqual([57]);
  expect((await getFullTextRun())?.running).toBe(false);
});

/** chrome.tabs の模擬。onUpdated のリスナーに、実際の Chrome と同じ引数を渡せる */
function tabs(url: string) {
  const state = { url, queries: 0 };
  const updated: ((...args: unknown[]) => void)[] = [];
  (globalThis as any).chrome.tabs = {
    query: async () => {
      state.queries++;
      return [{ id: 5, active: true, url: state.url }];
    },
    onActivated: { addListener: () => {}, removeListener: () => {} },
    onUpdated: {
      addListener: (f: (...args: unknown[]) => void) => updated.push(f),
      removeListener: (f: (...args: unknown[]) => void) => updated.splice(updated.indexOf(f), 1),
    },
  };
  const fire = async (...args: unknown[]) => {
    for (const f of updated) f(...args);
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
  };
  return { state, fire };
}

it('アクティブタブの監視は、URL と読み込み完了以外の変化や裏のタブの変化では問い合わせない', async () => {
  const { state, fire } = tabs('https://x.com/sample_user/status/1');
  const seen: (ActivePost | null)[] = [];
  const stop = watchActivePost((p) => seen.push(p));
  await vi.waitFor(() => expect(seen).toHaveLength(1));
  await fire(5, { favIconUrl: 'https://x.com/favicon.ico' }, { active: true });
  await fire(5, { audible: true }, { active: true });
  await fire(5, { status: 'loading' }, { active: true });
  await fire(9, { url: 'https://x.com/sample_user/status/2' }, { active: false });
  expect(state.queries).toBe(1);
  await fire(5, { status: 'complete' }, { active: true });
  expect(state.queries).toBe(2);
  stop();
});

it('アクティブタブの監視は、同じタブの同じポストを続けて通知しない', async () => {
  const { state, fire } = tabs('https://x.com/sample_user/status/1');
  const seen: (ActivePost | null)[] = [];
  const stop = watchActivePost((p) => seen.push(p));
  await vi.waitFor(() => expect(seen).toHaveLength(1));
  await fire(5, { url: 'https://x.com/sample_user/status/1?s=20' }, { active: true });
  expect(seen).toEqual([{ tabId: 5, tweetId: '1' }]);
  state.url = 'https://x.com/sample_user/status/2';
  await fire(5, { url: state.url }, { active: true });
  state.url = 'https://x.com/home';
  await fire(5, { url: state.url }, { active: true });
  await fire(5, { status: 'complete' }, { active: true });
  expect(seen).toEqual([{ tabId: 5, tweetId: '1' }, { tabId: 5, tweetId: '2' }, null]);
  stop();
});
