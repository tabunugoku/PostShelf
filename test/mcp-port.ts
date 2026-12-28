import { vi } from 'vitest';
import type { McpBridge, McpBridgeDeps, NativePort } from '../src/background/mcpbridge';
import { getSettings, type Settings } from '../src/shared/settings';

const flush = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

/** ホストとの Native Messaging の偽のポート。送ったメッセージを記録し、ホストからのメッセージを流せる */
export function fakePort() {
  const posted: any[] = [];
  let onMsg: ((m: unknown) => void) | null = null;
  let onDisc: (() => void) | null = null;
  const port = {
    posted,
    disconnected: 0,
    postMessage(m: unknown) {
      posted.push(m);
    },
    disconnect() {
      port.disconnected++;
    },
    onMessage: {
      addListener(cb: (m: unknown) => void) {
        onMsg = cb;
      },
    },
    onDisconnect: {
      addListener(cb: () => void) {
        onDisc = cb;
      },
    },
    /** ホストからメッセージが届いた (host_status で profileId を省略した既存テストは、直近の config の profileId を自動エコーする) */
    emit: (m: unknown) => {
      if (m && typeof m === 'object' && (m as any).type === 'host_status' && !('profileId' in m)) {
        const lastCfg = [...posted].reverse().find((p) => p.type === 'config');
        if (lastCfg?.profileId) {
          onMsg?.({ ...(m as Record<string, unknown>), profileId: lastCfg.profileId });
          return;
        }
      }
      onMsg?.(m);
    },
    /** ホストとの接続が切れた */
    drop: () => onDisc?.(),
  };
  return port;
}

type FakePort = ReturnType<typeof fakePort>;

/** 偽の依存。connectNative・タイマー・権限・切断の理由を、テストから操る */
export function setup() {
  const ports: FakePort[] = [];
  const timers: { fn: () => void; ms: number }[] = [];
  const state = {
    lastError: undefined as string | undefined,
    permitted: true,
    settingsCb: null as ((s: Settings) => void) | null,
    permissionCb: null as ((removed: string[]) => void) | null,
  };
  const deps: McpBridgeDeps = {
    connectNative: vi.fn((_name: string) => {
      const p = fakePort();
      ports.push(p);
      return p as unknown as NativePort;
    }),
    hasPermission: async () => state.permitted,
    getSettings,
    onSettingsChanged: (cb) => {
      state.settingsCb = cb;
      return () => {};
    },
    setTimer: (fn, ms) => {
      timers.push({ fn, ms });
      return timers.length;
    },
    clearTimer: vi.fn(),
    lastErrorMessage: () => state.lastError,
    publish: vi.fn(),
    onPermissionRemoved: (cb) => {
      state.permissionCb = cb;
      return () => {};
    },
  };
  return { deps, ports, timers, state };
}

/** ホストから RPC の要求を送り、その応答 (rpc_response) を返す */
export async function rpc(port: FakePort, id: string, method: string, params: unknown = {}) {
  port.emit({ type: 'rpc_request', id, method, params });
  await flush();
  return port.posted.find((m) => m.type === 'rpc_response' && m.id === id);
}

/** 接続して、ホストから「待ち受け中」を受けるところまで */
export async function connectListening(bridge: McpBridge, ports: FakePort[], extra: Record<string, unknown> = {}) {
  await bridge.start();
  // 実際のホストと同じく、config の要求 ID を host_status にエコーバックする
  const requestId = ports[0].posted.find((m) => m.type === 'config')?.requestId;
  ports[0].emit({
    type: 'host_status',
    requestId,
    state: 'listening',
    port: 17322,
    urls: ['http://127.0.0.1:17322/mcp'],
    token: 'sample-token-0000',
    ...extra,
  });
  await flush();
}
