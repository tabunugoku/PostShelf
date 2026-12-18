// 版: v86
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  McpBridge,
  MCP_CONNECT_TIMEOUT_MS,
  MCP_EXPORT_CHUNK_BYTES,
  MCP_MAX_RECONNECTS,
  MCP_RESPONSE_MAX_BYTES,
  MCP_RETRY_RESET_MS,
  splitByUtf8Bytes,
  type McpBridgeDeps,
  type NativePort,
} from '../src/background/mcpbridge';
import { getSettings, updateSettings, type Settings } from '../src/shared/settings';
import * as storage from '../src/shared/storage';
import { INBOX_ID, type Bookmark, type Folder } from '../src/shared/models';
import { installChromeMock } from './chrome-mock';
import { seedBookmarks } from './stored-bookmarks';

// host_status を待つタイマー (接続の上限) と、回数を戻すタイマーは除き、再接続の予定だけを数える
const retryTimers = <T extends { ms: number }>(timers: T[]): T[] =>
  timers.filter((t) => t.ms !== MCP_CONNECT_TIMEOUT_MS && t.ms !== MCP_RETRY_RESET_MS);

const flush = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

/** ホストとの Native Messaging の偽のポート。送ったメッセージを記録し、ホストからのメッセージを流せる */
function fakePort() {
  const posted: any[] = [];
  let onMsg: ((m: unknown) => void) | null = null;
  let onDisc: (() => void) | null = null;
  const port = {
    posted,
    disconnected: 0,
    postMessage(m: unknown) {
      posted.push(m);
    },
    disconnect() {
      port.disconnected++;
    },
    onMessage: {
      addListener(cb: (m: unknown) => void) {
        onMsg = cb;
      },
    },
    onDisconnect: {
      addListener(cb: () => void) {
        onDisc = cb;
      },
    },
    /** ホストからメッセージが届いた (host_status で profileId を省略した既存テストは、直近の config の profileId を自動エコーする) */
    emit: (m: unknown) => {
      if (m && typeof m === 'object' && (m as any).type === 'host_status' && !('profileId' in m)) {
        const lastCfg = [...posted].reverse().find((p) => p.type === 'config');
        if (lastCfg?.profileId) {
          onMsg?.({ ...(m as Record<string, unknown>), profileId: lastCfg.profileId });
          return;
        }
      }
      onMsg?.(m);
    },
    /** ホストとの接続が切れた */
    drop: () => onDisc?.(),
  };
  return port;
}

type FakePort = ReturnType<typeof fakePort>;

/** 偽の依存。connectNative・タイマー・権限・切断の理由を、テストから操る */
function setup() {
  const ports: FakePort[] = [];
  const timers: { fn: () => void; ms: number }[] = [];
  const state = {
    lastError: undefined as string | undefined,
    permitted: true,
    settingsCb: null as ((s: Settings) => void) | null,
    permissionCb: null as ((removed: string[]) => void) | null,
  };
  const deps: McpBridgeDeps = {
    connectNative: vi.fn((_name: string) => {
      const p = fakePort();
      ports.push(p);
      return p as unknown as NativePort;
    }),
    hasPermission: async () => state.permitted,
    getSettings,
    onSettingsChanged: (cb) => {
      state.settingsCb = cb;
      return () => {};
    },
    setTimer: (fn, ms) => {
      timers.push({ fn, ms });
      return timers.length;
    },
    clearTimer: vi.fn(),
    lastErrorMessage: () => state.lastError,
    publish: vi.fn(),
    onPermissionRemoved: (cb) => {
      state.permissionCb = cb;
      return () => {};
    },
  };
  return { deps, ports, timers, state };
}

const bookmark = (
  tweetId: string,
  accountId: string,
  folderIds: string[],
  savedAt: number,
  extra: Partial<Bookmark['snapshot']> = {},
): Bookmark => ({
  accountId,
  tweetId,
  savedAt,
  folderIds,
  snapshot: {
    text: `架空の本文 ${tweetId}`, author: 'Sample', handle: '@sample_author', media: [],
    url: `https://x.com/sample_author/status/${tweetId}`, createdAt: '2026-01-01T00:00:00.000Z', ...extra,
  },
});

let data: Record<string, any>;
beforeEach(async () => {
  data = installChromeMock();
  data.accounts = { sample_a: { id: 'sample_a', handle: 'sample_a', lastSeenAt: 1 } };
  data.folders = [
    { id: 'sample_p', accountId: 'sample_a', name: '架空の棚', icon: 'ti-folder', order: 0 },
    { id: 'sample_c', accountId: 'sample_a', name: '架空の子', icon: 'ti-folder', order: 0, parentId: 'sample_p' },
    { id: 'sample_x', accountId: 'sample_b', name: '別の架空の棚', icon: 'ti-folder', order: 0 },
  ];
  seedBookmarks(data, [
    bookmark('1', 'sample_a', ['sample_p'], 300, { media: ['https://pbs.twimg.com/media/sample1.jpg'], hasVideo: true }),
    bookmark('2', 'sample_a', ['sample_c'], 200, { text: '架空の検索語 を含む' }),
    bookmark('3', 'sample_a', ['sample_p'], 100, { author: 'Other', handle: '@sample_other' }),
    bookmark('9', 'sample_b', ['sample_x'], 50),
  ]);
  storage.setAccountScope('sample_a');
  await storage.listFolders();
});
afterEach(() => vi.restoreAllMocks());

/** ホストから RPC の要求を送り、その応答 (rpc_response) を返す */
async function rpc(port: FakePort, id: string, method: string, params: unknown = {}) {
  port.emit({ type: 'rpc_request', id, method, params });
  await flush();
  return port.posted.find((m) => m.type === 'rpc_response' && m.id === id);
}

/** 接続して、ホストから「待ち受け中」を受けるところまで */
async function connectListening(bridge: McpBridge, ports: FakePort[], extra: Record<string, unknown> = {}) {
  await bridge.start();
  // 実際のホストと同じく、config の要求 ID を host_status にエコーバックする
  const requestId = ports[0].posted.find((m) => m.type === 'config')?.requestId;
  ports[0].emit({
    type: 'host_status',
    requestId,
    state: 'listening',
    port: 17322,
    urls: ['http://127.0.0.1:17322/mcp'],
    token: 'sample-token-0000',
    ...extra,
  });
  await flush();
}

describe('接続', () => {
  it('設定がオンで権限があるとき接続し、最初に config を送る', async () => {
    await updateSettings({ mcpBridge: true, mcpPort: 17400, mcpTailscale: true });
    const { deps, ports } = setup();
    const bridge = new McpBridge(deps);
    await bridge.start();
    expect(deps.connectNative).toHaveBeenCalledWith('com.tabunugoku.postshelf');
    expect(ports[0].posted[0]).toEqual({
      type: 'config',
      requestId: expect.any(String),
      profileId: expect.any(String),
      protocolVersion: 1,
      port: 17400,
      tailscale: true,
    });
  });

  it('設定がオフのときは接続しない', async () => {
    const { deps } = setup();
    const bridge = new McpBridge(deps);
    await bridge.start();
    expect(deps.connectNative).not.toHaveBeenCalled();
    expect(bridge.getStatus().state).toBe('disabled');
  });

  it('権限がないときは接続せず、権限なしを示す', async () => {
    await updateSettings({ mcpBridge: true });
    const { deps, state } = setup();
    state.permitted = false;
    const bridge = new McpBridge(deps);
    await bridge.start();
    expect(deps.connectNative).not.toHaveBeenCalled();
    expect(bridge.getStatus().state).toBe('permission_missing');
  });

  it('ホストから待ち受け中を受けると接続済みになり、トークンはメモリにだけ残る', async () => {
    await updateSettings({ mcpBridge: true });
    const { deps, ports } = setup();
    const bridge = new McpBridge(deps);
    await connectListening(bridge, ports);
    expect(bridge.getStatus()).toMatchObject({
      state: 'connected',
      token: 'sample-token-0000',
      urls: ['http://127.0.0.1:17322/mcp'],
    });
  });

  it('トークンは chrome.storage にも書き出しにも入らない', async () => {
    await updateSettings({ mcpBridge: true });
    const { deps, ports } = setup();
    const bridge = new McpBridge(deps);
    await connectListening(bridge, ports);
    expect(JSON.stringify(data)).not.toContain('sample-token-0000');
    expect(JSON.stringify(await storage.exportData())).not.toContain('sample-token-0000');
  });

  it('切断したらトークンをメモリからも消す', async () => {
    await updateSettings({ mcpBridge: true });
    const { deps, ports } = setup();
    const bridge = new McpBridge(deps);
    await connectListening(bridge, ports);
    ports[0].drop();
    await flush();
    expect(bridge.getStatus().token).toBeUndefined();
  });

  it('作り直すと、ホストに rotate_token を送る。つながっていなければ false', async () => {
    await updateSettings({ mcpBridge: true });
    const { deps, ports } = setup();
    const bridge = new McpBridge(deps);
    expect(await bridge.rotateToken()).toBe(false);
    await connectListening(bridge, ports);
    expect(await bridge.rotateToken()).toBe(true);
    expect(ports[0].posted.at(-1)).toMatchObject({ type: 'rotate_token' });
  });

  it('設定が変わったときは、ポートや Tailscale の値を config で送り直す (同じ値は送らない)', async () => {
    await updateSettings({ mcpBridge: true });
    const { deps, ports, state } = setup();
    const bridge = new McpBridge(deps);
    await bridge.start();
    await updateSettings({ mcpTailscale: true });
    const next = await getSettings();
    state.settingsCb?.(next);
    await flush();
    state.settingsCb?.(next);
    await flush();
    const configs = ports[0].posted.filter((m) => m.type === 'config');
    expect(configs).toEqual([
      { type: 'config', requestId: expect.any(String), profileId: expect.any(String), protocolVersion: 1, port: 17322, tailscale: false },
      { type: 'config', requestId: expect.any(String), profileId: expect.any(String), protocolVersion: 1, port: 17322, tailscale: true },
    ]);
  });

  it('設定がオフになったら切断し、再接続しない', async () => {
    await updateSettings({ mcpBridge: true });
    const { deps, ports, timers, state } = setup();
    const bridge = new McpBridge(deps);
    await connectListening(bridge, ports);
    await updateSettings({ mcpBridge: false });
    state.settingsCb?.(await getSettings());
    await flush();
    expect(ports[0].disconnected).toBe(1);
    expect(retryTimers(timers)).toHaveLength(0);
    expect(bridge.getStatus().state).toBe('disabled');
  });
});

