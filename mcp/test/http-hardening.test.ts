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
import { checkRequest, normalizeHostHeader, remoteAllowance, sanitizeLogText, startHttpServer, tokenMatches } from '../src/http.js';
import { FakeExtension, freePort, rawRequest, waitFor } from './helpers.js';

const TOKEN = 'b'.repeat(64);

function serverFor(port: number, overrides: Partial<Parameters<typeof startHttpServer>[0]> = {}) {
  return startHttpServer({
    port,
    getToken: () => TOKEN,
    tailscale: false,
    tailscaleIps: [],
    instanceId: 'inst-hardening-test',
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

  it('認証済みの単独 GET /mcp は SSE 枠を取らずに 405 Method Not Allowed を返す (T7-r2 Low 8)', async () => {
    const port = await freePort();
    running.push(await serverFor(port));
    const response = await rawRequest({
      port,
      path: '/mcp',
      method: 'GET',
      headers: { authorization: `Bearer ${TOKEN}`, accept: 'text/event-stream' },
    });
    expect(response.status).toBe(405);
    expect(response.headers.allow).toBe('POST');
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
  it('invalidateConnections は、旧いトークンで認証した接続だけを閉じる', async () => {
    const port = await freePort();
    let token = 'c'.repeat(64);
    const server = await serverFor(port, { getToken: () => token });
    running.push(server);
    // 旧いトークンで認証した接続を 1 本開いておく (応答を受け取るまで待つ)
    const socket = createConnection({ host: '127.0.0.1', port });
    await new Promise<void>((resolve) => socket.once('connect', () => resolve()));
    const body = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' });
    socket.write(
      `POST /mcp HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nAuthorization: Bearer ${token}\r\n` +
        `Content-Type: application/json\r\nAccept: application/json, text/event-stream\r\n` +
        `Content-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`,
    );
    await new Promise<void>((resolve) => socket.once('data', () => resolve()));
    const closed = new Promise<void>((resolve) => socket.once('close', () => resolve()));

    token = 'd'.repeat(64);
    server.invalidateConnections();

    await closed;
    expect(socket.destroyed).toBe(true);
  });
});

describe('bind の rollback', () => {
  it('Tailscale の IP が bind できなくても、起動は失敗せず 127.0.0.1 は生き続ける', async () => {
    const port = await freePort();
    // Tailscale の範囲内だが、この端末には無い IP。bind は OS に拒否される
    const server = await serverFor(port, { tailscale: true, tailscaleIps: ['100.127.255.254'] });
    running.push(server);
    expect(server.addresses).toEqual(['127.0.0.1']);
    const alive = await rawRequest({ port, method: 'GET', headers: { accept: 'application/json' } });
    expect(alive.status).toBe(401);
  });
});

describe('ホストのトークン読み直し', () => {
  it('ディスク上で作り直されたトークンを、次の要求から使う', async () => {
    const configDir = mkdtempSync(join(tmpdir(), 'postshelf-mcp-hardening-'));
    const port = await freePort();
    const ext = new FakeExtension();
    const done = runNativeHost({ configDir, input: ext.hostInput, output: ext.hostOutput, log: () => undefined });
    try {
      const profileId = '00000000-0000-4000-8000-000000000001';
      ext.send({ type: 'config', profileId, protocolVersion: 1, port, tailscale: false });
      const first = await waitFor(() => ext.latestStatus('listening'));
      const oldToken = first.token!;
      expect(first.tailscaleIps).toEqual([]);
      expect(first.tailscaleDnsName).toBeUndefined();

      // 別の経路 (別プロセス) で作り直す
      const newToken = rotateToken(configDir, profileId).token;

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
      ext.send({ type: 'config', profileId: '00000000-0000-4000-8000-000000000001', protocolVersion: 1, port, tailscale: false });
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

describe('Host ヘッダーの正規化', () => {
  it('IPv6 のゼロの省略や大文字の違いを同じ値として扱う', () => {
    expect(normalizeHostHeader('[FD7A:115C:A1E4:0000::1]:17322')).toBe(
      normalizeHostHeader('[fd7a:115c:a1e4::1]:17322'),
    );
    expect(normalizeHostHeader('[fd7a:115c:a1e4:0::1]:17322')).toBe('[fd7a:115c:a1e4:0:0:0:0:1]:17322');
  });

  it('正規化した Host で、表記の違う許可リストの項目と一致する', () => {
    const allowedHosts = new Set([normalizeHostHeader('[fd7a:115c:a1e4::1]:17322')]);
    const denial = checkRequest(
      {
        headers: { host: '[FD7A:115C:A1E4:0:0:0:0:1]:17322', authorization: `Bearer ${TOKEN}` },
        url: '/mcp',
        socket: { remoteAddress: '127.0.0.1' },
      } as never,
      { token: TOKEN, allowedHosts, isAllowedRemote: () => true },
    );
    expect(denial).toBeUndefined();
  });
});

describe('request-target と記録の安全', () => {
  it('絶対 URI の request-target は 400 にする', () => {
    const denial = checkRequest(
      {
        headers: { host: '127.0.0.1:17322', authorization: `Bearer ${TOKEN}` },
        url: 'http://127.0.0.1:17322/mcp',
        socket: { remoteAddress: '127.0.0.1' },
      } as never,
      { token: TOKEN, allowedHosts: new Set(['127.0.0.1:17322']), isAllowedRemote: () => true },
    );
    expect(denial?.status).toBe(400);
  });

  it('ログに出す文字列から制御文字を消す', () => {
    expect(sanitizeLogText('/mcp\r\nFAKE LOG LINE')).not.toMatch(/[\r\n]/);
  });
});

describe('トークンの変化の検知', () => {
  it('別プロセスでトークンが変わったら、古い接続を閉じる', async () => {
    const port = await freePort();
    let token: string | undefined = 'c'.repeat(64);
    const server = await serverFor(port, { getToken: () => token });
    running.push(server);
    // 最初のトークンを一度見せておく (変化の基準にするため)
    await rawRequest({ port, headers: { authorization: 'Bearer ' + 'c'.repeat(64) }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }) });
    const socket = createConnection({ host: '127.0.0.1', port });
    await new Promise<void>((resolve) => socket.once('connect', () => resolve()));
    const closed = new Promise<void>((resolve) => socket.once('close', () => resolve()));

    token = 'd'.repeat(64);
    // 次の要求でトークンの変化を検知する
    // この要求は接続ごと閉じられるので、結果は待たない
    void rawRequest({ port, headers: { authorization: `Bearer ${token}` }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }) }).catch(() => undefined);

    await closed;
    expect(socket.destroyed).toBe(true);
  });
});

describe('実行時情報の保存に失敗したときのロールバック', () => {
  it('runtime.json を保存できなければ、開いた listener を閉じて error を通知する', async () => {
    const configDir = mkdtempSync(join(tmpdir(), 'postshelf-mcp-rollback-'));
    const port = await freePort();
    const ext = new FakeExtension();
    const done = runNativeHost({
      configDir,
      input: ext.hostInput,
      output: ext.hostOutput,
      log: () => undefined,
      writeRuntime: () => {
        throw new Error('保存できません');
      },
    });
    try {
      ext.send({ type: 'config', profileId: '00000000-0000-4000-8000-000000000001', protocolVersion: 1, port, tailscale: false });
      const status = await waitFor(() => ext.latestStatus('error'));
      expect(status.urls).toEqual([]);
      // 閉じられていれば、同じポートをもう一度開ける
      const again = await serverFor(port);
      running.push(again);
    } finally {
      ext.end();
      await done;
      rmSync(configDir, { recursive: true, force: true });
    }
  });
});
