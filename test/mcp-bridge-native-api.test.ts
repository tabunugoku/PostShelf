// 版: v87
// 権限はあるのに、起動中の service worker に chrome.runtime の Native Messaging の API が無いとき。
// 実際の Chrome でこの状態になる条件は実機未確認 (任意の権限の許可直後など)。ここでは API の有無を chrome の偽物で切り替える
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { McpBridge, MCP_CONNECT_TIMEOUT_MS, MCP_RETRY_RESET_MS, type McpBridgeDeps } from '../src/background/mcpbridge';
import { MCP_API_UNAVAILABLE_MESSAGE, MCP_CONNECT_FAILED_MESSAGE } from '../src/shared/mcpprotocol';
import { getSettings, updateSettings } from '../src/shared/settings';
import { installChromeMock } from './chrome-mock';

/** 最小の偽のポート。送ったメッセージだけ記録する */
function fakePort() {
  const posted: any[] = [];
  return {
    posted,
    postMessage(m: unknown) {
      posted.push(m);
    },
    disconnect() {},
    onMessage: { addListener() {} },
    onDisconnect: { addListener() {} },
  };
}

/** connectNative だけは既定の依存 (本物の chrome.runtime を見る経路) を使う */
function setup() {
  const timers: { fn: () => void; ms: number }[] = [];
  const deps: Partial<McpBridgeDeps> = {
    hasPermission: async () => true,
    getSettings,
    onSettingsChanged: () => () => {},
    setTimer: (fn, ms) => {
      timers.push({ fn, ms });
      return timers.length;
    },
    clearTimer: () => {},
    lastErrorMessage: () => undefined,
    publish: vi.fn(),
    onPermissionRemoved: () => () => {},
  };
  return { bridge: new McpBridge(deps), timers };
}

const runtime = () => (globalThis as any).chrome.runtime;
const retryTimers = (timers: { ms: number }[]) =>
  timers.filter((t) => t.ms !== MCP_CONNECT_TIMEOUT_MS && t.ms !== MCP_RETRY_RESET_MS);

beforeEach(async () => {
  installChromeMock();
  await updateSettings({ mcpBridge: true });
});

describe('Native Messaging の API が無いとき', () => {
  it('API が無ければ、未登録ではなく API なしのエラーにする', async () => {
    expect(runtime().connectNative).toBeUndefined();
    const { bridge } = setup();
    await bridge.start();
    const status = bridge.getStatus();
    expect(status.state).toBe('error');
    expect(status.errorMessage).toBe(MCP_API_UNAVAILABLE_MESSAGE);
  });

  it('API が無い間は、自動の再接続を予約しない', async () => {
    const { bridge, timers } = setup();
    await bridge.start();
    expect(retryTimers(timers)).toHaveLength(0);
  });

  it('起動の同期の例外は、API なしとも未登録とも分ける', async () => {
    runtime().connectNative = vi.fn(() => {
      throw new Error('sample failure');
    });
    const { bridge } = setup();
    await bridge.start();
    const status = bridge.getStatus();
    expect(status.state).toBe('error');
    expect(status.errorMessage).toBe(MCP_CONNECT_FAILED_MESSAGE);
  });

  it('API が戻ったあと「つなぎ直す」(強制) でつながる', async () => {
    const { bridge } = setup();
    await bridge.start();
    const port = fakePort();
    runtime().connectNative = vi.fn(() => port);
    await bridge.connect(true);
    expect(runtime().connectNative).toHaveBeenCalledWith('com.tabunugoku.postshelf');
    expect(bridge.getStatus().state).toBe('connecting');
    expect(port.posted.some((m) => m.type === 'config')).toBe(true);
  });

  it('API が戻ったあと、画面を開いたときの接続 (強制でない) でもつながる', async () => {
    const { bridge } = setup();
    await bridge.start();
    const port = fakePort();
    runtime().connectNative = vi.fn(() => port);
    await bridge.connect();
    expect(runtime().connectNative).toHaveBeenCalledTimes(1);
    expect(port.posted.some((m) => m.type === 'config')).toBe(true);
  });
});
