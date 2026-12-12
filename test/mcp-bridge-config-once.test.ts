// 版: v86
// AI エージェント連携を有効にしたとき、ホストへ送る config の回数と経路を確かめる。
// 同じ接続に同じ構成を送り直さず、送り直しが必要な場面 (構成の変更・切断のあとの再接続・待ち切れ) では送る。
// 待ち受け直後に切れるホストを、上限なしに起動し直さない (実機で 1 秒ごとに起動し直していた)
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  McpBridge,
  MCP_CONNECT_TIMEOUT_MS,
  MCP_MAX_RECONNECTS,
  MCP_RETRY_RESET_MS,
  type McpBridgeDeps,
  type NativePort,
} from '../src/background/mcpbridge';
import { onSettingsChanged, updateSettings } from '../src/shared/settings';
import { installChromeMock } from './chrome-mock';

const flush = async () => {
  for (let i = 0; i < 10; i++) await new Promise<void>((resolve) => setTimeout(resolve, 0));
};

/** 偽のポート。送った config を記録し、ホストの応答と切断をテストから流す */
function fakePort() {
  const posted: any[] = [];
  let onMsg: ((m: unknown) => void) | null = null;
  let onDisc: (() => void) | null = null;
  return {
    posted,
    disconnected: 0,
    postMessage(m: unknown) {
      posted.push(m);
    },
    disconnect() {
      this.disconnected++;
    },
    onMessage: { addListener: (cb: (m: unknown) => void) => (onMsg = cb) },
    onDisconnect: { addListener: (cb: () => void) => (onDisc = cb) },
    configs: () => posted.filter((m) => m.type === 'config'),
    /** 直近の config に、実際のホストと同じく要求 ID とプロファイル ID をエコーして応答する */
    answer(state = 'listening') {
      const cfg = posted.filter((m) => m.type === 'config').at(-1);
      onMsg?.({
        type: 'host_status',
        requestId: cfg.requestId,
        profileId: cfg.profileId,
        state,
        port: cfg.port,
        urls: [`http://127.0.0.1:${cfg.port}/mcp`],
        token: 'sample-token-0000',
      });
    },
    drop: () => onDisc?.(),
  };
}

type FakePort = ReturnType<typeof fakePort>;

/** 設定の変更通知は、実物 (chrome.storage.onChanged の購読) を使う。管理画面の保存と同じ経路で onSettings が動く */
function setup() {
  const ports: FakePort[] = [];
  const timers: { fn: () => void; ms: number }[] = [];
  const state = { permitted: true, permissionCb: null as ((removed: string[]) => void) | null };
  const deps: Partial<McpBridgeDeps> = {
    connectNative: vi.fn(() => {
      const p = fakePort();
      ports.push(p);
      return p as unknown as NativePort;
    }),
    hasPermission: async () => state.permitted,
    onSettingsChanged,
    setTimer: (fn, ms) => {
      timers.push({ fn, ms });
      return timers.length;
    },
    clearTimer: vi.fn(),
    lastErrorMessage: () => undefined,
    publish: () => {},
    onPermissionRemoved: (cb) => {
      state.permissionCb = cb;
      return () => {};
    },
  };
  return { deps, ports, timers, state };
}

/** 再接続の予定だけ (host_status の待ちと、回数を戻すタイマーを除く) */
const retryTimers = <T extends { ms: number }>(timers: T[]): T[] =>
  timers.filter((t) => t.ms !== MCP_CONNECT_TIMEOUT_MS && t.ms !== MCP_RETRY_RESET_MS);

/** host_status を待つタイマー (config を送ったときに入る) */
const helloTimers = <T extends { ms: number }>(timers: T[]): T[] =>
  timers.filter((t) => t.ms === MCP_CONNECT_TIMEOUT_MS);

/** 回数を戻すタイマー (待ち受けを受けたときに入る) */
const resetTimers = <T extends { ms: number }>(timers: T[]): T[] => timers.filter((t) => t.ms === MCP_RETRY_RESET_MS);

/** 全ポートに送った config の数 */
const allConfigs = (ports: FakePort[]) => ports.reduce((n, p) => n + p.configs().length, 0);

beforeEach(() => {
  installChromeMock();
});