describe('再接続', () => {
  it('予期せぬ切断は最大 3 回、1 秒・2 秒・4 秒の間隔で再接続する', async () => {
    await updateSettings({ mcpBridge: true });
    const { deps, ports, timers, state } = setup();
    state.lastError = 'Connection lost';
    const bridge = new McpBridge(deps);
    await bridge.start();
    for (let i = 0; i < MCP_MAX_RECONNECTS; i++) {
      ports.at(-1)!.drop();
      await flush();
      expect(retryTimers(timers).at(-1)!.ms).toBe(1000 * 2 ** i);
      retryTimers(timers).at(-1)!.fn();
      await flush();
    }
    expect(deps.connectNative).toHaveBeenCalledTimes(1 + MCP_MAX_RECONNECTS);
    // 上限に達したら、もう試さない
    ports.at(-1)!.drop();
    await flush();
    expect(retryTimers(timers)).toHaveLength(MCP_MAX_RECONNECTS);
    expect(bridge.getStatus().state).toBe('error');
  });

  it('ホストが未登録なら、再接続せずに未登録を示す', async () => {
    await updateSettings({ mcpBridge: true });
    const { deps, ports, timers, state } = setup();
    state.lastError = 'Specified native messaging host not found.';
    const bridge = new McpBridge(deps);
    await bridge.start();
    ports[0].drop();
    await flush();
    expect(retryTimers(timers)).toHaveLength(0);
    expect(bridge.getStatus().state).toBe('host_not_installed');
  });

  it('ポートが使用中なら、再接続せずに使用中を示す', async () => {
    await updateSettings({ mcpBridge: true });
    const { deps, ports, timers } = setup();
    const bridge = new McpBridge(deps);
    await bridge.start();
    const requestId = ports[0].posted.find((m) => m.type === 'config')?.requestId;
    ports[0].emit({ type: 'host_status', requestId, state: 'port_in_use', port: 17322, urls: [] });
    ports[0].drop();
    await flush();
    expect(retryTimers(timers)).toHaveLength(0);
    expect(bridge.getStatus()).toMatchObject({ state: 'port_in_use', port: 17322 });
  });

  it('明示的に切断したら再接続しない', async () => {
    await updateSettings({ mcpBridge: true });
    const { deps, ports, timers } = setup();
    const bridge = new McpBridge(deps);
    await bridge.start();
    // 画面は、先に連携をオフにしてから切断を頼む
    await updateSettings({ mcpBridge: false });
    await bridge.disconnect();
    ports[0].drop();
    await flush();
    expect(ports[0].disconnected).toBe(1);
    expect(retryTimers(timers)).toHaveLength(0);
    expect(bridge.getStatus().state).toBe('disabled');
  });
});

describe('アーカイブの RPC', () => {
  const target = { accountId: 'sample_a', tweetIds: ['1'] };

  async function connect(allowArchive: boolean, allowWrite = false) {
    await updateSettings({ mcpBridge: true, mcpAllowArchive: allowArchive, mcpAllowWrite: allowWrite });
    const { deps, ports } = setup();
    const readSettings = vi.fn(getSettings);
    await connectListening(new McpBridge({ ...deps, getSettings: readSettings }), ports);
    return { readSettings, port: ports[0] };
  }

  it.each(['archive_posts', 'unarchive_posts'])('フォルダ分けだけの許可では %s を拒否する', async (method) => {
    const { port } = await connect(false, true);
    expect(await rpc(port, 'deny', method, target)).toMatchObject({ ok: false, error: { code: 'WRITE_DISABLED' } });
  });

  it('保存前に許可が失われたらアーカイブしない', async () => {
    const { port, readSettings } = await connect(true, true);
    const settings = await getSettings();
    readSettings.mockResolvedValueOnce(settings).mockResolvedValue({ ...settings, mcpAllowArchive: false });
    expect(await rpc(port, 'deny', 'archive_posts', target)).toMatchObject({ error: { code: 'WRITE_DISABLED' } });
    expect(data['bm:sample_a:1'].folderIds).toEqual(['sample_p']);
  });

  it('ID と重複を含む入力件数を拡張でも検査する', async () => {
    const { port } = await connect(true);
    const invalid = [
      { ...target, accountId: 'bad:id' },
      { ...target, tweetIds: [] },
      { ...target, tweetIds: ['1', 'bad:id'] },
      { ...target, tweetIds: Array(501).fill('1') },
    ];
    for (const [index, params] of invalid.entries()) {
      const res = await rpc(port, String(index), 'archive_posts', params);
      expect(res).toMatchObject({ error: { code: 'INVALID_PARAMS' } });
    }
    expect(data['bm:sample_a:1'].archived).toBeUndefined();
  });

  it('指定したアカウントだけを変更し、解除すると未分類に戻る', async () => {
    const { port } = await connect(true);
    data['bm:sample_b:1'] = bookmark('1', 'sample_b', ['sample_x'], 60);
    const params = { ...target, tweetIds: ['1', '1', '9'] };
    const result = await rpc(port, 'archive', 'archive_posts', params);
    expect(result.result).toEqual({ updated: 1, missingTweetIds: ['9'] });
    expect(data['bm:sample_b:1'].folderIds).toEqual(['sample_x']);
    const post = { accountId: 'sample_a', tweetId: '1' };
    const detail = await rpc(port, 'detail', 'get_post', post);
    expect(detail.result.post).toMatchObject({ archived: true, archivedAt: expect.any(Number), folderIds: [] });
    const add = await rpc(port, 'add', 'add_to_folders', { ...target, folderIds: ['sample_p'] });
    expect(add.error.code).toBe('WRITE_DISABLED');
    expect((await rpc(port, 'restore', 'unarchive_posts', target)).result.updated).toBe(1);
    const restored = await rpc(port, 'restored', 'get_post', post);
    expect(restored.result.post).toMatchObject({ archived: false, folderIds: ['inbox'] });
    expect(restored.result.post.archivedAt).toBeUndefined();
  });

  it('フォルダ分けではアーカイブを解除しない', async () => {
    const { port } = await connect(true, true);
    await rpc(port, 'archive', 'archive_posts', target);
    const add = await rpc(port, 'add', 'add_to_folders', { ...target, folderIds: ['sample_c'] });
    expect(add.result.updated).toBe(0);
    expect(data['bm:sample_a:1']).toMatchObject({ archived: true, folderIds: [] });
  });

  it('通常の件数と検索から除き、状態を指定して取り出せる', async () => {
    const { port } = await connect(true);
    await rpc(port, 'archive', 'archive_posts', target);
    await updateSettings({ mcpAllowArchive: false });
    const accounts = await rpc(port, 'accounts', 'list_accounts');
    expect(accounts.result.accounts).toContainEqual(expect.objectContaining({ id: 'sample_a', postCount: 2 }));
    const search = { accountId: 'sample_a' };
    expect((await rpc(port, 'default', 'search_posts', search)).result.total).toBe(2);
    const active = await rpc(port, 'active', 'search_posts', { ...search, archiveStatus: 'active' });
    expect(active.result.total).toBe(2);
    const archived = await rpc(port, 'archived', 'search_posts', { archiveStatus: 'archived' });
    expect(archived.result.posts).toMatchObject([{ tweetId: '1', archived: true, archivedAt: expect.any(Number) }]);
    const all = await rpc(port, 'all', 'search_posts', { ...search, archiveStatus: 'all' });
    expect(all.result.total).toBe(3);
    const invalid = await rpc(port, 'bad', 'search_posts', { archiveStatus: null });
    expect(invalid.error.code).toBe('INVALID_PARAMS');
  });
});

describe('読み取りの RPC', () => {
  it('list_accounts は件数とフォルダ数を返す', async () => {
    await updateSettings({ mcpBridge: true });
    const { deps, ports } = setup();
    const bridge = new McpBridge(deps);
    await connectListening(bridge, ports);
    const res = await rpc(ports[0], 'r1', 'list_accounts');
    expect(res.ok).toBe(true);
    const sample = res.result.accounts.find((a: any) => a.id === 'sample_a');
    expect(sample).toMatchObject({ handle: 'sample_a', postCount: 3, folderCount: 2 });
  });

  it('list_folders は所属の件数を、アカウントで絞って返す', async () => {
    await updateSettings({ mcpBridge: true });
    const { deps, ports } = setup();
    const bridge = new McpBridge(deps);
    await connectListening(bridge, ports);
    const res = await rpc(ports[0], 'r2', 'list_folders', { accountId: 'sample_a' });
    expect(res.result.folders.map((f: any) => [f.id, f.postCount])).toEqual([['sample_p', 2], ['sample_c', 1]]);
  });

  it('search_posts は本文・投稿者・メディアで絞り、件数を数える', async () => {
    await updateSettings({ mcpBridge: true });
    const { deps, ports } = setup();
    const bridge = new McpBridge(deps);
    await connectListening(bridge, ports);
    const byText = await rpc(ports[0], 's1', 'search_posts', { accountId: 'sample_a', query: '検索語' });
    expect(byText.result.posts.map((p: any) => p.tweetId)).toEqual(['2']);
    const byAuthor = await rpc(ports[0], 's2', 'search_posts', { author: '@sample_other' });
    expect(byAuthor.result.posts.map((p: any) => p.tweetId)).toEqual(['3']);
    const withMedia = await rpc(ports[0], 's3', 'search_posts', { hasMedia: true });
    expect(withMedia.result.posts[0]).toMatchObject({ tweetId: '1', mediaCount: 1, hasVideo: true, hasQuote: false });
  });

  it('search_posts は limit と cursor でページを送る', async () => {
    await updateSettings({ mcpBridge: true });
    const { deps, ports } = setup();
    const bridge = new McpBridge(deps);
    await connectListening(bridge, ports);
    const first = await rpc(ports[0], 'p1', 'search_posts', { accountId: 'sample_a', limit: 2 });
    expect(first.result.posts.map((p: any) => p.tweetId)).toEqual(['1', '2']);
    expect(first.result).toMatchObject({ total: 3, nextCursor: '2' });
    const second = await rpc(ports[0], 'p2', 'search_posts', {
      accountId: 'sample_a',
      limit: 2,
      cursor: first.result.nextCursor,
    });
    expect(second.result.posts.map((p: any) => p.tweetId)).toEqual(['3']);
    expect(second.result.nextCursor).toBeUndefined();
  });

  it('search_posts は不正な値 (負の件数・壊れたカーソル) を INVALID_PARAMS で返す', async () => {
    await updateSettings({ mcpBridge: true });
    const { deps, ports } = setup();
    const bridge = new McpBridge(deps);
    await connectListening(bridge, ports);
    const badLimit = await rpc(ports[0], 'b1', 'search_posts', { limit: 0 });
    expect(badLimit).toMatchObject({ ok: false, error: { code: 'INVALID_PARAMS' } });
    const badCursor = await rpc(ports[0], 'b2', 'search_posts', { cursor: 'abc' });
    expect(badCursor).toMatchObject({ ok: false, error: { code: 'INVALID_PARAMS' } });
  });

  it('get_post は 1 件の全項目を返し、無ければ null を返す', async () => {
    await updateSettings({ mcpBridge: true });
    const { deps, ports } = setup();
    const bridge = new McpBridge(deps);
    await connectListening(bridge, ports);
    const found = await rpc(ports[0], 'g1', 'get_post', { accountId: 'sample_a', tweetId: '2' });
    expect(found.result.post).toMatchObject({ accountId: 'sample_a', tweetId: '2', folderIds: ['sample_c'] });
    const missing = await rpc(ports[0], 'g2', 'get_post', { accountId: 'sample_a', tweetId: '999' });
    expect(missing.result).toEqual({ post: null });
  });

  it('export_data は JSON を rpc_chunk で送り、最後に chunked の応答を返す', async () => {
    await updateSettings({ mcpBridge: true });
    const { deps, ports } = setup();
    const bridge = new McpBridge(deps);
    await connectListening(bridge, ports);
    const res = await rpc(ports[0], 'e1', 'export_data');
    const chunks = ports[0].posted.filter((m) => m.type === 'rpc_chunk' && m.id === 'e1');
    expect(res.result).toEqual({ chunked: true, total: chunks.length });
    expect(chunks.map((c) => c.index)).toEqual(chunks.map((_, i) => i));
    // exportedAt は書き出すたびに変わるので、比べるのは中身だけ
    const { exportedAt: _sentAt, ...sent } = JSON.parse(chunks.map((c) => c.data).join(''));
    const { exportedAt: _nowAt, ...now } = JSON.parse(JSON.stringify(await storage.exportData()));
    expect(sent).toEqual(now);
  });
});

