// 版: v86
// stdio.ts: 未接続の案内、通知の扱い、不正な入力、HTTP の異常応答の JSON-RPC 化、タイムアウト、接続中の中継。
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough, Writable } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { NOT_CONNECTED_MESSAGE, runStdioRelay, type PostJson, type RelayRequest } from '../src/stdio.js';
import { freePort } from './helpers.js';

const TOKEN = 'a'.repeat(64);

let configDir: string;
let servers: Server[];

beforeEach(() => {
  configDir = mkdtempSync(join(tmpdir(), 'postshelf-mcp-stdio-'));
  servers = [];
});

afterEach(async () => {
  await Promise.all(servers.map((server) => new Promise((resolve) => server.close(() => resolve(undefined)))));
  rmSync(configDir, { recursive: true, force: true });
});

/** 設定ファイルを書く */
function writeConfigFile(port: number | undefined): void {
  writeFileSync(join(configDir, 'config.json'), JSON.stringify({ token: TOKEN, port, createdAt: '' }));
}

/** 標準入力に行を流し、標準出力の行を集めて返す */
async function runWith(
  lines: string[],
  options: { postJson?: PostJson; timeoutMs?: number; log?: (message: string) => void } = {},
): Promise<string[]> {
  const input = new PassThrough();
  const outputLines: string[] = [];
  const output = new Writable({
    write(chunk: Buffer, _encoding, callback) {
      outputLines.push(...chunk.toString('utf8').split('\n').filter((line) => line !== ''));
      callback();
    },
  });
  const finished = runStdioRelay({
    configDir,
    input,
    output,
    log: options.log ?? (() => undefined),
    postJson: options.postJson,
    timeoutMs: options.timeoutMs,
  });
  for (const line of lines) input.write(line + '\n');
  input.end();
  await finished;
  return outputLines;
}

/** 指定の応答を返すだけの偽のホスト (ローカルの HTTP) を立て、そのポートを返す */
async function startFakeHost(respond: (body: string) => { status: number; body: string; delayMs?: number }): Promise<number> {
  const server = createServer((req, res) => {
    let body = '';
    req.on('data', (chunk: Buffer) => (body += chunk.toString('utf8')));
    req.on('end', () => {
      const reply = respond(body);
      setTimeout(() => {
        res.writeHead(reply.status, { 'content-type': 'application/json' });
        res.end(reply.body);
      }, reply.delayMs ?? 0);
    });
  });
  servers.push(server);
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve((server.address() as { port: number }).port));
  });
}

describe('未接続のとき', () => {
  it('設定が無ければ、要求に案内を返す', async () => {
    const out = await runWith(['{"jsonrpc":"2.0","id":1,"method":"tools/list"}']);
    expect(out).toHaveLength(1);
    const reply = JSON.parse(out[0]) as { id: number; error: { message: string } };
    expect(reply.id).toBe(1);
    expect(reply.error.message).toBe(NOT_CONNECTED_MESSAGE);
    expect(NOT_CONNECTED_MESSAGE).toContain('AI エージェント連携');
  });

  it('ポートにつながらなければ、要求に案内を返す', async () => {
    writeConfigFile(await freePort());
    const out = await runWith(['{"jsonrpc":"2.0","id":7,"method":"tools/list"}']);
    const reply = JSON.parse(out[0]) as { id: number; error: { message: string } };
    expect(reply.id).toBe(7);
    expect(reply.error.message).toBe(NOT_CONNECTED_MESSAGE);
  });

  it('通知 (id の無い要求) には応答を返さない', async () => {
    const out = await runWith(['{"jsonrpc":"2.0","method":"notifications/initialized"}']);
    expect(out).toEqual([]);
  });

  it('JSON が壊れていたら、id 無しのエラーを返す', async () => {
    const out = await runWith(['{ broken']);
    const reply = JSON.parse(out[0]) as { id: unknown; error: { code: number } };
    expect(reply.id).toBeNull();
    expect(reply.error.code).toBe(-32700);
  });

  it('範囲外のポートは接続先にせず、案内を返す', async () => {
    writeConfigFile(80);
    const out = await runWith(['{"jsonrpc":"2.0","id":2,"method":"tools/list"}']);
    expect(JSON.parse(out[0]).error.message).toBe(NOT_CONNECTED_MESSAGE);
  });
});

