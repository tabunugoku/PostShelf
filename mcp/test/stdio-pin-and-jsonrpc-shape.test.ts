// 版: v86
// stdio.ts: 証明が通ったホストに固定し、POST が途中で切れても別のホストへは送らないこと。
// JSON-RPC の要求の params と、応答の error.code の形を厳しく検査すること。
import { mkdtempSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough, Writable } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { CHALLENGE_HEADER, challengeProof, PROOF_HEADER } from '../src/challenge.js';
import {
  isJsonRpcRequestShape,
  isValidRpcResponse,
  NOT_CONNECTED_MESSAGE,
  runStdioRelay,
} from '../src/stdio.js';

const TOKEN = 'a'.repeat(64);

let configDir: string;
let servers: Server[];

beforeEach(() => {
  configDir = mkdtempSync(join(tmpdir(), 'postshelf-mcp-pin-'));
  writeFileSync(join(configDir, 'config.json'), JSON.stringify({ token: TOKEN, createdAt: '' }));
  servers = [];
});

afterEach(async () => {
  await Promise.all(servers.map((server) => new Promise((resolve) => server.close(() => resolve(undefined)))));
  rmSync(configDir, { recursive: true, force: true });
});

/** 待ちの情報 (runtime-<pid>.json) を書く */
function writeRuntimeFile(port: number, pid: number, startedAt: string, instanceId: string): void {
  writeFileSync(join(configDir, `runtime-${pid}.json`), JSON.stringify({ port, pid, startedAt, instanceId }));
}

/**
 * 証明には応答するホスト。チャレンジ付きの GET には証明を返し、Bearer つきの POST は onPost に任せる。
 * POST の受信回数を数える。
 */
function hostWith(
  instanceId: string,
  onPost: (req: IncomingMessage, res: ServerResponse) => void,
): { server: Server; posts: () => number } {
  let posts = 0;
  const server = createServer((req, res) => {
    const challenge = req.headers[CHALLENGE_HEADER];
    if (req.method === 'GET' && typeof challenge === 'string' && req.headers.authorization === undefined) {
      const headers: Record<string, string> = {
        'www-authenticate': 'Bearer',
        [PROOF_HEADER]: challengeProof(TOKEN, challenge, req.socket.localPort ?? 0, instanceId),
      };
      res.writeHead(401, headers);
      res.end('Unauthorized');
      return;
    }
    posts++;
    req.resume();
    req.on('end', () => onPost(req, res));
  });
  servers.push(server);
  return { server, posts: () => posts };
}

async function listen(server: Server): Promise<number> {
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve((server.address() as { port: number }).port));
  });
}

/** 条件が成り立つまで待つ (応答の行が出るのを待つため) */
async function waitUntil(predicate: () => boolean, timeoutMs = 3000): Promise<void> {
  const started = Date.now();
  while (!predicate()) {
    if (Date.now() - started > timeoutMs) throw new Error('待ちが時間切れになりました');
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

/**
 * 要求を 1 件ずつ流す。各要求の応答が出てから次へ進み、要求の前に before を実行できる。
 * (ホストが途中で起動・終了する状況を、順番どおりに再現するため)
 */
async function runStaged(steps: { line: string; before?: () => void }[]): Promise<string[]> {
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
    log: () => undefined,
    isProcessAlive: () => true,
  });
  for (const [index, step] of steps.entries()) {
    step.before?.();
    input.write(step.line + '\n');
    await waitUntil(() => outputLines.length > index);
  }
  input.end();
  await finished;
  return outputLines;
}

describe('証明の後で POST が切れたとき', () => {
  it('固定したホストへだけ送り、後から起動した別の待ち受けには送らない', async () => {
    // A は POST を受けると接続を切る。B は、1 件目の応答のあとに起動する
    const a = hostWith('inst-a', (req) => {
      req.socket.destroy();
    });
    const b = hostWith('inst-b', (_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{"jsonrpc":"2.0","id":2,"result":{}}');
    });
    const portA = await listen(a.server);
    const portB = await listen(b.server);
    writeRuntimeFile(portA, 111111, '2026-12-03T00:00:01.000Z', 'inst-a');

    const out = await runStaged([
      { line: '{"jsonrpc":"2.0","id":1,"method":"tools/list"}' },
      {
        line: '{"jsonrpc":"2.0","id":2,"method":"tools/list"}',
        before: () => writeRuntimeFile(portB, 222222, '2026-12-03T00:00:02.000Z', 'inst-b'),
      },
    ]);

    expect(b.posts()).toBe(0);
    expect(a.posts()).toBe(2);
    expect(out.map((line) => (JSON.parse(line) as { id: number }).id)).toEqual([1, 2]);
  });

  it('固定したホストの待ち受けが消えたら、別のホストへ乗り換えず未接続の案内を返す', async () => {
    // A は POST を受けると、自分の runtime ファイルを消してから接続を切る (終了した状態を再現する)
    const a = hostWith('inst-a', (req) => {
      unlinkSync(join(configDir, 'runtime-111111.json'));
      req.socket.destroy();
    });
    const b = hostWith('inst-b', (_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{"jsonrpc":"2.0","id":2,"result":{}}');
    });
    const portA = await listen(a.server);
    const portB = await listen(b.server);
    writeRuntimeFile(portA, 111111, '2026-12-03T00:00:01.000Z', 'inst-a');

    const out = await runStaged([
      { line: '{"jsonrpc":"2.0","id":1,"method":"tools/list"}' },
      {
        line: '{"jsonrpc":"2.0","id":2,"method":"tools/list"}',
        before: () => writeRuntimeFile(portB, 222222, '2026-12-03T00:00:02.000Z', 'inst-b'),
      },
    ]);

    expect(b.posts()).toBe(0);
    const second = JSON.parse(out[1]) as { id: number; error: { message: string } };
    expect(second.id).toBe(2);
    expect(second.error.message).toBe(NOT_CONNECTED_MESSAGE);
  });
});

describe('JSON-RPC の要求の形 (params)', () => {
  it.each([
    ['params が無い', { jsonrpc: '2.0', id: 1, method: 'tools/list' }, true],
    ['params がオブジェクト', { jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }, true],
    ['params が配列', { jsonrpc: '2.0', id: 1, method: 'tools/list', params: [] }, true],
    ['params が数値', { jsonrpc: '2.0', id: 1, method: 'tools/list', params: 1 }, false],
    ['params が文字列', { jsonrpc: '2.0', id: 1, method: 'tools/list', params: 'x' }, false],
    ['params が null', { jsonrpc: '2.0', id: 1, method: 'tools/list', params: null }, false],
  ])('%s は %s', (_label, value, expected) => {
    expect(isJsonRpcRequestShape(value)).toBe(expected);
  });
});

describe('JSON-RPC の応答の error.code', () => {
  it.each([
    ['整数の code', -32603, true],
    ['小数の code', 1.5, false],
    ['文字列の code', '-32603', false],
    ['無限大の code', Number.POSITIVE_INFINITY, false],
  ])('%s は %s', (_label, code, expected) => {
    const reply = { jsonrpc: '2.0', id: 1, error: { code, message: 'x' } };
    expect(isValidRpcResponse(reply, 1)).toBe(expected);
  });
});
