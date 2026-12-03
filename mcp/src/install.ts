import { execFile } from 'node:child_process';
import { chmodSync, copyFileSync, existsSync, mkdirSync, rmSync, writeFileSync, readdirSync, rmdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { MCP_EXTENSION_ID, MCP_HOST_NAME } from '../../src/shared/mcpprotocol.js';

/** 登録に使う環境。テストでは実際のホーム・レジストリを使わず、差し替えて確かめる */
export interface InstallEnv {
  platform: NodeJS.Platform;
  /** ユーザーのホーム (POSIX の登録先と ~/.postshelf-mcp の基準) */
  home: string;
  /** Windows の %LOCALAPPDATA% */
  localAppData: string;
  /** このホストを起動する Node の絶対パス (Chrome は PATH を当てにできないため、起動用ファイルに書く) */
  execPath: string;
  /** コピー元。今動いているバンドル (`dist/postshelf-mcp.mjs`) のパス */
  scriptPath: string;
  /** Windows のレジストリ操作 (`reg.exe` の引数)。失敗は reject する */
  runReg: (args: string[]) => Promise<void>;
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

/** Windows のレジストリの登録先 (Chrome は HKCU の下の値が指す JSON を読む) */
export const WINDOWS_REGISTRY_KEY = `HKCU\\Software\\Google\\Chrome\\NativeMessagingHosts\\${MCP_HOST_NAME}`;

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
    execPath: process.execPath,
    scriptPath,
    runReg: (args) => runRegExe(args),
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

/**
 * reg が「キーが無い」と答えたか。表示は OS の言語で変わるので、英語と日本語の両方で見る。
 * それ以外の失敗 (権限・I/O など) は握りつぶさず、呼び出し側へ伝える。
 */
export function isMissingRegistryKey(error: unknown): boolean {
  const stderr = (error as { stderr?: unknown }).stderr;
  const text = typeof stderr === 'string' ? stderr : '';
  return /unable to find|cannot find|見つかりません/i.test(text);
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
  // DisableDelayedExpansion: パスに ! が入っても展開されないようにする
  return ['@echo off', 'setlocal DisableDelayedExpansion', `"${execPath}" "%~dp0${SCRIPT_FILE}" %*`, ''].join('\r\n');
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
    : join(env.home, '.config', 'google-chrome', 'NativeMessagingHosts');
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

/**
 * ホストを配置し、Chrome に登録する。管理者の権限は要らない。
 * バンドルを配置先へコピーし、起動用ファイルと JSON を書いて、Windows は reg で JSON を指す。
 */
export async function install(env: InstallEnv): Promise<InstallResult> {
  assertSupported(env.platform);
  const layout = layoutFor(env);
  mkdirSync(layout.dir, { recursive: true });
  if (resolve(env.scriptPath) !== resolve(layout.scriptCopyPath)) {
    copyFileSync(env.scriptPath, layout.scriptCopyPath);
  }
  if (env.platform === 'win32') {
    writeFileSync(layout.launcherPath, windowsLauncher(env.execPath));
  } else {
    writeFileSync(layout.launcherPath, posixLauncher(env.execPath, layout.dir));
    chmodSync(layout.launcherPath, 0o755);
  }
  mkdirSync(dirname(layout.manifestPath), { recursive: true });
  writeFileSync(layout.manifestPath, JSON.stringify(hostManifest(layout.launcherPath), null, 2) + '\n');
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
 * 登録がもともと無いときもエラーにしない。
 */
export async function uninstall(env: InstallEnv): Promise<void> {
  assertSupported(env.platform);
  const layout = layoutFor(env);
  if (env.platform === 'win32') {
    try {
      await env.runReg(['delete', WINDOWS_REGISTRY_KEY, '/f']);
    } catch (error) {
      // 登録が無いことだけは正常として扱う。権限や I/O の失敗は利用者に見せる
      if (!isMissingRegistryKey(error)) throw error;
    }
  }
  for (const file of [layout.manifestPath, layout.launcherPath, layout.scriptCopyPath]) {
    if (existsSync(file)) rmSync(file, { force: true });
  }
  if (env.platform === 'win32' && existsSync(layout.dir) && readdirSync(layout.dir).length === 0) {
    rmdirSync(layout.dir);
  }
  env.log('登録を消しました。設定 (~/.postshelf-mcp/config.json) は残しています。');
}
