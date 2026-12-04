import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import {
  chmodSync,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  rmSync,
  writeFileSync,
  readdirSync,
  renameSync,
  rmdirSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, parse, resolve, sep } from 'node:path';
import { MCP_EXTENSION_ID, MCP_HOST_NAME } from '../../src/shared/mcpprotocol.js';

/** 登録に使う環境。テストでは実際のホーム・レジストリを使わず、差し替えて確かめる */
export interface InstallEnv {
  platform: NodeJS.Platform;
  /** ユーザーのホーム (POSIX の登録先と ~/.postshelf-mcp の基準) */
  home: string;
  /** Windows の %LOCALAPPDATA% */
  localAppData: string;
  /** Linux の XDG_CONFIG_HOME (未設定なら ~/.config)。空文字は未設定と同じに扱う */
  xdgConfigHome?: string;
  /** このホストを起動する Node の絶対パス (Chrome は PATH を当てにできないため、起動用ファイルに書く) */
  execPath: string;
  /** コピー元。今動いているバンドル (`dist/postshelf-mcp.mjs`) のパス */
  scriptPath: string;
  /** Windows のレジストリ登録の追加 (`reg.exe` の引数)。失敗は reject する */
  runReg: (args: string[]) => Promise<void>;
  /**
   * Windows のレジストリ登録の削除。登録が無ければ何もせず成功 (終了コード 0)、権限などの失敗は reject する。
   * 結果は PowerShell の終了コードで判定し、表示の言語には頼らない。
   */
  removeRegistryKey: () => Promise<void>;
  /** Linux の CHROME_USER_DATA_DIR (絶対パスのときだけ使う)。空文字は未設定と同じ */
  chromeUserDataDir?: string;
  /** Linux の CHROME_CONFIG_HOME (絶対パスのときだけ使う)。空文字は未設定と同じ */
  chromeConfigHome?: string;
  /** 進み具合を書く関数 (install・uninstall の結果を利用者に見せる) */
  log: (message: string) => void;
}

/** 登録の結果。テストと表示で使う */
export interface InstallResult {
  /** Chrome が読む NativeMessagingHosts の JSON */
  manifestPath: string;
  /** Chrome が起動するファイル (Windows は .cmd、ほかは sh のスクリプト) */
  launcherPath: string;
  /** コピーしたバンドル */
  scriptCopyPath: string;
}

/** HKCU の下の NativeMessagingHosts の位置 (Chrome が読む場所。レジストリの表記と PowerShell の表記で共通) */
const NATIVE_HOSTS_SUBKEY = 'Software\\Google\\Chrome\\NativeMessagingHosts';

/** Windows のレジストリの登録先 (Chrome は HKCU の下の値が指す JSON を読む) */
export const WINDOWS_REGISTRY_KEY = `HKCU\\${NATIVE_HOSTS_SUBKEY}\\${MCP_HOST_NAME}`;

const SCRIPT_FILE = 'postshelf-mcp.mjs';
const LAUNCHER_CMD = 'postshelf-mcp.cmd';
const LAUNCHER_SH = 'postshelf-mcp';
const MANIFEST_FILE = `${MCP_HOST_NAME}.json`;

/** 既定の環境 (実際の OS・ホスト・レジストリ) */
export function defaultInstallEnv(scriptPath: string): InstallEnv {
  const home = homedir();
  return {
    platform: process.platform,
    home,
    localAppData: process.env.LOCALAPPDATA ?? join(home, 'AppData', 'Local'),
    xdgConfigHome: process.env.XDG_CONFIG_HOME,
    execPath: process.execPath,
    scriptPath,
    runReg: (args) => runRegExe(args),
    removeRegistryKey: () => runRegistryRemoval(),
    chromeUserDataDir: process.env.CHROME_USER_DATA_DIR,
    chromeConfigHome: process.env.CHROME_CONFIG_HOME,
    log: (message) => console.log(message),
  };
}

