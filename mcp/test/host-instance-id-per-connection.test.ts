// 版: v86
// host.ts: instanceId は、Native Messaging の接続ごとに 1 回だけ作ること。
// 設定を送り直して待ち受けを作り直しても、同じ接続の中では同じ値を使う (証明の対象が変わらないように)。
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { runNativeHost } from '../src/host.js';
import type { HttpServerOptions, RunningHttpServer } from '../src/http.js';
import { FakeExtension, freePort, waitFor } from './helpers.js';

describe('instanceId の寿命', () => {
  it('同じ接続の中で設定を送り直しても、instanceId は変わらない', async () => {
    const configDir = mkdtempSync(join(tmpdir(), 'postshelf-mcp-instance-'));
    const ext = new FakeExtension();
    const instanceIds: string[] = [];
    const startHttp = async (options: HttpServerOptions): Promise<RunningHttpServer> => {
      instanceIds.push(options.instanceId);
      return {
        addresses: ['127.0.0.1'],
        urls: [`http://127.0.0.1:${options.port}/mcp`],
        listening: [],
        invalidateConnections: () => undefined,
        updateTailscale: async () => ({ boundTailscaleIps: [], urls: [], changed: false, failed: [] }),
        close: async () => undefined,
      } as unknown as RunningHttpServer;
    };
    const done = runNativeHost({
      configDir,
      input: ext.hostInput,
      output: ext.hostOutput,
      log: () => undefined,
      startHttp,
      resolveTailscale: async () => ({ ips: [], dnsName: undefined }),
    });
    try {
      const firstPort = await freePort();
      ext.send({ type: 'config', profileId: '00000000-0000-4000-8000-000000000001', protocolVersion: 1, port: firstPort, tailscale: false });
      await waitFor(() => (instanceIds.length === 1 ? true : undefined));

      // 別のポートで設定を送り直し、待ち受けを作り直させる
      const secondPort = await freePort();
      ext.send({ type: 'config', profileId: '00000000-0000-4000-8000-000000000001', protocolVersion: 1, port: secondPort, tailscale: false });
      await waitFor(() => (instanceIds.length === 2 ? true : undefined));

      expect(instanceIds[0]).toBeTruthy();
      expect(instanceIds[1]).toBe(instanceIds[0]);
    } finally {
      ext.end();
      await done;
      rmSync(configDir, { recursive: true, force: true });
    }
  });
});