describe('書き込みの RPC', () => {
  it('mcpAllowWrite がオフのときは、書き込みを WRITE_DISABLED で拒否し、保存は変えない', async () => {
    await updateSettings({ mcpBridge: true, mcpAllowWrite: false });
    const { deps, ports } = setup();
    const bridge = new McpBridge(deps);
    await connectListening(bridge, ports);
    const before = structuredClone(data);
    const create = await rpc(ports[0], 'w1', 'create_folder', { accountId: 'sample_a', name: '架空の新しい棚' });
    const add = await rpc(ports[0], 'w2', 'add_to_folders', {
      accountId: 'sample_a', tweetIds: ['2'], folderIds: ['sample_p'],
    });
    const remove = await rpc(ports[0], 'w3', 'remove_from_folders', {
      accountId: 'sample_a',
      tweetIds: ['2'],
      folderIds: ['sample_c'],
    });
    expect(create).toMatchObject({ ok: false, error: { code: 'WRITE_DISABLED' } });
    expect(add).toMatchObject({ ok: false, error: { code: 'WRITE_DISABLED' } });
    expect(remove).toMatchObject({ ok: false, error: { code: 'WRITE_DISABLED' } });
    expect(data).toEqual(before);
  });

  it('mcpAllowWrite がオンのときは、フォルダを作り、ポストのフォルダを変える', async () => {
    await updateSettings({ mcpBridge: true, mcpAllowWrite: true });
    const { deps, ports } = setup();
    const bridge = new McpBridge(deps);
    await connectListening(bridge, ports);
    const created = await rpc(ports[0], 'a1', 'create_folder', { accountId: 'sample_a', name: '架空の新しい棚' });
    expect(created.result.folder).toMatchObject({ accountId: 'sample_a', name: '架空の新しい棚' });
    const added = await rpc(ports[0], 'a2', 'add_to_folders', {
      accountId: 'sample_a',
      tweetIds: ['2', '999'],
      folderIds: ['sample_p'],
    });
    expect(added.result).toEqual({ updated: 1, missingTweetIds: ['999'] });
    expect(data['bm:sample_a:2'].folderIds).toEqual(expect.arrayContaining(['sample_c', 'sample_p']));
    const removed = await rpc(ports[0], 'a3', 'remove_from_folders', {
      accountId: 'sample_a',
      tweetIds: ['2'],
      folderIds: ['sample_p'],
    });
    expect(removed.result.updated).toBe(1);
  });

  it('書き込みは、1 回 500 件を超えると INVALID_PARAMS で拒否する', async () => {
    await updateSettings({ mcpBridge: true, mcpAllowWrite: true });
    const { deps, ports } = setup();
    const bridge = new McpBridge(deps);
    await connectListening(bridge, ports);
    const tweetIds = Array.from({ length: 501 }, (_, i) => String(i + 1));
    const res = await rpc(ports[0], 'l1', 'add_to_folders', {
      accountId: 'sample_a', tweetIds, folderIds: ['sample_p'],
    });
    expect(res).toMatchObject({ ok: false, error: { code: 'INVALID_PARAMS' } });
  });

  it('他のアカウントのフォルダや、組み込みのフォルダは拒否する', async () => {
    await updateSettings({ mcpBridge: true, mcpAllowWrite: true });
    const { deps, ports } = setup();
    const bridge = new McpBridge(deps);
    await connectListening(bridge, ports);
    const other = await rpc(ports[0], 'f1', 'add_to_folders', {
      accountId: 'sample_a',
      tweetIds: ['2'],
      folderIds: ['sample_x'],
    });
    expect(other).toMatchObject({ ok: false, error: { code: 'NOT_FOUND' } });
    const builtin = await rpc(ports[0], 'f2', 'add_to_folders', {
      accountId: 'sample_a', tweetIds: ['2'], folderIds: ['all'],
    });
    expect(builtin).toMatchObject({ ok: false, error: { code: 'FORBIDDEN_FOLDER' } });
  });

  it('3 段を超えるフォルダは DEPTH_EXCEEDED、親が無ければ FORBIDDEN_FOLDER で拒否する', async () => {
    await updateSettings({ mcpBridge: true, mcpAllowWrite: true });
    data.folders.push({
      id: 'sample_g', accountId: 'sample_a', name: '架空の孫', icon: 'ti-folder', order: 0, parentId: 'sample_c',
    });
    const { deps, ports } = setup();
    const bridge = new McpBridge(deps);
    await connectListening(bridge, ports);
    const deep = await rpc(ports[0], 'd1', 'create_folder', {
      accountId: 'sample_a', name: '四段目', parentId: 'sample_g',
    });
    expect(deep).toMatchObject({ ok: false, error: { code: 'DEPTH_EXCEEDED' } });
    const missing = await rpc(ports[0], 'd2', 'create_folder', {
      accountId: 'sample_a', name: '親なし', parentId: 'sample_x',
    });
    expect(missing).toMatchObject({ ok: false, error: { code: 'FORBIDDEN_FOLDER' } });
  });

  it('知らないメソッドは INVALID_PARAMS で返す', async () => {
    await updateSettings({ mcpBridge: true });
    const { deps, ports } = setup();
    const bridge = new McpBridge(deps);
    await connectListening(bridge, ports);
    const res = await rpc(ports[0], 'x1', 'delete_everything', {});
    expect(res).toMatchObject({ ok: false, error: { code: 'INVALID_PARAMS' } });
  });
});

describe('分割', () => {
  it('splitByUtf8Bytes は、UTF-8 のバイト数の上限を超えず、代理対 (サロゲートペア) の途中で割らない', () => {
    const text = 'あ😀い😀う';
    const chunks = splitByUtf8Bytes(text, 4);
    expect(chunks.join('')).toBe(text);
    for (const chunk of chunks) {
      expect(new TextEncoder().encode(chunk).byteLength).toBeLessThanOrEqual(4);
      // 途中で割れた代理対は、単独の上位・下位のサロゲートとして残る
      expect(chunk).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/);
    }
  });

  it('空の文字列は、空のチャンク 1 つになる', () => {
    expect(splitByUtf8Bytes('', MCP_EXPORT_CHUNK_BYTES)).toEqual(['']);
  });
});

describe('書き込みの保護 (指摘 2)', () => {
  it('フォルダ作成は、書き込み直前に設定がオフになっていたら書かない', async () => {
    await updateSettings({ mcpBridge: true, mcpAllowWrite: true });
    const { deps, ports } = setup();
    // 1 回目 (事前の確認) はオン、2 回目 (保存の直前) はオフ。監視は接続のあとから数える
    const realGetSettings = deps.getSettings;
    let armed = false;
    let calls = 0;
    deps.getSettings = async () => {
      const s = await realGetSettings();
      if (!armed) return s;
      calls++;
      return calls === 1 ? s : { ...s, mcpAllowWrite: false };
    };
    const bridge = new McpBridge(deps);
    await connectListening(bridge, ports);
    armed = true;
    const before = (data.folders as Folder[]).length;
    const res = await rpc(ports[0], 'w1', 'create_folder', { accountId: 'sample_a', name: '架空の新しい棚' });
    expect(res.error.code).toBe('WRITE_DISABLED');
    expect((data.folders as Folder[]).length).toBe(before);
  });

  it('所属の変更は、書き込み直前に設定がオフになっていたら何も書かない', async () => {
    await updateSettings({ mcpBridge: true, mcpAllowWrite: true });
    const { deps, ports } = setup();
    const realGetSettings = deps.getSettings;
    let armed = false;
    let calls = 0;
    deps.getSettings = async () => {
      const s = await realGetSettings();
      if (!armed) return s;
      calls++;
      return calls === 1 ? s : { ...s, mcpAllowWrite: false };
    };
    const bridge = new McpBridge(deps);
    await connectListening(bridge, ports);
    armed = true;
    const before = structuredClone(data['bm:sample_a:2']);
    const res = await rpc(ports[0], 'w2', 'add_to_folders', {
      accountId: 'sample_a', tweetIds: ['2'], folderIds: ['sample_p'],
    });
    expect(res.error.code).toBe('WRITE_DISABLED');
    expect(data['bm:sample_a:2']).toEqual(before);
  });

  it('書き込みを許可していないときは、フォルダ作成を WRITE_DISABLED で断る', async () => {
    await updateSettings({ mcpBridge: true, mcpAllowWrite: false });
    const { deps, ports } = setup();
    const bridge = new McpBridge(deps);
    await connectListening(bridge, ports);
    const res = await rpc(ports[0], 'w3', 'create_folder', { accountId: 'sample_a', name: '架空の棚' });
    expect(res.error.code).toBe('WRITE_DISABLED');
  });
});

describe('再接続と接続の制御 (指摘 4・5)', () => {
  it('host_status の listening 以外では、再接続の回数を戻さない', async () => {
    await updateSettings({ mcpBridge: true });
    const { deps, ports, timers, state } = setup();
    state.lastError = 'Connection lost';
    const bridge = new McpBridge(deps);
    await bridge.start();
    ports[0].drop();
    await flush();
    retryTimers(timers).at(-1)!.fn();
    await flush();
    // 2 回目の接続で、待ち受けではない状態を受けたあとに切れる
    ports[1].emit({ type: 'host_status', state: 'error', port: 17322, urls: [], message: 'x' });
    await flush();
    ports[1].drop();
    await flush();
    expect(retryTimers(timers).at(-1)!.ms).toBe(2000);
  });

  it('設定の変更でも、接続に関係ない項目 (書き込み許可) では張り直さない', async () => {
    await updateSettings({ mcpBridge: true });
    const { deps, ports, state } = setup();
    const bridge = new McpBridge(deps);
    await connectListening(bridge, ports);
    await updateSettings({ mcpAllowWrite: true });
    state.settingsCb?.(await getSettings());
    await flush();
    expect(deps.connectNative).toHaveBeenCalledTimes(1);
    expect(ports[0].disconnected).toBe(0);
  });

  it('つなぎ直すは、つながっていなければ古い予定を消し、新しいポートでつなぐ', async () => {
    await updateSettings({ mcpBridge: true });
    const { deps, ports, state } = setup();
    state.lastError = 'Connection lost';
    const bridge = new McpBridge(deps);
    await connectListening(bridge, ports);
    ports[0].drop();
    await flush();
    // 「つなぎ直す」は強制の接続。強制でない接続 (画面を開いたとき) は、再接続の予定に任せる
    await bridge.connect(true);
    expect(deps.clearTimer).toHaveBeenCalled();
    expect(deps.connectNative).toHaveBeenCalledTimes(2);
  });

  it('つながっているときの明示的なつなぎ直しも、古いポートを閉じて作り直す', async () => {
    await updateSettings({ mcpBridge: true });
    const { deps, ports } = setup();
    const bridge = new McpBridge(deps);
    await connectListening(bridge, ports);
    // 明示的なつなぎ直し (force)
    await bridge.connect(true);
    expect(ports[0].disconnected).toBe(1);
    expect(deps.connectNative).toHaveBeenCalledTimes(2);
  });

  it('host_status が時間内に届かなければ、エラーにしてポートを閉じる', async () => {
    await updateSettings({ mcpBridge: true });
    const { deps, ports, timers } = setup();
    const bridge = new McpBridge(deps);
    await bridge.start();
    const hello = timers.find((t) => t.ms === MCP_CONNECT_TIMEOUT_MS)!;
    hello.fn();
    await flush();
    expect(bridge.getStatus().state).toBe('error');
    expect(ports[0].disconnected).toBe(1);
  });

  it('形の合わないホストのメッセージは無視し、host_status が来るまで待つ', async () => {
    await updateSettings({ mcpBridge: true });
    const { deps, ports } = setup();
    const bridge = new McpBridge(deps);
    await bridge.start();
    ports[0].emit(null);
    ports[0].emit('text');
    ports[0].emit({ type: 'host_status' });
    ports[0].emit({ type: 'rpc_request', method: 'list_accounts', params: {} });
    ports[0].emit({ type: 'unknown' });
    await flush();
    expect(bridge.getStatus().state).toBe('connecting');
  });

  it('postMessage が例外になったら、切って有界の再接続を予約する (例外を外に出さない)', async () => {
    await updateSettings({ mcpBridge: true });
    const { deps, timers } = setup();
    const failing = fakePort();
    failing.postMessage = () => {
      throw new Error('disconnected');
    };
    deps.connectNative = vi.fn(() => failing as unknown as NativePort);
    const bridge = new McpBridge(deps);
    await expect(bridge.start()).resolves.toBeUndefined();
    await flush();
    expect(failing.disconnected).toBe(1);
    expect(bridge.getStatus().state).toBe('connecting');
    expect(retryTimers(timers)).toHaveLength(1);
  });
});

