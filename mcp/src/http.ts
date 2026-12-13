import { createHash, timingSafeEqual } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo, Socket } from 'node:net';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { CHALLENGE_HEADER, challengeProof, isValidChallenge, PROOF_HEADER } from './challenge.js';
import { canonicalIp, isAllowedClientAddress, isLoopbackAddress, isTailscaleAddress } from './tailscale.js';
import { errorCodeSuffix } from './native.js';
import type { RequestContext } from './tools.js';

/** MCP の待ち受けパス。これ以外は 404 */
export const MCP_PATH = '/mcp';

/** ループバックの待ち受けアドレス。これは Tailscale の更新で決して閉じない */
const LOOPBACK = '127.0.0.1';

/** 正規の request-target。パスとクエリだけを許し、エスケープや余計な区切りを含めない */
const MCP_TARGET_PATTERN = /^\/mcp(?:\?[^#\s]*)?$/;

/** 要求ヘッダーの大きさの上限 (バイト) と、ヘッダーの数の上限。超えた要求は Node が解析前に打ち切る */
const MAX_HEADER_SIZE_BYTES = 16384;
const MAX_HEADERS_COUNT = 64;

/**
 * 要求本文の上限 (バイト)。ツールの入力は小さい (1 回のツール入力は最大 500 件程度の ID)。
 * 認証済みでも巨大な本文でメモリを使い切らないよう 1 MiB に抑える。
 */
export const MAX_BODY_BYTES = 1024 * 1024;

/**
 * 1 回の要求の応答を終えるまでの上限 (ms)。読み切らないクライアントが書き出しのロックを無期限に握るのを防ぐ。
 * 超えたら応答を強制的に閉じ、ロックは応答の終了 (close) で解放される。
 */
export const RESPONSE_TIMEOUT_MS = 60_000;

/** 本文を受け取る個別の期限 (ms)。途中で止まったクライアントが処理の枠を握り続けないため */
export const BODY_READ_TIMEOUT_MS = 15_000;

/** 1 つの待ち受け (ポート) が同時に受け付ける接続の数の上限 */
export const MAX_CONNECTIONS = 32;

/** 同じ接続元 IP からの同時接続の上限。1 台のピアが接続の枠を使い切らないため */
export const MAX_CONNECTIONS_PER_REMOTE = 24;
// 同じ接続元の上限は、同時処理の上限 (MAX_IN_FLIGHT_REQUESTS) より大きく取る。
// 1 台の接続で上限まで処理させたあと、超過した要求に 503 を返せるようにするため。

/** ヘッダーを読み切るまでの期限 (ミリ秒)。途中で止まった接続が枠を占有しないため */
export const HEADERS_TIMEOUT_MS = 10_000;

/** 同時に処理中 (本文の読み取りとハンドラの実行中) の /mcp 要求の総数の上限。超えたら 503 */
export const MAX_IN_FLIGHT_REQUESTS = 16;

/** Bearer の形式。スキーム (Bearer) は大文字小文字を区別しない */
const BEARER_PATTERN = /^Bearer ([^\s]+)$/i;

/** 入口の検査の結果。拒否の理由はログに出すが、トークンは含めない */
type Denial = { status: 400 | 401 | 403 | 404 | 431; reason: string };

/** 拒否の応答本文。理由は返さず、ログにだけ残す */
const DENIAL_TEXT: Record<Denial['status'] | 503, string> = {
  400: 'Bad Request',
  401: 'Unauthorized',
  403: 'Forbidden',
  404: 'Not Found',
  431: 'Request Header Fields Too Large',
  503: 'Service Unavailable',
};

export interface HttpServerOptions {
  /** 待ち受けポート */
  port: number;
  /** 現在の Bearer トークン。作り直しのあとの要求から新しい値で判定するため、都度呼ぶ。読めないときは undefined */
  getToken: () => string | undefined;
  /** Tailscale の IP にも bind するか。false のときは 127.0.0.1 だけ (接続元もループバックだけ) */
  tailscale: boolean;
  /** 検出した Tailscale の IP (tailscale=true のときだけ使う) */
  tailscaleIps: string[];
  /** この待ち受けの一意な ID。証明に含め、runtime-<pid>.json にも書く (起動ごとに作り直す) */
  instanceId: string;
  /** MagicDNS の名前 (Host ヘッダーの許可に使う)。取れなければ undefined */
  dnsName?: string;
  /**
   * 1 回の要求ごとに作る MCP サーバー (ステートレス運用)。文脈で、RPC の直前の資格情報確認と
   * 応答完了時の解放を行う (tools.ts 参照)。
   */
  createMcpServer: (context: RequestContext) => McpServer;
  /** 接続元の許可判定。既定は tailscale の設定に応じた範囲 (テストで差し替える) */
  isAllowedRemote?: (address: string | undefined) => boolean;
  /** 1 回の要求の応答の上限 (ms)。省略時は RESPONSE_TIMEOUT_MS (テストで短くする) */
  responseTimeoutMs?: number;
  /** 本文を受け取る個別の期限 (ms)。省略時は BODY_READ_TIMEOUT_MS (テストで短くする) */
  bodyReadTimeoutMs?: number;
  /** ヘッダーを読み切る期限 (ms)。省略時は HEADERS_TIMEOUT_MS (テストで短くする) */
  headersTimeoutMs?: number;
  /** ヘッダー期限を点検する間隔 (ms)。省略時は 1000 (テストで短くする) */
  connectionsCheckingIntervalMs?: number;
  /** 拒否などをログに出す関数。トークンは渡さない */
  log?: (message: string) => void;
  /** テスト用: 接続ごとに、そのソケットを渡す (listener の数などを確かめるため。本番では使わない) */
  observeSocket?: (socket: Socket) => void;
}

/** Tailscale の IP と名前の更新の結果 */
export interface TailscaleUpdate {
  /** 今 bind している Tailscale の IP (127.0.0.1 は含まない) */
  boundTailscaleIps: string[];
  /** 今の接続先 URL の一覧 (127.0.0.1 を含む) */
  urls: string[];
  /** 待ち受けの構成が変わったか (追加・削除・名前の変更のいずれか) */
  changed: boolean;
  /** bind できなかった Tailscale の IP (次の更新で再試行する) */
  failed: string[];
}

export interface RunningHttpServer {
  /** 今 bind しているアドレス (127.0.0.1 と、今の Tailscale の IP) */
  readonly addresses: string[];
  /** エージェントに渡す接続先 URL (`http://<addr>:<port>/mcp`) */
  readonly urls: string[];
  /** 実際に listen しているアドレスとポート (テストで 0.0.0.0 に bind していないことを確かめる) */
  readonly listening: AddressInfo[];
  /**
   * Tailscale の IP と名前を更新する。差分だけ bind し直し、個別の bind の失敗はログして残りを続ける。
   * 127.0.0.1 の待ち受けには触らない (失敗しても、ループバックの待ち受けは生き続ける)。
   */
  updateTailscale(tailscaleIps: string[], dnsName?: string): Promise<TailscaleUpdate>;
  /** 既存の接続をすべて閉じる (このプロセス内でトークンを作り直したあと、古い認証の接続を残さないため) */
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

/**
 * 認証前の証明 (PROOF_HEADER) を返してよい接続か。ループバックからの接続にだけ返す。
 * Tailscale 越しの接続には、トークンから作った証明も返さない (他の端末に証明を見せないため)。
 */
export function mayReceiveProof(address: string | undefined): boolean {
  return address !== undefined && isLoopbackAddress(address);
}

/** bind してよい具体的なアドレスか。0.0.0.0 や :: (全インターフェース) は拒否する */
export function isSpecificBindAddress(address: string): boolean {
  return address !== '' && address !== '0.0.0.0' && address !== '::';
}

/** bind の最終確認。127.0.0.1 と、tailscale=true のときの Tailscale の範囲だけを許す (listen の直前に見る) */
function isBindAllowed(address: string, tailscale: boolean): boolean {
  return address === LOOPBACK || (tailscale && isTailscaleAddress(address));
}

/** Host ヘッダーに書く形 (IPv6 は角かっこで囲み、ポートを付ける) */
export function formatHostHeader(address: string, port: number): string {
  return address.includes(':') ? `[${address}]:${port}` : `${address}:${port}`;
}

/**
 * Host ヘッダーを比較用の形にする。小文字化し、IPv6 リテラルは正規化 (ゼロの省略などの表記ゆれを統一) する。
 * 形が合わないものはそのまま小文字で返す (どの許可リストにも一致しない)。
 */
export function normalizeHostHeader(host: string): string {
  const lowered = host.toLowerCase();
  const match = /^\[([^\]]+)\](?::(\d+))?$/.exec(lowered);
  if (!match) return lowered;
  const address = canonicalIp(match[1]);
  return match[2] === undefined ? `[${address}]` : `[${address}]:${match[2]}`;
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

/** Host ヘッダーの数。生のヘッダー列で数える (Node は重複を結合して隠すため、headers だけでは見えない) */
function hostHeaderCount(req: Pick<IncomingMessage, 'rawHeaders'>): number {
  // 生のヘッダー列が無い要求 (テストの模擬など) は、重複なしとして扱う
  const raw = req.rawHeaders ?? [];
  let count = 0;
  for (let i = 0; i < raw.length; i += 2) {
    if (raw[i].toLowerCase() === 'host') count++;
  }
  return count;
}

/** 証明チャレンジの要求か。GET で、Authorization が無く、チャレンジの形式が正しいときだけ値を返す */
export function challengeOf(req: Pick<IncomingMessage, 'method' | 'headers'>): string | undefined {
  if (req.method !== 'GET' || req.headers.authorization !== undefined) return undefined;
  const value = req.headers[CHALLENGE_HEADER];
  return isValidChallenge(value) ? value : undefined;
}

/**
 * 要求の入口検査 (接続元 IP・Origin・Host・Bearer・パス) を、この順で行う。
 * 通ったら undefined、拒否なら理由を返す。
 * challenge=true のときは Bearer の検査を飛ばす (証明の応答は呼び出し側が返す)。他の検査は同じく行う。
 */
export function checkRequest(
  req: Pick<IncomingMessage, 'headers' | 'url' | 'socket' | 'rawHeaders'>,
  options: {
    /** 読めなかったときは undefined。その場合は必ず拒否する (challenge のときを除く) */
    token: string | undefined;
    allowedHosts: Set<string>;
    isAllowedRemote: (address: string | undefined) => boolean;
    /** 証明チャレンジの要求か */
    challenge?: boolean;
  },
): Denial | undefined {
  // ヘッダーの個数は Node に切り詰めさせず、ここで明示的に拒否する (削られた Origin や Host を見落とさないため)
  if ((req.rawHeaders ?? []).length / 2 > MAX_HEADERS_COUNT) {
    return { status: 431, reason: 'ヘッダーの数が上限を超えている' };
  }
  if (!options.isAllowedRemote(req.socket.remoteAddress)) {
    return { status: 403, reason: '接続元の IP が許可範囲外' };
  }
  if (req.headers.origin !== undefined) {
    return { status: 403, reason: 'Origin ヘッダー付きの要求' };
  }
  // Host が重複すると、どちらを信じるか実装で変わるため拒否する
  if (hostHeaderCount(req) > 1) {
    return { status: 400, reason: 'Host ヘッダーが重複している' };
  }
  const host = req.headers.host === undefined ? undefined : normalizeHostHeader(req.headers.host);
  if (!host || !options.allowedHosts.has(host)) {
    return { status: 403, reason: 'Host ヘッダーが許可されていない' };
  }
  if (!options.challenge && (options.token === undefined || !tokenMatches(req.headers.authorization, options.token))) {
    return { status: 401, reason: 'Bearer トークンが無い、または一致しない' };
  }
  // origin-form (`/` で始まる) だけを受ける。絶対 URI や `//host` のような形は、解釈の差を避けて 400 にする
  const target = req.url ?? '';
  if (!target.startsWith('/') || target.startsWith('//')) {
    return { status: 400, reason: '不正な request-target (origin-form ではない)' };
  }
  let pathname: string;
  try {
    pathname = new URL(target, 'http://localhost').pathname;
  } catch {
    // 不正な request-target は例外でプロセスを落とさず、400 で返す
    return { status: 400, reason: '不正な request-target' };
  }
  if (pathname !== MCP_PATH) {
    // パスはログに出さない (要求の内容をそのまま log.txt と stderr に残さないため)
    return { status: 404, reason: '未知のパス' };
  }
  // 解釈が 1 通りになるよう、生の target がそのまま正規の形 (`/mcp` とクエリ) であることも求める
  if (!MCP_TARGET_PATTERN.test(target)) {
    return { status: 400, reason: '正規でない request-target (エスケープや余計な区切りを含む)' };
  }
  return undefined;
}

/**
 * 要求本文を JSON として読む。空なら undefined。上限超えや壊れた JSON は例外。
 * 本文の受信には個別の期限を置く (途中で止まった要求が、処理の枠を握り続けないため)。
 */
async function readJsonBody(req: IncomingMessage, timeoutMs: number): Promise<unknown> {
  const timer = setTimeout(() => req.destroy(new Error('本文の受信の期限切れ')), timeoutMs);
  try {
    const chunks: Buffer[] = [];
    let total = 0;
    for await (const chunk of req) {
      total += (chunk as Buffer).length;
      if (total > MAX_BODY_BYTES) throw new Error('要求本文が大きすぎます');
      chunks.push(chunk as Buffer);
    }
    if (total === 0) return undefined;
    // 合計の長さを渡し、連結の前に全体の長さを数え直させない
    return JSON.parse(Buffer.concat(chunks, total).toString('utf8'));
  } finally {
    clearTimeout(timer);
  }
}

function sendText(res: ServerResponse, status: number, text: string, extraHeaders: Record<string, string> = {}): void {
  res.writeHead(status, { 'content-type': 'text/plain; charset=utf-8', ...extraHeaders });
  res.end(text);
}

/** トークンを読む。読めなければ undefined (呼び出し側は必ず拒否する) */
function safeToken(getToken: () => string | undefined): string | undefined {
  try {
    return getToken();
  } catch {
    return undefined;
  }
}

/**
 * 本文を持たない要求か (Content-Length が無い・0 で、Transfer-Encoding も無い)。
 * 本文を読まずに応答を続けても、次の要求の解釈が狂わない条件。
 */
function hasNoBody(req: Pick<IncomingMessage, 'headers'>): boolean {
  const length = req.headers['content-length'];
  return (length === undefined || length === '0') && req.headers['transfer-encoding'] === undefined;
}

/** 拒否の応答に付ける認証の案内 (401 のときだけ) */
function authHeaders(denial: Denial): Record<string, string> {
  return denial.status === 401 ? { 'www-authenticate': 'Bearer' } : {};
}

/** handleMcp に渡す、応答と本文の期限 */
interface McpLimits {
  responseTimeoutMs: number;
  bodyReadTimeoutMs: number;
}

/**
 * 検査を通った /mcp の要求を、ステートレスの Streamable HTTP で処理する。
 * 本文を読み終えてから、もう一度トークンを確かめる (本文の受信中に作り直されたら RPC を実行しない)。
 */
async function handleMcp(
  req: IncomingMessage,
  res: ServerResponse,
  createMcpServer: (context: RequestContext) => McpServer,
  getToken: () => string | undefined,
  limits: McpLimits,
): Promise<void> {
  let body: unknown;
  if (req.method === 'POST') {
    try {
      body = await readJsonBody(req, limits.bodyReadTimeoutMs);
    } catch {
      sendText(res, 400, 'JSON を読めません');
      return;
    }
    // JSON-RPC のバッチ配列は拒否する。1 つの HTTP 要求の中で複数の書き出しが同じロックを待つと、
    // 応答が返らず互いに待ち続けるため (要求は 1 件ずつにする)
    if (Array.isArray(body)) {
      sendText(res, 400, 'JSON-RPC のバッチ要求は受け付けません');
      return;
    }
  }
  // 要求の資格情報を、最新のトークンと接続の状態で確かめる (RPC の直前にも同じ確認を行う)
  const isClientGone = (): boolean => req.socket.destroyed || res.destroyed;
  const assertAuthorized = (): void => {
    const latest = safeToken(getToken);
    if (isClientGone() || latest === undefined) {
      throw new Error('認証が無効になりました');
    }
    if (!tokenMatches(req.headers.authorization, latest)) throw new Error('認証が無効になりました');
  };
  try {
    assertAuthorized();
  } catch {
    sendText(res, 401, DENIAL_TEXT[401], { 'www-authenticate': 'Bearer' });
    return;
  }
  const context: RequestContext = {
    assertAuthorized,
    isClientGone,
    onClientGone: (listener) => {
      // 応答の後に req.socket が null になるため、登録時のソケットを捕まえて使う
      const socket = req.socket;
      const onSocketClose = (): void => listener();
      socket.once('close', onSocketClose);
      // 応答が終わったら、ソケットに残した listener を外す (Keep-Alive で溜めないため)
      res.once('close', () => {
        socket.off('close', onSocketClose);
        listener();
      });
    },
    releaseOnResponseDone: (release) => releaseOnResponseEnd(req, res, release),
  };
  // 応答を読み切らないクライアントに備え、応答の完了に上限を置く。強制的に閉じると close で文脈の解放が走る
  const timer = setTimeout(() => res.destroy(), limits.responseTimeoutMs);
  res.once('close', () => clearTimeout(timer));
  const server = createMcpServer(context);
  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
  res.on('close', () => {
    void transport.close();
    void server.close();
  });
  await server.connect(transport);
  await transport.handleRequest(req, res, body);
}

/**
 * 応答が終わったら release を 1 回だけ呼ぶ。応答の finish / close、または元の接続 (req.socket) の close のどれか先に来たもの。
 * 応答の後に req.socket が null になり得るため、呼び出し時に取ったソケットで listener を外す (Keep-Alive で溜めないため)。
 */
export function releaseOnResponseEnd(
  req: Pick<IncomingMessage, 'socket'>,
  res: Pick<ServerResponse, 'writableFinished' | 'destroyed' | 'once' | 'off'>,
  release: () => void,
): void {
  let released = false;
  const socket = req.socket;
  const onSocketClose = (): void => once();
  const once = (): void => {
    if (released) return;
    released = true;
    socket.off('close', onSocketClose);
    res.off('finish', once);
    res.off('close', once);
    release();
  };
  if (res.writableFinished || res.destroyed || socket.destroyed) {
    once();
    return;
  }
  res.once('finish', once);
  res.once('close', once);
  socket.once('close', onSocketClose);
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
 * 127.0.0.1 の待ち受けは、Tailscale の IP の更新 (updateTailscale) の失敗に左右されず、閉じるまで生き続ける。
 */
export async function startHttpServer(options: HttpServerOptions): Promise<RunningHttpServer> {
  const isAllowedRemote = options.isAllowedRemote ?? remoteAllowance(options.tailscale);
  const log = options.log ?? (() => undefined);
  const limits: McpLimits = {
    responseTimeoutMs: options.responseTimeoutMs ?? RESPONSE_TIMEOUT_MS,
    bodyReadTimeoutMs: options.bodyReadTimeoutMs ?? BODY_READ_TIMEOUT_MS,
  };
  const hostFor = (address: string): string => normalizeHostHeader(formatHostHeader(address, options.port));

  // 許可する Host ヘッダー: 今 bind しているアドレス + ポート、と MagicDNS の名前 + ポート (比較用に正規化する)。
  // 更新で増減するため、同じ Set を checkRequest に渡し続ける
  const allowedHosts = new Set<string>([hostFor(LOOPBACK)]);
  let currentDnsHost: string | undefined;
  const setDnsName = (dnsName: string | undefined): boolean => {
    const next = dnsName ? hostFor(dnsName) : undefined;
    if (next === currentDnsHost) return false;
    if (currentDnsHost !== undefined) allowedHosts.delete(currentDnsHost);
    if (next !== undefined) allowedHosts.add(next);
    currentDnsHost = next;
    return true;
  };
  // 接続ごとに、認証を通したトークンを記録する。トークンが変わったら、記録と違う接続だけを閉じる
  const openSockets = new Set<Socket>();
  /** 接続元 IP ごとの同時接続数 (待ち受けの種類によらず共有する) */
  const connectionsPerRemote = new Map<string, number>();
  const socketTokens = new WeakMap<Socket, string>();
  /** 処理中 (本文の読み取りとハンドラの実行中) の /mcp 要求の数 */
  let inFlight = 0;

  const readToken = (): string | undefined => {
    try {
      return options.getToken();
    } catch {
      return undefined;
    }
  };
  // 起動時のトークンを基準にする。最初の要求で「変わった」と見なすと、同時に来た要求の接続まで閉じてしまう
  let lastToken: string | undefined = readToken();

  /** 現在のトークンを読む。変わっていたら、今の要求の接続を除いて古い認証の接続を閉じる */
  const currentToken = (requestSocket?: Socket): string | undefined => {
    const token = readToken();
    if (token !== lastToken) {
      lastToken = token;
      for (const socket of openSockets) {
        if (socket === requestSocket) continue;
        if (socketTokens.get(socket) !== token) socket.destroy();
      }
    }
    return token;
  };

  /**
   * 入口で拒否する。本文は読まず、Connection: close で応答を終えて接続を閉じる
   * (読み残した本文が次の要求として解釈されないように)。
   */
  const deny = (res: ServerResponse, denial: Denial, extraHeaders: Record<string, string>) => {
    // 要求の URL とメソッドはログに出さない。クエリにトークンなどの秘密が入りうるため。理由は固定の文だけ
    log(`拒否 (${denial.status}): ${denial.reason}`);
    sendText(res, denial.status, DENIAL_TEXT[denial.status], { connection: 'close', ...extraHeaders });
  };

  const screen = (req: IncomingMessage, token: string | undefined): Denial | undefined =>
    checkRequest(req, {
      token,
      allowedHosts,
      isAllowedRemote,
      challenge: challengeOf(req) !== undefined,
    });

  /**
   * 同時処理の枠を 1 つ確保する。解放は応答の終了・応答の close・接続の close のどれが先でも 1 回だけ行う
   * (応答の前に接続が切れても、枠がリークしないように)。枠が無ければ false。
   */
  const takeSlot = (req: IncomingMessage, res: ServerResponse): boolean => {
    if (inFlight >= MAX_IN_FLIGHT_REQUESTS) return false;
    inFlight++;
    let held = true;
    // 応答の後に req.socket が null になるため、確保時のソケットを捕まえて使う
    const socket = req.socket;
    const onSocketClose = (): void => releaseOnce();
    const releaseOnce = (): void => {
      if (!held) return;
      held = false;
      inFlight--;
      // Keep-Alive のソケットに listener を溜めないため、解放のときに外す
      socket.off('close', onSocketClose);
    };
    res.once('finish', releaseOnce);
    res.once('close', releaseOnce);
    socket.once('close', onSocketClose);
    return true;
  };

  /** 枠を確保済みの要求を、MCP の処理に渡す */
  const dispatch = (req: IncomingMessage, res: ServerResponse, token: string): void => {
    socketTokens.set(req.socket, token);
    handleMcp(req, res, options.createMcpServer, options.getToken, limits).catch((error: unknown) => {
      // メッセージは出さない。SDK やツールの例外に、要求の内容や拡張から届いた値が入りうるため
      log(`MCP の処理に失敗${errorCodeSuffix(error)}`);
      if (!res.headersSent) sendText(res, 500, 'Internal Server Error');
    });
  };

  /** 同時処理の上限に達したときの拒否。本文は読まず、接続を閉じる */
  const refuseBusy = (res: ServerResponse): void => {
    log(`拒否 (503): 同時処理の上限 ${MAX_IN_FLIGHT_REQUESTS} 件に達した`);
    sendText(res, 503, DENIAL_TEXT[503], { 'retry-after': '1', connection: 'close' });
  };

  const handleRequest = (req: IncomingMessage, res: ServerResponse) => {
    const token = currentToken(req.socket);
    const denial = screen(req, token);
    if (denial) {
      deny(res, denial, authHeaders(denial));
      return;
    }
    const challenge = challengeOf(req);
    if (challenge !== undefined) {
      // 証明: 認証を付けずに、トークンで作った HMAC だけを返す (トークン自体は送らない)。
      // ループバックからの接続で、本文の無い GET のときだけ返す。この有効な応答は Keep-Alive を保つ
      // (stdio 中継が、同じソケットで続けて POST /mcp を送るため)。それ以外の拒否は接続を閉じる
      if (token !== undefined && mayReceiveProof(req.socket.remoteAddress) && hasNoBody(req)) {
        // 新トークンで証明を返した Keep-Alive 接続にそのトークンを紐づけ、直後の別要求のトークン変化検知で誤切断されないようにする
        socketTokens.set(req.socket, token);
        const proof = challengeProof(token, challenge, options.port, options.instanceId);
        sendText(res, 401, DENIAL_TEXT[401], { 'www-authenticate': 'Bearer', [PROOF_HEADER]: proof });
        return;
      }
      sendText(res, 401, DENIAL_TEXT[401], { 'www-authenticate': 'Bearer', connection: 'close' });
      return;
    }
    // 入口の検査から dispatch までは await を挟まない同期の処理なので、トークンは冒頭で 1 回読んだ値で決める
    // (ここで読み直しても、同じ同期の区間の中なので、作り直しを見つけられる場面は増えない)。
    // 作り直し (トークンの回転) は、await のあとの次の確認で止める: POST の本文を読み終えたあとの handleMcp の
    // assertAuthorized、RPC を送る直前と結果を返す直前の tools.ts の assertAuthorized、送信待ちの間の beforeSend。
    // config.json の監視と rotate_token は、旧トークンで認証した接続も invalidateConnections で閉じる
    if (token === undefined) {
      const stale: Denial = { status: 401, reason: 'トークンを読めない' };
      deny(res, stale, authHeaders(stale));
      return;
    }
    // 証明以外の単独 GET /mcp (空の SSE ストリーム) は使わない。同時処理枠の占有を防ぐため、枠を取る前に 405 で返す
    if (req.method === 'GET') {
      sendText(res, 405, 'Method Not Allowed', { allow: 'POST', connection: 'close' });
      return;
    }
    // 同時処理の上限。超えたら本文を読まずに 503 で返す (処理が積み上がらないように)
    if (!takeSlot(req, res)) {
      refuseBusy(res);
      return;
    }
    dispatch(req, res, token);
  };

  /** 1 つのアドレス用の HTTP サーバーを作る (接続数と Expect の検査を含む) */
  const createListener = (): Server => {
    // ヘッダーの大きさには上限を置く。個数は Node に切らせず (0 = 無効)、checkRequest で 431 にする
    // connectionsCheckingInterval: Node はヘッダーの期限を、この間隔の定期検査でしか見ない (既定 30 秒)。期限を正しく効かせるため短くする
    const server = createServer(
      {
        maxHeaderSize: MAX_HEADER_SIZE_BYTES,
        headersTimeout: options.headersTimeoutMs ?? HEADERS_TIMEOUT_MS,
        connectionsCheckingInterval: options.connectionsCheckingIntervalMs ?? 1_000,
      },
      handleRequest,
    );
    server.maxHeadersCount = 0;
    server.maxConnections = MAX_CONNECTIONS;
    server.on('connection', (socket: Socket) => {
      // 許可されていない接続元は、要求を読む前に閉じる
      if (!isAllowedRemote(socket.remoteAddress)) {
        socket.destroy();
        return;
      }
      const remote = socket.remoteAddress ?? '';
      const count = connectionsPerRemote.get(remote) ?? 0;
      if (count >= MAX_CONNECTIONS_PER_REMOTE) {
        socket.destroy();
        return;
      }
      connectionsPerRemote.set(remote, count + 1);
      socket.once('close', () => {
        const left = (connectionsPerRemote.get(remote) ?? 1) - 1;
        if (left <= 0) connectionsPerRemote.delete(remote);
        else connectionsPerRemote.set(remote, left);
      });
      openSockets.add(socket);
      socket.once('close', () => openSockets.delete(socket));
      options.observeSocket?.(socket);
    });
    // Expect: 100-continue の要求は、本文を受け取る前に入口検査をし、同時処理の枠を先に確保する。
    // 枠が取れたときだけ 100 Continue を返す (認証の無い要求や、枠の無い要求に本文を送らせない)
    // Expect が 100-continue 以外の値のときは、入口検査のあとに 417 で閉じる (本文は読まない)
    server.on('checkExpectation', (req: IncomingMessage, res: ServerResponse) => {
      const denial = screen(req, currentToken(req.socket));
      if (denial) {
        deny(res, denial, authHeaders(denial));
        return;
      }
      res.writeHead(417, { connection: 'close', 'content-length': '0' });
      res.end();
    });
    server.on('checkContinue', (req: IncomingMessage, res: ServerResponse) => {
      // 100 Continue は認証を通す POST /mcp にだけ返す。GET や証明の要求には返さない (本文を送らせないため)
      if (req.method !== 'POST' || challengeOf(req) !== undefined) {
        const notContinue: Denial = { status: 401, reason: '100 Continue を返せない要求' };
        deny(res, notContinue, authHeaders(notContinue));
        return;
      }
      const token = currentToken(req.socket);
      const denial = screen(req, token);
      if (denial) {
        deny(res, denial, authHeaders(denial));
        return;
      }
      if (token === undefined || currentToken(req.socket) !== token) {
        const stale: Denial = { status: 401, reason: 'トークンが検査のあとに変わった、または読めない' };
        deny(res, stale, authHeaders(stale));
        return;
      }
      if (!takeSlot(req, res)) {
        refuseBusy(res);
        return;
      }
      res.writeContinue();
      dispatch(req, res, token);
    });
    return server;
  };

  /** 今 bind している listener (アドレス → サーバー)。ループバックを最初に入れる */
  const bound = new Map<string, Server>();
  const urlsNow = (): string[] =>
    [...bound.keys()].map((address) => `http://${formatHostHeader(address, options.port)}${MCP_PATH}`);

  const updateTailscale = async (tailscaleIps: string[], dnsName?: string): Promise<TailscaleUpdate> => {
    // Tailscale を使わない待ち受けには、後から Tailscale の IP を足さない (古い見直しの結果が届いても無視する)
    if (!options.tailscale) return { boundTailscaleIps: [], urls: urlsNow(), changed: false, failed: [] };
    let changed = setDnsName(dnsName);
    const wanted = new Set(
      tailscaleIps.filter((address) => isSpecificBindAddress(address) && isBindAllowed(address, true)),
    );
    // 無くなった Tailscale の IP は閉じる (ループバックは対象外)
    for (const [address, server] of [...bound]) {
      if (address === LOOPBACK || wanted.has(address)) continue;
      bound.delete(address);
      allowedHosts.delete(hostFor(address));
      await closeServer(server);
      changed = true;
    }
    // 新しく現れた Tailscale の IP を開く。失敗はその IP だけ記録し、残りとループバックは続ける
    const failed: string[] = [];
    for (const address of wanted) {
      if (bound.has(address)) continue;
      const server = createListener();
      try {
        await listenOn(server, address, options.port);
        bound.set(address, server);
        allowedHosts.add(hostFor(address));
        changed = true;
      } catch (error) {
        failed.push(address);
        log(`Tailscale の IP への bind に失敗 (${address})${errorCodeSuffix(error)}`);
      }
    }
    return {
      boundTailscaleIps: [...bound.keys()].filter((address) => address !== LOOPBACK),
      urls: urlsNow(),
      changed,
      failed,
    };
  };

  // 起動: 先に 127.0.0.1 だけ bind する (ここの失敗は起動の失敗)。
  // Tailscale の IP と名前は、更新と同じ経路 (updateTailscale) で 1 つずつ bind する。
  // 個別の失敗はログして残りを続け、127.0.0.1 の待ち受けと再検出は落とさない
  const loopbackServer = createListener();
  await listenOn(loopbackServer, LOOPBACK, options.port);
  bound.set(LOOPBACK, loopbackServer);
  if (options.tailscale) await updateTailscale(options.tailscaleIps, options.dnsName);

  return {
    get addresses() {
      return [...bound.keys()];
    },
    get urls() {
      return urlsNow();
    },
    get listening() {
      return [...bound.values()].map((server) => server.address() as AddressInfo);
    },
    updateTailscale,
    // 旧いトークンで認証した接続だけを閉じる。現在のトークンで認証した接続や、まだ認証していない接続は残す
    // (作り直しの直後に届いた新しい要求まで閉じないため)
    invalidateConnections: () => {
      const token = safeToken(options.getToken);
      // 基準のトークンも最新に合わせる (次の要求で同じ変化を二度検知して、新しい接続まで閉じないため)
      lastToken = token;
      for (const socket of openSockets) {
        const recorded = socketTokens.get(socket);
        if (recorded !== undefined && recorded !== token) socket.destroy();
      }
    },
    close: async () => {
      const servers = [...bound.values()];
      bound.clear();
      await Promise.all(servers.map(closeServer));
    },
  };
}
