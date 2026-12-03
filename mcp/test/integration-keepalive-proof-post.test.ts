// 版: v86
// 結合: 実際の startHttpServer と、実際の runStdioRelay (既定の送信) を接続して確かめる。
// 同じ Keep-Alive ソケットで「チャレンジ証明の 401」→「同じソケットで POST /mcp」が通ること。
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough, Writable } from 'node:stream';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { runStdioRelay } from '../src/stdio.js';
import { startHttpServer, type RunningHttpServer } from '../src/http.js';
import { freePort } from './helpers.js';

const TOKEN = 'f'.repeat(64);
const INSTANCE = 'inst-integration';

let configDir: string;
const running: RunningHttpServer[] = [];

beforeEach(() => {
  configDir = mkdtempSync(join(tmpdir(), 'postshelf-mcp-integ-'));
  writeFileSync(join(configDir, 'config.json'), JSON.stringify({ token: TOKEN, createdAt: '' }));
});

afterEach(async () => {
  while (running.length > 0) await running.pop()!.close();
  rmSync(configDir, { recursive: true, force: true });
});

/** 架空の ping ツールを持つ MCP サーバー (要求ごとに作る) */
function pingServer(): McpServer {
  const server = new McpServer({ name: 'integration', version: '0' });
  server.registerTool('ping', { inputSchema: z.object({}).strict() }, () => ({
    content: [{ type: 'text', text: 'pong' }],
  }));
  return server;
}

/** 実際のホストを立て、runtime ファイルを書く */
async function startRealHost(port: number, observeSocket?: (socket: import('node:net').Socket) => void) {
  const server = await startHttpServer({
    port,
    getToken: () => TOKEN,
    tailscale: false,
    tailscaleIps: [],
    instanceId: INSTANCE,
    createMcpServer: () => pingServer(),
    observeSocket,
  });
  running.push(server);
  writeFileSync(
    join(configDir, `runtime-${process.pid}.json`),
    JSON.stringify({ port, pid: process.pid, startedAt: '2026-12-03T00:00:00.000Z', instanceId: INSTANCE }),
  );
  return server;
}

/** 行を流し、応答の行が出揃うまで待つ (既定の送信のまま、実際の Keep-Alive ソケットを使う) */
async function relayLines(lines: string[]): Promise<string[]> {
  const input = new PassThrough();
  const outputLines: string[] = [];
  const output = new Writable({
    write(chunk: Buffer, _encoding, callback) {
      outputLines.push(...chunk.toString('utf8').split('\n').filter((line) => line !== ''));
      callback();
    },
  });
  const finished = runStdioRelay({ configDir, input, output, log: () => undefined });
  for (const line of lines) input.write(line + '\n');
  input.end();
  await finished;
  return outputLines;
}

describe('実際のホストと stdio 中継の結合', () => {
  it('証明の 401 と同じ Keep-Alive ソケットで、続けて POST /mcp の要求が通る', async () => {
    const port = await freePort();
    await startRealHost(port);

    const out = await relayLines([
      '{"jsonrpc":"2.0","id":1,"method":"tools/list","params":{}}',
      '{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"ping","arguments":{}}}',
    ]);

    // 証明の確認と POST が別のソケットになると、中継は SOCKET_CHANGED で失敗する。ここでは両方が成功する
    expect(out).toHaveLength(2);
    const list = JSON.parse(out[0]) as { id: number; result?: { tools: { name: string }[] }; error?: unknown };
    expect(list.id).toBe(1);
    expect(list.result?.tools.map((tool) => tool.name)).toEqual(['ping']);
    const call = JSON.parse(out[1]) as { id: number; result?: { content: { text: string }[] }; error?: unknown };
    expect(call.id).toBe(2);
    expect(call.result?.content[0].text).toBe('pong');
  });
});

describe('Keep-Alive の連続要求', () => {
  it('同じソケットで 20 件続けても、ソケットの close の listener が増えない', async () => {
    const port = await freePort();
    const sockets: import('node:net').Socket[] = [];
    await startRealHost(port, (socket) => sockets.push(socket));

    // 同じ Keep-Alive ソケットで 20 件を続けて送る (中継と同じ条件)
    const http = await import('node:http');
    const agent = new http.Agent({ keepAlive: true, maxSockets: 1 });
    const body = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} });
    const once = () =>
      new Promise<void>((resolve, reject) => {
        const req = http.request(
          {
            host: '127.0.0.1',
            port,
            path: '/mcp',
            method: 'POST',
            agent,
            headers: {
              host: `127.0.0.1:${port}`,
              authorization: `Bearer ${TOKEN}`,
              'content-type': 'application/json',
              accept: 'application/json, text/event-stream',
              'content-length': Buffer.byteLength(body),
            },
          },
          (res) => {
            res.resume();
            res.on('end', () => resolve());
          },
        );
        req.on('error', reject);
        req.end(body);
      });

    await once();
    const socket = sockets[0];
    const before = socket.listenerCount('close');
    for (let index = 0; index < 19; index++) await once();
    agent.destroy();

    expect(sockets).toHaveLength(1);
    expect(socket.listenerCount('close')).toBe(before);
  });
});
