// 版: v86
// テスト用の共通部品: 偽の拡張 (stdin/stdout の相手)、偽の HTTP クライアント、空きポート。
// 架空のアカウント (@me、@sample_*) と架空の本文だけを使う。
import { createServer } from 'node:net';
import { request as httpRequest } from 'node:http';
import { PassThrough } from 'node:stream';
import { FrameDecoder } from '../src/native.js';
import type { HostToExtensionMessage } from '../../src/shared/mcpprotocol.js';

/** 空いているポートを 1 つ返す (listen して閉じる) */
export function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      const port = typeof address === 'object' && address ? address.port : 0;
      server.close(() => resolve(port));
    });
  });
}

/** 上限を見ない Native Messaging フレーム (テストで大きな応答を作るため) */
export function rawFrame(message: unknown): Buffer {
  const body = Buffer.from(JSON.stringify(message), 'utf8');
  const frame = Buffer.alloc(4 + body.length);
  frame.writeUInt32LE(body.length, 0);
  body.copy(frame, 4);
  return frame;
}

/** 拡張が返す RPC の応答 (分割応答のときは chunks を付ける) */
export type FakeReply =
  | { ok: true; result: unknown; chunks?: string[]; chunksFirst?: boolean }
  | { ok: false; error: { code: string; message: string } };

/** ホストから来た RPC 要求 */
export interface FakeRpcRequest {
  id: string;
  method: string;
  params: unknown;
}

/**
 * 偽の拡張。ホストの stdin には拡張の書き込み口をつなぎ、ホストの stdout は拡張の読み取り口にする。
 * RPC 要求には handler の応答を返す。受け取ったメッセージは received に残す。
 */
export class FakeExtension {
  /** 拡張 → ホスト (ホストの stdin) */
  readonly hostInput = new PassThrough();
  /** ホスト → 拡張 (ホストの stdout) */
  readonly hostOutput = new PassThrough();
  readonly received: HostToExtensionMessage[] = [];
  handler: (request: FakeRpcRequest) => FakeReply = () => ({ ok: true, result: {} });
  private readonly decoder = new FrameDecoder();

  constructor() {
    this.hostOutput.on('data', (chunk: Buffer) => {
      for (const message of this.decoder.push(chunk) as HostToExtensionMessage[]) {
        this.received.push(message);
        if (message.type === 'rpc_request') this.answer(message as unknown as FakeRpcRequest);
      }
    });
  }

  /** ホストへメッセージを送る (上限を見ない) */
  send(message: unknown): void {
    this.hostInput.write(rawFrame(message));
  }

  /** ホストへ分割された生のバイト列を送る (フレームの切れ目のテスト用) */
  sendRaw(buffer: Buffer): void {
    this.hostInput.write(buffer);
  }

  /** 拡張が切断する (stdin を閉じる) */
  end(): void {
    this.hostInput.end();
  }

  /** 受け取った host_status のうち、指定の state の最新を返す */
  latestStatus(state?: string): Extract<HostToExtensionMessage, { type: 'host_status' }> | undefined {
    const statuses = this.received.filter(
      (message): message is Extract<HostToExtensionMessage, { type: 'host_status' }> =>
        message.type === 'host_status' && (state === undefined || message.state === state),
    );
    return statuses[statuses.length - 1];
  }

  private answer(request: FakeRpcRequest): void {
    const reply = this.handler(request);
    if (reply.ok === false) {
      this.send({ type: 'rpc_response', id: request.id, ok: false, error: reply.error });
      return;
    }
    if (reply.chunks === undefined) {
      this.send({ type: 'rpc_response', id: request.id, ok: true, result: reply.result });
      return;
    }
    const total = reply.chunks.length;
    const sendResponse = () =>
      this.send({ type: 'rpc_response', id: request.id, ok: true, result: { chunked: true, total } });
    const sendChunks = () =>
      reply.chunks!.forEach((data, index) => this.send({ type: 'rpc_chunk', id: request.id, index, total, data }));
    if (reply.chunksFirst) {
      sendChunks();
      sendResponse();
    } else {
      sendResponse();
      sendChunks();
    }
  }
}

/** 条件が満たされるまで待つ (時間切れは例外) */
export async function waitFor<T>(read: () => T | undefined, timeoutMs = 3000): Promise<T> {
  const start = Date.now();
  for (;;) {
    const value = read();
    if (value !== undefined) return value;
    if (Date.now() - start > timeoutMs) throw new Error('待ち時間を超えました');
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

export interface RawResponse {
  status: number;
  headers: Record<string, string | string[] | undefined>;
  body: string;
}

export interface RawRequestOptions {
  port: number;
  /** 接続先のアドレス (既定 127.0.0.1) */
  address?: string;
  method?: string;
  path?: string;
  /** 指定したヘッダーで既定値を上書きする。値を undefined にすると送らない */
  headers?: Record<string, string | undefined>;
  body?: string;
}

/** 偽の HTTP クライアント。Host や Origin を自由に付けられるよう、node:http を直接使う */
export function rawRequest(options: RawRequestOptions): Promise<RawResponse> {
  const headers: Record<string, string> = {
    host: `127.0.0.1:${options.port}`,
    accept: 'application/json, text/event-stream',
    'content-type': 'application/json',
  };
  for (const [key, value] of Object.entries(options.headers ?? {})) {
    if (value === undefined) delete headers[key];
    else headers[key] = value;
  }
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      {
        host: options.address ?? '127.0.0.1',
        port: options.port,
        method: options.method ?? 'POST',
        path: options.path ?? '/mcp',
        headers,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('end', () =>
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks).toString('utf8'),
          }),
        );
      },
    );
    req.on('error', reject);
    req.end(options.body);
  });
}
