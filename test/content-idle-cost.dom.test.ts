// 版: v87 (content script の常時コストの削減)
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { installChromeMock } from './chrome-mock';

let visibility: DocumentVisibilityState;

beforeEach(() => {
  vi.resetModules();
  vi.useFakeTimers();
  installChromeMock();
  visibility = 'visible';
  vi.spyOn(document, 'visibilityState', 'get').mockImplementation(() => visibility);
  document.body.innerHTML = '';
  history.replaceState(null, '', '/home');
});

afterEach(() => {
  vi.clearAllTimers();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

it('watchPath は裏のタブで止まり、見えるようになったときに即時に確かめて再開する', async () => {
  const collect = await import('../src/content/collect');
  const changed = vi.fn();
  collect.pathListeners.add(changed);
  const stop = collect.watchPath(500);
  visibility = 'hidden';
  document.dispatchEvent(new Event('visibilitychange'));
  history.replaceState(null, '', '/search');
  await vi.advanceTimersByTimeAsync(5000);
  expect(changed).not.toHaveBeenCalled();
  visibility = 'visible';
  document.dispatchEvent(new Event('visibilitychange'));
  expect(changed).toHaveBeenCalledTimes(1);
  history.replaceState(null, '', '/explore');
  await vi.advanceTimersByTimeAsync(500);
  expect(changed).toHaveBeenCalledTimes(2);
  stop();
  collect.pathListeners.clear();
});

it('ブックマーク一覧以外では、取り込みボタンが無ければ DOM を探さない', async () => {
  const collect = await import('../src/content/collect');
  const query = vi.spyOn(document, 'querySelector');
  query.mockClear();
  collect.scheduleCollectRefresh();
  expect(query).toHaveBeenCalledTimes(1);
  expect(document.querySelector('.postshelf-collect')).toBeNull();
});

it('refreshAutoButton は渡された設定を使い、storage を読み直さない', async () => {
  const collect = await import('../src/content/collect');
  const settings = await import('../src/shared/settings');
  const button = document.createElement('button');
  button.className = 'postshelf-autocollect';
  button.style.display = 'none';
  document.body.append(button);
  const read = vi.spyOn(settings, 'getSettings');
  const loaded = { ...(await settings.getSettings()), autoCollect: { enabled: false } } as never;
  read.mockClear();
  await collect.refreshAutoButton(loaded);
  expect(read).not.toHaveBeenCalled();
  expect(button.style.display).toBe('none');
});

it('保存済みのバッジは、同じ内容なら textContent を書き直さない', async () => {
  document.body.innerHTML = `
    <article data-testid="tweet">
      <a href="/sample_user/status/5901"><time datetime="2026-01-01T00:00:00.000Z"></time></a>
      <button data-testid="bookmark"><svg></svg></button>
    </article>`;
  const buttons = await import('../src/content/buttons');
  const account = await import('../src/content/account');
  account.setCurrentAccount({ id: 'me', handle: 'me', lastSeenAt: 0 });
  await buttons.refreshAll();
  buttons.injectButtons();
  await vi.advanceTimersByTimeAsync(0);
  const badge = document.querySelector('[data-postshelf-badge]') as HTMLElement | null;
  expect(badge).not.toBeNull();
  const observer = new MutationObserver(() => {});
  observer.observe(badge!, { childList: true });
  await buttons.refreshAll();
  await vi.advanceTimersByTimeAsync(0);
  expect(observer.takeRecords()).toHaveLength(0);
  observer.disconnect();
});