describe('不正な入力', () => {
  it.each([['null', 'null'], ['配列', '[1,2]'], ['数値', '5'], ['文字列', '"x"']])(
    '%s は Invalid Request (-32600) を返し、続けて処理する',
    async (_label, input) => {
      writeConfigFile(await freePort());
      const out = await runWith([input, '{"jsonrpc":"2.0","id":9,"method":"tools/list"}']);
      expect(JSON.parse(out[0]).error.code).toBe(-32600);
      expect(JSON.parse(out[0]).id).toBeNull();
      expect(JSON.parse(out[1]).id).toBe(9);
    },
  );
});

describe('ホストの異常な応答', () => {
  it('HTTP 500 は JSON-RPC エラーに変換し、平文を流さない', async () => {
    writeConfigFile(17322);
    const postJson: PostJson = async () => ({ status: 500, body: 'Internal Server Error (平文)' });
    const out = await runWith(['{"jsonrpc":"2.0","id":4,"method":"tools/list"}'], { postJson });
    expect(out).toHaveLength(1);
    const reply = JSON.parse(out[0]) as { id: number; error: { code: number; message: string } };
    expect(reply.id).toBe(4);
    expect(reply.error.message).toContain('HTTP 500');
    expect(out[0]).not.toContain('平文');
  });

  it('JSON でない 200 応答は、JSON-RPC エラーに変換する', async () => {
    writeConfigFile(17322);
    const postJson: PostJson = async () => ({ status: 200, body: 'not json' });
    const out = await runWith(['{"jsonrpc":"2.0","id":5,"method":"tools/list"}'], { postJson });
    expect(JSON.parse(out[0]).error.code).toBe(-32603);
  });

  it('応答の JSON は 1 行にそろえて書く', async () => {
    writeConfigFile(17322);
    const postJson: PostJson = async () => ({ status: 200, body: '{\n  "jsonrpc": "2.0",\n  "id": 6,\n  "result": {}\n}' });
    const out = await runWith(['{"jsonrpc":"2.0","id":6,"method":"tools/list"}'], { postJson });
    expect(out).toEqual(['{"jsonrpc":"2.0","id":6,"result":{}}']);
  });

  it('時間切れのあとは、要求に失敗の応答を返す', async () => {
    const port = await startFakeHost(() => ({ status: 200, body: '{}', delayMs: 2000 }));
    writeConfigFile(port);
    const out = await runWith(['{"jsonrpc":"2.0","id":8,"method":"tools/list"}'], { timeoutMs: 100 });
    const reply = JSON.parse(out[0]) as { id: number; error: { message: string } };
    expect(reply.id).toBe(8);
    expect(reply.error.message).toContain('中継に失敗');
  });
});

describe('中継の送信', () => {
  it('送信先・トークン・待ち時間を渡す', async () => {
    writeConfigFile(17322);
    const calls: RelayRequest[] = [];
    const postJson: PostJson = async (request) => {
      calls.push(request);
      return { status: 200, body: '{"jsonrpc":"2.0","id":1,"result":{}}' };
    };
    await runWith(['{"jsonrpc":"2.0","id":1,"method":"tools/list"}'], { postJson, timeoutMs: 1234 });
    expect(calls).toEqual([
      { port: 17322, token: TOKEN, body: '{"jsonrpc":"2.0","id":1,"method":"tools/list"}', timeoutMs: 1234 },
    ]);
  });

  it('ログにはトークンを書かない', async () => {
    writeConfigFile(await freePort());
    const logs: string[] = [];
    await runWith(['{"jsonrpc":"2.0","id":1,"method":"tools/list"}'], { log: (m) => logs.push(m) });
    expect(logs.join('\n')).not.toContain(TOKEN);
  });
});

describe('接続中の中継', () => {
  it('Bearer トークンを付けてローカルの HTTP に送り、応答をそのまま返す', async () => {
    let seenAuth = '';
    const server = createServer((req, res) => {
      seenAuth = req.headers.authorization ?? '';
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{"jsonrpc":"2.0","id":3,"result":{"ok":true}}');
    });
    servers.push(server);
    const port = await new Promise<number>((resolve) => {
      server.listen(0, '127.0.0.1', () => resolve((server.address() as { port: number }).port));
    });
    writeConfigFile(port);

    const out = await runWith(['{"jsonrpc":"2.0","id":3,"method":"tools/list"}']);

    expect(seenAuth).toBe(`Bearer ${TOKEN}`);
    expect(JSON.parse(out[0])).toEqual({ jsonrpc: '2.0', id: 3, result: { ok: true } });
  });
});
