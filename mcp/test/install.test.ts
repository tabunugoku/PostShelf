// 版: v86
// install.ts: 偽の環境 (一時ディレクトリ・reg の偽物) で、Windows・macOS・Linux の配置と登録を確かめる。
// 実際のレジストリ・ホーム・LOCALAPPDATA は触らない。
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MCP_EXTENSION_ID, MCP_HOST_NAME } from '../../src/shared/mcpprotocol.js';
import { WINDOWS_REGISTRY_KEY, install, uninstall, type InstallEnv } from '../src/install.js';

const EXPECTED_ORIGIN = `chrome-extension://${MCP_EXTENSION_ID}/`;
const FAKE_EXEC_PATH_WIN = 'C:\\Program Files\\nodejs\\node.exe';
const FAKE_EXEC_PATH_POSIX = '/usr/local/bin/node';

let root: string;
let home: string;
let localAppData: string;
let scriptPath: string;
let regCalls: string[][];
/** 登録の削除 (removeRegistryKey) を呼んだ回数 */
let removeCalls: number;

beforeEach(() => {
  removeCalls = 0;
  root = mkdtempSync(join(tmpdir(), 'postshelf-mcp-install-'));
  home = join(root, 'home');
  localAppData = join(root, 'LocalAppData');
  mkdirSync(home, { recursive: true });
  mkdirSync(localAppData, { recursive: true });
  // コピー元のバンドルの代わり (中身の一致を確かめるための印)
  scriptPath = join(root, 'bundle', 'postshelf-mcp.mjs');
  mkdirSync(join(root, 'bundle'), { recursive: true });
  writeFileSync(scriptPath, '// fake bundle\n');
  regCalls = [];
});

afterEach(() => {
  vi.restoreAllMocks();
  rmSync(root, { recursive: true, force: true });
});

function envFor(platform: NodeJS.Platform, execPath: string): InstallEnv {
  return {
    platform,
    home,
    localAppData,
    execPath,
    scriptPath,
    runReg: async (args) => {
      regCalls.push(args);
    },
    removeRegistryKey: async () => {
      removeCalls++;
    },
    log: () => undefined,
  };
}

describe('Windows', () => {
  it('LOCALAPPDATA にコピーし、起動用の .cmd と JSON を書く', async () => {
    const env = envFor('win32', FAKE_EXEC_PATH_WIN);
    const result = await install(env);

    const dir = join(localAppData, 'PostShelf', 'mcp');
    expect(result.scriptCopyPath).toBe(join(dir, 'postshelf-mcp.mjs'));
    expect(readFileSync(result.scriptCopyPath, 'utf8')).toBe('// fake bundle\n');

    const cmd = readFileSync(join(dir, 'postshelf-mcp.cmd'), 'utf8');
    expect(cmd).toContain('@echo off');
    expect(cmd).toContain(`"${FAKE_EXEC_PATH_WIN}" "%~dp0postshelf-mcp.mjs" %*`);
  });

  it('JSON は許可する拡張 ID を 1 つだけ持ち、path は .cmd を指す', async () => {
    const result = await install(envFor('win32', FAKE_EXEC_PATH_WIN));
    const manifest = JSON.parse(readFileSync(result.manifestPath, 'utf8')) as Record<string, unknown>;
    expect(manifest.name).toBe(MCP_HOST_NAME);
    expect(manifest.type).toBe('stdio');
    expect(manifest.path).toBe(result.launcherPath);
    expect(manifest.allowed_origins).toEqual([EXPECTED_ORIGIN]);
  });

  it('reg add で HKCU の登録先に JSON のパスを入れる (管理者権限は使わない)', async () => {
    const result = await install(envFor('win32', FAKE_EXEC_PATH_WIN));
    expect(regCalls).toEqual([
      ['add', WINDOWS_REGISTRY_KEY, '/ve', '/t', 'REG_SZ', '/d', result.manifestPath, '/f'],
    ]);
    expect(WINDOWS_REGISTRY_KEY.startsWith('HKCU\\')).toBe(true);
  });

  it('消す: 登録の削除を 1 回呼び、配置したファイルを消し、設定は残す', async () => {
    await install(envFor('win32', FAKE_EXEC_PATH_WIN));
    const configFile = join(home, '.postshelf-mcp', 'config.json');
    mkdirSync(join(home, '.postshelf-mcp'), { recursive: true });
    writeFileSync(configFile, '{}');

    regCalls = [];
    await uninstall(envFor('win32', FAKE_EXEC_PATH_WIN));

    // 登録の有無は PowerShell の終了コードで判定するので、reg.exe は使わない
    expect(removeCalls).toBe(1);
    expect(regCalls).toEqual([]);
    expect(existsSync(join(localAppData, 'PostShelf', 'mcp', 'postshelf-mcp.cmd'))).toBe(false);
    expect(existsSync(configFile)).toBe(true);
  });

  it('.cmd に埋めるパスに " や % があれば拒否する', async () => {
    await expect(install(envFor('win32', 'C:\\bad"path\\node.exe'))).rejects.toThrow('書けないパス');
  });
});