describe('RPC の入力の確認 (指摘 6・7)', () => {
  beforeEach(async () => {
    await updateSettings({ mcpBridge: true });
  });

  it('accountId や tweetId が空、または「:」を含むと INVALID_PARAMS', async () => {
    const { deps, ports } = setup();
    const bridge = new McpBridge(deps);
    await connectListening(bridge, ports);
    const empty = await rpc(ports[0], 'p1', 'get_post', { accountId: '', tweetId: '1' });
    expect(empty.result).toBeUndefined();
    expect(empty.error.code).toBe('INVALID_PARAMS');
    const colon = await rpc(ports[0], 'p2', 'get_post', { accountId: 'sample_a', tweetId: '1:2' });
    expect(colon.error.code).toBe('INVALID_PARAMS');
  });

  it('get_post は、中身の accountId が違う記録を返さない', async () => {
    const { deps, ports } = setup();
    data['bm:sample_a:77'] = bookmark('77', 'sample_b', [], 10);
    const bridge = new McpBridge(deps);
    await connectListening(bridge, ports);
    const res = await rpc(ports[0], 'p3', 'get_post', { accountId: 'sample_a', tweetId: '77' });
    expect(res.result).toEqual({ post: null });
  });

  it('search_posts の範囲外の値は、どれも INVALID_PARAMS', async () => {
    const { deps, ports } = setup();
    const bridge = new McpBridge(deps);
    await connectListening(bridge, ports);
    const bad: Record<string, unknown>[] = [
      { limit: 201 },
      { limit: 0 },
      { limit: 1.5 },
      { cursor: '-1' },
      { cursor: 'abc' },
      { cursor: '999' },
      { since: '2026/01/01' },
      { since: '2026-02-01', until: '2026-01-01' },
      { accountId: '' },
    ];
    for (const [i, params] of bad.entries()) {
      const res = await rpc(ports[0], `s${i}`, 'search_posts', params);
      expect(res.error?.code, JSON.stringify(params)).toBe('INVALID_PARAMS');
    }
  });

  it('params が配列や null のときは INVALID_PARAMS', async () => {
    const { deps, ports } = setup();
    const bridge = new McpBridge(deps);
    await connectListening(bridge, ports);
    expect((await rpc(ports[0], 'n1', 'search_posts', null)).error.code).toBe('INVALID_PARAMS');
    expect((await rpc(ports[0], 'n2', 'search_posts', [])).error.code).toBe('INVALID_PARAMS');
  });

  it('search_posts の hasMedia は、動画だけのポストもメディアありとして数える', async () => {
    const { deps, ports } = setup();
    data['bm:sample_a:4'] = bookmark('4', 'sample_a', [], 10, { hasVideo: true, media: [] });
    const bridge = new McpBridge(deps);
    await connectListening(bridge, ports);
    const res = await rpc(ports[0], 'm1', 'search_posts', { accountId: 'sample_a', hasMedia: true });
    expect(res.result.posts.map((p: { tweetId: string }) => p.tweetId).sort()).toEqual(['1', '4']);
  });

  it('add_to_folders は、空の配列や空の ID を INVALID_PARAMS にする', async () => {
    await updateSettings({ mcpAllowWrite: true });
    const { deps, ports } = setup();
    const bridge = new McpBridge(deps);
    await connectListening(bridge, ports);
    const cases = [
      { accountId: 'sample_a', tweetIds: [], folderIds: ['sample_p'] },
      { accountId: 'sample_a', tweetIds: ['a:b'], folderIds: ['sample_p'] },
      { accountId: 'sample_a', tweetIds: ['2'], folderIds: [] },
    ];
    for (const [i, params] of cases.entries()) {
      const res = await rpc(ports[0], `c${i}`, 'add_to_folders', params);
      expect(res.error.code).toBe('INVALID_PARAMS');
    }
  });
});

describe('接続の後始末と状態の通知 (指摘 3)', () => {
  it('書き込みの確認の await の間に切断されたら、フォルダを作らない', async () => {
    await updateSettings({ mcpBridge: true, mcpAllowWrite: true });
    const { deps, ports } = setup();
    const realGetSettings = deps.getSettings;
    let armed = false;
    deps.getSettings = async () => {
      const s = await realGetSettings();
      // 確認の読み出しの途中で、接続が切れる
      if (armed) ports[0].drop();
      return s;
    };
    const bridge = new McpBridge(deps);
    await connectListening(bridge, ports);
    armed = true;
    const before = (data.folders as Folder[]).length;
    await rpc(ports[0], 'g1', 'create_folder', { accountId: 'sample_a', name: '架空の棚' });
    // 切れた接続へは応答を返さず、保存もしない
    expect(ports[0].posted.find((m) => m.type === 'rpc_response' && m.id === 'g1')).toBeUndefined();
    expect((data.folders as Folder[]).length).toBe(before);
  });

  it('形の合わない host_status (tailscaleIps が配列でない) は丸ごと無視し、タイマーも状態も変えない', async () => {
    await updateSettings({ mcpBridge: true });
    const { deps, ports } = setup();
    const bridge = new McpBridge(deps);
    await bridge.start();
    ports[0].emit({ type: 'host_status', state: 'listening', port: 17322, urls: [], tailscaleIps: 'x' });
    await flush();
    expect(bridge.getStatus().state).toBe('connecting');
    expect(deps.clearTimer).not.toHaveBeenCalled();
    const requestId = ports[0].posted.find((m) => m.type === 'config')?.requestId;
    ports[0].emit({ type: 'host_status', requestId, state: 'listening', port: 17322, urls: [], tailscaleIps: ['100.64.0.1'] });
    await flush();
    expect(bridge.getStatus().state).toBe('connected');
  });

  it('config を送り直しても host_status が届かなければ、閉じて有界のリトライを予約する', async () => {
    await updateSettings({ mcpBridge: true });
    const { deps, ports, timers, state } = setup();
    const bridge = new McpBridge(deps);
    await connectListening(bridge, ports);
    await updateSettings({ mcpPort: 17401 });
    state.settingsCb?.(await getSettings());
    await flush();
    const hello = timers.filter((t) => t.ms === MCP_CONNECT_TIMEOUT_MS).at(-1)!;
    hello.fn();
    await flush();
    expect(ports[0].disconnected).toBe(1);
    expect(bridge.getStatus().state).toBe('error');
    expect(retryTimers(timers).at(-1)!.ms).toBe(1000);
  });

  it('状態が変わるたびに publish で画面へ知らせる (接続済みになったとき)', async () => {
    await updateSettings({ mcpBridge: true });
    const { deps, ports } = setup();
    const bridge = new McpBridge(deps);
    await connectListening(bridge, ports);
    // 通知には状態を載せない (トークンを外へ広げないため)。画面は mcpStatus で読み直す
    expect(deps.publish).toHaveBeenCalledWith();
    expect(bridge.getStatus().state).toBe('connected');
  });

  it('トークンの作り直しは、要求 ID が一致し新しいトークンが届くまで完了しない', async () => {
    await updateSettings({ mcpBridge: true });
    const { deps, ports } = setup();
    const bridge = new McpBridge(deps);
    await connectListening(bridge, ports);
    expect(await bridge.rotateToken()).toBe(true);
    expect(await bridge.rotateToken()).toBe(false);
    const rotateId = ports[0].posted.at(-1).id as string;
    // 作り直し前と同じトークンの応答は、表示に使わない
    ports[0].emit({ type: 'host_status', requestId: rotateId, state: 'listening', port: 17322, urls: [], token: 'sample-token-0000' });
    await flush();
    expect(bridge.getStatus().token).toBeUndefined();
    ports[0].emit({ type: 'host_status', requestId: rotateId, state: 'listening', port: 17322, urls: [], token: 'sample-token-0009' });
    await flush();
    expect(bridge.getStatus().token).toBe('sample-token-0009');
    expect(await bridge.rotateToken()).toBe(true);
  });

  it('要求 ID の無い host_status は、作り直しを完了させない (古い応答として扱う)', async () => {
    await updateSettings({ mcpBridge: true });
    const { deps, ports } = setup();
    const bridge = new McpBridge(deps);
    await connectListening(bridge, ports);
    expect(await bridge.rotateToken()).toBe(true);
    ports[0].emit({ type: 'host_status', state: 'listening', port: 17322, urls: [], token: 'sample-token-0009' });
    await flush();
    expect(bridge.getStatus().token).toBeUndefined();
    expect(await bridge.rotateToken()).toBe(false);
  });

  it('知らない要求 ID の host_status は、古い応答として無視する (状態もタイマーも変えない)', async () => {
    await updateSettings({ mcpBridge: true });
    const { deps, ports } = setup();
    const bridge = new McpBridge(deps);
    await bridge.start();
    ports[0].emit({ type: 'host_status', requestId: 'cfg_stale', state: 'error', port: 17322, urls: [], message: 'x' });
    await flush();
    expect(bridge.getStatus().state).toBe('connecting');
    expect(deps.clearTimer).not.toHaveBeenCalled();
  });
});

