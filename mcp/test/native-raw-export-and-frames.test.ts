// 版: v86
// native.ts / tools.ts の性能の手直し (PR 7):
// フレームの組み立てを 1 回の確保で行っても形と上限は同じこと、
// 書き出しの分割応答は JSON.parse で検査したうえで文字列のまま渡し (rawJson)、それ以外の分割応答はこれまでどおり値で返すこと。
import { PassThrough, Writable } from 'node:stream';
import { describe, expect, it } from 'vitest';
import { MCP_HOST_TO_EXT_MAX_BYTES } from '../../src/shared/mcpprotocol.js';
import { encodeFrame, FrameDecoder, NativeConnection, RawJsonText } from '../src/native.js';
import { type RpcCall, readExportText } from '../src/tools.js';
import { rawFrame } from './helpers.js';

function collectOutput(): { output: Writable; messages: () => unknown[] } {
  const chunks: Buffer[] = [];
  const output = new Writable({
    write(chunk: Buffer, _encoding, callback) {
      chunks.push(chunk);
      callback();
    },
  });
  return { output, messages: () => new FrameDecoder().push(Buffer.concat(chunks)) };
}

async function flush(): Promise<void> {
  await new Promise((resolve) => setImmediate(resolve));
}

/** 接続を作り、最初の要求の id と、分割応答を流す関数を返す */
function startConnection() {
  const input = new PassThrough();
  const { output, messages } = collectOutput();
  const connection = new NativeConnection({ input, output, onMessage: () => undefined, onClose: () => undefined });
  connection.start();
  const sendChunked = (id: string, parts: string[]) => {
    parts.forEach((data, index) => {
      input.write(rawFrame({ type: 'rpc_chunk', id, index, total: parts.length, data }));
    });
    input.write(rawFrame({ type: 'rpc_response', id, ok: true, result: { chunked: true, total: parts.length } }));
  };
  return { connection, messages, sendChunked };
}

describe('フレームの組み立て', () => {
  it('encodeFrame は、長さ (UInt32LE) と UTF-8 の JSON を、以前と同じバイト列で作る', () => {
    const message = { type: 'rpc_request', id: 'sample', params: { query: '架空の検索語😀' } };
    const frame = encodeFrame(message);
    expect(frame.equals(rawFrame(message))).toBe(true);
    expect(new FrameDecoder().push(frame)).toEqual([message]);
  });

  it('encodeFrame は、上限を超えるメッセージを作らずに例外にする', () => {
    const big = { data: 'x'.repeat(MCP_HOST_TO_EXT_MAX_BYTES) };
    expect(() => encodeFrame(big)).toThrow('上限');
  });

  it('FrameDecoder は、1 バイトずつ届いても本体がそろうまで読まない', () => {
    const message = { type: 'host', text: '架空の本文' };
    const frame = rawFrame(message);
    const decoder = new FrameDecoder();
    const results: unknown[] = [];
    for (const byte of frame) results.push(...decoder.push(Buffer.from([byte])));
    expect(results).toEqual([message]);
  });
});

describe('書き出しの分割応答 (rawJson)', () => {
  it('rawJson では、連結した文字列をそのまま RawJsonText で返す', async () => {
    const { connection, messages, sendChunked } = startConnection();
    const pending = connection.rpc('export_data', {}, { rawJson: true });
    const [request] = messages() as { id: string }[];
    const json = JSON.stringify({ accounts: [{ id: 'sample_a' }], note: '架空の本文' });
    sendChunked(request.id, [json.slice(0, 7), json.slice(7)]);
    await flush();
    const result = await pending;
    expect(result).toBeInstanceOf(RawJsonText);
    expect((result as RawJsonText).text).toBe(json);
  });

  it('rawJson でも、閉じていない本文は壊れた JSON として拒否する', async () => {
    const { connection, messages, sendChunked } = startConnection();
    const pending = connection.rpc('export_data', {}, { rawJson: true });
    pending.catch(() => undefined);
    const [request] = messages() as { id: string }[];
    sendChunked(request.id, ['{"a"', ': 1']);
    await flush();
    await expect(pending).rejects.toThrow('分割応答の JSON が壊れています');
  });

  it('rawJson でも、外側の括弧はそろっていて中が壊れた JSON は拒否する', async () => {
    const { connection, messages, sendChunked } = startConnection();
    const pending = connection.rpc('export_data', {}, { rawJson: true });
    pending.catch(() => undefined);
    const [request] = messages() as { id: string }[];
    sendChunked(request.id, ['{ "broken"', ': }']);
    await flush();
    await expect(pending).rejects.toThrow('分割応答の JSON が壊れています');
  });

  it('rawJson を付けない分割応答は、これまでどおり解釈し、壊れた JSON は拒否する', async () => {
    const { connection, messages, sendChunked } = startConnection();
    const parsed = connection.rpc('export_data', {});
    const broken = connection.rpc('export_data', {});
    broken.catch(() => undefined);
    const [first, second] = messages() as { id: string }[];
    sendChunked(first.id, ['{"posts":', '3}']);
    sendChunked(second.id, ['{"posts":', '3']);
    await flush();
    await expect(parsed).resolves.toEqual({ posts: 3 });
    await expect(broken).rejects.toThrow('分割応答の JSON が壊れています');
  });

  it('readExportText は rawJson で頼み、受け取った文字列を作り直さずに返す', async () => {
    const json = '{"bookmarks":[],"note":"架空の本文"}';
    const seen: unknown[] = [];
    const rpc = (async (_method: string, _params: unknown, options: unknown) => {
      seen.push(options);
      return new RawJsonText(json);
    }) as unknown as RpcCall;
    await expect(readExportText(rpc)).resolves.toBe(json);
    expect(seen[0]).toMatchObject({ rawJson: true });
  });

  it('readExportText は、分割でない応答 (値) なら JSON の文字列にする', async () => {
    const rpc = (async () => ({ bookmarks: [] })) as unknown as RpcCall;
    await expect(readExportText(rpc)).resolves.toBe('{"bookmarks":[]}');
  });
});
