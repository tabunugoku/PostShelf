// 版: v86
// tools.ts と http.ts: RPC の結果を受け取ったあとでも、トークンが作り直されていればデータを返さないこと。
// 架空のアカウント @me だけを使う。
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { afterEach, describe, expect, it } from 'vitest';
import { startHttpServer, type RunningHttpServer } from '../src/http.js';
import { registerTools, type RpcCall } from '../src/tools.js';
import { freePort, rawRequest } from './helpers.js';

const OLD_TOKEN = 'a'.repeat(64);
const NEW_TOKEN = 'b'.repeat(64);

const running: RunningHttpServer[] = [];

afterEach(async () => {
  while (running.length > 0) await running.pop()!.close();
});

describe('RPC の結果を返す直前のトークン確認', () => {
  it('RPC の完了後にトークンが作り直されていれば、ツールはデータを返さずエラーにする', async () => {
    const port = await freePort();
    let token = OLD_TOKEN;
    // 拡張の応答を受け取るとき、別プロセスがトークンを作り直した状況を再現する
    const rpc = (async (method: string) => {
      if (method === 'list_accounts') {
        token = NEW_TOKEN;
        return { accounts: [{ id: 'acc-me', handle: '@me', displayName: 'テスト用', postCount: 1, folderCount: 0 }] };
      }
      return {};
    }) as unknown as RpcCall;
    running.push(
      await startHttpServer({
        port,
        getToken: () => token,
        tailscale: false,
        tailscaleIps: [],
        instanceId: 'inst-rotation',
        createMcpServer: (context) => {
          const server = new McpServer({ name: 'test', version: '0' });
          registerTools(server, rpc, context);
          return server;
        },
      }),
    );

    const response = await rawRequest({
      port,
      headers: { authorization: `Bearer ${OLD_TOKEN}` },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name: 'list_accounts', arguments: {} },
      }),
    });

    const body = JSON.parse(response.body) as { result?: { isError?: boolean; content?: { text: string }[] } };
    expect(body.result?.isError).toBe(true);
    expect(response.body).not.toContain('acc-me');
  });
});
