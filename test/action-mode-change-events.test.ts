// 版: v77
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { installChromeMock, installPanelMock } from './chrome-mock';
import { updateSettings } from '../src/shared/settings';

/** 設定を読む呼び出しか (getSettings は settings と mcpSettings をまとめて読む) */
const readsSettings = (keys: unknown): boolean =>
  keys === 'settings' || (Array.isArray(keys) && keys.includes('settings'));

vi.mock('../src/background/fulltext', () => ({
  FullTextQueue: class {},
  cleanupAtStartup: async () => {},
}));
// MCP の接続は、このテストの対象 (ツールバーの動作) ではない。起動時の設定の読み出しで、読み出しの数を数えるテストを狂わせないように止める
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

it('無関係な設定変更ではAPIを呼ばず、両方向の切替は反映する', async () => {
  installPanelMock();
  const behavior = vi.spyOn(chrome.sidePanel, 'setPanelBehavior');
  const popup = vi.spyOn(chrome.action, 'setPopup');
  await import('../src/background/index');
  await flush();
  expect(behavior).toHaveBeenCalledTimes(1);
  expect(popup).toHaveBeenCalledTimes(1);
  behavior.mockClear();
  popup.mockClear();
  await updateSettings({ sidebarWidth: 320, buttonMode: 'replace' });
  await flush();
  expect(behavior).not.toHaveBeenCalled();
  expect(popup).not.toHaveBeenCalled();
  await updateSettings({ actionMode: 'sidepanel' });
  await flush();
  expect(behavior).toHaveBeenCalledTimes(1);
  expect(popup).toHaveBeenCalledTimes(1);
  expect(popup).toHaveBeenLastCalledWith({ popup: '' });
  await updateSettings({ actionMode: 'popup' });
  await flush();
  expect(behavior).toHaveBeenCalledTimes(2);
  expect(popup).toHaveBeenCalledTimes(2);
  expect(popup).toHaveBeenLastCalledWith({ popup: 'popup.html' });
});

it.each(['onInstalled', 'onStartup'] as const)('%sは同じ値も再適用して記憶する', async (event) => {
  installPanelMock();
  Object.assign(chrome.runtime, { onStartup: { addListener: vi.fn() } });
  const add = vi.spyOn(chrome.runtime[event], 'addListener');
  const popup = vi.spyOn(chrome.action, 'setPopup');
  await import('../src/background/index');
  await flush();
  popup.mockClear();
  // 通知を経ずに変わった保存値も、起動イベントでは必ず反映する。
  const settings = await import('../src/shared/settings');
  vi.spyOn(settings, 'getSettings').mockResolvedValue({ ...settings.DEFAULT_SETTINGS, actionMode: 'sidepanel' });
  const apply = add.mock.calls[0][0] as () => void;
  apply();
  await flush();
  apply();
  await flush();
  expect(popup).toHaveBeenCalledTimes(2);
  expect(popup).toHaveBeenLastCalledWith({ popup: '' });
  await chrome.storage.local.set({ settings: { actionMode: 'sidepanel', sidebarWidth: 320 } });
  await flush();
  expect(popup).toHaveBeenCalledTimes(2);
});

it('同じモードの通知は起動時の読み出し後に読み直しても再適用しない', async () => {
  installPanelMock();
  const get = chrome.storage.local.get.bind(chrome.storage.local);
  const responses: (() => void)[] = [];
  vi.spyOn(chrome.storage.local, 'get').mockImplementation((keys: unknown) => {
    const snapshot = get(keys as string);
    if (!readsSettings(keys)) return snapshot;
    return new Promise((resolve) => {
      responses.push(async () => resolve(await snapshot));
    });
  });
  const popup = vi.spyOn(chrome.action, 'setPopup');
  await import('../src/background/index');
  await chrome.storage.local.set({ settings: { actionMode: 'popup' } });
  expect(responses).toHaveLength(2);
  responses[0]();
  await flush();
  expect(popup).toHaveBeenCalledTimes(1);
  responses[1]();
  await flush();
  expect(popup).toHaveBeenCalledTimes(1);
});

