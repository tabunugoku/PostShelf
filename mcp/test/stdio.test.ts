// 版: v86
// stdio.ts: 未接続の案内、通知の扱い、不正な入力、HTTP の異常応答の JSON-RPC 化、タイムアウト、
// 証明チャレンジ (Bearer を送る前に相手を確かめる)、応答の厳密な検証、ホストの候補の選び方。
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough, Writable } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { CHALLENGE_HEADER, challengeProof, PROOF_HEADER } from '../src/challenge.js';
import {
  AMBIGUOUS_MESSAGE,
  MAX_RELAY_BODY_BYTES,
  NOT_CONNECTED_MESSAGE,
  runStdioRelay,
  type PostJson,
  type RelayRequest,
} from '../src/stdio.js';
import { freePort } from './helpers.js';

const TOKEN = 'a'.repeat(64);
const OTHER_TOKEN = 'b'.repeat(64);
/** 既定の待ち受けの instanceId (テストのホストと runtime ファイルで揃える) */
const INSTANCE = 'inst-stdio-test';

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

/** 待ち受けの情報 (runtime-<pid>.json) だけを書く。pid ごとのファイルなので、他のホストとは衝突しない */
function writeRuntimeFile(
  port: number,
  pid: number = process.pid,
  startedAt = '2026-12-03T00:00:00.000Z',
  instanceId: string = INSTANCE,
): void {
  writeFileSync(join(configDir, `runtime-${pid}.json`), JSON.stringify({ port, pid, startedAt, instanceId }));
}

/** 設定 (トークン) と、既定ではこのテストの生きているプロセスの待ち受け情報を書く */
function writeConfigFile(port: number | undefined, pid: number = process.pid): void {
  writeFileSync(join(configDir, 'config.json'), JSON.stringify({ token: TOKEN, createdAt: '' }));
  if (port !== undefined) writeRuntimeFile(port, pid);
}

/** 標準入力に行を流し、標準出力の行を集めて返す */
async function runWith(
  lines: string[],
  options: {
    postJson?: PostJson;
    timeoutMs?: number;
    maxBodyBytes?: number;
    isProcessAlive?: (pid: number) => boolean;
    log?: (message: string) => void;
    port?: number;
    isRefused?: (port: number) => Promise<boolean>;
  } = {},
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
    maxBodyBytes: options.maxBodyBytes,
    isProcessAlive: options.isProcessAlive,
    port: options.port,
    // テストのホストは実際には待ち受けていないので、既定では「待ち受けていない」とは判定しない
    isRefused: options.isRefused ?? (async () => false),
  });
  for (const line of lines) input.write(line + '\n');
  input.end();
  await finished;
  return outputLines;
}

/**
 * 証明に応答する偽のホスト。認証なしの GET (チャレンジつき) には、proofToken で作った証明を返す。
 * 本物のホストと同じく、証明は接続先のポート番号に結び付ける。
 */
function challengeHost(
  respond: (req: IncomingMessage, body: string, res: ServerResponse) => void,
  proofToken: string = TOKEN,
  instanceId: string = INSTANCE,
): Server {
  return createServer((req, res) => {
    const challenge = req.headers[CHALLENGE_HEADER];
    if (req.method === 'GET' && typeof challenge === 'string' && req.headers.authorization === undefined) {
      const port = req.socket.localPort ?? 0;
      const proof = challengeProof(proofToken, challenge, port, instanceId);
      res.writeHead(401, { 'www-authenticate': 'Bearer', [PROOF_HEADER]: proof });
      res.end('Unauthorized');
      return;
    }
    let body = '';
    req.on('data', (chunk: Buffer) => (body += chunk.toString('utf8')));
    req.on('end', () => respond(req, body, res));
  });
}

/** サーバーを 127.0.0.1 の空きポートで立て、ポート番号を返す (afterEach で閉じる) */
async function listen(server: Server): Promise<number> {
  servers.push(server);
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve((server.address() as { port: number }).port));
  });
}

