// 版: v86
// http.ts と tools.ts の結合: 偽の拡張 (stdin/stdout) と、偽の HTTP クライアントで確かめる。
// 架空のアカウント @me と架空の本文だけを使う。
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { PassThrough } from 'node:stream';
import { runStdioRelay } from '../src/stdio.js';
import { runNativeHost } from '../src/host.js';
import { checkRequest, formatHostHeader, isSpecificBindAddress, startHttpServer, tokenMatches } from '../src/http.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { FakeExtension, freePort, rawRequest, waitFor, type FakeRpcRequest, type RawResponse } from './helpers.js';

const FAKE_ACCOUNT = { id: 'acc-me', handle: '@me', displayName: 'テスト用', postCount: 2, folderCount: 1 };
const FAKE_FOLDER = { id: 'f-1', accountId: 'acc-me', name: '参考', order: 0, postCount: 2 };

interface Harness {
  ext: FakeExtension;
  port: number;
  configDir: string;
  token: () => string;
  done: Promise<void>;
  /** 拡張の応答を設定する */
  reply: (handler: (request: FakeRpcRequest) => ReturnType<FakeExtension['handler']>) => void;
}

/** 偽の拡張とホストを起動し、listening になるまで待つ */
async function startHarness(): Promise<Harness> {
  const configDir = mkdtempSync(join(tmpdir(), 'postshelf-mcp-test-'));
  const port = await freePort();
  const ext = new FakeExtension();
  const done = runNativeHost({
    configDir,
    input: ext.hostInput,
    output: ext.hostOutput,
    log: () => undefined,
  });
  ext.send({ type: 'config', profileId: '00000000-0000-4000-8000-000000000001', protocolVersion: 1, port, tailscale: false });
  await waitFor(() => ext.latestStatus('listening'));
  return {
    ext,
    port,
    configDir,
    token: () => ext.latestStatus('listening')!.token!,
    done,
    reply: (handler) => {
      ext.handler = handler;
    },
  };
}

async function stopHarness(harness: Harness): Promise<void> {
  harness.ext.end();
  await harness.done;
  rmSync(harness.configDir, { recursive: true, force: true });
}

/** JSON-RPC の要求を /mcp へ送る */
function rpc(harness: Harness, method: string, params: unknown, headers: Record<string, string | undefined> = {}) {
  return rawRequest({
    port: harness.port,
    headers: { authorization: `Bearer ${harness.token()}`, ...headers },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  });
}

/** ツールを呼び、結果の JSON テキストを返す (isError の応答も含む) */
async function callTool(harness: Harness, name: string, args: unknown) {
  const response = await rpc(harness, 'tools/call', { name, arguments: args });
  const body = JSON.parse(response.body) as {
    result?: { isError?: boolean; content?: { text: string }[] };
    error?: { message: string };
  };
  return { status: response.status, body, text: body.result?.content?.[0]?.text ?? body.error?.message ?? '', isError: body.result?.isError === true || body.error !== undefined };
}

describe('入口の検査 (純粋な判定)', () => {
  const allowedHosts = new Set(['127.0.0.1:17322']);
  const allowAll = () => true;

  it('接続元が範囲外なら 403', () => {
    const denial = checkRequest(
      { headers: { host: '127.0.0.1:17322', authorization: 'Bearer t' }, url: '/mcp', socket: { remoteAddress: '192.168.1.20' } } as never,
      { token: 't', allowedHosts, isAllowedRemote: (address) => address === '127.0.0.1' },
    );
    expect(denial?.status).toBe(403);
  });

  it('Origin ヘッダーがあれば 403 (トークンが正しくても)', () => {
    const denial = checkRequest(
      { headers: { host: '127.0.0.1:17322', origin: 'https://x.com', authorization: 'Bearer t' }, url: '/mcp', socket: { remoteAddress: '127.0.0.1' } } as never,
      { token: 't', allowedHosts, isAllowedRemote: allowAll },
    );
    expect(denial?.status).toBe(403);
  });

  it('Bearer の形でなければ 401', () => {
    expect(tokenMatches('Basic abc', 't')).toBe(false);
    expect(tokenMatches(undefined, 't')).toBe(false);
  });

  it('トークンの比較は長さが違っても拒否する', () => {
    expect(tokenMatches('Bearer short', 'a-much-longer-token-value-for-the-test-0123456789')).toBe(false);
    expect(tokenMatches('Bearer same-token', 'same-token')).toBe(true);
  });

  it('IPv6 の Host は角かっこで囲む', () => {
    expect(formatHostHeader('fd7a:115c:a1e4::1', 17322)).toBe('[fd7a:115c:a1e4::1]:17322');
    expect(formatHostHeader('127.0.0.1', 17322)).toBe('127.0.0.1:17322');
  });

  it('0.0.0.0 と :: には bind しない', () => {
    expect(isSpecificBindAddress('0.0.0.0')).toBe(false);
    expect(isSpecificBindAddress('::')).toBe(false);
    expect(isSpecificBindAddress('127.0.0.1')).toBe(true);
  });
});

