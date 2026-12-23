// 版: v92
import { IDBFactory } from 'fake-indexeddb';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { inspectBackup, planBackup, restoreBackup, type Transfer, writeBackup } from '../src/shared/backup';
import { deleteAllDataAndCache, missingTargets } from '../src/shared/cacheops';
import { IdbStore } from '../src/shared/imagecache';
import { readPortableZip } from '../src/shared/portableZip';
import { imageKey, readRestored, restoredIndex } from '../src/shared/restoredImages';
import { getSettings, updateSettings } from '../src/shared/settings';
import { exportData, importData, restoredImageVersion } from '../src/shared/storage';
import { installChromeMock } from './chrome-mock';

const photo = 'https://pbs.twimg.com/media/sample?format=png&name=small';
const poster = 'https://pbs.twimg.com/ext_tw_video_thumb/2/p.jpg';
const avatar = 'https://pbs.twimg.com/profile_images/3/sample.png';
const img = new Blob([Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64',
)], { type: 'image/png' });
const opts = { media: true, avatars: true, download: false, settings: true };
const job: Transfer = {
  signal: new AbortController().signal,
  checkpoint: async () => {},
  progress: vi.fn(),
  committing: vi.fn(),
};

beforeEach(async () => {
  installChromeMock();
  Object.assign(chrome, { permissions: { contains: async () => true } });
  vi.stubGlobal('indexedDB', new IDBFactory());
  vi.stubGlobal('fetch', vi.fn());
  await importData({
    app: 'PostShelf', version: 2, accounts: [], folders: [],
    bookmarks: [{
      accountId: 'me', tweetId: '11', folderIds: [], savedAt: 10,
      snapshot: {
        handle: '@sample_a', author: '例', text: '本文', media: [photo], avatar,
        url: 'https://x.com/sample_a/status/11',
        quote: { handle: '@sample_b', author: '引用', text: '引用文', media: [], hasVideo: true, videoPoster: poster },
      },
    }],
  });
  await updateSettings({ showXSidebar: true, mcpBridge: true, syncNative: true, updateCheck: true });
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

async function make(download = false) {
  const plan = await planBackup({ ...opts, download });
  const parts: Blob[] = [];
  const result = await writeBackup(plan, async (part) => { parts.push(part); }, job);
  return { plan, file: new Blob(parts), result };
}

it('空のアイコンと一時 URL があっても元の画像番号でキャッシュを引き、保存元を変更しない', async () => {
  const [post] = (await exportData()).bookmarks;
  post.snapshot.avatar = '';
  post.snapshot.media = ['blob:https://x.com/sample', photo];
  post.snapshot.quote!.videoPoster = 'https://example.invalid/image';
  await chrome.storage.local.set({ 'bm:me:11': post });
  await new IdbStore().put('11', '2', img);
  const { file, result } = await make(true);
  const { data } = await inspectBackup(file);
  expect(result.saved).toBe(1);
  expect(fetch).not.toHaveBeenCalled();
  const snapshot = data.bookmarks[0].snapshot;
  expect(snapshot.media).toEqual([photo]);
  expect(snapshot.avatar).toBeUndefined();
  expect(snapshot.quote).toMatchObject({ text: '引用文' });
  expect(snapshot.quote?.videoPoster).toBeUndefined();
  expect((await exportData()).bookmarks[0]).toEqual(post);
});

it('必須項目が破損したポストは読み飛ばさず、確認時に識別コードを返す', async () => {
  const [post] = (await exportData()).bookmarks;
  await chrome.storage.local.set({ 'bm:me:11': { ...post, tweetId: '' } });
  await expect(planBackup(opts)).rejects.toThrow('B05');
});

it('キャッシュがオフでも以前の画像を使い、復元後の再書き出しにも通信しない', async () => {
  await new IdbStore().put('11', '1', img);
  const { plan, file } = await make();
  expect(plan.saved).toBe(1);
  const backup = await inspectBackup(file);
  expect(backup.prefs).not.toHaveProperty('mcpBridge');
  expect(backup.prefs).not.toHaveProperty('syncNative');
  await deleteAllDataAndCache();
  await updateSettings({ showXSidebar: false, mcpBridge: false, syncNative: false, updateCheck: false });
  expect(await restoreBackup(backup, true, true, job)).toBe(1);
  expect(await getSettings()).toMatchObject({
    showXSidebar: true, mcpBridge: false, syncNative: false, updateCheck: false, imageCache: { enabled: false },
  });
  const hash = (await restoredIndex()).get(imageKey(photo))!;
  const targets = await missingTargets(new IdbStore(), backup.data.bookmarks[0], (await getSettings()).imageCache);
  expect(targets).toEqual([]);
  expect((await readRestored(hash))?.size).toBe(img.size);
  expect((await make()).result.saved).toBe(1);
  expect(fetch).not.toHaveBeenCalled();
  await deleteAllDataAndCache();
  expect(await readRestored(hash)).toBeUndefined();
});

it('同じ画像は一度だけ収録し、取得できない動画サムネイルがあってもポストは残す', async () => {
  vi.mocked(fetch).mockImplementation(async (url) => String(url) === poster
    ? new Response(null, { status: 404 })
    : new Response(img));
  const { file, result } = await make(true);
  expect(fetch).toHaveBeenCalledWith(avatar, expect.objectContaining({ credentials: 'omit', redirect: 'error' }));
  expect(result).toEqual({ saved: 2, failed: 1 });
  const files = await readPortableZip(file);
  expect([...files.keys()].filter((name) => name.startsWith('images/'))).toHaveLength(1);
  const backup = await inspectBackup(file);
  expect(backup.data.bookmarks[0].snapshot.quote?.videoPoster).toBe(poster);
  expect(backup.refs.size).toBe(2);
});

it('画像が破損していたら、置き換えを始めず既存データと設定を保つ', async () => {
  await new IdbStore().put('11', '1', img);
  const backup = await inspectBackup((await make()).file);
  const hash = [...backup.blobs.keys()][0];
  backup.blobs.set(hash, new Blob([img, 'x']));
  await updateSettings({ showXSidebar: false });
  const before = await exportData();
  await expect(restoreBackup(backup, true, true, job)).rejects.toThrow();
  expect((await exportData()).bookmarks).toEqual(before.bookmarks);
  expect((await getSettings()).showXSidebar).toBe(false);
  expect((await restoredIndex()).size).toBe(0);
});

it('キャンセルで書きかけの画像を残さない', async () => {
  await new IdbStore().put('11', '1', img);
  const backup = await inspectBackup((await make()).file);
  const checkpoint = vi.fn().mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error('cancel'));
  await expect(restoreBackup(backup, true, true, { ...job, checkpoint })).rejects.toThrow('cancel');
  expect(await readRestored([...backup.blobs.keys()][0])).toBeUndefined();
  expect((await exportData()).bookmarks).toHaveLength(1);
});

it('書き出し時に権限がなければ不足画像の取得を選んでいても通信しない', async () => {
  Object.assign(chrome.permissions, { contains: async () => false });
  const { result } = await make(true);
  expect(result).toEqual({ saved: 0, failed: 3 });
  expect(fetch).not.toHaveBeenCalled();
});

it('最大3件を並行取得し、同じ内容は1回だけ書き込む', async () => {
  const plan = await planBackup({ ...opts, download: true });
  const url = 'https://pbs.twimg.com/media/extra.png';
  plan.entries.set(url, { url, avatar: false });
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  vi.mocked(fetch).mockImplementation(async () => {
    await gate;
    return new Response(img);
  });
  const parts: Blob[] = [];
  const result = writeBackup(plan, async (part) => { parts.push(part); }, job);
  await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(3));
  await new Promise((resolve) => setTimeout(resolve, 130));
  expect(fetch).toHaveBeenCalledTimes(3);
  release();
  expect(await result).toEqual({ saved: 4, failed: 0 });
  const entries = await readPortableZip(new Blob(parts));
  expect([...entries.keys()].filter((key) => key.startsWith('images/'))).toHaveLength(1);
});

