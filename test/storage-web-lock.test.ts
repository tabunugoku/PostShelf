// 版: v86
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import * as storage from '../src/shared/storage';
import { handleStorageOp, isTrustedStorageSender } from '../src/background/storageOps';
import { INBOX_ID, UNKNOWN_ACCOUNT_ID, type Bookmark } from '../src/shared/models';
import { installChromeMock } from './chrome-mock';
import { seedBookmarks } from './stored-bookmarks';

const bookmark = (tweetId: string, accountId: string, folderIds: string[], savedAt: number): Bookmark => ({
  accountId,
  tweetId,
  savedAt,
  folderIds,
  snapshot: { text: '架空の本文', author: 'Sample', handle: '@sample_author', media: [], url: 'https://x.com/sample_author/status/' + tweetId, createdAt: '2026-01-01T00:00:00.000Z' },
});

let data: Record<string, any>;
beforeEach(async () => {
  data = installChromeMock();
  data.accounts = { sample_a: { id: 'sample_a', handle: 'sample_a', lastSeenAt: 1 } };
  storage.setAccountScope('sample_a');
  await storage.listFolders();
});
afterEach(() => {
  // テストで入れた navigator.locks と location の偽物を外し、他のテストに残さない
  delete (navigator as { locks?: unknown }).locks;
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const extensionPage = () => vi.stubGlobal('location', { protocol: 'chrome-extension:' });

it('拡張のページでは、保存の書き込みは postshelf:storage のロックの中で行う', async () => {
  extensionPage();
  const request = vi.fn(async (_name: string, callback: () => unknown) => callback());
  Object.defineProperty(navigator, 'locks', { value: { request }, configurable: true });
  await storage.createFolder({ name: '架空の棚' });
  expect(request).toHaveBeenCalledWith('postshelf:storage', expect.any(Function));
});

it('x.com のページ (拡張のページではない) では、ページのロックを使わず、sendMessage があれば worker へ委譲する', async () => {
  vi.stubGlobal('location', { protocol: 'https:' });
  const request = vi.fn(async (_name: string, callback: () => unknown) => callback());
  Object.defineProperty(navigator, 'locks', { value: { request }, configurable: true });
  await storage.createFolder({ name: '架空の棚' });
  expect(request).not.toHaveBeenCalled();

  const relayed: unknown[] = [];
  (chrome.runtime as any).sendMessage = vi.fn(async (msg: { type: string; op: string; payload: unknown }) => {
    relayed.push(msg);
    // service worker (chrome-extension:) 側で代理実行する
    vi.stubGlobal('location', { protocol: 'chrome-extension:' });
    try {
      return await handleStorageOp(msg.op, msg.payload);
    } finally {
      vi.stubGlobal('location', { protocol: 'https:' });
    }
  });
  const created = await storage.createFolder({ name: '委譲した棚' });
  expect(created.name).toBe('委譲した棚');
  expect(relayed).toHaveLength(1);
  expect(request).toHaveBeenCalledWith('postshelf:storage', expect.any(Function));
});

it('x.com のポップオーバー削除と MCP 仕分けが重なっても、同じ worker キューで排他し削除済みポストが復活しない (T7 High)', async () => {
  data.folders = [{ id: 'sample_f1', accountId: 'sample_a', name: '架空の棚', icon: 'ti-folder', order: 0 }];
  seedBookmarks(data, [bookmark('t1', 'sample_a', [INBOX_ID], 10)]);
  // service worker の Web Locks キューを模擬する (ロック名ごとに 1 つずつ順に実行)
  const queues = new Map<string, Promise<unknown>>();
  const request = vi.fn((name: string, callback: () => Promise<unknown>) => {
    const prev = queues.get(name) ?? Promise.resolve();
    const next = prev.then(() => callback(), () => callback());
    queues.set(name, next.catch(() => undefined));
    return next;
  });
  Object.defineProperty(navigator, 'locks', { value: { request }, configurable: true });

  // x.com content script の sendMessage を service worker の handleStorageOp へつなぐ
  (chrome.runtime as any).sendMessage = vi.fn(async (msg: { op: string; payload: unknown }) => {
    const prevLocation = globalThis.location;
    vi.stubGlobal('location', { protocol: 'chrome-extension:' });
    try {
      return await handleStorageOp(msg.op, msg.payload);
    } finally {
      vi.stubGlobal('location', prevLocation);
    }
  });

  // 先に x.com 側から削除を開始し、続いて service worker 側から MCP の仕分けを並行起動する
  vi.stubGlobal('location', { protocol: 'https:' });
  const removeTask = storage.removeBookmark('t1');
  vi.stubGlobal('location', { protocol: 'chrome-extension:' });
  const mcpTask = storage.changeFoldersOf('sample_a', ['t1'], { add: ['sample_f1'] });

  const [, mcpRes] = await Promise.all([removeTask, mcpTask]);
  expect(mcpRes.missingTweetIds).toEqual(['t1']);
  expect(await storage.getBookmarkOf('sample_a', 't1')).toBeUndefined();
});

it('x.com からのフォルダ作成と MCP からのフォルダ作成が同時でも、同じキューで排他され両方残る (T7 High)', async () => {
  const queues = new Map<string, Promise<unknown>>();
  const request = vi.fn((name: string, callback: () => Promise<unknown>) => {
    const prev = queues.get(name) ?? Promise.resolve();
    const next = prev.then(() => callback(), () => callback());
    queues.set(name, next.catch(() => undefined));
    return next;
  });
  Object.defineProperty(navigator, 'locks', { value: { request }, configurable: true });
  (chrome.runtime as any).sendMessage = vi.fn(async (msg: { op: string; payload: unknown }) => {
    const prevLocation = globalThis.location;
    vi.stubGlobal('location', { protocol: 'chrome-extension:' });
    try {
      return await handleStorageOp(msg.op, msg.payload);
    } finally {
      vi.stubGlobal('location', prevLocation);
    }
  });

  vi.stubGlobal('location', { protocol: 'https:' });
  const contentCreate = storage.createFolder({ name: 'ポップオーバーの棚' });
  vi.stubGlobal('location', { protocol: 'chrome-extension:' });
  const mcpCreate = storage.createFolderOf('sample_a', { name: 'MCP の棚' });

  await Promise.all([contentCreate, mcpCreate]);
  const names = (await storage.listFoldersOf('sample_a')).map((f) => f.name);
  expect(names).toContain('ポップオーバーの棚');
  expect(names).toContain('MCP の棚');
});

it('storageOp の送信元検査は、自拡張の x.com / twitter.com タブだけを許可する (T7-r2 Low 6)', () => {
  const selfId = 'aglgbnegdnodlmbmlfmaagjkneokagnc';
  expect(isTrustedStorageSender({ id: selfId, url: 'https://x.com/home', tab: { id: 1 } as any }, selfId)).toBe(true);
  expect(isTrustedStorageSender({ id: selfId, url: 'https://twitter.com/i/bookmarks', tab: { id: 2 } as any }, selfId)).toBe(true);
  expect(isTrustedStorageSender({ id: selfId, url: `chrome-extension://${selfId}/manager.html` }, selfId)).toBe(false);
  expect(isTrustedStorageSender({ id: 'other-ext', url: 'https://x.com/home', tab: { id: 1 } as any }, selfId)).toBe(false);
  expect(isTrustedStorageSender({ id: selfId, url: 'https://example.com/', tab: { id: 1 } as any }, selfId)).toBe(false);
  expect(isTrustedStorageSender({ id: selfId, url: 'https://x.com/home' }, selfId)).toBe(false);
});

it('patchBookmarkFolders は、ポップオーバーを開いたあとに MCP が追加・解除したフォルダを上書きせず差分だけ適用する (T7-r2 Medium 1)', async () => {
  data.folders = [
    { id: 'sample_f1', accountId: 'sample_a', name: '棚1', icon: 'ti-folder', order: 0 },
    { id: 'sample_f2', accountId: 'sample_a', name: '棚2', icon: 'ti-folder', order: 1 },
    { id: 'sample_f3', accountId: 'sample_a', name: '棚3', icon: 'ti-folder', order: 2 },
  ];
  const snap = bookmark('t1', 'sample_a', ['sample_f1'], 10).snapshot;
  seedBookmarks(data, [bookmark('t1', 'sample_a', ['sample_f1'], 10)]);
  // ポップオーバーが開いている間に MCP が f2 を追加し、f1 を解除する
  await storage.changeFoldersOf('sample_a', ['t1'], { add: ['sample_f2'], remove: ['sample_f1'] });
  // ユーザーはポップオーバーで f3 だけをクリックして追加する (差分は add:['sample_f3'])
  const saved = await storage.patchBookmarkFolders('t1', { add: ['sample_f3'], remove: [] }, snap);
  expect([...saved.folderIds].sort()).toEqual(['sample_f2', 'sample_f3']);
});

it('handleStorageOp は不正な入れ子 snapshot やコロン付きキー ID を拒否する (T7-r2 Low 6)', async () => {
  const badKey = await handleStorageOp('removeBookmark', { accountId: 'bad:acc', tweetId: '1' });
  expect(badKey.ok).toBe(false);
  const badUrl = await handleStorageOp('setBookmarkFolders', {
    accountId: 'sample_a',
    tweetId: '1',
    folderIds: [],
    snapshot: { text: 'a', author: 'b', handle: '@c', media: [], url: 'javascript:alert(1)' },
  });
  expect(badUrl.ok).toBe(false);
});

it('setLocalMigrationRunner が登録されていれば、ensureMigrated の再試行は sendMessage を使わず直接呼ぶ (T7-r2 Medium 3)', async () => {
  const sendSpy = vi.fn(async () => undefined);
  (chrome.runtime as any).sendMessage = sendSpy;
  await chrome.storage.local.set({ schemaVersion: 2, folders: [], bookmarks: {} });
  let localCalled = 0;
  storage.setLocalMigrationRunner(() => {
    localCalled++;
    void chrome.storage.local.set({ schemaVersion: 3 }).then(() => chrome.storage.local.remove('bookmarks'));
  });
  try {
    await storage.exportData();
    expect(localCalled).toBe(1);
    expect(sendSpy).not.toHaveBeenCalled();
  } finally {
    storage.setLocalMigrationRunner(null);
  }
});

it('importData は空文字のフォルダ ID に非空 ID を割り当て、parentId とポストの folderIds も更新する (T7-r2 Low 9)', async () => {
  const count = await storage.importData({
    app: 'PostShelf',
    version: 2,
    exportedAt: 1,
    accounts: [{ id: 'sample_a', handle: 'sample_a', lastSeenAt: 10 }],
    folders: [
      { id: '', accountId: 'sample_a', name: '空IDの親', icon: 'ti-folder', order: 0 },
      { id: 'child_1', accountId: 'sample_a', name: '子フォルダ', icon: 'ti-folder', order: 0, parentId: '' },
    ],
    bookmarks: [bookmark('50', 'sample_a', [''], 100)],
  });
  expect(count).toBe(1);
  const folders = await storage.listFoldersOf('sample_a');
  const parent = folders.find((f) => f.name === '空IDの親');
  const child = folders.find((f) => f.id === 'child_1');
  expect(parent?.id).toBeTruthy();
  expect(parent?.id).not.toBe('');
  expect(child?.parentId).toBe(parent?.id);
  const bm = await storage.getBookmarkOf('sample_a', '50');
  expect(bm?.folderIds).toContain(parent?.id);
  expect(bm?.folderIds).not.toContain('');
});

it('navigator.locks が無いときは、そのまま書き込む (jsdom などの環境)', async () => {
  const folder = await storage.createFolder({ name: '架空の棚' });
  expect(folder.name).toBe('架空の棚');
});

it('ロックの中で処理が失敗しても、次の書き込みは止まらない', async () => {
  extensionPage();
  let calls = 0;
  const request = vi.fn(async (_name: string, callback: () => unknown) => {
    calls++;
    if (calls === 1) throw new Error('ロックの失敗');
    return callback();
  });
  Object.defineProperty(navigator, 'locks', { value: { request }, configurable: true });
  await expect(storage.createFolder({ name: '一回目' })).rejects.toThrow();
  const second = await storage.createFolder({ name: '二回目' });
  expect(second.name).toBe('二回目');
});

it('存在しないアカウントへのフォルダ作成は NOT_FOUND で拒否する', async () => {
  await expect(storage.createFolderOf('sample_gone', { name: '架空の棚' }, undefined, true))
    .rejects.toMatchObject({ code: 'NOT_FOUND' });
});

it('書き込み直前にアカウントが削除されていたら、フォルダを作らない (削除との競合)', async () => {
  const guard = () => {
    delete data.accounts.sample_a;
  };
  await expect(storage.createFolderOf('sample_a', { name: '架空の棚' }, guard, true))
    .rejects.toMatchObject({ code: 'NOT_FOUND' });
  expect((await storage.listFolders()).some((f) => f.name === '架空の棚')).toBe(false);
});

it('保存 (set) の直前の確認で止まったら、フォルダを作らない (読み出しの間に設定がオフになった場合)', async () => {
  let calls = 0;
  // 1 回目 (読み出しの前) は通し、2 回目 (保存の直前) で止める
  const guard = () => {
    calls++;
    if (calls >= 2) throw new Error('連携がオフになった');
  };
  await expect(storage.createFolderOf('sample_a', { name: '架空の棚' }, guard, false)).rejects.toThrow('連携がオフになった');
  expect(calls).toBe(2);
  expect((await storage.listFolders()).some((f) => f.name === '架空の棚')).toBe(false);
});

it('アカウント未設定 (unknown) に、データがあれば、フォルダ作成を許可する', async () => {
  seedBookmarks(data, [bookmark('u1', UNKNOWN_ACCOUNT_ID, [], 10)]);
  const folder = await storage.createFolderOf(UNKNOWN_ACCOUNT_ID, { name: '架空の棚' }, undefined, true);
  expect(folder.accountId).toBe(UNKNOWN_ACCOUNT_ID);
});

it('アカウント未設定 (unknown) にデータが無ければ、フォルダ作成は NOT_FOUND で拒否する', async () => {
  await expect(storage.createFolderOf(UNKNOWN_ACCOUNT_ID, { name: '架空の棚' }, undefined, true))
    .rejects.toMatchObject({ code: 'NOT_FOUND' });
});

it('保存は、設定のロックの中で、確認 (guard) のあとに set を行う (ロックの順は storage → settings)', async () => {
  extensionPage();
  const events: string[] = [];
  const request = vi.fn(async (name: string, callback: () => unknown) => {
    events.push(`start:${name}`);
    const result = await callback();
    events.push(`end:${name}`);
    return result;
  });
  Object.defineProperty(navigator, 'locks', { value: { request }, configurable: true });
  const realSet = chrome.storage.local.set;
  vi.spyOn(chrome.storage.local, 'set').mockImplementation(async (items: Record<string, unknown>) => {
    events.push('set');
    return realSet(items);
  });
  await storage.createFolderOf('sample_a', { name: '架空の棚' }, () => {
    events.push('guard');
  });
  const settingsStart = events.indexOf('start:postshelf:settings');
  expect(events.indexOf('start:postshelf:storage')).toBeLessThan(settingsStart);
  expect(events.indexOf('guard', settingsStart)).toBeGreaterThan(settingsStart);
  expect(events.indexOf('set', settingsStart)).toBeGreaterThan(events.indexOf('guard', settingsStart));
  expect(events.indexOf('end:postshelf:settings')).toBeGreaterThan(events.indexOf('set', settingsStart));
});

it('フォルダだけがある unknown へのフォルダ作成は成功する (list_accounts の集合と同じ判定)', async () => {
  data.folders = [{ id: 'sample_u', accountId: UNKNOWN_ACCOUNT_ID, name: '架空の未分類棚', icon: 'ti-folder', order: 0 }];
  const folder = await storage.createFolderOf(UNKNOWN_ACCOUNT_ID, { name: '架空の棚' }, undefined, true);
  expect(folder.accountId).toBe(UNKNOWN_ACCOUNT_ID);
});

it('ブックマークだけが存在するアカウントへのフォルダ作成は成功する (list_accounts の集合と同じ判定)', async () => {
  seedBookmarks(data, [bookmark('b1', 'sample_only_bm', [], 10)]);
  const folder = await storage.createFolderOf('sample_only_bm', { name: '架空の棚' }, undefined, true);
  expect(folder.accountId).toBe('sample_only_bm');
});

it('フォルダを外すと、その子孫もすべて外れる (子孫の展開を 1 回の走査で行う)', async () => {
  data.folders = [
    { id: 'sample_p1', accountId: 'sample_a', name: '架空の親', icon: 'ti-folder', order: 0 },
    { id: 'sample_p2', accountId: 'sample_a', name: '架空の子', icon: 'ti-folder', order: 0, parentId: 'sample_p1' },
    { id: 'sample_p3', accountId: 'sample_a', name: '架空の孫', icon: 'ti-folder', order: 0, parentId: 'sample_p2' },
  ];
  seedBookmarks(data, [bookmark('t1', 'sample_a', ['sample_p3'], 10)]);
  await storage.changeFoldersOf('sample_a', ['t1'], { remove: ['sample_p1'] });
  // 全部外れたら、受け皿の「未分類」に入る
  expect((await storage.getBookmarkOf('sample_a', 't1'))?.folderIds).toEqual([INBOX_ID]);
});