describe('HTTP の入口 (実際の接続)', () => {
  let harness: Harness;

  beforeEach(async () => {
    harness = await startHarness();
  });

  afterEach(async () => {
    await stopHarness(harness);
  });

  it('トークンが無ければ 401', async () => {
    const response = await rawRequest({ port: harness.port, body: '{}' });
    expect(response.status).toBe(401);
  });

  it('不正なトークンは 401', async () => {
    const response = await rpc(harness, 'tools/list', {}, { authorization: 'Bearer wrong-token' });
    expect(response.status).toBe(401);
  });

  it('Origin ヘッダー付きの要求は 403 (トークンが正しくても)', async () => {
    const response = await rpc(harness, 'tools/list', {}, { origin: 'https://x.com' });
    expect(response.status).toBe(403);
  });

  it('不正な Host ヘッダーは 403', async () => {
    const response = await rpc(harness, 'tools/list', {}, { host: 'evil.example:' + harness.port });
    expect(response.status).toBe(403);
  });

  it('bind したアドレスの Host は通す', async () => {
    const response = await rpc(harness, 'tools/list', {}, { host: `127.0.0.1:${harness.port}` });
    expect(response.status).toBe(200);
  });

  it('localhost の Host は、bind のアドレスではないので 403', async () => {
    const response = await rpc(harness, 'tools/list', {}, { host: `localhost:${harness.port}` });
    expect(response.status).toBe(403);
  });

  it('/mcp 以外のパスは 404 (トークンが正しくても)', async () => {
    const response = await rpc(harness, 'tools/list', {}, {});
    expect(response.status).toBe(200);
    const other = await rawRequest({
      port: harness.port,
      method: 'GET',
      path: '/other',
      headers: { authorization: `Bearer ${harness.token()}` },
    });
    expect(other.status).toBe(404);
  });

  it('ツール一覧に、読み取りと書き込みのツールが並ぶ', async () => {
    const response = await rpc(harness, 'tools/list', {});
    const tools = (JSON.parse(response.body) as { result: { tools: { name: string }[] } }).result.tools.map((t) => t.name);
    expect(tools).toEqual(
      expect.arrayContaining(['list_accounts', 'list_folders', 'search_posts', 'get_post', 'create_folder', 'add_to_folders', 'remove_from_folders']),
    );
  });

  it('すべての公開スキーマで余分なキーを拒否する', async () => {
    const response = await rpc(harness, 'tools/list', {});
    const { tools } = JSON.parse(response.body).result;
    expect(tools).toHaveLength(9);
    for (const tool of tools) {
      expect(tool.inputSchema.additionalProperties, tool.name).toBe(false);
    }
  });

  it('フォルダ分けの公開スキーマに必須項目と配列の上限を示す', async () => {
    const response = await rpc(harness, 'tools/list', {});
    const { tools } = JSON.parse(response.body).result as { tools: { name: string; inputSchema: unknown }[] };
    for (const name of ['add_to_folders', 'remove_from_folders']) {
      expect(tools.find((tool) => tool.name === name)?.inputSchema).toMatchObject({
        required: ['accountId', 'tweetIds', 'folderIds'],
        properties: {
          tweetIds: { type: 'array', minItems: 1, maxItems: 500 },
          folderIds: { type: 'array', minItems: 1, maxItems: 100 },
        },
      });
    }
  });
});

