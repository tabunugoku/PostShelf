// 版: v91 (自動取り込みの待ちの走査を減らす)
import { describe, expect, it, vi } from 'vitest';
import { createUnseenProbe, defaultDeps } from '../src/content/autocollect';

describe('createUnseenProbe', () => {
  it('通知を受け取った後でも同じ行の投稿リンクの差し替えを検出する', async () => {
    document.body.innerHTML = '<article data-testid="tweet"><a href="/sample/status/1"><time></time></a></article>';
    const deps = defaultDeps();
    const seen = new Set(['1']);
    expect(deps.hasUnseen(seen)).toBe(false);
    document.querySelector('a')!.setAttribute('href', '/sample/status/2');
    await Promise.resolve();
    expect(deps.hasUnseen(seen)).toBe(true);
    document.body.replaceChildren();
  });

  it('DOM が変わらず seen も増えなければ、走査を使い回す', () => {
    const scan = vi.fn(() => false);
    const probe = createUnseenProbe(() => document, scan);
    const seen = new Set<string>();
    for (let i = 0; i < 20; i++) expect(probe(seen)).toBe(false);
    expect(scan).toHaveBeenCalledTimes(1);
  });

  it('DOM が変わったら、同期的に検知して走査し直す', () => {
    const scan = vi.fn(() => false);
    const probe = createUnseenProbe(() => document, scan);
    const seen = new Set<string>();
    probe(seen);
    document.body.appendChild(document.createElement('div'));
    probe(seen);
    expect(scan).toHaveBeenCalledTimes(2);
  });

  it('seen が増えたら、走査し直す', () => {
    const scan = vi.fn(() => false);
    const probe = createUnseenProbe(() => document, scan);
    const seen = new Set<string>();
    probe(seen);
    seen.add('1');
    probe(seen);
    expect(scan).toHaveBeenCalledTimes(2);
  });

  it('見つかった結果は使い回さず、毎回走査する', () => {
    const scan = vi.fn(() => true);
    const probe = createUnseenProbe(() => document, scan);
    const seen = new Set<string>();
    probe(seen);
    probe(seen);
    expect(scan).toHaveBeenCalledTimes(2);
  });

  it('使われなくなったら見張りをやめ、次は走査し直す', () => {
    vi.useFakeTimers();
    try {
      const scan = vi.fn(() => false);
      const probe = createUnseenProbe(() => document, scan, 1000);
      const seen = new Set<string>();
      probe(seen);
      vi.advanceTimersByTime(1000);
      probe(seen);
      expect(scan).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });
});
