import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { matchesRuntime, service } from '../server/src/service.mjs';

const mock = vi.hoisted(() => ({
  os: 'linux',
  home: '',
  launch: vi.fn(),
}));

vi.mock('node:child_process', () => ({ spawnSync: mock.launch }));
vi.mock('node:os', async (original) => ({
  ...(await original<typeof import('node:os')>()),
  platform: () => mock.os,
  homedir: () => mock.home,
  userInfo: () => ({ uid: 501 }),
}));

let data: string;
let unit: string;

beforeEach(() => {
  mock.home = mkdtempSync(join(tmpdir(), 'postshelf-'));
  data = join(mock.home, 'sample & $(echo) 日本語');
  mock.os = 'linux';
  vi.stubEnv('XDG_CONFIG_HOME', mock.home);
  vi.stubEnv('SystemRoot', mock.home);
  mock.launch.mockReset().mockImplementation((_command, args: string[]) => {
    let stdout = '';
    if (args.includes('--property=FragmentPath')) {
      unit = join(mock.home, 'systemd', 'user', args.at(-1)!);
      stdout = unit;
    }
    if (args.includes('--property=ActiveState')) stdout = 'active';
    if (args.includes('print')) stdout = 'state = running\nsecret';
    return { status: 0, stdout, stderr: '' };
  });
});

afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(mock.home, { recursive: true, force: true });
});

it('常駐用の一式をコピーし、再登録で上書きしない', async () => {
  await service('install', data);
  const runtime = join(data, 'runtime');
  for (const file of ['cli.mjs', 'cleanup.mjs']) {
    expect(readFileSync(join(runtime, 'server', file))).toEqual(readFileSync(join('server', file)));
  }
  expect(existsSync(join(runtime, 'server', 'src', 'service.mjs'))).toBe(true);
  const access = join('src', 'shared', 'libraryAccess.ts');
  expect(readFileSync(join(runtime, access))).toEqual(readFileSync(access));
  await expect(service('install', data)).rejects.toThrow(/EEXIST/);
});

it('systemd の展開を抑え、利用者のユニットだけを操作する', async () => {
  data += '%i';
  await service('install', data);
  const content = readFileSync(unit, 'utf8');
  expect(content).toContain('$$(');
  expect(content).toContain('%%i');
  expect(content).toContain('" "serve" "');
  expect(content).toContain(process.execPath.replaceAll('\\', '\\\\'));
  await service('stop', data);
  await service('start', data);
  expect(await service('status', data)).toBe('active');
  for (const [command, args, options] of mock.launch.mock.calls) {
    expect(command).toBe('systemctl');
    expect(args[0]).toBe('--user');
    expect(options.shell).toBe(false);
  }
});

it('登録解除では定義だけを消し、保存データを残す', async () => {
  await service('install', data);
  const db = join(data, 'sample.db');
  writeFileSync(db, 'sample');
  await service('uninstall', data);
  expect(existsSync(unit)).toBe(false);
  expect(readFileSync(db, 'utf8')).toBe('sample');
  expect(await service('status', data)).toBe('not-installed');
  await service('install', data);
});

it('別の定義に差し替えられた場合は停止も削除もしない', async () => {
  await service('install', data);
  writeFileSync(unit, 'other');
  mock.launch.mockClear();
  await expect(service('uninstall', data)).rejects.toThrow(/SERVICE_DEFINITION_CHANGED/);
  expect(mock.launch).not.toHaveBeenCalled();
  expect(readFileSync(unit, 'utf8')).toBe('other');
});

it('launchd の引数は XML で個別に渡し、状態名だけを返す', async () => {
  mock.os = 'darwin';
  await service('install', data);
  const [, [action, domain, path]] = mock.launch.mock.calls[0];
  expect([action, domain]).toEqual(['bootstrap', 'gui/501']);
  const plist = readFileSync(path, 'utf8');
  expect(plist).toContain('sample &amp; $(echo)');
  expect(plist).toContain('<key>KeepAlive</key><dict><key>SuccessfulExit</key><false/></dict>');
  expect(plist).toContain('<key>ThrottleInterval</key><integer>30</integer>');
  expect(await service('status', data)).toBe('running');
  await service('stop', data);
  expect(mock.launch.mock.calls.at(-1)?.[1][0]).toBe('bootout');
});

