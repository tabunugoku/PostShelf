// 版: v86
// MCP の読み取りの経路の性能の手直し (PR 7) が、結果と安全の条件を変えていないことを確かめる。
// UTF-8 のバイト数の数え方、書き出しの逐次の分割、search_posts の 1 回の走査と要求ごとの最新の読み出し、
// 連携オフで起動したときの通知、設定の通知の読み直しの省略。
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  countUtf8Chunks,
  exceedsUtf8Bytes,
  MCP_EXPORT_CHUNK_BYTES,
  McpBridge,
  type McpBridgeDeps,
  type NativePort,
  splitByUtf8Bytes,
} from '../src/background/mcpbridge';
import type { Bookmark } from '../src/shared/models';
import { getSettings, type Settings, updateSettings } from '../src/shared/settings';
import * as storage from '../src/shared/storage';
import { installChromeMock } from './chrome-mock';
import { seedBookmarks } from './stored-bookmarks';

const flush = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

/** ホストとの偽のポート。送ったメッセージを記録し、ホストからのメッセージを流せる */
function fakePort() {
  const posted: any[] = [];
  let onMsg: ((m: unknown) => void) | null = null;
  let onDisc: (() => void) | null = null;
  return {
    posted,
    postMessage(m: unknown) {
      posted.push(m);
    },
    disconnect() {},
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
    emit: (m: unknown) => onMsg?.(m),
    drop: () => onDisc?.(),
  };
}

type FakePort = ReturnType<typeof fakePort>;

function setup(extra: Partial<McpBridgeDeps> = {}) {
  const ports: FakePort[] = [];
  const state = { settingsCb: null as ((s: Settings) => void) | null };
  const deps: Partial<McpBridgeDeps> = {
    connectNative: vi.fn(() => {
      const port = fakePort();
      ports.push(port);
      return port as unknown as NativePort;
    }),
    hasPermission: async () => true,
    getSettings: vi.fn(getSettings),
    onSettingsChanged: (cb) => {
      state.settingsCb = cb;
      return () => {};
    },
    setTimer: () => 1,
    clearTimer: () => {},
    lastErrorMessage: () => undefined,
    publish: vi.fn(),
    onPermissionRemoved: () => () => {},
    ...extra,
  };
  return { bridge: new McpBridge(deps), deps, ports, state };
}

/** 接続して、ホストから config への「待ち受け中」を受けるところまで */
async function connectListening(bridge: McpBridge, ports: FakePort[]) {
  await bridge.start();
  await listen(ports[0]);
}

/** ポートに、直近の config への「待ち受け中」を返す */
async function listen(port: FakePort) {
  const config = port.posted.filter((m) => m.type === 'config').at(-1);
  port.emit({
    type: 'host_status',
    requestId: config.requestId,
    profileId: config.profileId,
    state: 'listening',
    port: 17322,
    urls: ['http://127.0.0.1:17322/mcp'],
    token: 'sample-token-0000',
  });
  await flush();
}

async function rpc(port: FakePort, id: string, method: string, params: unknown = {}) {
  port.emit({ type: 'rpc_request', id, method, params });
  await flush();
  return port.posted.find((m) => m.type === 'rpc_response' && m.id === id);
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
    text: `架空の本文 ${tweetId}`,
    author: 'Sample',
    handle: '@sample_author',
    media: [],
    url: `https://x.com/sample_author/status/${tweetId}`,
    createdAt: '2026-01-01T00:00:00.000Z',
    ...extra,
  },
});

const ids = (res: any): string[] => res.result.posts.map((p: { tweetId: string }) => p.tweetId);

let data: Record<string, any>;
beforeEach(async () => {
  data = installChromeMock();
  data.accounts = {
    sample_a: { id: 'sample_a', handle: 'sample_a', lastSeenAt: 1 },
    sample_b: { id: 'sample_b', handle: 'sample_b', lastSeenAt: 1 },
  };
  data.folders = [
    { id: 'sample_p', accountId: 'sample_a', name: '架空の棚', icon: 'ti-folder', order: 0 },
    { id: 'sample_x', accountId: 'sample_b', name: '別の架空の棚', icon: 'ti-folder', order: 0 },
  ];
  seedBookmarks(data, [
    // 保存日時が同じポストは tweetId の順 (localeCompare) に並ぶ
    bookmark('20', 'sample_a', ['sample_p'], 500),
    bookmark('10', 'sample_a', ['sample_p'], 500),
    bookmark('30', 'sample_a', [], 400, { createdAt: 'broken-date' }),
    bookmark('40', 'sample_a', ['sample_p'], 300, { createdAt: '2025-06-01T00:00:00.000Z' }),
    bookmark('50', 'sample_b', ['sample_x'], 450),
  ]);
  storage.setAccountScope('sample_a');
  await storage.listFolders();
  vi.restoreAllMocks();
});

