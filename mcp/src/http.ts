import { createHash, timingSafeEqual } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { isAllowedClientAddress, isLoopbackAddress } from './tailscale.js';

/** MCP の待ち受けパス。これ以外は 404 */
export const MCP_PATH = '/mcp';

/** 要求本文の上限 (バイト)。ツールの入力は小さいので、これで十分 */
const MAX_BODY_BYTES = 4 * 1024 * 1024;

/** Bearer の形式。スキーム (Bearer) は大文字小文字を区別しない */
const BEARER_PATTERN = /^Bearer ([^\s]+)$/i;

/** 入口の検査の結果。拒否の理由はログに出すが、トークンは含めない */
type Denial = { status: 400 | 401 | 403 | 404; reason: string };

/** 拒否の応答本文。理由は返さず、ログにだけ残す */
const DENIAL_TEXT: Record<Denial['status'], string> = {
  400: 'Bad Request',
  401: 'Unauthorized',
  403: 'Forbidden',
  404: 'Not Found',
};

export interface HttpServerOptions {
  /** 待ち受けポート */
  port: number;
  /** 現在の Bearer トークン。作り直しのあとの要求から新しい値で判定するため、都度呼ぶ */
  getToken: () => string;
  /** Tailscale の IP にも bind するか。false のときは 127.0.0.1 だけ (接続元もループバックだけ) */
  tailscale: boolean;
  /** 検出した Tailscale の IP (tailscale=true のときだけ使う) */
  tailscaleIps: string[];
  /** MagicDNS の名前 (Host ヘッダーの許可に使う)。取れなければ undefined */
  dnsName?: string;
  /** 1 回の要求ごとに作る MCP サーバー (ステートレス運用) */
  createMcpServer: () => McpServer;
  /** 接続元の許可判定。既定は tailscale の設定に応じた範囲 (テストで差し替える) */
  isAllowedRemote?: (address: string | undefined) => boolean;
  /** 拒否などをログに出す関数。トークンは渡さない */
  log?: (message: string) => void;
}

export interface RunningHttpServer {
  /** 実際に bind できたアドレス */
  addresses: string[];
  /** エージェントに渡す接続先 URL (`http://<addr>:<port>/mcp`) */
  urls: string[];
  /** 実際に listen しているアドレスとポート (テストで 0.0.0.0 に bind していないことを確かめる) */
  listening: AddressInfo[];
  /** 既存の接続をすべて閉じる (トークンを作り直したあと、古い認証の接続を残さないため) */
  invalidateConnections(): void;
  close(): Promise<void>;
}

/** 指定ポートが既に使われていた (EADDRINUSE) ときの例外 */
export class PortInUseError extends Error {
  constructor(port: number) {
    super(`ポート ${port} は既に使われています`);
    this.name = 'PortInUseError';
  }
}

/** tailscale の設定に応じた接続元の許可判定。false のときはループバックだけ、true のときは Tailscale の範囲も許す */
export function remoteAllowance(tailscale: boolean): (address: string | undefined) => boolean {
  if (tailscale) return (address) => isAllowedClientAddress(address);
  return (address) => address !== undefined && isLoopbackAddress(address);
}

/** bind してよい具体的なアドレスか。0.0.0.0 や :: (全インターフェース) は拒否する */
export function isSpecificBindAddress(address: string): boolean {
  return address !== '' && address !== '0.0.0.0' && address !== '::';
}

/** Host ヘッダーに書く形 (IPv6 は角かっこで囲み、ポートを付ける) */
export function formatHostHeader(address: string, port: number): string {
  return address.includes(':') ? `[${address}]:${port}` : `${address}:${port}`;
}

function sha256(value: string): Buffer {
  return createHash('sha256').update(value).digest();
}

/** Bearer トークンを、長さに関係なく定数時間で比べる (両方を SHA-256 にしてから比べる) */
export function tokenMatches(authorization: string | undefined, token: string): boolean {
  const match = authorization ? BEARER_PATTERN.exec(authorization) : null;
  if (!match) return false;
  return timingSafeEqual(sha256(match[1]), sha256(token));
}

/**
 * 要求の入口検査 (接続元 IP・Origin・Host・Bearer・パス) を、この順で行う。
 * 通ったら undefined、拒否なら理由を返す。
 */
export function checkRequest(
  req: Pick<IncomingMessage, 'headers' | 'url' | 'socket'>,
  options: {
    token: string;
    allowedHosts: Set<string>;
    isAllowedRemote: (address: string | undefined) => boolean;
  },
): Denial | undefined {
  if (!options.isAllowedRemote(req.socket.remoteAddress)) {
    return { status: 403, reason: '接続元の IP が許可範囲外' };
  }
  if (req.headers.origin !== undefined) {
    return { status: 403, reason: 'Origin ヘッダー付きの要求' };
  }
  const host = req.headers.host?.toLowerCase();
  if (!host || !options.allowedHosts.has(host)) {
    return { status: 403, reason: 'Host ヘッダーが許可されていない' };
  }
  if (!tokenMatches(req.headers.authorization, options.token)) {
    return { status: 401, reason: 'Bearer トークンが無い、または一致しない' };
  }
  let pathname: string;
  try {
    pathname = new URL(req.url ?? '/', 'http://localhost').pathname;
  } catch {
    // 不正な request-target は例外でプロセスを落とさず、400 で返す
    return { status: 400, reason: '不正な request-target' };
  }
  if (pathname !== MCP_PATH) {
    return { status: 404, reason: `未知のパス: ${pathname}` };
  }
  return undefined;
}

