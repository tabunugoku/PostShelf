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
/** stdout のパイプと、親の読み取りのバッファを確実に超えるだけの応答を出させる数 */
const REJECTED_CONFIGS = 4000;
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

/** log.txt の中で、行の頭が prefix の行の数 */
function countLines(logFile: string, prefix: string): number {
  if (!existsSync(logFile)) return 0;
  return readFileSync(logFile, 'utf8')
    .split('\n')
    .filter((line) => line.includes(` ${prefix}`)).length;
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
    const frames = [];
    for (let i = 0; i < REJECTED_CONFIGS; i++) {
      frames.push(
        encodeFrame({
          type: 'config',
          requestId: `cfg-${i}`,
          profileId: PROFILE_ID,
          protocolVersion: 0,
          port: 17322,
          tailscale: false,
        }),
      );
    }
    child.stdin?.write(Buffer.concat(frames));
    const logFile = join(home, '.postshelf-mcp', 'log.txt');
    // すべての config を処理し終えた (応答が stdout に積まれた) のを、ログの拒否の行で待つ
    await waitFor(() => (countLines(logFile, 'config を拒否') >= REJECTED_CONFIGS ? true : undefined), 15_000);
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
