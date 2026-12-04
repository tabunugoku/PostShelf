// 版: v86
// http.ts: 本文の受信中にトークンが作り直されたら、本文の後に 401 とし RPC を実行しないこと。
// ヘッダーの大きさと数の上限を超える要求は通さないこと。
import { createConnection } from 'node:net';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { afterEach, describe, expect, it } from 'vitest';
import { startHttpServer } from '../src/http.js';
import { freePort, rawRequest } from './helpers.js';

const TOKEN = 'b'.repeat(64);
const ROTATED = 'e'.repeat(64);
const INSTANCE = 'inst-body-test';
const TOOLS_LIST = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' });

const running: { close(): Promise<void> }[] = [];

afterEach(async () => {
  while (running.length > 0) await running.pop()!.close();
});

function serverFor(port: number, overrides: Partial<Parameters<typeof startHttpServer>[0]> = {}) {
  return startHttpServer({
    port,
    getToken: () => TOKEN,
    tailscale: false,
    tailscaleIps: [],
    instanceId: INSTANCE,
    createMcpServer: () => new McpServer({ name: 'test', version: '0' }),
    ...overrides,
  });
}

/** 生の要求を送り、応答が終わる (接続が閉じる) まで受け取った文字列を返す */
function rawExchange(port: number, text: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const socket = createConnection({ host: '127.0.0.1', port });
    let received = '';
    socket.on('data', (chunk: Buffer) => {
      received += chunk.toString('utf8');
    });
    socket.on('error', reject);
    socket.on('close', () => resolve(received));
    socket.write(text);
  });
}

describe('本文の受信中にトークンが変わったとき', () => {
  it('本文を読み終えたあとのトークン検査で 401 にし、MCP サーバーを作らず RPC も実行しない', async () => {
    const port = await freePort();
    let token = TOKEN;
    let created = 0;
    running.push(
      await serverFor(port, {
        getToken: () => token,
        createMcpServer: () => {
          created++;
          return new McpServer({ name: 'test', version: '0' });
        },
      }),
    );
    const socket = createConnection({ host: '127.0.0.1', port });
    let received = '';
    socket.on('data', (chunk: Buffer) => {
      received += chunk.toString('utf8');
    });
    const closed = new Promise<void>((resolve) => socket.once('close', () => resolve()));
    // 検査を通る古いトークンで、本文の前半だけを送る
    socket.write(
      `POST /mcp HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nAuthorization: Bearer ${TOKEN}\r\n` +
        `Content-Type: application/json\r\nAccept: application/json, text/event-stream\r\n` +
        `Content-Length: ${Buffer.byteLength(TOOLS_LIST)}\r\nConnection: close\r\n\r\n${TOOLS_LIST.slice(0, 10)}`,
    );
    await new Promise((resolve) => setTimeout(resolve, 100));
    // 本文の受信中にトークンを作り直し、残りを送る
    token = ROTATED;
    socket.write(TOOLS_LIST.slice(10));
    await closed;
    expect(received.startsWith('HTTP/1.1 401')).toBe(true);
    expect(created).toBe(0);
  });
});

describe('ヘッダーの上限', () => {
  it('ヘッダーの大きさが上限を超える要求は通さず、次の正常な要求は受け付ける', async () => {
    const port = await freePort();
    running.push(await serverFor(port));
    const big = 'a'.repeat(20000);
    const text =
      `GET /mcp HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nAuthorization: Bearer ${TOKEN}\r\n` +
      `X-Big: ${big}\r\nConnection: close\r\n\r\n`;
    const response = await rawExchange(port, text);
    expect(response.startsWith('HTTP/1.1 200')).toBe(false);
    const ok = await rawRequest({ port, headers: { authorization: `Bearer ${TOKEN}` }, body: TOOLS_LIST });
    expect(ok.status).toBe(200);
  });

  it('ヘッダーの数が上限を超える要求は通さない', async () => {
    const port = await freePort();
    running.push(await serverFor(port));
    const extra = Array.from({ length: 100 }, (_, i) => `X-Pad-${i}: 1`).join('\r\n');
    const text =
      `GET /mcp HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nAuthorization: Bearer ${TOKEN}\r\n` +
      `${extra}\r\nConnection: close\r\n\r\n`;
    const response = await rawExchange(port, text);
    expect(response.startsWith('HTTP/1.1 200')).toBe(false);
  });
});
