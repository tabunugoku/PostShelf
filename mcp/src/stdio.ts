import { randomBytes, timingSafeEqual } from 'node:crypto';
import { Agent, request as httpRequest, type IncomingHttpHeaders } from 'node:http';
import { connect, type Socket } from 'node:net';
import { createInterface } from 'node:readline';
import type { Readable, Writable } from 'node:stream';
import { MCP_MAX_PORT, MCP_MIN_PORT } from '../../src/shared/mcpprotocol.js';
import { CHALLENGE_HEADER, challengeProof, PROOF_HEADER } from './challenge.js';
import { listRuntimes, readConfig, type RuntimeInfo } from './config.js';
import { MCP_PATH } from './http.js';
import { errorCodeSuffix } from './native.js';

/** 未接続のときにエージェントへ返す案内 (PostShelf を開いた Chrome で連携をオンにする) */
export const NOT_CONNECTED_MESSAGE = 'PostShelf を開いた Chrome で、AI エージェント連携をオンにしてください';

/** 複数の PostShelf が見つかり、接続先が決められないときの案内 (明示ポートの指定を促す) */
export const AMBIGUOUS_MESSAGE =
  '複数の PostShelf が起動しています。`--port <ポート番号>` または環境変数 `POSTSHELF_MCP_PORT` で接続先を指定してください';

/** 中継 1 回の絶対期限 (ms)。無通信の待ちだけでなく、証明と応答の全体もこれで打ち切る */
export const RELAY_TIMEOUT_MS = 30_000;

/**
 * ホストの応答本文の上限 (バイト)。これを超えたら中継を打ち切る。
 * 書き出しの組み立て上限は 100 MiB (native.ts)。JSON エスケープ (最悪 2 倍) と外側の JSON-RPC の枠を収められるよう、
 * 中継の上限はその 2 倍を超える 256 MiB にする。
 */
export const MAX_RELAY_BODY_BYTES = 256 * 1024 * 1024;

/** ローカルのホストへ送る 1 回の要求 */
export interface RelayRequest {
  port: number;
  /** 転送先ホストの instanceId。証明に含め、別の待ち受けの応答を受け入れないため */
  instanceId: string;
  token: string;
  body: string;
  /** 絶対期限 (ms)。証明と応答の全体がこの時間内に終わらなければ打ち切る */
  timeoutMs: number;
  /** 応答本文の上限 (バイト) */
  maxBodyBytes: number;
  /** 証明が通った直後、Bearer を送る前に呼ぶ。呼び出し側はここでホストを固定する (POST が途中で切れても乗り換えないため) */
  onVerified?: () => void;
}

/** ホストからの応答 (状態とテキストの本文) */
export interface RelayResponse {
  status: number;
  body: string;
}

/** 中継の送信関数 (テストで差し替える)。既定は証明つきの 127.0.0.1 への直接の送信 */
export type PostJson = (request: RelayRequest) => Promise<RelayResponse>;

/** 証明が合わなかった (または証明を返さない) ホスト。Bearer は送っていない */
export class UnverifiedHostError extends Error {
  constructor() {
    super('ホストの証明が確かめられませんでした');
    this.name = 'UnverifiedHostError';
  }
}

export interface StdioDeps {
  configDir: string;
  input: Readable;
  output: Writable;
  /** ログ (stderr のみ。stdout は MCP の応答専用) */
  log: (message: string) => void;
  /** 中継の送信 (省略時は postToLocalHost) */
  postJson?: PostJson;
  /** 中継 1 回の絶対期限 (省略時は RELAY_TIMEOUT_MS) */
  timeoutMs?: number;
  /** 応答本文の上限 (省略時は MAX_RELAY_BODY_BYTES) */
  maxBodyBytes?: number;
  /** pid が生きているかの確認 (テストで差し替える。省略時は process.kill(pid, 0)) */
  isProcessAlive?: (pid: number) => boolean;
  /** 接続先の明示ポート (`--port` または POSTSHELF_MCP_PORT)。あれば、そのポートのホストだけを使う */
  port?: number;
  /** ポートが待ち受けていない (ECONNREFUSED) かの確認 (テストで差し替える。省略時は実際に接続を試す) */
  isRefused?: (port: number) => Promise<boolean>;
  /** 同一ポートの重複候補 (PID 再利用の残骸) を Bearer を送らずに証明で絞る検証関数 (省略時は probeHostProof) */
  verifyProof?: (port: number, instanceId: string, token: string) => Promise<boolean>;
}

