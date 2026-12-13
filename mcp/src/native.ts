import { randomUUID } from 'node:crypto';
import type { Readable } from 'node:stream';
import {
  MCP_EXPORT_MAX_BYTES,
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

/**
 * 分割応答 1 個のチャンク (1 メッセージ) の UTF-8 バイト数の上限。拡張→ホストの 1 メッセージの上限 (64 MB) より小さく保つ。
 */
export const MAX_CHUNK_BYTES = 16 * 1024 * 1024;

/**
 * 分割応答 1 件を組み立てた後の UTF-8 バイト数の上限 (書き出し全体)。
 * `postshelf://export` の本文は、JSON-RPC 応答の `contents[0].text` として JSON エスケープされ、最悪で約 2 倍になる。
 * stdio.ts の応答上限 (256 MiB) の中に、エスケープと外側の JSON-RPC の枠が収まるよう 100 MiB に抑える
 * (この値の 2 倍 + 枠 < MAX_RELAY_BODY_BYTES を test/native-chunk-size-limits.test.ts で確かめる)。
 */
export const MAX_ASSEMBLED_BYTES = MCP_EXPORT_MAX_BYTES;

/** 待っている分割応答すべてを合わせた UTF-8 バイト数の上限 (同時に多くの応答で、メモリを使い切らないため)。組み立ての上限と同じ */
export const MAX_CHUNK_BUDGET_BYTES = MAX_ASSEMBLED_BYTES;

/** Native Messaging の 1 フレームを作る。4 バイト UInt32LE の長さ + UTF-8 JSON */
export function encodeFrame(message: unknown): Buffer {
  const json = JSON.stringify(message);
  // 先にバイト数を数えて上限を確かめ、1 つのバッファへ直接書く (本体だけのバッファを作ってコピーし直さない)
  const length = Buffer.byteLength(json, 'utf8');
  if (length > MCP_HOST_TO_EXT_MAX_BYTES) {
    throw new Error(`拡張へのメッセージが上限 (${MCP_HOST_TO_EXT_MAX_BYTES} バイト) を超えました: ${length} バイト`);
  }
  // allocUnsafe でも、長さの 4 バイトと本体の length バイトで全体を書き切るので、未初期化の領域は残らない
  const frame = Buffer.allocUnsafe(4 + length);
  frame.writeUInt32LE(length, 0);
  frame.write(json, 4, length, 'utf8');
  return frame;
}

/**
 * 分割応答を組み立てた、検査済みの JSON の本文 (RpcSendOptions.rawJson のとき)。
 * 書き出しのように、受け取った JSON をそのまま返す用途で、解釈した値を持ち続けることと文字列への戻しを省くために使う
 */
export class RawJsonText {
  constructor(readonly text: string) {}
}

/**
 * 受信したバイト列を、長さの付いたフレームに切り分ける。
 * 長さの 4 バイトと本体は、届いたバイトを宛先の位置へ直接コピーする (届くたびに全体を連結し直さない)。
 * 長さが上限を超えるとフレームの位置を失うので例外にする。JSON が壊れたフレームは、位置は確かなので捨てて続ける。
 */
export class FrameDecoder {
  private readonly header = Buffer.alloc(4);
  private headerFilled = 0;
  /** 読み込み中のフレームの本体。ヘッダーを読み終えたときに長さ分だけ確保する */
  private body: Buffer | undefined;
  private bodyFilled = 0;

  /** @param onInvalid 壊れた JSON のフレームを捨てたときに理由を渡す (省略可) */
  constructor(private readonly onInvalid?: (reason: string) => void) {}

  /** バイト列を足し、取り出せた完全なメッセージを返す */
  push(chunk: Buffer): unknown[] {
    const messages: unknown[] = [];
    let position = 0;
    while (position < chunk.length) {
      if (this.body === undefined) {
        const take = Math.min(4 - this.headerFilled, chunk.length - position);
        chunk.copy(this.header, this.headerFilled, position, position + take);
        this.headerFilled += take;
        position += take;
        if (this.headerFilled < 4) break;
        const length = this.header.readUInt32LE(0);
        if (length > EXT_TO_HOST_MAX_BYTES) {
          throw new Error(`拡張からのメッセージが大きすぎます: ${length} バイト`);
        }
        // ゼロ埋めは省く: 本体は length バイトすべてを受け取るまで completeFrame で読まないので、未初期化の領域は読まれない
        this.body = Buffer.allocUnsafe(length);
        this.bodyFilled = 0;
        this.headerFilled = 0;
      }
      const bodyLength = this.body.length;
      if (this.bodyFilled < bodyLength) {
        const take = Math.min(bodyLength - this.bodyFilled, chunk.length - position);
        chunk.copy(this.body, this.bodyFilled, position, position + take);
        this.bodyFilled += take;
        position += take;
      }
      if (this.bodyFilled === bodyLength) {
        this.completeFrame(messages);
      }
    }
    return messages;
  }

  /** 本体がそろったフレームを JSON として読む。壊れていれば捨てる */
  private completeFrame(messages: unknown[]): void {
    const body = this.body!;
    this.body = undefined;
    this.bodyFilled = 0;
    try {
      messages.push(JSON.parse(body.toString('utf8')));
    } catch {
      this.onInvalid?.('JSON が壊れたフレームを捨てました');
    }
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

/** 同時に進行する RPC が上限に達しているときの例外 (要求は送らない) */
export class RpcBusyError extends Error {
  constructor() {
    super('PostShelf の処理が混み合っています。少し待ってから、もう一度試してください');
    this.name = 'RpcBusyError';
  }
}

/** 拡張へ書く直前に送信の許可が無くなったため、送らずに拒否したときの例外 */
export class RpcNotSentError extends Error {
  constructor() {
    super('拡張へ送る前に、資格情報か接続が無効になりました');
    this.name = 'RpcNotSentError';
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
  /** 分割応答を JSON として解釈せず、RawJsonText で返す */
  rawJson: boolean;
}

/** 拡張から届いた、分割応答 (`rpc_chunk`) の途中経過 */
interface ChunkBuffer {
  parts: Map<number, string>;
  total?: number;
  /** 受け取ったチャンクの UTF-8 バイト数の合計 (全体の予算から引く量) */
  bytes: number;
}

/** 送信待ちのフレームの上限 (件数・合計バイト)。超えた送信は拒否する */
export const MAX_OUTBOX_FRAMES = 64;
export const MAX_OUTBOX_BYTES = 8 * 1024 * 1024;

/** 送信待ちの 1 件。rpc_request なら、その RPC の id (期限切れ・切断で外すため) */
interface OutboxEntry {
  rpcId?: string;
  frame: Buffer;
  /** 実際に書く直前に呼ぶ。false なら書かず、対応する RPC を拒否する */
  beforeSend?: () => boolean;
}

/** RPC の送信オプション。beforeSend は、拡張へ書く直前 (背圧で待った後も含む) に 1 回呼ぶ */
export interface RpcSendOptions {
  beforeSend?: () => boolean;
  /**
   * 分割応答 (rpc_chunk) を、連結した文字列のまま RawJsonText で返す。
   * JSON.parse で全体が正しい JSON かは確かめ (壊れていれば拒否する)、解釈した値は捨てる。
   * 書き出しのように JSON 文字列をそのまま渡す用途で、数百 MB になりうる JSON.stringify での再変換を省く。
   * 分割でない応答は、これまでどおり値で返す
   */
  rawJson?: boolean;
}

/**
 * 接続が閉じたきっかけ。ログで終了の経路を見分けるため。
 * stdin_end: stdin の終わり (Chrome の切断)、stdin_close / stdin_error: stdin の close・エラー、
 * stdout_error: stdout への書き込みエラー、bad_frame: フレームの位置を失った、requested: ホスト自身が閉じた
 */
export type NativeCloseReason =
  | 'stdin_end'
  | 'stdin_close'
  | 'stdin_error'
  | 'stdout_error'
  | 'bad_frame'
  | 'requested';

/**
 * ログ (log.txt と stderr) に出してよいエラーのコード。これ以外は出さない。
 * code は依存ライブラリや受信データ (拡張の RpcFailure など) が任意の文字列を入れうるため、形ではなく一覧で絞る
 */
const LOGGABLE_ERROR_CODES: ReadonlySet<string> = new Set([
  'EACCES',
  'EADDRINUSE',
  'EADDRNOTAVAIL',
  'EAGAIN',
  'EBADF',
  'EBUSY',
  'ECONNABORTED',
  'ECONNREFUSED',
  'ECONNRESET',
  'EEXIST',
  'EHOSTUNREACH',
  'EINVAL',
  'EIO',
  'EISDIR',
  'ELOOP',
  'EMFILE',
  'ENETUNREACH',
  'ENFILE',
  'ENOENT',
  'ENOSPC',
  'ENOTCONN',
  'ENOTDIR',
  'EOF',
  'EPERM',
  'EPIPE',
  'EROFS',
  'ETIMEDOUT',
  'ERR_STREAM_DESTROYED',
  'ERR_STREAM_PREMATURE_CLOSE',
  'ERR_STREAM_WRITE_AFTER_END',
  'SOCKET_CHANGED',
]);

/** ログに出す、例外の短い識別子 (EPIPE などのコード)。一覧に無いコードと、メッセージ・名前は出さない */
export function errorCodeForLog(error: unknown): string | undefined {
  const code = (error as { code?: unknown } | undefined)?.code;
  return typeof code === 'string' && LOGGABLE_ERROR_CODES.has(code) ? code : undefined;
}

/** ログの行の末尾に付ける、例外の識別子の注記。一覧に無ければ空 */
export function errorCodeSuffix(error: unknown): string {
  const code = errorCodeForLog(error);
  return code !== undefined ? ` (${code})` : '';
}

/** 同時に進行できる RPC の数の上限。超えた要求は送らずに即座に拒否する (拡張の応答待ちが積み上がらないように) */
export const MAX_IN_FLIGHT_RPCS = 32;

export interface NativeConnectionOptions {
  input: Readable;
  /** stdout への書き込み。write が false を返したら、once('drain') を待ってから次のフレームを書く */
  output: {
    write(chunk: Buffer): boolean;
    once?: (event: 'drain', listener: () => void) => unknown;
    on?: (event: 'error', listener: () => void) => unknown;
  };
  /** RPC 以外のメッセージ (config・rotate_token) を受ける */
  onMessage: (message: ExtensionToHostMessage) => void;
  /** stdin が閉じた (Chrome が切断した) ときに 1 回だけ呼ぶ。reason は閉じたきっかけ、detail はエラーのコードなど */
  onClose: (reason: NativeCloseReason, detail?: string) => void;
  /** 無視したメッセージなどをログに出す関数 (stdout には書かない) */
  log?: (message: string) => void;
  timeoutMs?: number;
  /** 分割応答 1 件のチャンク 1 個の UTF-8 バイト数の上限 (テストで小さくする) */
  maxChunkBytes?: number;
  /** 分割応答 1 件を組み立てる UTF-8 バイト数の上限 (テストで小さくする) */
  maxAssembledBytes?: number;
  /** 待っている分割応答すべての UTF-8 バイト数の上限 (テストで小さくする) */
  maxChunkBudgetBytes?: number;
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

/** 文字列全体が正しい JSON か (rawJson の分割応答の検査)。解釈した値は返さず、呼び出し側に残さない */
function isValidJson(text: string): boolean {
  try {
    JSON.parse(text);
    return true;
  } catch {
    return false;
  }
}

function isValidTotal(total: unknown): total is number {
  return Number.isInteger(total) && (total as number) >= 1 && (total as number) <= MAX_CHUNK_COUNT;
}

/**
 * stdin/stdout 上の Native Messaging 接続。
 * 拡張への RPC 要求を id で管理し、応答または分割応答を組み立てて返す。
 */
export class NativeConnection {
  private readonly decoder: FrameDecoder;
  private readonly pending = new Map<string, PendingRpc>();
  private readonly chunks = new Map<string, ChunkBuffer>();
  /** 待っている分割応答が使っている UTF-8 バイト数の合計 */
  private chunkBytesInUse = 0;
  private closed = false;
  /** stdout の背圧で、まだ書けていないフレーム (書いた順に送る) */
  private readonly outbox: OutboxEntry[] = [];
  /** 送信待ちのフレームの合計バイト数 */
  private outboxBytes = 0;
  /** stdout が満杯で、drain を待っている間 true */
  private waitingDrain = false;
  private readonly timeoutMs: number;
  private readonly maxChunkBytes: number;
  private readonly maxAssembledBytes: number;
  private readonly maxChunkBudgetBytes: number;

  constructor(private readonly options: NativeConnectionOptions) {
    this.timeoutMs = options.timeoutMs ?? MCP_RPC_TIMEOUT_MS;
    this.maxChunkBytes = options.maxChunkBytes ?? MAX_CHUNK_BYTES;
    this.maxAssembledBytes = options.maxAssembledBytes ?? MAX_ASSEMBLED_BYTES;
    this.maxChunkBudgetBytes = options.maxChunkBudgetBytes ?? MAX_CHUNK_BUDGET_BYTES;
    this.decoder = new FrameDecoder((reason) => this.options.log?.(reason));
    // stdout の書き込みエラー (相手が閉じた等) は、接続の切断として扱う
    this.options.output.on?.('error', (error?: unknown) => this.close('stdout_error', errorCodeForLog(error)));
  }

  /** 受信を始める。stdin の終了で onClose を呼ぶ */
  start(): void {
    this.options.input.on('data', (chunk: Buffer) => this.handleData(chunk));
    this.options.input.on('end', () => this.close('stdin_end'));
    this.options.input.on('close', () => this.close('stdin_close'));
    this.options.input.on('error', (error: unknown) => this.close('stdin_error', errorCodeForLog(error)));
  }

  /** 拡張へメッセージを送る。上限超えは送らずに例外にする */
  send(message: HostToExtensionMessage, rpcId?: string, beforeSend?: () => boolean): void {
    if (this.closed) throw new NativeClosedError();
    const frame = encodeFrame(message);
    if (this.outbox.length >= MAX_OUTBOX_FRAMES || this.outboxBytes + frame.length > MAX_OUTBOX_BYTES) {
      throw new Error('拡張への送信待ちが上限を超えました');
    }
    this.outbox.push({ rpcId, frame, beforeSend });
    this.outboxBytes += frame.length;
    this.flushOutbox();
  }

  /** 送信待ちに残っている、指定 RPC の要求を外す (期限切れ・切断のあとに送らないため) */
  private dropQueued(rpcId: string): void {
    for (let index = this.outbox.length - 1; index >= 0; index--) {
      const entry = this.outbox[index];
      if (entry.rpcId !== rpcId) continue;
      this.outbox.splice(index, 1);
      this.outboxBytes -= entry.frame.length;
    }
  }

  /** まだ送っていない RPC を、送らずに拒否する (待ちの記録とタイマーも片付ける) */
  private rejectUnsent(id: string): void {
    const entry = this.pending.get(id);
    if (!entry) return;
    this.finish(id);
    entry.reject(new RpcNotSentError());
  }

  /**
   * 送信キューを書けるだけ書く。write が false を返したら止め、drain の後に続きを書く。
   * once が無い出力では待てないので、止めずに書き続ける (テストの模擬など)。
   */
  private flushOutbox(): void {
    while (!this.waitingDrain && !this.closed && this.outbox.length > 0) {
      const entry = this.outbox.shift() as OutboxEntry;
      this.outboxBytes -= entry.frame.length;
      // 背圧で待つ間に資格情報が無効になった要求は、書かずに拒否する (旧トークンの要求を拡張へ届けないため)
      if (entry.beforeSend && !entry.beforeSend()) {
        if (entry.rpcId !== undefined) this.rejectUnsent(entry.rpcId);
        continue;
      }
      const writable = this.options.output.write(entry.frame);
      if (!writable && this.options.output.once) {
        this.waitingDrain = true;
        this.options.output.once('drain', () => {
          this.waitingDrain = false;
          this.flushOutbox();
        });
      }
    }
  }

  /** 拡張に RPC を 1 回送り、応答を待つ。分割応答は組み立ててから返す */
  rpc<M extends McpRpcMethod>(
    method: M,
    params: McpRpcMap[M]['params'],
    options: RpcSendOptions = {},
  ): Promise<unknown> {
    if (this.closed) return Promise.reject(new NativeClosedError());
    if (this.pending.size >= MAX_IN_FLIGHT_RPCS) return Promise.reject(new RpcBusyError());
    const id = randomUUID();
    // 拡張が保存・送信を止める期限を、ホストのタイムアウトと同じ絶対時刻で渡す
    const deadlineMs = Date.now() + this.timeoutMs;
    return new Promise<unknown>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.finish(id);
        reject(new RpcTimeoutError(method, this.timeoutMs));
      }, this.timeoutMs);
      this.pending.set(id, { resolve, reject, timer, rawJson: options.rawJson === true });
      try {
        const message = { type: 'rpc_request', id, method, params, deadlineMs } as HostToExtensionMessage;
        this.send(message, id, options.beforeSend);
      } catch (error) {
        this.finish(id);
        reject(error as Error);
      }
    });
  }

  /** 接続を閉じ、待っている RPC をすべて失敗させる。2 回目以降は何もしない */
  close(reason: NativeCloseReason = 'requested', detail?: string): void {
    if (this.closed) return;
    this.closed = true;
    for (const id of [...this.pending.keys()]) {
      const entry = this.pending.get(id);
      this.finish(id);
      entry?.reject(new NativeClosedError());
    }
    this.chunks.clear();
    this.chunkBytesInUse = 0;
    this.options.onClose(reason, detail);
  }

  private handleData(chunk: Buffer): void {
    let messages: unknown[];
    try {
      messages = this.decoder.push(chunk);
    } catch {
      // フレームの位置を失ったら、以降は信用できないので接続ごと閉じる
      this.close('bad_frame');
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
      // メッセージは出さない。受信したメッセージの値 (本文など) が入りうるため
      this.options.log?.(`メッセージの処理に失敗${errorCodeSuffix(error)}`);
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
    // 上限は文字数ではなく UTF-8 のバイト数で数える (日本語などは 1 文字が複数バイトになるため)
    const bytes = Buffer.byteLength(data, 'utf8');
    if (bytes > this.maxChunkBytes) {
      this.failChunked(message.id, entry, new Error('分割応答のチャンクが大きすぎます'));
      return;
    }
    if (buffer.bytes + bytes > this.maxAssembledBytes) {
      this.failChunked(message.id, entry, new Error('分割応答が大きすぎます'));
      return;
    }
    if (this.chunkBytesInUse + bytes > this.maxChunkBudgetBytes) {
      this.failChunked(message.id, entry, new Error('待っている分割応答が多すぎます'));
      return;
    }
    buffer.bytes += bytes;
    this.chunkBytesInUse += bytes;
    buffer.parts.set(index as number, data);
    buffer.total = total as number;
    this.tryAssemble(message.id);
  }

  private bufferFor(id: string): ChunkBuffer {
    let buffer = this.chunks.get(id);
    if (!buffer) {
      buffer = { parts: new Map<number, string>(), bytes: 0 };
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
    const text = ordered.join('');
    if (entry.rawJson) {
      // 壊れた JSON を返さないよう、rawJson でも JSON.parse で全体を検査する。
      // 解釈した値は持たずに捨て (すぐ GC できる)、JSON.stringify での作り直しはせず、受け取った文字列を返す
      if (!isValidJson(text)) {
        entry.reject(new Error('分割応答の JSON が壊れています'));
        return;
      }
      entry.resolve(new RawJsonText(text));
      return;
    }
    try {
      entry.resolve(JSON.parse(text));
    } catch {
      entry.reject(new Error('分割応答の JSON が壊れています'));
    }
  }

  /** 分割応答の失敗: チャンクを捨てて RPC を失敗させる */
  private failChunked(id: string, entry: PendingRpc, error: Error): void {
    this.finish(id);
    entry.reject(error);
  }

  /** 待ちの RPC とチャンクの後始末 (タイマーを止め、記録と使っている予算を戻す) */
  private finish(id: string): void {
    const entry = this.pending.get(id);
    if (entry) clearTimeout(entry.timer);
    this.pending.delete(id);
    this.dropQueued(id);
    const buffer = this.chunks.get(id);
    if (buffer) {
      this.chunkBytesInUse -= buffer.bytes;
      this.chunks.delete(id);
    }
  }
}