describe('macOS', () => {
  it('~/.postshelf-mcp にコピーし、Application Support の JSON を書く', async () => {
    const result = await install(envFor('darwin', FAKE_EXEC_PATH_POSIX));
    expect(result.manifestPath).toBe(
      join(home, 'Library', 'Application Support', 'Google', 'Chrome', 'NativeMessagingHosts', `${MCP_HOST_NAME}.json`),
    );
    expect(readFileSync(join(home, '.postshelf-mcp', 'postshelf-mcp.mjs'), 'utf8')).toBe('// fake bundle\n');
  });

  it('起動用のスクリプトは Node の絶対パスで起動する', async () => {
    const result = await install(envFor('darwin', FAKE_EXEC_PATH_POSIX));
    const launcher = readFileSync(result.launcherPath, 'utf8');
    expect(launcher.startsWith('#!/bin/sh')).toBe(true);
    expect(launcher).toContain(`exec '${FAKE_EXEC_PATH_POSIX}'`);
    expect(launcher).toContain('"$@"');
  });

  it('reg は呼ばない', async () => {
    await install(envFor('darwin', FAKE_EXEC_PATH_POSIX));
    expect(regCalls).toEqual([]);
  });

  it('allowed_origins は固定の拡張 ID だけ', async () => {
    const result = await install(envFor('darwin', FAKE_EXEC_PATH_POSIX));
    const manifest = JSON.parse(readFileSync(result.manifestPath, 'utf8')) as { allowed_origins: string[] };
    expect(manifest.allowed_origins).toEqual([EXPECTED_ORIGIN]);
  });
});

describe('Linux', () => {
  it('~/.config/google-chrome/NativeMessagingHosts に JSON を書く', async () => {
    const result = await install(envFor('linux', FAKE_EXEC_PATH_POSIX));
    expect(result.manifestPath).toBe(
      join(home, '.config', 'google-chrome', 'NativeMessagingHosts', `${MCP_HOST_NAME}.json`),
    );
    expect(existsSync(result.manifestPath)).toBe(true);
  });

  it('消す: JSON と配置したファイルを消し、設定は残す', async () => {
    const result = await install(envFor('linux', FAKE_EXEC_PATH_POSIX));
    const configFile = join(home, '.postshelf-mcp', 'config.json');
    writeFileSync(configFile, '{}');

    await uninstall(envFor('linux', FAKE_EXEC_PATH_POSIX));

    expect(existsSync(result.manifestPath)).toBe(false);
    expect(existsSync(result.launcherPath)).toBe(false);
    expect(existsSync(configFile)).toBe(true);
    expect(regCalls).toEqual([]);
  });

  it('対応していない OS は拒否する', async () => {
    await expect(install(envFor('freebsd', FAKE_EXEC_PATH_POSIX))).rejects.toThrow('対応していません');
  });
});

describe('Windows の強化', () => {
  it('起動用の .cmd は遅延展開を無効にする (! を含むパスでも安全)', async () => {
    const execPath = 'C:\\Tools!\\node.exe';
    const result = await install(envFor('win32', execPath));
    const cmd = readFileSync(result.launcherPath, 'utf8');
    expect(cmd).toContain('setlocal DisableDelayedExpansion');
    expect(cmd).toContain(`"${execPath}"`);
  });

  it('起動用の .cmd は UTF-8 のコードページに切り替え、BOM なしで書く', async () => {
    const result = await install(envFor('win32', FAKE_EXEC_PATH_WIN));
    const raw = readFileSync(result.launcherPath);
    const cmd = raw.toString('utf8');
    expect(raw.subarray(0, 3).equals(Buffer.from([0xef, 0xbb, 0xbf]))).toBe(false);
    expect(cmd.startsWith('@echo off')).toBe(true);
    expect(cmd).toContain('chcp 65001 >nul');
  });

  it('登録の削除が失敗したら、ファイルには触らず例外を伝える', async () => {
    const installed = await install(envFor('win32', FAKE_EXEC_PATH_WIN));
    const env = envFor('win32', FAKE_EXEC_PATH_WIN);
    env.removeRegistryKey = async () => {
      throw Object.assign(new Error('レジストリの登録を消せませんでした (終了コード 1)'), { code: 1 });
    };
    await expect(uninstall(env)).rejects.toThrow('終了コード 1');
    expect(existsSync(installed.manifestPath)).toBe(true);
  });
});
