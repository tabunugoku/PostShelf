import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';

function fixture(cleanup: (fn: () => void) => void) {
  const dir = mkdtempSync(join(tmpdir(), 'sample-private-'));
  cleanup(() => rmSync(dir, { recursive: true, force: true }));
  const cli = (action: string, ...args: string[]) => execFileSync(process.execPath,
    ['server/cli.mjs', action, dir, ...args], { encoding: 'utf8', stdio: 'pipe' });
  return { dir, cli };
}

it('診断には端末名、登録情報、接続先、退避の詳細を含めず、台帳を作成しない', ({ onTestFinished }) => {
  const { dir, cli } = fixture(onTestFinished);
  cli('init', '17323', 'https://sample.private.ts.net');
  writeFileSync(join(dir, 'backup.json'), JSON.stringify({ enabled: true, alert: 'SAMPLE_SECRET' }));
  const report = cli('diagnose');
  expect(JSON.parse(report)).toEqual({
    version: expect.stringMatching(/^\d+\./), platform: process.platform, node: process.versions.node,
    configuration: 'serve', runtimeMatches: null, service: 'not-installed', database: 'ok', backupWarning: true,
  });
  expect(report).not.toMatch(/sample|secret|token|https/i);
  expect(existsSync(join(dir, 'devices.sqlite'))).toBe(false);
});

it('壊れた設定や DB の例外から本文やトークンを転記しない', ({ onTestFinished }) => {
  const { dir, cli } = fixture(onTestFinished);
  writeFileSync(join(dir, 'server.json'), 'sample-secret-token');
  writeFileSync(join(dir, 'library.sqlite'), 'sample-private-post');
  const report = cli('diagnose');
  expect(report).not.toMatch(/sample|private|token/i);
  expect(JSON.parse(report)).toMatchObject({ configuration: 'invalid', database: 'unavailable' });
});