/** 認証なしで GET /mcp のチャレンジ証明だけを確かめ、そのポートのホストが指定 instanceId か判定する (Bearer は送らない) */
async function probeHostProofDefault(port: number, instanceId: string, token: string, probeTimeoutMs = 1_000): Promise<boolean> {
  const agent = new Agent({ keepAlive: false, maxSockets: 1 });
  const controller = new AbortController();
  const limitMs = Math.max(1, Math.min(probeTimeoutMs, 1_000));
  const timer = setTimeout(() => controller.abort(), limitMs);
  try {
    const challenge = randomBytes(16).toString('hex');
    const probe = await exchange(agent, port, {
      method: 'GET',
      headers: { accept: 'application/json, text/event-stream', [CHALLENGE_HEADER]: challenge },
      maxBodyBytes: 64 * 1024,
      signal: controller.signal,
      acceptSocket: () => true,
    });
    return isProofValid(probe, { port, instanceId, token, body: '', timeoutMs: limitMs, maxBodyBytes: 64 * 1024 }, challenge);
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
    agent.destroy();
  }
}

/**
 * 127.0.0.1 のポートに接続を試し、ECONNREFUSED (待ち受けていない) なら true。
 * 接続できた・時間切れなど確かでないものは false (候補として残す)。
 */
export function isPortRefusedDefault(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = connect({ host: '127.0.0.1', port });
    const done = (refused: boolean): void => {
      socket.destroy();
      resolve(refused);
    };
    socket.setTimeout(500, () => done(false));
    socket.once('connect', () => done(false));
    socket.once('error', (error) => done((error as NodeJS.ErrnoException).code === 'ECONNREFUSED'));
  });
}

/** 応答の全文 (状態・ヘッダー・本文) */
interface RawResponse {
  status: number;
  headers: IncomingHttpHeaders;
  body: string;
}

/**
 * 1 回の HTTP 交換。ソケットが割り当てられた時点で acceptSocket に渡し、false なら送らずに中断する。
 * 証明と Bearer の要求を同じソケットで行うために使う。
 */
interface Exchange {
  method: 'GET' | 'POST';
  headers: Record<string, string | number>;
  body?: string;
  maxBodyBytes: number;
  signal: AbortSignal;
  acceptSocket: (socket: Socket) => boolean;
}

function exchange(agent: Agent, port: number, ex: Exchange): Promise<RawResponse> {
  return new Promise<RawResponse>((resolve, reject) => {
    let settled = false;
    const finish = (action: () => void) => {
      if (settled) return;
      settled = true;
      action();
    };
    const req = httpRequest(
      { host: '127.0.0.1', port, path: MCP_PATH, method: ex.method, agent, headers: ex.headers, signal: ex.signal },
      (res) => {
        const chunks: Buffer[] = [];
        let size = 0;
        res.on('data', (chunk: Buffer) => {
          size += chunk.length;
          if (size > ex.maxBodyBytes) {
            finish(() => reject(new Error('応答本文が大きすぎます')));
            req.destroy();
            return;
          }
          chunks.push(chunk);
        });
        res.on('error', (error) => finish(() => reject(error)));
        res.on('end', () => {
          const body = Buffer.concat(chunks).toString('utf8');
          finish(() => resolve({ status: res.statusCode ?? 0, headers: res.headers, body }));
        });
      },
    );
    // 本文を書く前に、割り当てられたソケットを確かめる (証明と違うソケットには Bearer を送らない)
    req.on('socket', (socket: Socket) => {
      if (!ex.acceptSocket(socket)) {
        finish(() => reject(Object.assign(new Error('接続先のソケットが変わりました'), { code: 'SOCKET_CHANGED' })));
        req.destroy();
      }
    });
    req.on('error', (error) => finish(() => reject(error)));
    req.end(ex.body);
  });
}

