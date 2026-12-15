import { beforeEach, describe, expect, it, vi } from 'vitest';
import { installChromeMock, sessionDataOf } from './chrome-mock';
import { cleanupAtStartup, defaultDeps, FullTextQueue, type FullTextDeps } from '../src/background/fulltext';
import { clearFullTextTries, getFullTextTries, recordFullTextTry } from '../src/shared/settings';

function makeHarness(overrides: Partial<FullTextDeps> = {}) {
  let now = 10_000;
  let nextId = 1;
  const opened: string[] = [];
  const closed: number[] = [];
  const sleeps: number[] = [];
  const deps: FullTextDeps = {
    now: () => now,
    sleep: async (ms) => {
      sleeps.push(ms);
      now += ms;
    },
    random: () => 0,
    openTab: async (url) => {
      opened.push(url);
      return nextId++;
    },
    closeTab: async (id) => {
      closed.push(id);
    },
    ask: async () => ({ ok: true, text: 'full text' }),
    enabled: async () => true,
    plan: async () => ({ gapMinMs: 0, gapMaxMs: 0, tabs: 1 }),
    collectActive: async () => false,
    lookup: async (it) => ({
      tweetId: it.tweetId,
      accountId: it.accountId,
      folderIds: [],
      savedAt: 1,
      snapshot: { text: 'short', author: 'A', handle: '@a', media: [], url: `https://x.com/a/status/${it.tweetId}`, truncated: true },
    }),
    isFull: async () => false,
    refresh: async () => true,
    fill: async () => 0,
    tries: async () => ({}),
    recordTry: async () => {},
    saveRun: async () => {},
    setTab: async () => {},
    ...overrides,
  };
  return { deps, opened, closed, sleeps };
}

