// 版: v86
// http.ts: 証明チャレンジ (認証なしの GET)、重複した Host、正規でない request-target、
// トークンが変わったときに今の要求の接続を残すこと、listen の前の bind 先の確認。
import { createConnection } from 'node:net';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { afterEach, describe, expect, it } from 'vitest';
import { CHALLENGE_HEADER, challengeProof, PROOF_HEADER } from '../src/challenge.js';
import { startHttpServer } from '../src/http.js';
import { freePort, rawRequest } from './helpers.js';

const TOKEN = 'b'.repeat(64);
const CHALLENGE = 'Abcdefghij0123456789';
const INSTANCE = 'inst-http-test';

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

/** 生のリクエスト行とヘッダー列をそのまま送り、受け取った応答の全文を返す (node:http は重複ヘッダーを整えてしまうため) */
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

const TOOLS_LIST = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' });

describe('証明チャレンジ', () => {
  it('認証なしの GET にチャレンジを付けると、401 と証明を返す (トークンそのものは返さない)', async () => {
    const port = await freePort();
    running.push(await serverFor(port));
    const response = await rawRequest({ port, method: 'GET', headers: { [CHALLENGE_HEADER]: CHALLENGE } });
    expect(response.status).toBe(401);
    expect(response.headers[PROOF_HEADER]).toBe(challengeProof(TOKEN, CHALLENGE, port, INSTANCE));
    expect(response.body).not.toContain(TOKEN);
  });

  it('証明は接続先のポートに結び付く (別のポートの証明とは一致しない)', async () => {
    const port = await freePort();
    running.push(await serverFor(port));
    const response = await rawRequest({ port, method: 'GET', headers: { [CHALLENGE_HEADER]: CHALLENGE } });
    expect(response.headers[PROOF_HEADER]).not.toBe(challengeProof(TOKEN, CHALLENGE, port + 1, INSTANCE));
  });

  it('チャレンジの形式が合わなければ、証明は返さない', async () => {
    const port = await freePort();
    running.push(await serverFor(port));
    const response = await rawRequest({ port, method: 'GET', headers: { [CHALLENGE_HEADER]: 'short' } });
    expect(response.status).toBe(401);
    expect(response.headers[PROOF_HEADER]).toBeUndefined();
  });

  it('Authorization が付いていれば、証明ではなく通常の認証で判定し、証明は返さない', async () => {
    const port = await freePort();
    running.push(await serverFor(port));
    const response = await rawRequest({
      port,
      method: 'GET',
      headers: { [CHALLENGE_HEADER]: CHALLENGE, authorization: 'Bearer ' + 'c'.repeat(64) },
    });
    expect(response.status).toBe(401);
    expect(response.headers[PROOF_HEADER]).toBeUndefined();
  });
});

describe('重複した Host', () => {
  it('Host ヘッダーが 2 つあれば 400 にする', async () => {
    const port = await freePort();
    running.push(await serverFor(port));
    const text =
      `POST /mcp HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nHost: 127.0.0.1:${port}\r\n` +
      `Authorization: Bearer ${TOKEN}\r\nContent-Type: application/json\r\n` +
      `Content-Length: ${Buffer.byteLength(TOOLS_LIST)}\r\nConnection: close\r\n\r\n${TOOLS_LIST}`;
    const response = await rawExchange(port, text);
    expect(response.startsWith('HTTP/1.1 400')).toBe(true);
  });
});

describe('request-target', () => {
  it('解釈が 1 通りでない target (/mcp/../mcp) は 400 にする', async () => {
    const port = await freePort();
    running.push(await serverFor(port));
    const response = await rawRequest({
      port,
      method: 'GET',
      path: '/mcp/../mcp',
      headers: { authorization: `Bearer ${TOKEN}` },
    });
    expect(response.status).toBe(400);
  });

  it('正規の /mcp?x=1 は、パスとしては通す (クエリは許す)', async () => {
    const port = await freePort();
    running.push(await serverFor(port));
    // POST にすると SSE の待ち受け (GET) で止まらず、通常の JSON 応答で終わる
    const response = await rawRequest({
      port,
      path: '/mcp?x=1',
      headers: { authorization: `Bearer ${TOKEN}` },
      body: TOOLS_LIST,
    });
    expect([400, 401, 403, 404]).not.toContain(response.status);
  });
});

describe('トークンが変わったとき', () => {
  it('変わったと気づいた要求そのものは、接続を閉じられず応答を受け取れる', async () => {
    const port = await freePort();
    let token: string | undefined = 'c'.repeat(64);
    running.push(await serverFor(port, { getToken: () => token }));
    // 古いトークンで一度認証しておく
    await rawRequest({ port, headers: { authorization: 'Bearer ' + 'c'.repeat(64) }, body: TOOLS_LIST });
    token = 'd'.repeat(64);
    const response = await rawRequest({ port, headers: { authorization: `Bearer ${token}` }, body: TOOLS_LIST });
    expect(response.status).toBe(200);
  });
});

describe('listen の前の bind 先の確認', () => {
  it('Tailscale の範囲外の IP は bind せず、127.0.0.1 だけで起動する', async () => {
    const port = await freePort();
    const server = await serverFor(port, { tailscale: true, tailscaleIps: ['8.8.8.8'] });
    running.push(server);
    expect(server.addresses).toEqual(['127.0.0.1']);
  });

  it('tailscale=false のときは、Tailscale の IP を候補にしても 127.0.0.1 だけに bind する', async () => {
    const port = await freePort();
    const server = await serverFor(port, { tailscale: false, tailscaleIps: ['100.100.1.1'] });
    running.push(server);
    expect(server.addresses).toEqual(['127.0.0.1']);
  });
});
