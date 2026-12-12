import { realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { MCP_MAX_PORT, MCP_MIN_PORT } from '../../src/shared/mcpprotocol.js';
import { defaultConfigDir, createLogger } from './config.js';
import { defaultInstallEnv, install, uninstall, type InstallEnv } from './install.js';
import { runNativeHost } from './host.js';
import { errorCodeSuffix } from './native.js';
import { runStdioRelay } from './stdio.js';

/** サブコマンドの名前。これ以外の引数 (引数なし・Chrome が渡す origin・--parent-window など) は Native Messaging ホストになる */
const SUBCOMMANDS = ['install', 'uninstall', 'stdio'] as const;
export type Subcommand = (typeof SUBCOMMANDS)[number];

/** 起動の形: サブコマンド、または Chrome から起動された Native Messaging ホスト */
export type CliMode = Subcommand | 'native';

/** 引数の誤りの案内。このファイルで書いた文だけを持ち、stdio の失敗でもメッセージをそのまま stderr に出す */
export class CliUsageError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CliUsageError';
  }
}

/** 引数 (process.argv の 2 番目以降) から起動の形を決める */
export function parseMode(args: string[]): CliMode {
  const first = args[0];
  return (SUBCOMMANDS as readonly string[]).includes(first) ? (first as Subcommand) : 'native';
}

/**
 * stdio モードの明示ポート。`--port <N>` または `--port=N` を優先し、無ければ環境変数 POSTSHELF_MCP_PORT。
 * 無ければ undefined (候補が複数あるときは、接続先を選ばずに案内する)。形が不正なら例外にする。
 */
export function parseStdioPort(args: string[], env: NodeJS.ProcessEnv): number | undefined {
  let raw: string | undefined;
  // 接続先を 2 通りに読めないよう、--port は 1 回だけ (`--port N` と `--port=N` の混在も含む)
  const portFlags = args.filter((arg) => arg === '--port' || arg.startsWith('--port='));
  if (portFlags.length > 1) throw new CliUsageError('--port は 1 回だけ指定してください');
  const index = args.indexOf('--port');
  const inline = args.find((arg) => arg.startsWith('--port='));
  if (index >= 0) {
    // `--port` の後ろに値が無い (次が別のフラグ) のは、黙って無視せずエラーにする
    raw = args[index + 1];
    if (raw === undefined || raw.startsWith('--')) {
      throw new CliUsageError('--port の後ろにポート番号を指定してください');
    }
  } else if (inline !== undefined) {
    raw = inline.slice('--port='.length);
  }
  if (raw === undefined) {
    // 環境変数は、空なら無いものとして扱う (フラグの値は空でも不正として扱う)
    const fromEnv = env.POSTSHELF_MCP_PORT;
    if (fromEnv === undefined || fromEnv.trim() === '') return undefined;
    raw = fromEnv;
  }
  // 数字だけの形に限る (Number の緩い変換で 17011.0 や 1e4 を通さないため)
  const port = /^\d+$/.test(raw) ? Number(raw) : Number.NaN;
  if (!Number.isInteger(port) || port < MCP_MIN_PORT || port > MCP_MAX_PORT) {
    // 値そのものは出さない (エージェントの設定から任意の文字列が渡りうるため)
    throw new CliUsageError(`ポート番号が正しくありません (${MCP_MIN_PORT}〜${MCP_MAX_PORT} の整数)`);
  }
  return port;
}

/** main の依存。テストでは各処理と出力先を差し替えて、どれが呼ばれたかを確かめる */
export interface CliDeps {
  native: () => Promise<void>;
  /** 接続先の明示ポート (省略可) を受けて、stdio の中継を始める */
  stdio: (port?: number) => Promise<void>;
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
        processEvents: process,
      }),
    stdio: (port) =>
      runStdioRelay({
        configDir,
        input: process.stdin,
        output: process.stdout,
        log: (message) => logger(message),
        port,
      }),
    install: () => install(env()).then(() => undefined),
    uninstall: () => uninstall(env()),
    log: (message) => logger(message),
    reportError: (message) => process.stderr.write(`${message}\n`),
  };
}

/**
 * console の出力 (log・info・debug・warn・error) を、内容を捨てて固定の 1 行だけ sink へ流す。戻り値で元に戻す。
 * 同梱ライブラリが console を使っても、stdout (Native Messaging・MCP の応答) を汚さないため。
 * 内容は、受信した要求や例外 (トークン・本文) を含みうるので、log.txt にも stderr にも残さない
 */
export function redirectConsole(sink: (message: string) => void): () => void {
  const methods = ['log', 'info', 'debug', 'warn', 'error'] as const;
  const originals = methods.map((method) => console[method]);
  for (const method of methods) {
    console[method] = () => sink(`console.${method} への出力 (内容は残さない)`);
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
        await withConsoleRedirected(deps.log, () => deps.stdio(parseStdioPort(argv.slice(2), process.env)));
        return 0;
      case 'native':
        await withConsoleRedirected(deps.log, deps.native);
        return 0;
    }
  } catch (error) {
    if (mode === 'native') {
      // 例外の名前とメッセージは出さない。config 前・作り直す前のトークンや、Authorization の値、ポストの本文が入りうるため
      // (伏せ字にできるのは今のトークンだけ)。Chrome から起動されたときの stderr は利用者に見えないため、log.txt にも残す
      const line = `ホストがエラーで終了: pid ${process.pid}`;
      deps.reportError(line);
      deps.log(line);
      return 1;
    }
    if (mode === 'stdio') {
      deps.reportError(`エラー: ${describeStdioError(error)}`);
      return 1;
    }
    // install・uninstall は利用者が手で実行し、受信データもトークンも扱わないため、原因 (パスなど) をそのまま見せる
    deps.reportError(`エラー: ${(error as Error).message}`);
    return 1;
  }
}

/**
 * stdio の失敗を stderr に出す文にする。引数の誤りの案内 (CliUsageError) はそのまま、
 * それ以外 (依存ライブラリ・中継の応答由来) は固定の文と許可したコードだけにする
 */
function describeStdioError(error: unknown): string {
  if (error instanceof CliUsageError) return error.message;
  return `処理に失敗しました${errorCodeSuffix(error)}`;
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

/** stdout に残っている書き込みが流れ切るのを待つ (終了で応答が切れないようにする) */
export function flushStdout(): Promise<void> {
  return new Promise((resolve) => {
    process.stdout.write('', () => resolve());
  });
}

if (isEntryPoint()) {
  main(process.argv).then(
    async (code) => {
      await flushStdout();
      process.exit(code);
    },
    async () => {
      // main は例外を返り値に変えるので、ここに来るのは想定外の失敗だけ。内容は出さない
      process.stderr.write('致命的なエラーで終了しました\n');
      await flushStdout();
      process.exit(1);
    },
  );
}
