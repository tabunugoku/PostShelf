// 版: v86
// config.ts: ロックは中身を書き終えてから公開し (一時ファイルは残さない)、古いロックは退避してから消すこと。
// 中身が空や壊れたままのロックは 5 秒を超えたら回収し、生きている所有者のロックは回収しないこと。
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readdirSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { loadOrCreateConfig } from '../src/config.js';

let configDir: string;

beforeEach(() => {
  configDir = mkdtempSync(join(tmpdir(), 'postshelf-mcp-reap-'));
});

afterEach(() => {
  rmSync(configDir, { recursive: true, force: true });
});

/** ロックファイルを書き、更新時刻を `secondsAgo` 秒前にする */
function writeLockAged(content: string, secondsAgo: number): void {
  const lock = join(configDir, 'config.lock');
  writeFileSync(lock, content);
  const past = new Date(Date.now() - secondsAgo * 1000);
  utimesSync(lock, past, past);
}

/** 既に終了していて、今は存在しないことが確かな pid */
function deadPid(): number {
  return spawnSync(process.execPath, ['-e', '0']).pid as number;
}

describe('古いロックの回収', () => {
  it('中身が壊れたロックでも、5 秒を超えていれば回収して設定を作れる', () => {
    writeLockAged('{ broken', 10);

    const config = loadOrCreateConfig(configDir, 500);

    expect(config.token).toMatch(/^[0-9a-f]{64}$/);
  });

  it('所有者の pid が生きているロックは、古くても回収せず、取れなければ例外にする', () => {
    writeLockAged(JSON.stringify({ pid: process.pid, ownerId: 'owner-live', createdAt: '' }), 60);

    expect(() => loadOrCreateConfig(configDir, 100)).toThrow('ロック');
    expect(readdirSync(configDir)).toContain('config.lock');
  });

  it('期限切れで pid が無いロックは回収し、退避用のファイルを残さない', () => {
    writeLockAged(JSON.stringify({ pid: deadPid(), ownerId: 'owner-dead', createdAt: '' }), 60);

    loadOrCreateConfig(configDir, 500);

    expect(readdirSync(configDir).filter((name) => name.startsWith('config.lock'))).toEqual([]);
  });
});

describe('ロックの公開', () => {
  it('作成のあとに一時ファイルを残さない', () => {
    loadOrCreateConfig(configDir, 500);

    const leftovers = readdirSync(configDir).filter((name) => name.includes('.tmp') || name.startsWith('config.lock'));
    expect(leftovers).toEqual([]);
  });
});

/** 回収の排他ファイル (config.lock.reap) を、指定の秒数前の更新時刻で書く */
function writeReapAged(secondsAgo: number): void {
  const reap = join(configDir, 'config.lock.reap');
  writeFileSync(reap, '');
  const past = new Date(Date.now() - secondsAgo * 1000);
  utimesSync(reap, past, past);
}

describe('回収の排他 (config.lock.reap)', () => {
  it('ほかの回収が進行中 (新しい reap ファイルがある) なら、古いロックを回収せず例外にする', () => {
    writeLockAged('{ broken', 10);
    writeReapAged(0);

    expect(() => loadOrCreateConfig(configDir, 100)).toThrow('ロック');
    expect(readdirSync(configDir)).toContain('config.lock');
    expect(readdirSync(configDir)).toContain('config.lock.reap');
  });

  it('10 秒を超えて残った reap ファイルは取り除き、回収を続けられる', () => {
    writeLockAged('{ broken', 10);
    writeReapAged(60);

    const config = loadOrCreateConfig(configDir, 500);

    expect(config.token).toMatch(/^[0-9a-f]{64}$/);
    expect(readdirSync(configDir).filter((name) => name.startsWith('config.lock'))).toEqual([]);
  });
});