describe('ツールの呼び出し', () => {
  let harness: Harness;
  const seen: FakeRpcRequest[] = [];

  beforeEach(async () => {
    harness = await startHarness();
    seen.length = 0;
    harness.reply((request) => {
      seen.push(request);
      switch (request.method) {
        case 'list_accounts':
          return { ok: true, result: { accounts: [FAKE_ACCOUNT] } };
        case 'list_folders':
          return { ok: true, result: { folders: [FAKE_FOLDER] } };
        case 'search_posts':
          return { ok: true, result: { posts: [], total: 0 } };
        case 'get_post':
          return { ok: true, result: { post: { accountId: 'acc-me', tweetId: '1001', folderIds: [], savedAt: 1, snapshot: { text: '架空の本文', author: 'テスト', handle: '@me', media: [], url: 'https://x.com/me/status/1001' } } } };
        case 'create_folder':
          return { ok: true, result: { folder: FAKE_FOLDER } };
        case 'archive_posts':
        case 'unarchive_posts':
        case 'add_to_folders':
        case 'remove_from_folders':
          return { ok: true, result: { updated: 1, missingTweetIds: [] } };
        default:
          return { ok: false, error: { code: 'INTERNAL_ERROR', message: '未対応' } };
      }
    });
  });

  afterEach(async () => {
    await stopHarness(harness);
  });

  it('list_accounts は拡張のアカウント一覧を返す', async () => {
    const result = await callTool(harness, 'list_accounts', {});
    expect(result.isError).toBe(false);
    expect(result.text).toContain('@me');
    expect(seen.at(-1)?.method).toBe('list_accounts');
  });

  it('list_folders は accountId を拡張へ渡す', async () => {
    const result = await callTool(harness, 'list_folders', { accountId: 'acc-me' });
    expect(result.text).toContain('参考');
    expect(seen.at(-1)?.params).toEqual({ accountId: 'acc-me' });
  });

  it('search_posts は limit 200 まで通し、201 は拒否する', async () => {
    const ok = await callTool(harness, 'search_posts', { limit: 200, query: '架空' });
    expect(ok.isError).toBe(false);
    expect(seen.at(-1)?.params).toEqual({ limit: 200, query: '架空' });

    const sentBefore = seen.length;
    const rejected = await callTool(harness, 'search_posts', { limit: 201 });
    expect(rejected.isError).toBe(true);
    expect(seen.length).toBe(sentBefore);
  });

  it('search_posts は余分なキーを拒否する (厳密検証)', async () => {
    const result = await callTool(harness, 'search_posts', { unknownKey: true });
    expect(result.isError).toBe(true);
  });

  it('get_post は accountId と tweetId を渡して 1 件を返す', async () => {
    const result = await callTool(harness, 'get_post', { accountId: 'acc-me', tweetId: '1001' });
    expect(result.text).toContain('架空の本文');
    expect(seen.at(-1)?.params).toEqual({ accountId: 'acc-me', tweetId: '1001' });
  });

  it('get_post は保存キーを壊す tweetId (空や「:」を含む) を拒否する', async () => {
    const empty = await callTool(harness, 'get_post', { accountId: 'acc-me', tweetId: '' });
    const colon = await callTool(harness, 'get_post', { accountId: 'acc-me', tweetId: 'a:b' });
    expect(empty.isError).toBe(true);
    expect(colon.isError).toBe(true);
  });

  it('get_post は数字でない tweetId も、保存キーを壊さなければ通す', async () => {
    const result = await callTool(harness, 'get_post', { accountId: 'acc-me', tweetId: 'abc' });
    expect(result.isError).toBe(false);
    expect(seen.at(-1)?.params).toEqual({ accountId: 'acc-me', tweetId: 'abc' });
  });

  it('create_folder は名前と親を拡張へ渡す', async () => {
    const result = await callTool(harness, 'create_folder', { accountId: 'acc-me', name: '参考', parentId: 'f-0' });
    expect(result.isError).toBe(false);
    expect(seen.at(-1)?.params).toEqual({ accountId: 'acc-me', name: '参考', parentId: 'f-0' });
  });

  it.each(['archive_posts', 'unarchive_posts'])('%s は対象の ID と件数を検査する', async (name) => {
    const params = { accountId: 'acc-me', tweetIds: Array.from({ length: 500 }, (_, i) => String(i)) };
    expect((await callTool(harness, name, params)).isError).toBe(false);
    expect(seen.at(-1)).toMatchObject({ method: name, params });
    const count = seen.length;
    for (const tweetIds of [[], ['bad:id'], [...params.tweetIds, '500']]) {
      expect((await callTool(harness, name, { ...params, tweetIds })).isError).toBe(true);
    }
    expect(seen).toHaveLength(count);
  });

  it('search_posts の archiveStatus は指定の 3 値だけを通す', async () => {
    for (const archiveStatus of ['active', 'archived', 'all']) {
      expect((await callTool(harness, 'search_posts', { archiveStatus })).isError).toBe(false);
      expect(seen.at(-1)).toMatchObject({ params: { archiveStatus } });
    }
    expect((await callTool(harness, 'search_posts', { archiveStatus: 'other' })).isError).toBe(true);
  });

  it('add_to_folders は 500 件まで通し、501 件は拒否する', async () => {
    const ids500 = Array.from({ length: 500 }, (_, i) => String(1000 + i));
    const ok = await callTool(harness, 'add_to_folders', { accountId: 'acc-me', tweetIds: ids500, folderIds: ['f-1'] });
    expect(ok.isError).toBe(false);

    const sentBefore = seen.length;
    const ids501 = [...ids500, '9999'];
    const rejected = await callTool(harness, 'add_to_folders', { accountId: 'acc-me', tweetIds: ids501, folderIds: ['f-1'] });
    expect(rejected.isError).toBe(true);
    expect(seen.length).toBe(sentBefore);
  });

  it('remove_from_folders も 500 件を超えたら拒否する', async () => {
    const tooMany = Array.from({ length: 501 }, (_, i) => String(i + 1));
    const result = await callTool(harness, 'remove_from_folders', { accountId: 'acc-me', tweetIds: tooMany, folderIds: ['f-1'] });
    expect(result.isError).toBe(true);
  });

  it('add_to_folders は上限の 100 個のフォルダを拡張へ渡す', async () => {
    const folderIds = Array.from({ length: 100 }, (_, i) => `f-${i}`);
    const params = { accountId: 'acc-me', tweetIds: ['1001'], folderIds };
    const result = await callTool(harness, 'add_to_folders', params);
    expect(result.isError).toBe(false);
    expect(seen.at(-1)?.params).toEqual(params);
  });

  it.each(['add_to_folders', 'remove_from_folders'])('%s は 101 個のフォルダを拡張へ渡さず拒否する', async (name) => {
    const result = await callTool(harness, name, {
      accountId: 'acc-me',
      tweetIds: ['1001'],
      folderIds: Array.from({ length: 101 }, (_, i) => `f-${i}`),
    });
    expect(result.isError).toBe(true);
    expect(seen).toHaveLength(0);
  });

  it('WRITE_DISABLED は isError の応答として伝わる', async () => {
    harness.reply(() => ({ ok: false, error: { code: 'WRITE_DISABLED', message: '書き込みの許可がオフです' } }));
    const result = await callTool(harness, 'add_to_folders', { accountId: 'acc-me', tweetIds: ['1001'], folderIds: ['f-1'] });
    expect(result.isError).toBe(true);
    expect(result.text).toContain('WRITE_DISABLED');
  });

  it('export の resource は、分割応答を結合して JSON を返す', async () => {
    const exported = { version: 1, accounts: [FAKE_ACCOUNT], folders: [FAKE_FOLDER], bookmarks: [] };
    const json = JSON.stringify(exported);
    const third = Math.floor(json.length / 3);
    harness.reply((request) =>
      request.method === 'export_data'
        ? { ok: true, result: {}, chunks: [json.slice(0, third), json.slice(third, third * 2), json.slice(third * 2)] }
        : { ok: false, error: { code: 'INTERNAL_ERROR', message: '未対応' } },
    );
    const response = await rpc(harness, 'resources/read', { uri: 'postshelf://export' });
    const body = JSON.parse(response.body) as { result: { contents: { text: string }[] } };
    expect(JSON.parse(body.result.contents[0].text)).toEqual(exported);
  });
});

