// 版: v86
// host.ts: 待ち受けを公開する直前に設定 (トークン) をもう一度読み、読めなければ待ち受けを閉じて error を返すこと。
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { loadOrCreateConfig, writeRuntime } from '../src/config.js';
import { runNativeHost } from '../src/host.js';
import type { RunningHttpServer } from '../src/http.js';
import { FakeExtension, freePort, waitFor } from './helpers.js';

/** 閉じた回数を数える偽の待ち受け */
function fakeServer(port: number, state: { closed: number }): RunningHttpServer {
  return {
    urls: [`http://127.0.0.1:${port}/mcp`],
    invalidateConnections: () => undefined,
    close: async () => {
      state.closed++;
    },
  } as unknown as RunningHttpServer;
}

const TEST_PROFILE = '00000000-0000-4000-8000-000000000001';

describe('待ち受けを公開する前のトークンの確認', () => {
  it('listening の状態には、保存された設定と同じトークンを載せる', async () => {
    const configDir = mkdtempSync(join(tmpdir(), 'postshelf-mcp-listen-'));
    const ext = new FakeExtension();
    const state = { closed: 0 };
    const done = runNativeHost({
      configDir,
      input: ext.hostInput,
      output: ext.hostOutput,
      log: () => undefined,
      startHttp: async (options) => fakeServer(options.port, state),
    });
    try {
      const port = await freePort();
      ext.send({ type: 'config', profileId: TEST_PROFILE, protocolVersion: 1, port, tailscale: false, requestId: 'req-1' });
      const status = await waitFor(() => ext.latestStatus('listening'));
      expect(status.requestId).toBe('req-1');
      expect(status.profileId).toBe(TEST_PROFILE);
      expect(status.token).toBe(loadOrCreateConfig(configDir, undefined, TEST_PROFILE).token);
      expect(state.closed).toBe(0);
    } finally {
      ext.end();
      await done;
      rmSync(configDir, { recursive: true, force: true });
    }
  });

  it('保存の後で設定を読み直せなければ、待ち受けを閉じて error を返す', async () => {
    const configDir = mkdtempSync(join(tmpdir(), 'postshelf-mcp-listen-'));
    const ext = new FakeExtension();
    const state = { closed: 0 };
    const done = runNativeHost({
      configDir,
      input: ext.hostInput,
      output: ext.hostOutput,
      log: () => undefined,
      startHttp: async (options) => fakeServer(options.port, state),
      // runtime.json を書いた直後に、config-<profileId>.json の位置をディレクトリに差し替える (読み直しと書き直しを失敗させる)
      writeRuntime: (dir, info) => {
        writeRuntime(dir, info);
        rmSync(join(dir, `config-${TEST_PROFILE}.json`), { force: true });
        mkdirSync(join(dir, `config-${TEST_PROFILE}.json`));
      },
    });
    try {
      const port = await freePort();
      ext.send({ type: 'config', profileId: TEST_PROFILE, protocolVersion: 1, port, tailscale: false, requestId: 'req-2' });
      const status = await waitFor(() => ext.latestStatus('error'));
      expect(status.requestId).toBe('req-2');
      expect(status.urls).toEqual([]);
      expect(state.closed).toBe(1);
      expect(ext.latestStatus('listening')).toBeUndefined();
    } finally {
      ext.end();
      await done;
      rmSync(configDir, { recursive: true, force: true });
    }
  });
});
