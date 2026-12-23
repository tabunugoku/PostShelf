// 版: v87
// 設定とデータの変更の通知が、購読者の数によらず storage.onChanged のリスナー 1 本と 1 回の読み出しにまとまることを確かめる
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { installChromeMock } from './chrome-mock';
import {
  DEFAULT_SETTINGS,
  dismissImportHint,
  getImportHint,
  onSettingsChanged,
  recordPending,
  resetSettings,
} from '../src/shared/settings';
import { onDataChanged, onDataChangedDetail, type DataChange } from '../src/shared/storage';

let data: Record<string, unknown>;
beforeEach(() => {
  data = installChromeMock();
  data.schemaVersion = 3;
  data.folderIdsRepaired = true;
});
afterEach(() => vi.restoreAllMocks());

it('追加を購読しても混在する変更や曖昧なキーは差分にしない', async () => {
  const reload = vi.fn();
  const added = vi.fn();
  const off = onDataChanged(reload, 'ignore', added);
  const snapshot = { author: '見本', handle: '@sample', url: 'https://x.com/sample/status/1', text: '', media: [] };
  const saved = { accountId: 'me', tweetId: '1', folderIds: [], savedAt: 1, snapshot };
  await chrome.storage.local.set({ 'bm:me:1': saved, folders: [] });
  await chrome.storage.local.set({ 'bm:me:2': { ...saved, tweetId: '2' }, 'bm:me:1': { ...saved, savedAt: 2 } });
  await chrome.storage.local.set({ 'bm:me:3:4': { ...saved, tweetId: '3:4' } });
  await chrome.storage.local.set({ 'bm:other:1': saved });
  expect(added).not.toHaveBeenCalled();
  expect(reload).toHaveBeenCalledTimes(4);
  off();
});

it('補完だけなら差分を通知し、新規や仕分けが混ざれば一覧を更新する', async () => {
  const all = vi.fn();
  const reload = vi.fn();
  const patch = vi.fn();
  const off = [onDataChanged(all), onDataChanged(reload, 'ignore'), onDataChanged(vi.fn(), patch)];
  const snapshot = { author: '見本', handle: '@sample', url: 'https://x.com/sample/status/1', text: '', media: [] };
  const saved = { accountId: 'me', tweetId: '1', folderIds: ['inbox'], savedAt: 1, snapshot };
  data['bm:me:1'] = saved;
  try {
    await chrome.storage.local.set({ 'bm:me:1': { ...saved, snapshot: { ...snapshot, text: '補完' } } });
    expect(all).toHaveBeenCalledOnce();
    expect(reload).not.toHaveBeenCalled();
    expect(patch).toHaveBeenCalledWith([expect.objectContaining({ accountId: 'me', tweetId: '1' })]);
    await chrome.storage.local.set({ 'bm:me:1': saved, 'bm:me:2': { ...saved, tweetId: '2' } });
    await chrome.storage.local.set({ 'bm:me:1': { ...saved, folderIds: ['sample'] } });
    await chrome.storage.local.remove('bm:me:1');
    expect(reload).toHaveBeenCalledTimes(3);
    expect(patch).toHaveBeenCalledOnce();
  } finally {
    off.forEach((unsubscribe) => unsubscribe());
  }
});

it('設定の購読者が何人いても、storage.onChanged のリスナーは 1 本で、最後の解除で外す', async () => {
  const add = vi.spyOn(chrome.storage.onChanged, 'addListener');
  const remove = vi.spyOn(chrome.storage.onChanged, 'removeListener');
  const stops = [vi.fn(), vi.fn(), vi.fn()].map((cb) => onSettingsChanged(cb));
  expect(add).toHaveBeenCalledTimes(1);
  stops[0]();
  stops[0]();
  stops[1]();
  expect(remove).not.toHaveBeenCalled();
  stops[2]();
  expect(remove).toHaveBeenCalledExactlyOnceWith(add.mock.calls[0][0]);
});

it('設定の購読者の 1 人が失敗しても、ほかの購読者には届く', async () => {
  const failing = vi.fn(() => {
    throw new Error('テスト用の失敗');
  });
  const rejecting = vi.fn(async () => {
    throw new Error('テスト用の拒否');
  });
  const ok = vi.fn();
  const stops = [onSettingsChanged(failing), onSettingsChanged(rejecting), onSettingsChanged(ok)];
  await chrome.storage.local.set({ settings: { sidebarWidth: 300 } });
  await vi.waitFor(() => expect(ok).toHaveBeenCalledWith({ ...DEFAULT_SETTINGS, sidebarWidth: 300 }));
  expect(failing).toHaveBeenCalledTimes(1);
  expect(rejecting).toHaveBeenCalledTimes(1);
  stops.forEach((stop) => stop());
});