/** 証明が正しいか。401 で、PROOF_HEADER が HMAC と一致するときだけ通す (定数時間で比べる) */
function isProofValid(response: RawResponse, request: RelayRequest, challenge: string): boolean {
  if (response.status !== 401) return false;
  const got = response.headers[PROOF_HEADER];
  if (typeof got !== 'string') return false;
  const expected = Buffer.from(
    challengeProof(request.token, challenge, request.port, request.instanceId),
    'utf8',
  );
  const actual = Buffer.from(got, 'utf8');
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

/**
 * 証明つきの 1 回の中継。同じソケットで、まず認証なしの GET に乱数のチャレンジを付けて証明を確かめ、
 * 合った場合だけ同じソケットで Bearer つきの POST を送る。
 */
async function postWithinAgent(agent: Agent, request: RelayRequest, signal: AbortSignal): Promise<RelayResponse> {
  const challenge = randomBytes(16).toString('hex');
  const pinned: { socket?: Socket } = {};
  const probe = await exchange(agent, request.port, {
    method: 'GET',
    headers: { accept: 'application/json, text/event-stream', [CHALLENGE_HEADER]: challenge },
    maxBodyBytes: request.maxBodyBytes,
    signal,
    acceptSocket: (socket) => {
      pinned.socket = socket;
      return true;
    },
  });
  if (!isProofValid(probe, request, challenge)) {
    pinned.socket?.destroy();
    throw new UnverifiedHostError();
  }
  // 証明が通った時点でホストを固定する。この後の POST が失敗しても、別のホストへは送らない
  request.onVerified?.();
  const body = request.body;
  const reply = await exchange(agent, request.port, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      authorization: `Bearer ${request.token}`,
      'content-length': Buffer.byteLength(body),
    },
    body,
    maxBodyBytes: request.maxBodyBytes,
    signal,
    acceptSocket: (socket) => socket === pinned.socket,
  });
  return { status: reply.status, body: reply.body };
}

/**
 * 既定の送信。127.0.0.1 の指定ポートへ直接 TCP で接続する。Agent は 1 回ごとに作り、接続先は常に 127.0.0.1
 * (環境のプロキシ設定や要求の Host には従わない)。絶対期限を過ぎたら打ち切り、終わったら接続を閉じる。
 */
export const postToLocalHost: PostJson = async (request) => {
  const agent = new Agent({ keepAlive: true, maxSockets: 1, maxFreeSockets: 1 });
  // 既定の接続先を上書きし、常に 127.0.0.1 の指定ポートへ接続する
  Object.assign(agent, { createConnection: () => connect({ host: '127.0.0.1', port: request.port }) });
  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, request.timeoutMs);
  try {
    return await postWithinAgent(agent, request, controller.signal);
  } catch (error) {
    if (timedOut) throw Object.assign(new Error('絶対期限を過ぎました'), { code: 'ETIMEDOUT' });
    throw error;
  } finally {
    clearTimeout(timer);
    agent.destroy();
  }
};

/** 設定のポートが、取りうる範囲の整数か */
export function isValidPort(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= MCP_MIN_PORT && value <= MCP_MAX_PORT;
}

