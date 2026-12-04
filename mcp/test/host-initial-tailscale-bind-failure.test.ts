// 版: v86
// host.ts / http.ts: 起動時の Tailscale の IP が bind できなくても、127.0.0.1 の待ち受けは落とさず、
// 再検出のたびに同じ IP の bind を再試行すること。
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { runNativeHost } from '../src/host.js';
import type { TailscaleInfo } from '../src/tailscale.js';
import { FakeExtension, freePort, rawRequest, waitFor } from './helpers.js';

describe('起動時の Tailscale の IP の bind 失敗', () => {
  it('bind できない IP があっても 127.0.0.1 で待ち受け、再検出のたびに同じ IP を再試行する', async () => {
    const configDir = mkdtempSync(join(tmpdir(), 'postshelf-mcp-initial-ts-'));
    const ext = new FakeExtension();
    const port = await freePort();
    const logs: string[] = [];
    // この端末には無い Tailscale の範囲内の IP。bind は OS に拒否される
    const resolveTailscale = async (): Promise<TailscaleInfo> => ({ ips: ['100.127.255.254'], dnsName: undefined });

    const done = runNativeHost({
      configDir,
      input: ext.hostInput,
      output: ext.hostOutput,
      log: (message) => logs.push(message),
      resolveTailscale,
      tailscaleRecheckMs: 20,
    });
    try {
      ext.send({ type: 'config', profileId: '00000000-0000-4000-8000-000000000001', protocolVersion: 1, port, tailscale: true });
      await waitFor(() => ext.latestStatus('listening'));

      // 起動時の失敗に加えて、再検出での再試行もログに出る (起動が落ちていないことの確認にもなる)
      await waitFor(() => (logs.filter((line) => line.includes('bind に失敗')).length >= 2 ? true : undefined));

      // 127.0.0.1 の待ち受けは生きている (認証なしの要求には 401)
      const alive = await rawRequest({ port, method: 'GET', headers: { accept: 'application/json' } });
      expect(alive.status).toBe(401);
    } finally {
      ext.end();
      await done;
      rmSync(configDir, { recursive: true, force: true });
    }
  });
});
