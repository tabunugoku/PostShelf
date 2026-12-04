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
  expect(saved.status).toBe('ok');
  expect(saved.status === 'ok' ? [...saved.bookmark.folderIds].sort() : []).toEqual(['sample_f2', 'sample_f3']);
});

it('patchBookmarkFolders は親を外すとき最新ツリーで子孫を再展開せず、後から MCP が追加した子と祖先を保つ (T7-r3 Medium 2)', async () => {
  data.folders = [
    { id: 'sample_parent', accountId: 'sample_a', name: '親棚', icon: 'ti-folder', order: 0 },
    { id: 'sample_child_new', accountId: 'sample_a', name: '新しい子', icon: 'ti-folder', order: 0, parentId: 'sample_parent' },
  ];
  const snap = bookmark('t1', 'sample_a', ['sample_parent'], 10).snapshot;
  seedBookmarks(data, [bookmark('t1', 'sample_a', ['sample_parent'], 10)]);
  // ポップオーバーを開いたあとに MCP が新しい子フォルダへ追加する
  await storage.changeFoldersOf('sample_a', ['t1'], { add: ['sample_child_new'] });
  // 画面上は親だけを外した差分 (remove: ['sample_parent']) を送る
  const saved = await storage.patchBookmarkFolders('t1', { add: [], remove: ['sample_parent'] }, snap);
  expect(saved.status).toBe('ok');
  if (saved.status === 'ok') {
    expect(saved.bookmark.folderIds).toContain('sample_child_new');
    expect(saved.bookmark.folderIds).toContain('sample_parent');
  }
});

it('patchBookmarkFolders は削除済みのフォルダ ID を add で渡されても再所属させない (T7-r4 Low 1)', async () => {
  data.folders = [{ id: 'sample_alive', accountId: 'sample_a', name: '残存棚', icon: 'ti-folder', order: 0 }];
  const snap = bookmark('t1', 'sample_a', ['sample_alive'], 10).snapshot;
  seedBookmarks(data, [bookmark('t1', 'sample_a', ['sample_alive'], 10)]);
  const saved = await storage.patchBookmarkFolders('t1', { add: ['sample_deleted'], remove: [] }, snap);
  expect(saved.status).toBe('ok');
  if (saved.status === 'ok') expect(saved.bookmark.folderIds).toEqual(['sample_alive']);
});

it('handleStorageOp はサニタイズ済みの snapshot を保存する (不正画像 URL と未知フィールドを落とす) (T7-r4 Low 3)', async () => {
  const res = await handleStorageOp('setBookmarkFolders', {
    accountId: 'sample_a',
    tweetId: '77',
    folderIds: [],
    snapshot: {
      text: '架空',
      author: 'Sample',
      handle: '@sample',
      url: 'https://x.com/sample/status/77',
      media: ['https://pbs.twimg.com/media/ok.jpg', 'https://evil.example/x.jpg'],
      extraSecret: 'must-be-dropped',
    },
  });
  expect(res.ok).toBe(true);
  const stored = await storage.getBookmarkOf('sample_a', '77');
  expect(stored?.snapshot.media).toEqual(['https://pbs.twimg.com/media/ok.jpg']);
  expect((stored?.snapshot as any).extraSecret).toBeUndefined();
});

it('スキーマ 3 に残った旧空 ID フォルダも runStorageMigration で衝突なく修復する (T7-r4 Low 2)', async () => {
  data.schemaVersion = 3;
  data.folders = [
    { id: storage.EMPTY_FOLDER_ID_FALLBACK, accountId: 'sample_a', name: '既存の衝突棚', icon: 'ti-folder', order: 0 },
    { id: '', accountId: 'sample_a', name: '旧空ID棚', icon: 'ti-folder', order: 1 },
  ];
  seedBookmarks(data, [bookmark('88', 'sample_a', [''], 10)]);
  await storage.runStorageMigration();
  const folders = await storage.listFoldersOf('sample_a');
  expect(folders.some((f) => f.id === '')).toBe(false);
  expect(folders.find((f) => f.name === '既存の衝突棚')?.id).toBe(storage.EMPTY_FOLDER_ID_FALLBACK);
  const repaired = folders.find((f) => f.name === '旧空ID棚');
  expect(repaired?.id).toBe(`${storage.EMPTY_FOLDER_ID_FALLBACK}_2`);
  expect((await storage.getBookmarkOf('sample_a', '88'))?.folderIds).toEqual([`${storage.EMPTY_FOLDER_ID_FALLBACK}_2`]);
});

it('handleStorageOp は不正な入れ子 snapshot・quote・segments・FillView 必須欠落・コロン付きキー ID を拒否する (T7-r2/r3 Low)', async () => {
  const badKey = await handleStorageOp('removeBookmark', { accountId: 'bad:acc', tweetId: '1' });
  expect(badKey.ok).toBe(false);
  const badUrl = await handleStorageOp('setBookmarkFolders', {
    accountId: 'sample_a',
    tweetId: '1',
    folderIds: [],
    snapshot: { text: 'a', author: 'b', handle: '@c', media: [], url: 'javascript:alert(1)' },
  });
  expect(badUrl.ok).toBe(false);
  // 不正な quote / segments は項目だけ落とし、本文の保存自体は成功させる (Opus M5)
  const badQuote = await handleStorageOp('setBookmarkFolders', {
    accountId: 'sample_a',
    tweetId: '1',
    folderIds: [],
    snapshot: {
      text: 'a', author: 'b', handle: '@c', media: [], url: 'https://x.com/sample/status/1',
      quote: { author: 'q', handle: '@q', text: 't', media: [], url: 'javascript:alert(1)' },
    },
  });
  expect(badQuote.ok).toBe(true);
  expect((await storage.getBookmarkOf('sample_a', '1'))?.snapshot.quote).toBeUndefined();
  const badSegments = await handleStorageOp('refreshFullText', {
    accountId: 'sample_a',
    tweetId: '1',
    full: { text: 'a', segments: [{ t: 'link', text: 'x', url: 'javascript:alert(1)' }] },
  });
  expect(badSegments.ok).toBe(true);
  expect((await storage.getBookmarkOf('sample_a', '1'))?.snapshot.segments).toBeUndefined();
  const badFill = await handleStorageOp('fillMissing', {
    accountId: 'sample_a',
    items: [{ tweetId: '1', snapshot: { avatar: 'https://pbs.twimg.com/a.jpg' } }],
  });
  expect(badFill.ok).toBe(false);
});

