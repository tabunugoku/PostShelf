// 版: v86
// host.ts: config と rotate_token の要求 ID (requestId / id) を host_status がそのまま返すこと。
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { HostToExtensionMessage } from '../../src/shared/mcpprotocol.js';
import { runNativeHost } from '../src/host.js';
import { FakeExtension, freePort, waitFor } from './helpers.js';

let configDir: string;
let ext: FakeExtension;
let done: Promise<void>;

beforeEach(() => {
  configDir = mkdtempSync(join(tmpdir(), 'postshelf-mcp-requestid-'));
  ext = new FakeExtension();
  done = runNativeHost({ configDir, input: ext.hostInput, output: ext.hostOutput, log: () => undefined });
});

afterEach(async () => {
  ext.end();
  await done;
  rmSync(configDir, { recursive: true, force: true });
});

type HostStatus = Extract<HostToExtensionMessage, { type: 'host_status' }>;

/** 指定の requestId を持つ host_status が届くまで待つ */
function statusWithRequestId(requestId: string, state?: string): Promise<HostStatus> {
  return waitFor(() =>
    ext.received.find(
      (m): m is HostStatus =>
        m.type === 'host_status' &&
        m.requestId === requestId &&
        (state === undefined || m.state === state),
    ),
  );
}

describe('要求 ID の反映', () => {
  it('config の requestId は、待ち受けの host_status にそのまま返る', async () => {
    const port = await freePort();
    ext.send({ type: 'config', requestId: 'req-config-1', profileId: '00000000-0000-4000-8000-000000000001', protocolVersion: 1, port, tailscale: false });
    const status = await statusWithRequestId('req-config-1', 'listening');
    expect(status.port).toBe(port);
  });

  it('config が不正 (プロトコル違い) のときも、エラーの host_status に requestId を返す', async () => {
    ext.send({ type: 'config', requestId: 'req-config-bad', profileId: '00000000-0000-4000-8000-000000000001', protocolVersion: 999, port: 17322, tailscale: false });
    const status = await statusWithRequestId('req-config-bad', 'error');
    expect(status.message).toContain('プロトコル');
  });

  it('rotate_token の id は、host_status の requestId として返る', async () => {
    const port = await freePort();
    ext.send({ type: 'config', profileId: '00000000-0000-4000-8000-000000000001', protocolVersion: 1, port, tailscale: false });
    await waitFor(() => ext.latestStatus('listening'));
    ext.send({ type: 'rotate_token', id: 'rot-1' });
    const status = await statusWithRequestId('rot-1', 'listening');
    expect(status.token).toBeDefined();
  });

  it('要求 ID の無い config には、host_status に requestId を付けない', async () => {
    const port = await freePort();
    ext.send({ type: 'config', profileId: '00000000-0000-4000-8000-000000000001', protocolVersion: 1, port, tailscale: false });
    const status = await waitFor(() => ext.latestStatus('listening'));
    expect(status.requestId).toBeUndefined();
  });
});