describe('トークンの作り直し', () => {
  it('作り直すと旧トークンは 401、新トークンは通る', async () => {
    const harness = await startHarness();
    try {
      const oldToken = harness.token();
      harness.ext.send({ type: 'rotate_token', id: 'rot-1' });
      await waitFor(() => (harness.ext.received.filter((m) => m.type === 'host_status').length >= 2 ? true : undefined));
      const newToken = harness.token();
      expect(newToken).not.toBe(oldToken);

      const withOld = await rpc(harness, 'tools/list', {}, { authorization: `Bearer ${oldToken}` });
      expect(withOld.status).toBe(401);
      const withNew = await rpc(harness, 'tools/list', {}, { authorization: `Bearer ${newToken}` });
      expect(withNew.status).toBe(200);
    } finally {
      await stopHarness(harness);
    }
  });

});

describe('待ち受けのアドレス', () => {
  it('Tailscale を使わないとき、127.0.0.1 だけに bind する', async () => {
    const port = await freePort();
    const running = await startHttpServer({
      port,
      getToken: () => 'x'.repeat(40),
      tailscale: false,
      tailscaleIps: ['100.90.10.20'],
      instanceId: 'inst-tools-test',
      createMcpServer: () => new McpServer({ name: 'test', version: '0' }),
    });
    try {
      expect(running.addresses).toEqual(['127.0.0.1']);
      expect(running.listening.map((info) => info.address)).not.toContain('0.0.0.0');
    } finally {
      await running.close();
    }
  });

  it('全インターフェースの指定 (0.0.0.0, ::) は無視する', async () => {
    const port = await freePort();
    const running = await startHttpServer({
      port,
      getToken: () => 'x'.repeat(40),
      tailscale: true,
      tailscaleIps: ['0.0.0.0', '::'],
      instanceId: 'inst-tools-test',
      createMcpServer: () => new McpServer({ name: 'test', version: '0' }),
    });
    try {
      expect(running.addresses).toEqual(['127.0.0.1']);
    } finally {
      await running.close();
    }
  });

  it('接続元が範囲外なら、要求を読まずに接続を閉じる (応答は返さない)', async () => {
    const port = await freePort();
    const running = await startHttpServer({
      port,
      getToken: () => 'x'.repeat(40),
      tailscale: false,
      tailscaleIps: [],
      instanceId: 'inst-tools-test',
      createMcpServer: () => new McpServer({ name: 'test', version: '0' }),
      isAllowedRemote: () => false,
    });
    try {
      // 接続元の検査で destroy されるため、応答は読めない (ECONNRESET などで失敗する)
      await expect(
        rawRequest({
          port,
          headers: { authorization: `Bearer ${'x'.repeat(40)}` },
          body: '{}',
        }),
      ).rejects.toThrow();
    } finally {
      await running.close();
    }
  });

  it('ポートが使用中なら port_in_use を通知する', async () => {
    const port = await freePort();
    const ext = new FakeExtension();
    const blocker = await startHttpServer({
      port,
      getToken: () => 'x'.repeat(40),
      tailscale: false,
      tailscaleIps: [],
      instanceId: 'inst-tools-test',
      createMcpServer: () => new McpServer({ name: 'test', version: '0' }),
    });
    const configDir = mkdtempSync(join(tmpdir(), 'postshelf-mcp-test-'));
    const done = runNativeHost({ configDir, input: ext.hostInput, output: ext.hostOutput, log: () => undefined });
    try {
      ext.send({ type: 'config', profileId: '00000000-0000-4000-8000-000000000001', protocolVersion: 1, port, tailscale: false });
      const status = await waitFor(() => ext.latestStatus('port_in_use'));
      expect(status.state).toBe('port_in_use');
    } finally {
      ext.end();
      await done;
      await blocker.close();
      rmSync(configDir, { recursive: true, force: true });
    }
  });
});