it('setLocalMigrationRunner が拒否したときは 30 秒待たず即座に失敗を返し、次の操作で再試行できる (T7-r3 Low 2)', async () => {
  await chrome.storage.local.set({ schemaVersion: 2, folders: [], bookmarks: {} });
  let attempts = 0;
  storage.setLocalMigrationRunner(async () => {
    attempts++;
    if (attempts === 1) throw new Error('transient migration failure');
    await chrome.storage.local.set({ schemaVersion: 3 });
    await chrome.storage.local.remove('bookmarks');
  });
  try {
    await expect(storage.exportData()).rejects.toThrow('transient migration failure');
    expect(attempts).toBe(1);
    const out = await storage.exportData();
    expect(attempts).toBe(2);
    expect(out.version).toBe(2);
  } finally {
    storage.setLocalMigrationRunner(null);
  }
});

it('setLocalMigrationRunner が登録されていれば、ensureMigrated の再試行は sendMessage を使わず直接呼ぶ (T7-r2 Medium 3)', async () => {
  const sendSpy = vi.fn(async () => undefined);
  (chrome.runtime as any).sendMessage = sendSpy;
  await chrome.storage.local.set({ schemaVersion: 2, folders: [], bookmarks: {} });
  let localCalled = 0;
  storage.setLocalMigrationRunner(async () => {
    localCalled++;
    await chrome.storage.local.set({ schemaVersion: 3 });
    await chrome.storage.local.remove('bookmarks');
  });
  try {
    await storage.exportData();
    expect(localCalled).toBe(1);
    expect(sendSpy).not.toHaveBeenCalled();
  } finally {
    storage.setLocalMigrationRunner(null);
  }
});

it('importData は空文字のフォルダ ID を安定した非空 ID へ置き換え、再取り込みでも重複せず既存空 ID も修復する (T7-r2/r3 Low)', async () => {
  data.folders = [{ id: '', accountId: 'sample_a', name: '既存の空ID棚', icon: 'ti-folder', order: 0 }];
  const backup = {
    app: 'PostShelf',
    version: 2,
    exportedAt: 1,
    accounts: [{ id: 'sample_a', handle: 'sample_a', lastSeenAt: 10 }],
    folders: [
      { id: '', accountId: 'sample_a', name: '空IDの親', icon: 'ti-folder', order: 0 },
      { id: 'child_1', accountId: 'sample_a', name: '子フォルダ', icon: 'ti-folder', order: 0, parentId: '' },
    ],
    bookmarks: [bookmark('50', 'sample_a', [''], 100)],
  };
  expect(await storage.importData(backup)).toBe(1);
  // 同じバックアップをもう一度取り込んでもフォルダが増えない
  expect(await storage.importData(backup)).toBe(1);
  const folders = await storage.listFoldersOf('sample_a');
  expect(folders.some((f) => f.id === '')).toBe(false);
  // 既存の空 ID 棚 (別名) と取り込み空 ID 棚は出典が異なるため、別々の ID で共存する (T7-r6 Medium 1)
  expect(folders.find((f) => f.name === '既存の空ID棚')?.id).toBe(storage.EMPTY_FOLDER_ID_FALLBACK);
  const parent = folders.filter((f) => f.name === '空IDの親');
  expect(parent).toHaveLength(1);
  expect(parent[0].id).toBe(`${storage.EMPTY_FOLDER_ID_FALLBACK}_2`);
  const child = folders.find((f) => f.id === 'child_1');
  expect(child?.parentId).toBe(`${storage.EMPTY_FOLDER_ID_FALLBACK}_2`);
  const bm = await storage.getBookmarkOf('sample_a', '50');
  expect(bm?.folderIds).toContain(`${storage.EMPTY_FOLDER_ID_FALLBACK}_2`);
  expect(bm?.folderIds).not.toContain('');
});

it('assignAccount で移動元と移動先の修復済みフォルダ ID が重複しても、新 ID を振り直して親参照と所属を混在させない (T7-r6 Medium 2)', async () => {
  data.accounts.sample_b = { id: 'sample_b', handle: 'sample_b', lastSeenAt: 2 };
  data.folders = [
    { id: storage.EMPTY_FOLDER_ID_FALLBACK, accountId: 'sample_a', name: 'Aの棚', icon: 'ti-folder', order: 0 },
    { id: storage.EMPTY_FOLDER_ID_FALLBACK, accountId: 'sample_b', name: 'Bの棚', icon: 'ti-folder', order: 0 },
    { id: 'child_b', accountId: 'sample_b', name: 'Bの子', icon: 'ti-folder', order: 1, parentId: storage.EMPTY_FOLDER_ID_FALLBACK },
  ];
  seedBookmarks(data, [
    bookmark('10', 'sample_a', [storage.EMPTY_FOLDER_ID_FALLBACK], 10),
    bookmark('20', 'sample_b', ['child_b', storage.EMPTY_FOLDER_ID_FALLBACK], 20),
  ]);
  await storage.assignAccount('sample_b', 'sample_a');
  const folders = await storage.listFoldersOf('sample_a');
  const folderA = folders.find((f) => f.name === 'Aの棚');
  const folderB = folders.find((f) => f.name === 'Bの棚');
  const childB = folders.find((f) => f.id === 'child_b');
  expect(folderA?.id).toBe(storage.EMPTY_FOLDER_ID_FALLBACK);
  expect(folderB?.id).toBeTruthy();
  expect(folderB?.id).not.toBe(folderA?.id);
  expect(childB?.parentId).toBe(folderB?.id);
  expect((await storage.getBookmarkOf('sample_a', '10'))?.folderIds).toEqual([folderA!.id]);
  const bm20 = await storage.getBookmarkOf('sample_a', '20');
  expect(bm20?.folderIds).toContain(folderB!.id);
  expect(bm20?.folderIds).not.toContain(folderA!.id);
});