it('Windows は固定スクリプトで本人のログオン時に限定し、既存タスクを強制更新しない', async () => {
  mock.os = 'win32';
  await service('install', data);
  const [, args, options] = mock.launch.mock.calls[0];
  const script = args.at(-1);
  expect(script).toContain('Stop timeout');
  expect(script).toContain('RestartCount = 3');
  expect(script).toContain('RestartInterval = [TimeSpan]::FromMinutes(1)');
  expect(script).toContain("MultipleInstances = 'IgnoreNew'");
  expect(script).toContain('-RunLevel Limited');
  expect(script).toContain('-AtLogOn -User $sid');
  expect(script).not.toContain('-Force');
  expect(script).not.toContain(data);
  expect(options.env.PSHELF_ARGS).toBe('"' + join(data, 'runtime', 'server', 'cli.mjs') + '" supervise "' + data + '"');
  expect(options.shell).toBe(false);
});

it('管理コマンドの失敗を呼び出し元へ伝える', async () => {
  mock.launch.mockReturnValueOnce({ status: 1, stderr: 'failed' });
  await expect(service('install', data)).rejects.toThrow('SERVICE_COMMAND_FAILED');
});

it('Windows の環境変数を含む保存先はコピー前に拒否する', async () => {
  mock.os = 'win32';
  data += '%TEMP%';
  await expect(service('install', data)).rejects.toThrow(/UNSUPPORTED_TASK_PATH/);
  expect(existsSync(data)).toBe(false);
  expect(mock.launch).not.toHaveBeenCalled();
});

it('停止に失敗した場合は再試行用の定義と実体を残す', async () => {
  await service('install', data);
  mock.launch.mockReturnValueOnce({ status: 0, stdout: unit });
  mock.launch.mockReturnValueOnce({ status: 1, stderr: 'stop failed' });
  await expect(service('uninstall', data)).rejects.toThrow('SERVICE_COMMAND_FAILED');
  expect(existsSync(unit)).toBe(true);
  expect(existsSync(join(data, 'runtime', 'service.json'))).toBe(true);
});

it('旧版の launchd 登録は旧定義と照合して解除する', async () => {
  mock.os = 'darwin';
  await service('install', data);
  const path = mock.launch.mock.calls[0][1][2];
  const marker = join(data, 'runtime', 'service.json');
  const record = JSON.parse(readFileSync(marker, 'utf8'));
  delete record.restart;
  writeFileSync(marker, JSON.stringify(record));
  await expect(service('uninstall', data)).rejects.toThrow('SERVICE_DEFINITION_CHANGED');
  const old = readFileSync(path, 'utf8').split('\n').filter(line => !/KeepAlive|ThrottleInterval/.test(line));
  writeFileSync(path, old.join('\n'));
  await service('uninstall', data);
  expect(existsSync(path)).toBe(false);
});

it('旧 Windows タスクは serve のまま解除し、常駐コードの更新漏れを検出する', async () => {
  mock.os = 'win32';
  await service('install', data);
  const marker = join(data, 'runtime', 'service.json');
  const record = JSON.parse(readFileSync(marker, 'utf8'));
  delete record.restart;
  writeFileSync(marker, JSON.stringify(record));
  expect(matchesRuntime(data)).toBe(true);
  writeFileSync(join(data, 'runtime', 'server', 'cli.mjs'), 'old');
  expect(matchesRuntime(data)).toBe(false);
  await service('uninstall', data);
  expect(mock.launch.mock.calls.at(-1)?.[2].env.PSHELF_ARGS).toContain('" serve "');
});
