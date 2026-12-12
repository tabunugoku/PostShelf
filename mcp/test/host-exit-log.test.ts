// 版: v86
// host.ts: ホストの起動と終了 (接続の終了の理由・シグナル・未処理の例外・終了コード) を、pid つきでログに残すこと。
// ログにトークンを写さないことは、実際の createLogger で log.txt を読んで確かめる。
import { EventEmitter } from 'node:events';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createLogger } from '../src/config.js';
import { runNativeHost } from '../src/host.js';
import { FakeExtension, freePort, waitFor } from './helpers.js';

const PROFILE_ID = '00000000-0000-4000-8000-000000000001';
/** 版の上げ下げでこのテストを直さなくて済むよう、パッケージの版を読む */
const VERSION = (JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as { version: string })
  .version;
const PID = `pid ${process.pid}`;

let configDir: string;
let ext: FakeExtension;
let logs: string[];
let events: EventEmitter;
let done: Promise<void>;

beforeEach(() => {
  configDir = mkdtempSync(join(tmpdir(), 'postshelf-mcp-exitlog-'));
  ext = new FakeExtension();
  logs = [];
  events = new EventEmitter();
});

afterEach(async () => {
  ext.end();
  await done;
  rmSync(configDir, { recursive: true, force: true });
});

/** ログを配列に集めるホストを起動する */
function startHost(): void {
  done = runNativeHost({
    configDir,
    input: ext.hostInput,
    output: ext.hostOutput,
    log: (message) => logs.push(message),
    processEvents: events,
  });
}

/** config を送り、待ち受けが始まるまで待つ */
async function configure(): Promise<void> {
  const port = await freePort();
  ext.send({ type: 'config', profileId: PROFILE_ID, protocolVersion: 1, port, tailscale: false });
  await waitFor(() => ext.latestStatus('listening'));
}

/** 接続の終了の行を返す */
function closeLine(): string | undefined {
  return logs.find((message) => message.startsWith('拡張との接続が終了'));
}

describe('起動の記録', () => {
  it('起動した時点で、pid と版を 1 行に残す', () => {
    startHost();
    expect(logs[0]).toBe(`ホストを起動: ${PID}、版 ${VERSION}`);
  });

  it('待ち受けの開始の行にも pid を入れる', async () => {
    startHost();
    await configure();
    expect(logs.some((message) => message.startsWith(`待ち受けを開始: ${PID}、http://127.0.0.1:`))).toBe(true);
  });
});

describe('接続の終了の理由', () => {
  it('config の前に stdin が終わったら、その理由と config 前であることを残す', async () => {
    startHost();
    ext.end();
    await done;
    expect(closeLine()).toBe(`拡張との接続が終了: ${PID}、stdin_end、config を受け取る前`);
  });

  it('待ち受けのあとに stdin が終わったら、config 前の印を付けない', async () => {
    startHost();
    await configure();
    ext.end();
    await done;
    expect(closeLine()).toBe(`拡張との接続が終了: ${PID}、stdin_end`);
  });

  it('stdin が終わりなしに閉じたら、stdin_close として残す', async () => {
    startHost();
    ext.hostInput.destroy();
    await done;
    expect(closeLine()).toBe(`拡張との接続が終了: ${PID}、stdin_close、config を受け取る前`);
  });

  it('stdin のエラーは、メッセージではなくエラーのコードだけを残す', async () => {
    startHost();
    ext.hostInput.destroy(Object.assign(new Error('ログに出さない文'), { code: 'ECONNRESET' }));
    await done;
    expect(closeLine()).toBe(`拡張との接続が終了: ${PID}、stdin_error (ECONNRESET)、config を受け取る前`);
  });

  it('stdout への書き込みのエラーは、stdout_error とコードを残す', async () => {
    startHost();
    await configure();
    ext.hostOutput.destroy(Object.assign(new Error('ログに出さない文'), { code: 'EPIPE' }));
    await done;
    expect(closeLine()).toBe(`拡張との接続が終了: ${PID}、stdout_error (EPIPE)`);
    expect(logs.join('\n')).not.toContain('ログに出さない文');
  });

  it('フレームの長さが上限を超えたら、bad_frame として残す', async () => {
    startHost();
    const header = Buffer.alloc(4);
    header.writeUInt32LE(0xffffffff, 0);
    ext.sendRaw(header);
    await done;
    expect(closeLine()).toBe(`拡張との接続が終了: ${PID}、bad_frame、config を受け取る前`);
  });

  it('不正な config の拒否は、届いた値を書かずに理由の種類だけを残す', async () => {
    startHost();
    ext.send({ type: 'config', profileId: PROFILE_ID, protocolVersion: 987654, port: 17322, tailscale: false });
    await waitFor(() => ext.latestStatus('error'));
    expect(logs).toContain('config を拒否: プロトコルのバージョンが合わない');
    expect(logs.join('\n')).not.toContain('987654');
  });
});

