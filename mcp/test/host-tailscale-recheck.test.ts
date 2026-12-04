// 版: v86
// host.ts: Tailscale ありで待ち受けている間に、後から Tailscale の IP が増えたら、
// 待ち受けを閉じずに Tailscale の IP だけを更新し、新しい IP を listening の状態で通知すること。
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { runNativeHost } from '../src/host.js';
import type { RunningHttpServer, HttpServerOptions } from '../src/http.js';
import type { TailscaleInfo } from '../src/tailscale.js';
import { FakeExtension, freePort, waitFor } from './helpers.js';

describe('Tailscale の状態の見直し', () => {
  it('後から増えた Tailscale の IP を待ち受けの更新で反映し、新しい IP を通知する', async () => {
    const configDir = mkdtempSync(join(tmpdir(), 'postshelf-mcp-ts-'));
    const ext = new FakeExtension();
    const port = await freePort();

    // 最初は 1 つの IP。後からもう 1 つ増える (CLI が報告する内容の変化を再現する)
    let currentIps = ['100.64.0.1'];
    const resolveTailscale = async (): Promise<TailscaleInfo> => ({
      ips: [...currentIps],
      dnsName: 'pc.example.ts.net',
    });
    const startedWith: string[][] = [];
    let closed = 0;
    const startHttp = async (options: HttpServerOptions): Promise<RunningHttpServer> => {
      startedWith.push([...options.tailscaleIps]);
      return {
        addresses: ['127.0.0.1', ...options.tailscaleIps],
        urls: [`http://127.0.0.1:${options.port}/mcp`],
        listening: [],
        invalidateConnections: () => undefined,
        updateTailscale: async (ips: string[]) => {
          // 更新のたびに、新しい IP の一覧を記録する (張り直しの代わりに差分で更新される)
          startedWith.push([...ips]);
          return { boundTailscaleIps: [...ips], urls: [], changed: true, failed: [] };
        },
        close: async () => {
          closed++;
        },
      };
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
      ext.send({ type: 'config', profileId: '00000000-0000-4000-8000-000000000001', protocolVersion: 1, port, tailscale: true });
      await waitFor(() => ext.latestStatus('listening'));

      // IP が増えたあとの、新しい IP を含む listening の通知を待つ
      currentIps = ['100.64.0.1', '100.64.0.2'];
      const updated = await waitFor(() =>
        ext.received.find(
          (message) =>
            message.type === 'host_status' &&
            message.state === 'listening' &&
            message.tailscaleIps?.length === 2,
        ),
      );

      expect(updated.type === 'host_status' && updated.port).toBe(port);
      // 起動のときの 1 回と、差分の更新 (updateTailscale) の 1 回。待ち受けは閉じずに更新する
      expect(startedWith).toEqual([['100.64.0.1'], ['100.64.0.1', '100.64.0.2']]);
      expect(closed).toBe(0);
      // 見直しの通知には requestId が付かない (要求への応答ではない)
      expect(updated.type === 'host_status' && updated.requestId).toBeUndefined();
    } finally {
      ext.end();
      await done;
      rmSync(configDir, { recursive: true, force: true });
    }
  });
});
