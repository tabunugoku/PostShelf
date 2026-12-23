// 版: v86
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { installChromeMock, installPanelMock } from './chrome-mock';
import { isTrustedControlSender } from '../src/background/mcpsender';


// 接続の本体はこのテストの対象ではない。呼ばれたかと、返す値だけを見る
const bridge = vi.hoisted(() => ({
  start: vi.fn(async () => {}),
  connect: vi.fn(async () => {}),
  disconnect: vi.fn(async () => {}),
  rotateToken: vi.fn(() => true),
  getStatus: vi.fn(() => ({ state: 'connected', port: 17322, urls: [], token: 'sample-token-0000' })),
}));

vi.mock('../src/background/fulltext', () => ({
  FullTextQueue: class {},
  cleanupAtStartup: async () => {},
}));
vi.mock('../src/background/mcpbridge', () => ({
  McpBridge: class {
    start = bridge.start;
    connect = bridge.connect;
    disconnect = bridge.disconnect;
    rotateToken = bridge.rotateToken;
    getStatus = bridge.getStatus;
  },
}));

const EXT_ID = 'sample-ext-id';
const MANAGER = `chrome-extension://${EXT_ID}/manager.html`;
const SIDEPANEL = `chrome-extension://${EXT_ID}/sidepanel.html`;
const ORIGIN = `chrome-extension://${EXT_ID}`;
const CONTROL_TYPES = ['mcpStatus', 'mcpConnect', 'mcpDisconnect', 'mcpRotateToken'];

/** index.ts を読み込み、メッセージの受け口を取り出す。送り手 (sender) を変えて、同じ受け口に送る */
async function loadListener() {
  installChromeMock();
  const panel = installPanelMock();
  (chrome.runtime as any).id = EXT_ID;
  // 実際の Chrome と同じく、拡張の id を含むページの URL を返す
  (chrome.runtime as any).getURL = (page: string) => `chrome-extension://${EXT_ID}/${page}`;
  await import('../src/background/index');
  // 受け口は、送り手と応答の関数を受け、true (非同期の応答) か何も返さないかを返す
  const listener = panel.onMessage! as unknown as (
    msg: unknown,
    sender: unknown,
    send: (r: unknown) => void,
  ) => boolean | undefined;
  return (msg: unknown, sender: unknown) =>
    new Promise<{ response: any }>((resolve) => {
      const returned = listener(msg, sender, (response: unknown) => resolve({ response }));
      // 応答を返さない (true を返さない) 場合も解決する
      if (returned !== true) resolve({ response: undefined });
    });
}

beforeEach(() => {
  vi.resetModules();
  bridge.start.mockClear();
  bridge.connect.mockClear();
  bridge.disconnect.mockClear();
  bridge.rotateToken.mockClear();
  bridge.getStatus.mockClear();
});
afterEach(() => vi.restoreAllMocks());