describe('プロセスの終わり方', () => {
  it('シグナルを受けたら記録し、接続を閉じてホストを終える', async () => {
    startHost();
    events.emit('SIGTERM', 'SIGTERM');
    await done;
    expect(logs).toContain(`シグナルを受信: ${PID}、SIGTERM`);
    expect(closeLine()).toBe(`拡張との接続が終了: ${PID}、requested、config を受け取る前`);
  });

  it('2 回目のシグナルは既定の動作に任せるため、リスナーを外す', async () => {
    startHost();
    expect(events.listenerCount('SIGINT')).toBe(1);
    events.emit('SIGINT', 'SIGINT');
    await done;
    expect(events.listenerCount('SIGINT')).toBe(0);
    expect(events.listenerCount('SIGTERM')).toBe(0);
  });

  it('終了のイベントで、pid と終了コードを残す', () => {
    startHost();
    events.emit('exit', 0);
    expect(logs).toContain(`ホストを終了: ${PID}、終了コード 0`);
  });

  it('未処理の例外は、名前とメッセージの先頭だけを origin つきで残す', () => {
    startHost();
    events.emit('uncaughtExceptionMonitor', new TypeError('x'.repeat(500)), 'unhandledRejection');
    const line = logs.find((message) => message.startsWith('未処理の例外'));
    expect(line).toBe(`未処理の例外: ${PID}、unhandledRejection、TypeError: ${'x'.repeat(200)}…`);
  });

  it('processEvents を渡さなければ、プロセスのイベントを見ない', async () => {
    const before = process.listenerCount('uncaughtExceptionMonitor');
    done = runNativeHost({ configDir, input: ext.hostInput, output: ext.hostOutput, log: () => undefined });
    expect(process.listenerCount('uncaughtExceptionMonitor')).toBe(before);
    ext.end();
    await done;
  });
});

describe('log.txt への秘密の伏せ字', () => {
  /** 実際の createLogger で log.txt に書くホストを起動し、待ち受けのトークンを返す */
  async function startWithFileLogger(): Promise<string> {
    const logger = createLogger(configDir);
    done = runNativeHost({
      configDir,
      input: ext.hostInput,
      output: ext.hostOutput,
      log: (message, secret) => logger(message, secret),
      processEvents: events,
    });
    await configure();
    const token = ext.latestStatus('listening')?.token;
    expect(token).toBeTruthy();
    return token as string;
  }

  it('未処理の例外のメッセージにトークンが入っていても、log.txt には残らない', async () => {
    const token = await startWithFileLogger();
    events.emit('uncaughtExceptionMonitor', new Error(`認証に失敗: Bearer ${token}`), 'uncaughtException');
    const text = readFileSync(join(configDir, 'log.txt'), 'utf8');
    expect(text).toContain(`未処理の例外: ${PID}、uncaughtException、Error: 認証に失敗: Bearer [REDACTED]`);
    expect(text).not.toContain(token);
  });

  it('トークンが切り詰めの位置をまたいでも、その前半を log.txt に残さない', async () => {
    const token = await startWithFileLogger();
    events.emit('uncaughtExceptionMonitor', new Error(`${'a'.repeat(190)}${token}`), 'uncaughtException');
    const text = readFileSync(join(configDir, 'log.txt'), 'utf8');
    expect(text).toContain(`${'a'.repeat(190)}[REDACTED]`);
    expect(text).not.toContain(token.slice(0, 10));
  });
});