/** 指定の応答を返す偽のホスト (証明つき) を立て、そのポートを返す */
async function startFakeHost(respond: (body: string) => { status: number; body: string; delayMs?: number }): Promise<number> {
  return listen(
    challengeHost((_req, body, res) => {
      const reply = respond(body);
      setTimeout(() => {
        res.writeHead(reply.status, { 'content-type': 'application/json' });
        res.end(reply.body);
      }, reply.delayMs ?? 0);
    }),
  );
}

/** 証明を返さない (つまり、この拡張のホストではない) 偽のサーバー。受け取った Authorization を記録する */
async function startPlainServer(seen: { authorization?: string; posted: boolean }): Promise<number> {
  return listen(
    createServer((req, res) => {
      if (req.headers.authorization !== undefined) {
        seen.authorization = req.headers.authorization;
        seen.posted = true;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{"jsonrpc":"2.0","id":30,"result":{}}');
    }),
  );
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

describe('JSON-RPC の要求の形', () => {
  it.each([
    ['method が文字列でない', '{"jsonrpc":"2.0","id":60,"method":5}', 60],
    ['method が無い', '{"jsonrpc":"2.0","id":61}', 61],
    ['id がオブジェクト (応答には使えない)', '{"jsonrpc":"2.0","id":{"x":1},"method":"tools/list"}', null],
    ['id が真偽値 (応答には使えない)', '{"jsonrpc":"2.0","id":true,"method":"tools/list"}', null],
  ])('%s は -32600 にする', async (_label, line, expectedId) => {
    writeConfigFile(await freePort());
    const out = await runWith([line]);
    const reply = JSON.parse(out[0]) as { id: unknown; error: { code: number } };
    expect(reply.error.code).toBe(-32600);
    expect(reply.id).toBe(expectedId);
  });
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

  it('空の 2xx 応答は、要求の id を持つ -32603 にする', async () => {
    writeConfigFile(17322);
    const postJson: PostJson = async () => ({ status: 200, body: '' });
    const out = await runWith(['{"jsonrpc":"2.0","id":21,"method":"tools/list"}'], { postJson });
    const reply = JSON.parse(out[0]) as { id: number; error: { code: number } };
    expect(reply.id).toBe(21);
    expect(reply.error.code).toBe(-32603);
  });

  it.each([
    ['result と error を両方持つ', { jsonrpc: '2.0', id: 20, result: {}, error: { code: -1, message: 'x' } }],
    ['error の code が数値でない', { jsonrpc: '2.0', id: 20, error: { code: 'x', message: 'y' } }],
    ['id が要求と違う', { jsonrpc: '2.0', id: 99, result: {} }],
    ['result も error も無い', { jsonrpc: '2.0', id: 20 }],
  ])('JSON-RPC として不正な応答 (%s) は -32603 にする', async (_label, reply) => {
    const port = await startFakeHost(() => ({ status: 200, body: JSON.stringify(reply) }));
    writeConfigFile(port);
    const out = await runWith(['{"jsonrpc":"2.0","id":20,"method":"tools/list"}']);
    const parsed = JSON.parse(out[0]) as { id: number; error: { code: number } };
    expect(parsed.id).toBe(20);
    expect(parsed.error.code).toBe(-32603);
  });

  it('通知には、ホストが何を返しても応答を書かない', async () => {
    writeConfigFile(17322);
    const postJson: PostJson = async () => ({ status: 500, body: 'garbage' });
    const out = await runWith(['{"jsonrpc":"2.0","method":"notifications/initialized"}'], { postJson });
    expect(out).toEqual([]);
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
    expect(calls).toHaveLength(1);
    // onVerified は関数なので、値の比較からは外して別に確かめる
    const { onVerified, ...sent } = calls[0];
    expect(typeof onVerified).toBe('function');
    expect(sent).toEqual({
      port: 17322,
      instanceId: INSTANCE,
      token: TOKEN,
      body: '{"jsonrpc":"2.0","id":1,"method":"tools/list"}',
      timeoutMs: 1234,
      maxBodyBytes: MAX_RELAY_BODY_BYTES,
    });
  });

  it('ログにはトークンを書かない', async () => {
    writeConfigFile(await freePort());
    const logs: string[] = [];
    await runWith(['{"jsonrpc":"2.0","id":1,"method":"tools/list"}'], { log: (m) => logs.push(m) });
    expect(logs.join('\n')).not.toContain(TOKEN);
  });

  it('生きているホストが 2 つ以上あれば、明示ポートが無いときは転送せず案内を返す', async () => {
    writeConfigFile(undefined);
    writeRuntimeFile(17001, 111111, '2026-12-03T00:00:01.000Z', 'inst-old');
    writeRuntimeFile(17002, 222222, '2026-12-03T00:00:02.000Z', 'inst-new');
    const calls: number[] = [];
    const postJson: PostJson = async (request) => {
      calls.push(request.port);
      const id = (JSON.parse(request.body) as { id: number }).id;
      return { status: 200, body: JSON.stringify({ jsonrpc: '2.0', id, result: {} }) };
    };
    const out = await runWith(['{"jsonrpc":"2.0","id":40,"method":"tools/list"}'], {
      postJson,
      isProcessAlive: () => true,
    });
    expect(calls).toEqual([]);
    expect(JSON.parse(out[0]).error.message).toBe(AMBIGUOUS_MESSAGE);
  });

  it('生きているホストが 2 つあり、1 つが証明に失敗しても、残りへ黙って流さず案内を返す', async () => {
    writeConfigFile(undefined);
    writeRuntimeFile(17001, 111111, '2026-12-03T00:00:01.000Z', 'inst-old');
    writeRuntimeFile(17002, 222222, '2026-12-03T00:00:02.000Z', 'inst-new');
    const calls: number[] = [];
    const postJson: PostJson = async (request) => {
      calls.push(request.port);
      if (request.port === 17002) throw Object.assign(new Error('refused'), { code: 'ECONNREFUSED' });
      const id = (JSON.parse(request.body) as { id: number }).id;
      return { status: 200, body: JSON.stringify({ jsonrpc: '2.0', id, result: {} }) };
    };
    const out = await runWith(['{"jsonrpc":"2.0","id":42,"method":"tools/list"}'], {
      postJson,
      isProcessAlive: () => true,
    });
    expect(calls).toEqual([]);
    expect(JSON.parse(out[0]).error.message).toBe(AMBIGUOUS_MESSAGE);
  });

  it('待ち受けていない候補 (ECONNREFUSED) は外し、残った 1 件へ送る', async () => {
    writeConfigFile(undefined);
    writeRuntimeFile(17001, 111111, '2026-12-03T00:00:01.000Z', 'inst-live');
    writeRuntimeFile(17002, 222222, '2026-12-03T00:00:02.000Z', 'inst-stale');
    const calls: number[] = [];
    const postJson: PostJson = async (request) => {
      calls.push(request.port);
      const id = (JSON.parse(request.body) as { id: number }).id;
      return { status: 200, body: JSON.stringify({ jsonrpc: '2.0', id, result: {} }) };
    };
    const out = await runWith(['{"jsonrpc":"2.0","id":44,"method":"tools/list"}'], {
      postJson,
      isProcessAlive: () => true,
      isRefused: async (port) => port === 17002,
    });
    expect(calls).toEqual([17001]);
    expect(JSON.parse(out[0]).id).toBe(44);
  });

  it('明示ポートがあれば、そのポートの待ち受けだけに送る', async () => {
    writeConfigFile(undefined);
    writeRuntimeFile(17001, 111111, '2026-12-03T00:00:01.000Z', 'inst-old');
    writeRuntimeFile(17002, 222222, '2026-12-03T00:00:02.000Z', 'inst-new');
    const calls: number[] = [];
    const postJson: PostJson = async (request) => {
      calls.push(request.port);
      const id = (JSON.parse(request.body) as { id: number }).id;
      return { status: 200, body: JSON.stringify({ jsonrpc: '2.0', id, result: {} }) };
    };
    const out = await runWith(['{"jsonrpc":"2.0","id":43,"method":"tools/list"}'], {
      postJson,
      port: 17001,
      isProcessAlive: () => true,
    });
    expect(calls).toEqual([17001]);
    expect(JSON.parse(out[0]).id).toBe(43);
  });
});

describe('接続中の中継', () => {
  it('証明を確かめてから、Bearer トークンを付けてローカルの HTTP に送り、応答をそのまま返す', async () => {
    let seenAuth = '';
    const port = await listen(
      challengeHost((req, _body, res) => {
        seenAuth = req.headers.authorization ?? '';
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end('{"jsonrpc":"2.0","id":3,"result":{"ok":true}}');
      }),
    );
    writeConfigFile(port);

    const out = await runWith(['{"jsonrpc":"2.0","id":3,"method":"tools/list"}']);

    expect(seenAuth).toBe(`Bearer ${TOKEN}`);
    expect(JSON.parse(out[0])).toEqual({ jsonrpc: '2.0', id: 3, result: { ok: true } });
  });

  it('証明を返さないサーバーには、Bearer トークンを送らない', async () => {
    const seen: { authorization?: string; posted: boolean } = { posted: false };
    const port = await startPlainServer(seen);
    writeConfigFile(port);

    const out = await runWith(['{"jsonrpc":"2.0","id":30,"method":"tools/list"}']);

    expect(seen.posted).toBe(false);
    expect(JSON.parse(out[0]).error.message).toBe(NOT_CONNECTED_MESSAGE);
  });

  it('証明の instanceId が runtime の値と違うサーバーには、Bearer トークンを送らない', async () => {
    let posted = false;
    const port = await listen(
      challengeHost(
        () => {
          posted = true;
        },
        TOKEN,
        'inst-other-host',
      ),
    );
    writeConfigFile(port);

    const out = await runWith(['{"jsonrpc":"2.0","id":32,"method":"tools/list"}']);

    expect(posted).toBe(false);
    expect(JSON.parse(out[0]).error.message).toBe(NOT_CONNECTED_MESSAGE);
  });

  it('最初に証明が通ったホストに固定し、同じポートで別のホストが起動しても転送しない', async () => {
    writeConfigFile(undefined);
    writeRuntimeFile(17050, process.pid, '2026-12-03T00:00:00.000Z', 'inst-a');
    const seenInstances: string[] = [];
    const postJson: PostJson = async (request) => {
      seenInstances.push(request.instanceId);
      if (seenInstances.length === 1) {
        // 1 件目の後に、元のホストが終わり、同じポートで別のホストが起動した状態にする
        rmSync(join(configDir, `runtime-${process.pid}.json`));
        writeRuntimeFile(17050, 333333, '2026-12-03T00:00:09.000Z', 'inst-b');
      }
      const id = (JSON.parse(request.body) as { id: number }).id;
      return { status: 200, body: JSON.stringify({ jsonrpc: '2.0', id, result: {} }) };
    };
    const out = await runWith(
      ['{"jsonrpc":"2.0","id":50,"method":"tools/list"}', '{"jsonrpc":"2.0","id":51,"method":"tools/list"}'],
      { postJson, isProcessAlive: () => true },
    );
    expect(seenInstances).toEqual(['inst-a']);
    expect(JSON.parse(out[1]).error.message).toBe(NOT_CONNECTED_MESSAGE);
  });

  it('証明が違う (別のトークンで作った) サーバーには、Bearer トークンを送らない', async () => {
    let posted = false;
    const port = await listen(
      challengeHost(
        () => {
          posted = true;
        },
        OTHER_TOKEN,
      ),
    );
    writeConfigFile(port);

    const out = await runWith(['{"jsonrpc":"2.0","id":31,"method":"tools/list"}']);

    expect(posted).toBe(false);
    expect(JSON.parse(out[0]).error.message).toBe(NOT_CONNECTED_MESSAGE);
  });
});

describe('実行時情報と JSON-RPC の検証', () => {
  it('runtime-<pid>.json の pid が生きていなければ、未接続の案内を返す', async () => {
    writeConfigFile(17322, 999999);
    let called = false;
    const postJson: PostJson = async () => {
      called = true;
      return { status: 200, body: '{}' };
    };
    const out = await runWith(['{"jsonrpc":"2.0","id":11,"method":"tools/list"}'], {
      postJson,
      isProcessAlive: () => false,
    });
    expect(JSON.parse(out[0]).error.message).toBe(NOT_CONNECTED_MESSAGE);
    expect(called).toBe(false);
  });

  it('JSON-RPC 2.0 でないオブジェクトは Invalid Request にする', async () => {
    writeConfigFile(17322);
    const out = await runWith(['{"hello":1}']);
    const reply = JSON.parse(out[0]) as { id: unknown; error: { code: number } };
    expect(reply.error.code).toBe(-32600);
    expect(reply.id).toBeNull();
  });

  it('ホストが JSON-RPC 2.0 でない応答を返したら、エラーに変換する', async () => {
    writeConfigFile(17322);
    const postJson: PostJson = async () => ({ status: 200, body: '{"hello":1}' });
    const out = await runWith(['{"jsonrpc":"2.0","id":12,"method":"tools/list"}'], { postJson });
    const reply = JSON.parse(out[0]) as { id: number; error: { code: number } };
    expect(reply.id).toBe(12);
    expect(reply.error.code).toBe(-32603);
  });

  it('応答本文が上限を超えたら、打ち切って失敗の応答を返す', async () => {
    const port = await startFakeHost(() => ({ status: 200, body: 'x'.repeat(2000) }));
    writeConfigFile(port);
    const out = await runWith(['{"jsonrpc":"2.0","id":13,"method":"tools/list"}'], { maxBodyBytes: 100 });
    const reply = JSON.parse(out[0]) as { id: number; error: { message: string } };
    expect(reply.id).toBe(13);
    expect(reply.error.message).toContain('中継に失敗');
  });

  it('応答が少しずつ届き続けても、絶対期限で打ち切る', async () => {
    const port = await listen(
      challengeHost((_req, _body, res) => {
        res.writeHead(200, { 'content-type': 'application/json' });
        const timer = setInterval(() => res.write(' '), 20);
        res.on('close', () => clearInterval(timer));
      }),
    );
    writeConfigFile(port);
    const started = Date.now();
    const out = await runWith(['{"jsonrpc":"2.0","id":14,"method":"tools/list"}'], { timeoutMs: 200 });
    expect(Date.now() - started).toBeLessThan(2000);
    expect(JSON.parse(out[0]).id).toBe(14);
  });

  it('環境のプロキシ設定があっても、127.0.0.1 へ直接つながる', async () => {
    const port = await startFakeHost(() => ({ status: 200, body: '{"jsonrpc":"2.0","id":15,"result":{}}' }));
    writeConfigFile(port);
    const saved = { HTTP_PROXY: process.env.HTTP_PROXY, NODE_USE_ENV_PROXY: process.env.NODE_USE_ENV_PROXY };
    process.env.HTTP_PROXY = 'http://127.0.0.1:9';
    process.env.NODE_USE_ENV_PROXY = '1';
    try {
      const out = await runWith(['{"jsonrpc":"2.0","id":15,"method":"tools/list"}']);
      expect(JSON.parse(out[0]).result).toEqual({});
    } finally {
      for (const [key, value] of Object.entries(saved)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
  });
});
