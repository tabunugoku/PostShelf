import { randomUUID } from 'node:crypto';
import type { Readable } from 'node:stream';
import {
  MCP_HOST_TO_EXT_MAX_BYTES,
  MCP_RPC_TIMEOUT_MS,
  type ExtensionToHostMessage,
  type HostToExtensionMessage,
  type McpRpcError,
  type McpRpcMap,
  type McpRpcMethod,
} from '../../src/shared/mcpprotocol.js';

/** 拡張 → ホストの 1 メッセージの上限 (Chrome の仕様。64 MB) */
export const EXT_TO_HOST_MAX_BYTES = 64 * 1024 * 1024;

/** 分割応答 1 件あたりのチャンク数の上限 (これを超える total は不正として拒否する) */
export const MAX_CHUNK_COUNT = 4096;

/** 分割応答を組み立てた後の合計文字数の上限 (メモリを守るため) */
export const MAX_ASSEMBLED_CHARS = 128 * 1024 * 1024;

/** Native Messaging の 1 フレームを作る。4 バイト UInt32LE の長さ + UTF-8 JSON */
export function encodeFrame(message: unknown): Buffer {
  const body = Buffer.from(JSON.stringify(message), 'utf8');
  if (body.length > MCP_HOST_TO_EXT_MAX_BYTES) {
    throw new Error(`拡張へのメッセージが上限 (${MCP_HOST_TO_EXT_MAX_BYTES} バイト) を超えました: ${body.length} バイト`);
  }
  const frame = Buffer.alloc(4 + body.length);
  frame.writeUInt32LE(body.length, 0);
  body.copy(frame, 4);
  return frame;
}

/**
 * 受信したバイト列を、長さの付いたフレームに切り分ける。
 * 1 回の data イベントで複数のフレームが届く場合も、途中で切れる場合も扱う。
 * 長さが上限を超えるとフレームの位置を失うので例外にする。JSON が壊れたフレームは、位置は確かなので捨てて続ける。
 */
export class FrameDecoder {
  private buffer: Buffer = Buffer.alloc(0);

  /** @param onInvalid 壊れた JSON のフレームを捨てたときに理由を渡す (省略可) */
  constructor(private readonly onInvalid?: (reason: string) => void) {}

  /** バイト列を足し、取り出せた完全なメッセージを返す */
  push(chunk: Buffer): unknown[] {
    this.buffer = this.buffer.length === 0 ? chunk : Buffer.concat([this.buffer, chunk]);
    const messages: unknown[] = [];
    while (this.buffer.length >= 4) {
      const length = this.buffer.readUInt32LE(0);
      if (length > EXT_TO_HOST_MAX_BYTES) {
        throw new Error(`拡張からのメッセージが大きすぎます: ${length} バイト`);
      }
      if (this.buffer.length < 4 + length) break;
      const body = this.buffer.subarray(4, 4 + length).toString('utf8');
      this.buffer = this.buffer.subarray(4 + length);
      try {
        messages.push(JSON.parse(body));
      } catch {
        this.onInvalid?.('JSON が壊れたフレームを捨てました');
      }
    }
    return messages;
  }
}

/** 拡張が RPC に失敗のエラーを返したときの例外 (`McpRpcError` と同じ内容) */
export class RpcFailure extends Error {
  readonly code: McpRpcError['code'];

  constructor(error: McpRpcError) {
    super(error.message);
    this.name = 'RpcFailure';
    this.code = error.code;
  }
}

/** 拡張が時間内に応答しなかったときの例外 */
export class RpcTimeoutError extends Error {
  constructor(method: string, timeoutMs: number) {
    super(`拡張の応答がありません (${method}, ${timeoutMs} ms)`);
    this.name = 'RpcTimeoutError';
  }
}

/** 拡張との接続が切れた (stdin が閉じた) ときの例外 */
export class NativeClosedError extends Error {
  constructor() {
    super('PostShelf を開いた Chrome との接続が切れました');
    this.name = 'NativeClosedError';
  }
}

interface PendingRpc {
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  timer: NodeJS.Timeout;
  /** chunked 応答のとき、全チャンク数 (rpc_response が届くまでは undefined) */
  expectedTotal?: number;
}

/** 拡張から届いた、分割応答 (`rpc_chunk`) の途中経過 */
interface ChunkBuffer {
  parts: Map<number, string>;
  total?: number;
  chars: number;
}