it('解除した購読者には、次の変更を配らない', async () => {
  const kept = vi.fn();
  const stopped = vi.fn();
  const stopKept = onSettingsChanged(kept);
  onSettingsChanged(stopped)();
  await chrome.storage.local.set({ settings: { sidebarWidth: 320 } });
  await vi.waitFor(() => expect(kept).toHaveBeenCalledTimes(1));
  expect(stopped).not.toHaveBeenCalled();
  stopKept();
});

it('chrome が入れ替わったら、新しい storage.onChanged にリスナーを付け直す', async () => {
  const before = vi.fn();
  const stopBefore = onSettingsChanged(before);
  installChromeMock();
  const after = vi.fn();
  const stopAfter = onSettingsChanged(after);
  await chrome.storage.local.set({ settings: { sidebarWidth: 330 } });
  await vi.waitFor(() => expect(after).toHaveBeenCalledTimes(1));
  expect(before).not.toHaveBeenCalled();
  stopBefore();
  stopAfter();
});

it('取り込み案内の記録は、保存領域を 1 回だけ読んで書く', async () => {
  data.importHint = { sample_other: { pending: 3, dismissed: 1 } };
  const get = vi.spyOn(chrome.storage.local, 'get');
  await recordPending('me', 5);
  expect(get).toHaveBeenCalledTimes(1);
  get.mockClear();
  await dismissImportHint('me');
  expect(get).toHaveBeenCalledTimes(1);
  expect(await getImportHint('me')).toEqual({ pending: 5, dismissed: 5 });
  expect(await getImportHint('sample_other')).toEqual({ pending: 3, dismissed: 1 });
});

it('設定の初期化は、バックアップと案内の記録を同じ 1 回の読み出しから作る', async () => {
  data.importHint = { me: { pending: 4, dismissed: 4 } };
  const get = vi.spyOn(chrome.storage.local, 'get');
  const backup = await resetSettings();
  expect(get).toHaveBeenCalledTimes(1);
  expect(backup.hints).toEqual({ me: { pending: 4, dismissed: 4 } });
  expect(data.importHint).toEqual({ me: { pending: 4, dismissed: 0 } });
});

it('データの購読者が何人いても、storage.onChanged のリスナーは 1 本にする', () => {
  const add = vi.spyOn(chrome.storage.onChanged, 'addListener');
  const remove = vi.spyOn(chrome.storage.onChanged, 'removeListener');
  const stops = [onDataChanged(vi.fn()), onDataChanged(vi.fn()), onDataChangedDetail(vi.fn())];
  expect(add).toHaveBeenCalledTimes(1);
  stops.forEach((stop) => stop());
  expect(remove).toHaveBeenCalledTimes(1);
});

it('変更の概要には、変わったポストのキーとフォルダ・アカウントの変化が入る', async () => {
  const details: DataChange[] = [];
  const legacy = vi.fn();
  const stops = [onDataChangedDetail((change) => details.push(change)), onDataChanged(legacy)];
  await chrome.storage.local.set({ 'bm:me:1': {}, 'bm:sample_other:2': {}, folders: [] });
  await chrome.storage.local.remove(['bm:me:1']);
  await chrome.storage.local.set({ accounts: { me: { id: 'me', handle: 'me', lastSeenAt: 1 } } });
  await chrome.storage.local.set({ settings: {} });
  expect(details).toEqual([
    { folders: true, accounts: false, bookmarkKeys: ['me:1', 'sample_other:2'] },
    { folders: false, accounts: false, bookmarkKeys: ['me:1'] },
    { folders: false, accounts: true, bookmarkKeys: [] },
  ]);
  expect(legacy).toHaveBeenCalledTimes(3);
  stops.forEach((stop) => stop());
});

it('データの購読者の 1 人が失敗しても、ほかの購読者は同期で呼ばれる', async () => {
  const ok = vi.fn();
  const stops = [
    onDataChanged(() => {
      throw new Error('テスト用の失敗');
    }),
    onDataChanged(ok),
  ];
  await expect(chrome.storage.local.set({ folders: [] })).rejects.toThrow('テスト用の失敗');
  expect(ok).toHaveBeenCalledTimes(1);
  stops.forEach((stop) => stop());
});
