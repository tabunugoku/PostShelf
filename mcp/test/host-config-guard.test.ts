// 版: v86
// host.ts: 設定 (トークン) を用意できないときは待ち受けを始めず、error を返すこと。
import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { runNativeHost } from '../src/host.js';
import { FakeExtension, freePort, waitFor } from './helpers.js';

const TEST_PROFILE = '00000000-0000-4000-8000-000000000001';

describe('設定を用意できないとき', () => {
  it('profileId が無い config は拒否し、共通 config.json へフォールバックしない (T7-r3 Medium 1)', async () => {
    const configDir = mkdtempSync(join(tmpdir(), 'postshelf-mcp-noprofile-'));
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
      ext.send({ type: 'config', protocolVersion: 1, port: await freePort(), tailscale: false } as any);
      const status = await waitFor(() => ext.latestStatus('error'));
      expect(started).toBe(false);
      expect(status.urls).toEqual([]);
      expect(status.token).toBeUndefined();
      expect(status.message).toContain('プロファイル ID');
      // 未構成時に rotate_token が来ても共通 config.json を作らず拒否する (T7-r4 Low 4)
      ext.send({ type: 'rotate_token', id: 'rot-before-cfg' });
      const rotErr = await waitFor(() =>
        ext.received.find((m) => m.type === 'host_status' && m.requestId === 'rot-before-cfg'),
      );
      expect(rotErr.type === 'host_status' && rotErr.state).toBe('error');
      expect(rotErr.type === 'host_status' ? rotErr.token : 'x').toBeUndefined();
      expect(existsSync(join(configDir, 'config.json'))).toBe(false);
    } finally {
      ext.end();
      await done;
      rmSync(configDir, { recursive: true, force: true });
    }
  });

  it('設定ファイルを作れなければ startHttp を呼ばず、error の状態を返す', async () => {
    const configDir = mkdtempSync(join(tmpdir(), 'postshelf-mcp-guard-'));
    // config-<profileId>.json の位置にディレクトリを置き、設定ファイルを書けなくする
    mkdirSync(join(configDir, `config-${TEST_PROFILE}.json`));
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
      ext.send({ type: 'config', profileId: TEST_PROFILE, protocolVersion: 1, port: await freePort(), tailscale: false });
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
