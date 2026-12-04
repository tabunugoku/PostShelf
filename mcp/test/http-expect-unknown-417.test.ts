// 版: v86
// http.ts: 100-continue 以外の Expect の値は、入口検査のあとに 417 を返し、接続を閉じること (本文は読まない)。
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { afterEach, describe, expect, it } from 'vitest';
import { startHttpServer, type RunningHttpServer } from '../src/http.js';
import { freePort, rawRequest } from './helpers.js';

const TOKEN = 'e'.repeat(64);
const running: RunningHttpServer[] = [];

afterEach(async () => {
  while (running.length > 0) await running.pop()!.close();
});

describe('100-continue 以外の Expect', () => {
  it('Expect: unknown は、認証があれば 417 で接続を閉じる', async () => {
    const port = await freePort();
    running.push(
      await startHttpServer({
        port,
        getToken: () => TOKEN,
        tailscale: false,
        tailscaleIps: [],
        instanceId: 'inst-expect',
        createMcpServer: () => new McpServer({ name: 'test', version: '0' }),
      }),
    );

    const response = await rawRequest({
      port,
      headers: { authorization: `Bearer ${TOKEN}`, expect: 'unknown' },
      body: '{"jsonrpc":"2.0","id":1,"method":"tools/list","params":{}}',
    });

    expect(response.status).toBe(417);
    expect(String(response.headers.connection).toLowerCase()).toBe('close');
  });
});
