// 版: v86
// stdio.ts: stdout が満杯のとき drain を待つこと、同じ条件で複数の待ち受けが応答したら接続先を選ばずに案内すること、
// 明示ポートを指定したら、そのポートのホストだけへ送ること。
import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough, Writable } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { CHALLENGE_HEADER, challengeProof, PROOF_HEADER } from '../src/challenge.js';
import { AMBIGUOUS_MESSAGE, runStdioRelay } from '../src/stdio.js';

const TOKEN = 'a'.repeat(64);

let configDir: string;
let servers: Server[];

beforeEach(() => {
  configDir = mkdtempSync(join(tmpdir(), 'postshelf-mcp-drain-'));
  writeFileSync(join(configDir, 'config.json'), JSON.stringify({ token: TOKEN, createdAt: '' }));
  servers = [];
});

afterEach(async () => {
  await Promise.all(servers.map((server) => new Promise((resolve) => server.close(() => resolve(undefined)))));
  rmSync(configDir, { recursive: true, force: true });
});

/** 証明に応答し、POST には自分の instanceId を結果に入れて返すホスト */
async function hostWithInstance(instanceId: string): Promise<number> {
  const server = createServer((req, res) => {
    const challenge = req.headers[CHALLENGE_HEADER];
    if (req.method === 'GET' && typeof challenge === 'string' && req.headers.authorization === undefined) {
      const proof = challengeProof(TOKEN, challenge, req.socket.localPort ?? 0, instanceId);
      res.writeHead(401, { 'www-authenticate': 'Bearer', [PROOF_HEADER]: proof });
      res.end('Unauthorized');
      return;
    }
    let text = '';
    req.setEncoding('utf8');
    req.on('data', (chunk: string) => {
      text += chunk;
    });
    req.on('end', () => {
      const id = (JSON.parse(text) as { id: number }).id;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ jsonrpc: '2.0', id, result: { from: instanceId } }));
    });
  });
  servers.push(server);
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve((server.address() as { port: number }).port));
  });
}

/** 待ち受けの情報 (runtime-<pid>.json) を書く */
function writeRuntimeFile(port: number, pid: number, instanceId: string): void {
  writeFileSync(
    join(configDir, `runtime-${pid}.json`),
    JSON.stringify({ port, pid, startedAt: '2026-12-03T00:00:00.000Z', instanceId }),
  );
}

/** 標準入力に行を流し、標準出力の行を集めて返す */
async function runWith(lines: string[], port?: number): Promise<string[]> {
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
    port,
  });
  for (const line of lines) input.write(line + '\n');
  input.end();
  await finished;
  return outputLines;
}

describe('stdout の書き込みの背圧', () => {
  it('write が false を返したら drain を待ってから次の行を書く', async () => {
    const events: string[] = [];
    const emitter = new EventEmitter();
    let writes = 0;
    // 1 回目の write は「満杯」を返し、少し後に drain を出す
    const output = Object.assign(emitter, {
      write: () => {
        writes++;
        events.push(`write ${writes}`);
        if (writes === 1) {
          setTimeout(() => {
            events.push('drain');
            emitter.emit('drain');
          }, 20);
          return false;
        }
        return true;
      },
    }) as unknown as Writable;
    writeFileSync(join(configDir, 'config.json'), JSON.stringify({ token: TOKEN, createdAt: '' }));
    const input = new PassThrough();
    const finished = runStdioRelay({
      configDir,
      input,
      output,
      log: () => undefined,
      isProcessAlive: () => true,
    });
    input.write('{"jsonrpc":"2.0","id":1,"method":"tools/list"}\n');
    input.write('{"jsonrpc":"2.0","id":2,"method":"tools/list"}\n');
    input.end();
    await finished;

    expect(events).toEqual(['write 1', 'drain', 'write 2']);
  });
});

describe('複数の待ち受けが応答するとき', () => {
  it('明示ポートが無ければ、接続先を選ばずに AMBIGUOUS の案内を返す', async () => {
    const portA = await hostWithInstance('inst-a');
    const portB = await hostWithInstance('inst-b');
    writeRuntimeFile(portA, 111111, 'inst-a');
    writeRuntimeFile(portB, 222222, 'inst-b');

    const out = await runWith(['{"jsonrpc":"2.0","id":1,"method":"tools/list"}']);

    const reply = JSON.parse(out[0]) as { id: number; error: { message: string } };
    expect(reply.id).toBe(1);
    expect(reply.error.message).toBe(AMBIGUOUS_MESSAGE);
  });

  it('明示ポートを指定すれば、そのポートのホストだけへ送る', async () => {
    const portA = await hostWithInstance('inst-a');
    const portB = await hostWithInstance('inst-b');
    writeRuntimeFile(portA, 111111, 'inst-a');
    writeRuntimeFile(portB, 222222, 'inst-b');

    const out = await runWith(['{"jsonrpc":"2.0","id":1,"method":"tools/list"}'], portB);

    const reply = JSON.parse(out[0]) as { id: number; result: { from: string } };
    expect(reply.id).toBe(1);
    expect(reply.result.from).toBe('inst-b');
  });

  it('クラッシュ後の PID 再利用で同一ポートに新旧の runtime ファイルが重なっても、Bearer を送らない証明で実ホストだけを選び中継する (T7-r7 Low 2)', async () => {
    const port = await hostWithInstance('inst-live');
    // 同じポートに古い残骸 (PID 再利用で isProcessAlive が true の想定) と実ホストの両方を置く
    writeRuntimeFile(port, 111111, 'inst-stale');
    writeRuntimeFile(port, 222222, 'inst-live');

    const out = await runWith(['{"jsonrpc":"2.0","id":1,"method":"tools/list"}']);

    const reply = JSON.parse(out[0]) as { id: number; result?: { from: string }; error?: { message: string } };
    expect(reply.id).toBe(1);
    expect(reply.error).toBeUndefined();
    expect(reply.result?.from).toBe('inst-live');
  });

  it('2 プロファイル稼働中に片方のポートで古い runtime が重なり証明が失敗しても、そのポートを外して別プロファイルへ誤固定しない (T7-r8 Medium 4)', async () => {
    const portA = await hostWithInstance('inst-a');
    const portB = await hostWithInstance('inst-b');
    writeRuntimeFile(portA, 111111, 'inst-a-stale');
    writeRuntimeFile(portA, 222222, 'inst-a');
    writeRuntimeFile(portB, 333333, 'inst-b');

    const input = new PassThrough();
    const outputLines: string[] = [];
    const output = new Writable({
      write(chunk: Buffer, _encoding, callback) {
        outputLines.push(...chunk.toString('utf8').split('\n').filter((line) => line !== ''));
        callback();
      },
    });
    const postedPorts: number[] = [];
    const finished = runStdioRelay({
      configDir,
      input,
      output,
      log: () => undefined,
      isProcessAlive: () => true,
      // portA の証明が一時タイムアウトして false になっても、2 ポート稼働として AMBIGUOUS を返す
      verifyProof: async () => false,
      postJson: async (req) => {
        postedPorts.push(req.port);
        return { status: 200, body: JSON.stringify({ jsonrpc: '2.0', id: 1, result: { from: 'unexpected' } }) };
      },
    });
    input.write('{"jsonrpc":"2.0","id":1,"method":"tools/list"}\n');
    input.end();
    await finished;

    const reply = JSON.parse(outputLines[0]) as { id: number; error?: { message: string } };
    expect(reply.id).toBe(1);
    expect(reply.error?.message).toBe(AMBIGUOUS_MESSAGE);
    expect(postedPorts).toEqual([]);
  });
});
