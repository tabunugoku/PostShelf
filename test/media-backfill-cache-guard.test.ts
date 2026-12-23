// 版: v80
import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { installChromeMock } from './chrome-mock';
import type { FillView } from '../src/shared/storage';

let media: typeof import('../src/content/media');
let storage: typeof import('../src/shared/storage');
let account: typeof import('../src/content/account');
let collect: typeof import('../src/content/collect');
let stop: (() => void) | undefined;

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((done, fail) => {
    resolve = done;
    reject = fail;
  });
  return { promise, resolve, reject };
}

function views(id = '102'): Map<string, FillView> {
  return new Map([[id, { author: 'Sample Saved', handle: '@sample_saved', media: [] }]]);
}

beforeEach(async () => {
  vi.resetModules();
  vi.useFakeTimers();
  installChromeMock();
  history.replaceState({}, '', '/home');
  document.body.innerHTML = readFileSync('test/fixtures/v45-media.html', 'utf8');
  for (const image of document.querySelectorAll('img')) {
    Object.defineProperty(image, 'complete', { value: true });
    Object.defineProperty(image, 'naturalWidth', { value: 48 });
  }
  storage = await import('../src/shared/storage');
  vi.spyOn(storage, 'getFillViews').mockResolvedValue(views());
  vi.spyOn(storage, 'fillMissing').mockResolvedValue(1);
  account = await import('../src/content/account');
  collect = await import('../src/content/collect');
  media = await import('../src/content/media');
  account.setCurrentAccount({ id: 'me', handle: 'me', lastSeenAt: 0 });
});

