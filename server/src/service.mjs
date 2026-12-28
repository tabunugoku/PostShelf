import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import {
  copyFileSync, cpSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, unlinkSync, writeFileSync,
} from 'node:fs';
import { homedir, platform, userInfo } from 'node:os';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const source = fileURLToPath(new URL('../', import.meta.url));

/** 常駐サービスの導入先と配布 ZIP に同じ共有モジュールを収める。 */
export const sharedLibraryFiles = [
  'library.ts', 'libraryAccess.ts', 'libraryModels.ts', 'libraryFill.ts', 'mcpSearch.ts', 'folderRules.ts',
  'segments.ts', 'media.ts', 'avatar.ts',
];

// 配布版と候補版の版番号が同じでも、旧常駐コードを検出する。
/** 実行用コピーを現在の CLI 一式と比較する。未導入なら null を返す。 */
export function matchesRuntime(data) {
  const runtime = join(data, 'runtime');
  try {
    const files = [
      'server/cli.mjs', 'server/cleanup.mjs',
      ...readdirSync(join(source, 'src')).map(name => join('server', 'src', name)),
      ...sharedLibraryFiles.map(name => join('src', 'shared', name)),
    ];
    return files.every(file => readFileSync(join(source, '..', file)).equals(readFileSync(join(runtime, file))));
  } catch {
    return existsSync(join(runtime, 'service.json')) ? false : null;
  }
}

function run(command, args, env = process.env, allowed = []) {
  const result = spawnSync(command, args, { shell: false, encoding: 'utf8', env, windowsHide: true });
  if (result.error) throw result.error;
  if (result.status !== 0 && !allowed.includes(result.status)) {
    throw new Error('SERVICE_COMMAND_FAILED');
  }
  return result.stdout.trim();
}