describe('制御メッセージの送り手の確認 (指摘 1)', () => {
  it('管理画面とサイドパネルからの 4 つの制御は、通して処理する', async () => {
    const send = await loadListener();
    const senders = [
      { id: EXT_ID, url: MANAGER, frameId: 0 },
      { id: EXT_ID, url: `${SIDEPANEL}?x=1#y`, frameId: 0 },
    ];
    for (const sender of senders) {
      for (const type of CONTROL_TYPES) {
        const { response } = await send({ type }, sender);
        expect(response.ok, `${type} from ${sender.url}`).toBe(true);
      }
    }
    expect(bridge.connect).toHaveBeenCalled();
    expect(bridge.disconnect).toHaveBeenCalled();
    expect(bridge.rotateToken).toHaveBeenCalled();
  });

  const denied: Array<[string, Record<string, unknown>]> = [
    ['x.com のページ (content script)', { id: EXT_ID, tab: { id: 5 }, url: 'https://x.com/home', frameId: 0 }],
    ['他の拡張のページ', { id: 'other-ext-id', url: 'chrome-extension://other-ext-id/manager.html', frameId: 0 }],
    ['拡張のページの iframe', { id: EXT_ID, url: MANAGER, frameId: 3 }],
    ['X 上の管理フレーム', { id: EXT_ID, url: `chrome-extension://${EXT_ID}/overlay.html`, frameId: 2 }],
    ['直接開いた管理フレーム', { id: EXT_ID, url: `chrome-extension://${EXT_ID}/overlay.html`, frameId: 0 }],
    ['この拡張の別のページ', { id: EXT_ID, url: `chrome-extension://${EXT_ID}/popup.html`, frameId: 0 }],
    ['送り手の id が無い', { url: MANAGER }],
    ['タブの中の画面で frameId が無い', { id: EXT_ID, url: MANAGER, tab: { id: 3 } }],
    ['frameId 1 の iframe', { id: EXT_ID, url: SIDEPANEL, frameId: 1 }],
  ];
  for (const [label, sender] of denied) {
    it(`${label} からの制御は断り、トークンも状態も返さない`, async () => {
      const send = await loadListener();
      for (const type of CONTROL_TYPES) {
        const { response } = await send({ type }, sender);
        expect(response).toEqual({ ok: false, error: 'forbidden' });
        expect(JSON.stringify(response)).not.toContain('sample-token-0000');
      }
      expect(bridge.connect).not.toHaveBeenCalled();
      expect(bridge.disconnect).not.toHaveBeenCalled();
      expect(bridge.rotateToken).not.toHaveBeenCalled();
      expect(bridge.getStatus).not.toHaveBeenCalled();
    });
  }
});

describe('isTrustedControlSender', () => {
  const pages = [MANAGER, SIDEPANEL];
  it('拡張の許されたページだけを真にする (クエリと # は無視する)', () => {
    const withHash = { id: EXT_ID, url: `${MANAGER}#triage`, frameId: 0 } as any;
    expect(isTrustedControlSender(withHash, EXT_ID, pages, ORIGIN)).toBe(true);
    expect(isTrustedControlSender({ id: EXT_ID, url: `${MANAGER}/extra` } as any, EXT_ID, pages, ORIGIN)).toBe(false);
  });

  it('selfId が無いときは、送り手が何であっても偽にする', () => {
    expect(isTrustedControlSender({ id: undefined, url: MANAGER } as any, undefined, pages, ORIGIN)).toBe(false);
  });
});

describe('サイドパネルとタブの送り手 (指摘 1)', () => {
  const pages = [MANAGER, SIDEPANEL];
  const check = (sender: Record<string, unknown>) => isTrustedControlSender(sender as any, EXT_ID, pages, ORIGIN);

  it('実際のサイドパネル (tab も frameId も無い) を許可する', () => {
    expect(check({ id: EXT_ID, url: SIDEPANEL, tab: undefined, frameId: undefined })).toBe(true);
  });

  it('タブの中の画面は、frameId が 0 のときだけ許可する (欠落と 1 以上は拒否)', () => {
    expect(check({ id: EXT_ID, url: MANAGER, tab: { id: 3 }, frameId: 0 })).toBe(true);
    expect(check({ id: EXT_ID, url: MANAGER, tab: { id: 3 }, frameId: 1 })).toBe(false);
    expect(check({ id: EXT_ID, url: MANAGER, tab: { id: 3 }, frameId: undefined })).toBe(false);
  });

  it('x.com の content script と、他の拡張のページは拒否する', () => {
    expect(check({ id: EXT_ID, url: 'https://x.com/home', tab: { id: 5 }, frameId: 0 })).toBe(false);
    expect(check({ id: 'other-ext-id', url: 'chrome-extension://other-ext-id/manager.html', tab: undefined, frameId: undefined })).toBe(false);
  });

  it('origin が与えられていて、この拡張のものでなければ拒否する', () => {
    expect(check({ id: EXT_ID, url: SIDEPANEL, origin: 'chrome-extension://other-ext-id' })).toBe(false);
    expect(check({ id: EXT_ID, url: SIDEPANEL, origin: ORIGIN })).toBe(true);
  });
});
