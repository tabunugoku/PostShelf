import { afterEach, expect, it, vi } from 'vitest';

const { mode, opened } = vi.hoisted(() => ({ mode: vi.fn(), opened: vi.fn() }));
vi.mock('../server/chrome/session', () => ({ mode }));
vi.mock('../server/chrome/overview', () => ({ mount: () => opened('overview') }));
vi.mock('../src/manager/index', () => {
  opened('local');
  return {};
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.resetModules();
  opened.mockClear();
});

it.each(['/popup.html', '/sidepanel.html'])('%s も Server の複製を開く', async pathname => {
  const window = {};
  vi.stubGlobal('window', window);
  vi.stubGlobal('parent', window);
  vi.stubGlobal('location', { pathname, replace: opened });
  mode.mockResolvedValueOnce({ account: 'a' });
  await import('../server/chrome/beta-view');
  await vi.waitFor(() => expect(opened).toHaveBeenCalledWith('overview'));
});

it.each([
  [undefined, false, 'local'],
  ['pending', false, 'settings.html?registration'],
  [{ account: 'a' }, false, 'overview'],
] as const)('管理画面の保存先 %j と埋め込み %s で入口を選ぶ', async (selected, embedded, expected) => {
  const window = {};
  vi.stubGlobal('window', window);
  vi.stubGlobal('parent', embedded ? {} : window);
  vi.stubGlobal('location', { pathname: '/manager.html', replace: opened });
  mode.mockResolvedValueOnce(selected);
  await import('../server/chrome/beta-view');
  await vi.waitFor(() => expect(opened).toHaveBeenCalledWith(expected));
  expect(opened).toHaveBeenCalledTimes(1);
});

it('許可のない埋め込みでは登録画面にも管理画面にも進まない', async () => {
  vi.stubGlobal('window', {});
  vi.stubGlobal('parent', {});
  vi.stubGlobal('location', { pathname: '/manager.html', replace: opened });
  mode.mockClear();
  await import('../server/chrome/beta-view');
  expect(mode).not.toHaveBeenCalled();
  expect(opened).not.toHaveBeenCalled();
});
