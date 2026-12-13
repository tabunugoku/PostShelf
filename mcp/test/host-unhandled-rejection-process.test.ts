// 版: v86
// 実プロセス: 未処理の拒否で、拒否の理由 (トークンや本文が入りうる) を stderr と log.txt に出さず、終了コード 1 で終わること。
// NODE_OPTIONS の --unhandled-rejections=warn-with-error-code では uncaughtException に変わらないため、
// host.ts が unhandledRejection を直接受けていないと、Node が理由を stderr に出す。
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';

const SRC_DIR = fileURLToPath(new URL('../src/', import.meta.url));
const SECRET = 'Authorization: Bearer sample-token-rejection-0004';

let bundleDir: string;
let scriptPath: string;
let workDir: string;

beforeAll(async () => {
  bundleDir = mkdtempSync(join(tmpdir(), 'postshelf-mcp-rejection-bundle-'));
  scriptPath = await bundleFixture(bundleDir);
}, 30_000);

afterAll(() => {
  rmSync(bundleDir, { recursive: true, force: true });
});

beforeEach(() => {
  workDir = mkdtempSync(join(tmpdir(), 'postshelf-mcp-rejection-'));
});

afterEach(() => {
  rmSync(workDir, { recursive: true, force: true });
});

/** 実際の process と createLogger でホストを動かし、処理しない拒否を 1 つ作るスクリプトをバンドルする */
async function bundleFixture(dir: string): Promise<string> {
  const outfile = join(dir, 'fixture.mjs');
  const contents = [
    "import { PassThrough } from 'node:stream';",
    "import { createLogger } from './config.js';",
    "import { runNativeHost } from './host.js';",
    'const configDir = process.env.FIXTURE_CONFIG_DIR;',
    'const logger = createLogger(configDir);',
    'void runNativeHost({',
    '  configDir,',
    '  input: new PassThrough(),',
    '  output: new PassThrough(),',
    '  log: (message, secret) => logger(message, secret),',
    '  processEvents: process,',
    '});',
    // 入力を開いたままにして、ホストが動いている間に拒否を起こす
    `setTimeout(() => { Promise.reject(new Error(${JSON.stringify(SECRET)})); }, 10);`,
  ].join('\n');
  await build({
    stdin: { contents, resolveDir: SRC_DIR, loader: 'ts', sourcefile: 'fixture.ts' },
    bundle: true,
    platform: 'node',
    target: 'node20',
    format: 'esm',
    outfile,
    logLevel: 'silent',
  });
  return outfile;
}

describe('未処理の拒否 (実プロセス)', () => {
  it.each(['warn-with-error-code', 'throw', 'strict', 'warn', 'none'])(
    '--unhandled-rejections=%s でも、理由を出さずに終了コード 1 で終わる',
    async (mode) => {
      const configDir = join(workDir, 'config');
      const result = spawnSync(process.execPath, [scriptPath], {
        env: { ...process.env, NODE_OPTIONS: `--unhandled-rejections=${mode}`, FIXTURE_CONFIG_DIR: configDir },
        encoding: 'utf8',
        timeout: 15_000,
      });
      expect(result.status).toBe(1);
      expect(result.stderr).not.toContain('sample-token-rejection');
      expect(result.stderr).not.toContain('Error');
      const logText = readFileSync(join(configDir, 'log.txt'), 'utf8');
      expect(logText).toContain('未処理の例外: pid ');
      expect(logText).not.toContain('sample-token-rejection');
    },
    30_000,
  );
});