it('キャンセル時は並行取得中の通信をすべて中止し、ZIP を確定しない', async () => {
  const plan = await planBackup({ ...opts, download: true });
  const controller = new AbortController();
  const committing = vi.fn();
  const aborted = vi.fn();
  vi.mocked(fetch).mockImplementation((_, init) => new Promise((_, reject) => {
    init?.signal?.addEventListener('abort', () => {
      aborted();
      reject(new Error('abort'));
    });
  }));
  const result = writeBackup(plan, async () => {}, { ...job, signal: controller.signal, committing });
  await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(3));
  controller.abort();
  await expect(result).rejects.toMatchObject({ name: 'AbortError' });
  expect(aborted).toHaveBeenCalledTimes(3);
  expect(committing).not.toHaveBeenCalled();
});

it('書き込み中に一時停止して失敗しても、待機中の処理を終了してからエラーを返す', async () => {
  const plan = await planBackup({ ...opts, download: true });
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const [first, ...others] = plan.entries.values();
  first.local = async () => img;
  for (const entry of others) entry.local = async () => {
    await gate;
    return null;
  };
  let paused = false;
  let waiting = 0;
  const checkpoint = async (active = job.signal) => {
    if (!paused) return;
    waiting++;
    while (!active.aborted) await new Promise((resolve) => setTimeout(resolve, 10));
    waiting--;
    active.throwIfAborted();
  };
  const result = writeBackup(plan, async (chunk) => {
    if (!(await chunk.slice(0, 48).text()).includes('images/')) return;
    paused = true;
    release();
    await vi.waitFor(() => expect(waiting).toBeGreaterThan(0));
    throw new Error('disk');
  }, { ...job, checkpoint });
  await expect(result).rejects.toThrow('disk');
  expect(waiting).toBe(0);
});

it('取得制限に達したら新しい要求を止める', async () => {
  vi.mocked(fetch).mockResolvedValue(new Response(null, { status: 429 }));
  const { result } = await make(true);
  expect(result.failed).toBe(3);
  expect(fetch).toHaveBeenCalledTimes(1);
});

it('書き込み失敗で前の画像参照と設定を失わない', async () => {
  await new IdbStore().put('11', '1', img);
  const backup = await inspectBackup((await make()).file);
  await restoreBackup(backup, false, false, job);
  const previous = await restoredImageVersion();
  const hash = (await restoredIndex()).get(imageKey(photo))!;
  const empty = await inspectBackup((await make()).file);
  await updateSettings({ showXSidebar: false });
  empty.refs.clear();
  empty.blobs.clear();
  vi.spyOn(chrome.storage.local, 'remove').mockRejectedValueOnce(new Error('disk'));
  await expect(restoreBackup(empty, true, true, job)).rejects.toThrow();
  expect(await restoredImageVersion()).toBe(previous);
  expect((await restoredIndex()).get(imageKey(photo))).toBe(hash);
  expect((await readRestored(hash))?.size).toBe(img.size);
  expect((await getSettings()).showXSidebar).toBe(false);
});
