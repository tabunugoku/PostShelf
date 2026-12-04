// 版: v86
// http.ts: ヘッダーの数が 64 を超える要求は 431 で拒否し、MCP サーバーを作らないこと。
import { createConnection } from 'node:net';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { afterEach, describe, expect, it } from 'vitest';
import { startHttpServer } from '../src/http.js';
import { freePort } from './helpers.js';

const TOKEN = 'c'.repeat(64);
const INSTANCE = 'inst-header-count-test';

const running: { close(): Promise<void> }[] = [];

afterEach(async () => {
  while (running.length > 0) await running.pop()!.close();
});

/** 生の要求を送り、接続が閉じるまで受け取った文字列を返す */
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

describe('ヘッダーの数の上限', () => {
  it('ヘッダーが 65 個以上ある要求は 431 で拒否し、MCP サーバーを作らない', async () => {
    const port = await freePort();
    let created = 0;
    running.push(
      await startHttpServer({
        port,
        getToken: () => TOKEN,
        tailscale: false,
        tailscaleIps: [],
        instanceId: INSTANCE,
        createMcpServer: () => {
          created++;
          return new McpServer({ name: 'test', version: '0' });
        },
      }),
    );
    // Host・Authorization・Connection に加えて 70 個の付加ヘッダーを送る (合計 73 個)
    let headers = `Host: 127.0.0.1:${port}\r\nAuthorization: Bearer ${TOKEN}\r\nConnection: close\r\n`;
    for (let i = 0; i < 70; i++) headers += `X-Extra-${i}: 1\r\n`;
    const text = `GET /mcp HTTP/1.1\r\n${headers}\r\n`;

    const received = await rawExchange(port, text);

    expect(received.startsWith('HTTP/1.1 431')).toBe(true);
    expect(created).toBe(0);
  });
});