afterEach(() => {
  stop?.();
  stop = undefined;
  vi.clearAllTimers();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

it('他のアカウントの補完を除き、一覧を再読込せずに反映する', async () => {
  const cache = views();
  const read = vi.mocked(storage.getFillViews).mockResolvedValue(cache);
  const watcher = new media.VisibleMediaBackfill();
  await watcher.update();
  const view = cache.get('102')!;
  watcher.updateViews([
    { accountId: 'me', tweetId: '102', view: { ...view, hasVideo: true } },
    { accountId: 'other', tweetId: '102', view },
  ]);
  await watcher.update();
  expect(cache.get('102')?.hasVideo).toBe(true);
  expect(read).toHaveBeenCalledOnce();
});

it('補完の書き込み中に届いた変更を再確認する', async () => {
  const pending = deferred<number>();
  const write = vi.mocked(storage.fillMissing).mockReturnValueOnce(pending.promise);
  const watcher = new media.VisibleMediaBackfill();
  const running = watcher.update();
  await vi.advanceTimersByTimeAsync(0);
  expect(write).toHaveBeenCalledOnce();
  watcher.updateViews([{ accountId: 'me', tweetId: '102', view: views().get('102')! }]);
  pending.resolve(1);
  await running;
  expect(write).toHaveBeenCalledTimes(2);
  expect(storage.getFillViews).toHaveBeenCalledOnce();
});

it('切替先の読み込み中に届いた変更で古い結果を破棄する', async () => {
  const watcher = new media.VisibleMediaBackfill();
  await watcher.update();
  account.setCurrentAccount({ id: 'other', handle: 'other', lastSeenAt: 0 });
  const running = watcher.update();
  watcher.updateViews([{ accountId: 'other', tweetId: '102', view: views().get('102')! }]);
  await running;
  expect(storage.getFillViews).toHaveBeenCalledTimes(3);
});

it('未保存のポストは確認済みとして数え、期限が過ぎても保存データを読み直さない', async () => {
  const read = vi.mocked(storage.getFillViews).mockResolvedValue(views());
  const watcher = new media.VisibleMediaBackfill();
  await watcher.update();
  await vi.advanceTimersByTimeAsync(29_999);
  await watcher.update();
  expect(read).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(1);
  await watcher.update();
  expect(read).toHaveBeenCalledTimes(1);
  watcher.invalidate();
  await watcher.update();
  expect(read).toHaveBeenCalledTimes(2);
});

it('未保存だった投稿の追加後、全件を読み直さずに画像を補完する', async () => {
  const read = vi.mocked(storage.getFillViews).mockResolvedValue(new Map());
  stop = media.installMediaBackfill();
  await vi.advanceTimersByTimeAsync(300);
  expect(storage.fillMissing).not.toHaveBeenCalled();
  const snapshot = { author: '見本', handle: '@sample', url: 'https://x.com/sample/status/102', text: '', media: [] };
  await chrome.storage.local.set({
    'bm:me:102': { accountId: 'me', tweetId: '102', savedAt: 1, folderIds: [], snapshot },
  });
  await vi.advanceTimersByTimeAsync(300);
  expect(read).toHaveBeenCalledOnce();
  expect(storage.fillMissing).toHaveBeenCalledWith([expect.objectContaining({ tweetId: '102' })], 'me');
});

it('画面の移動だけでは保存内容のキャッシュを捨てない', async () => {
  const read = vi.mocked(storage.getFillViews).mockResolvedValue(views());
  stop = media.installMediaBackfill();
  await vi.advanceTimersByTimeAsync(300);
  expect(read).toHaveBeenCalledTimes(1);
  history.replaceState({}, '', '/search');
  document.body.append(document.createElement('div'));
  collect.pathListeners.forEach((listener) => listener());
  await vi.advanceTimersByTimeAsync(300);
  expect(read).toHaveBeenCalledTimes(1);
});

it('裏のタブでは読み取りを見送り、見えるようになったときに実行する', async () => {
  const read = vi.mocked(storage.getFillViews).mockResolvedValue(views());
  const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');
  stop = media.installMediaBackfill();
  await vi.advanceTimersByTimeAsync(1000);
  expect(read).not.toHaveBeenCalled();
  visibility.mockReturnValue('visible');
  document.dispatchEvent(new Event('visibilitychange'));
  await vi.advanceTimersByTimeAsync(300);
  expect(read).toHaveBeenCalledTimes(1);
});

it.each(['data', 'account'])('監視経由の %s の変更で 30 秒未満でも読み直す', async (change) => {
  const read = vi.mocked(storage.getFillViews).mockResolvedValue(views());
  stop = media.installMediaBackfill();
  await vi.advanceTimersByTimeAsync(300);
  expect(read).toHaveBeenCalledTimes(1);
  if (change === 'data') await chrome.storage.local.set({ folders: [] });
  if (change === 'account') {
    account.setCurrentAccount({ id: 'sample_other', handle: 'sample_other', lastSeenAt: 0 });
  }
  await vi.advanceTimersByTimeAsync(300);
  expect(read).toHaveBeenCalledTimes(2);
  expect(read).toHaveBeenLastCalledWith(change === 'account' ? 'sample_other' : 'me');
});

it.each([1, 3])('読み込み中の invalidate %i 回をまとめ、古い結果では補完しない', async (count) => {
  const old = deferred<Map<string, FillView>>();
  const fresh = deferred<Map<string, FillView>>();
  const read = vi.mocked(storage.getFillViews)
    .mockReturnValueOnce(old.promise).mockReturnValueOnce(fresh.promise).mockResolvedValue(views('104'));
  const watcher = new media.VisibleMediaBackfill();
  const updating = watcher.update();
  for (let index = 0; index < count; index++) watcher.invalidate();
  expect(watcher.update()).toBe(updating);
  old.resolve(views());
  await vi.advanceTimersByTimeAsync(0);
  expect(read).toHaveBeenCalledTimes(2);
  expect(storage.fillMissing).not.toHaveBeenCalled();
  let finished = false;
  void updating.then(() => { finished = true; });
  expect(finished).toBe(false);
  fresh.resolve(views('104'));
  expect(await updating).toBe(1);
  expect(vi.mocked(storage.fillMissing).mock.calls.map(([items]) => items.map((item) => item.tweetId)))
    .toEqual([['104']]);
  await watcher.update();
  expect(read).toHaveBeenCalledTimes(2);
});

it('追加の読み込み中の破棄も再試行し、最後の結果だけで補完して止まる', async () => {
  const first = deferred<Map<string, FillView>>();
  const second = deferred<Map<string, FillView>>();
  const read = vi.mocked(storage.getFillViews)
    .mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise).mockResolvedValue(views('104'));
  const watcher = new media.VisibleMediaBackfill();
  const updating = watcher.update();
  watcher.invalidate();
  first.resolve(views());
  await vi.advanceTimersByTimeAsync(0);
  expect(read).toHaveBeenCalledTimes(2);
  watcher.invalidate();
  second.resolve(views());
  expect(await updating).toBe(1);
  expect(read).toHaveBeenCalledTimes(3);
  expect(vi.mocked(storage.fillMissing).mock.calls.map(([items]) => items.map((item) => item.tweetId)))
    .toEqual([['104']]);
  await watcher.update();
  expect(read).toHaveBeenCalledTimes(3);
});

it('監視中にアカウントとデータが変わると、新しいアカウントだけを補完する', async () => {
  const old = deferred<Map<string, FillView>>();
  const read = vi.mocked(storage.getFillViews)
    .mockReturnValueOnce(old.promise).mockResolvedValue(views('104'));
  stop = media.installMediaBackfill();
  await vi.advanceTimersByTimeAsync(300);
  account.setCurrentAccount({ id: 'sample_other', handle: 'sample_other', lastSeenAt: 0 });
  await chrome.storage.local.set({ folders: [] });
  await vi.advanceTimersByTimeAsync(300);
  old.resolve(views());
  await vi.advanceTimersByTimeAsync(0);
  expect(read.mock.calls).toEqual([['me'], ['sample_other']]);
  expect(storage.fillMissing).toHaveBeenCalledTimes(1);
  expect(storage.fillMissing).toHaveBeenLastCalledWith(
    [expect.objectContaining({ tweetId: '104' })], 'sample_other',
  );
});

it('読み込みが失敗しても次の update で再試行できる', async () => {
  const read = vi.mocked(storage.getFillViews)
    .mockRejectedValueOnce(new Error('sample failure')).mockResolvedValue(views());
  const watcher = new media.VisibleMediaBackfill();
  await expect(watcher.update()).rejects.toThrow('sample failure');
  expect(await watcher.update()).toBe(1);
  expect(read).toHaveBeenCalledTimes(2);
});

it('未確認 ID が無ければ期限と破棄の後でも保存データを読まない', async () => {
  document.body.replaceChildren();
  const read = vi.mocked(storage.getFillViews).mockResolvedValue(new Map());
  const watcher = new media.VisibleMediaBackfill();
  await watcher.update();
  watcher.invalidate();
  await vi.advanceTimersByTimeAsync(30_000);
  await watcher.update();
  expect(read).not.toHaveBeenCalled();
  expect(storage.fillMissing).not.toHaveBeenCalled();
});

