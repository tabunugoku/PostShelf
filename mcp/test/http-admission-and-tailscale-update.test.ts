// 版: v86
// http.ts: 接続数と同時処理の上限 (超えたら拒否)、本文の受信期限、Tailscale の IP の bind 失敗でもループバックは生き続けること、
// 証明はループバックの接続にだけ返すこと。
import { createConnection, type Socket } from 'node:net';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { afterEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import {
  MAX_CONNECTIONS,
  MAX_IN_FLIGHT_REQUESTS,
  mayReceiveProof,
  startHttpServer,
  type RunningHttpServer,
} from '../src/http.js';
import { freePort, rawRequest, waitFor } from './helpers.js';

const TOKEN = 'a'.repeat(64);
const INSTANCE = 'inst-admission-test';
const CALL_HANG = JSON.stringify({
  jsonrpc: '2.0',
  id: 1,
  method: 'tools/call',
  params: { name: 'hang', arguments: {} },
});

const running: RunningHttpServer[] = [];

afterEach(async () => {
  while (running.length > 0) await running.pop()!.close();
});

/**
 * 結果を返さないツールを持つサーバーを作る関数。作るたびに onCreate を呼ぶ
 * (要求の本文を読み終えてハンドラに進んだ回数の目安になる)
 */
function hangingServer(onCreate: () => void = () => undefined) {
  return () => {
    onCreate();
    const server = new McpServer({ name: 'test', version: '0' });
    server.registerTool('hang', { inputSchema: z.object({}).strict() }, () => new Promise(() => undefined));
    return server;
  };
}

describe('接続数の上限', () => {
  it('同じ待ち受けの接続が上限に達したら、超えた分は接続直後に閉じられる', async () => {
    const port = await freePort();
    running.push(
      await startHttpServer({
        port,
        getToken: () => TOKEN,
        tailscale: false,
        tailscaleIps: [],
        instanceId: INSTANCE,
        createMcpServer: hangingServer(),
      }),
    );
    // 上限ぶんの接続を、何もせず開いたままにする
    const held: Socket[] = [];
    for (let index = 0; index < MAX_CONNECTIONS; index++) {
      const socket = createConnection({ host: '127.0.0.1', port });
      held.push(socket);
      await new Promise<void>((resolve, reject) => {
        socket.once('connect', () => resolve());
        socket.once('error', reject);
      });
    }

    // 上限を超えた 1 本は、Node が閉じる
    const extra = createConnection({ host: '127.0.0.1', port });
    extra.on('error', () => undefined);
    const dropped = await new Promise<boolean>((resolve) => {
      const timer = setTimeout(() => resolve(false), 1000);
      extra.once('close', () => {
        clearTimeout(timer);
        resolve(true);
      });
    });

    expect(dropped).toBe(true);
    for (const socket of held) socket.destroy();
    extra.destroy();
  });
});

describe('同時処理の上限', () => {
  it('処理中の要求が上限に達したら、本文を読まずに 503 で返す', async () => {
    const port = await freePort();
    let handlersStarted = 0;
    running.push(
      await startHttpServer({
        port,
        getToken: () => TOKEN,
        tailscale: false,
        tailscaleIps: [],
        instanceId: INSTANCE,
        createMcpServer: hangingServer(() => {
          handlersStarted++;
        }),
      }),
    );
    // 上限ぶんの要求を、応答が返らないまま残す (結果は待たない)
    for (let index = 0; index < MAX_IN_FLIGHT_REQUESTS; index++) {
      rawRequest({ port, headers: { authorization: `Bearer ${TOKEN}` }, body: CALL_HANG }).catch(() => undefined);
    }
    await waitFor(() => (handlersStarted === MAX_IN_FLIGHT_REQUESTS ? true : undefined));

    const overflow = await rawRequest({ port, headers: { authorization: `Bearer ${TOKEN}` }, body: CALL_HANG });

    expect(overflow.status).toBe(503);
    // 拒否された要求は、ハンドラ (MCP サーバー) を作らない
    expect(handlersStarted).toBe(MAX_IN_FLIGHT_REQUESTS);
  });
});

/** 本文まで送った要求を開き、クライアント側のソケットを返す (応答は読まず、そのまま処理を止めておく) */
function openHangingPost(port: number): Promise<Socket> {
  return new Promise((resolve, reject) => {
    const socket = createConnection({ host: '127.0.0.1', port }, () => {
      socket.write(
        `POST /mcp HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nAuthorization: Bearer ${TOKEN}\r\n` +
          `Content-Type: application/json\r\nAccept: application/json, text/event-stream\r\n` +
          `Content-Length: ${Buffer.byteLength(CALL_HANG)}\r\n\r\n${CALL_HANG}`,
      );
      resolve(socket);
    });
    socket.on('error', reject);
  });
}

/** Expect: 100-continue の要求を、本文を送らずに出し、接続が閉じるまでの応答の文字列を返す */
function expectContinueRequest(port: number): Promise<string> {
  return new Promise((resolve) => {
    let text = '';
    const socket = createConnection({ host: '127.0.0.1', port }, () => {
      socket.write(
        `POST /mcp HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nAuthorization: Bearer ${TOKEN}\r\n` +
          `Content-Type: application/json\r\nAccept: application/json, text/event-stream\r\n` +
          `Expect: 100-continue\r\nContent-Length: ${Buffer.byteLength(CALL_HANG)}\r\n\r\n`,
      );
    });
    socket.on('data', (chunk: Buffer) => {
      text += chunk.toString('utf8');
    });
    socket.on('error', () => undefined);
    socket.on('close', () => resolve(text));
    setTimeout(() => socket.destroy(), 3000);
  });
}

describe('同時処理の枠の解放', () => {
  it('要求の接続が途中で切れたら、応答を待たずに同時処理の枠を解放する', async () => {
    const port = await freePort();
    let handlersStarted = 0;
    running.push(
      await startHttpServer({
        port,
        getToken: () => TOKEN,
        tailscale: false,
        tailscaleIps: [],
        instanceId: INSTANCE,
        createMcpServer: hangingServer(() => {
          handlersStarted++;
        }),
      }),
    );
    const held: Socket[] = [];
    for (let index = 0; index < MAX_IN_FLIGHT_REQUESTS; index++) {
      held.push(await openHangingPost(port));
    }
    await waitFor(() => (handlersStarted === MAX_IN_FLIGHT_REQUESTS ? true : undefined));
    const overflow = await rawRequest({ port, headers: { authorization: `Bearer ${TOKEN}` }, body: CALL_HANG });
    expect(overflow.status).toBe(503);

    // 1 件の接続を切ると、その枠が空き、次の要求は処理に進める
    held[0].destroy();
    held.push(await openHangingPost(port));
    await waitFor(() => (handlersStarted === MAX_IN_FLIGHT_REQUESTS + 1 ? true : undefined));
    for (const socket of held) socket.destroy();
  });

  it('Expect: 100-continue の要求は、枠が無ければ 100 Continue を返さず 503 で閉じる', async () => {
    const port = await freePort();
    let handlersStarted = 0;
    running.push(
      await startHttpServer({
        port,
        getToken: () => TOKEN,
        tailscale: false,
        tailscaleIps: [],
        instanceId: INSTANCE,
        createMcpServer: hangingServer(() => {
          handlersStarted++;
        }),
      }),
    );
    const held: Socket[] = [];
    for (let index = 0; index < MAX_IN_FLIGHT_REQUESTS; index++) {
      held.push(await openHangingPost(port));
    }
    await waitFor(() => (handlersStarted === MAX_IN_FLIGHT_REQUESTS ? true : undefined));

    const response = await expectContinueRequest(port);

    expect(response.startsWith('HTTP/1.1 503')).toBe(true);
    expect(response).not.toContain('100 Continue');
    expect(handlersStarted).toBe(MAX_IN_FLIGHT_REQUESTS);
    for (const socket of held) socket.destroy();
  });

  it('入口で拒否した応答は Connection: close を付けて閉じる', async () => {
    const port = await freePort();
    running.push(
      await startHttpServer({
        port,
        getToken: () => TOKEN,
        tailscale: false,
        tailscaleIps: [],
        instanceId: INSTANCE,
        createMcpServer: hangingServer(),
      }),
    );
    const denied = await rawRequest({ port, headers: { authorization: 'Bearer wrong-token' }, body: CALL_HANG });
    expect(denied.status).toBe(401);
    expect(denied.headers.connection).toBe('close');
  });
});

describe('dnsName の許可', () => {
  it('起動時の MagicDNS の名前は、Host ヘッダーとして許可される', async () => {
    const port = await freePort();
    running.push(
      await startHttpServer({
        port,
        getToken: () => TOKEN,
        tailscale: true,
        tailscaleIps: [],
        dnsName: 'pc.example.ts.net',
        instanceId: INSTANCE,
        createMcpServer: hangingServer(),
      }),
    );
    // 許可されていれば 403 (Host が許可されていない) にはならず、認証の判定まで進む
    const named = await rawRequest({
      port,
      headers: { host: `pc.example.ts.net:${port}`, authorization: `Bearer ${TOKEN}` },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
    });
    expect(named.status).not.toBe(403);
  });
});

describe('本文の受信の期限', () => {
  it('本文を途中で止めたクライアントは、期限でサーバーが先に切り、処理に進まない', async () => {
    const port = await freePort();
    let created = 0;
    running.push(
      await startHttpServer({
        port,
        getToken: () => TOKEN,
        tailscale: false,
        tailscaleIps: [],
        instanceId: INSTANCE,
        bodyReadTimeoutMs: 100,
        createMcpServer: () => {
          created++;
          return new McpServer({ name: 'test', version: '0' });
        },
      }),
    );
    const body = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' });
    const startedAt = Date.now();
    const closedAfterMs = await new Promise<number>((resolve) => {
      const socket = createConnection({ host: '127.0.0.1', port });
      socket.on('error', () => undefined);
      // 保険: サーバーが切らなければ、3 秒後にこちらから切る (その場合は下の検査で落ちる)
      const fallback = setTimeout(() => socket.destroy(), 3000);
      socket.on('close', () => {
        clearTimeout(fallback);
        resolve(Date.now() - startedAt);
      });
      // 本文の一部だけ送り、残りは送らない
      socket.write(
        `POST /mcp HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nAuthorization: Bearer ${TOKEN}\r\n` +
          `Content-Type: application/json\r\nAccept: application/json, text/event-stream\r\n` +
          `Content-Length: ${Buffer.byteLength(body)}\r\n\r\n${body.slice(0, 10)}`,
      );
    });

    expect(closedAfterMs).toBeLessThan(2000);
    expect(created).toBe(0);
  });
});

describe('Tailscale の IP の更新の失敗', () => {
  it('bind できない Tailscale の IP があっても、127.0.0.1 の待ち受けは生き続け、失敗した IP を記録する', async () => {
    const port = await freePort();
    const server = await startHttpServer({
      port,
      getToken: () => TOKEN,
      tailscale: true,
      tailscaleIps: [],
      instanceId: INSTANCE,
      createMcpServer: hangingServer(),
    });
    running.push(server);
    // この端末に無い IP (Tailscale の範囲内だが、どのインターフェースにも無い) への bind は失敗する
    const update = await server.updateTailscale(['100.64.0.250'], undefined);

    expect(update.failed).toEqual(['100.64.0.250']);
    expect(update.boundTailscaleIps).toEqual([]);
    expect(update.urls.some((url) => url.startsWith('http://127.0.0.1:'))).toBe(true);
    // ループバックは今も応答する (認証なしの要求には 401 を返す)
    const alive = await rawRequest({ port, method: 'GET', headers: { accept: 'application/json' } });
    expect(alive.status).toBe(401);
  });
});

describe('証明を返す接続', () => {
  it('証明はループバックの接続にだけ返す (Tailscale の範囲の接続元には返さない)', () => {
    expect(mayReceiveProof('127.0.0.1')).toBe(true);
    expect(mayReceiveProof('::ffff:127.0.0.1')).toBe(true);
    expect(mayReceiveProof('100.64.0.1')).toBe(false);
    expect(mayReceiveProof('100.100.1.1')).toBe(false);
    expect(mayReceiveProof(undefined)).toBe(false);
  });
});

/** 生の要求を送り、接続が閉じるまで (または 3 秒まで) の応答の文字列を返す */
function rawResponseTo(port: number, head: string): Promise<string> {
  return new Promise((resolve) => {
    let text = '';
    const socket = createConnection({ host: '127.0.0.1', port }, () => {
      socket.write(head);
    });
    socket.on('data', (chunk: Buffer) => {
      text += chunk.toString('utf8');
    });
    socket.on('error', () => undefined);
    socket.on('close', () => resolve(text));
    setTimeout(() => socket.destroy(), 3000);
  });
}

describe('100 Continue を返す要求の範囲', () => {
  it('本文付きの未認証 GET には 100 Continue を返さない', async () => {
    const port = await freePort();
    running.push(
      await startHttpServer({
        port,
        getToken: () => TOKEN,
        tailscale: false,
        tailscaleIps: [],
        instanceId: INSTANCE,
        createMcpServer: hangingServer(),
      }),
    );
    const response = await rawResponseTo(
      port,
      `GET /mcp HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nContent-Length: 5\r\nExpect: 100-continue\r\nAccept: application/json\r\n\r\n`,
    );
    expect(response).not.toContain('100 Continue');
    expect(response.startsWith('HTTP/1.1 401')).toBe(true);
  });
});

describe('Tailscale を使わない待ち受けの更新', () => {
  it('Tailscale の IP の更新は無視し、待ち受けに何も足さない', async () => {
    const port = await freePort();
    const server = await startHttpServer({
      port,
      getToken: () => TOKEN,
      tailscale: false,
      tailscaleIps: [],
      instanceId: INSTANCE,
      createMcpServer: hangingServer(),
    });
    running.push(server);
    const update = await server.updateTailscale(['100.64.0.2'], 'pc.example.ts.net');
    expect(update.changed).toBe(false);
    expect(server.addresses).toEqual(['127.0.0.1']);
  });
});