describe('応答の送信前の確認 (指摘 4・7)', () => {
  it('送る直前に権限が無くなっていたら、読み取りの応答を送らない', async () => {
    await updateSettings({ mcpBridge: true });
    const { deps, ports, state } = setup();
    const bridge = new McpBridge(deps);
    await connectListening(bridge, ports);
    state.permitted = false;
    const res = await rpc(ports[0], 'gate1', 'list_accounts');
    expect(res).toBeUndefined();
  });

  it('書き出しの途中で権限が無くなったら、rpc_chunk を送らない', async () => {
    await updateSettings({ mcpBridge: true });
    const { deps, ports, state } = setup();
    const bridge = new McpBridge(deps);
    await connectListening(bridge, ports);
    state.permitted = false;
    await rpc(ports[0], 'gate2', 'export_data');
    expect(ports[0].posted.some((m) => m.type === 'rpc_chunk' && m.id === 'gate2')).toBe(false);
  });

  it('応答が 32 MiB を超えたら、内容を載せず INTERNAL_ERROR を返す', async () => {
    await updateSettings({ mcpBridge: true });
    seedBookmarks(data, [bookmark('big', 'sample_a', ['sample_p'], 400, { text: 'x'.repeat(MCP_RESPONSE_MAX_BYTES) })]);
    const { deps, ports } = setup();
    const bridge = new McpBridge(deps);
    await connectListening(bridge, ports);
    const res = await rpc(ports[0], 'big1', 'get_post', { accountId: 'sample_a', tweetId: 'big' });
    expect(res.ok).toBe(false);
    expect(res.error).toEqual({ code: 'INTERNAL_ERROR', message: 'Response exceeds Native Messaging size limit' });
  });
});

describe('作成の競合と日付 (指摘 3・8)', () => {
  it('存在しないアカウントへのフォルダ作成は NOT_FOUND で拒否する', async () => {
    await updateSettings({ mcpBridge: true, mcpAllowWrite: true });
    const { deps, ports } = setup();
    const bridge = new McpBridge(deps);
    await connectListening(bridge, ports);
    // 保存に一度も現れないアカウント (ブックマーク・フォルダ・保存済みのどれにも無い)
    const res = await rpc(ports[0], 'cf1', 'create_folder', { accountId: 'sample_gone', name: '架空の棚' });
    expect(res.error.code).toBe('NOT_FOUND');
  });

  it('0050-01-01 のような古い年月日は、暦日として正しく受け付ける', async () => {
    await updateSettings({ mcpBridge: true });
    const { deps, ports } = setup();
    const bridge = new McpBridge(deps);
    await connectListening(bridge, ports);
    const res = await rpc(ports[0], 'yr1', 'search_posts', { since: '0050-01-01' });
    expect(res.error).toBeUndefined();
  });
});

describe('実行の失敗 (指摘 8)', () => {
  it('想定外の例外は接続を閉じ、英語の一般的なメッセージで error を示す', async () => {
    await updateSettings({ mcpBridge: true });
    const { deps } = setup();
    deps.getSettings = async () => {
      throw new Error('boom');
    };
    const bridge = new McpBridge(deps);
    await bridge.start().catch(() => {});
    expect(bridge.getStatus().state).toBe('error');
    expect(bridge.getStatus().errorMessage).toBe('unexpected error');
    expect(deps.publish).toHaveBeenCalled();
  });
});

describe('暦日の確認 (指摘 5)', () => {
  it('存在しない暦日 (2026-02-31) は INVALID_PARAMS で拒否する', async () => {
    await updateSettings({ mcpBridge: true });
    const { deps, ports } = setup();
    const bridge = new McpBridge(deps);
    await connectListening(bridge, ports);
    const res = await rpc(ports[0], 'cal1', 'search_posts', { since: '2026-02-31' });
    expect(res.error.code).toBe('INVALID_PARAMS');
    const ok = await rpc(ports[0], 'cal2', 'search_posts', { since: '2026-02-28' });
    expect(ok.error).toBeUndefined();
  });
});

describe('権限の失効と送る直前の確認 (指摘 1・2)', () => {
  it('nativeMessaging の権限が外されたら、待たずに切断して permission_missing を示す', async () => {
    await updateSettings({ mcpBridge: true });
    const { deps, ports, state } = setup();
    const bridge = new McpBridge(deps);
    await connectListening(bridge, ports);
    state.permissionCb?.(['nativeMessaging']);
    expect(bridge.getStatus().state).toBe('permission_missing');
    expect(ports[0].disconnected).toBe(1);
    expect(deps.publish).toHaveBeenCalled();
  });

  it('ほかの権限だけが外されたときは、切らない', async () => {
    await updateSettings({ mcpBridge: true });
    const { deps, ports, state } = setup();
    const bridge = new McpBridge(deps);
    await connectListening(bridge, ports);
    state.permissionCb?.(['storage']);
    expect(bridge.getStatus().state).toBe('connected');
    expect(ports[0].disconnected).toBe(0);
  });

  it('作り直しは、送る直前に権限が無ければ rotate_token を送らず、閉じる', async () => {
    await updateSettings({ mcpBridge: true });
    const { deps, ports, state } = setup();
    const bridge = new McpBridge(deps);
    await connectListening(bridge, ports);
    state.permitted = false;
    expect(await bridge.rotateToken()).toBe(false);
    expect(ports[0].posted.some((m) => m.type === 'rotate_token')).toBe(false);
    expect(bridge.getStatus().state).toBe('permission_missing');
  });

  it('設定の変更で config を送る直前に権限が無ければ、config は送らない', async () => {
    await updateSettings({ mcpBridge: true });
    const { deps, ports, state } = setup();
    const bridge = new McpBridge(deps);
    await connectListening(bridge, ports);
    state.permitted = false;
    await updateSettings({ mcpPort: 17401 });
    state.settingsCb?.(await getSettings());
    await flush();
    expect(ports[0].posted.filter((m) => m.type === 'config')).toHaveLength(1);
  });

  it('書き込みの確認のあとに設定がオフになっていたら、フォルダを作らない', async () => {
    await updateSettings({ mcpBridge: true, mcpAllowWrite: true });
    const { deps, ports } = setup();
    const realPermission = deps.hasPermission;
    let armed = false;
    deps.hasPermission = async () => {
      const ok = await realPermission();
      // 権限の確認の await の間に、別の画面が連携をオフにする
      // 別の画面が保存した想定で、保存領域を直接書く (この中から updateSettings を呼ぶと、保存のロックで止まる)
      if (armed) await chrome.storage.local.set({ mcpSettings: { mcpBridge: false, mcpAllowWrite: true, mcpPort: 17322, mcpTailscale: false } });
      return ok;
    };
    const bridge = new McpBridge(deps);
    await connectListening(bridge, ports);
    armed = true;
    const before = (data.folders as Folder[]).length;
    const res = await rpc(ports[0], 'late1', 'create_folder', { accountId: 'sample_a', name: '架空の棚' });
    // 保存せず、応答も送らない (設定がオフの接続からは、応答を返さない)
    expect(res).toBeUndefined();
    expect((data.folders as Folder[]).length).toBe(before);
  });
});

describe('requestId の厳密な照合 (指摘 3)', () => {
  it('要求 ID の無い host_status は、保留の config のタイマーを消さない', async () => {
    await updateSettings({ mcpBridge: true });
    const { deps, ports, timers } = setup();
    const bridge = new McpBridge(deps);
    await bridge.start();
    // 古い config の通知のように、要求 ID が無い listening が届く
    ports[0].emit({ type: 'host_status', state: 'listening', port: 17322, urls: [], token: 'sample-token-0000' });
    await flush();
    // 保留の config の待ちは残っているので、時間切れで閉じる
    timers.filter((t) => t.ms === MCP_CONNECT_TIMEOUT_MS).at(0)!.fn();
    await flush();
    expect(ports[0].disconnected).toBe(1);
  });

  it('知らない要求 ID の host_status は、保留の config の待ちも消さない', async () => {
    await updateSettings({ mcpBridge: true });
    const { deps, ports, timers } = setup();
    const bridge = new McpBridge(deps);
    await bridge.start();
    ports[0].emit({ type: 'host_status', requestId: 'cfg_old', state: 'listening', port: 17322, urls: [] });
    await flush();
    timers.filter((t) => t.ms === MCP_CONNECT_TIMEOUT_MS).at(0)!.fn();
    await flush();
    expect(bridge.getStatus().state).toBe('error');
  });

  it('要求 ID の無い host_status では、作り直しを完了させず、表示中のトークンも残さない', async () => {
    await updateSettings({ mcpBridge: true });
    const { deps, ports } = setup();
    const bridge = new McpBridge(deps);
    await connectListening(bridge, ports);
    expect(await bridge.rotateToken()).toBe(true);
    ports[0].emit({ type: 'host_status', state: 'listening', port: 17322, urls: [], token: 'sample-token-0009' });
    await flush();
    expect(bridge.getStatus().token).toBeUndefined();
    expect(await bridge.rotateToken()).toBe(false);
  });
});

describe('RPC のエラーの文言 (指摘 Low 2)', () => {
  it('入力の誤りは、コードごとの定型の英語文だけを返す (入力の値や翻訳文は載せない)', async () => {
    await updateSettings({ mcpBridge: true, mcpAllowWrite: true });
    const { deps, ports } = setup();
    const bridge = new McpBridge(deps);
    await connectListening(bridge, ports);
    const bad = await rpc(ports[0], 'msg1', 'search_posts', { limit: 0 });
    expect(bad.error).toEqual({ code: 'INVALID_PARAMS', message: 'invalid parameters' });
    const missing = await rpc(ports[0], 'msg2', 'add_to_folders', {
      accountId: 'sample_a',
      tweetIds: ['1'],
      folderIds: ['sample_none'],
    });
    expect(missing.error).toEqual({ code: 'NOT_FOUND', message: 'not found' });
    expect(JSON.stringify(missing.error)).not.toMatch(/[ぁ-んァ-ヶ一-龠]/);
  });
});

describe('ロック・Settings の後始末 (指摘 Low 3)', () => {
  it('設定の読み出しが失敗しても、起動時の処理は未処理の拒否を残さず error を示す', async () => {
    await updateSettings({ mcpBridge: true });
    const { deps } = setup();
    deps.getSettings = async () => {
      throw new Error('boom');
    };
    const bridge = new McpBridge(deps);
    // 呼び出し側 (起動の処理) は、拒否を受けて捨てる。接続の状態だけは error になる
    await bridge.start().catch(() => undefined);
    expect(bridge.getStatus().state).toBe('error');
  });
});

describe('接続の制御と権限のない状態 (指摘 1)', () => {
  it('connect も disconnect も、権限のない状態では例外を出さず、権限なしを示す', async () => {
    await updateSettings({ mcpBridge: true });
    const { deps, state } = setup();
    state.permitted = false;
    const bridge = new McpBridge(deps);
    await bridge.connect();
    expect(bridge.getStatus().state).toBe('permission_missing');
    await bridge.disconnect();
    expect(bridge.getStatus().state).toBe('disabled');
  });
});

describe('旧構成のセッションと、古い切断の指示 (指摘 1・3)', () => {
  it('Tailscale を外した設定が確定したら、通知を待たず、旧構成のセッションは RPC を通さない', async () => {
    await updateSettings({ mcpBridge: true, mcpTailscale: true });
    const { deps, ports } = setup();
    const bridge = new McpBridge(deps);
    await connectListening(bridge, ports);
    // 設定だけが確定し、接続の側へはまだ通知が届いていない
    await updateSettings({ mcpTailscale: false });
    const res = await rpc(ports[0], 'ts1', 'list_accounts');
    expect(res).toBeUndefined();
  });

  it('設定の通知で新しい構成を送ったあとは、RPC が通る', async () => {
    await updateSettings({ mcpBridge: true, mcpTailscale: true });
    const { deps, ports, state } = setup();
    const bridge = new McpBridge(deps);
    await connectListening(bridge, ports);
    await updateSettings({ mcpTailscale: false });
    state.settingsCb?.(await getSettings());
    await flush();
    // 新しい構成の listening を受けるまでは通らない。受けたあとは通る
    const cfg = ports[0].posted.filter((m) => m.type === 'config').at(-1);
    ports[0].emit({ type: 'host_status', requestId: cfg.requestId, state: 'listening', port: 17322, urls: [] });
    await flush();
    const res = await rpc(ports[0], 'ts2', 'list_accounts');
    expect(res.ok).toBe(true);
  });

  it('別の画面が連携をオンにし直したあとの古い切断の指示は無視し、接続を保つ', async () => {
    await updateSettings({ mcpBridge: true });
    const { deps, ports } = setup();
    const bridge = new McpBridge(deps);
    await connectListening(bridge, ports);
    await bridge.disconnect();
    expect(bridge.getStatus().state).toBe('connected');
    expect(ports[0].disconnected).toBe(0);
  });
});

