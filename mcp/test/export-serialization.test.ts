// 版: v86
// tools.ts: 書き出し (postshelf://export) は、取得から JSON 化までを 1 件ずつ直列に行うこと。
import { describe, expect, it } from 'vitest';
import { readExportText, type RpcCall } from '../src/tools.js';

/** 呼ばれた回数と同時実行の最大数を記録する偽の RPC */
function trackingRpc() {
  const stats = { calls: 0, active: 0, maxActive: 0 };
  const rpc = (async () => {
    stats.calls++;
    stats.active++;
    stats.maxActive = Math.max(stats.maxActive, stats.active);
    await new Promise((resolve) => setTimeout(resolve, 10));
    stats.active--;
    return { posts: [], order: stats.calls };
  }) as unknown as RpcCall;
  return { rpc, stats };
}

describe('書き出しの直列化', () => {
  it('同時に 2 件読んでも、拡張への export_data は 1 件ずつ行う', async () => {
    const { rpc, stats } = trackingRpc();
    const [first, second] = await Promise.all([readExportText(rpc), readExportText(rpc)]);
    expect(stats.calls).toBe(2);
    expect(stats.maxActive).toBe(1);
    expect(JSON.parse(first)).toEqual({ posts: [], order: 1 });
    expect(JSON.parse(second)).toEqual({ posts: [], order: 2 });
  });

  it('前の読み出しが失敗しても、次の読み出しは続けて行う', async () => {
    let calls = 0;
    const rpc = (async () => {
      calls++;
      if (calls === 1) throw new Error('拡張のエラー');
      return { posts: [] };
    }) as unknown as RpcCall;
    const first = readExportText(rpc);
    first.catch(() => undefined);
    const second = readExportText(rpc);
    await expect(first).rejects.toThrow('拡張のエラー');
    await expect(second).resolves.toBe(JSON.stringify({ posts: [] }));
  });
});
