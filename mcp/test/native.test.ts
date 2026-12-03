// 版: v86
// native.ts: 4 バイト長フレーミング、分割受信、上限、分割応答の組み立て、タイムアウト、切断。
import { PassThrough, Writable } from 'node:stream';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  EXT_TO_HOST_MAX_BYTES,
  FrameDecoder,
  MAX_IN_FLIGHT_RPCS,
  NativeClosedError,
  NativeConnection,
  RpcBusyError,
  RpcFailure,
  RpcNotSentError,
  RpcTimeoutError,
  encodeFrame,
} from '../src/native.js';
import type { HostToExtensionMessage } from '../../src/shared/mcpprotocol.js';
import { rawFrame } from './helpers.js';

/** 書き込まれたフレームを全部デコードして返す */
function collectOutput(): { output: Writable; messages: () => unknown[] } {
  const chunks: Buffer[] = [];
  const output = new Writable({
    write(chunk: Buffer, _encoding, callback) {
      chunks.push(chunk);
      callback();
    },
  });
  return {
    output,
    messages: () => new FrameDecoder().push(Buffer.concat(chunks)),
  };
}

/** 入力に流したあと、データイベントを処理させる */
async function flush(): Promise<void> {
  await new Promise((resolve) => setImmediate(resolve));
}

afterEach(() => {
  vi.useRealTimers();
});

describe('フレーミング', () => {
  it('長さを UInt32LE で先頭 4 バイトに書く', () => {
    const frame = encodeFrame({ text: '日本語' });
    const body = Buffer.from(JSON.stringify({ text: '日本語' }), 'utf8');
    expect(frame.readUInt32LE(0)).toBe(body.length);
    expect(frame.subarray(4).toString('utf8')).toBe(body.toString('utf8'));
  });

  it('分割して届いたフレームを、揃ってから 1 件として返す', () => {
    const frame = rawFrame({ type: 'config', protocolVersion: 1, port: 17322, tailscale: false });
    const decoder = new FrameDecoder();
    expect(decoder.push(frame.subarray(0, 2))).toEqual([]);
    expect(decoder.push(frame.subarray(2, 9))).toEqual([]);
    expect(decoder.push(frame.subarray(9))).toEqual([
      { type: 'config', protocolVersion: 1, port: 17322, tailscale: false },
    ]);
  });

  it('1 回の受信に複数のフレームが入っていても全部取り出す', () => {
    const decoder = new FrameDecoder();
    const both = Buffer.concat([rawFrame({ n: 1 }), rawFrame({ n: 2 })]);
    expect(decoder.push(both)).toEqual([{ n: 1 }, { n: 2 }]);
  });

  it('送信は 1 MB を超えると拒否する', () => {
    expect(() => encodeFrame({ text: 'x'.repeat(1024 * 1024) })).toThrow();
  });

  it('受信で 64 MB を超える長さは拒否する', () => {
    const header = Buffer.alloc(4);
    header.writeUInt32LE(EXT_TO_HOST_MAX_BYTES + 1, 0);
    expect(() => new FrameDecoder().push(header)).toThrow();
  });
});

