import { realpathSync } from 'node:fs';
import { format } from 'node:util';
import { fileURLToPath } from 'node:url';
import { defaultConfigDir, createLogger } from './config.js';
import { defaultInstallEnv, install, uninstall, type InstallEnv } from './install.js';
import { runNativeHost } from './host.js';
import { runStdioRelay } from './stdio.js';

/** サブコマンドの名前。これ以外の引数 (引数なし・Chrome が渡す origin・--parent-window など) は Native Messaging ホストになる */
const SUBCOMMANDS = ['install', 'uninstall', 'stdio'] as const;
export type Subcommand = (typeof SUBCOMMANDS)[number];

/** 起動の形: サブコマンド、または Chrome から起動された Native Messaging ホスト */
export type CliMode = Subcommand | 'native';

/** 引数 (process.argv の 2 番目以降) から起動の形を決める */
export function parseMode(args: string[]): CliMode {
  const first = args[0];
  return (SUBCOMMANDS as readonly string[]).includes(first) ? (first as Subcommand) : 'native';
}

/** main の依存。テストでは各処理と出力先を差し替えて、どれが呼ばれたかを確かめる */
export interface CliDeps {
  native: () => Promise<void>;
  stdio: () => Promise<void>;
  install: () => Promise<void>;
  uninstall: () => Promise<void>;
  /** ログの出力先 (stderr と log.txt)。stdio・Native Messaging の間は console もここへ流す */
  log: (message: string) => void;
  /** 失敗時のメッセージ (stderr) */
  reportError: (message: string) => void;
}

/** 既定の依存 (実際の stdin/stdout・設定ディレクトリ・OS の登録先) */
export function defaultDeps(scriptPath: string = fileURLToPath(import.meta.url)): CliDeps {
  const configDir = defaultConfigDir();
  const logger = createLogger(configDir);
  const env = (): InstallEnv => defaultInstallEnv(scriptPath);
  return {
    native: () =>
      runNativeHost({
        configDir,
        input: process.stdin,
        output: process.stdout,
        log: (message, secret) => logger(message, secret),
      }),
    stdio: () =>
      runStdioRelay({
        configDir,
        input: process.stdin,
        output: process.stdout,
        log: (message) => logger(message),
      }),
    install: () => install(env()).then(() => undefined),
    uninstall: () => uninstall(env()),
    log: (message) => logger(message),
    reportError: (message) => process.stderr.write(`${message}\n`),
  };
}

/**
 * console の出力 (log・info・debug・warn・error) を sink へ流す。戻り値で元に戻す。
 * 同梱ライブラリが console を使っても、stdout (Native Messaging・MCP の応答) を汚さないため。
 */
export function redirectConsole(sink: (message: string) => void): () => void {
  const methods = ['log', 'info', 'debug', 'warn', 'error'] as const;
  const originals = methods.map((method) => console[method]);
  for (const method of methods) {
    console[method] = (...args: unknown[]) => sink(format(...args));
  }
  return () => {
    methods.forEach((method, i) => {
      console[method] = originals[i];
    });
  };
}

/** 起動の形に応じた処理を走らせ、終了コードを返す */
export async function main(argv: string[], deps: CliDeps = defaultDeps()): Promise<number> {
  const mode = parseMode(argv.slice(2));
  try {
    switch (mode) {
      case 'install':
        await deps.install();
        return 0;
      case 'uninstall':
        await deps.uninstall();
        return 0;
      case 'stdio':
        await withConsoleRedirected(deps.log, deps.stdio);
        return 0;
      case 'native':
        await withConsoleRedirected(deps.log, deps.native);
        return 0;
    }
  } catch (error) {
    deps.reportError(`エラー: ${(error as Error).message}`);
    return 1;
  }
}

/** stdout を MCP の応答に使う間だけ、console をログへ流す */
async function withConsoleRedirected(log: (message: string) => void, run: () => Promise<void>): Promise<void> {
  const restore = redirectConsole(log);
  try {
    await run();
  } finally {
    restore();
  }
}

/** このファイルが直接実行されたか (バンドルされた dist が Node で起動されたとき。テストの import では false) */
function isEntryPoint(): boolean {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    return realpathSync(entry) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isEntryPoint()) {
  main(process.argv).then(
    (code) => process.exit(code),
    (error: unknown) => {
      process.stderr.write(`致命的なエラー: ${(error as Error).message}\n`);
      process.exit(1);
    },
  );
}
