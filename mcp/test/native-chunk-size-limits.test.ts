// 版: v86
// native.ts: 分割応答は、1 チャンク 16 MiB まで、組み立て後の合計 100 MiB まで (中継の上限 256 MiB の内側)。
// 64 MiB を超える書き出しは通し、100 MiB を超えるものは組み立てる前に拒否すること。
import { PassThrough } from 'node:stream';
import { describe, expect, it } from 'vitest';
import {
  MAX_ASSEMBLED_BYTES,
  MAX_CHUNK_BUDGET_BYTES,
  MAX_CHUNK_BYTES,
  NativeConnection,
} from '../src/native.js';
import { MAX_RELAY_BODY_BYTES } from '../src/stdio.js';
import { rawFrame } from './helpers.js';

const MIB = 1024 * 1024;

/** 接続を作り、送られた最初の rpc_request の id と、送られたフレームを返す */
function connectionWithRpc() {
  const input = new PassThrough();
  const frames: Buffer[] = [];
  const connection = new NativeConnection({
    input,
    output: {
      write: (chunk: Buffer) => {
        frames.push(chunk);
        return true;
      },
    },
    onMessage: () => undefined,
    onClose: () => undefined,
  });
  connection.start();
  const pending = connection.rpc('export_data', {});
  // rpc() は同期的に要求を送るので、ここで id を読める
  const requestId = JSON.parse(frames[0].subarray(4).toString('utf8')).id as string;
  return { input, pending, requestId };
}

describe('分割応答の上限の値', () => {
  it('1 チャンクは 16 MiB、組み立て後の合計と待機の予算は 100 MiB', () => {
    expect(MAX_CHUNK_BYTES).toBe(16 * MIB);
    expect(MAX_ASSEMBLED_BYTES).toBe(100 * MIB);
    expect(MAX_CHUNK_BUDGET_BYTES).toBe(100 * MIB);
  });

  it('書き出しの最悪のエスケープ (2 倍) と外側の JSON-RPC の枠も、中継の上限 (256 MiB) に収まる', () => {
    const ENVELOPE_MARGIN = 1 * MIB;
    expect(2 * MAX_ASSEMBLED_BYTES + ENVELOPE_MARGIN).toBeLessThan(MAX_RELAY_BODY_BYTES);
    expect(MAX_RELAY_BODY_BYTES).toBe(256 * MIB);
  });
});

describe('分割応答の組み立て', () => {
  it('64 MiB を超える書き出し (16 MiB × 5) は組み立てて、そのまま返す', async () => {
    const { input, pending, requestId } = connectionWithRpc();
    const text = JSON.stringify({ big: 'x'.repeat(64 * MIB) });
    const parts: string[] = [];
    for (let offset = 0; offset < text.length; offset += MAX_CHUNK_BYTES) {
      parts.push(text.slice(offset, offset + MAX_CHUNK_BYTES));
    }
    expect(parts.length).toBe(5);
    const response = { chunked: true, total: parts.length };
    input.write(rawFrame({ type: 'rpc_response', id: requestId, ok: true, result: response }));
    parts.forEach((data, index) => {
      input.write(rawFrame({ type: 'rpc_chunk', id: requestId, index, total: parts.length, data }));
    });
    const result = (await pending) as { big: string };
    expect(result.big.length).toBe(64 * MIB);
  });

  it('1 チャンクが 16 MiB を超えたら、その書き出しを拒否する', async () => {
    const { input, pending, requestId } = connectionWithRpc();
    input.write(rawFrame({ type: 'rpc_response', id: requestId, ok: true, result: { chunked: true, total: 1 } }));
    input.write(
      rawFrame({ type: 'rpc_chunk', id: requestId, index: 0, total: 1, data: 'x'.repeat(MAX_CHUNK_BYTES + 1) }),
    );
    await expect(pending).rejects.toThrow('分割応答のチャンクが大きすぎます');
  });

  it('組み立て後の合計が 100 MiB を超えたら、組み立てる前に拒否する', async () => {
    const { input, pending, requestId } = connectionWithRpc();
    // 16 MiB × 6 = 96 MiB までは通り、4 MiB のチャンクの 1 バイト超過で拒否する
    const total = 7;
    input.write(rawFrame({ type: 'rpc_response', id: requestId, ok: true, result: { chunked: true, total } }));
    const full = 'x'.repeat(MAX_CHUNK_BYTES);
    for (let index = 0; index < 6; index++) {
      input.write(rawFrame({ type: 'rpc_chunk', id: requestId, index, total, data: full }));
    }
    input.write(rawFrame({ type: 'rpc_chunk', id: requestId, index: 6, total, data: 'x'.repeat(4 * MIB + 1) }));
    await expect(pending).rejects.toThrow('分割応答が大きすぎます');
  });
});
