// 版: v86
// 入口の強化: tailscale=false の接続元制限、不正な request-target、100-continue の前の認証、
// 接続の無効化、bind の rollback、トークンの読み直し、host_status の Tailscale 情報。
import { mkdtempSync, rmSync } from 'node:fs';
import { createConnection } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { afterEach, describe, expect, it } from 'vitest';
import { rotateToken } from '../src/config.js';
import { runNativeHost } from '../src/host.js';
import { checkRequest, remoteAllowance, startHttpServer, tokenMatches } from '../src/http.js';
import { FakeExtension, freePort, rawRequest, waitFor } from './helpers.js';

const TOKEN = 'b'.repeat(64);

function serverFor(port: number, overrides: Partial<Parameters<typeof startHttpServer>[0]> = {}) {
  return startHttpServer({
    port,
    getToken: () => TOKEN,
    tailscale: false,
    tailscaleIps: [],
    createMcpServer: () => new McpServer({ name: 'test', version: '0' }),
    ...overrides,
  });
}

const running: { close(): Promise<void> }[] = [];

afterEach(async () => {
  while (running.length > 0) await running.pop()!.close();
});

describe('接続元の許可 (tailscale の設定で決まる)', () => {
  it('tailscale=false のときは、Tailscale の IP を接続元として許さない', () => {
    const allowed = remoteAllowance(false);
    expect(allowed('127.0.0.1')).toBe(true);
    expect(allowed('::1')).toBe(true);
    expect(allowed('100.80.1.2')).toBe(false);
    expect(allowed('fd7a:115c:a1e4::9')).toBe(false);
  });

  it('tailscale=true のときは、Tailscale の範囲も許す。LAN は拒否する', () => {
    const allowed = remoteAllowance(true);
    expect(allowed('100.80.1.2')).toBe(true);
    expect(allowed('fd7a:115c:a1e4::9')).toBe(true);
    expect(allowed('192.168.1.20')).toBe(false);
  });
});

describe('不正な request-target', () => {
  it('純粋な判定でも、解析できない URL は 400 にする', () => {
    const denial = checkRequest(
      {
        headers: { host: '127.0.0.1:17322', authorization: `Bearer ${TOKEN}` },
        url: 'http://[',
        socket: { remoteAddress: '127.0.0.1' },
      } as never,
      { token: TOKEN, allowedHosts: new Set(['127.0.0.1:17322']), isAllowedRemote: () => true },
    );
    expect(denial?.status).toBe(400);
  });

  it('実際の接続でも、プロセスを落とさず 400 を返す', async () => {
    const port = await freePort();
    running.push(await serverFor(port));
    const response = await rawRequest({
      port,
      path: 'http://[',
      method: 'GET',
      headers: { authorization: `Bearer ${TOKEN}` },
    });
    expect(response.status).toBe(400);
  });
});

describe('Expect: 100-continue の前の入口検査', () => {
  it('認証の無い要求は、本文を受け取る前に 401 で返す', async () => {
    const port = await freePort();
    running.push(await serverFor(port));
    const response = await rawRequest({
      port,
      headers: { expect: '100-continue' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
    });
    expect(response.status).toBe(401);
  });
});

describe('接続の無効化', () => {
  it('invalidateConnections は、開いたままの接続を閉じる', async () => {
    const port = await freePort();
    const server = await serverFor(port);
    running.push(server);
    const socket = createConnection({ host: '127.0.0.1', port });
    await new Promise<void>((resolve) => socket.once('connect', () => resolve()));
    const closed = new Promise<void>((resolve) => socket.once('close', () => resolve()));

    server.invalidateConnections();

    await closed;
    expect(socket.destroyed).toBe(true);
  });
});

describe('bind の rollback', () => {
  it('2 つ目の bind が失敗したら、先に開いた 127.0.0.1 を閉じてから失敗を返す', async () => {
    const port = await freePort();
    await expect(
      serverFor(port, { tailscale: true, tailscaleIps: ['10.255.255.1'] }),
    ).rejects.toBeDefined();
    // 閉じられていれば、同じポートをもう一度開ける
    const again = await serverFor(port);
    running.push(again);
    expect(again.addresses).toEqual(['127.0.0.1']);
  });
});

describe('ホストのトークン読み直し', () => {
  it('ディスク上で作り直されたトークンを、次の要求から使う', async () => {
    const configDir = mkdtempSync(join(tmpdir(), 'postshelf-mcp-hardening-'));
    const port = await freePort();
    const ext = new FakeExtension();
    const done = runNativeHost({ configDir, input: ext.hostInput, output: ext.hostOutput, log: () => undefined });
    try {
      ext.send({ type: 'config', protocolVersion: 1, port, tailscale: false });
      const first = await waitFor(() => ext.latestStatus('listening'));
      const oldToken = first.token!;
      expect(first.tailscaleIps).toEqual([]);
      expect(first.tailscaleDnsName).toBeUndefined();

      // 別の経路 (別プロセス) で作り直す
      const newToken = rotateToken(configDir, port).token;

      const withOld = await rawRequest({ port, headers: { authorization: `Bearer ${oldToken}` }, body: '{}' });
      expect(withOld.status).toBe(401);
      const withNew = await rawRequest({
        port,
        headers: { authorization: `Bearer ${newToken}` },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
      });
      expect(withNew.status).toBe(200);
    } finally {
      ext.end();
      await done;
      rmSync(configDir, { recursive: true, force: true });
    }
  });
});

describe('Bearer の判定', () => {
  it('スキーム (Bearer) は大文字小文字を問わず、トークンは厳密に比べる', () => {
    expect(tokenMatches(`bearer ${TOKEN}`, TOKEN)).toBe(true);
    expect(tokenMatches(`BEARER ${TOKEN}`, TOKEN)).toBe(true);
    expect(tokenMatches(`Bearer ${TOKEN}x`, TOKEN)).toBe(false);
    expect(tokenMatches(`Bearer  ${TOKEN}`, TOKEN)).toBe(false);
  });
});

describe('ツールの入力と RPC エラー', () => {
  it('create_folder は icon と color を拡張へ渡す', async () => {
    const configDir = mkdtempSync(join(tmpdir(), 'postshelf-mcp-tools-'));
    const port = await freePort();
    const ext = new FakeExtension();
    const seen: unknown[] = [];
    ext.handler = (request) => {
      seen.push(request.params);
      return { ok: true, result: { folder: { id: 'f-9', accountId: 'acc-me', name: '参考', order: 0, postCount: 0 } } };
    };
    const done = runNativeHost({ configDir, input: ext.hostInput, output: ext.hostOutput, log: () => undefined });
    try {
      ext.send({ type: 'config', protocolVersion: 1, port, tailscale: false });
      const token = (await waitFor(() => ext.latestStatus('listening'))).token!;
      const response = await rawRequest({
        port,
        headers: { authorization: `Bearer ${token}` },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/call',
          params: {
            name: 'create_folder',
            arguments: { accountId: 'acc-me', name: '参考', icon: 'star', color: 'blue' },
          },
        }),
      });
      expect(response.status).toBe(200);
      expect(seen).toEqual([{ accountId: 'acc-me', name: '参考', icon: 'star', color: 'blue' }]);
    } finally {
      ext.end();
      await done;
      rmSync(configDir, { recursive: true, force: true });
    }
  });
});