describe('保存済みの長い ID', () => {
  let harness: Harness;
  beforeEach(async () => {
    harness = await startHarness();
  });
  afterEach(async () => {
    await stopHarness(harness);
  });

  it('256 文字の accountId は、ID の形式さえ満たせば通す', async () => {
    const longId = 'a'.repeat(256);
    const result = await callTool(harness, 'get_post', { accountId: longId, tweetId: '1' });
    expect(result.isError).toBe(false);
  });
});

describe('513 文字以上の保存済み ID', () => {
  let harness: Harness;
  beforeEach(async () => {
    harness = await startHarness();
  });
  afterEach(async () => {
    await stopHarness(harness);
  });

  it('600 文字の tweetId も、本文の上限の内では受理する', async () => {
    const longId = 'b'.repeat(600);
    const result = await callTool(harness, 'get_post', { accountId: 'acc-me', tweetId: longId });
    expect(result.isError).toBe(false);
  });

  it('インポート済みのコロン付きフォルダ ID は検索・親指定・仕分けで受理し、コロン付き accountId/tweetId は拒否する (T7 Medium 3)', async () => {
    const importedFolderId = 'imported:reading';
    expect((await callTool(harness, 'search_posts', { accountId: 'acc-me', folderId: importedFolderId })).isError).toBe(false);
    expect((await callTool(harness, 'create_folder', { accountId: 'acc-me', name: '子フォルダ', parentId: importedFolderId })).isError).toBe(false);
    expect((await callTool(harness, 'add_to_folders', { accountId: 'acc-me', tweetIds: ['1001'], folderIds: [importedFolderId] })).isError).toBe(false);
    expect((await callTool(harness, 'remove_from_folders', { accountId: 'acc-me', tweetIds: ['1001'], folderIds: [importedFolderId] })).isError).toBe(false);
    expect((await callTool(harness, 'get_post', { accountId: 'bad:acc', tweetId: '1001' })).isError).toBe(true);
    expect((await callTool(harness, 'get_post', { accountId: 'acc-me', tweetId: 'bad:tweet' })).isError).toBe(true);
  });

  it('異なる profileId のホストは別の Bearer トークンを持ち、他方のトークンでは 401 になる (T7-r2 Medium 4)', async () => {
    const configDir = mkdtempSync(join(tmpdir(), 'postshelf-mcp-profiles-'));
    const portA = await freePort();
    const portB = await freePort();
    const profileA = '11111111-1111-4111-8111-111111111111';
    const profileB = '22222222-2222-4222-8222-222222222222';
    const extA = new FakeExtension();
    const extB = new FakeExtension();
    const doneA = runNativeHost({ configDir, input: extA.hostInput, output: extA.hostOutput, log: () => undefined });
    const doneB = runNativeHost({ configDir, input: extB.hostInput, output: extB.hostOutput, log: () => undefined });
    try {
      extA.send({ type: 'config', requestId: 'a1', profileId: profileA, protocolVersion: 1, port: portA, tailscale: false });
      extB.send({ type: 'config', requestId: 'b1', profileId: profileB, protocolVersion: 1, port: portB, tailscale: false });
      const statusA = await waitFor(() => extA.latestStatus('listening'));
      const statusB = await waitFor(() => extB.latestStatus('listening'));
      expect(statusA.token).toBeTruthy();
      expect(statusB.token).toBeTruthy();
      expect(statusA.token).not.toBe(statusB.token);

      // Profile A のトークンで Profile B へアクセスすると 401
      const cross = await fetch(`http://127.0.0.1:${portB}/mcp`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${statusA.token}`,
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
        },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
      });
      expect(cross.status).toBe(401);

      // Profile B 自身のトークンは 200 で通る
      const own = await fetch(`http://127.0.0.1:${portB}/mcp`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${statusB.token}`,
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
        },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
      });
      expect(own.status).toBe(200);

      // stdio --port <portB> は runtime の profileId から Profile B のトークンを引いて中継できる
      const stdioIn = new PassThrough();
      const stdioOut = new PassThrough();
      const chunks: string[] = [];
      stdioOut.on('data', (c) => chunks.push(c.toString('utf8')));
      const relayDone = runStdioRelay({
        configDir,
        input: stdioIn,
        output: stdioOut,
        log: () => undefined,
        port: portB,
      });
      stdioIn.end(JSON.stringify({ jsonrpc: '2.0', id: 7, method: 'tools/list' }) + '\n');
      await relayDone;
      const line = JSON.parse(chunks.join('').trim());
      expect(line.id).toBe(7);
      expect(line.result?.tools).toBeDefined();
    } finally {
      extA.end();
      extB.end();
      await Promise.all([doneA, doneB]);
      rmSync(configDir, { recursive: true, force: true });
    }
  });
});
