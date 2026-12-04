// 版: v86
// install.ts: Linux の Chrome の配置先 (CHROME_USER_DATA_DIR・CHROME_CONFIG_HOME・XDG_CONFIG_HOME) と、
// Windows の uninstall (登録の削除が失敗したらファイルに触らないこと)。
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { install, uninstall, type InstallEnv } from '../src/install.js';

let root: string;
let scriptPath: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'postshelf-mcp-xdg-'));
  scriptPath = join(root, 'bundle.mjs');
  writeFileSync(scriptPath, '// test bundle\n');
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

function envFor(overrides: Partial<InstallEnv>): InstallEnv {
  return {
    platform: 'linux',
    home: join(root, 'home'),
    localAppData: join(root, 'local'),
    execPath: '/usr/bin/node',
    scriptPath,
    runReg: async () => undefined,
    removeRegistryKey: async () => undefined,
    log: () => undefined,
    ...overrides,
  };
}

describe('Linux の Chrome 設定ディレクトリ', () => {
  it('XDG_CONFIG_HOME が設定されていれば、そこの google-chrome を使う', async () => {
    const xdg = join(root, 'xdg');
    const result = await install(envFor({ xdgConfigHome: xdg }));
    expect(result.manifestPath).toBe(join(xdg, 'google-chrome', 'NativeMessagingHosts', 'com.tabunugoku.postshelf.json'));
  });

  it('XDG_CONFIG_HOME が未設定 (空文字を含む) なら ~/.config を使う', async () => {
    const home = join(root, 'home');
    const empty = await install(envFor({ xdgConfigHome: '' }));
    expect(empty.manifestPath.startsWith(join(home, '.config', 'google-chrome'))).toBe(true);
  });

  it('XDG_CONFIG_HOME が相対パスなら無視して ~/.config を使う (XDG の仕様)', async () => {
    const home = join(root, 'home');
    const relative = await install(envFor({ xdgConfigHome: 'relative/config' }));
    expect(relative.manifestPath.startsWith(join(home, '.config', 'google-chrome'))).toBe(true);
  });

  it('CHROME_USER_DATA_DIR が絶対パスなら、そこの NativeMessagingHosts を最優先で使う', async () => {
    const userData = join(root, 'chrome-profile');
    const result = await install(envFor({ chromeUserDataDir: userData, xdgConfigHome: join(root, 'xdg') }));
    expect(result.manifestPath).toBe(join(userData, 'NativeMessagingHosts', 'com.tabunugoku.postshelf.json'));
  });

  it('CHROME_USER_DATA_DIR が相対パスなら無視し、XDG の既定に従う', async () => {
    const xdg = join(root, 'xdg');
    const result = await install(envFor({ chromeUserDataDir: 'relative/profile', xdgConfigHome: xdg }));
    expect(result.manifestPath).toBe(join(xdg, 'google-chrome', 'NativeMessagingHosts', 'com.tabunugoku.postshelf.json'));
  });
});

describe('Linux の CHROME_CONFIG_HOME の優先順', () => {
  it('CHROME_CONFIG_HOME が絶対パスなら、XDG_CONFIG_HOME より優先する', async () => {
    const chromeConfig = join(root, 'chrome-config');
    const result = await install(envFor({ chromeConfigHome: chromeConfig, xdgConfigHome: join(root, 'xdg') }));
    expect(result.manifestPath).toBe(
      join(chromeConfig, 'google-chrome', 'NativeMessagingHosts', 'com.tabunugoku.postshelf.json'),
    );
  });

  it('CHROME_CONFIG_HOME が相対パスなら無視し、XDG の既定に従う', async () => {
    const xdg = join(root, 'xdg');
    const result = await install(envFor({ chromeConfigHome: 'relative/chrome', xdgConfigHome: xdg }));
    expect(result.manifestPath).toBe(
      join(xdg, 'google-chrome', 'NativeMessagingHosts', 'com.tabunugoku.postshelf.json'),
    );
  });

  it('CHROME_USER_DATA_DIR が絶対パスなら、CHROME_CONFIG_HOME より優先する', async () => {
    const userData = join(root, 'chrome-profile');
    const chromeConfig = join(root, 'chrome-config');
    const result = await install(envFor({ chromeUserDataDir: userData, chromeConfigHome: chromeConfig }));
    expect(result.manifestPath).toBe(join(userData, 'NativeMessagingHosts', 'com.tabunugoku.postshelf.json'));
  });
});

