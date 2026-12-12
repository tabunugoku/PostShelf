// 版: v86
// 実プロセス: シグナルを受けたホストは、拡張が stdout を読まなくなっていても、期限内に終わること。
// 以前は、接続を閉じたあとの cli.ts の flushStdout が、詰まった stdout の書き込みを待ち続けて終われなかった。
// POSIX だけで動かす: Windows ではパイプへの書き込みが同期で、詰まるとイベントループごと止まる。
// また、Windows の child.kill('SIGTERM') はシグナルを送らず、プロセスを終えるだけで、確かめたい経路を通らない。
import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { encodeFrame } from '../src/native.js';
import { SIGNAL_EXIT_DEADLINE_MS } from '../src/host.js';
import { waitFor } from './helpers.js';

const CLI_ENTRY = fileURLToPath(new URL('../src/cli.ts', import.meta.url));
const PROFILE_ID = '00000000-0000-4000-8000-000000000001';

let workDir: string;
let child: ChildProcess | undefined;

beforeEach(() => {
  workDir = mkdtempSync(join(tmpdir(), 'postshelf-mcp-signal-'));
});

afterEach(() => {
  if (child && child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
  child = undefined;
  rmSync(workDir, { recursive: true, force: true });
});

/** dist はテストの時点で無いことがあるので、cli.ts を一時ディレクトリにバンドルする */
async function bundleCli(): Promise<string> {
  const outfile = join(workDir, 'postshelf-mcp.mjs');
  await build({
    entryPoints: [CLI_ENTRY],
    bundle: true,
    platform: 'node',
    target: 'node20',
    format: 'esm',
    outfile,
    logLevel: 'silent',
  });
  return outfile;
}

describe.skipIf(process.platform === 'win32')('シグナルのあとの終了 (実プロセス)', () => {
  it('stdout が詰まっていても、SIGTERM から期限内に終わる', async () => {
    const script = await bundleCli();
    const home = join(workDir, 'home');
    mkdirSync(home);
    // 本物の ~/.postshelf-mcp に触れないよう、HOME を一時ディレクトリに向ける
    child = spawn(process.execPath, [script, '--parent-window=0'], {
      env: { ...process.env, HOME: home, USERPROFILE: home },
      stdio: ['pipe', 'pipe', 'ignore'],
    });
    const exited = new Promise<number | null>((resolve) => child?.once('exit', (code) => resolve(code)));
    // 拡張が stdout を読まなくなった状態にする。拒否される config の応答で、パイプを埋める
    child.stdout?.pause();
    // 小さい応答を大量に送ると送信待ちの件数制限に達し、拒否のログまで進まない。
    // 応答にそのまま入る requestId を使い、1 MiB の上限内でパイプより大きい応答を 1 件だけ作る。
    const frame = encodeFrame({
      type: 'config',
      requestId: 'x'.repeat(900 * 1024),
      profileId: PROFILE_ID,
      protocolVersion: 0,
      port: 17322,
      tailscale: false,
    });
    child.stdin?.write(frame);
    const logFile = join(home, '.postshelf-mcp', 'log.txt');
    // 拒否のログは stdout への書き込みを開始したあとに残る
    await waitFor(() => {
      if (!existsSync(logFile)) return undefined;
      return readFileSync(logFile, 'utf8').includes('config を拒否') || undefined;
    }, 15_000);
    const signaledAt = Date.now();
    child.kill('SIGTERM');
    const code = await exited;
    const elapsed = Date.now() - signaledAt;
    expect(elapsed).toBeLessThan(SIGNAL_EXIT_DEADLINE_MS + 3000);
    expect(code).toBe(1);
    const text = readFileSync(logFile, 'utf8');
    expect(text).toContain('シグナルを受信');
    expect(text).toContain('シグナルのあと期限内に終われないため終了');
    expect(text).toContain('終了コード 1');
  }, 40_000);
});
