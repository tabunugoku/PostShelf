import { beforeEach, describe, expect, it, vi } from 'vitest';
import { installChromeMock } from './chrome-mock';
import { AutoCollector, COUNTDOWN_SECONDS, type CollectDeps } from '../src/content/autocollect';

function makeDeps(overrides: Partial<CollectDeps> = {}) {
  const sleeps: number[] = [];
  const deps: CollectDeps = {
    now: () => 1_000,
    sleep: async (ms) => {
      sleeps.push(ms);
    },
    random: () => 0,
    scrollBy: vi.fn(),
    scrollToTop: vi.fn(),
    scrollY: () => 0,
    viewportHeight: () => 800,
    visible: () => [],
    hasUnseen: () => false,
    isLoading: () => false,
    hasLimit: () => false,
    pageOk: () => true,
    isHidden: () => false,
    accountId: () => 'me',
    savedIds: async () => new Set(),
    addCollected: async () => 0,
    saveRun: async () => {},
    clearRun: async () => {},
    ...overrides,
  };
  return { deps, sleeps };
}

describe('autoCollect countdown bypass', () => {
  beforeEach(() => {
    installChromeMock('ja');
  });

  it('waits 3 seconds by default when countdown is omitted or true', async () => {
    const { deps, sleeps } = makeDeps();
    const collector = new AutoCollector(deps);
    const statuses: string[] = [];
    collector.subscribe((s) => {
      if (s) statuses.push(`${s.status}:${s.countdown ?? ''}`);
    });
    const ok = await collector.start({ consent: true, speed: 'slow', cap: 300, accountId: 'me' });
    expect(ok).toBe(true);
    expect(statuses.slice(0, COUNTDOWN_SECONDS)).toEqual(['countdown:3', 'countdown:2', 'countdown:1']);
    expect(sleeps.slice(0, COUNTDOWN_SECONDS)).toEqual([1000, 1000, 1000]);
    await collector.stop();
  });

  it('skips the 3-second countdown and starts running immediately when countdown is false', async () => {
    const { deps, sleeps } = makeDeps();
    const collector = new AutoCollector(deps);
    const statuses: string[] = [];
    collector.subscribe((s) => {
      if (s) statuses.push(s.status);
    });
    const ok = await collector.start({ consent: true, speed: 'slow', cap: 300, countdown: false, accountId: 'me' });
    expect(ok).toBe(true);
    expect(statuses).not.toContain('countdown');
    expect(statuses[0]).toBe('running');
    expect(sleeps.filter((ms) => ms === 1000)).toEqual([]);
    await collector.stop();
  });
});