describe('Windows の uninstall', () => {
  it('登録の削除が失敗したら、配置したファイルは消さずに例外を伝える', async () => {
    const env = envFor({ platform: 'win32', localAppData: join(root, 'local') });
    const installed = await install(env);
    const failing = { ...env, removeRegistryKey: async () => {
      throw Object.assign(new Error('レジストリの登録を消せませんでした (終了コード 5)'), { code: 5 });
    } };
    await expect(uninstall(failing)).rejects.toThrow('終了コード 5');
    expect(existsSync(installed.manifestPath)).toBe(true);
    expect(existsSync(installed.launcherPath)).toBe(true);
  });

  it('登録を消してから、配置したファイルを消す', async () => {
    const env = envFor({ platform: 'win32', localAppData: join(root, 'local') });
    const installed = await install(env);
    let removed = 0;
    await uninstall({ ...env, removeRegistryKey: async () => void removed++ });
    expect(removed).toBe(1);
    expect(existsSync(installed.manifestPath)).toBe(false);
    expect(existsSync(installed.launcherPath)).toBe(false);
  });
});

describe('POSIX の配置先がシンボリックリンクのとき', () => {
  it('~/.postshelf-mcp がリンクなら、何も配置せずに拒否する', async () => {
    const home = join(root, 'home');
    const target = join(root, 'elsewhere');
    mkdirSync(home, { recursive: true });
    mkdirSync(target);
    symlinkSync(target, join(home, '.postshelf-mcp'), 'dir');

    await expect(install(envFor({}))).rejects.toThrow('シンボリックリンク');
    expect(existsSync(join(target, 'postshelf-mcp.mjs'))).toBe(false);
  });
});

describe('POSIX の配置先の途中やファイルがシンボリックリンクのとき', () => {
  it('Chrome の NativeMessagingHosts のディレクトリがリンクなら、何も書かずに拒否する', async () => {
    const home = join(root, 'home');
    const target = join(root, 'elsewhere-hosts');
    mkdirSync(join(home, '.config', 'google-chrome'), { recursive: true });
    mkdirSync(target);
    symlinkSync(target, join(home, '.config', 'google-chrome', 'NativeMessagingHosts'), 'dir');

    await expect(install(envFor({}))).rejects.toThrow('シンボリックリンク');
    expect(readdirSync(target)).toEqual([]);
  });

  it('マニフェストのファイルがリンクなら、リンクの先を書き換えずに拒否する', async () => {
    const home = join(root, 'home');
    const hostsDir = join(home, '.config', 'google-chrome', 'NativeMessagingHosts');
    const victim = join(root, 'victim.json');
    mkdirSync(hostsDir, { recursive: true });
    writeFileSync(victim, 'keep');
    symlinkSync(victim, join(hostsDir, 'com.tabunugoku.postshelf.json'));

    await expect(install(envFor({}))).rejects.toThrow('シンボリックリンク');
    expect(readFileSync(victim, 'utf8')).toBe('keep');
  });

  it('配置が終わったあと、一時ファイル (*.tmp) を残さない', async () => {
    const home = join(root, 'home');
    const result = await install(envFor({}));

    const leftovers = [join(home, '.postshelf-mcp'), join(home, '.config', 'google-chrome', 'NativeMessagingHosts')]
      .flatMap((dir) => readdirSync(dir))
      .filter((name) => name.endsWith('.tmp'));
    expect(leftovers).toEqual([]);
    expect(existsSync(result.manifestPath)).toBe(true);
  });

  it('uninstall は、配置したランチャーがリンクなら、リンクの先を消さずに拒否する', async () => {
    const result = await install(envFor({}));
    const victim = join(root, 'victim-launcher');
    writeFileSync(victim, 'keep');
    rmSync(result.launcherPath);
    symlinkSync(victim, result.launcherPath);

    await expect(uninstall(envFor({}))).rejects.toThrow('シンボリックリンク');
    expect(readFileSync(victim, 'utf8')).toBe('keep');
    expect(existsSync(result.manifestPath)).toBe(true);
  });
});

describe('XDG_CONFIG_HOME 自体がシンボリックリンクのとき', () => {
  it('install は、XDG の親がリンクなら、リンクの先に何も書かずに拒否する', async () => {
    const xdg = join(root, 'xdg');
    const target = join(root, 'xdg-real');
    mkdirSync(target);
    symlinkSync(target, xdg, 'dir');

    await expect(install(envFor({ xdgConfigHome: xdg }))).rejects.toThrow('シンボリックリンク');
    expect(readdirSync(target)).toEqual([]);
  });

  it('uninstall は、登録のある XDG の親がリンクに替わっていたら、消さずに拒否する', async () => {
    const xdg = join(root, 'xdg');
    const real = join(root, 'xdg-real');
    const first = await install(envFor({ xdgConfigHome: xdg }));
    renameSync(xdg, real);
    symlinkSync(real, xdg, 'dir');

    await expect(uninstall(envFor({ xdgConfigHome: xdg }))).rejects.toThrow('シンボリックリンク');
    expect(existsSync(join(real, 'google-chrome', 'NativeMessagingHosts', 'com.tabunugoku.postshelf.json'))).toBe(true);
    expect(first.manifestPath.startsWith(xdg)).toBe(true);
  });
});