function unitArgument(value) {
  // systemd は引用符の中でも指定子と環境変数を展開する。
  return '"' + value.replace(/[\\"]/g, '\\$&').replace(/[%$]/g, (char) => char + char) + '"';
}

function xml(value) {
  return value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
}

function definition(path, content, action) {
  if (action === 'install') {
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    writeFileSync(path, content, { flag: 'wx', mode: 0o600 });
  } else if (readFileSync(path, 'utf8') !== content) {
    throw new Error('SERVICE_DEFINITION_CHANGED');
  }
}

function linux(action, name, argv) {
  const folder = process.env.XDG_CONFIG_HOME || join(homedir(), '.config');
  if (!isAbsolute(folder)) throw new Error('INVALID_XDG_CONFIG_HOME');
  const unit = name + '.service';
  const path = join(folder, 'systemd', 'user', unit);
  const content = [
    '[Unit]',
    'Description=PostShelf Server',
    '[Service]',
    'ExecStart=' + argv.map(unitArgument).join(' '),
    'Restart=on-failure',
    '[Install]',
    'WantedBy=default.target',
    '',
  ].join('\n');
  definition(path, content, action);
  const ctl = (...args) => run('systemctl', ['--user', ...args]);
  if (action === 'install') ctl('daemon-reload');
  // 同名の上位設定がある場合、そのユニットは操作しない。
  if (ctl('show', '--property=FragmentPath', '--value', unit) !== path) {
    throw new Error('UNEXPECTED_SYSTEMD_UNIT_PATH');
  }
  if (action === 'status') return ctl('show', '--property=ActiveState', '--value', unit);
  if (action === 'install') return ctl('enable', '--now', unit);
  if (action !== 'uninstall') return ctl(action, unit);
  ctl('disable', '--now', unit);
  unlinkSync(path);
  return ctl('daemon-reload');
}

function mac(action, name, argv, restart) {
  const path = join(homedir(), 'Library', 'LaunchAgents', name + '.plist');
  const content = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<plist version="1.0"><dict>',
    '<key>Label</key><string>' + name + '</string>',
    '<key>ProgramArguments</key><array>',
    ...argv.map((arg) => '<string>' + xml(arg) + '</string>'),
    '</array><key>RunAtLoad</key><true/>',
    // 従来の定義とはバイト単位で照合するため、旧登録の操作時には追加しない。
    ...(restart ? [
      '<key>KeepAlive</key><dict><key>SuccessfulExit</key><false/></dict>',
      '<key>ThrottleInterval</key><integer>30</integer>',
    ] : []),
    '</dict></plist>',
    '',
  ].join('\n');
  definition(path, content, action);
  const domain = 'gui/' + userInfo().uid;
  const target = domain + '/' + name;
  if (action === 'install') return run('/bin/launchctl', ['bootstrap', domain, path]);
  // 未登録 (ESRCH) の場合だけ停止済みと扱う。環境変数を含む print の全文は返さない。
  const info = run('/bin/launchctl', ['print', target], process.env, [3, 113]);
  const state = info.match(/^\s*state = (.+)$/m)?.[1] || 'stopped';
  if (action === 'status') return state;
  if (action === 'start') {
    if (!info) return run('/bin/launchctl', ['bootstrap', domain, path]);
    if (state !== 'running') return run('/bin/launchctl', ['kickstart', target]);
    return;
  }
  if (info) run('/bin/launchctl', ['bootout', target]);
  if (action === 'uninstall') unlinkSync(path);
}

// 値は環境変数で渡し、PowerShell のプログラムには埋め込まない。
const taskScript = String.raw`
$ErrorActionPreference = 'Stop'
$name = $env:PSHELF_NAME
$sid = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
if ($env:PSHELF_ACTION -eq 'install') {
  $exec = New-ScheduledTaskAction -Execute $env:PSHELF_NODE -Argument $env:PSHELF_ARGS
  $trigger = New-ScheduledTaskTrigger -AtLogOn -User $sid
  $owner = New-ScheduledTaskPrincipal -UserId $sid -LogonType Interactive -RunLevel Limited
  $options = @{
    ExecutionTimeLimit = [TimeSpan]::Zero
    RestartCount = 3
    RestartInterval = [TimeSpan]::FromMinutes(1)
    MultipleInstances = 'IgnoreNew'
    AllowStartIfOnBatteries = $true
    DontStopIfGoingOnBatteries = $true
  }
  $settings = New-ScheduledTaskSettingsSet @options
  $task = New-ScheduledTask -Action $exec -Trigger $trigger -Principal $owner -Settings $settings -Description $name
  Register-ScheduledTask -TaskName $name -TaskPath '\' -InputObject $task | Out-Null
}
$task = Get-ScheduledTask -TaskName $name -TaskPath '\'
if ($task.Description -cne $name -or $task.Actions.Count -ne 1 -or
    $task.Actions[0].Execute -cne $env:PSHELF_NODE -or $task.Actions[0].Arguments -cne $env:PSHELF_ARGS) {
  throw 'Unexpected task'
}
switch ($env:PSHELF_ACTION) {
  'status' { $task.State.ToString() }
  'install' { $task | Start-ScheduledTask }
  'start' { $task | Start-ScheduledTask }
  'stop' { $task | Stop-ScheduledTask }
  'uninstall' {
    $task | Stop-ScheduledTask
    $deadline = [DateTime]::UtcNow.AddSeconds(10)
    do {
      $task = Get-ScheduledTask -TaskName $name -TaskPath '\'
      if ($task.State -notin @('Running', 'Queued')) { break }
      if ([DateTime]::UtcNow -ge $deadline) { throw 'Stop timeout' }
      Start-Sleep -Milliseconds 200
    } while ($true)
    $task | Unregister-ScheduledTask -Confirm:$false
  }
}
`;

function windows(action, name, [node, cli, , data], restart) {
  const shell = join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  return run(shell, ['-NoProfile', '-NonInteractive', '-Command', taskScript], {
    ...process.env,
    PSHELF_NAME: name,
    PSHELF_ACTION: action,
    PSHELF_NODE: node,
    PSHELF_ARGS: '"' + cli + (restart ? '" supervise "' : '" serve "') + data + '"',
  });
}

/** 利用者ごとの常駐登録を管理し、状態確認時は OS の状態名を返す。 */
export async function service(action, dataDir) {
  if (!['install', 'start', 'stop', 'status', 'uninstall'].includes(action)) {
    throw new Error('UNKNOWN_SERVICE_ACTION');
  }
  const os = platform();
  const manage = { linux, darwin: mac, win32: windows }[os];
  if (!manage) throw new Error('UNSUPPORTED_PLATFORM');
  const data = resolve(dataDir);
  const runtime = join(data, 'runtime');
  const marker = join(runtime, 'service.json');
  let record;
  if (action === 'install') {
    record = { layout: 2, restart: true, os, data, node: process.execPath, id: randomUUID() };
  } else {
    try {
      record = JSON.parse(readFileSync(marker, 'utf8'));
    } catch (error) {
      if (action === 'status' && error.code === 'ENOENT') return 'not-installed';
      throw error;
    }
  }
  if (
    record.os !== os ||
    record.data !== data ||
    !/^[a-f0-9-]{36}$/.test(record.id) ||
    !isAbsolute(record.node) ||
    /[\x00-\x1f]/.test(record.node + data)
  ) {
    throw new Error('INVALID_SERVICE_CONFIGURATION');
  }
  // タスクの環境変数展開と Windows の引用符の解釈を避ける。
  if (os === 'win32' && (/[%"]/.test(record.node + data) || data.endsWith('\\'))) {
    throw new Error('UNSUPPORTED_TASK_PATH');
  }
  const name = 'com.tabunugoku.postshelf.server.' + record.id;
  // 旧版の登録を解除できるよう、従来の平坦な配置も読み取る。
  const app = action === 'install' || record.layout === 2 ? join(runtime, 'server') : runtime;
  const argv = [record.node, join(app, 'cli.mjs'), 'serve', data];
  if (action === 'install') {
    mkdirSync(data, { recursive: true, mode: 0o700 });
    mkdirSync(runtime, { mode: 0o700 });
    mkdirSync(app, { mode: 0o700 });
    const shared = join(runtime, 'src', 'shared');
    mkdirSync(shared, { recursive: true, mode: 0o700 });
    for (const file of sharedLibraryFiles) {
      copyFileSync(join(source, '..', 'src', 'shared', file), join(shared, file));
    }
    const docs = join(runtime, 'docs');
    mkdirSync(docs, { mode: 0o700 });
    for (const lang of ['ja', 'en']) {
      const guide = 'SERVER_OPERATIONS.' + lang + '.md';
      copyFileSync(join(source, '..', 'docs', guide), join(docs, guide));
    }
    for (const file of ['cli.mjs', 'cleanup.mjs']) {
      copyFileSync(join(source, file), join(app, file));
    }
    cpSync(join(source, 'src'), join(app, 'src'), { recursive: true, dereference: true });
    writeFileSync(marker, JSON.stringify(record), { flag: 'wx', mode: 0o600 });
  }
  const result = manage(action, name, argv, record.restart === true);
  if (action === 'uninstall') {
    // 利用者が追加したファイルも消さず、次回の導入先を空ける。
    renameSync(runtime, join(data, 'runtime-' + record.id));
  }
  return action === 'status' ? result : action;
}