export interface NativeConnectionOptions {
  input: Readable;
  output: { write(chunk: Buffer): boolean };
  /** RPC 以外のメッセージ (config・rotate_token) を受ける */
  onMessage: (message: ExtensionToHostMessage) => void;
  /** stdin が閉じた (Chrome が切断した) ときに 1 回だけ呼ぶ */
  onClose: () => void;
  /** 無視したメッセージなどをログに出す関数 (stdout には書かない) */
  log?: (message: string) => void;
  timeoutMs?: number;
  /** 分割応答を組み立てる合計文字数の上限 (テストで小さくする) */
  maxAssembledChars?: number;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** チャンクの番号と総数の検査。0 <= index < total、total は 1..MAX_CHUNK_COUNT の整数 */
function isValidChunkPosition(index: unknown, total: unknown): boolean {
  return (
    Number.isInteger(index) &&
    Number.isInteger(total) &&
    (total as number) >= 1 &&
    (total as number) <= MAX_CHUNK_COUNT &&
    (index as number) >= 0 &&
    (index as number) < (total as number)
  );
}

/**
 * stdin/stdout 上の Native Messaging 接続。
 * 拡張への RPC 要求を id で管理し、応答または分割応答を組み立てて返す。
 */
export class NativeConnection {
  private readonly decoder: FrameDecoder;
  private readonly pending = new Map<string, PendingRpc>();
  private readonly chunks = new Map<string, ChunkBuffer>();
  private closed = false;
  private readonly timeoutMs: number;
  private readonly maxAssembledChars: number;

  constructor(private readonly options: NativeConnectionOptions) {
    this.timeoutMs = options.timeoutMs ?? MCP_RPC_TIMEOUT_MS;
    this.maxAssembledChars = options.maxAssembledChars ?? MAX_ASSEMBLED_CHARS;
    this.decoder = new FrameDecoder((reason) => this.options.log?.(reason));
  }

  /** 受信を始める。stdin の終了で onClose を呼ぶ */
  start(): void {
    this.options.input.on('data', (chunk: Buffer) => this.handleData(chunk));
    this.options.input.on('end', () => this.close());
    this.options.input.on('close', () => this.close());
    this.options.input.on('error', () => this.close());
  }

  /** 拡張へメッセージを送る。上限超えは送らずに例外にする */
  send(message: HostToExtensionMessage): void {
    if (this.closed) throw new NativeClosedError();
    this.options.output.write(encodeFrame(message));
  }