describe('UTF-8 のバイト数', () => {
  const samples = [
    '',
    'sample',
    'あいう',
    'é',
    '😀',
    'a😀b',
    '\uD800',
    '\uDC00',
    'x\uD800y',
    '\uD83D',
    '\uDE00\uD83D',
    '架空の本文😀\uD800é',
  ];

  it('exceedsUtf8Bytes は TextEncoder のバイト数と同じ境界で判定する (代理対・単独のサロゲートを含む)', () => {
    for (const text of samples) {
      const bytes = new TextEncoder().encode(text).byteLength;
      for (const max of [0, bytes - 1, bytes, bytes + 1, text.length * 3]) {
        if (max < 0) continue;
        expect(exceedsUtf8Bytes(text, max), `${JSON.stringify(text)} / ${max}`).toBe(bytes > max);
      }
    }
  });

  it('文字数の 3 倍が上限以下なら、走査せずに超えないと判定する', () => {
    const text = 'あ'.repeat(10);
    const spy = vi.spyOn(String.prototype, 'charCodeAt');
    expect(exceedsUtf8Bytes(text, 30)).toBe(false);
    expect(spy).not.toHaveBeenCalled();
  });

  it('countUtf8Chunks は splitByUtf8Bytes と同じ数を返す', () => {
    for (const text of ['', 'あ😀い😀う', 'x'.repeat(17), '😀'.repeat(5)]) {
      for (const max of [4, 5, 8, 16]) {
        const chunks = splitByUtf8Bytes(text, max);
        expect(countUtf8Chunks(text, max)).toBe(chunks.length);
        expect(chunks.join('')).toBe(text);
      }
    }
  });
});

describe('連携オフの起動と設定の通知', () => {
  it('連携オフで起動しても、状態は変わらないので画面へ知らせない', async () => {
    const { bridge, deps } = setup();
    await bridge.start();
    expect(bridge.getStatus().state).toBe('disabled');
    expect(deps.publish).not.toHaveBeenCalled();
  });

  it('既にオフでも、切断の操作 (disconnect) はこれまでどおり知らせる', async () => {
    const { bridge, deps } = setup();
    await bridge.start();
    await bridge.disconnect();
    expect(deps.publish).toHaveBeenCalled();
  });

  it('実行中の処理があるときは、接続の組が同じ通知でも最新の設定を読み直す', async () => {
    await updateSettings({ mcpBridge: true });
    const { bridge, deps, ports, state } = setup();
    await connectListening(bridge, ports);
    const current = await getSettings();
    vi.mocked(deps.getSettings!).mockClear();
    // 強制でない接続 (設定を 1 回読む) の途中に、同じ組の通知が届く
    const connecting = bridge.connect();
    state.settingsCb?.(current);
    await connecting;
    await flush();
    await flush();
    expect(deps.getSettings).toHaveBeenCalledTimes(2);
  });

  it('接続を切ってオフにするときは、これまでどおり知らせる', async () => {
    await updateSettings({ mcpBridge: true });
    const { bridge, deps, ports, state } = setup();
    await connectListening(bridge, ports);
    vi.mocked(deps.publish!).mockClear();
    await updateSettings({ mcpBridge: false });
    state.settingsCb?.(await getSettings());
    await flush();
    expect(bridge.getStatus().state).toBe('disabled');
    expect(deps.publish).toHaveBeenCalled();
  });

  it('接続の組が反映済みと同じ通知では、設定を読み直さない', async () => {
    await updateSettings({ mcpBridge: true });
    const { bridge, deps, ports, state } = setup();
    await connectListening(bridge, ports);
    const current = await getSettings();
    vi.mocked(deps.getSettings!).mockClear();
    state.settingsCb?.({ ...current, mcpAllowWrite: !current.mcpAllowWrite });
    await flush();
    expect(deps.getSettings).not.toHaveBeenCalled();
  });

  it('接続の組が違う通知では、最新の設定を読み直して反映する', async () => {
    await updateSettings({ mcpBridge: true });
    const { bridge, deps, ports, state } = setup();
    await connectListening(bridge, ports);
    await updateSettings({ mcpPort: 17401 });
    vi.mocked(deps.getSettings!).mockClear();
    state.settingsCb?.(await getSettings());
    await flush();
    expect(deps.getSettings).toHaveBeenCalled();
    expect(ports[0].posted.filter((m) => m.type === 'config').at(-1)).toMatchObject({ port: 17401 });
  });
});

