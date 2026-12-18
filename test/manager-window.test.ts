// 版: v89
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { openManager, openManagerTab, trackManagerWindow } from '../src/shared/panel';
import { getSettings, updateSettings } from '../src/shared/settings';
import { installChromeMock } from './chrome-mock';

const bounds = { left: -1200, top: 20, width: 1000, height: 720 };
const url = 'chrome-extension://x/manager.html';
const create = vi.fn();
const query = vi.fn();
const addListener = vi.fn();
const createTab = vi.fn();
const focus = vi.fn();
const navigate = vi.fn();

beforeEach(() => {
  installChromeMock();
  vi.stubGlobal('navigator', { locks: { request: (_name: string, run: () => Promise<void>) => run() } });
  Object.assign(chrome, {
    tabs: { query, create: createTab, update: navigate },
    windows: {
      create,
      update: focus,
      get: async () => ({ state: 'minimized' }),
      getCurrent: async () => ({ type: 'popup', id: 3 }),
      onBoundsChanged: { addListener },
    },
  });
  query.mockResolvedValue([]);
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.resetAllMocks();
});

it('既定とサイドパネルの明示操作ではタブで開く', async () => {
  await openManager();
  await updateSettings({ managerMode: 'window' });
  await openManagerTab();
  expect(createTab).toHaveBeenCalledTimes(2);
  expect(create).not.toHaveBeenCalled();
});

it('前回の位置とサイズで仕分けを開く', async () => {
  await updateSettings({ managerMode: 'window', managerBounds: bounds });
  await openManager('#triage', true);
  expect(create).toHaveBeenCalledWith({ ...bounds, url: url + '#triage', type: 'popup', focused: true });
});

it('最小化した管理画面を復元して検索する', async () => {
  await updateSettings({ managerMode: 'window' });
  query.mockResolvedValue([{ id: 4, windowId: 3, active: true }]);
  await openManager('#q=sample');
  expect(query).toHaveBeenCalledWith({ url: url + '*', windowType: 'popup' });
  expect(navigate).toHaveBeenCalledWith(4, { active: true, url: url + '#q=sample' });
  expect(focus).toHaveBeenCalledWith(3, { focused: true, state: 'normal' });
  expect(create).not.toHaveBeenCalled();
});

it('以前の座標が使えないときは配置を Chrome に任せる', async () => {
  await updateSettings({ managerMode: 'window', managerBounds: bounds });
  create.mockRejectedValueOnce(new Error('位置が範囲外'));
  await openManager();
  expect(create).toHaveBeenLastCalledWith({ url, type: 'popup', focused: true, width: 1280, height: 850 });
});

it('別ウィンドウや最大化時の座標で通常のサイズを上書きしない', async () => {
  await trackManagerWindow();
  const save = addListener.mock.calls[0][0];
  save({ ...bounds, id: 3, state: 'normal' });
  save({ ...bounds, id: 4, width: 900, state: 'normal' });
  save({ ...bounds, id: 3, width: 1920, state: 'maximized' });
  await vi.waitFor(async () => expect((await getSettings()).managerBounds).toEqual(bounds));
});
