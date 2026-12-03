import type { Readable } from 'node:stream';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import {
  MCP_MAX_PORT,
  MCP_MIN_PORT,
  MCP_PROTOCOL_VERSION,
  type ExtensionToHostMessage,
  type McpHostRuntimeState,
  type McpHostStatusMessage,
} from '../../src/shared/mcpprotocol.js';
import { loadOrCreateConfig, rotateToken, savePort } from './config.js';
import { startHttpServer, PortInUseError, type HttpServerOptions, type RunningHttpServer } from './http.js';
import { NativeConnection } from './native.js';
import { resolveTailscaleInfo, type TailscaleInfo } from './tailscale.js';
import { registerTools, type RpcCall } from './tools.js';

/** MCP サーバーに名乗る名前とバージョン (パッケージの版と揃える) */
const SERVER_NAME = 'postshelf';
const SERVER_VERSION = '1.2.1';

export interface HostDeps {
  configDir: string;
  input: Readable;
  output: { write(chunk: Buffer): boolean };
  /** ログ (stderr と log.txt)。第 2 引数のトークンは伏せ字にする */
  log: (message: string, secret?: string) => void;
  /** HTTP サーバーの起動 (テストで差し替える) */
  startHttp?: (options: HttpServerOptions) => Promise<RunningHttpServer>;
  /** Tailscale の状態の取得 (テストで差し替える) */
  resolveTailscale?: () => Promise<TailscaleInfo>;
}

/**
 * Chrome から起動された Native Messaging ホストとして動く。
 * 拡張からの config で HTTP サーバーを立て、rotate_token でトークンを作り直す。
 * stdin が閉じたら (Chrome が切断したら) サーバーを止めて戻る。
 */
export function runNativeHost(deps: HostDeps): Promise<void> {
  const startHttp = deps.startHttp ?? startHttpServer;
  const resolveTailscale = deps.resolveTailscale ?? (() => resolveTailscaleInfo());

  // トークンは毎回ディスクから読む。別のプロセスや別の経路で作り直されても、古い値で通さないため
  const currentToken = (): string => loadOrCreateConfig(deps.configDir).token;
  const logSafe = (message: string) => deps.log(message, safeToken());
  const safeToken = (): string | undefined => {
    try {
      return currentToken();
    } catch {
      return undefined;
    }
  };

  let running: RunningHttpServer | undefined;
  let runningPort: number | undefined;
  let tailscaleInfo: TailscaleInfo = { ips: [] };
  /** 受信したメッセージを 1 件ずつ順に処理する (config と rotate_token の競合を防ぐ) */
  let chain: Promise<void> = Promise.resolve();

  // stdin が閉じたら終わる。終了の Promise は接続より先に作っておく
  let resolveDone: () => void = () => undefined;
  const done = new Promise<void>((resolve) => {
    resolveDone = resolve;
  });

  const connection = new NativeConnection({
    input: deps.input,
    output: deps.output,
    log: logSafe,
    onMessage: (message) => {
      chain = chain.then(() => handleMessage(message)).catch((error: unknown) => {
        logSafe(`メッセージの処理に失敗: ${(error as Error).message}`);
      });
    },
    onClose: () => {
      chain = chain.then(() => stopServer());
      void chain.then(() => resolveDone());
    },
  });

  /** 拡張からの RPC を、この接続を通して送る */
  const rpc: RpcCall = (method, params) => connection.rpc(method, params as never);
  const createMcpServer = () => {
    const server = new McpServer({ name: SERVER_NAME, version: SERVER_VERSION });
    registerTools(server, rpc);
    return server;
  };

  const sendStatus = (state: McpHostRuntimeState, port: number, message?: string) => {
    const status: McpHostStatusMessage = {
      type: 'host_status',
      state,
      port,
      urls: state === 'listening' && running ? running.urls : [],
      token: currentToken(),
      tailscaleIps: tailscaleInfo.ips,
      tailscaleDnsName: tailscaleInfo.dnsName,
      message,
    };
    connection.send(status);
  };

  async function stopServer(): Promise<void> {
    if (!running) return;
    const server = running;
    running = undefined;
    runningPort = undefined;
    await server.close();
  }

  async function startWith(port: number, tailscale: boolean): Promise<void> {
    await stopServer();
    tailscaleInfo = tailscale ? await resolveTailscale() : { ips: [] };
    try {
      running = await startHttp({
        port,
        getToken: currentToken,
        tailscale,
        tailscaleIps: tailscaleInfo.ips,
        dnsName: tailscaleInfo.dnsName,
        createMcpServer,
        log: logSafe,
      });
      runningPort = port;
      savePort(deps.configDir, port);
      sendStatus('listening', port);
      logSafe(`待ち受けを開始: ${running.urls.join(', ')}`);
    } catch (error) {
      // 起動後の処理 (保存など) が失敗したら、開いた listener を閉じてから通知する
      await stopServer();
      const state: McpHostRuntimeState = error instanceof PortInUseError ? 'port_in_use' : 'error';
      sendStatus(state, port, (error as Error).message);
      logSafe(`待ち受けに失敗: ${(error as Error).message}`);
    }
  }

  async function handleMessage(message: ExtensionToHostMessage): Promise<void> {
    if (message.type === 'config') {
      const port = message.port;
      if (message.protocolVersion !== MCP_PROTOCOL_VERSION) {
        sendStatus('error', port, `プロトコルのバージョンが合いません: ${message.protocolVersion}`);
        return;
      }
      if (!Number.isInteger(port) || port < MCP_MIN_PORT || port > MCP_MAX_PORT) {
        sendStatus('error', port, `ポート番号が範囲外です: ${port}`);
        return;
      }
      await startWith(port, message.tailscale === true);
      return;
    }
    if (message.type === 'rotate_token') {
      rotateToken(deps.configDir, runningPort);
      // 作り直す前の認証で続いている接続を閉じる
      running?.invalidateConnections();
      logSafe('トークンを作り直しました');
      const port = runningPort ?? 0;
      if (running) sendStatus('listening', port);
      else sendStatus('error', port, 'サーバーが動いていないため、トークンの表示だけを更新しました');
    }
  }

  connection.start();
  return done;
}
