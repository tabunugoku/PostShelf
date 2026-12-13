// 版: v86
// http.ts: 同じ接続元 IP の同時接続は上限を超えたら閉じ、ヘッダーを読み切らない接続は headersTimeout で閉じること。
import { createConnection, type Socket } from 'node:net';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { afterEach, describe, expect, it } from 'vitest';
import {
  HEADERS_TIMEOUT_MS,
  MAX_CONNECTIONS_PER_REMOTE,
  startHttpServer,
  type RunningHttpServer,
} from '../src/http.js';
import { freePort } from './helpers.js';

const running: RunningHttpServer[] = [];
const sockets: Socket[] = [];

afterEach(async () => {
  for (const socket of sockets.splice(0)) socket.destroy();
  while (running.length > 0) await running.pop()!.close();
});

/** 接続だけを開き、何も送らない。閉じられたかどうかを closed で返す */
function openIdle(port: number): { socket: Socket; closed: Promise<void> } {
  const socket = createConnection({ host: '127.0.0.1', port });
  // 読まないと、サーバーが閉じても close が出ないため、読み続ける
  socket.resume();
  sockets.push(socket);
  const closed = new Promise<void>((resolve) => socket.once('close', () => resolve()));
  return { socket, closed };
}

async function startAt(
  port: number,
  extra: { headersTimeoutMs?: number; connectionsCheckingIntervalMs?: number } = {},
): Promise<void> {
  running.push(
    await startHttpServer({
      port,
      getToken: () => 'd'.repeat(64),
      tailscale: false,
      tailscaleIps: [],
      instanceId: 'inst-admission',
      createMcpServer: () => new McpServer({ name: 'test', version: '0' }),
      ...extra,
    }),
  );
}

describe('同じ接続元 IP の同時接続の上限', () => {
  it('上限を超えた新しい接続は、閉じられる (上限の内の接続は閉じない)', async () => {
    const port = await freePort();
    await startAt(port);

    let closedCount = 0;
    const opened = Array.from({ length: MAX_CONNECTIONS_PER_REMOTE + 1 }, () => openIdle(port));
    for (const entry of opened) void entry.closed.then(() => closedCount++);

    // 何も送らない接続を少し待たせ、上限を超えた 1 件だけが閉じられることを確かめる
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(closedCount).toBe(1);
  });
});

describe('ヘッダーを読み切らない接続の期限', () => {
  it('ヘッダーの途中で止まった接続は、期限を超えると閉じられる', async () => {
    expect(HEADERS_TIMEOUT_MS).toBe(10_000);
    const timeoutMs = 300;
    const port = await freePort();
    await startAt(port, { headersTimeoutMs: timeoutMs, connectionsCheckingIntervalMs: 50 });
    const { socket, closed } = openIdle(port);
    socket.write('GET /mcp HTTP/1.1\r\nHost: 127.0.0.1\r\n');

    const outcome = await Promise.race([
      closed.then(() => 'closed' as const),
      new Promise<'open'>((resolve) => setTimeout(() => resolve('open'), timeoutMs + 2_000)),
    ]);
    expect(outcome).toBe('closed');
  }, 10_000);
});