it('起動時の空 ID 修復で親 ID が直ったとき、子フォルダ所属ポストにも親の祖先を補う (T7-r6 Medium 7)', async () => {
  data.schemaVersion = 3;
  data.folders = [
    { id: '', accountId: 'sample_a', name: '空ID親', icon: 'ti-folder', order: 0 },
    { id: 'child_x', accountId: 'sample_a', name: '子X', icon: 'ti-folder', order: 1, parentId: '' },
  ];
  seedBookmarks(data, [bookmark('70', 'sample_a', ['child_x'], 10)]);
  await storage.runStorageMigration();
  const bm = await storage.getBookmarkOf('sample_a', '70');
  expect(bm?.folderIds).toContain('child_x');
  expect(bm?.folderIds).toContain(storage.EMPTY_FOLDER_ID_FALLBACK);
});

it('expectedGen 付き patchBookmarkFolders は別タブで削除されたポストを復活させず missing を返す (T7-r6 Medium 3)', async () => {
  data.folders = [{ id: 'sample_f1', accountId: 'sample_a', name: '棚1', icon: 'ti-folder', order: 0 }];
  const snap = bookmark('t9', 'sample_a', ['sample_f1'], 12345).snapshot;
  seedBookmarks(data, [bookmark('t9', 'sample_a', ['sample_f1'], 12345)]);
  const gen = (await storage.getBookmarkState('t9'))!.gen;
  await storage.removeBookmark('t9');
  const res = await storage.patchBookmarkFolders('t9', { add: ['sample_f1'], remove: [] }, snap, gen);
  expect(res).toEqual({ status: 'missing' });
  expect(await storage.getBookmarkOf('sample_a', 't9')).toBeUndefined();
});

it('同一アカウントに同名の既存フォルダが候補 ID にあっても上書きせず別 ID を割り当て、再取り込みでは由来対応表から再利用する (T7-r5 Medium 4)', async () => {
  data.folders = [{ id: storage.EMPTY_FOLDER_ID_FALLBACK, accountId: 'sample_a', name: '仕事', icon: 'ti-folder', order: 0 }];
  seedBookmarks(data, [bookmark('90', 'sample_a', [storage.EMPTY_FOLDER_ID_FALLBACK], 50)]);
  const backup = {
    app: 'PostShelf',
    version: 2,
    exportedAt: 1,
    accounts: [{ id: 'sample_a', handle: 'sample_a', lastSeenAt: 10 }],
    folders: [{ id: '', accountId: 'sample_a', name: '仕事', icon: 'ti-folder', order: 1 }],
    bookmarks: [bookmark('51', 'sample_a', [''], 100)],
  };
  await storage.importData(backup);
  // 同じバックアップを再取り込みしても重複しない
  await storage.importData(backup);
  const folders = await storage.listFoldersOf('sample_a');
  const existing = folders.find((f) => f.id === storage.EMPTY_FOLDER_ID_FALLBACK);
  const imported = folders.find((f) => f.id === `${storage.EMPTY_FOLDER_ID_FALLBACK}_2`);
  expect(existing?.name).toBe('仕事');
  expect(imported?.name).toBe('仕事');
  expect(folders.filter((f) => f.name === '仕事')).toHaveLength(2);
  expect((await storage.getBookmarkOf('sample_a', '90'))?.folderIds).toEqual([storage.EMPTY_FOLDER_ID_FALLBACK]);
  expect((await storage.getBookmarkOf('sample_a', '51'))?.folderIds).toEqual([`${storage.EMPTY_FOLDER_ID_FALLBACK}_2`]);
});

it('スキーマ 3 で旧 bookmarks キーと空 ID フォルダが同時に残っても、1 回の runStorageMigration で両方修復する (T7-r5 Low 1)', async () => {
  data.schemaVersion = 3;
  data.folders = [{ id: '', accountId: 'sample_a', name: '旧空ID棚', icon: 'ti-folder', order: 0 }];
  data.bookmarks = { 'sample_a:99': bookmark('99', 'sample_a', [''], 10) };
  await storage.runStorageMigration();
  expect(data.bookmarks).toBeUndefined();
  const folders = await storage.listFoldersOf('sample_a');
  expect(folders.some((f) => f.id === '')).toBe(false);
  const repaired = folders.find((f) => f.name === '旧空ID棚');
  expect(repaired?.id).toBe(storage.EMPTY_FOLDER_ID_FALLBACK);
  expect((await storage.getBookmarkOf('sample_a', '99'))?.folderIds).toEqual([storage.EMPTY_FOLDER_ID_FALLBACK]);
});

