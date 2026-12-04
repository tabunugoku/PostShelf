// 版: v86
// host.ts: Tailscale をオフにしたあとは、見直し (resolveTailscale) も待ち受けの更新 (updateTailscale) も行わないこと。
// 見直しと設定の変更は同じ列で 1 件ずつ処理される。見直しの途中で届いたオフの設定は、
// 途中の見直しが終わってから処理され、そのあとに並んだ見直しはオフの状態を見て何もしないこと。
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { runNativeHost } from '../src/host.js';
import type { HttpServerOptions, RunningHttpServer, TailscaleUpdate } from '../src/http.js';
import type { TailscaleInfo } from '../src/tailscale.js';
import { FakeExtension, freePort, waitFor } from './helpers.js';

/** 少し待つ (非同期の処理が進む時間を与える) */
function tick(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

describe('Tailscale をオフにしたあとの見直し', () => {
  it('見直しの途中でオフにしたら、その後の見直しも更新も行わず、新しい待ち受けに IP を足さない', async () => {
    const configDir = mkdtempSync(join(tmpdir(), 'postshelf-mcp-stale-recheck-'));
    const ext = new FakeExtension();
    let resolveCalls = 0;
    let currentIps = ['100.64.0.1'];
    // 2 回目以降の見直しは、テストが門を開けるまで返らない (見直しの列を止めて、オフの設定を後ろに並べる)
    let openGate: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => (openGate = resolve));
    const resolveTailscale = async (): Promise<TailscaleInfo> => {
      resolveCalls++;
      if (resolveCalls >= 2) await gate;
      return { ips: [...currentIps], dnsName: undefined };
    };
    let startCount = 0;
    // 待ち受けごとに、updateTailscale の呼び出しを分けて数える
    const updateCallsByServer: string[][][] = [];
    const startHttp = async (options: HttpServerOptions): Promise<RunningHttpServer> => {
      startCount++;
      const serverIndex = startCount - 1;
      updateCallsByServer[serverIndex] = [];
      return {
        addresses: ['127.0.0.1', ...options.tailscaleIps],
        urls: [`http://127.0.0.1:${options.port}/mcp`],
        listening: [],
        invalidateConnections: () => undefined,
        updateTailscale: async (ips: string[]): Promise<TailscaleUpdate> => {
          updateCallsByServer[serverIndex].push([...ips]);
          return { boundTailscaleIps: [...ips], urls: [], changed: true, failed: [] };
        },
        close: async () => undefined,
      } as unknown as RunningHttpServer;
    };

    const done = runNativeHost({
      configDir,
      input: ext.hostInput,
      output: ext.hostOutput,
      log: () => undefined,
      startHttp,
      resolveTailscale,
      tailscaleRecheckMs: 20,
    });
    try {
      const port = await freePort();
      ext.send({ type: 'config', profileId: '00000000-0000-4000-8000-000000000001', protocolVersion: 1, port, tailscale: true });
      await waitFor(() => ext.latestStatus('listening'));
      // 2 回目の見直しが門の向こうで止まっている
      await waitFor(() => (resolveCalls >= 2 ? true : undefined));

      // 止まっている見直しの後ろに、オフの設定と、その後の見直しを並べる
      currentIps = ['100.64.0.9'];
      ext.send({ type: 'config', profileId: '00000000-0000-4000-8000-000000000001', protocolVersion: 1, port, tailscale: false });
      await tick(60);

      // 門を開けると、止まっていた見直しが先に終わり、次にオフの設定が処理される
      openGate();
      await waitFor(() => (startCount >= 2 ? true : undefined));
      const resolvesAtOff = resolveCalls;
      await tick(120);

      // オフの後の待ち受け (2 件目) は、見直しも更新も受けない
      expect(resolveCalls).toBe(resolvesAtOff);
      expect(updateCallsByServer[1] ?? []).toEqual([]);
    } finally {
      ext.end();
      await done;
      rmSync(configDir, { recursive: true, force: true });
    }
  });
});
