// 版: v86
// host.ts: bind できなかった Tailscale の IP は、状態が同じままでも次の見直しで再試行すること。
// 再試行の結果、待ち受けに載った IP を listening の状態で通知すること。
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { runNativeHost } from '../src/host.js';
import type { HttpServerOptions, RunningHttpServer, TailscaleUpdate } from '../src/http.js';
import type { TailscaleInfo } from '../src/tailscale.js';
import { FakeExtension, freePort, waitFor } from './helpers.js';

describe('bind できなかった Tailscale の IP の再試行', () => {
  it('前回 bind できなかった IP は、状態が同じでも次の見直しで再試行する', async () => {
    const configDir = mkdtempSync(join(tmpdir(), 'postshelf-mcp-retry-'));
    const ext = new FakeExtension();
    // 見直しのたびに同じ 2 つの IP を返す (状態は変わらない)
    let currentIps = ['100.64.0.1'];
    const resolveTailscale = async (): Promise<TailscaleInfo> => ({ ips: [...currentIps], dnsName: undefined });
    const updateCalls: string[][] = [];
    const startHttp = async (options: HttpServerOptions): Promise<RunningHttpServer> =>
      ({
        addresses: ['127.0.0.1', ...options.tailscaleIps],
        urls: [`http://127.0.0.1:${options.port}/mcp`],
        listening: [],
        invalidateConnections: () => undefined,
        updateTailscale: async (ips: string[]): Promise<TailscaleUpdate> => {
          updateCalls.push([...ips]);
          // 1 回目は 100.64.0.2 の bind に失敗する。2 回目 (再試行) は成功する
          if (updateCalls.length === 1) {
            return { boundTailscaleIps: ['100.64.0.1'], urls: [], changed: true, failed: ['100.64.0.2'] };
          }
          return { boundTailscaleIps: [...ips], urls: [], changed: true, failed: [] };
        },
        close: async () => undefined,
      }) as unknown as RunningHttpServer;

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

      // IP が増えて 1 回目の更新 (bind に失敗する)
      currentIps = ['100.64.0.1', '100.64.0.2'];
      await waitFor(() => (updateCalls.length >= 1 ? true : undefined));
      // 状態は変わらないが、失敗した IP の再試行として 2 回目の更新が走る
      await waitFor(() => (updateCalls.length >= 2 ? true : undefined));

      expect(updateCalls[1]).toEqual(['100.64.0.1', '100.64.0.2']);
      // 再試行で載った IP を含む listening の通知が届く
      const withBoth = await waitFor(() =>
        ext.received.find(
          (message) =>
            message.type === 'host_status' && message.state === 'listening' && message.tailscaleIps?.length === 2,
        ),
      );
      expect(withBoth.type === 'host_status' && withBoth.port).toBe(port);
    } finally {
      ext.end();
      await done;
      rmSync(configDir, { recursive: true, force: true });
    }
  });
});