describe('NativeConnection', () => {
  it('RPC 要求に一意の id を付けて送り、応答で解決する', async () => {
    const input = new PassThrough();
    const { output, messages } = collectOutput();
    const connection = new NativeConnection({ input, output, onMessage: () => undefined, onClose: () => undefined });
    connection.start();

    const pending = connection.rpc('list_accounts', {});
    const [request] = messages() as { id: string; method: string }[];
    expect(request.method).toBe('list_accounts');

    input.write(rawFrame({ type: 'rpc_response', id: request.id, ok: true, result: { accounts: [] } }));
    await expect(pending).resolves.toEqual({ accounts: [] });
  });

  it('RPC 要求には、ホストのタイムアウトと同じ絶対期限 (deadlineMs) を付けて送る', () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    try {
      vi.setSystemTime(new Date('2026-12-03T00:00:00.000Z'));
      const input = new PassThrough();
      const { output, messages } = collectOutput();
      const connection = new NativeConnection({
        input,
        output,
        timeoutMs: 10_000,
        onMessage: () => undefined,
        onClose: () => undefined,
      });
      connection.start();

      void connection.rpc('list_folders', {}).catch(() => undefined);
      const [request] = messages() as { type: string; deadlineMs: number }[];

      expect(request.type).toBe('rpc_request');
      expect(request.deadlineMs).toBe(Date.parse('2026-12-03T00:00:00.000Z') + 10_000);
    } finally {
      vi.useRealTimers();
    }
  });

  it('同時に進行する RPC が上限 (32 件) に達したら、33 件目は送らずに即座に拒否する', async () => {
    const input = new PassThrough();
    const { output, messages } = collectOutput();
    const connection = new NativeConnection({ input, output, onMessage: () => undefined, onClose: () => undefined });
    connection.start();

    // 応答を返さない RPC を上限まで積む (後で close して、待っている分をまとめて拒否する)
    const held: Promise<unknown>[] = [];
    for (let index = 0; index < MAX_IN_FLIGHT_RPCS; index++) {
      held.push(connection.rpc('list_accounts', {}));
    }
    const sentBefore = messages().length;

    await expect(connection.rpc('list_accounts', {})).rejects.toBeInstanceOf(RpcBusyError);
    expect(messages().length).toBe(sentBefore);

    connection.close();
    for (const pending of held) await expect(pending).rejects.toBeInstanceOf(NativeClosedError);
  });

  it('stdout が満杯 (write が false) なら、drain の後に続きのフレームを書く', async () => {
    const written: Buffer[] = [];
    let onDrain: (() => void) | undefined;
    // 1 件目の書き込みは「満杯」を返す。drain を出すまで、次のフレームを書いてはいけない
    const output = {
      write: (chunk: Buffer) => {
        written.push(chunk);
        return written.length > 1;
      },
      once: (_event: 'drain', listener: () => void) => {
        onDrain = listener;
      },
    };
    const input = new PassThrough();
    const connection = new NativeConnection({ input, output, onMessage: () => undefined, onClose: () => undefined });
    connection.start();

    const first = connection.rpc('list_accounts', {});
    const second = connection.rpc('list_folders', {});
    expect(written.length).toBe(1);

    onDrain?.();
    expect(written.length).toBe(2);
    const decoded = new FrameDecoder().push(Buffer.concat(written)) as { method: string }[];
    expect(decoded.map((message) => message.method)).toEqual(['list_accounts', 'list_folders']);

    connection.close();
    await expect(first).rejects.toBeInstanceOf(NativeClosedError);
    await expect(second).rejects.toBeInstanceOf(NativeClosedError);
  });

  it('拡張のエラー応答は RpcFailure で拒否する', async () => {
    const input = new PassThrough();
    const { output, messages } = collectOutput();
    const connection = new NativeConnection({ input, output, onMessage: () => undefined, onClose: () => undefined });
    connection.start();

    const pending = connection.rpc('add_to_folders', { accountId: 'acc', tweetIds: ['1'], folderIds: ['f'] });
    const [request] = messages() as { id: string }[];
    input.write(
      rawFrame({ type: 'rpc_response', id: request.id, ok: false, error: { code: 'WRITE_DISABLED', message: '書き込み不可' } }),
    );
    const error = await pending.catch((e: unknown) => e);
    expect(error).toBeInstanceOf(RpcFailure);
    expect((error as RpcFailure).code).toBe('WRITE_DISABLED');
  });

  it('分割応答は、チャンクが rpc_response より先に届いても組み立てる', async () => {
    const input = new PassThrough();
    const { output, messages } = collectOutput();
    const connection = new NativeConnection({ input, output, onMessage: () => undefined, onClose: () => undefined });
    connection.start();

    const pending = connection.rpc('export_data', {});
    const [request] = messages() as { id: string }[];
    const json = JSON.stringify({ accounts: [{ id: 'acc' }], note: '架空の本文' });
    const parts = [json.slice(0, 10), json.slice(10)];
    input.write(rawFrame({ type: 'rpc_chunk', id: request.id, index: 1, total: 2, data: parts[1] }));
    input.write(rawFrame({ type: 'rpc_chunk', id: request.id, index: 0, total: 2, data: parts[0] }));
    input.write(rawFrame({ type: 'rpc_response', id: request.id, ok: true, result: { chunked: true, total: 2 } }));
    await flush();
    await expect(pending).resolves.toEqual(JSON.parse(json));
  });

  it('分割応答は、rpc_response のあとに届くチャンクでも組み立てる', async () => {
    const input = new PassThrough();
    const { output, messages } = collectOutput();
    const connection = new NativeConnection({ input, output, onMessage: () => undefined, onClose: () => undefined });
    connection.start();

    const pending = connection.rpc('export_data', {});
    const [request] = messages() as { id: string }[];
    const json = JSON.stringify({ posts: 3 });
    input.write(rawFrame({ type: 'rpc_response', id: request.id, ok: true, result: { chunked: true, total: 2 } }));
    input.write(rawFrame({ type: 'rpc_chunk', id: request.id, index: 0, total: 2, data: json.slice(0, 4) }));
    input.write(rawFrame({ type: 'rpc_chunk', id: request.id, index: 1, total: 2, data: json.slice(4) }));
    await flush();
    await expect(pending).resolves.toEqual({ posts: 3 });
  });

  it('チャンクの途中でエラーが来たら、チャンクを捨てて拒否する', async () => {
    const input = new PassThrough();
    const { output, messages } = collectOutput();
    const connection = new NativeConnection({ input, output, onMessage: () => undefined, onClose: () => undefined });
    connection.start();

    const pending = connection.rpc('export_data', {});
    pending.catch(() => undefined); // 拒否が先に起きても未処理の警告にしない
    const [request] = messages() as { id: string }[];
    input.write(rawFrame({ type: 'rpc_chunk', id: request.id, index: 0, total: 2, data: '{"a"' }));
    input.write(rawFrame({ type: 'rpc_response', id: request.id, ok: false, error: { code: 'INTERNAL_ERROR', message: '失敗' } }));
    await flush();
    await expect(pending).rejects.toBeInstanceOf(RpcFailure);
  });

  it('チャンクの番号が重なると、RPC を失敗させる', async () => {
    const input = new PassThrough();
    const { output, messages } = collectOutput();
    const connection = new NativeConnection({ input, output, onMessage: () => undefined, onClose: () => undefined });
    connection.start();

    const pending = connection.rpc('export_data', {});
    pending.catch(() => undefined);
    const [request] = messages() as { id: string }[];
    input.write(rawFrame({ type: 'rpc_chunk', id: request.id, index: 0, total: 2, data: 'a' }));
    input.write(rawFrame({ type: 'rpc_chunk', id: request.id, index: 0, total: 2, data: 'a' }));
    await flush();
    await expect(pending).rejects.toThrow('重複');
  });

  it('10 秒を過ぎると、応答がなくてもタイムアウトで拒否する', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const input = new PassThrough();
    const { output } = collectOutput();
    const connection = new NativeConnection({ input, output, onMessage: () => undefined, onClose: () => undefined });
    connection.start();

    const pending = connection.rpc('list_folders', {});
    const outcome = pending.catch((e: unknown) => e);
    vi.advanceTimersByTime(9_999);
    let settled = false;
    void outcome.then(() => (settled = true));
    await flush();
    expect(settled).toBe(false);

    vi.advanceTimersByTime(1);
    expect(await outcome).toBeInstanceOf(RpcTimeoutError);
  });

  it('stdin が閉じると、待っている RPC を拒否し、コールバックを 1 回だけ呼ぶ', async () => {
    const input = new PassThrough();
    const { output } = collectOutput();
    const onClose = vi.fn();
    const connection = new NativeConnection({ input, output, onMessage: () => undefined, onClose });
    connection.start();

    const pending = connection.rpc('list_accounts', {});
    pending.catch(() => undefined);
    input.end();
    await flush();
    await expect(pending).rejects.toBeInstanceOf(NativeClosedError);
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('大きすぎる要求は送らず、RPC を拒否する', async () => {
    const input = new PassThrough();
    const { output, messages } = collectOutput();
    const connection = new NativeConnection({ input, output, onMessage: () => undefined, onClose: () => undefined });
    connection.start();

    await expect(connection.rpc('search_posts', { query: 'x'.repeat(1024 * 1024) })).rejects.toThrow('上限');
    expect(messages()).toEqual([]);
  });

  it('config と rotate_token は onMessage に渡す', async () => {
    const input = new PassThrough();
    const { output } = collectOutput();
    const onMessage = vi.fn();
    const connection = new NativeConnection({ input, output, onMessage, onClose: () => undefined });
    connection.start();

    input.write(rawFrame({ type: 'rotate_token', id: 'r1' }));
    await flush();
    expect(onMessage).toHaveBeenCalledWith({ type: 'rotate_token', id: 'r1' });
  });

  it('チャンクの総数が 0 や上限超えなら拒否する', async () => {
    const input = new PassThrough();
    const { output, messages } = collectOutput();
    const connection = new NativeConnection({ input, output, onMessage: () => undefined, onClose: () => undefined });
    connection.start();

    const pending = connection.rpc('export_data', {});
    pending.catch(() => undefined);
    const [request] = messages() as { id: string }[];
    input.write(rawFrame({ type: 'rpc_chunk', id: request.id, index: 0, total: 0, data: 'x' }));
    await flush();
    await expect(pending).rejects.toThrow('不正');
  });

  it('チャンクの番号が範囲外 (index >= total) なら拒否する', async () => {
    const input = new PassThrough();
    const { output, messages } = collectOutput();
    const connection = new NativeConnection({ input, output, onMessage: () => undefined, onClose: () => undefined });
    connection.start();

    const pending = connection.rpc('export_data', {});
    pending.catch(() => undefined);
    const [request] = messages() as { id: string }[];
    input.write(rawFrame({ type: 'rpc_chunk', id: request.id, index: 2, total: 2, data: 'x' }));
    await flush();
    await expect(pending).rejects.toThrow('不正');
  });

  it('途中で総数が変わったら拒否する', async () => {
    const input = new PassThrough();
    const { output, messages } = collectOutput();
    const connection = new NativeConnection({ input, output, onMessage: () => undefined, onClose: () => undefined });
    connection.start();

    const pending = connection.rpc('export_data', {});
    pending.catch(() => undefined);
    const [request] = messages() as { id: string }[];
    input.write(rawFrame({ type: 'rpc_chunk', id: request.id, index: 0, total: 2, data: 'a' }));
    input.write(rawFrame({ type: 'rpc_chunk', id: request.id, index: 1, total: 3, data: 'b' }));
    await flush();
    await expect(pending).rejects.toThrow('総数');
  });

  it('組み立て後の合計バイト数が上限を超えたら、即座に拒否する', async () => {
    const input = new PassThrough();
    const { output, messages } = collectOutput();
    const connection = new NativeConnection({
      input,
      output,
      onMessage: () => undefined,
      onClose: () => undefined,
      maxAssembledBytes: 10,
    });
    connection.start();

    const pending = connection.rpc('export_data', {});
    pending.catch(() => undefined);
    const [request] = messages() as { id: string }[];
    input.write(rawFrame({ type: 'rpc_chunk', id: request.id, index: 0, total: 2, data: '12345678' }));
    input.write(rawFrame({ type: 'rpc_chunk', id: request.id, index: 1, total: 2, data: '12345678' }));
    await flush();
    await expect(pending).rejects.toThrow('大きすぎます');
  });

  it('上限は文字数ではなく UTF-8 のバイト数で数える (日本語 3 文字は 9 バイト)', async () => {
    const input = new PassThrough();
    const { output, messages } = collectOutput();
    const connection = new NativeConnection({
      input,
      output,
      onMessage: () => undefined,
      onClose: () => undefined,
      maxAssembledBytes: 8,
    });
    connection.start();

    const pending = connection.rpc('export_data', {});
    pending.catch(() => undefined);
    const [request] = messages() as { id: string }[];
    // 文字数は 3 (上限 8 以下) だが、バイト数は 9 (上限超え)
    input.write(rawFrame({ type: 'rpc_chunk', id: request.id, index: 0, total: 1, data: 'あいう' }));
    input.write(rawFrame({ type: 'rpc_response', id: request.id, ok: true, result: { chunked: true, total: 1 } }));
    await flush();
    await expect(pending).rejects.toThrow('大きすぎます');
  });

  it('待っている分割応答を合わせた予算を超えたら、新しい RPC のチャンクを拒否する', async () => {
    const input = new PassThrough();
    const { output, messages } = collectOutput();
    const connection = new NativeConnection({
      input,
      output,
      onMessage: () => undefined,
      onClose: () => undefined,
      maxChunkBudgetBytes: 10,
    });
    connection.start();

    const first = connection.rpc('export_data', {});
    first.catch(() => undefined);
    const second = connection.rpc('export_data', {});
    second.catch(() => undefined);
    const [firstRequest, secondRequest] = messages() as { id: string }[];
    // 1 件目は途中まで (6 バイト) 待たせる
    input.write(rawFrame({ type: 'rpc_chunk', id: firstRequest.id, index: 0, total: 2, data: 'aaaaaa' }));
    input.write(rawFrame({ type: 'rpc_chunk', id: secondRequest.id, index: 0, total: 2, data: 'bbbbbb' }));
    await flush();
    await expect(second).rejects.toThrow('多すぎます');
  });

  it('チャンク数が上限を超える総数は、受け付けない', async () => {
    const input = new PassThrough();
    const { output, messages } = collectOutput();
    const connection = new NativeConnection({ input, output, onMessage: () => undefined, onClose: () => undefined });
    connection.start();

    const pending = connection.rpc('export_data', {});
    pending.catch(() => undefined);
    const [request] = messages() as { id: string }[];
    input.write(rawFrame({ type: 'rpc_response', id: request.id, ok: true, result: { chunked: true, total: 1_000_000 } }));
    await flush();
    await expect(pending).rejects.toThrow('不正');
  });

  it('JSON が壊れたフレームは捨てて、後続の応答は通す', async () => {
    const input = new PassThrough();
    const { output, messages } = collectOutput();
    const logs: string[] = [];
    const connection = new NativeConnection({
      input,
      output,
      onMessage: () => undefined,
      onClose: () => undefined,
      log: (m) => logs.push(m),
    });
    connection.start();

    const pending = connection.rpc('list_accounts', {});
    const [request] = messages() as { id: string }[];
    const broken = Buffer.from('{ not json', 'utf8');
    const header = Buffer.alloc(4);
    header.writeUInt32LE(broken.length, 0);
    input.write(Buffer.concat([header, broken]));
    input.write(rawFrame({ type: 'rpc_response', id: request.id, ok: true, result: { accounts: [] } }));
    await flush();
    await expect(pending).resolves.toEqual({ accounts: [] });
    expect(logs.length).toBeGreaterThan(0);
  });

  it('型の分からないメッセージ (数値・null) は無視し、接続は続ける', async () => {
    const input = new PassThrough();
    const { output, messages } = collectOutput();
    const onMessage = vi.fn();
    const logs: string[] = [];
    const connection = new NativeConnection({
      input,
      output,
      onMessage,
      onClose: () => undefined,
      log: (m) => logs.push(m),
    });
    connection.start();

    input.write(rawFrame(5));
    input.write(rawFrame(null));
    input.write(rawFrame({ type: 'rpc_response', id: 42, ok: true, result: {} }));
    const pending = connection.rpc('list_accounts', {});
    pending.catch(() => undefined);
    await flush();
    expect(onMessage).not.toHaveBeenCalled();
    expect(logs.length).toBeGreaterThanOrEqual(2);
    expect(messages().length).toBe(1);
  });

  it('フレームが壊れたら接続を閉じる', async () => {
    const input = new PassThrough();
    const { output } = collectOutput();
    const onClose = vi.fn();
    const connection = new NativeConnection({ input, output, onMessage: () => undefined, onClose });
    connection.start();

    const header = Buffer.alloc(4);
    header.writeUInt32LE(EXT_TO_HOST_MAX_BYTES + 1, 0);
    input.write(header);
    await flush();
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});

/** 書き込みが常に「満杯」を返す出力。drain は、呼ぶまで出さない */
function blockedOutput() {
  let onDrain: (() => void) | undefined;
  const written: Buffer[] = [];
  const output = {
    write: (chunk: Buffer) => {
      written.push(chunk);
      return false;
    },
    once: (_event: 'drain', listener: () => void) => {
      onDrain = listener;
    },
  };
  return { output, written, drain: () => onDrain?.() };
}

describe('送信待ちの上限と後始末', () => {
  it('送信待ちが 64 件に達したら、65 件目以降は送らずに拒否する', () => {
    const { output, written } = blockedOutput();
    const input = new PassThrough();
    const connection = new NativeConnection({ input, output, onMessage: () => undefined, onClose: () => undefined });
    connection.start();

    // 1 件目は書けて「満杯」になり、以降の 64 件が送信待ちに残る (RPC の上限には掛からない通知を使う)
    const notice = {
      type: 'config',
      protocolVersion: 1,
      port: 17322,
      tailscale: false,
    } as unknown as HostToExtensionMessage;
    for (let index = 0; index < 65; index++) connection.send(notice);
    expect(written.length).toBe(1);

    expect(() => connection.send(notice)).toThrow('上限');
    connection.close();
  });

  it('期限切れになった RPC の要求は、送信待ちから外れ、後で送られない', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const { output, written, drain } = blockedOutput();
    const input = new PassThrough();
    const connection = new NativeConnection({
      input,
      output,
      onMessage: () => undefined,
      onClose: () => undefined,
      timeoutMs: 10_000,
    });
    connection.start();

    // 1 件目は書けて満杯になる。2 件目は送信待ちに残る
    const first = connection.rpc('list_accounts', {}).catch((e: unknown) => e);
    vi.advanceTimersByTime(1_000);
    const second = connection.rpc('list_folders', {}).catch((e: unknown) => e);
    expect(written.length).toBe(1);

    // 1 件目が先に期限切れになり、2 件目は 11 秒目に期限切れになる
    vi.advanceTimersByTime(9_000);
    expect(await first).toBeInstanceOf(RpcTimeoutError);
    vi.advanceTimersByTime(1_000);
    expect(await second).toBeInstanceOf(RpcTimeoutError);

    // drain が来ても、期限切れの 2 件目は書かれない
    drain();
    expect(written.length).toBe(1);
    connection.close();
  });

  it('出力の error は接続の切断として扱い、待っている RPC を拒否する', async () => {
    let onError: (() => void) | undefined;
    const output = {
      write: () => true,
      on: (_event: 'error', listener: () => void) => {
        onError = listener;
      },
    };
    const input = new PassThrough();
    const onClose = vi.fn();
    const connection = new NativeConnection({ input, output, onMessage: () => undefined, onClose });
    connection.start();

    const pending = connection.rpc('list_accounts', {});
    pending.catch(() => undefined);
    onError?.();

    await expect(pending).rejects.toBeInstanceOf(NativeClosedError);
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});

describe('書く直前の送信許可 (beforeSend)', () => {
  it('背圧で待つ間に許可が無くなった RPC は、書かずに拒否する', async () => {
    const { output, written, drain } = blockedOutput();
    const input = new PassThrough();
    const connection = new NativeConnection({ input, output, onMessage: () => undefined, onClose: () => undefined });
    connection.start();

    // 1 件目は書けて満杯になる。2 件目は送信待ちに残り、その間に許可が無くなる
    const first = connection.rpc('list_accounts', {});
    first.catch(() => undefined);
    let allowed = true;
    const second = connection.rpc('list_folders', {}, { beforeSend: () => allowed });
    expect(written.length).toBe(1);

    allowed = false;
    drain();
    await expect(second).rejects.toBeInstanceOf(RpcNotSentError);
    expect(written.length).toBe(1);
    connection.close();
    await expect(first).rejects.toBeInstanceOf(NativeClosedError);
  });

  it('すぐ書ける状態でも、許可が無ければ書かずに拒否する', async () => {
    const { output, messages } = collectOutput();
    const input = new PassThrough();
    const connection = new NativeConnection({ input, output, onMessage: () => undefined, onClose: () => undefined });
    connection.start();

    await expect(connection.rpc('list_accounts', {}, { beforeSend: () => false })).rejects.toBeInstanceOf(
      RpcNotSentError,
    );
    await flush();
    expect(messages().length).toBe(0);
    connection.close();
  });
});
