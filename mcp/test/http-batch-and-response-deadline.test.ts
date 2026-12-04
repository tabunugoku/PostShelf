// 版: v86
// http.ts: JSON-RPC のバッチ配列は 400 で拒否すること。応答を読み切らない要求は、応答の上限で閉じ、
// 文脈の解放 (書き出しのロックの解放) が走ること。本文は 1 MiB を超えたら MCP サーバーを作らずに拒否すること。
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { afterEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { startHttpServer, type RunningHttpServer } from '../src/http.js';
import type { RequestContext } from '../src/tools.js';
import { freePort, rawRequest } from './helpers.js';

const TOKEN = 'f'.repeat(64);
const INSTANCE = 'inst-batch-deadline-test';

const running: RunningHttpServer[] = [];

afterEach(async () => {
  while (running.length > 0) await running.pop()!.close();
});

/** 1 件の tools/list の要求 */
const SINGLE = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' });

describe('JSON-RPC のバッチ配列', () => {
  it('配列の本文は 400 で拒否し、MCP サーバーを作らない', async () => {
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
    const batch = `[${SINGLE},${SINGLE}]`;

    const response = await rawRequest({
      port,
      headers: { authorization: `Bearer ${TOKEN}` },
      body: batch,
    });

    expect(response.status).toBe(400);
    expect(created).toBe(0);
  });

  it('1 MiB を超える本文は、MCP サーバーを作る前に拒否する', async () => {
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
    const huge = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: { pad: 'x'.repeat(1.5 * 1024 * 1024) } });

    // サーバーが 400 を返して接続を閉じると、送信の途中で切れることがある (その場合は 0 として扱う)
    const outcome = await rawRequest({
      port,
      headers: { authorization: `Bearer ${TOKEN}` },
      body: huge,
    })
      .then((response) => response.status)
      .catch(() => 0);

    expect([0, 400]).toContain(outcome);
    expect(created).toBe(0);
  });
});

describe('応答の上限', () => {
  it('応答が終わらない要求は上限で閉じ、文脈の解放 (ロックの解放) が走る', async () => {
    const port = await freePort();
    let released = false;
    running.push(
      await startHttpServer({
        port,
        getToken: () => TOKEN,
        tailscale: false,
        tailscaleIps: [],
        instanceId: INSTANCE,
        responseTimeoutMs: 100,
        createMcpServer: (context: RequestContext) => {
          // 応答の完了で解放されることを記録する
          context.releaseOnResponseDone(() => {
            released = true;
          });
          const server = new McpServer({ name: 'test', version: '0' });
          // 結果を返さないツール (応答が永久に終わらない状況を作る)
          server.registerTool('hang', { inputSchema: z.object({}).strict() }, () => new Promise(() => undefined));
          return server;
        },
      }),
    );
    const call = JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'hang', arguments: {} } });

    // 応答は返らないので、要求の側は閉じられた時点で失敗する (結果は見ない)
    await rawRequest({ port, headers: { authorization: `Bearer ${TOKEN}` }, body: call }).catch(() => undefined);

    const start = Date.now();
    while (!released && Date.now() - start < 3000) {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    expect(released).toBe(true);
  });
});
