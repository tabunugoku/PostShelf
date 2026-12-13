// 版: v87
// service worker のコールド起動で、読み込み時の反映と onInstalled / onStartup が重なっても、ツールバーの動作を 1 回だけ反映することを確かめる
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { installChromeMock, installPanelMock } from './chrome-mock';

vi.mock('../src/background/fulltext', () => ({
  FullTextQueue: class {},
  cleanupAtStartup: async () => {},
}));
vi.mock('../src/background/mcpbridge', () => ({
  McpBridge: class {
    start = async () => {};
    connect = async () => {};
    disconnect = async () => {};
    rotateToken = () => false;
    getStatus = () => ({ state: 'disabled', port: 17322, urls: [] });
  },
}));

beforeEach(() => {
  installChromeMock();
  vi.resetModules();
});
afterEach(() => vi.restoreAllMocks());
const flush = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

it.each(['onInstalled', 'onStartup'] as const)('読み込み時の反映の途中に届いた %s は、同じ読み出しと反映を共有する', async (event) => {
  installPanelMock();
  Object.assign(chrome.runtime, { onStartup: { addListener: vi.fn() } });
  const add = vi.spyOn(chrome.runtime[event], 'addListener');
  const settings = await import('../src/shared/settings');
  let finish!: (value: typeof settings.DEFAULT_SETTINGS) => void;
  const read = vi.spyOn(settings, 'getSettings').mockReturnValueOnce(
    new Promise((resolve) => {
      finish = resolve;
    }),
  );
  const popup = vi.spyOn(chrome.action, 'setPopup');
  await import('../src/background/index');
  const apply = add.mock.calls[0][0] as () => void;
  apply();
  apply();
  finish({ ...settings.DEFAULT_SETTINGS, actionMode: 'sidepanel' });
  await flush();
  expect(read).toHaveBeenCalledTimes(1);
  expect(popup).toHaveBeenCalledExactlyOnceWith({ popup: '' });
});