describe('有効化 1 回で送る config', () => {
  it('設定の通知・管理画面の接続・開いたときの接続が重なっても、ホストの起動も config も 1 回だけ', async () => {
    const { deps, ports } = setup();
    const bridge = new McpBridge(deps);
    await bridge.start();
    // 管理画面のスイッチ: 設定を保存し (通知で onSettings が動く)、続けて mcpConnect を送る
    await updateSettings({ mcpBridge: true });
    await Promise.all([bridge.connect(), bridge.connect()]);
    await flush();
    // ホストの応答のあと、画面を開き直したときの接続と、service worker の起動時の処理が重なる
    ports[0].answer();
    await flush();
    await bridge.connect();
    await bridge.start();
    await flush();
    expect(deps.connectNative).toHaveBeenCalledTimes(1);
    expect(ports[0].configs()).toHaveLength(1);
    expect(bridge.getStatus().state).toBe('connected');
  });

  it('オフからオンに戻すと、閉じたポートとは別の新しいポートに 1 回だけ送る', async () => {
    await updateSettings({ mcpBridge: true });
    const { deps, ports, state } = setup();
    const bridge = new McpBridge(deps);
    await bridge.start();
    ports[0].answer();
    await flush();
    // 管理画面のオフ: 保存・切断の依頼・権限の返還
    await updateSettings({ mcpBridge: false });
    await bridge.disconnect();
    state.permitted = false;
    state.permissionCb?.(['nativeMessaging']);
    await flush();
    // 管理画面のオン: 権限を得て保存し、接続を依頼する
    state.permitted = true;
    await updateSettings({ mcpBridge: true });
    await bridge.connect();
    await flush();
    ports[1].answer();
    await flush();
    await bridge.connect();
    await flush();
    expect(ports[0].disconnected).toBe(1);
    expect(ports[0].configs()).toHaveLength(1);
    expect(ports[1].configs()).toHaveLength(1);
    expect(allConfigs(ports)).toBe(2);
  });

  it('応答を待つ間に同じ設定の通知が重なっても、送り直さない', async () => {
    const { deps, ports } = setup();
    const bridge = new McpBridge(deps);
    await bridge.start();
    await updateSettings({ mcpBridge: true });
    await flush();
    // 接続に関係ない項目の保存も、変更の通知を出す
    await updateSettings({ mcpAllowWrite: true });
    await updateSettings({ mcpBridge: true });
    await bridge.connect();
    await flush();
    expect(ports[0].configs()).toHaveLength(1);
  });
});

describe('送り直しが必要な場面', () => {
  it('待ち受け中でも、ポートや Tailscale が変われば同じ接続に送り直す', async () => {
    await updateSettings({ mcpBridge: true });
    const { deps, ports } = setup();
    const bridge = new McpBridge(deps);
    await bridge.start();
    ports[0].answer();
    await flush();
    await updateSettings({ mcpPort: 17400 });
    await flush();
    ports[0].answer();
    await flush();
    await updateSettings({ mcpTailscale: true });
    await flush();
    expect(deps.connectNative).toHaveBeenCalledTimes(1);
    expect(ports[0].configs().map((m) => [m.port, m.tailscale])).toEqual([
      [17322, false],
      [17400, false],
      [17400, true],
    ]);
  });

  it('予期せぬ切断のあとの再接続では、新しいポートに同じ構成を送る', async () => {
    await updateSettings({ mcpBridge: true });
    const { deps, ports, timers } = setup();
    const bridge = new McpBridge(deps);
    await bridge.start();
    ports[0].answer();
    await flush();
    ports[0].drop();
    retryTimers(timers).at(-1)?.fn();
    await flush();
    expect(deps.connectNative).toHaveBeenCalledTimes(2);
    expect(ports[1].configs()).toHaveLength(1);
    expect(ports[1].configs()[0].profileId).toBe(ports[0].configs()[0].profileId);
  });

  it('応答の待ち切れのあとの再接続では、新しいポートに送る', async () => {
    await updateSettings({ mcpBridge: true });
    const { deps, ports, timers } = setup();
    const bridge = new McpBridge(deps);
    await bridge.start();
    timers.find((t) => t.ms === MCP_CONNECT_TIMEOUT_MS)?.fn();
    await flush();
    expect(ports[0].disconnected).toBe(1);
    retryTimers(timers).at(-1)?.fn();
    await flush();
    expect(ports[1].configs()).toHaveLength(1);
  });

  it('「つなぎ直す」は、古いポートを閉じて新しいポートに送る', async () => {
    await updateSettings({ mcpBridge: true });
    const { deps, ports } = setup();
    const bridge = new McpBridge(deps);
    await bridge.start();
    ports[0].answer();
    await flush();
    await bridge.connect(true);
    await flush();
    expect(ports[0].disconnected).toBe(1);
    expect(ports[0].configs()).toHaveLength(1);
    expect(ports[1].configs()).toHaveLength(1);
  });
});