describe('fulltext hardening', () => {
  beforeEach(() => {
    installChromeMock('ja');
  });

  it('stops opening tabs when fullText is disabled while the queue is running', async () => {
    let on = true;
    const h = makeHarness({
      enabled: async () => on,
      ask: async () => {
        on = false;
        return { ok: true, text: 'first full' };
      },
    });
    const q = new FullTextQueue(h.deps);
    await q.enqueue([
      { accountId: 'me', tweetId: '1' },
      { accountId: 'me', tweetId: '2' },
    ], 'manual');
    expect(h.opened).toEqual(['https://x.com/a/status/1']);
    expect(q.state.done).toBe(1);
    expect(q.state.stopReason).toBe('user');
  });

  it('does not close a tab that the user activated or navigated away from', async () => {
    const tabStates = new Map<number, { active?: boolean; url?: string }>([
      [1, { active: true, url: 'https://x.com/a/status/1' }],
      [2, { active: false, url: 'https://x.com/home' }],
    ]);
    const h = makeHarness({
      getTab: async (id) => tabStates.get(id) ?? null,
    });
    const q = new FullTextQueue(h.deps);
    await q.enqueue([
      { accountId: 'me', tweetId: '1' },
      { accountId: 'me', tweetId: '2' },
    ], 'manual');
    expect(h.opened).toHaveLength(2);
    expect(h.closed).toEqual([]);
  });

  it('cleanupAtStartup skips active, non-post, or unknown-URL tabs and closes only owned post tabs', async () => {
    sessionDataOf().fullTextTab = [10, 11, 12, 13];
    const closed: number[] = [];
    const tabStates = new Map<number, { active?: boolean; url?: string }>([
      [10, { active: false, url: 'https://x.com/a/status/10' }],
      [11, { active: true, url: 'https://x.com/a/status/11' }],
      [12, { active: false, url: 'https://x.com/home' }],
      [13, { active: false }], // host_permissions 外 (x.com 以外) へ遷移したタブは url が undefined
    ]);
    await cleanupAtStartup({
      ...defaultDeps(),
      getTab: async (id) => tabStates.get(id) ?? null,
      closeTab: async (id) => {
        closed.push(id);
      },
    });
    expect(closed).toEqual([10]);
    expect(sessionDataOf().fullTextTab).toEqual([]);
  });

  it('fails fast without waiting 15s when the user manually closes the background tab', async () => {
    const h = makeHarness({
      ask: async () => {
        throw new Error('No tab with id: 1.');
      },
      getTab: async () => null,
    });
    const q = new FullTextQueue(h.deps);
    await q.enqueue([{ accountId: 'me', tweetId: '1' }], 'manual');
    expect(q.state.failed).toBe(1);
    expect(h.sleeps.reduce((a, b) => a + b, 0)).toBe(0);
    expect(h.closed).toEqual([]);
  });

  it('counts as ok and resets consecutive failures when content script already refreshed the post', async () => {
    const refreshedByTab = new Set<string>();
    const h = makeHarness({
      ask: async (_tab, id) => {
        if (id === '3') {
          refreshedByTab.add(id);
          return { ok: true, text: 'already refreshed' };
        }
        throw new Error('No tab with id: 1.');
      },
      refresh: async () => false,
      isFull: async (it) => refreshedByTab.has(it.tweetId),
      lookup: async (it) => (refreshedByTab.has(it.tweetId) ? undefined : {
        tweetId: it.tweetId,
        accountId: it.accountId,
        folderIds: [],
        savedAt: 1,
        snapshot: { text: 's', author: 'A', handle: '@a', media: [], url: `https://x.com/a/status/${it.tweetId}`, truncated: true },
      }),
    });
    const q = new FullTextQueue(h.deps);
    // 1, 2 が失敗 (連続 2) → 3 が isFull で成功 (連続 0 へリセット) → 4, 5 が失敗 (連続 2、3 に達しないので止まらない)
    await q.enqueue([
      { accountId: 'me', tweetId: '1' },
      { accountId: 'me', tweetId: '2' },
      { accountId: 'me', tweetId: '3' },
      { accountId: 'me', tweetId: '4' },
      { accountId: 'me', tweetId: '5' },
    ], 'manual');
    expect(q.state.done).toBe(1);
    expect(q.state.failed).toBe(4);
    expect(q.state.skipped).toBe(0);
    expect(q.state.stopReason).toBeUndefined();
  });

  it('opens background tabs at the end of the current window when chrome.tabs.query is available', async () => {
    const create = vi.fn(async () => ({ id: 99 }));
    const query = vi.fn(async () => [{ id: 1 }, { id: 2 }, { id: 3 }]);
    (globalThis as any).chrome.tabs = { create, query, remove: vi.fn(), sendMessage: vi.fn() };
    const d = defaultDeps();
    expect(await d.openTab('https://x.com/a/status/1')).toBe(99);
    expect(create).toHaveBeenCalledWith({ url: 'https://x.com/a/status/1', active: false, index: 3 });
  });

  it('reuses a single slot tab via navigateTab and closes it once at the end', async () => {
    const navigated: { id: number; url: string }[] = [];
    const h = makeHarness({
      navigateTab: async (id, url) => {
        navigated.push({ id, url });
        return true;
      },
    });
    const q = new FullTextQueue(h.deps);
    await q.enqueue([
      { accountId: 'me', tweetId: '1' },
      { accountId: 'me', tweetId: '2' },
      { accountId: 'me', tweetId: '3' },
    ], 'manual');
    expect(h.opened).toEqual(['https://x.com/a/status/1']);
    expect(navigated).toEqual([
      { id: 1, url: 'https://x.com/a/status/2' },
      { id: 1, url: 'https://x.com/a/status/3' },
    ]);
    expect(h.closed).toEqual([1]);
    expect(q.state.done).toBe(3);
  });

  it('relinquishes a reused tab if the user activates it between items and opens a fresh tab', async () => {
    const navigated: { id: number; url: string }[] = [];
    let activated = false;
    const h = makeHarness({
      navigateTab: async (id, url) => {
        navigated.push({ id, url });
        return true;
      },
      getTab: async (id) => (id === 1 && activated
        ? { active: true, url: 'https://x.com/a/status/1' }
        : { active: false, url: `https://x.com/a/status/${id}` }),
      ask: async (_tab, id) => {
        if (id === '1') activated = true;
        return { ok: true, text: `full ${id}` };
      },
    });
    const q = new FullTextQueue(h.deps);
    await q.enqueue([
      { accountId: 'me', tweetId: '1' },
      { accountId: 'me', tweetId: '2' },
    ], 'manual');
    expect(navigated).toEqual([]);
    expect(h.opened).toEqual(['https://x.com/a/status/1', 'https://x.com/a/status/2']);
    expect(h.closed).toEqual([2]);
  });

  it('uses shorter CONNECT_POLL_MS on connection errors while keeping post-completion cooldown', async () => {
    let attempts = 0;
    const h = makeHarness({
      plan: async () => ({ gapMinMs: 2000, gapMaxMs: 2000, tabs: 1 }),
      ask: async (_tab, id) => {
        attempts++;
        if (id === '1' && attempts === 1) throw new Error('Receiving end does not exist.');
        if (id === '1') await h.deps.sleep(1500);
        return { ok: true, text: `full ${id}` };
      },
    });
    const q = new FullTextQueue(h.deps);
    await q.enqueue([
      { accountId: 'me', tweetId: '1' },
      { accountId: 'me', tweetId: '2' },
    ], 'manual');
    // 1 件目: 接続リトライ 200ms + 読み込み 1500ms、その後完了起点の cooldown 2000ms を守る
    expect(h.sleeps).toEqual([200, 1500, 2000]);
  });

  it('does not reuse or close a tab navigated to a different post or an unknown non-X URL', async () => {
    const navigated: { id: number; url: string }[] = [];
    const tabStates = new Map<number, { active?: boolean; url?: string }>([
      [1, { active: false, url: 'https://x.com/other/status/999' }],
      [2, { active: false }], // 非 X ページ (url: undefined)
    ]);
    const h = makeHarness({
      navigateTab: async (id, url) => {
        navigated.push({ id, url });
        return true;
      },
      getTab: async (id) => tabStates.get(id) ?? null,
    });
    const q = new FullTextQueue(h.deps);
    await q.enqueue([
      { accountId: 'me', tweetId: '1' },
      { accountId: 'me', tweetId: '2' },
    ], 'manual');
    expect(navigated).toEqual([]);
    expect(h.opened).toEqual(['https://x.com/a/status/1', 'https://x.com/a/status/2']);
    expect(h.closed).toEqual([]);
  });

  it('does not navigate or open a tab if stop() arrives while checking tab ownership', async () => {
    const navigated: { id: number; url: string }[] = [];
    let releaseGetTab!: (info: { active: boolean; url: string }) => void;
    let getTabCalls = 0;
    let queue!: FullTextQueue;
    const h = makeHarness({
      navigateTab: async (id, url) => {
        navigated.push({ id, url });
        return true;
      },
      getTab: async (id) => {
        getTabCalls++;
        if (getTabCalls === 1) {
          return new Promise((resolve) => {
            releaseGetTab = resolve;
            void queue.stop('user');
          });
        }
        return { active: false, url: `https://x.com/a/status/${id}` };
      },
    });
    queue = new FullTextQueue(h.deps);
    const run = queue.enqueue([
      { accountId: 'me', tweetId: '1' },
      { accountId: 'me', tweetId: '2' },
    ], 'manual');
    await new Promise((r) => setTimeout(r, 10));
    releaseGetTab({ active: false, url: 'https://x.com/a/status/1' });
    await run;
    expect(navigated).toEqual([]);
    expect(h.opened).toEqual(['https://x.com/a/status/1']);
    expect(queue.state.stopReason).toBe('user');
  });

  it('closes the reused tab cleanly if stop() arrives while navigateTab is in flight with new pendingUrl', async () => {
    let releaseNav!: (ok: boolean) => void;
    let tabState: { active: boolean; url: string; pendingUrl?: string } = {
      active: false,
      url: 'https://x.com/a/status/1',
    };
    let queue!: FullTextQueue;
    const h = makeHarness({
      navigateTab: async (_id, url) => {
        tabState = { active: false, url: 'https://x.com/a/status/1', pendingUrl: url };
        return new Promise<boolean>((resolve) => {
          releaseNav = resolve;
          void queue.stop('user');
        });
      },
      getTab: async () => tabState,
    });
    queue = new FullTextQueue(h.deps);
    const run = queue.enqueue([
      { accountId: 'me', tweetId: '1' },
      { accountId: 'me', tweetId: '2' },
    ], 'manual');
    await new Promise((r) => setTimeout(r, 10));
    releaseNav(true);
    await run;
    expect(h.closed).toEqual([1]);
    expect(queue.state.stopReason).toBe('user');
  });

  it('keeps waiting while a newly created tab is still loading with undefined url, and accepts /i/web/status/ URLs', async () => {
    let calls = 0;
    const h = makeHarness({
      lookup: async (it) => ({
        tweetId: it.tweetId,
        accountId: it.accountId,
        folderIds: [],
        savedAt: 1,
        snapshot: { text: 's', author: 'A', handle: '@a', media: [], url: `https://x.com/i/web/status/${it.tweetId}`, truncated: true },
      }),
      ask: async () => {
        calls++;
        if (calls === 1) throw new Error('Receiving end does not exist.');
        return { ok: true, text: 'full text from i/web' };
      },
      getTab: async () => (calls === 1
        ? { active: false, status: 'loading' }
        : { active: false, status: 'complete', url: 'https://x.com/i/web/status/1' }),
    });
    const q = new FullTextQueue(h.deps);
    await q.enqueue([{ accountId: 'me', tweetId: '1' }], 'auto');
    expect(q.state.done).toBe(1);
    expect(q.state.failed).toBe(0);
    expect(h.closed).toEqual([1]);
  });

  it('does not falsely fail a reused tab while tab.url still briefly shows the previous tweetId before commit', async () => {
    let secondAskCalls = 0;
    const h = makeHarness({
      navigateTab: async () => true,
      ask: async (_tab, id) => {
        if (id === '1') return { ok: true, text: 'full 1' };
        secondAskCalls++;
        if (secondAskCalls === 1) throw new Error('The message port closed before a response was received.');
        return { ok: true, text: 'full 2' };
      },
      getTab: async () => {
        // 2 件目への navigateTab 直後は、Chrome の tab.url がまだ旧ポスト (1) のままの瞬間がある
        if (secondAskCalls <= 1) return { active: false, status: 'loading', url: 'https://x.com/a/status/1' };
        return { active: false, status: 'complete', url: 'https://x.com/a/status/2' };
      },
    });
    const q = new FullTextQueue(h.deps);
    await q.enqueue([
      { accountId: 'me', tweetId: '1' },
      { accountId: 'me', tweetId: '2' },
    ], 'manual');
    expect(q.state.done).toBe(2);
    expect(q.state.failed).toBe(0);
    expect(h.opened).toEqual(['https://x.com/a/status/1']);
    expect(h.closed).toEqual([1]);
  });

  it('permanently relinquishes ownership once activation is detected, never closing even if deactivated later', async () => {
    let getCalls = 0;
    const h = makeHarness({
      ask: async () => ({ ok: false, reason: 'wait' }),
      getTab: async () => {
        getCalls++;
        // 1 回目で前面化を検知。直後に非アクティブへ戻っても、二度と閉じない
        if (getCalls === 1) return { active: true, status: 'complete', url: 'https://x.com/a/status/1' };
        return { active: false, status: 'complete', url: 'https://x.com/a/status/1' };
      },
    });
    const q = new FullTextQueue(h.deps);
    await q.enqueue([{ accountId: 'me', tweetId: '1' }], 'manual');
    expect(getCalls).toBe(1);
    expect(h.closed).toEqual([]);
  });

  it('clearFullTextTries clears only the deleted account or all accounts so re-imported posts are not skipped', async () => {
    await recordFullTextTry('me:100', 1000, 3600_000);
    await recordFullTextTry('me:101', 1000, 3600_000);
    await recordFullTextTry('other:200', 1000, 3600_000);

    await clearFullTextTries('me');
    expect(await getFullTextTries()).toEqual({ 'other:200': 1000 });

    await clearFullTextTries();
    expect(await getFullTextTries()).toEqual({});
  });
});
