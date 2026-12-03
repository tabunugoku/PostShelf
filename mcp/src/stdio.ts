import { request as httpRequest } from 'node:http';
import { createInterface } from 'node:readline';
import type { Readable, Writable } from 'node:stream';
import { MCP_MAX_PORT, MCP_MIN_PORT } from '../../src/shared/mcpprotocol.js';

import { readConfig } from './config.js';

/** 未接続のときにエージェントへ返す案内 (PostShelf を開いた Chrome で連携をオンにする) */
export const NOT_CONNECTED_MESSAGE = 'PostShelf を開いた Chrome で、AI エージェント連携をオンにしてください';

/** 中継 1 回の待ち時間 (ms)。ホストが止まっても stdio の呼び出し側を待たせすぎないため */
export const RELAY_TIMEOUT_MS = 30_000;

/** ローカルのホストへ送る 1 回の要求 */
export interface RelayRequest {
  port: number;
  token: string;
  body: string;
  timeoutMs: number;
}

/** ホストからの応答 (状態とテキストの本文) */
export interface RelayResponse {
  status: number;
  body: string;
}

/** 中継の送信関数 (テストで差し替える)。既定は 127.0.0.1 への直接の送信 */
export type PostJson = (request: RelayRequest) => Promise<RelayResponse>;

export interface StdioDeps {
  configDir: string;
  input: Readable;
  output: Writable;
  /** ログ (stderr のみ。stdout は MCP の応答専用) */
  log: (message: string) => void;
  /** 中継の送信 (省略時は postToLocalHost) */
  postJson?: PostJson;
  /** 中継 1 回の待ち時間 (省略時は RELAY_TIMEOUT_MS) */
  timeoutMs?: number;
}

/**
 * 既定の送信。127.0.0.1 へ直接送る。環境変数のプロキシ (HTTP_PROXY など) は使わず、
 * リダイレクトにも従わない (ローカル以外へ要求が流れる経路を作らないため)。
 */
export const postToLocalHost: PostJson = ({ port, token, body, timeoutMs }) =>
  new Promise<RelayResponse>((resolve, reject) => {
    const req = httpRequest(
      {
        host: '127.0.0.1',
        port,
        path: '/mcp',
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
          authorization: `Bearer ${token}`,
          'content-length': Buffer.byteLength(body),
        },
        timeout: timeoutMs,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('error', reject);
        res.on('end', () =>
          resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString('utf8') }),
        );
      },
    );
    req.on('timeout', () => req.destroy(Object.assign(new Error('timeout'), { code: 'ETIMEDOUT' })));
    req.on('error', reject);
    req.end(body);
  });

/** 設定のポートが、取りうる範囲の整数か */
export function isValidPort(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= MCP_MIN_PORT && value <= MCP_MAX_PORT;
}

function isJsonObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** JSON-RPC のエラー応答を 1 行で書く */
function writeError(output: Writable, id: unknown, code: number, message: string): void {
  output.write(JSON.stringify({ jsonrpc: '2.0', id: id ?? null, error: { code, message } }) + '\n');
}

/**
 * `stdio` モード: エージェントが起動する stdio の MCP サーバーとして、ローカルの HTTP に中継する。
 * 中継先のポートとトークンは config.json から読む (ホストが最後に待ち受けたポート)。
 * つながらない・応答が壊れている場合も、stdout には JSON-RPC の応答だけを書く。
 */
export async function runStdioRelay(deps: StdioDeps): Promise<void> {
  const post = deps.postJson ?? postToLocalHost;
  const timeoutMs = deps.timeoutMs ?? RELAY_TIMEOUT_MS;
  const rl = createInterface({ input: deps.input, crlfDelay: Infinity });

  for await (const rawLine of rl) {
    const line = rawLine.trim();
    if (line === '') continue;

    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      writeError(deps.output, null, -32700, 'JSON を読めません');
      continue;
    }
    if (!isJsonObject(parsed)) {
      writeError(deps.output, null, -32600, '不正な要求です (JSON-RPC のオブジェクトではありません)');
      continue;
    }
    const isRequest = parsed.id !== undefined;

    const config = readConfig(deps.configDir);
    if (!config || !isValidPort(config.port)) {
      if (isRequest) writeError(deps.output, parsed.id, -32000, NOT_CONNECTED_MESSAGE);
      continue;
    }

    try {
      const response = await post({ port: config.port, token: config.token, body: line, timeoutMs });
      if (response.status === 401) {
        if (isRequest) {
          writeError(deps.output, parsed.id, -32001, 'トークンが合いません。PostShelf の管理画面で確かめてください');
        }
        continue;
      }
      if (response.status < 200 || response.status >= 300) {
        deps.log(`ホストが HTTP ${response.status} を返しました`);
        if (isRequest) {
          writeError(deps.output, parsed.id, -32000, `PostShelf のホストが応答を返しませんでした (HTTP ${response.status})`);
        }
        continue;
      }
      // 通知 (id の無い要求) は応答が空のことがある
      const text = response.body.trim();
      if (text === '') continue;
      let reply: unknown;
      try {
        reply = JSON.parse(text);
      } catch {
        if (isRequest) writeError(deps.output, parsed.id, -32603, 'ホストの応答を読めません');
        continue;
      }
      // 1 行にそろえて書く (JSON の中の改行や整形の空白を取り除く)
      deps.output.write(JSON.stringify(reply) + '\n');
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      deps.log(`中継に失敗: ${code ?? (error as Error).message}`);
      if (isRequest) {
        const message = code === 'ECONNREFUSED' ? NOT_CONNECTED_MESSAGE : 'PostShelf のホストへの中継に失敗しました';
        writeError(deps.output, parsed.id, -32000, message);
      }
    }
  }
}