/** 待ち受けを受けてから切れる、を上限まで繰り返す (毎回、直近の再接続の予定を動かす) */
async function exhaustRetries(ports: FakePort[], timers: { fn: () => void; ms: number }[]) {
  for (let i = 0; i < MCP_MAX_RECONNECTS; i++) {
    ports.at(-1)!.answer();
    await flush();
    ports.at(-1)!.drop();
    await flush();
    retryTimers(timers).at(-1)!.fn();
    await flush();
  }
  ports.at(-1)!.answer();
  await flush();
  ports.at(-1)!.drop();
  await flush();
}

describe('待ち受け直後に切れるホストの再接続', () => {
  it('待ち受けを受けてもすぐ切れ続けるなら、上限で止まり error を示す', async () => {
    await updateSettings({ mcpBridge: true });
    const { deps, ports, timers } = setup();
    const bridge = new McpBridge(deps);
    await bridge.start();
    await exhaustRetries(ports, timers);
    expect(deps.connectNative).toHaveBeenCalledTimes(1 + MCP_MAX_RECONNECTS);
    expect(retryTimers(timers).map((t) => t.ms)).toEqual([1000, 2000, 4000]);
    expect(bridge.getStatus().state).toBe('error');
  });

  it('待ち受けが一定の時間続いたあとに切れたら、回数を戻して 1 秒後から試す', async () => {
    await updateSettings({ mcpBridge: true });
    const { deps, ports, timers } = setup();
    const bridge = new McpBridge(deps);
    await bridge.start();
    ports[0].answer();
    await flush();
    ports[0].drop();
    await flush();
    retryTimers(timers).at(-1)!.fn();
    await flush();
    ports[1].answer();
    await flush();
    resetTimers(timers).at(-1)!.fn();
    ports[1].drop();
    await flush();
    expect(retryTimers(timers).map((t) => t.ms)).toEqual([1000, 1000]);
  });

  it('切断で回数を戻す予定を解除し、古い予定が動いても回数は戻さない', async () => {
    await updateSettings({ mcpBridge: true });
    const { deps, ports, timers } = setup();
    const bridge = new McpBridge(deps);
    await bridge.start();
    ports[0].answer();
    await flush();
    const handle = timers.findIndex((t) => t.ms === MCP_RETRY_RESET_MS) + 1;
    ports[0].drop();
    await flush();
    expect(deps.clearTimer).toHaveBeenCalledWith(handle);
    retryTimers(timers).at(-1)!.fn();
    await flush();
    // 解除が間に合わず古い予定が動いても、もう今の接続ではないので回数は戻さない
    resetTimers(timers)[0].fn();
    ports[1].drop();
    await flush();
    expect(retryTimers(timers).map((t) => t.ms)).toEqual([1000, 2000]);
  });

  it('無効化と、つなぎ直しの新しい接続でも、回数を戻す予定を解除する', async () => {
    await updateSettings({ mcpBridge: true });
    const { deps, ports, timers } = setup();
    const bridge = new McpBridge(deps);
    await bridge.start();
    ports[0].answer();
    await flush();
    await bridge.connect(true);
    await flush();
    expect(deps.clearTimer).toHaveBeenCalledWith(timers.findIndex((t) => t.ms === MCP_RETRY_RESET_MS) + 1);
    ports[1].answer();
    await flush();
    await updateSettings({ mcpBridge: false });
    await flush();
    expect(deps.clearTimer).toHaveBeenCalledWith(timers.lastIndexOf(resetTimers(timers).at(-1)!) + 1);
    expect(bridge.getStatus().state).toBe('disabled');
  });

  it('上限で止まったあとも、「つなぎ直す」でつなぎ直せ、次の切断では再接続を予約する', async () => {
    await updateSettings({ mcpBridge: true });
    const { deps, ports, timers } = setup();
    const bridge = new McpBridge(deps);
    await bridge.start();
    await exhaustRetries(ports, timers);
    await bridge.connect(true);
    await flush();
    expect(deps.connectNative).toHaveBeenCalledTimes(2 + MCP_MAX_RECONNECTS);
    expect(ports.at(-1)!.configs()).toHaveLength(1);
    ports.at(-1)!.drop();
    await flush();
    expect(retryTimers(timers).at(-1)!.ms).toBe(1000);
    expect(bridge.getStatus().state).toBe('connecting');
  });

  it('上限で止まったあとも、オフからオンへの切り替えでつなぎ直せ、次の切断では再接続を予約する', async () => {
    await updateSettings({ mcpBridge: true });
    const { deps, ports, timers } = setup();
    const bridge = new McpBridge(deps);
    await bridge.start();
    await exhaustRetries(ports, timers);
    await updateSettings({ mcpBridge: false });
    await flush();
    await updateSettings({ mcpBridge: true });
    await flush();
    expect(deps.connectNative).toHaveBeenCalledTimes(2 + MCP_MAX_RECONNECTS);
    ports.at(-1)!.drop();
    await flush();
    expect(retryTimers(timers).at(-1)!.ms).toBe(1000);
  });

  it('上限で止まったあと、管理画面を開いたときの自動接続ではホストを起動せず、上限も解除しない', async () => {
    await updateSettings({ mcpBridge: true });
    const { deps, ports, timers } = setup();
    const bridge = new McpBridge(deps);
    await bridge.start();
    await exhaustRetries(ports, timers);
    // 画面を何度開いても、強制でない接続ではつながない
    await bridge.connect();
    await bridge.connect();
    await flush();
    expect(deps.connectNative).toHaveBeenCalledTimes(1 + MCP_MAX_RECONNECTS);
    expect(bridge.getStatus().state).toBe('error');
    // 「つなぎ直す」の明示操作なら、つなぐ
    await bridge.connect(true);
    await flush();
    expect(deps.connectNative).toHaveBeenCalledTimes(2 + MCP_MAX_RECONNECTS);
  });

  it('自動の再接続を待つ間に管理画面を開いても、すぐにはつながず、予定どおり上限で止まる', async () => {
    await updateSettings({ mcpBridge: true });
    const { deps, ports, timers } = setup();
    const bridge = new McpBridge(deps);
    await bridge.start();
    for (let i = 0; i < MCP_MAX_RECONNECTS; i++) {
      // host_status の待ち切れ: 状態は error のまま、再接続の予定が入る (管理画面は error を見て接続を送る)
      helloTimers(timers).at(-1)!.fn();
      await flush();
      expect(bridge.getStatus().state).toBe('error');
      const before = (deps.connectNative as ReturnType<typeof vi.fn>).mock.calls.length;
      await bridge.connect();
      await flush();
      expect(deps.connectNative).toHaveBeenCalledTimes(before);
      retryTimers(timers).at(-1)!.fn();
      await flush();
    }
    helloTimers(timers).at(-1)!.fn();
    await flush();
    await bridge.connect();
    await flush();
    expect(retryTimers(timers).map((t) => t.ms)).toEqual([1000, 2000, 4000]);
    expect(deps.connectNative).toHaveBeenCalledTimes(1 + MCP_MAX_RECONNECTS);
    expect(bridge.getStatus().state).toBe('error');
    expect(ports).toHaveLength(1 + MCP_MAX_RECONNECTS);
  });

  it('同じ service worker で起動のイベントが重なっても、予定の待ち時間を飛ばさず、最後の試行は予定どおり動く', async () => {
    await updateSettings({ mcpBridge: true });
    const { deps, ports, timers } = setup();
    const bridge = new McpBridge(deps);
    await bridge.start();
    for (let i = 0; i < MCP_MAX_RECONNECTS; i++) {
      ports.at(-1)!.answer();
      await flush();
      ports.at(-1)!.drop();
      await flush();
      // 予定の前に onStartup などで start が呼ばれても、ホストを起動しない
      const before = ports.length;
      await bridge.start();
      await flush();
      expect(ports).toHaveLength(before);
      // 予定のタイマー自身の試行は、上限の回数目 (最後) でも止めない
      retryTimers(timers).at(-1)!.fn();
      await flush();
      expect(ports).toHaveLength(before + 1);
    }
    expect(retryTimers(timers).map((t) => t.ms)).toEqual([1000, 2000, 4000]);
  });

  it('上限で止まったあとの start では、ホストを起動しない', async () => {
    await updateSettings({ mcpBridge: true });
    const { deps, ports, timers } = setup();
    const bridge = new McpBridge(deps);
    await bridge.start();
    await exhaustRetries(ports, timers);
    await bridge.start();
    await flush();
    expect(deps.connectNative).toHaveBeenCalledTimes(1 + MCP_MAX_RECONNECTS);
    expect(bridge.getStatus().state).toBe('error');
  });

  it('上限で止まったあとも、ポートの変更でつなぎ直せる', async () => {
    await updateSettings({ mcpBridge: true });
    const { deps, ports, timers } = setup();
    const bridge = new McpBridge(deps);
    await bridge.start();
    await exhaustRetries(ports, timers);
    await updateSettings({ mcpPort: 17400 });
    await flush();
    expect(ports.at(-1)!.configs().map((m) => m.port)).toEqual([17400]);
    ports.at(-1)!.drop();
    await flush();
    expect(retryTimers(timers).at(-1)!.ms).toBe(1000);
  });
});