describe('並行する接続の要求 (指摘 4)', () => {
  it('強制でない接続の要求が並んでも、接続済みのポートを切らない', async () => {
    await updateSettings({ mcpBridge: true });
    const { deps, ports } = setup();
    const bridge = new McpBridge(deps);
    await connectListening(bridge, ports);
    await Promise.all([bridge.connect(), bridge.connect()]);
    expect(ports[0].disconnected).toBe(0);
    expect(deps.connectNative).toHaveBeenCalledTimes(1);
  });
});

describe('新しい構成の反映まで RPC を通さない (指摘 1)', () => {
  it('config を送り直してから listening が届くまでは、RPC を拒否する', async () => {
    await updateSettings({ mcpBridge: true, mcpTailscale: true });
    const { deps, ports, state } = setup();
    const bridge = new McpBridge(deps);
    await connectListening(bridge, ports);
    await updateSettings({ mcpPort: 17401 });
    state.settingsCb?.(await getSettings());
    await flush();
    // 新しい config は送ったが、まだ listening を受けていない
    expect(ports[0].posted.filter((m) => m.type === 'config')).toHaveLength(2);
    expect(await rpc(ports[0], 'ready1', 'list_accounts')).toBeUndefined();
  });
});

describe('接続の開始は設定のロックの中で行う (指摘 2)', () => {
  it('ホストの起動 (connectNative) は、postshelf:settings のロックの中で行う', async () => {
    vi.stubGlobal('location', { protocol: 'chrome-extension:' });
    await updateSettings({ mcpBridge: true });
    const events: string[] = [];
    Object.defineProperty(navigator, 'locks', {
      value: {
        request: vi.fn(async (_name: string, cb: () => unknown) => {
          events.push('start');
          const result = await cb();
          events.push('end');
          return result;
        }),
      },
      configurable: true,
    });
    try {
      const { deps } = setup();
      const realConnect = deps.connectNative;
      deps.connectNative = (name: string) => {
        events.push('connect');
        return realConnect(name);
      };
      const bridge = new McpBridge(deps);
      events.length = 0;
      await bridge.start();
      expect(events).toEqual(['start', 'connect', 'end']);
    } finally {
      delete (navigator as { locks?: unknown }).locks;
      vi.unstubAllGlobals();
    }
  });
});

describe('rotate_token のタイムアウト (指摘 Low 2)', () => {
  it('応答がタイムアウトしたら、接続を閉じて error を示し、再接続を予約する', async () => {
    await updateSettings({ mcpBridge: true });
    const { deps, ports, timers } = setup();
    const bridge = new McpBridge(deps);
    await connectListening(bridge, ports);
    expect(await bridge.rotateToken()).toBe(true);
    timers.filter((t) => t.ms === MCP_CONNECT_TIMEOUT_MS).at(-1)!.fn();
    await flush();
    expect(bridge.getStatus().state).toBe('error');
    expect(ports[0].disconnected).toBe(1);
    expect(retryTimers(timers).length).toBeGreaterThan(0);
    expect(deps.publish).toHaveBeenCalled();
  });
});

describe('フォルダだけのアカウント (指摘 Medium 5)', () => {
  it('フォルダだけがあるアカウントは list_accounts に現れ、create_folder もできる', async () => {
    await updateSettings({ mcpBridge: true, mcpAllowWrite: true });
    (data.folders as Folder[]).push({ id: 'sample_fo', accountId: 'sample_folder_only', name: '架空の棚', icon: 'ti-folder', order: 0 });
    const { deps, ports } = setup();
    const bridge = new McpBridge(deps);
    await connectListening(bridge, ports);
    const list = await rpc(ports[0], 'fo1', 'list_accounts');
    expect(list.result.accounts.map((a: { id: string }) => a.id)).toContain('sample_folder_only');
    const made = await rpc(ports[0], 'fo2', 'create_folder', { accountId: 'sample_folder_only', name: '架空の棚' });
    expect(made.error).toBeUndefined();
  });
});

describe('構成の世代・期限・古い設定の通知 (第 7 回レビュー)', () => {
  it('構成の反映待ちの間は、RPC に応答せず、反映後に応答する', async () => {
    await updateSettings({ mcpBridge: true, mcpPort: 17322 });
    const { deps, ports, state } = setup();
    const bridge = new McpBridge(deps);
    await connectListening(bridge, ports);
    await updateSettings({ mcpPort: 17401 });
    state.settingsCb!(await getSettings());
    await flush();
    const configs = ports[0].posted.filter((m) => m.type === 'config');
    expect(configs).toHaveLength(2);
    expect(await rpc(ports[0], 'p1', 'list_accounts')).toBeUndefined();
    ports[0].emit({
      type: 'host_status',
      requestId: configs[1].requestId,
      state: 'listening',
      port: 17401,
      urls: ['http://127.0.0.1:17401/mcp'],
      token: 'sample-token-0001',
    });
    await flush();
    expect((await rpc(ports[0], 'p2', 'list_accounts')).ok).toBe(true);
  });

  it('構成の世代が変わる直前に受けた書き込みは、保存も送信もしない', async () => {
    await updateSettings({ mcpBridge: true, mcpPort: 17322, mcpAllowWrite: true });
    const { deps, ports, state } = setup();
    // 最初の権限の確認だけ止める (RPC の確認で止め、そのあいだに構成の反映を進める)
    let holdNext = false;
    let release: () => void = () => {};
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    deps.hasPermission = async () => {
      if (holdNext) {
        holdNext = false;
        await held;
      }
      return state.permitted;
    };
    const bridge = new McpBridge(deps);
    await connectListening(bridge, ports);
    holdNext = true;
    ports[0].emit({
      type: 'rpc_request',
      id: 'w9',
      method: 'create_folder',
      params: { accountId: 'sample_a', name: '架空の遅れた棚' },
    });
    await updateSettings({ mcpPort: 17401 });
    state.settingsCb!(await getSettings());
    await flush();
    release();
    await flush();
    expect(ports[0].posted.find((m) => m.type === 'rpc_response' && m.id === 'w9')).toBeUndefined();
    const folders = await storage.listFolders();
    expect(folders.some((f) => f.name === '架空の遅れた棚')).toBe(false);
  });

  it('古い設定の通知 (オフ) では、いま接続中のポートを切らない', async () => {
    await updateSettings({ mcpBridge: true, mcpPort: 17322 });
    const { deps, ports, state } = setup();
    const bridge = new McpBridge(deps);
    await connectListening(bridge, ports);
    const current = await getSettings();
    state.settingsCb!({ ...current, mcpBridge: false });
    await flush();
    expect(ports[0].disconnected).toBe(0);
    expect((await rpc(ports[0], 'o1', 'list_accounts')).ok).toBe(true);
  });

  it('構成の反映待ちの間は作り直しを送らず、理由を画面に出す', async () => {
    await updateSettings({ mcpBridge: true, mcpPort: 17322 });
    const { deps, ports, state } = setup();
    const bridge = new McpBridge(deps);
    await connectListening(bridge, ports);
    await updateSettings({ mcpPort: 17401 });
    state.settingsCb!(await getSettings());
    await flush();
    expect(await bridge.rotateToken()).toBe(false);
    expect(ports[0].posted.some((m) => m.type === 'rotate_token')).toBe(false);
    expect(bridge.getStatus().errorMessage).toEqual(expect.any(String));
  });

  it('RPC の期限を過ぎた作成は、保存も応答もしない', async () => {
    await updateSettings({ mcpBridge: true, mcpPort: 17322, mcpAllowWrite: true });
    const { deps, ports } = setup();
    // 呼ぶたびに時刻が進む。受け付けた時点の期限 (1 秒後) を、次の確認では必ず過ぎている
    let clock = 0;
    deps.now = () => (clock += 5000);
    deps.rpcTimeoutMs = 1000;
    const bridge = new McpBridge(deps);
    await connectListening(bridge, ports);
    const res = await rpc(ports[0], 't1', 'create_folder', { accountId: 'sample_a', name: '架空の期限切れの棚' });
    expect(res).toBeUndefined();
    const folders = await storage.listFolders();
    expect(folders.some((f) => f.name === '架空の期限切れの棚')).toBe(false);
  });

  it(':を含むアカウント ID は list_accounts に出さず、フォルダ作成も拒否する', async () => {
    await updateSettings({ mcpBridge: true, mcpPort: 17322, mcpAllowWrite: true });
    data.accounts['bad:id'] = { id: 'bad:id', handle: 'sample_bad', lastSeenAt: 1 };
    data.folders.push({ id: 'sample_bad', accountId: 'bad:id', name: '架空の不正な棚', icon: 'ti-folder', order: 0 });
    const { deps, ports } = setup();
    const bridge = new McpBridge(deps);
    await connectListening(bridge, ports);
    const list = await rpc(ports[0], 'b1', 'list_accounts');
    expect(list.result.accounts.some((a: any) => a.id === 'bad:id')).toBe(false);
    const create = await rpc(ports[0], 'b2', 'create_folder', { accountId: 'bad:id', name: '架空の新しい棚' });
    expect(create).toMatchObject({ ok: false, error: { code: 'INVALID_PARAMS' } });
  });
});