describe('search_posts の 1 回の走査', () => {
  it('保存日時の降順・同じ時刻は tweetId の順で、ページを送っても重ならない', async () => {
    await updateSettings({ mcpBridge: true });
    const { bridge, ports } = setup();
    await connectListening(bridge, ports);
    const first = await rpc(ports[0], 'q1', 'search_posts', { limit: 2 });
    expect(ids(first)).toEqual(['10', '20']);
    expect(first.result).toMatchObject({ total: 5, nextCursor: '2' });
    const second = await rpc(ports[0], 'q2', 'search_posts', { limit: 2, cursor: '2' });
    expect(ids(second)).toEqual(['50', '30']);
    const last = await rpc(ports[0], 'q3', 'search_posts', { limit: 2, cursor: '4' });
    expect(ids(last)).toEqual(['40']);
    expect(last.result.nextCursor).toBeUndefined();
    const end = await rpc(ports[0], 'q4', 'search_posts', { limit: 2, cursor: '5' });
    expect(end.result).toEqual({ posts: [], total: 5 });
    const beyond = await rpc(ports[0], 'q5', 'search_posts', { limit: 2, cursor: '6' });
    expect(beyond.error.code).toBe('INVALID_PARAMS');
  });

  it('期間の条件が無いときは、投稿日時を解釈しない', async () => {
    await updateSettings({ mcpBridge: true });
    const { bridge, ports } = setup();
    await connectListening(bridge, ports);
    const parse = vi.spyOn(Date, 'parse');
    const res = await rpc(ports[0], 'd1', 'search_posts', { accountId: 'sample_a' });
    expect(res.result.total).toBe(4);
    expect(parse).not.toHaveBeenCalled();
  });

  it('期間の条件があるときは、1 件につき 1 回だけ投稿日時を解釈する', async () => {
    await updateSettings({ mcpBridge: true });
    const { bridge, ports } = setup();
    await connectListening(bridge, ports);
    const parse = vi.spyOn(Date, 'parse');
    const res = await rpc(ports[0], 'd2', 'search_posts', { since: '2025-01-01', until: '2025-12-31' });
    expect(ids(res)).toEqual(['40']);
    // since と until の解釈 2 回と、5 件の投稿日時 (壊れた日付も 1 回)
    expect(parse).toHaveBeenCalledTimes(2 + 5);
  });
});