/** pid が生きているか。権限が足りず確認できない (EPERM) 場合は、生きているものとして扱う */
export function isProcessAliveDefault(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

function isJsonObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** 要求の id として使えるか (JSON-RPC 2.0: 文字列・数値・null) */
function isValidRequestId(value: unknown): value is string | number | null {
  return value === null || typeof value === 'string' || (typeof value === 'number' && Number.isFinite(value));
}

/**
 * JSON-RPC 2.0 の要求の形か。jsonrpc は "2.0"、method は文字列、id は無い (通知) か文字列・数値・null。
 */
export function isJsonRpcRequestShape(value: unknown): value is Record<string, unknown> {
  if (!isJsonObject(value) || value.jsonrpc !== '2.0' || typeof value.method !== 'string') return false;
  // params は無いか、オブジェクトか配列 (JSON-RPC 2.0)。数値や文字列は拒否する
  if (value.params !== undefined && !isJsonObject(value.params) && !Array.isArray(value.params)) return false;
  return value.id === undefined || isValidRequestId(value.id);
}

/**
 * ホストの応答が、要求 id に対する JSON-RPC 2.0 の応答として正しいか。
 * result と error はちょうど 1 つ、error は整数の code と文字列の message、id は要求と一致すること。
 */
export function isValidRpcResponse(value: unknown, requestId: unknown): value is Record<string, unknown> {
  if (!isJsonObject(value) || value.jsonrpc !== '2.0' || value.id !== requestId) return false;
  const hasResult = 'result' in value;
  const hasError = 'error' in value;
  if (hasResult === hasError) return false;
  if (hasError) {
    const error = value.error;
    return isJsonObject(error) && Number.isInteger(error.code) && typeof error.message === 'string';
  }
  return true;
}

/** JSON-RPC のエラー応答を 1 行の文字列にする */
function rpcErrorLine(id: unknown, code: number, message: string): string {
  return JSON.stringify({ jsonrpc: '2.0', id: id ?? null, error: { code, message } });
}

/** 通信の失敗のうち、次のホスト候補へ進んでよいもの (つながらない、証明が合わない) */
function isSkippableFailure(error: unknown): boolean {
  if (error instanceof UnverifiedHostError) return true;
  return (error as NodeJS.ErrnoException).code === 'ECONNREFUSED';
}

/**
 * ホストの応答を、stdout に書く 1 行にする。通知 (id の無い要求) には何も返さない。
 * 応答が空・壊れている・JSON-RPC の形でないときは、要求の id を持つ -32603 にする。
 */
function interpretResponse(
  response: RelayResponse,
  requestId: unknown,
  isRequest: boolean,
  log: (message: string) => void,
): string | undefined {
  if (response.status === 401) {
    return isRequest
      ? rpcErrorLine(requestId, -32001, 'トークンが合いません。PostShelf の管理画面で確かめてください')
      : undefined;
  }
  if (response.status < 200 || response.status >= 300) {
    log(`ホストが HTTP ${response.status} を返しました`);
    return isRequest
      ? rpcErrorLine(requestId, -32000, `PostShelf のホストが応答を返しませんでした (HTTP ${response.status})`)
      : undefined;
  }
  if (!isRequest) return undefined;
  const text = response.body.trim();
  if (text === '') return rpcErrorLine(requestId, -32603, 'ホストの応答が空でした');
  let reply: unknown;
  try {
    reply = JSON.parse(text);
  } catch {
    return rpcErrorLine(requestId, -32603, 'ホストの応答を読めません');
  }
  if (!isValidRpcResponse(reply, requestId)) {
    return rpcErrorLine(requestId, -32603, 'ホストの応答が JSON-RPC 2.0 の応答ではありません');
  }
  // 1 行にそろえて書く (JSON の中の改行や整形の空白を取り除く)
  return JSON.stringify(reply);
}

/**
 * 1 行を stdout に書く。バッファが一杯 (write が false) なら drain を待ってから返し、次の行の処理を始めないようにする。
 */
function writeLine(output: Writable, text: string): Promise<void> {
  if (output.write(text + '\n')) return Promise.resolve();
  return new Promise((resolve) => output.once('drain', () => resolve()));
}

/**
 * `stdio` モード: エージェントが起動する stdio の MCP サーバーとして、ローカルの HTTP に中継する。
 * トークンは config.json、ホストの候補は runtime-<pid>.json (pid が生きているもの) から読む。
 * 候補は証明を確かめたものだけに Bearer を送る。直前に確かめたホストを先に試す。
 * 明示ポートが無く、証明が通るホストが 2 つ以上あるときは、勝手に選ばず案内のエラーを返す。
 * つながらない・応答が壊れている場合も、stdout には JSON-RPC の応答だけを書く。
 */
export async function runStdioRelay(deps: StdioDeps): Promise<void> {
  const post = deps.postJson ?? postToLocalHost;
  const timeoutMs = deps.timeoutMs ?? RELAY_TIMEOUT_MS;
  const maxBodyBytes = deps.maxBodyBytes ?? MAX_RELAY_BODY_BYTES;
  const isAlive = deps.isProcessAlive ?? isProcessAliveDefault;
  const isRefused = deps.isRefused ?? isPortRefusedDefault;
  const verifyProof = deps.verifyProof
    ?? ((port: number, instanceId: string, token: string) => probeHostProofDefault(port, instanceId, token, timeoutMs));
  const explicitPort = deps.port;
  const rl = createInterface({ input: deps.input, crlfDelay: Infinity });
  // 最初に証明が通ったホストの instanceId。セッション中はこの待ち受けだけに転送する
  // (元のホストが終わって同じポートで別のプロファイルが起動しても、乗り換えない)
  let pinned: { instanceId: string } | undefined;

  /**
   * 転送先の候補。明示ポートがあればそのポートだけ。ピン留めの前は新しい順、ピン留めの後は同じ instanceId のものだけ。
   * 生きていない pid のファイルや範囲外のポートは含めない。
   */
  const candidatesInOrder = (): RuntimeInfo[] => {
    const alive = listRuntimes(deps.configDir).filter(
      (runtime) =>
        isValidPort(runtime.port) &&
        isAlive(runtime.pid) &&
        (explicitPort === undefined || runtime.port === explicitPort),
    );
    if (pinned) return alive.filter((runtime) => runtime.instanceId === pinned?.instanceId);
    alive.sort((a, b) => b.startedAt.localeCompare(a.startedAt));
    return alive;
  };

  /** 1 行の要求を中継する。stdout に書く行を返す (書かないときは undefined) */
  const relayLine = async (line: string, requestId: unknown, isRequest: boolean): Promise<string | undefined> => {
    const alive = candidatesInOrder();
    if (alive.length === 0) {
      return isRequest ? rpcErrorLine(requestId, -32000, NOT_CONNECTED_MESSAGE) : undefined;
    }
    // 明示ポートが無く、まだ固定していないときはポート単位で候補を数える。
    // ECONNREFUSED で確実に待ち受けていないポートだけを外し、応答不能・時間切れのポートは黙って外さない (別プロファイルへ誤固定しないため)
    let candidates = alive;
    if (!pinned && explicitPort === undefined) {
      const distinctPorts = [...new Set(alive.map((runtime) => runtime.port))];
      if (distinctPorts.length >= 2) {
        const livePorts = new Set<number>();
        for (const port of distinctPorts) {
          if (!(await isRefused(port))) livePorts.add(port);
        }
        if (livePorts.size >= 2) {
          return isRequest ? rpcErrorLine(requestId, -32000, AMBIGUOUS_MESSAGE) : undefined;
        }
        if (livePorts.size === 0) {
          return isRequest ? rpcErrorLine(requestId, -32000, NOT_CONNECTED_MESSAGE) : undefined;
        }
        candidates = alive.filter((runtime) => livePorts.has(runtime.port));
      }
    }
    // 単一ポートに複数の runtime-<pid>.json (クラッシュ後の PID 再利用残骸) が重なっている場合だけ、
    // Bearer を送らないチャレンジ証明で実際にそのポートで待ち受けている instanceId に絞る
    if (!pinned && candidates.length >= 2) {
      const verified: RuntimeInfo[] = [];
      for (const runtime of candidates) {
        const cfg = readConfig(deps.configDir, runtime.profileId);
        if (cfg && (await verifyProof(runtime.port, runtime.instanceId, cfg.token))) {
          verified.push(runtime);
        }
      }
      if (verified.length >= 2) {
        return isRequest ? rpcErrorLine(requestId, -32000, AMBIGUOUS_MESSAGE) : undefined;
      }
      if (verified.length === 0) {
        return isRequest ? rpcErrorLine(requestId, -32000, NOT_CONNECTED_MESSAGE) : undefined;
      }
      candidates = verified;
    }
    // ここで候補は 1 つだけ。このホスト (Chrome プロファイル) に対応するトークンを読む
    const [runtime] = candidates;
    const config = readConfig(deps.configDir, runtime.profileId);
    if (!config) {
      return isRequest ? rpcErrorLine(requestId, -32000, NOT_CONNECTED_MESSAGE) : undefined;
    }
    try {
      const response = await post({
        port: runtime.port,
        instanceId: runtime.instanceId,
        token: config.token,
        body: line,
        timeoutMs,
        maxBodyBytes,
        // 証明が通った時点で固定する (テストの差し替え送信など、呼ばない場合は成功時に固定する)
        onVerified: () => {
          pinned = { instanceId: runtime.instanceId };
        },
      });
      pinned = { instanceId: runtime.instanceId };
      return interpretResponse(response, requestId, isRequest, deps.log);
    } catch (error) {
      if (isSkippableFailure(error)) {
        return isRequest ? rpcErrorLine(requestId, -32000, NOT_CONNECTED_MESSAGE) : undefined;
      }
      // メッセージは出さない。依存ライブラリや応答の値が入りうるため。コードも許可した一覧のものだけ
      deps.log(`中継に失敗${errorCodeSuffix(error)}`);
      return isRequest ? rpcErrorLine(requestId, -32000, 'PostShelf のホストへの中継に失敗しました') : undefined;
    }
  };

  for await (const rawLine of rl) {
    const line = rawLine.trim();
    if (line === '') continue;

    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      await writeLine(deps.output, rpcErrorLine(null, -32700, 'JSON を読めません'));
      continue;
    }
    if (!isJsonRpcRequestShape(parsed)) {
      // 不正な id は応答の id に使えないので null を返す
      const id = isJsonObject(parsed) && isValidRequestId(parsed.id) ? parsed.id : null;
      await writeLine(deps.output, rpcErrorLine(id, -32600, '不正な要求です (JSON-RPC 2.0 の要求ではありません)'));
      continue;
    }
    const isRequest = parsed.id !== undefined;
    const outLine = await relayLine(line, parsed.id, isRequest);
    if (outLine !== undefined) await writeLine(deps.output, outLine);
  }
}