describe('ホストの期限・作り直しの確定・ポート使用中の回復 (第 8 回レビュー)', () => {
  it('受け取った時点で過ぎているホストの期限の要求は、保存も応答もしない', async () => {
    await updateSettings({ mcpBridge: true, mcpPort: 17322, mcpAllowWrite: true });
    const { deps, ports } = setup();
    const bridge = new McpBridge(deps);
    await connectListening(bridge, ports);
    ports[0].emit({
      type: 'rpc_request',
      id: 'h1',
      method: 'create_folder',
      params: { accountId: 'sample_a', name: '架空の期限切れの棚' },
      deadlineMs: Date.now() - 1000,
    });
    await flush();
    expect(ports[0].posted.find((m) => m.type === 'rpc_response' && m.id === 'h1')).toBeUndefined();
    const folders = await storage.listFolders();
    expect(folders.some((f) => f.name === '架空の期限切れの棚')).toBe(false);
  });

  it('保存の直前にホストの期限を過ぎた要求は、保存も応答もしない', async () => {
    await updateSettings({ mcpBridge: true, mcpPort: 17322, mcpAllowWrite: true });
    const { deps, ports } = setup();
    // 呼ぶたびに時刻が進む。受け付けた時点ではホストの期限 (6000) より前、保存の確認ではそれを過ぎている
    let clock = 0;
    deps.now = () => (clock += 5000);
    deps.rpcTimeoutMs = 60_000;
    const bridge = new McpBridge(deps);
    await connectListening(bridge, ports);
    ports[0].emit({
      type: 'rpc_request',
      id: 'h2',
      method: 'create_folder',
      params: { accountId: 'sample_a', name: '架空の遅い棚' },
      deadlineMs: 6000,
    });
    await flush();
    expect(ports[0].posted.find((m) => m.type === 'rpc_response' && m.id === 'h2')).toBeUndefined();
    const folders = await storage.listFolders();
    expect(folders.some((f) => f.name === '架空の遅い棚')).toBe(false);
  });

  it('作り直しを送る直前にオフが確定していたら、rotate_token を送らない', async () => {
    await updateSettings({ mcpBridge: true, mcpPort: 17322 });
    const { deps, ports } = setup();
    // オフの確定は、ロックの中で読む設定に反映される (保存は別の画面が行った想定)
    let off = false;
    const readSettings = deps.getSettings;
    deps.getSettings = async () => {
      const s = await readSettings();
      return off ? { ...s, mcpBridge: false } : s;
    };
    const bridge = new McpBridge(deps);
    await connectListening(bridge, ports);
    off = true;
    expect(await bridge.rotateToken()).toBe(false);
    expect(ports[0].posted.some((m) => m.type === 'rotate_token')).toBe(false);
  });

  it('ポート使用中の状態で「接続」を押すと、古いポートを閉じて作り直し、回復する', async () => {
    await updateSettings({ mcpBridge: true, mcpPort: 17322 });
    const { deps, ports } = setup();
    const bridge = new McpBridge(deps);
    await bridge.start();
    const requestId = ports[0].posted.find((m) => m.type === 'config')?.requestId;
    ports[0].emit({ type: 'host_status', requestId, state: 'port_in_use', port: 17322, urls: [] });
    await flush();
    expect(bridge.getStatus().state).toBe('port_in_use');
    await bridge.connect(false);
    await flush();
    expect(ports).toHaveLength(2);
    expect(ports[0].disconnected).toBeGreaterThan(0);
    expect(ports[1].posted.find((m) => m.type === 'config')).toBeTruthy();
  });
});

describe('送信の失敗の再接続・反映待ちのトークン (第 9 回レビュー)', () => {
  it('送信の失敗が続くと、上限 (MCP_MAX_RECONNECTS) まで再接続してから error で止まる', async () => {
    await updateSettings({ mcpBridge: true });
    const { deps, timers } = setup();
    deps.connectNative = vi.fn(() => {
      const p = fakePort();
      p.postMessage = () => {
        throw new Error('disconnected');
      };
      return p as unknown as NativePort;
    });
    const bridge = new McpBridge(deps);
    await bridge.start();
    await flush();
    for (let i = 0; i < MCP_MAX_RECONNECTS; i++) {
      // 直近に予約された再接続を実行する (実行のたびに、次の再接続が 1 つ予約される)
      const all = retryTimers(timers);
      all[all.length - 1].fn();
      await flush();
    }
    expect(deps.connectNative).toHaveBeenCalledTimes(1 + MCP_MAX_RECONNECTS);
    expect(bridge.getStatus().state).toBe('error');
    expect(retryTimers(timers)).toHaveLength(MCP_MAX_RECONNECTS);
  });

  it('構成の反映待ちの間は、旧トークンを返さない', async () => {
    await updateSettings({ mcpBridge: true, mcpPort: 17322 });
    const { deps, ports, state } = setup();
    const bridge = new McpBridge(deps);
    await connectListening(bridge, ports);
    expect(bridge.getStatus().token).toBe('sample-token-0000');
    await updateSettings({ mcpPort: 17401 });
    state.settingsCb!(await getSettings());
    await flush();
    expect(bridge.getStatus().token).toBeUndefined();
  });

  it('作り直しの途中は、トークンを返さない', async () => {
    await updateSettings({ mcpBridge: true, mcpPort: 17322 });
    const { deps, ports } = setup();
    const bridge = new McpBridge(deps);
    await connectListening(bridge, ports);
    expect(await bridge.rotateToken()).toBe(true);
    expect(bridge.getStatus().token).toBeUndefined();
  });
});

describe('トークンの世代・古い再接続・同期の期限 (第 10 回レビュー)', () => {
  it('作り直しが始まったあとに、ロック待ちだった旧トークンの書き込みは保存しない', async () => {
    await updateSettings({ mcpBridge: true, mcpPort: 17322, mcpAllowWrite: true });
    const { deps, ports, state } = setup();
    // 接続のあと、書き込みの設定のロックの中の権限の確認 (3 回目: 手前の確認 2 回のあと) だけを止める
    let releaseLocked: () => void = () => {};
    const lockedGate = new Promise<void>((resolve) => {
      releaseLocked = resolve;
    });
    let armed = false;
    let calls = 0;
    deps.hasPermission = async () => {
      if (armed && ++calls === 3) await lockedGate;
      return state.permitted;
    };
    const bridge = new McpBridge(deps);
    await connectListening(bridge, ports);
    armed = true;
    ports[0].emit({
      type: 'rpc_request',
      id: 't1',
      method: 'create_folder',
      params: { accountId: 'sample_a', name: '架空の旧トークンの棚' },
    });
    await flush();
    // 書き込みはロックの中で、確認の 2 回目で止まっている。そのあいだに作り直しを始める
    const rotated = bridge.rotateToken();
    await flush();
    releaseLocked();
    expect(await rotated).toBe(true);
    await flush();
    const folders = await storage.listFolders();
    expect(folders.some((f) => f.name === '架空の旧トークンの棚')).toBe(false);
  });

  it('予約した再接続が発火したとき、もう新しい接続があれば開かない', async () => {
    await updateSettings({ mcpBridge: true, mcpPort: 17322 });
    const { deps, ports, timers } = setup();
    let opened = 0;
    let first = true;
    deps.connectNative = vi.fn(() => {
      opened++;
      const p = fakePort();
      if (first) {
        first = false;
        p.postMessage = () => {
          throw new Error('disconnected');
        };
      }
      ports.push(p);
      return p as unknown as NativePort;
    });
    const bridge = new McpBridge(deps);
    await bridge.start();
    await flush();
    // 最初の失敗で予約された再接続 (古い予約)
    const stale = retryTimers(timers)[0];
    // 手動の接続で新しいポートを開き、待ち受けまで進めてから、そのポートを切る (新しい予約が入る)
    await bridge.connect(true);
    await flush();
    const requestId = ports[1].posted.find((m) => m.type === 'config')?.requestId;
    ports[1].emit({ type: 'host_status', requestId, state: 'listening', port: 17322, urls: [], token: 'sample-token-0000' });
    await flush();
    ports[1].drop();
    await flush();
    const before = opened;
    // 古い予約が今になって発火しても、新しい予約のあいだに別の接続は開かない
    stale.fn();
    await flush();
    expect(opened).toBe(before);
    expect(bridge.getStatus().state).toBe('connecting');
  });
});