/** 要求本文を JSON として読む。空なら undefined。上限超えや壊れた JSON は例外 */
async function readJsonBody(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    total += (chunk as Buffer).length;
    if (total > MAX_BODY_BYTES) throw new Error('要求本文が大きすぎます');
    chunks.push(chunk as Buffer);
  }
  if (total === 0) return undefined;
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

function sendText(res: ServerResponse, status: number, text: string, extraHeaders: Record<string, string> = {}): void {
  res.writeHead(status, { 'content-type': 'text/plain; charset=utf-8', ...extraHeaders });
  res.end(text);
}

/** 検査を通った /mcp の要求を、ステートレスの Streamable HTTP で処理する */
async function handleMcp(req: IncomingMessage, res: ServerResponse, createMcpServer: () => McpServer): Promise<void> {
  let body: unknown;
  if (req.method === 'POST') {
    try {
      body = await readJsonBody(req);
    } catch {
      sendText(res, 400, 'JSON を読めません');
      return;
    }
  }
  const server = createMcpServer();
  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
  res.on('close', () => {
    void transport.close();
    void server.close();
  });
  await server.connect(transport);
  await transport.handleRequest(req, res, body);
}

/** 指定アドレスとポートで 1 つの HTTP サーバーを立てる。EADDRINUSE は PortInUseError にする */
function listenOn(server: Server, address: string, port: number): Promise<void> {
  return new Promise((resolve, reject) => {
    const onError = (error: NodeJS.ErrnoException) => {
      server.off('listening', onListening);
      reject(error.code === 'EADDRINUSE' ? new PortInUseError(port) : error);
    };
    const onListening = () => {
      server.off('error', onError);
      resolve();
    };
    server.once('error', onError);
    server.once('listening', onListening);
    server.listen(port, address);
  });
}

function closeServer(server: Server): Promise<void> {
  return new Promise((resolve) => {
    server.close(() => resolve());
    server.closeAllConnections();
  });
}

/**
 * MCP の HTTP サーバーを立てる。
 * bind は 127.0.0.1 と (tailscale=true のとき) 検出した Tailscale の IP だけ。0.0.0.0 には決して bind しない。
 */
export async function startHttpServer(options: HttpServerOptions): Promise<RunningHttpServer> {
  const isAllowedRemote = options.isAllowedRemote ?? remoteAllowance(options.tailscale);
  const log = options.log ?? (() => undefined);
  const candidates = ['127.0.0.1', ...(options.tailscale ? options.tailscaleIps : [])];
  const addresses = [...new Set(candidates)].filter(isSpecificBindAddress);

  // 許可する Host ヘッダー: bind したアドレス + ポート、と MagicDNS の名前 + ポート
  const allowedHosts = new Set(addresses.map((address) => formatHostHeader(address, options.port).toLowerCase()));
  if (options.dnsName) allowedHosts.add(formatHostHeader(options.dnsName, options.port).toLowerCase());

  const check = (req: IncomingMessage) =>
    checkRequest(req, { token: options.getToken(), allowedHosts, isAllowedRemote });

  const deny = (req: IncomingMessage, res: ServerResponse, denial: Denial, extraHeaders: Record<string, string>) => {
    log(`拒否 (${denial.status}): ${denial.reason} [${req.method} ${req.url ?? ''}]`);
    sendText(res, denial.status, DENIAL_TEXT[denial.status], extraHeaders);
  };

  const handleRequest = (req: IncomingMessage, res: ServerResponse) => {
    const denial = check(req);
    if (denial) {
      deny(req, res, denial, denial.status === 401 ? { 'www-authenticate': 'Bearer' } : {});
      return;
    }
    handleMcp(req, res, options.createMcpServer).catch((error: unknown) => {
      log(`MCP の処理に失敗: ${(error as Error).message}`);
      if (!res.headersSent) sendText(res, 500, 'Internal Server Error');
    });
  };

  const servers: Server[] = [];
  try {
    for (const address of addresses) {
      const server = createServer(handleRequest);
      // Expect: 100-continue の要求は、本文を受け取る前に入口検査をする (認証の無い要求に本文を読ませない)
      server.on('checkContinue', (req: IncomingMessage, res: ServerResponse) => {
        const denial = check(req);
        if (denial) {
          const extraHeaders: Record<string, string> = denial.status === 401 ? { 'www-authenticate': 'Bearer' } : {};
          deny(req, res, denial, { connection: 'close', ...extraHeaders });
          return;
        }
        res.writeContinue();
        handleRequest(req, res);
      });
      await listenOn(server, address, options.port);
      servers.push(server);
    }
  } catch (error) {
    // 途中で失敗したら、既に開いた listener をすべて閉じてから呼び出し側へ返す
    await Promise.all(servers.map(closeServer));
    throw error;
  }

  const listening = servers.map((server) => server.address() as AddressInfo);
  const boundAddresses = listening.map((info) => info.address);
  return {
    addresses: boundAddresses,
    urls: boundAddresses.map((address) => `http://${formatHostHeader(address, options.port)}${MCP_PATH}`),
    listening,
    invalidateConnections: () => {
      for (const server of servers) server.closeAllConnections();
    },
    close: () => Promise.all(servers.map(closeServer)).then(() => undefined),
  };
}