  /** 拡張に RPC を 1 回送り、応答を待つ。分割応答は組み立ててから返す */
  rpc<M extends McpRpcMethod>(method: M, params: McpRpcMap[M]['params']): Promise<unknown> {
    if (this.closed) return Promise.reject(new NativeClosedError());
    const id = randomUUID();
    return new Promise<unknown>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.finish(id);
        reject(new RpcTimeoutError(method, this.timeoutMs));
      }, this.timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      try {
        this.send({ type: 'rpc_request', id, method, params } as HostToExtensionMessage);
      } catch (error) {
        this.finish(id);
        reject(error as Error);
      }
    });
  }

  /** 接続を閉じ、待っている RPC をすべて失敗させる。2 回目以降は何もしない */
  close(): void {
    if (this.closed) return;
    this.closed = true;
    for (const id of [...this.pending.keys()]) {
      const entry = this.pending.get(id);
      this.finish(id);
      entry?.reject(new NativeClosedError());
    }
    this.chunks.clear();
    this.options.onClose();
  }

  private handleData(chunk: Buffer): void {
    let messages: unknown[];
    try {
      messages = this.decoder.push(chunk);
    } catch {
      // フレームの位置を失ったら、以降は信用できないので接続ごと閉じる
      this.close();
      return;
    }
    for (const raw of messages) this.handleRaw(raw);
  }

  /** 1 件のメッセージを処理する。形が不正なものは捨ててログに残し、例外を外へ出さない */
  private handleRaw(raw: unknown): void {
    if (!isObject(raw) || typeof raw.type !== 'string') {
      this.options.log?.('型の分からないメッセージを無視しました');
      return;
    }
    try {
      if (raw.type === 'rpc_chunk') {
        this.handleChunk(raw);
      } else if (raw.type === 'rpc_response') {
        this.handleResponse(raw);
      } else {
        this.options.onMessage(raw as unknown as ExtensionToHostMessage);
      }
    } catch (error) {
      this.options.log?.(`メッセージの処理に失敗: ${(error as Error).message}`);
    }
  }

  private handleResponse(message: Record<string, unknown>): void {
    if (typeof message.id !== 'string') return;
    const entry = this.pending.get(message.id);
    if (!entry) return; // タイムアウト後の遅い応答は捨てる
    if (message.ok !== true) {
      this.finish(message.id);
      const error = isObject(message.error) ? message.error : {};
      entry.reject(
        new RpcFailure({
          code: (typeof error.code === 'string' ? error.code : 'INTERNAL_ERROR') as McpRpcError['code'],
          message: typeof error.message === 'string' ? error.message : '拡張からエラーが返りました',
        }),
      );
      return;
    }
    const result = message.result;
    if (isObject(result) && result.chunked === true) {
      // 分割応答: 全チャンクが届いたら組み立てて返す (チャンクは rpc_response より先に届くこともある)
      if (!isValidTotal(result.total)) {
        this.failChunked(message.id, entry, new Error('分割応答の総数が不正です'));
        return;
      }
      const buffer = this.bufferFor(message.id);
      if (buffer.total !== undefined && buffer.total !== result.total) {
        this.failChunked(message.id, entry, new Error('分割応答の総数が一致しません'));
        return;
      }
      buffer.total = result.total;
      entry.expectedTotal = result.total;
      this.tryAssemble(message.id);
      return;
    }
    this.finish(message.id);
    entry.resolve(result);
  }

  private handleChunk(message: Record<string, unknown>): void {
    if (typeof message.id !== 'string') return;
    const entry = this.pending.get(message.id);
    if (!entry) return; // 応答を待っていない (タイムアウト済みなど) チャンクは捨てる
    const { index, total, data } = message;
    if (!isValidChunkPosition(index, total) || typeof data !== 'string') {
      this.failChunked(message.id, entry, new Error('分割応答のチャンクが不正です'));
      return;
    }
    const buffer = this.bufferFor(message.id);
    if (buffer.total !== undefined && buffer.total !== total) {
      this.failChunked(message.id, entry, new Error('分割応答の総数が一致しません'));
      return;
    }
    if (buffer.parts.has(index as number)) {
      this.failChunked(message.id, entry, new Error('分割応答のチャンクが重複しています'));
      return;
    }
    buffer.chars += data.length;
    if (buffer.chars > this.maxAssembledChars) {
      this.failChunked(message.id, entry, new Error('分割応答が大きすぎます'));
      return;
    }
    buffer.parts.set(index as number, data);
    buffer.total = total as number;
    this.tryAssemble(message.id);
  }

  private bufferFor(id: string): ChunkBuffer {
    let buffer = this.chunks.get(id);
    if (!buffer) {
      buffer = { parts: new Map<number, string>(), chars: 0 };
      this.chunks.set(id, buffer);
    }
    return buffer;
  }

  /** 全チャンクがそろったら、番号順に連結して JSON として解釈し、RPC を完了する */
  private tryAssemble(id: string): void {
    const entry = this.pending.get(id);
    const buffer = this.chunks.get(id);
    if (!entry || !buffer || entry.expectedTotal === undefined) return;
    if (buffer.parts.size < entry.expectedTotal) return;
    const ordered: string[] = [];
    for (let i = 0; i < entry.expectedTotal; i++) {
      const part = buffer.parts.get(i);
      if (part === undefined) {
        this.failChunked(id, entry, new Error('分割応答のチャンクが欠けています'));
        return;
      }
      ordered.push(part);
    }
    this.finish(id);
    try {
      entry.resolve(JSON.parse(ordered.join('')));
    } catch {
      entry.reject(new Error('分割応答の JSON が壊れています'));
    }
  }

  /** 分割応答の失敗: チャンクを捨てて RPC を失敗させる */
  private failChunked(id: string, entry: PendingRpc, error: Error): void {
    this.finish(id);
    entry.reject(error);
  }

  /** 待ちの RPC とチャンクの後始末 (タイマーを止め、記録を消す) */
  private finish(id: string): void {
    const entry = this.pending.get(id);
    if (entry) clearTimeout(entry.timer);
    this.pending.delete(id);
    this.chunks.delete(id);
  }
}

function isValidTotal(total: unknown): total is number {
  return Number.isInteger(total) && (total as number) >= 1 && (total as number) <= MAX_CHUNK_COUNT;
}