it('同一アカウントに既存の imported_empty_folder と空 ID の取り込みがあっても上書きせず別 ID を割り当てる (T7-r4 Medium 2)', async () => {
  data.folders = [{ id: storage.EMPTY_FOLDER_ID_FALLBACK, accountId: 'sample_a', name: '既存の別棚', icon: 'ti-folder', order: 0 }];
  const backup = {
    app: 'PostShelf',
    version: 2,
    exportedAt: 1,
    accounts: [{ id: 'sample_a', handle: 'sample_a', lastSeenAt: 10 }],
    folders: [{ id: '', accountId: 'sample_a', name: '取り込み空ID棚', icon: 'ti-folder', order: 1 }],
    bookmarks: [bookmark('51', 'sample_a', [''], 100)],
  };
  await storage.importData(backup);
  // 同じバックアップを再取り込みしても重複しない
  await storage.importData(backup);
  const folders = await storage.listFoldersOf('sample_a');
  expect(folders.find((f) => f.id === storage.EMPTY_FOLDER_ID_FALLBACK)?.name).toBe('既存の別棚');
  const imported = folders.filter((f) => f.name === '取り込み空ID棚');
  expect(imported).toHaveLength(1);
  expect(imported[0].id).toBe(`${storage.EMPTY_FOLDER_ID_FALLBACK}_2`);
  expect((await storage.getBookmarkOf('sample_a', '51'))?.folderIds).toEqual([`${storage.EMPTY_FOLDER_ID_FALLBACK}_2`]);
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

it('スキーマ 3 に空 ID フォルダが残るコールドスタートでも、読み書きの初回呼び出しがデッドロックせず修復を完了する (T7-r7 High 1)', async () => {
  extensionPage();
  const lockChains = new Map<string, Promise<unknown>>();
  Object.defineProperty(navigator, 'locks', {
    value: {
      request: async (name: string, callback: () => Promise<unknown>) => {
        const prev = lockChains.get(name) ?? Promise.resolve();
        const run = prev.then(() => callback(), () => callback());
        lockChains.set(name, run.catch(() => undefined));
        return run;
      },
    },
    configurable: true,
  });
  // 新しい storage モックを入れ、schemaVersion: 3 のまま空 ID フォルダが残る旧データ状態を再現する
  data = installChromeMock();
  data.schemaVersion = storage.SCHEMA_VERSION;
  data.accounts = { sample_a: { id: 'sample_a', handle: 'sample_a', lastSeenAt: 1 } };
  data.folders = [{ id: '', accountId: 'sample_a', name: '旧空ID棚', icon: 'ti-folder', order: 0 }];
  seedBookmarks(data, [bookmark('90', 'sample_a', [''], 10)]);
  storage.setLocalMigrationRunner(() => storage.runStorageMigration());
  try {
    // ロックを取る書き込み API を最初に呼んでも、ロック取得前に移行が完了するためデッドロックしない
    const created = await storage.createFolderOf('sample_a', { name: '新規棚' });
    expect(created.name).toBe('新規棚');
    const folders = await storage.listFolders();
    expect(folders.some((f) => f.id === '')).toBe(false);
    expect(folders.some((f) => f.id === storage.EMPTY_FOLDER_ID_FALLBACK && f.name === '旧空ID棚')).toBe(true);
    expect((await storage.getBookmarkOf('sample_a', '90'))?.folderIds).toEqual([storage.EMPTY_FOLDER_ID_FALLBACK]);
  } finally {
    storage.setLocalMigrationRunner(null);
  }
});

it('同名・同色・同アイコンの別バックアップの空 ID は上書きせず別 ID を割り当て、明示 ID 取り込みや削除で所有権が外れる (T7-r7 Medium 1)', async () => {
  const backupA = {
    app: 'PostShelf',
    version: 2,
    exportedAt: 1000,
    folders: [{ id: '', accountId: 'sample_a', name: '共通名', icon: 'ti-folder', color: '#3b82f6', order: 0 }],
    bookmarks: [bookmark('101', 'sample_a', [''], 100)],
  };
  const backupB = {
    app: 'PostShelf',
    version: 2,
    exportedAt: 2000,
    folders: [{ id: '', accountId: 'sample_a', name: '共通名', icon: 'ti-folder', color: '#3b82f6', order: 0 }],
    bookmarks: [bookmark('102', 'sample_a', [''], 200)],
  };
  const backupAnon = {
    app: 'PostShelf',
    version: 2,
    folders: [{ id: '', accountId: 'sample_a', name: '共通名', icon: 'ti-folder', color: '#3b82f6', order: 0 }],
    bookmarks: [bookmark('103', 'sample_a', [''], 300)],
  };
  await storage.importData(backupA);
  await storage.importData(backupB);
  await storage.importData(backupAnon);
  // 3 つの別バックアップに別々の ID が割り当てられる
  expect((await storage.getBookmarkOf('sample_a', '101'))?.folderIds).toEqual([storage.EMPTY_FOLDER_ID_FALLBACK]);
  expect((await storage.getBookmarkOf('sample_a', '102'))?.folderIds).toEqual([`${storage.EMPTY_FOLDER_ID_FALLBACK}_2`]);
  expect((await storage.getBookmarkOf('sample_a', '103'))?.folderIds).toEqual([`${storage.EMPTY_FOLDER_ID_FALLBACK}_3`]);
  // backupA を再取り込みすると同じ ID を再利用する
  await storage.importData(backupA);
  expect((await storage.getBookmarkOf('sample_a', '101'))?.folderIds).toEqual([storage.EMPTY_FOLDER_ID_FALLBACK]);
  // 明示的な非空 ID フォルダを取り込むと、その ID の所有権が移り、以降の backupA 再取り込みで上書きしない
  await storage.importData({
    app: 'PostShelf',
    version: 2,
    exportedAt: 3000,
    folders: [{ id: storage.EMPTY_FOLDER_ID_FALLBACK, accountId: 'sample_a', name: '明示フォルダ', icon: 'ti-star', order: 0 }],
    bookmarks: [],
  });
  await storage.importData(backupA);
  const folders = await storage.listFolders();
  expect(folders.find((f) => f.id === storage.EMPTY_FOLDER_ID_FALLBACK)?.name).toBe('明示フォルダ');
  expect((await storage.getBookmarkOf('sample_a', '101'))?.folderIds).toEqual([`${storage.EMPTY_FOLDER_ID_FALLBACK}_4`]);
});

it('removeBookmarkChecked は expectedGen が一致する世代だけを削除し、別世代は conflict、未保存は missing を返す (T7-r7/r8 Medium 1,4)', async () => {
  seedBookmarks(data, [bookmark('700', 'sample_a', [INBOX_ID], 2000)]);
  const gen700 = (await storage.getBookmarkState('700'))!.gen;
  // 古い世代 ('0:0:1000') を指定した削除は conflict を返し削除しない
  const conflictRes = await storage.removeBookmarkChecked('700', '0:0:1000');
  expect(conflictRes.status).toBe('conflict');
  expect((await storage.getBookmarkOf('sample_a', '700'))?.savedAt).toBe(2000);
  // 一致する世代を指定すれば removed を返し削除される
  expect(await storage.removeBookmarkChecked('700', gen700)).toEqual({ status: 'removed' });
  expect(await storage.getBookmarkOf('sample_a', '700')).toBeUndefined();
  // 未保存に対する削除は missing
  expect(await storage.removeBookmarkChecked('700', gen700)).toEqual({ status: 'missing' });
  // storageOps 経由でも expectedGen の検証と結果の引き継ぎが行われる
  seedBookmarks(data, [bookmark('701', 'sample_a', [INBOX_ID], 3000)]);
  const gen701 = (await storage.getBookmarkState('701'))!.gen;
  expect(await handleStorageOp('removeBookmark', { accountId: 'sample_a', tweetId: '701', expectedGen: 123 }))
    .toMatchObject({ ok: false });
  expect(await handleStorageOp('removeBookmark', { accountId: 'sample_a', tweetId: '701', expectedGen: '0:0:2000' }))
    .toMatchObject({ ok: true, value: { status: 'conflict' } });
  expect((await storage.getBookmarkOf('sample_a', '701'))?.savedAt).toBe(3000);
  expect(await handleStorageOp('removeBookmark', { accountId: 'sample_a', tweetId: '701', expectedGen: gen701 }))
    .toEqual({ ok: true, value: { status: 'removed' } });
  expect(await storage.getBookmarkOf('sample_a', '701')).toBeUndefined();
});

it('同じ savedAt のポストを JSON から復元しても別世代 ID が発行され、古い世代の編集・解除は conflict になる (T7-r8 Medium 2)', async () => {
  const f1 = await storage.createFolder({ name: '棚1' });
  const f2 = await storage.createFolder({ name: '棚2' });
  const snap = bookmark('810', 'sample_a', [f1.id], 5000).snapshot;
  const saved = await storage.setBookmarkFolders('810', [f1.id], snap);
  const oldGen = (await storage.getBookmarkState('810'))!.gen;
  // 同一世代の所属変更では保存世代が維持される
  const updated = await storage.patchBookmarkFolders('810', { add: [f2.id], remove: [] }, snap, oldGen);
  expect(updated.status).toBe('ok');
  if (updated.status === 'ok') expect(updated.gen).toBe(oldGen);
  // 書き出し → 削除 → 同じ JSON で復元すると savedAt は同じでも別世代になる
  const exported = await storage.exportData();
  await storage.removeBookmark('810');
  await storage.importData(exported);
  const restored = (await storage.getBookmarkState('810'))!;
  expect(restored.bookmark.savedAt).toBe(saved.savedAt);
  expect(restored.gen).not.toBe(oldGen);
  expect((await storage.patchBookmarkFolders('810', { add: [], remove: [f1.id] }, snap, oldGen)).status).toBe('conflict');
  expect((await storage.removeBookmarkChecked('810', oldGen)).status).toBe('conflict');
  expect(await storage.getBookmarkOf('sample_a', '810')).toBeDefined();
});

it('assignAccount で set 成功・remove 失敗後に移動先を削除・変更しても、再試行で古い移動元コピーが巻き戻さない (T7-r8 Medium 3)', async () => {
  data.accounts = {
    sample_a: { id: 'sample_a', handle: 'sample_a', lastSeenAt: 2 },
    sample_b: { id: 'sample_b', handle: 'sample_b', lastSeenAt: 1 },
  };
  data.folders = [
    { id: 'fa', accountId: 'sample_a', name: 'Aの棚', icon: 'ti-folder', order: 0 },
    { id: 'fb', accountId: 'sample_b', name: 'Bの棚', icon: 'ti-folder', order: 0 },
  ];
  seedBookmarks(data, [
    bookmark('t_del', 'sample_b', ['fb'], 10),
    bookmark('t_edit', 'sample_b', ['fb'], 20),
  ]);
  const realRemove = chrome.storage.local.remove;
  let failedOnce = false;
  vi.spyOn(chrome.storage.local, 'remove').mockImplementation(async (keys) => {
    if (!failedOnce) {
      failedOnce = true;
      throw new Error('remove failed after set');
    }
    return realRemove(keys);
  });
  await expect(storage.assignAccount('sample_b', 'sample_a')).rejects.toThrow('remove failed after set');
  // 移動先 (sample_a) で t_del を削除し、t_edit の所属を fa へ移して fb を外す
  await storage.removeBookmarkOf('sample_a', 't_del');
  await storage.changeFoldersOf('sample_a', ['t_edit'], { add: ['fa'], remove: ['fb'] });
  // assignAccount を再試行しても、すでに反映済みの sample_b 側コピーを削除するだけで移動先を巻き戻さない
  await storage.assignAccount('sample_b', 'sample_a');
  expect(await storage.getBookmarkOf('sample_a', 't_del')).toBeUndefined();
  expect((await storage.getBookmarkOf('sample_a', 't_edit'))?.folderIds).toEqual(['fa']);
  expect(await storage.getBookmarkOf('sample_b', 't_del')).toBeUndefined();
  expect(await storage.getBookmarkOf('sample_b', 't_edit')).toBeUndefined();
  expect(data.assignAccountRemap).toBeUndefined();
});

it('exportedAt やフォルダ・ポスト ID・時刻・所属が同じでも本文 (snapshot) が異なる別バックアップの空 ID は衝突しない (T7-r8 Medium 5)', async () => {
  const b1 = bookmark('901', 'sample_a', [''], 500);
  const b2 = { ...bookmark('901', 'sample_a', [''], 500), snapshot: { ...b1.snapshot, text: '別のバックアップ本文' } };
  const backup1 = {
    app: 'PostShelf',
    version: 2,
    folders: [{ id: '', accountId: 'sample_a', name: '共通', icon: 'ti-folder', order: 0 }],
    bookmarks: [b1],
  };
  const backup2 = {
    app: 'PostShelf',
    version: 2,
    folders: [{ id: '', accountId: 'sample_a', name: '共通', icon: 'ti-folder', order: 0 }],
    bookmarks: [b2],
  };
  await storage.importData(backup1);
  await storage.importData(backup2);
  const folders = await storage.listFolders();
  expect(folders.some((f) => f.id === storage.EMPTY_FOLDER_ID_FALLBACK)).toBe(true);
  expect(folders.some((f) => f.id === `${storage.EMPTY_FOLDER_ID_FALLBACK}_2`)).toBe(true);
});

it('旧スキーマで folderIdsRepaired: true と空 ID フォルダが同居していても移行で修復し、初回操作がタイムアウトしない (T7-r8 Medium 6)', async () => {
  data = installChromeMock();
  data.schemaVersion = 2;
  data.folderIdsRepaired = true;
  data.accounts = { sample_a: { id: 'sample_a', handle: 'sample_a', lastSeenAt: 1 } };
  data.folders = [{ id: '', accountId: 'sample_a', name: '旧空ID棚', icon: 'ti-folder', order: 0 }];
  data.bookmarks = { 'sample_a:99': bookmark('99', 'sample_a', [''], 10) };
  storage.setLocalMigrationRunner(() => storage.runStorageMigration());
  try {
    const folders = await storage.listFolders();
    expect(folders.some((f) => f.id === '')).toBe(false);
    expect(folders.some((f) => f.id === storage.EMPTY_FOLDER_ID_FALLBACK)).toBe(true);
    expect((await storage.getBookmarkOf('sample_a', '99'))?.folderIds).toEqual([storage.EMPTY_FOLDER_ID_FALLBACK]);
  } finally {
    storage.setLocalMigrationRunner(null);
  }
});

it('assignAccount 再試行前に世代表が圧縮されても巻き戻さず、移動元で全文更新があれば移動先へ引き継ぐ (T7-r9 Medium 1,2)', async () => {
  data.accounts = {
    sample_a: { id: 'sample_a', handle: 'sample_a', lastSeenAt: 2 },
    sample_b: { id: 'sample_b', handle: 'sample_b', lastSeenAt: 1 },
  };
  data.folders = [
    { id: 'fa', accountId: 'sample_a', name: 'Aの棚', icon: 'ti-folder', order: 0 },
    { id: 'fb', accountId: 'sample_b', name: 'Bの棚', icon: 'ti-folder', order: 0 },
  ];
  const trunc = {
    ...bookmark('t_full', 'sample_b', ['fb'], 20),
    snapshot: { ...bookmark('t_full', 'sample_b', ['fb'], 20).snapshot, text: '短い本文', truncated: true },
  };
  seedBookmarks(data, [bookmark('t_del', 'sample_b', ['fb'], 10), trunc]);
  const realRemove = chrome.storage.local.remove;
  let failedOnce = false;
  vi.spyOn(chrome.storage.local, 'remove').mockImplementation(async (keys) => {
    if (!failedOnce) {
      failedOnce = true;
      throw new Error('remove failed after set');
    }
    return realRemove(keys);
  });
  await expect(storage.assignAccount('sample_b', 'sample_a')).rejects.toThrow('remove failed after set');
  // 移動先で t_del を削除し、さらに世代表が圧縮された状態 (epoch 進行 + genMap 空) を作る
  await storage.removeBookmarkOf('sample_a', 't_del');
  await chrome.storage.local.set({ bookmarkGenEpoch: 9, bookmarkGenMap: {} });
  // 移動元の残存 t_full に全文取得が反映される
  expect(await storage.refreshFullText('sample_b', 't_full', { text: '全文取得された長い架空本文' })).toBe(true);
  // 再試行: t_del は復活せず、t_full の全文は移動先へ引き継がれる
  await storage.assignAccount('sample_b', 'sample_a');
  expect(await storage.getBookmarkOf('sample_a', 't_del')).toBeUndefined();
  const movedFull = await storage.getBookmarkOf('sample_a', 't_full');
  expect(movedFull?.snapshot.text).toBe('全文取得された長い架空本文');
  expect(movedFull?.snapshot.truncated).toBe(false);
});

it('restoreBookmarks の Undo 復元でも世代が進み、同じ savedAt の古い画面の編集は conflict になる (T7-r9 Medium 5)', async () => {
  const f1 = await storage.createFolder({ name: '棚1' });
  const f2 = await storage.createFolder({ name: '棚2' });
  const snap = bookmark('820', 'sample_a', [f1.id], 5000).snapshot;
  await storage.setBookmarkFolders('820', [f1.id], snap);
  const undo = await storage.addToFolders(['820'], [f2.id]);
  const beforeUndoGen = (await storage.getBookmarkState('820'))!.gen;
  await storage.restoreBookmarks(undo);
  const afterUndoGen = (await storage.getBookmarkState('820'))!.gen;
  expect(afterUndoGen).not.toBe(beforeUndoGen);
  expect((await storage.patchBookmarkFolders('820', { add: [f2.id], remove: [] }, snap, beforeUndoGen)).status).toBe('conflict');
});

it('旧スキーマの旧 bookmarks なし空 ID と、旧 bookmarks あり親子空 ID の両方を修復し祖先も補う (T7-r9 Medium 6)', async () => {
  // (a) schemaVersion: 2、旧 bookmarks キーなし、空 ID フォルダあり
  data = installChromeMock();
  data.schemaVersion = 2;
  data.accounts = { sample_a: { id: 'sample_a', handle: 'sample_a', lastSeenAt: 1 } };
  data.folders = [{ id: '', accountId: 'sample_a', name: '旧空ID', icon: 'ti-folder', order: 0 }];
  storage.setLocalMigrationRunner(() => storage.runStorageMigration());
  try {
    const foldersA = await storage.listFolders();
    expect(foldersA.some((f) => f.id === '')).toBe(false);
    expect(foldersA.some((f) => f.id === storage.EMPTY_FOLDER_ID_FALLBACK)).toBe(true);
  } finally {
    storage.setLocalMigrationRunner(null);
  }
  // (b) schemaVersion: 2、旧 bookmarks キーあり、空 ID 親 + 子フォルダの祖先補完
  data = installChromeMock();
  data.schemaVersion = 2;
  data.accounts = { sample_a: { id: 'sample_a', handle: 'sample_a', lastSeenAt: 1 } };
  data.folders = [
    { id: '', accountId: 'sample_a', name: '空ID親', icon: 'ti-folder', order: 0 },
    { id: 'child_m6', accountId: 'sample_a', name: '子M6', icon: 'ti-folder', order: 1, parentId: '' },
  ];
  data.bookmarks = { 'sample_a:98': bookmark('98', 'sample_a', ['child_m6'], 10) };
  storage.setLocalMigrationRunner(() => storage.runStorageMigration());
  try {
    const bm = await storage.getBookmarkOf('sample_a', '98');
    expect(bm?.folderIds).toContain('child_m6');
    expect(bm?.folderIds).toContain(storage.EMPTY_FOLDER_ID_FALLBACK);
  } finally {
    storage.setLocalMigrationRunner(null);
  }
});

it('assignAccount 再試行時に移動元の本文更新だけで移動先のフォルダ解除を戻さず、移動先削除も復活させない (T7-r10 Medium 1)', async () => {
  data.accounts = {
    sample_a: { id: 'sample_a', handle: 'sample_a', lastSeenAt: 2 },
    sample_b: { id: 'sample_b', handle: 'sample_b', lastSeenAt: 1 },
  };
  data.folders = [
    { id: 'fa', accountId: 'sample_a', name: 'Aの棚', icon: 'ti-folder', order: 0 },
    { id: 'fb', accountId: 'sample_b', name: 'Bの棚', icon: 'ti-folder', order: 0 },
  ];
  const trunc = (id: string) => ({
    ...bookmark(id, 'sample_b', ['fb'], 20),
    snapshot: { ...bookmark(id, 'sample_b', ['fb'], 20).snapshot, text: '短い本文', truncated: true },
  });
  seedBookmarks(data, [trunc('t_keep'), trunc('t_gone')]);
  const realRemove = chrome.storage.local.remove;
  let failedOnce = false;
  vi.spyOn(chrome.storage.local, 'remove').mockImplementation(async (keys) => {
    if (!failedOnce) {
      failedOnce = true;
      throw new Error('remove failed');
    }
    return realRemove(keys);
  });
  await expect(storage.assignAccount('sample_b', 'sample_a')).rejects.toThrow('remove failed');
  // 移動先で t_keep を fa へ移して fb を外し、t_gone は削除する
  await storage.changeFoldersOf('sample_a', ['t_keep'], { add: ['fa'], remove: ['fb'] });
  await storage.removeBookmarkOf('sample_a', 't_gone');
  // 移動元で両方の全文を更新したあと再試行する
  await storage.refreshFullText('sample_b', 't_keep', { text: '全文取得された長い架空本文1' });
  await storage.refreshFullText('sample_b', 't_gone', { text: '全文取得された長い架空本文2' });
  await storage.assignAccount('sample_b', 'sample_a');
  // t_keep は本文だけ更新され fb は戻らない。t_gone は復活しない
  const kept = await storage.getBookmarkOf('sample_a', 't_keep');
  expect(kept?.folderIds).toEqual(['fa']);
  expect(kept?.snapshot.text).toBe('全文取得された長い架空本文1');
  expect(await storage.getBookmarkOf('sample_a', 't_gone')).toBeUndefined();
});

it('assignAccount 失敗後に移動元の残存ポストを削除→Undo 復元したら移動済み印が外れ再試行で移動先へ移る (T7-r10 Medium 2)', async () => {
  data.accounts = {
    sample_a: { id: 'sample_a', handle: 'sample_a', lastSeenAt: 2 },
    sample_b: { id: 'sample_b', handle: 'sample_b', lastSeenAt: 1 },
  };
  data.folders = [
    { id: 'fb', accountId: 'sample_b', name: 'Bの棚', icon: 'ti-folder', order: 0 },
  ];
  seedBookmarks(data, [bookmark('t_undo', 'sample_b', ['fb'], 30)]);
  const realRemove = chrome.storage.local.remove;
  let failedOnce = false;
  vi.spyOn(chrome.storage.local, 'remove').mockImplementation(async (keys) => {
    if (!failedOnce) {
      failedOnce = true;
      throw new Error('remove failed');
    }
    return realRemove(keys);
  });
  await expect(storage.assignAccount('sample_b', 'sample_a')).rejects.toThrow('remove failed');
  await storage.removeBookmarkOf('sample_a', 't_undo');
  // 移動元で削除 → Undo 復元
  storage.setAccountScope('sample_b');
  const undo = await storage.deleteBookmarks(['t_undo']);
  await storage.restoreBookmarks(undo);
  // 再試行すると、新しく復元された t_undo が移動先へ移る
  await storage.assignAccount('sample_b', 'sample_a');
  expect(await storage.getBookmarkOf('sample_a', 't_undo')).toBeDefined();
});

it('管理画面の一括追加のあとに MCP が別フォルダを追加してから Undo しても、MCP が追加したフォルダを消さない (T7-r10 Medium 4)', async () => {
  const f1 = await storage.createFolder({ name: '棚1' });
  const fA = await storage.createFolder({ name: '棚A' });
  const fB = await storage.createFolder({ name: '棚B' });
  seedBookmarks(data, [bookmark('830', 'sample_a', [f1.id], 500)]);
  const undo = await storage.addToFolders(['830'], [fA.id]);
  // MCP が別フォルダ B を追加する
  await storage.changeFoldersOf('sample_a', ['830'], { add: [fB.id] });
  // 管理画面で Undo しても棚 A だけが外れ、棚 1 と棚 B は残る
  await storage.restoreBookmarks(undo);
  const after = await storage.getBookmarkOf('sample_a', '830');
  expect([...(after?.folderIds ?? [])].sort()).toEqual([f1.id, fB.id].sort());
});

it('baseFolderIds 付き setBookmarkFolders は並行する MCP のフォルダ追加を消さない (Opus H2)', async () => {
  const f1 = await storage.createFolder({ name: '棚1' });
  const f2 = await storage.createFolder({ name: '棚2' });
  const fMcp = await storage.createFolder({ name: 'MCP棚' });
  const snap = bookmark('840', 'sample_a', [f1.id], 500).snapshot;
  await storage.setBookmarkFolders('840', [f1.id], snap);
  // MCP が並行して fMcp を追加する
  await storage.changeFoldersOf('sample_a', ['840'], { add: [fMcp.id] });
  // 仕分け・SaveCurrent 側が旧選択 [f1.id] を基準に [f1.id, f2.id] へ更新しても fMcp が残る
  const saved = await storage.setBookmarkFolders('840', [f1.id, f2.id], snap, [f1.id]);
  expect([...saved.folderIds].sort()).toEqual([f1.id, f2.id, fMcp.id].sort());
});

it('同じアカウントに空 ID フォルダが 2 つある壊れたバックアップでも別々の ID を割り当て重複させない (Opus M1)', async () => {
  const backup = {
    app: 'PostShelf',
    version: 2,
    exportedAt: 7000,
    folders: [
      { id: '', accountId: 'sample_a', name: '空棚A', icon: 'ti-folder', order: 0 },
      { id: '', accountId: 'sample_a', name: '空棚B', icon: 'ti-star', order: 1 },
    ],
    bookmarks: [bookmark('850', 'sample_a', [''], 100)],
  };
  await storage.importData(backup);
  const folders = (await storage.listFolders()).filter((f) => f.name === '空棚A' || f.name === '空棚B');
  expect(folders).toHaveLength(2);
  expect(folders[0].id).not.toBe(folders[1].id);
  expect(folders.every((f) => f.id !== '')).toBe(true);
});

it('storageOps の parseValidSnapshot / refreshFullText は不正な segments・quote だけを落とし本文の保存を通す (Opus M5)', async () => {
  const tooManySegments = Array.from({ length: 2005 }, () => ({ t: 'text', v: 'a' }));
  const res = await handleStorageOp('patchBookmarkFolders', {
    accountId: 'sample_a',
    tweetId: '860',
    change: { add: [INBOX_ID], remove: [] },
    snapshot: {
      text: '長い架空本文',
      author: 'Sample',
      handle: '@sample',
      url: 'https://x.com/sample/status/860',
      media: [],
      segments: tooManySegments,
      quote: { author: 123 },
      truncated: true,
    },
  });
  expect(res.ok).toBe(true);
  const saved = await storage.getBookmarkOf('sample_a', '860');
  expect(saved?.snapshot.text).toBe('長い架空本文');
  expect(saved?.snapshot.segments).toBeUndefined();
  expect(saved?.snapshot.quote).toBeUndefined();
  const ft = await handleStorageOp('refreshFullText', {
    accountId: 'sample_a',
    tweetId: '860',
    full: { text: '全文取得された非常に長い架空本文', segments: tooManySegments },
  });
  expect(ft).toEqual({ ok: true, value: true });
  expect((await storage.getBookmarkOf('sample_a', '860'))?.snapshot.text).toBe('全文取得された非常に長い架空本文');
});

it('assignAccount で set 成功・remove 失敗後に再試行しても、保存済みの ID 対応で旧フォルダ ID の誤結合を防ぐ (T7-r7 Medium 5)', async () => {
  data.accounts = {
    sample_a: { id: 'sample_a', handle: 'sample_a', lastSeenAt: 2 },
    sample_b: { id: 'sample_b', handle: 'sample_b', lastSeenAt: 1 },
  };
  data.folders = [
    { id: storage.EMPTY_FOLDER_ID_FALLBACK, accountId: 'sample_a', name: 'Aの棚', icon: 'ti-folder', order: 0 },
    { id: storage.EMPTY_FOLDER_ID_FALLBACK, accountId: 'sample_b', name: 'Bの棚', icon: 'ti-folder', order: 0 },
  ];
  seedBookmarks(data, [
    bookmark('t_a', 'sample_a', [storage.EMPTY_FOLDER_ID_FALLBACK], 10),
    bookmark('t_b', 'sample_b', [storage.EMPTY_FOLDER_ID_FALLBACK], 20),
  ]);
  const realRemove = chrome.storage.local.remove;
  let failedOnce = false;
  vi.spyOn(chrome.storage.local, 'remove').mockImplementation(async (keys) => {
    if (!failedOnce) {
      failedOnce = true;
      throw new Error('remove failed after set');
    }
    return realRemove(keys);
  });
  await expect(storage.assignAccount('sample_b', 'sample_a')).rejects.toThrow('remove failed after set');
  // 失敗後は移動先の再割り当てフォルダがすでに存在し、移動元ブックマークだけが残っている
  const destFoldersAfterFail = (data.folders as { id: string; accountId: string; name: string }[]).filter((f) => f.accountId === 'sample_a');
  const remappedB = destFoldersAfterFail.find((f) => f.name === 'Bの棚')!;
  expect(remappedB).toBeDefined();
  expect(remappedB.id).not.toBe(storage.EMPTY_FOLDER_ID_FALLBACK);
  // 再試行すると、残っていた sample_b のブックマークも A の棚ではなく B の棚 (remappedB.id) へ正しく紐づく
  await storage.assignAccount('sample_b', 'sample_a');
  expect((await storage.getBookmarkOf('sample_a', 't_b'))?.folderIds).toEqual([remappedB.id]);
  expect((await storage.getBookmarkOf('sample_a', 't_a'))?.folderIds).toEqual([storage.EMPTY_FOLDER_ID_FALLBACK]);
  // 完了後は一時記録 assignAccountRemap が削除されている
  expect(data.assignAccountRemap).toBeUndefined();
});
