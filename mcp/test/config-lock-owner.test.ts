// 版: v86
// config.ts: 設定の作成のロックは、所有者 ID を持ち、待ち時間に上限があり、他者の新しいロックを消さないこと。
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { loadOrCreateConfig } from '../src/config.js';

let configDir: string;

beforeEach(() => {
  configDir = mkdtempSync(join(tmpdir(), 'postshelf-mcp-owner-'));
});

afterEach(() => {
  rmSync(configDir, { recursive: true, force: true });
});

describe('設定のロックの所有と待ち時間', () => {
  it('他のプロセスが持つ新しいロックは消さず、待ち時間を超えたら例外にする', () => {
    const lock = join(configDir, 'config.lock');
    const otherOwner = '99999:other-owner-id';
    writeFileSync(lock, otherOwner);

    expect(() => loadOrCreateConfig(configDir, 100)).toThrow('ロックを取れませんでした');
    // 他者のロックは中身も含めてそのまま残る
    expect(readFileSync(lock, 'utf8')).toBe(otherOwner);
    expect(existsSync(join(configDir, 'config.json'))).toBe(false);
  });

  it('作成が終わったら、自分のロックを消して残さない', () => {
    loadOrCreateConfig(configDir, 100);
    expect(existsSync(join(configDir, 'config.lock'))).toBe(false);
    expect(existsSync(join(configDir, 'config.json'))).toBe(true);
  });
});