it('起動時のAPI失敗後は次の通知で同じモードも再試行する', async () => {
  installPanelMock();
  const behavior = vi.spyOn(chrome.sidePanel, 'setPanelBehavior')
    .mockRejectedValueOnce(new Error('テスト用の失敗'));
  const popup = vi.spyOn(chrome.action, 'setPopup');
  await import('../src/background/index');
  await flush();
  expect(behavior).toHaveBeenCalledTimes(1);
  expect(popup).not.toHaveBeenCalled();
  await updateSettings({ sidebarWidth: 320 });
  await flush();
  expect(behavior).toHaveBeenCalledTimes(2);
  expect(popup).toHaveBeenCalledWith({ popup: 'popup.html' });
});

it.each([
  ['load', 'popup', 'sidepanel'],
  ['load', 'sidepanel', 'popup'],
  ['onInstalled', 'popup', 'sidepanel'],
  ['onStartup', 'popup', 'sidepanel'],
] as const)('%s の読み込みを待つ間の通知を古い値で上書きしない: %s → %s', async (
  event, initialMode, notifiedMode,
) => {
  installPanelMock();
  Object.assign(chrome.runtime, { onStartup: { addListener: vi.fn() } });
  const add = event === 'load' ? undefined : vi.spyOn(chrome.runtime[event], 'addListener');
  await updateSettings({ actionMode: initialMode });
  const settings = await import('../src/shared/settings');
  const get = chrome.storage.local.get.bind(chrome.storage.local);
  const responses: (() => void)[] = [];
  const popup = vi.spyOn(chrome.action, 'setPopup');
  const behavior = vi.spyOn(chrome.sidePanel, 'setPanelBehavior');
  // 起動イベントの場合は通常の初期反映を終えてから、応答の順序を固定する。
  const deferReads = () => vi.spyOn(chrome.storage.local, 'get').mockImplementation((keys: unknown) => {
    const snapshot = get(keys as string);
    if (!readsSettings(keys)) return snapshot;
    return new Promise((resolve) => {
      responses.push(async () => resolve(await snapshot));
    });
  });
  if (event === 'load') deferReads();
  await import('../src/background/index');
  if (add) {
    await flush();
    popup.mockClear();
    behavior.mockClear();
    deferReads();
    const apply = add.mock.calls[0][0] as () => void;
    apply();
  }
  await chrome.storage.local.set({ settings: { ...settings.DEFAULT_SETTINGS, actionMode: notifiedMode } });
  expect(responses).toHaveLength(2);
  expect(popup).not.toHaveBeenCalled();
  responses[0]();
  await flush();
  expect(popup).toHaveBeenLastCalledWith({ popup: initialMode === 'popup' ? 'popup.html' : '' });
  responses[1]();
  await flush();
  expect(popup).toHaveBeenCalledTimes(2);
  expect(popup).toHaveBeenLastCalledWith({ popup: notifiedMode === 'popup' ? 'popup.html' : '' });
  expect(behavior).toHaveBeenCalledTimes(initialMode === notifiedMode ? 1 : 2);
  expect(behavior).toHaveBeenLastCalledWith({ openPanelOnActionClick: notifiedMode === 'sidepanel' });
});

it.each(['popup', 'sidepanel'] as const)('通知が無ければ遅れた起動時の読み込みを反映する: %s', async (actionMode) => {
  installPanelMock();
  const settings = await import('../src/shared/settings');
  let finish!: (value: typeof settings.DEFAULT_SETTINGS) => void;
  const pendingRead = new Promise<typeof settings.DEFAULT_SETTINGS>((resolve) => {
    finish = resolve;
  });
  vi.spyOn(settings, 'getSettings').mockReturnValueOnce(pendingRead);
  const popup = vi.spyOn(chrome.action, 'setPopup');
  await import('../src/background/index');
  expect(popup).not.toHaveBeenCalled();
  finish({ ...settings.DEFAULT_SETTINGS, actionMode });
  await pendingRead;
  await flush();
  expect(popup).toHaveBeenCalledTimes(1);
  expect(popup).toHaveBeenLastCalledWith({ popup: actionMode === 'popup' ? 'popup.html' : '' });
});
