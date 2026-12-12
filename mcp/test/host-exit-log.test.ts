// 版: v86
// host.ts: ホストの起動と終了 (接続の終了の理由・シグナル・未処理の例外・終了コード) を、pid つきでログに残すこと。
// 例外のメッセージ (トークン・Authorization・本文が入りうる) を写さないことは、実際の createLogger で log.txt と stderr を見て確かめる。
import { EventEmitter } from 'node:events';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest';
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
/** 偽のプロセス。イベントはテストから流し、exit は呼ばれたかだけを記録する */
type FakeProcess = EventEmitter & { exit: Mock<(code: number) => void> };
let events: FakeProcess;
let done: Promise<void>;

beforeEach(() => {
  configDir = mkdtempSync(join(tmpdir(), 'postshelf-mcp-exitlog-'));
  ext = new FakeExtension();
  logs = [];
  events = Object.assign(new EventEmitter(), { exit: vi.fn<(code: number) => void>() });
});

afterEach(async () => {
  ext.end();
  await done;
  vi.restoreAllMocks();
  rmSync(configDir, { recursive: true, force: true });
});

/** ログを配列に集めるホストを起動する */
function startHost(signalExitDeadlineMs?: number): void {
  done = runNativeHost({
    configDir,
    input: ext.hostInput,
    output: ext.hostOutput,
    log: (message) => logs.push(message),
    processEvents: events,
    signalExitDeadlineMs,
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

  it('未処理の例外は、pid と種類だけを残し、終了コード 1 で終える', () => {
    startHost();
    events.emit('uncaughtException', new TypeError('ログに出さない文'), 'unhandledRejection');
    expect(logs).toContain(`未処理の例外: ${PID}、unhandledRejection`);
    expect(logs.join('\n')).not.toContain('ログに出さない文');
    expect(logs.join('\n')).not.toContain('TypeError');
    expect(events.exit).toHaveBeenCalledWith(1);
  });

  it('origin が想定外の値でも、そのまま書かずに uncaughtException として残す', () => {
    startHost();
    events.emit('uncaughtException', new Error('x'), '想定外の origin');
    expect(logs).toContain(`未処理の例外: ${PID}、uncaughtException`);
  });

  it('シグナルのあと期限までに終われなければ、記録して終了コード 1 で終える', async () => {
    startHost(20);
    events.emit('SIGTERM', 'SIGTERM');
    await done;
    // cli.ts の flushStdout が戻らない場合を想定し、done の解決後も期限の予定を解除しない
    await waitFor(() => (events.exit.mock.calls.length > 0 ? true : undefined));
    expect(events.exit).toHaveBeenCalledWith(1);
    expect(logs).toContain(`シグナルのあと期限内に終われないため終了: ${PID}`);
  });

  it('シグナルを受けるまでは、期限の予定を入れない', async () => {
    startHost(20);
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(events.exit).not.toHaveBeenCalled();
  });

  it('processEvents を渡さなければ、プロセスのイベントを見ない', async () => {
    const before = process.listenerCount('uncaughtException');
    done = runNativeHost({ configDir, input: ext.hostInput, output: ext.hostOutput, log: () => undefined });
    expect(process.listenerCount('uncaughtException')).toBe(before);
    ext.end();
    await done;
  });
});

describe('未処理の例外のメッセージを log.txt と stderr に写さない', () => {
  let stderr: string[];

  /** 実際の createLogger で log.txt に書くホストを起動する。stderr への書き込みは集めるだけにする */
  function startWithFileLogger(): void {
    stderr = [];
    vi.spyOn(process.stderr, 'write').mockImplementation((chunk: string | Uint8Array) => {
      stderr.push(String(chunk));
      return true;
    });
    const logger = createLogger(configDir);
    done = runNativeHost({
      configDir,
      input: ext.hostInput,
      output: ext.hostOutput,
      log: (message, secret) => logger(message, secret),
      processEvents: events,
    });
  }

  /** 例外を流し、log.txt と stderr のどちらにも secret が無く、固定の行だけが残ったことを確かめる */
  function expectNotWritten(secret: string): void {
    events.emit('uncaughtException', new Error(`失敗: ${secret}`), 'uncaughtException');
    const text = readFileSync(join(configDir, 'log.txt'), 'utf8');
    expect(text).toContain(`未処理の例外: ${PID}、uncaughtException`);
    expect(text).not.toContain(secret);
    expect(stderr.join('')).not.toContain(secret);
    expect(events.exit).toHaveBeenCalledWith(1);
  }

  it('config を受け取る前 (今のトークンが分からず伏せ字にできない) のトークン', () => {
    startWithFileLogger();
    expectNotWritten('sample-token-before-config-0001');
  });

  it('作り直す前の古いトークン (伏せ字の対象は新しいトークンだけ)', async () => {
    startWithFileLogger();
    await configure();
    const oldToken = ext.latestStatus('listening')?.token as string;
    expect(oldToken).toBeTruthy();
    ext.send({ type: 'rotate_token', id: 'rot-1' });
    await waitFor(() => {
      const latest = ext.latestStatus('listening')?.token;
      return latest !== undefined && latest !== oldToken ? true : undefined;
    });
    expectNotWritten(oldToken);
  });

  it('Authorization の値', async () => {
    startWithFileLogger();
    await configure();
    expectNotWritten('Authorization: Bearer sample-token-header-0003');
  });

  it('ポストの本文', async () => {
    startWithFileLogger();
    await configure();
    expectNotWritten('架空の本文: @sample_user のポスト');
  });
});