/** reg.exe を実行する。失敗は reject し、標準エラーを stderr プロパティに入れる */
function runRegExe(args: string[]): Promise<void> {
  return new Promise((resolvePromise, reject) => {
    execFile('reg.exe', args, { windowsHide: true }, (error, _stdout, stderr) => {
      if (error) reject(Object.assign(error, { stderr: String(stderr ?? '') }));
      else resolvePromise();
    });
  });
}

/** 登録を消す PowerShell の本体。終了コード: 0 = 無い・消した、5 = 権限がない、1 = その他の失敗 */
function registryRemovalScript(): string {
  return [
    "$ErrorActionPreference = 'Stop'",
    'try {',
    `  $parent = [Microsoft.Win32.Registry]::CurrentUser.OpenSubKey('${NATIVE_HOSTS_SUBKEY}', $true)`,
    '  if ($null -eq $parent) { exit 0 }',
    `  if (@($parent.GetSubKeyNames()) -notcontains '${MCP_HOST_NAME}') { $parent.Close(); exit 0 }`,
    `  $parent.DeleteSubKeyTree('${MCP_HOST_NAME}')`,
    '  $parent.Close()',
    '  exit 0',
    '} catch [System.UnauthorizedAccessException] {',
    '  exit 5',
    '} catch {',
    '  exit 1',
    '}',
  ].join('\n');
}

/**
 * PowerShell で登録を消す。終了コードが 0 以外なら reject し、そのコードを code に入れる。
 * -EncodedCommand を使い、引用符や改行の扱いで壊れないようにする。
 */
function runRegistryRemoval(): Promise<void> {
  const encoded = Buffer.from(registryRemovalScript(), 'utf16le').toString('base64');
  return new Promise((resolvePromise, reject) => {
    const args = ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', encoded];
    execFile('powershell.exe', args, { windowsHide: true }, (error, _stdout, stderr) => {
      if (!error) {
        resolvePromise();
        return;
      }
      const code = (error as { code?: unknown }).code;
      reject(
        Object.assign(new Error(`レジストリの登録を消せませんでした (終了コード ${String(code)})`), {
          code,
          stderr: String(stderr ?? ''),
        }),
      );
    });
  });
}

/** Chrome の許可する拡張 ID は固定の 1 つだけ */
export function allowedOrigins(): string[] {
  return [`chrome-extension://${MCP_EXTENSION_ID}/`];
}