describe('T7 最終レビューの回帰テスト', () => {
  it('export_data が上限 (exportMaxBytes) を超えるときは、1 チャンクも送らず INTERNAL_ERROR を返す (Medium 1)', async () => {
    await updateSettings({ mcpBridge: true });
    data.accounts = { sample_a: { id: 'sample_a', handle: 'sample_a', lastSeenAt: 1 } };
    seedBookmarks(data, [bookmark('1', 'sample_a', ['sample_p'], 10)]);
    const { deps, ports } = setup();
    deps.exportMaxBytes = 32;
    const bridge = new McpBridge(deps);
    await bridge.start();
    const requestId = ports[0].posted.find((m) => m.type === 'config')?.requestId;
    ports[0].emit({ type: 'host_status', requestId, state: 'listening', port: 17322, urls: [], token: 'sample-token-0000' });
    await flush();
    ports[0].posted.length = 0;

    ports[0].emit({ type: 'rpc_request', id: 'exp-over', method: 'export_data', params: {} });
    await flush();
    expect(ports[0].posted.filter((m) => m.type === 'rpc_chunk')).toHaveLength(0);
    const res = ports[0].posted.find((m) => m.type === 'rpc_response' && m.id === 'exp-over');
    expect(res).toMatchObject({ ok: false, error: { code: 'INTERNAL_ERROR' } });
    expect(res?.error?.message).toContain('100 MiB');
  });

  it('構成の切替中 (pendingConfigId あり) に届いた旧構成の自発通知で接続済みや旧 URL へ上書きしない (Low 1)', async () => {
    await updateSettings({ mcpBridge: true, mcpPort: 17322 });
    const { deps, ports, state } = setup();
    const bridge = new McpBridge(deps);
    await bridge.start();
    const firstReq = ports[0].posted.find((m) => m.type === 'config')?.requestId;
    ports[0].emit({
      type: 'host_status',
      requestId: firstReq,
      state: 'listening',
      port: 17322,
      urls: ['http://127.0.0.1:17322/mcp'],
      token: 'sample-token-0000',
    });
    await flush();
    expect(bridge.getStatus().state).toBe('connected');

    // ポート変更を始めて、新構成の応答待ち (connecting) にする
    const nextSettings = await updateSettings({ mcpPort: 17323 });
    state.settingsCb?.(nextSettings);
    await flush();
    expect(bridge.getStatus().state).toBe('connecting');

    // 新構成の応答より前に、旧構成の自発通知 (requestId なし) が届く
    ports[0].emit({
      type: 'host_status',
      state: 'listening',
      port: 17322,
      urls: ['http://127.0.0.1:17322/mcp'],
      token: 'sample-token-0000',
    });
    await flush();
    expect(bridge.getStatus().state).toBe('connecting');
    expect(bridge.getStatus().urls).toEqual([]);

    // 新構成に対応する requestId の応答で初めて connected に切り替わる
    const configs = ports[0].posted.filter((m) => m.type === 'config');
    const secondReq = configs[configs.length - 1]?.requestId;
    ports[0].emit({
      type: 'host_status',
      requestId: secondReq,
      state: 'listening',
      port: 17323,
      urls: ['http://127.0.0.1:17323/mcp'],
      token: 'sample-token-0000',
    });
    await flush();
    expect(bridge.getStatus().state).toBe('connected');
    expect(bridge.getStatus().port).toBe(17323);
    expect(bridge.getStatus().urls).toEqual(['http://127.0.0.1:17323/mcp']);
  });

  it('インポート済みのコロン付きフォルダ ID でも検索・親指定・仕分けができる (Medium 3)', async () => {
    await updateSettings({ mcpBridge: true, mcpAllowWrite: true });
    data.accounts = { sample_a: { id: 'sample_a', handle: 'sample_a', lastSeenAt: 1 } };
    data.folders = [{ id: 'imported:reading', accountId: 'sample_a', name: '取り込んだ棚', icon: 'ti-folder', order: 0 }];
    seedBookmarks(data, [bookmark('10', 'sample_a', ['imported:reading'], 10), bookmark('11', 'sample_a', [INBOX_ID], 20)]);
    const { deps, ports } = setup();
    const bridge = new McpBridge(deps);
    await bridge.start();
    const requestId = ports[0].posted.find((m) => m.type === 'config')?.requestId;
    ports[0].emit({ type: 'host_status', requestId, state: 'listening', port: 17322, urls: [], token: 'sample-token-0000' });
    await flush();

    ports[0].emit({ type: 'rpc_request', id: 's1', method: 'search_posts', params: { accountId: 'sample_a', folderId: 'imported:reading' } });
    ports[0].emit({ type: 'rpc_request', id: 'c1', method: 'create_folder', params: { accountId: 'sample_a', name: '子フォルダ', parentId: 'imported:reading' } });
    ports[0].emit({ type: 'rpc_request', id: 'a1', method: 'add_to_folders', params: { accountId: 'sample_a', tweetIds: ['11'], folderIds: ['imported:reading'] } });
    await flush();

    const searchRes = ports[0].posted.find((m) => m.type === 'rpc_response' && m.id === 's1');
    const createRes = ports[0].posted.find((m) => m.type === 'rpc_response' && m.id === 'c1');
    const addRes = ports[0].posted.find((m) => m.type === 'rpc_response' && m.id === 'a1');
    expect(searchRes?.ok).toBe(true);
    expect(searchRes?.result?.posts.map((p: any) => p.tweetId)).toEqual(['10']);
    expect(createRes?.ok).toBe(true);
    expect(createRes?.result?.folder?.parentId).toBe('imported:reading');
    expect(addRes?.ok).toBe(true);
    expect(addRes?.result?.updated).toBe(1);
  });

  it('構成切替中に直前の rotate_token 応答が届いても待ちを解除し、次の config 応答で新トークンが戻る (T7-r2 Medium 2)', async () => {
    await updateSettings({ mcpBridge: true, mcpPort: 17322 });
    const { deps, ports, timers, state } = setup();
    const bridge = new McpBridge(deps);
    await bridge.start();
    const cfg1 = ports[0].posted.find((m) => m.type === 'config')?.requestId;
    ports[0].emit({
      type: 'host_status',
      requestId: cfg1,
      state: 'listening',
      port: 17322,
      urls: ['http://127.0.0.1:17322/mcp'],
      token: 'sample-token-0001',
    });
    await flush();

    // 作り直しを開始し、応答が返る前にポート変更 (構成切替) が発生する
    expect(await bridge.rotateToken()).toBe(true);
    const rotId = ports[0].posted.find((m) => m.type === 'rotate_token')?.id;
    const rotTimerCount = timers.length;
    const nextSettings = await updateSettings({ mcpPort: 17323 });
    state.settingsCb?.(nextSettings);
    await flush();
    expect(bridge.getStatus().state).toBe('connecting');

    // 先に rotate_token の応答が届く: 待ちを解除するが、構成切替中なので connecting のまま
    ports[0].emit({
      type: 'host_status',
      requestId: rotId,
      state: 'listening',
      port: 17322,
      urls: ['http://127.0.0.1:17322/mcp'],
      token: 'sample-token-0002',
    });
    await flush();
    expect(bridge.getStatus().state).toBe('connecting');
    expect(bridge.getStatus().urls).toEqual([]);
    expect(deps.clearTimer).toHaveBeenCalledWith(rotTimerCount);

    // 続いて新構成の config 応答が届く: connected になり新トークンが戻る
    const configs = ports[0].posted.filter((m) => m.type === 'config');
    const cfg2 = configs[configs.length - 1]?.requestId;
    ports[0].emit({
      type: 'host_status',
      requestId: cfg2,
      state: 'listening',
      port: 17323,
      urls: ['http://127.0.0.1:17323/mcp'],
      token: 'sample-token-0002',
    });
    await flush();
    expect(bridge.getStatus()).toMatchObject({
      state: 'connected',
      port: 17323,
      token: 'sample-token-0002',
      urls: ['http://127.0.0.1:17323/mcp'],
    });
  });

  it('rotate_token がエラー応答を返したときも作り直しの待ちタイマーを解除する (T7-r2 Medium 2)', async () => {
    await updateSettings({ mcpBridge: true });
    const { deps, ports, timers } = setup();
    const bridge = new McpBridge(deps);
    await bridge.start();
    const cfg1 = ports[0].posted.find((m) => m.type === 'config')?.requestId;
    ports[0].emit({ type: 'host_status', requestId: cfg1, state: 'listening', port: 17322, urls: [], token: 'sample-token-0001' });
    await flush();
    expect(await bridge.rotateToken()).toBe(true);
    const rotId = ports[0].posted.find((m) => m.type === 'rotate_token')?.id;
    const rotTimerId = timers.length;
    ports[0].emit({ type: 'host_status', requestId: rotId, state: 'error', port: 17322, urls: [], message: 'disk error' });
    await flush();
    expect(deps.clearTimer).toHaveBeenCalledWith(rotTimerId);
    // 稼働中の接続状態と既存トークンは保ち、rotateError に失敗理由を載せる (T7-r4 Low 5)
    expect(bridge.getStatus().state).toBe('connected');
    expect(bridge.getStatus().token).toBe('sample-token-0001');
    expect(bridge.getStatus().rotateError).toBe('disk error');
  });

  it('config にはプロファイル固有の UUID profileId を載せ、exportData には含めない (T7-r2 Medium 4)', async () => {
    await updateSettings({ mcpBridge: true });
    const { deps, ports } = setup();
    const bridge = new McpBridge(deps);
    await bridge.start();
    const cfg = ports[0].posted.find((m) => m.type === 'config');
    expect(cfg?.profileId).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i);
    expect(data.mcpProfileId).toBe(cfg?.profileId);
    const exported = JSON.stringify(await storage.exportData());
    expect(exported).not.toContain(cfg.profileId);
  });

  it('profileId を取得・保存できないときは config を送らずエラーで停止する (T7-r3 Medium 1)', async () => {
    await updateSettings({ mcpBridge: true });
    vi.spyOn(chrome.storage.local, 'set').mockRejectedValueOnce(new Error('quota'));
    const { deps, ports } = setup();
    const bridge = new McpBridge(deps);
    await bridge.start();
    await flush();
    expect(ports[0].posted.filter((m) => m.type === 'config')).toHaveLength(0);
    expect(bridge.getStatus().state).toBe('error');
    expect(bridge.getStatus().errorMessage).toBe('profileId unavailable');
  });

  it('旧ホストが host_status に profileId をエコーしないときは拒否して停止する (T7-r3 Medium 1)', async () => {
    await updateSettings({ mcpBridge: true });
    const { deps, ports } = setup();
    const bridge = new McpBridge(deps);
    await bridge.start();
    const cfg1 = ports[0].posted.find((m) => m.type === 'config')?.requestId;
    ports[0].emit({
      type: 'host_status',
      requestId: cfg1,
      profileId: undefined,
      state: 'listening',
      port: 17322,
      urls: ['http://127.0.0.1:17322/mcp'],
      token: 'sample-token-0001',
    });
    await flush();
    expect(bridge.getStatus().state).toBe('error');
    expect(bridge.getStatus().errorMessage).toBe('incompatible host');
    expect(bridge.getStatus().token).toBeUndefined();
  });

  it('rotate_token が失敗し同時の構成切替が成功しても、rotateError として失敗理由を保持して画面へ伝える (T7-r3 Medium 4)', async () => {
    await updateSettings({ mcpBridge: true, mcpPort: 17322 });
    const { deps, ports, state } = setup();
    const bridge = new McpBridge(deps);
    await bridge.start();
    const cfg1 = ports[0].posted.find((m) => m.type === 'config')?.requestId;
    ports[0].emit({
      type: 'host_status',
      requestId: cfg1,
      state: 'listening',
      port: 17322,
      urls: ['http://127.0.0.1:17322/mcp'],
      token: 'sample-token-0001',
    });
    await flush();

    expect(await bridge.rotateToken()).toBe(true);
    const rotId = ports[0].posted.find((m) => m.type === 'rotate_token')?.id;
    const nextSettings = await updateSettings({ mcpPort: 17323 });
    state.settingsCb?.(nextSettings);
    await flush();

    // 作り直しは失敗し、続いて構成切替が成功する
    ports[0].emit({ type: 'host_status', requestId: rotId, state: 'error', port: 17322, urls: [], message: 'disk full' });
    await flush();
    const configs = ports[0].posted.filter((m) => m.type === 'config');
    const cfg2 = configs[configs.length - 1]?.requestId;
    ports[0].emit({
      type: 'host_status',
      requestId: cfg2,
      state: 'listening',
      port: 17323,
      urls: ['http://127.0.0.1:17323/mcp'],
      token: 'sample-token-0001',
    });
    await flush();
    expect(bridge.getStatus().state).toBe('connected');
    expect(bridge.getStatus().rotateError).toBe('disk full');
  });

  it('ready 未到達で拒否された rotateToken は tokenEpoch を進めず実行中の RPC を止めない (Opus M3)', async () => {
    await updateSettings({ mcpBridge: true, mcpPort: 17322 });
    const { deps, ports, state } = setup();
    const bridge = new McpBridge(deps);
    await connectListening(bridge, ports);
    // ポート変更を始めて ready=false (構成反映待ち) にする
    const nextSettings = await updateSettings({ mcpPort: 17323 });
    state.settingsCb?.(nextSettings);
    await flush();
    // ready=false のため rotateToken は拒否され、世代も進まない
    expect(await bridge.rotateToken()).toBe(false);
    // 構成反映が完了すれば通常の RPC がそのまま通る
    const configs = ports[0].posted.filter((m) => m.type === 'config');
    const cfg2 = configs[configs.length - 1]?.requestId;
    ports[0].emit({
      type: 'host_status',
      requestId: cfg2,
      state: 'listening',
      port: 17323,
      urls: ['http://127.0.0.1:17323/mcp'],
      token: 'sample-token-0001',
    });
    await flush();
    ports[0].emit({ type: 'rpc_request', id: 'after-refused-rot', method: 'list_accounts', params: {} });
    await flush();
    expect(ports[0].posted.some((m) => m.type === 'rpc_response' && m.id === 'after-refused-rot' && m.ok === true)).toBe(true);
  });

  it('search_posts の日付絞り込みは壊れた createdAt で savedAt にフォールバックし、日付のみ until はその日の終わりまで含める (Opus L1)', async () => {
    await updateSettings({ mcpBridge: true, mcpPort: 17322 });
    await storage.setBookmarkFolders('d1', [], {
      text: '架空日付テスト1',
      author: 'Sample',
      handle: '@sample',
      media: [],
      url: 'https://x.com/sample/status/d1',
      createdAt: '2026-01-31T15:30:00.000Z',
    });
    const savedAt = Date.parse('2026-01-20T12:00:00.000Z');
    const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(savedAt);
    try {
      await storage.setBookmarkFolders('d2', [], {
        text: '架空日付テスト2',
        author: 'Sample',
        handle: '@sample',
        media: [],
        url: 'https://x.com/sample/status/d2',
        createdAt: 'not-a-valid-date',
      });
    } finally {
      nowSpy.mockRestore();
    }
    const { deps, ports } = setup();
    const bridge = new McpBridge(deps);
    await connectListening(bridge, ports);
    ports[0].emit({
      type: 'rpc_request',
      id: 'date-filter',
      method: 'search_posts',
      params: { since: '2026-01-01', until: '2026-01-31' },
    });
    await flush();
    const res = ports[0].posted.find((m) => m.type === 'rpc_response' && m.id === 'date-filter');
    expect(res?.ok).toBe(true);
    const ids = (res?.result?.posts as { tweetId: string }[]).map((p) => p.tweetId);
    expect(ids).toEqual(expect.arrayContaining(['d1', 'd2']));
  });
});
