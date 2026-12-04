// 版: v86
// tailscale.ts: macOS では、候補のどのコマンドも TAILSCALE_BE_CLI=1 を付けて呼ぶこと (GUI 版の CLI のため)。
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const MACOS_CLI = '/Applications/Tailscale.app/Contents/MacOS/Tailscale';

// execFile を差し替え、呼ばれたコマンドと環境変数を記録する
const calls = vi.hoisted(() => [] as { command: string; env?: NodeJS.ProcessEnv }[]);

vi.mock('node:child_process', () => ({
  execFile: (
    command: string,
    _args: string[],
    options: { env?: NodeJS.ProcessEnv },
    callback: (error: unknown, stdout?: string) => void,
  ) => {
    calls.push({ command, env: options.env });
    if (command === '/Applications/Tailscale.app/Contents/MacOS/Tailscale') {
      callback(null, JSON.stringify({ Self: { DNSName: 'mac.example.ts.net.', TailscaleIPs: ['100.90.10.20'] } }));
      return;
    }
    callback(Object.assign(new Error('not found'), { code: 'ENOENT' }));
  },
}));

import { readTailscaleStatus, tailscaleCommandEnv } from '../src/tailscale.js';

/** テストの間だけ process.platform を差し替える (終わったら元に戻す) */
function setPlatform(platform: NodeJS.Platform): void {
  Object.defineProperty(process, 'platform', { value: platform, configurable: true });
}

const originalPlatform = process.platform;

beforeEach(() => {
  calls.length = 0;
});

afterEach(() => {
  setPlatform(originalPlatform);
});

describe('macOS の CLI の環境変数', () => {
  it('macOS では、候補の GUI 版 CLI が TAILSCALE_BE_CLI=1 つきで status --json を呼ばれる', async () => {
    setPlatform('darwin');
    const status = await readTailscaleStatus(undefined, 2000);
    expect(status?.ips).toEqual(['100.90.10.20']);
    expect(status?.dnsName).toBe('mac.example.ts.net');
    const mac = calls.find((call) => call.command === MACOS_CLI);
    expect(mac?.env?.TAILSCALE_BE_CLI).toBe('1');
  });

  it('macOS では、候補のどのコマンドにも TAILSCALE_BE_CLI=1 を付ける', async () => {
    setPlatform('darwin');
    await readTailscaleStatus(undefined, 2000);
    expect(calls.length).toBeGreaterThan(1);
    for (const call of calls) {
      expect(call.env?.TAILSCALE_BE_CLI).toBe('1');
    }
  });

  it('macOS 以外では、環境変数を変えずに呼ぶ', async () => {
    setPlatform('linux');
    await readTailscaleStatus(undefined, 2000);
    expect(calls.length).toBeGreaterThan(0);
    for (const call of calls) {
      expect(call.env).toBeUndefined();
    }
  });

  it('tailscaleCommandEnv は macOS でだけ TAILSCALE_BE_CLI=1 を返す', () => {
    setPlatform('darwin');
    expect(tailscaleCommandEnv()?.TAILSCALE_BE_CLI).toBe('1');
    setPlatform('win32');
    expect(tailscaleCommandEnv()).toBeUndefined();
  });
});