/** 起動用ファイルに埋め込むパスの検査 (cmd の特殊文字や改行は入れさせない) */
function assertSafeLauncherPath(path: string): void {
  if (/["%\r\n]/.test(path)) {
    throw new Error(`起動用ファイルに書けないパスです: ${path}`);
  }
}

/** sh 用にシングルクオートで囲む */
function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

/** Windows の .cmd。Node の絶対パスを呼び、受け取った引数 (Chrome の origin など) をそのまま渡す */
export function windowsLauncher(execPath: string): string {
  assertSafeLauncherPath(execPath);
  // DisableDelayedExpansion: パスに ! が入っても展開されないようにする。
  // chcp 65001: 非 ASCII のユーザー名を含むパスを、UTF-8 で書いた .cmd のまま読めるようにする (出力は >nul で捨てる)
  return [
    '@echo off',
    'setlocal DisableDelayedExpansion',
    'chcp 65001 >nul',
    `"${execPath}" "%~dp0${SCRIPT_FILE}" %*`,
    '',
  ].join('\r\n');
}

/** macOS・Linux の sh スクリプト。Node の絶対パスで起動する */
export function posixLauncher(execPath: string, dir: string): string {
  return ['#!/bin/sh', `exec ${shellQuote(execPath)} ${shellQuote(join(dir, SCRIPT_FILE))} "$@"`, ''].join('\n');
}

/** Chrome が読む NativeMessagingHosts の JSON。allowed_origins は固定の拡張 ID だけ */
export function hostManifest(launcherPath: string): Record<string, unknown> {
  return {
    name: MCP_HOST_NAME,
    description: 'PostShelf の AI エージェント連携 (MCP) ホスト',
    path: launcherPath,
    type: 'stdio',
    allowed_origins: allowedOrigins(),
  };
}

/**
 * Linux の NativeMessagingHosts の場所。Chrome の仕様に合わせ、次の順で最初に見つかった絶対パスを使う:
 * CHROME_USER_DATA_DIR → CHROME_CONFIG_HOME → XDG_CONFIG_HOME。どれも無ければ ~/.config。
 * 相対パスの環境変数は無視する。
 */
function linuxNativeHostsDir(env: InstallEnv): string {
  const userData = env.chromeUserDataDir;
  if (userData && isAbsolute(userData)) return join(userData, 'NativeMessagingHosts');
  const chromeConfig = env.chromeConfigHome;
  if (chromeConfig && isAbsolute(chromeConfig)) return join(chromeConfig, 'google-chrome', 'NativeMessagingHosts');
  const xdg = env.xdgConfigHome;
  const configHome = xdg && isAbsolute(xdg) ? xdg : join(env.home, '.config');
  return join(configHome, 'google-chrome', 'NativeMessagingHosts');
}

/** OS ごとの配置先を決める (Windows は LOCALAPPDATA、ほかは ~/.postshelf-mcp) */
function layoutFor(env: InstallEnv): {
  dir: string;
  launcherPath: string;
  manifestPath: string;
  scriptCopyPath: string;
} {
  if (env.platform === 'win32') {
    const dir = join(env.localAppData, 'PostShelf', 'mcp');
    return {
      dir,
      launcherPath: join(dir, LAUNCHER_CMD),
      manifestPath: join(dir, MANIFEST_FILE),
      scriptCopyPath: join(dir, SCRIPT_FILE),
    };
  }
  const dir = join(env.home, '.postshelf-mcp');
  const manifestDir = env.platform === 'darwin'
    ? join(env.home, 'Library', 'Application Support', 'Google', 'Chrome', 'NativeMessagingHosts')
    : linuxNativeHostsDir(env);
  return {
    dir,
    launcherPath: join(dir, LAUNCHER_SH),
    manifestPath: join(manifestDir, MANIFEST_FILE),
    scriptCopyPath: join(dir, SCRIPT_FILE),
  };
}

/** 対応する OS か。Chrome 以外のブラウザは今回は対象外 */
function assertSupported(platform: NodeJS.Platform): void {
  if (platform !== 'win32' && platform !== 'darwin' && platform !== 'linux') {
    throw new Error(`この OS には対応していません: ${platform}`);
  }
}

/** パスの要素が、シンボリックリンクとして存在するか (存在しない・読めないものは false) */
function isSymlinkPath(path: string): boolean {
  try {
    return lstatSync(path).isSymbolicLink();
  } catch {
    return false;
  }
}

/**
 * 配置先・登録先までのすべてのパス要素にシンボリックリンクが無いことを、上から順に lstat で確かめる。
 * 基準は、対象がホームの中ならホーム (ホーム自体は見ない。OS 側の正当なリンクがあり得るため)、
 * 外ならファイルシステムのルート (XDG_CONFIG_HOME などの親がリンクでも検出するため)。
 * 外のパスは Linux の Chrome 設定の上書きにだけ来る。macOS の配置先はホームの中なので、/var などの OS のリンクに当たらない。
 * ホストは起動時にリンクを設定ディレクトリとして使わない (config.ts) ので、配置の時点で止める。
 */
function assertNoSymlinkOnPath(path: string, home: string): void {
  const target = resolve(path);
  const homeRoot = resolve(home);
  const inside = target === homeRoot || target.startsWith(homeRoot + sep);
  const base = inside ? homeRoot : parse(target).root;
  const parts = target.slice(base.length).split(sep).filter((part) => part !== '');
  let current = base;
  for (const part of parts) {
    current = join(current, part);
    if (isSymlinkPath(current)) throw new Error(`シンボリックリンクのため使えません: ${current}`);
  }
}

/**
 * ファイルを一時ファイルへ書いてから renameSync で置き換える (途中で失敗しても、古い内容を壊さない)。
 * 失敗したら一時ファイルを消す。
 */
function replaceFileAtomic(file: string, write: (tmp: string) => void): void {
  const tmp = `${file}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`;
  try {
    write(tmp);
    renameSync(tmp, file);
  } catch (error) {
    rmSync(tmp, { force: true });
    throw error;
  }
}

/**
 * ホストを配置し、Chrome に登録する。管理者の権限は要らない。
 * バンドルを配置先へコピーし、起動用ファイルと JSON を書いて、Windows は reg で JSON を指す。
 */
export async function install(env: InstallEnv): Promise<InstallResult> {
  assertSupported(env.platform);
  const layout = layoutFor(env);
  // POSIX の配置先と書き込むファイルの経路に、リンクが無いことを先に確かめる (起動時に拒否されるリンク配置を防ぐ)
  if (env.platform !== 'win32') {
    for (const file of [layout.dir, layout.launcherPath, layout.scriptCopyPath, layout.manifestPath]) {
      assertNoSymlinkOnPath(file, env.home);
    }
  }
  mkdirSync(layout.dir, { recursive: true });
  if (resolve(env.scriptPath) !== resolve(layout.scriptCopyPath)) {
    replaceFileAtomic(layout.scriptCopyPath, (tmp) => copyFileSync(env.scriptPath, tmp));
  }
  if (env.platform === 'win32') {
    replaceFileAtomic(layout.launcherPath, (tmp) => writeFileSync(tmp, windowsLauncher(env.execPath)));
  } else {
    replaceFileAtomic(layout.launcherPath, (tmp) => {
      writeFileSync(tmp, posixLauncher(env.execPath, layout.dir));
      chmodSync(tmp, 0o755);
    });
  }
  mkdirSync(dirname(layout.manifestPath), { recursive: true });
  const manifest = JSON.stringify(hostManifest(layout.launcherPath), null, 2) + '\n';
  replaceFileAtomic(layout.manifestPath, (tmp) => writeFileSync(tmp, manifest));
  if (env.platform === 'win32') {
    await env.runReg(['add', WINDOWS_REGISTRY_KEY, '/ve', '/t', 'REG_SZ', '/d', layout.manifestPath, '/f']);
  }
  env.log(`登録しました: ${layout.manifestPath}`);
  return {
    manifestPath: layout.manifestPath,
    launcherPath: layout.launcherPath,
    scriptCopyPath: layout.scriptCopyPath,
  };
}

/**
 * 登録と配置したファイルを消す。設定ディレクトリ (config.json のトークン) は残す。
 * 登録がもともと無いときもエラーにしない。登録の削除が失敗したら、ファイルには触らず例外を伝える。
 */
export async function uninstall(env: InstallEnv): Promise<void> {
  assertSupported(env.platform);
  const layout = layoutFor(env);
  if (env.platform === 'win32') {
    await env.removeRegistryKey();
  } else {
    // リンクのファイルを消すと、リンクの先を消したように見えるため、消す前に拒否する
    for (const file of [layout.manifestPath, layout.launcherPath, layout.scriptCopyPath]) {
      assertNoSymlinkOnPath(file, env.home);
    }
  }
  for (const file of [layout.manifestPath, layout.launcherPath, layout.scriptCopyPath]) {
    if (existsSync(file)) rmSync(file, { force: true });
  }
  if (env.platform === 'win32' && existsSync(layout.dir) && readdirSync(layout.dir).length === 0) {
    rmdirSync(layout.dir);
  }
  env.log('登録を消しました。設定 (~/.postshelf-mcp/ 内のプロファイル別トークンファイル) は残しています。');
}