describe('要求ごとに最新の保存を読む', () => {
  it('ページ送りも list_folders も、要求ごとに保存から読み直す', async () => {
    await updateSettings({ mcpBridge: true });
    const { bridge, ports } = setup();
    await connectListening(bridge, ports);
    const read = vi.spyOn(storage, 'listAllBookmarks');
    await rpc(ports[0], 'c1', 'search_posts', { limit: 2 });
    await rpc(ports[0], 'c2', 'search_posts', { limit: 2, cursor: '2' });
    await rpc(ports[0], 'c3', 'list_folders', {});
    expect(read).toHaveBeenCalledTimes(3);
  });

  // 実機の chrome.storage.onChanged は削除の完了より遅れて届きうる。変更通知が届かないままでも、次の要求には削除が見える
  it('別の画面で削除したポストは、変更通知が届く前でも次の検索とフォルダの件数に出ない', async () => {
    await updateSettings({ mcpBridge: true });
    const { bridge, ports } = setup();
    await connectListening(bridge, ports);
    expect((await rpc(ports[0], 'x1', 'search_posts', {})).result.total).toBe(5);
    // 偽物の保存から直接消し、変更通知 (onChanged) は出さない
    delete data['bm:sample_a:10'];
    const after = await rpc(ports[0], 'x2', 'search_posts', {});
    expect(after.result.total).toBe(4);
    expect(ids(after)).not.toContain('10');
    const folders = await rpc(ports[0], 'x3', 'list_folders', { accountId: 'sample_a' });
    expect(folders.result.folders[0].postCount).toBe(2);
  });

  it('別の画面で足したポストは、次の検索に出る', async () => {
    await updateSettings({ mcpBridge: true });
    const { bridge, ports } = setup();
    await connectListening(bridge, ports);
    expect((await rpc(ports[0], 'v1', 'search_posts', {})).result.total).toBe(5);
    await chrome.storage.local.set({ 'bm:sample_a:60': bookmark('60', 'sample_a', [], 900) });
    const after = await rpc(ports[0], 'v2', 'search_posts', {});
    expect(after.result.total).toBe(6);
    expect(ids(after)[0]).toBe('60');
  });

  it('自分のフォルダ分けのあとの検索は、新しい所属を返す', async () => {
    await updateSettings({ mcpBridge: true, mcpAllowWrite: true });
    const { bridge, ports } = setup();
    await connectListening(bridge, ports);
    const before = await rpc(ports[0], 'w1', 'search_posts', { folderId: 'sample_p' });
    expect(before.result.total).toBe(3);
    const add = await rpc(ports[0], 'w2', 'add_to_folders', {
      accountId: 'sample_a',
      tweetIds: ['30'],
      folderIds: ['sample_p'],
    });
    expect(add.result).toBeDefined();
    const after = await rpc(ports[0], 'w3', 'search_posts', { folderId: 'sample_p' });
    expect(after.result.total).toBe(4);
  });

  it('list_folders は、対象のフォルダが無ければポストを読まない', async () => {
    await updateSettings({ mcpBridge: true });
    const { bridge, ports } = setup();
    await connectListening(bridge, ports);
    const read = vi.spyOn(storage, 'listAllBookmarks');
    const res = await rpc(ports[0], 'f1', 'list_folders', { accountId: 'sample_none' });
    expect(res.result).toEqual({ folders: [] });
    expect(read).not.toHaveBeenCalled();
  });

  it('list_folders はアカウントで絞っても、件数は絞らないときと同じ', async () => {
    await updateSettings({ mcpBridge: true });
    const { bridge, ports } = setup();
    await connectListening(bridge, ports);
    const all = await rpc(ports[0], 'f2', 'list_folders', {});
    const one = await rpc(ports[0], 'f3', 'list_folders', { accountId: 'sample_a' });
    expect(one.result.folders).toEqual(all.result.folders.filter((f: any) => f.accountId === 'sample_a'));
    expect(one.result.folders[0].postCount).toBe(3);
  });
});

/** 1 チャンクの上限 (UTF-8) を少し超える長さ (あ は 3 バイト) */
const BIG_TEXT_LENGTH = Math.ceil(MCP_EXPORT_CHUNK_BYTES / 3) + 10;

describe('書き出しの逐次の分割', () => {
  it('チャンクを 1 つずつ送り、どのチャンクの total も実際の数と同じ', async () => {
    await updateSettings({ mcpBridge: true });
    // 1 チャンクの上限を超える大きさにして、複数のチャンクに分かれるようにする
    seedBookmarks(data, [bookmark('big', 'sample_a', [], 10, { text: 'あ'.repeat(BIG_TEXT_LENGTH) })]);
    const { bridge, ports } = setup();
    await connectListening(bridge, ports);
    const res = await rpc(ports[0], 'e1', 'export_data');
    const chunks = ports[0].posted.filter((m) => m.type === 'rpc_chunk' && m.id === 'e1');
    expect(chunks.length).toBeGreaterThan(1);
    expect(res.result).toEqual({ chunked: true, total: chunks.length });
    expect(chunks.map((c) => c.index)).toEqual(chunks.map((_, i) => i));
    expect(chunks.every((c) => c.total === chunks.length)).toBe(true);
    for (const chunk of chunks) {
      expect(exceedsUtf8Bytes(chunk.data, MCP_EXPORT_CHUNK_BYTES)).toBe(false);
    }
    const sent = JSON.parse(chunks.map((c) => c.data).join(''));
    expect(sent.bookmarks[0].snapshot.text).toHaveLength(BIG_TEXT_LENGTH);
  });
});
