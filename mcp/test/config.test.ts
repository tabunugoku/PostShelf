// 版: v86
// config.ts: トークンの生成・読込・作り直し、POSIX の権限、ログのトークン伏せ字。
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  configFilePath,
  createLogger,
  generateToken,
  isValidToken,
  loadOrCreateConfig,
  readConfig,
  rotateToken,
  savePort,
} from '../src/config.js';

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'postshelf-mcp-config-'));
});

afterEach(() => {
  vi.restoreAllMocks();
  rmSync(dir, { recursive: true, force: true });
});

describe('トークン', () => {
  it('生成したトークンは 16 進 64 文字で、毎回違う', () => {
    const a = generateToken();
    const b = generateToken();
    expect(a).toMatch(/^[0-9a-f]{64}$/);
    expect(a).not.toBe(b);
    expect(isValidToken(a)).toBe(true);
  });

  it('形式の合わないトークンは不正として作り直す', () => {
    writeFileSync(configFilePath(dir), JSON.stringify({ token: 'NOT-A-VALID-TOKEN', createdAt: '' }));
    expect(readConfig(dir)).toBeUndefined();
    const repaired = loadOrCreateConfig(dir);
    expect(repaired.token).toMatch(/^[0-9a-f]{64}$/);
  });

  it('不正なファイルのエラーに、保存されていた値を含めない', () => {
    const bogus = 'bogus-secret-value-should-not-leak';
    writeFileSync(configFilePath(dir), JSON.stringify({ token: bogus }));
    expect(() => readConfig(dir)).not.toThrow();
    expect(readConfig(dir)).toBeUndefined();
  });

  it('ポートの保存は、ディスク上の新しいトークンを古い値で戻さない', () => {
    const before = loadOrCreateConfig(dir);
    const otherWriter = rotateToken(dir, 17322); // 別の経路で作り直された
    expect(otherWriter.token).not.toBe(before.token);
    const saved = savePort(dir, 17400);
    expect(saved.token).toBe(otherWriter.token);
    expect(readConfig(dir)?.token).toBe(otherWriter.token);
    expect(readConfig(dir)?.port).toBe(17400);
  });

  it('初回は作って保存し、2 回目は同じ値を読む', () => {
    const first = loadOrCreateConfig(dir);
    const second = loadOrCreateConfig(dir);
    expect(second.token).toBe(first.token);
    expect(existsSync(configFilePath(dir))).toBe(true);
  });

  it('作り直すと、旧トークンは残らない', () => {
    const before = loadOrCreateConfig(dir);
    const after = rotateToken(dir, 17322);
    expect(after.token).not.toBe(before.token);
    expect(loadOrCreateConfig(dir).token).toBe(after.token);
    expect(after.port).toBe(17322);
  });

  it('POSIX では config.json を 0600 にする', () => {
    if (process.platform === 'win32') return;
    loadOrCreateConfig(dir);
    expect(statSync(configFilePath(dir)).mode & 0o777).toBe(0o600);
  });
});

describe('ログ', () => {
  it('トークンを書く前に伏せ字にし、log.txt にも残さない', () => {
    const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    const token = 'SECRET-TOKEN-VALUE-FOR-TEST-0123456789abcdefgh';
    const log = createLogger(dir);

    log(`トークン: ${token}`, token);

    const written = stderr.mock.calls.map((call) => String(call[0])).join('');
    expect(written).toContain('[REDACTED]');
    expect(written).not.toContain(token);
    expect(readFileSync(join(dir, 'log.txt'), 'utf8')).not.toContain(token);
  });

  it('stdout には書かない', () => {
    const stdout = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    createLogger(dir)('テスト');
    expect(stdout).not.toHaveBeenCalled();
  });
});
