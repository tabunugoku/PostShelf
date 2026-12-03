// 版: v86
// host.ts: 設定 (トークン) を用意できないときは待ち受けを始めず、error を返すこと。
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { runNativeHost } from '../src/host.js';
import { FakeExtension, freePort, waitFor } from './helpers.js';

describe('設定を用意できないとき', () => {
  it('config.json を作れなければ startHttp を呼ばず、error の状態を返す', async () => {
    const configDir = mkdtempSync(join(tmpdir(), 'postshelf-mcp-guard-'));
    // config.json の位置にディレクトリを置き、設定ファイルを書けなくする
    mkdirSync(join(configDir, 'config.json'));
    const ext = new FakeExtension();
    let started = false;
    const done = runNativeHost({
      configDir,
      input: ext.hostInput,
      output: ext.hostOutput,
      log: () => undefined,
      startHttp: async () => {
        started = true;
        throw new Error('startHttp は呼ばれないはず');
      },
    });
    try {
      ext.send({ type: 'config', protocolVersion: 1, port: await freePort(), tailscale: false });
      const status = await waitFor(() => ext.latestStatus('error'));
      expect(started).toBe(false);
      expect(status.urls).toEqual([]);
      expect(status.message).toContain('設定');
      expect(ext.latestStatus('listening')).toBeUndefined();
    } finally {
      ext.end();
      await done;
      rmSync(configDir, { recursive: true, force: true });
    }
  });
});
