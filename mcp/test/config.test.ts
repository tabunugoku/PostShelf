// 版: v86
// config.ts: トークンと実行時情報 (runtime-<pid>.json) の分離、原子的な書き込みと一時ファイルの掃除、
// POSIX の権限、シンボリックリンクの拒否、ログのトークン伏せ字。
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  configFilePath,
  createLogger,
  generateToken,
  isValidToken,
  listRuntimes,
  loadOrCreateConfig,
  readConfig,
  readRuntime,
  removeRuntime,
  rotateToken,
  runtimeFilePath,
  writeRuntime,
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

  it('初回は作って保存し、2 回目は同じ値を読む', () => {
    const first = loadOrCreateConfig(dir);
    const second = loadOrCreateConfig(dir);
    expect(second.token).toBe(first.token);
    expect(existsSync(configFilePath(dir))).toBe(true);
  });

  it('形式の合わないトークンは不正として作り直す', () => {
    writeFileSync(configFilePath(dir), JSON.stringify({ token: 'NOT-A-VALID-TOKEN', createdAt: '' }));
    expect(readConfig(dir)).toBeUndefined();
    expect(loadOrCreateConfig(dir).token).toMatch(/^[0-9a-f]{64}$/);
  });

  it('不正なファイルを読んでも例外にせず、保存されていた値を表に出さない', () => {
    const bogus = 'bogus-secret-value-should-not-leak';
    writeFileSync(configFilePath(dir), JSON.stringify({ token: bogus }));
    expect(() => readConfig(dir)).not.toThrow();
    expect(readConfig(dir)).toBeUndefined();
  });

  it('作り直すと、旧トークンは残らない', () => {
    const before = loadOrCreateConfig(dir);
    const after = rotateToken(dir);
    expect(after.token).not.toBe(before.token);
    expect(loadOrCreateConfig(dir).token).toBe(after.token);
  });

  it('POSIX では config.json を 0600 にする', () => {
    if (process.platform === 'win32') return;
    loadOrCreateConfig(dir);
    expect(statSync(configFilePath(dir)).mode & 0o777).toBe(0o600);
  });

  it('POSIX で緩い権限のファイルは、読むときに締め直す', () => {
    if (process.platform === 'win32') return;
    loadOrCreateConfig(dir);
    chmodSync(configFilePath(dir), 0o644);
    expect(readConfig(dir)).toBeDefined();
    expect(statSync(configFilePath(dir)).mode & 0o077).toBe(0);
  });
});

describe('トークンと実行時情報の分離', () => {
  const runtime = { port: 17322, pid: process.pid, startedAt: '2026-12-03T00:00:00.000Z', instanceId: 'inst-test-1' };

  it('ポートの保存はトークンに触れない', () => {
    const before = loadOrCreateConfig(dir);
    writeRuntime(dir, runtime);
    expect(readConfig(dir)?.token).toBe(before.token);
    expect(readRuntime(dir, process.pid)).toEqual(runtime);
  });

  it('トークンの作り直しはポートの情報を壊さない', () => {
    writeRuntime(dir, runtime);
    const rotated = rotateToken(dir);
    expect(readConfig(dir)?.token).toBe(rotated.token);
    expect(readRuntime(dir, process.pid)).toEqual(runtime);
  });

  it('config.json にポートは書かない', () => {
    loadOrCreateConfig(dir);
    expect(readFileSync(configFilePath(dir), 'utf8')).not.toContain('port');
  });

  it('pid の合わない・範囲外のポートの runtime ファイルは読まない', () => {
    writeFileSync(runtimeFilePath(dir, process.pid), JSON.stringify({ port: 17322, pid: -1 }));
    expect(readRuntime(dir, process.pid)).toBeUndefined();
    writeFileSync(runtimeFilePath(dir, process.pid), JSON.stringify({ port: 80, pid: process.pid }));
    expect(readRuntime(dir, process.pid)).toBeUndefined();
  });

  it('自分の pid の runtime ファイルだけを消す (他のホストのファイルには触らない)', () => {
    writeRuntime(dir, { ...runtime, pid: 999999 });
    removeRuntime(dir, process.pid);
    expect(readRuntime(dir, 999999)?.pid).toBe(999999);
    removeRuntime(dir, 999999);
    expect(existsSync(runtimeFilePath(dir, 999999))).toBe(false);
  });

  it('プロセスごとのファイルは互いに上書きしない', () => {
    writeRuntime(dir, { ...runtime, pid: 111111, port: 17322 });
    writeRuntime(dir, { ...runtime, pid: 222222, port: 17400 });
    expect(listRuntimes(dir).map((info) => info.pid).sort()).toEqual([111111, 222222]);
  });

  it('listRuntimes は壊れたファイルを飛ばし、無いフォルダでも例外にしない', () => {
    writeRuntime(dir, { ...runtime, pid: 111111 });
    writeFileSync(join(dir, 'runtime-333333.json'), '{ broken');
    expect(listRuntimes(dir).map((info) => info.pid)).toEqual([111111]);
    expect(listRuntimes(join(dir, 'missing'))).toEqual([]);
  });
});

describe('シンボリックリンクの拒否', () => {
  it('config.json がシンボリックリンクなら読まない (POSIX)', () => {
    if (process.platform === 'win32') return;
    // 有効な形のトークンを持つファイルでも、リンクを経由すれば読まない
    const real = join(dir, 'real.json');
    writeFileSync(real, JSON.stringify({ token: generateToken(), createdAt: '' }));
    symlinkSync(real, configFilePath(dir));
    expect(readConfig(dir)).toBeUndefined();
  });

  it('log.txt がシンボリックリンクなら、リンク先に書かない (POSIX)', () => {
    if (process.platform === 'win32') return;
    const victim = join(dir, 'victim.txt');
    writeFileSync(victim, 'keep');
    symlinkSync(victim, join(dir, 'log.txt'));
    vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    createLogger(dir)('テスト');
    expect(readFileSync(victim, 'utf8')).toBe('keep');
  });
});

describe('原子的な書き込み', () => {
  it('書き込みに失敗したら、一時ファイルを残さない', () => {
    // 置き換え先をディレクトリにして、rename を失敗させる
    mkdirSync(configFilePath(dir));
    expect(() => rotateToken(dir)).toThrow();
    const leftovers = readdirSync(dir).filter((name) => name.endsWith('.tmp'));
    expect(leftovers).toEqual([]);
  });

  it('シンボリックリンクの設定ディレクトリは使わない (POSIX)', () => {
    if (process.platform === 'win32') return;
    const target = join(dir, 'real');
    mkdirSync(target);
    const link = join(dir, 'link');
    symlinkSync(target, link);
    expect(() => loadOrCreateConfig(link)).toThrow('シンボリックリンク');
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
