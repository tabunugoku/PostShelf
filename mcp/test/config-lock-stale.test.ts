// 版: v86
// config.ts: 設定の作成・書き込みは排他ロック (config.lock) で行い、期限切れで所有プロセスが存在しないロックだけを取り除くこと。
// 有効な設定がある場合は、ロックの有無にかかわらず上書きしないこと。
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { isValidToken, loadOrCreateConfig } from '../src/config.js';

const VALID_TOKEN = 'd'.repeat(64);

let configDir: string;

beforeEach(() => {
  configDir = mkdtempSync(join(tmpdir(), 'postshelf-mcp-lock-'));
});

afterEach(() => {
  rmSync(configDir, { recursive: true, force: true });
});

/** もう終了したプロセスの pid (存在しない pid として使う) */
function deadPid(): number {
  return spawnSync(process.execPath, ['-e', '0']).pid as number;
}

function writeOldLock(content: string): string {
  const lock = join(configDir, 'config.lock');
  writeFileSync(lock, content);
  const old = new Date(Date.now() - 60_000);
  utimesSync(lock, old, old);
  return lock;
}

describe('設定の作成と排他ロック', () => {
  it('期限切れで所有プロセスが存在しないロックは取り除き、設定を作る', () => {
    const lock = writeOldLock(JSON.stringify({ pid: deadPid(), ownerId: 'gone', createdAt: '' }));

    const config = loadOrCreateConfig(configDir, 100);

    expect(isValidToken(config.token)).toBe(true);
    expect(existsSync(lock)).toBe(false);
  });

  it('期限切れでも所有プロセスが生きていれば、ロックは消さない', () => {
    const lock = writeOldLock(JSON.stringify({ pid: process.pid, ownerId: 'alive', createdAt: '' }));

    expect(() => loadOrCreateConfig(configDir, 100)).toThrow('ロックを取れませんでした');
    expect(existsSync(lock)).toBe(true);
  });

  it('有効な設定があれば、ロックが残っていても上書きせず、そのまま返す', () => {
    writeFileSync(join(configDir, 'config.json'), JSON.stringify({ token: VALID_TOKEN, createdAt: '' }));
    writeFileSync(join(configDir, 'config.lock'), '');

    const config = loadOrCreateConfig(configDir);

    expect(config.token).toBe(VALID_TOKEN);
  });
});
