// 版: v86
import { act } from 'preact/test-utils';
import { render } from 'preact';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { installChromeMock, loadMessages } from './chrome-mock';
import { McpSection } from '../src/manager/McpSection';
import { MCP_GUIDE_URL } from '../src/shared/links';
import {
  MCP_API_UNAVAILABLE_MESSAGE,
  MCP_CONNECT_FAILED_MESSAGE,
  MCP_INCOMPATIBLE_HOST_MESSAGE,
} from '../src/shared/mcpprotocol';
import { t } from '../src/shared/strings';
import { getSettings, updateSettings } from '../src/shared/settings';

const flush = () => act(() => new Promise<void>((r) => setTimeout(r, 20)));
const ja = loadMessages('ja');
const label = (key: string) => ja[key].message;
const $ = (selector: string) => document.querySelector(selector) as HTMLElement | null;
const button = (text: string) =>
  [...document.querySelectorAll('button')].filter((b) => b.textContent?.trim() === text).at(-1) ?? null;

let sent: any[];
let replies: Record<string, unknown>;

beforeEach(() => {
  installChromeMock();
  sent = [];
  replies = {
    mcpStatus: { ok: true, status: { state: 'disabled', port: 17322, urls: [] } },
    mcpConnect: { ok: true, status: { state: 'connecting', port: 17322, urls: [] } },
    mcpDisconnect: { ok: true, status: { state: 'disabled', port: 17322, urls: [] } },
    mcpRotateToken: {
      ok: true,
      status: { state: 'connected', port: 17322, urls: ['http://127.0.0.1:17322/mcp'], token: 'sample-token-0002' },
    },
  };
  const g = globalThis as any;
  g.chrome.runtime.sendMessage = vi.fn(async (msg: any) => {
    sent.push(msg);
    return replies[msg.type];
  });
  g.chrome.permissions = {
    request: vi.fn(async () => true),
    remove: vi.fn(async () => true),
    contains: vi.fn(async () => true),
  };
  Object.defineProperty(navigator, 'clipboard', { value: { writeText: vi.fn(async () => {}) }, configurable: true });
  document.body.innerHTML = '<div id="app"></div>';
});

const mount = async () => {
  await act(() => void render(<McpSection />, document.getElementById('app')!));
  await flush();
};

describe('AI エージェント連携の設定 (v86)', () => {
  it('オンにするとき、クリックの中で最初に権限を求め、許可されたら設定をオンにして接続を依頼する', async () => {
    const g = globalThis as any;
    await mount();
    const toggle = $('input[name="mcpBridge"]') as HTMLInputElement;
    toggle.checked = true;
    toggle.dispatchEvent(new Event('change'));
    // 権限の要求は、クリックの処理の中で最初に呼ばれる (await より前)
    expect(g.chrome.permissions.request).toHaveBeenCalledWith({ permissions: ['nativeMessaging'] });
    await flush();
    expect((await getSettings()).mcpBridge).toBe(true);
    expect(sent.map((m) => m.type)).toContain('mcpConnect');
  });

  it('権限が拒否されたら、オフのままにして、拒否の文言を出す', async () => {
    const g = globalThis as any;
    g.chrome.permissions.request = vi.fn(async () => false);
    await mount();
    const toggle = $('input[name="mcpBridge"]') as HTMLInputElement;
    toggle.checked = true;
    toggle.dispatchEvent(new Event('change'));
    await flush();
    expect((await getSettings()).mcpBridge).toBe(false);
    expect(toggle.checked).toBe(false);
    expect($('p.error')?.textContent).toBe(label('mcpPermDenied'));
    expect(sent.map((m) => m.type)).not.toContain('mcpConnect');
  });

  it('オフにすると、設定をオフにし、切断して、権限を返す', async () => {
    const g = globalThis as any;
    await updateSettings({ mcpBridge: true });
    await mount();
    const toggle = $('input[name="mcpBridge"]') as HTMLInputElement;
    toggle.checked = false;
    toggle.dispatchEvent(new Event('change'));
    await flush();
    expect((await getSettings()).mcpBridge).toBe(false);
    expect(sent.map((m) => m.type)).toContain('mcpDisconnect');
    expect(g.chrome.permissions.remove).toHaveBeenCalledWith({ permissions: ['nativeMessaging'] });
  });

  it('アーカイブだけを許可できる', async () => {
    await updateSettings({ mcpBridge: true });
    await mount();
    const toggle = $('input[name="mcpAllowArchive"]') as HTMLInputElement;
    expect(toggle.checked).toBe(false);
    toggle.checked = true;
    toggle.dispatchEvent(new Event('change'));
    await flush();
    expect(await getSettings()).toMatchObject({ mcpAllowArchive: true, mcpAllowWrite: false });
  });

  it('オンのとき、書き込み許可・Tailscale・ポートを保存する', async () => {
    await updateSettings({ mcpBridge: true });
    await mount();
    const allowWrite = $('input[name="mcpAllowWrite"]') as HTMLInputElement;
    allowWrite.checked = true;
    allowWrite.dispatchEvent(new Event('change'));
    await flush();
    expect((await getSettings()).mcpAllowWrite).toBe(true);

    const tailscale = $('input[name="mcpTailscale"]') as HTMLInputElement;
    tailscale.checked = true;
    tailscale.dispatchEvent(new Event('change'));
    await flush();
    expect((await getSettings()).mcpTailscale).toBe(true);

    const port = $('input[name="mcpPort"]') as HTMLInputElement;
    port.value = '17400';
    port.dispatchEvent(new Event('change'));
    await flush();
    expect((await getSettings()).mcpPort).toBe(17400);
  });

  it('範囲外のポート番号は保存せず、元の値に戻す', async () => {
    await updateSettings({ mcpBridge: true });
    await mount();
    const port = $('input[name="mcpPort"]') as HTMLInputElement;
    // 利用者の入力は、input (途中の値) のあとに change (確定) が来る
    port.value = '70000';
    port.dispatchEvent(new Event('input'));
    port.dispatchEvent(new Event('change'));
    await flush();
    expect((await getSettings()).mcpPort).toBe(17322);
    expect(port.value).toBe('17322');
  });

  it('ホストが未登録のときは、案内のリンクと登録コマンド (コピーボタン付き) を出す', async () => {
    await updateSettings({ mcpBridge: true });
    // ホストの未登録は、接続を試したあとの切断で分かる。接続の依頼の応答も、同じ状態を返す
    const notInstalled = { ok: true, status: { state: 'host_not_installed', port: 17322, urls: [] } };
    replies.mcpStatus = notInstalled;
    replies.mcpConnect = notInstalled;
    await mount();
    const link = $('a[href]') as HTMLAnchorElement | null;
    expect(link?.getAttribute('href')).toBe(MCP_GUIDE_URL);
    expect(link?.getAttribute('target')).toBe('_blank');
    expect(link?.getAttribute('rel')).toBe('noopener noreferrer');
    expect(link?.getAttribute('aria-label')).toBe(label('mcpGuideLinkAria'));
    expect($('.mcp-guide code')?.textContent).toBe('npx postshelf-mcp install');
    const copyBtn = $('.mcp-guide .mcp-code-row button') as HTMLButtonElement | null;
    expect(copyBtn?.textContent).toBe(label('mcpCopy'));
    copyBtn?.click();
    await flush();
    expect(navigator.clipboard.writeText).toHaveBeenCalledWith('npx postshelf-mcp install');
    expect(copyBtn?.textContent).toBe(label('mcpCopied'));
  });

  it.each([
    [MCP_API_UNAVAILABLE_MESSAGE, 'mcpStatusApiUnavailable'],
    [MCP_CONNECT_FAILED_MESSAGE, 'mcpStatusConnectFailed'],
    [MCP_INCOMPATIBLE_HOST_MESSAGE, 'mcpStatusIncompatible'],
  ])('%s のときは、未登録の文言と登録の案内を出さず、専用の詳細を出す', async (errorMessage, key) => {
    await updateSettings({ mcpBridge: true });
    const failed = { ok: true, status: { state: 'error', port: 17322, urls: [], errorMessage } };
    replies.mcpStatus = failed;
    replies.mcpConnect = failed;
    await mount();
    const text = document.body.textContent ?? '';
    expect(text).toContain(t('mcpStatusError', t(key)));
    expect(text).not.toContain(label('mcpStatusNotInstalled'));
    expect(text).not.toContain(errorMessage);
    expect($('.mcp-guide')).toBeNull();
  });

  it('API なしのあと「つなぎ直す」で強制の接続を依頼し、戻った状態を出す', async () => {
    await updateSettings({ mcpBridge: true });
    const unavailable = {
      ok: true,
      status: { state: 'error', port: 17322, urls: [], errorMessage: MCP_API_UNAVAILABLE_MESSAGE },
    };
    replies.mcpStatus = unavailable;
    replies.mcpConnect = unavailable;
    await mount();
    replies.mcpConnect = { ok: true, status: { state: 'connecting', port: 17322, urls: [] } };
    button(label('mcpReconnect'))!.click();
    await flush();
    expect(sent.some((m) => m.type === 'mcpConnect' && m.force === true)).toBe(true);
    expect(document.body.textContent).toContain(label('mcpStatusConnecting'));
  });

  it('トークンは既定で隠し、表示と隠すを切り替える', async () => {
    await updateSettings({ mcpBridge: true });
    replies.mcpStatus = {
      ok: true,
      status: { state: 'connected', port: 17322, urls: ['http://127.0.0.1:17322/mcp'], token: 'sample-token-0001' },
    };
    await mount();
    expect($('.mcp-token code')?.textContent).not.toContain('sample-token-0001');
    button(label('mcpTokenShow'))!.click();
    await flush();
    expect($('.mcp-token code')?.textContent).toBe('sample-token-0001');
    button(label('mcpTokenHide'))!.click();
    await flush();
    expect($('.mcp-token code')?.textContent).not.toContain('sample-token-0001');
  });

  it('トークンの作り直しは、確認のあとに実行する', async () => {
    await updateSettings({ mcpBridge: true });
    replies.mcpStatus = {
      ok: true,
      status: { state: 'connected', port: 17322, urls: [], token: 'sample-token-0001' },
    };
    await mount();
    button(label('mcpTokenRotate'))!.click();
    await flush();
    expect(sent.map((m) => m.type)).not.toContain('mcpRotateToken');
    expect(document.body.textContent).toContain(label('mcpTokenRotateConfirm'));
    // 確認のダイアログの「作り直す」を押す (同じ文言のボタンのうち、後ろのもの)
    button(label('mcpTokenRotate'))!.click();
    await flush();
    expect(sent.map((m) => m.type)).toContain('mcpRotateToken');
  });
});

/** 保存された生の値を読み直して、補正の結果を見る (getSettings の本来の経路) */
const normalized = async (raw: Record<string, unknown>) => {
  await chrome.storage.local.set({ settings: raw });
  return getSettings();
};

describe('設定の補正 (v86)', () => {
  it('ポートが範囲外・整数以外のときは既定 (17322) に戻し、範囲内の値は残す', async () => {
    expect((await normalized({ mcpPort: 70000 })).mcpPort).toBe(17322);
    expect((await normalized({ mcpPort: 1.5 })).mcpPort).toBe(17322);
    expect((await normalized({ mcpPort: 1023 })).mcpPort).toBe(17322);
    expect((await normalized({ mcpPort: 17400 })).mcpPort).toBe(17400);
  });

  it('既定はすべてオフ (mcpBridge・mcpAllowWrite・mcpTailscale)', async () => {
    const s = await normalized({});
    expect([s.mcpBridge, s.mcpAllowWrite, s.mcpTailscale]).toEqual([false, false, false]);
  });
});

describe('トークンと URL の扱い (指摘 8)', () => {
  const connectedWithToken = {
    ok: true,
    status: { state: 'connected', port: 17322, urls: ['http://127.0.0.1:17322/mcp'], token: 'sample-token-0001' },
  };

  it('連携がオフになったら (別の画面での変更でも)、トークンと URL をすぐ消す', async () => {
    await updateSettings({ mcpBridge: true });
    replies.mcpStatus = connectedWithToken;
    await mount();
    button(label('mcpTokenShow'))!.click();
    await flush();
    expect($('.mcp-token code')?.textContent).toBe('sample-token-0001');
    await updateSettings({ mcpBridge: false });
    await flush();
    expect($('.mcp-token')).toBeNull();
    expect($('.mcp-urls')).toBeNull();
    expect(document.body.textContent).not.toContain('sample-token-0001');
  });

  it('作り直しの応答が来るまでは、古いトークンを出さず、表示も隠したままに戻す', async () => {
    await updateSettings({ mcpBridge: true });
    replies.mcpStatus = connectedWithToken;
    await mount();
    button(label('mcpTokenShow'))!.click();
    await flush();
    // 作り直しの応答を、テストから遅らせる
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const g = globalThis as any;
    const base = g.chrome.runtime.sendMessage;
    g.chrome.runtime.sendMessage = vi.fn(async (msg: { type: string }) => {
      if (msg.type !== 'mcpRotateToken') return base(msg);
      sent.push(msg.type);
      await gate;
      return { ok: true, status: { state: 'connected', port: 17322, urls: [], token: 'sample-token-0002' } };
    });
    // 作り直しの確認を開き、確認の「作り直す」を押す
    button(label('mcpTokenRotate'))!.click();
    await flush();
    button(label('mcpTokenRotate'))!.click();
    await flush();
    expect(document.body.textContent).not.toContain('sample-token-0001');
    expect($('.mcp-token')).toBeNull();
    // 作り直しの後の読み直しは、ホストの現在のトークン (新しいもの) を返す
    replies.mcpStatus = { ok: true, status: { state: 'connected', port: 17322, urls: [], token: 'sample-token-0002' } };
    release();
    await flush();
    // 新しいトークンは届いても、既定どおり隠したまま出す
    expect($('.mcp-token code')?.textContent).not.toContain('sample-token-0002');
    button(label('mcpTokenShow'))!.click();
    await flush();
    expect($('.mcp-token code')?.textContent).toBe('sample-token-0002');
  });
});

describe('権限の後始末と画面の即時同期 (指摘 4)', () => {
  it('許可の直後に設定の保存が失敗したら、許可した権限を返す (この操作で新しく得た権限だけ)', async () => {
    const g = globalThis as any;
    // 許可の前は権限を持っていなかった (この操作で新しく得る)。許可の後は持っている
    let granted = false;
    g.chrome.permissions.request = vi.fn(async () => {
      granted = true;
      return true;
    });
    g.chrome.permissions.contains = vi.fn(async () => granted);
    await mount();
    vi.spyOn(chrome.storage.local, 'set').mockRejectedValue(new Error('storage'));
    const toggle = $('input[name="mcpBridge"]') as HTMLInputElement;
    toggle.checked = true;
    toggle.dispatchEvent(new Event('change'));
    await flush();
    expect(g.chrome.permissions.request).toHaveBeenCalled();
    expect(g.chrome.permissions.remove).toHaveBeenCalledWith({ permissions: ['nativeMessaging'] });
  });

  it('別の画面でトークンが作り直されたら、通知で旧トークンを隠して即座に表示を更新する', async () => {
    await updateSettings({ mcpBridge: true });
    replies.mcpStatus = {
      ok: true,
      status: { state: 'connected', port: 17322, urls: [], token: 'sample-token-0001' },
    };
    const listeners: Array<(msg: unknown) => void> = [];
    (globalThis as any).chrome.runtime.onMessage = {
      addListener: (l: (msg: unknown) => void) => listeners.push(l),
      removeListener: () => {},
    };
    await mount();
    button(label('mcpTokenShow'))!.click();
    await flush();
    expect($('.mcp-token code')?.textContent).toBe('sample-token-0001');
    // 通知は中身を運ばない。画面は通知のあと mcpStatus で読み直す
    replies.mcpStatus = {
      ok: true,
      status: { state: 'connected', port: 17322, urls: [], token: 'sample-token-0002' },
    };
    await act(() => {
      for (const l of listeners) l({ type: 'mcpStatusChanged' });
    });
    await flush();
    expect(document.body.textContent).not.toContain('sample-token-0001');
    expect($('.mcp-token code')?.textContent).not.toContain('sample-token-0002');
    button(label('mcpTokenShow'))!.click();
    await flush();
    expect($('.mcp-token code')?.textContent).toBe('sample-token-0002');
  });

  it('通知より前に始まった読み出しが通知のあとに届いても、旧トークンは表示しない', async () => {
    await updateSettings({ mcpBridge: true });
    const g = globalThis as any;
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const listeners: Array<(msg: unknown) => void> = [];
    g.chrome.runtime.onMessage = {
      addListener: (l: (msg: unknown) => void) => listeners.push(l),
      removeListener: () => {},
    };
    const base = g.chrome.runtime.sendMessage;
    let first = true;
    // 最初の mcpStatus (画面を開いたときの読み出し) だけ、通知のあとまで返さない
    g.chrome.runtime.sendMessage = vi.fn(async (msg: { type: string }) => {
      if (msg.type === 'mcpStatus' && first) {
        first = false;
        await gate;
        return { ok: true, status: { state: 'connected', port: 17322, urls: [], token: 'sample-token-0001' } };
      }
      return base(msg);
    });
    replies.mcpStatus = { ok: true, status: { state: 'connected', port: 17322, urls: [], token: 'sample-token-0002' } };
    await mount();
    await act(() => {
      for (const l of listeners) l({ type: 'mcpStatusChanged' });
    });
    await flush();
    release();
    await flush();
    expect(document.body.textContent).not.toContain('sample-token-0001');
    button(label('mcpTokenShow'))!.click();
    await flush();
    expect($('.mcp-token code')?.textContent).toBe('sample-token-0002');
    g.chrome.runtime.sendMessage = base;
  });

  it('作り直しの途中に届いた遅延の読み出しは、旧トークンもコピーも戻さない', async () => {
    await updateSettings({ mcpBridge: true });
    const g = globalThis as any;
    const listeners: Array<(msg: unknown) => void> = [];
    g.chrome.runtime.onMessage = {
      addListener: (l: (msg: unknown) => void) => listeners.push(l),
      removeListener: () => {},
    };
    replies.mcpStatus = { ok: true, status: { state: 'connected', port: 17322, urls: [], token: 'sample-token-0001' } };
    await mount();
    button(label('mcpTokenShow'))!.click();
    await flush();
    expect($('.mcp-token code')?.textContent).toBe('sample-token-0001');
    const base = g.chrome.runtime.sendMessage;
    let releaseStatus!: () => void;
    let releaseRotate!: () => void;
    const statusGate = new Promise<void>((r) => (releaseStatus = r));
    const rotateGate = new Promise<void>((r) => (releaseRotate = r));
    let delayStatus = true;
    g.chrome.runtime.sendMessage = vi.fn(async (msg: { type: string }) => {
      // 通知で始まった読み出しを、作り直しの途中まで返さない (旧トークンを含む)
      if (msg.type === 'mcpStatus' && delayStatus) {
        delayStatus = false;
        await statusGate;
        return { ok: true, status: { state: 'connected', port: 17322, urls: [], token: 'sample-token-0001' } };
      }
      if (msg.type === 'mcpRotateToken') {
        await rotateGate;
        return { ok: true, status: { state: 'connected', port: 17322, urls: [] } };
      }
      return base(msg);
    });
    // 作り直しの確認を先に開く (通知のあとも、確認の「作り直す」は残る)
    button(label('mcpTokenRotate'))!.click();
    await flush();
    // 読み出しを 1 つ始める (通知で再読み込み。応答は遅らせる)
    await act(() => {
      for (const l of listeners) l({ type: 'mcpStatusChanged' });
    });
    // 作り直しを始める (応答は遅らせる)
    button(label('mcpTokenRotate'))!.click();
    await flush();
    // 作り直しの途中で、古い読み出しが届く
    releaseStatus();
    await flush();
    expect(document.body.textContent).not.toContain('sample-token-0001');
    // 作り直しの途中は、トークンの欄ごと出さない (コピーも押せない)
    expect($('.mcp-token')).toBeNull();
    releaseRotate();
    await flush();
    g.chrome.runtime.sendMessage = base;
  });

  it('mcpStatusChanged を受けた直後に、旧トークンを状態からも消し、再取得が終わるまで出さない', async () => {
    await updateSettings({ mcpBridge: true });
    const g = globalThis as any;
    const listeners: Array<(msg: unknown) => void> = [];
    g.chrome.runtime.onMessage = {
      addListener: (l: (msg: unknown) => void) => listeners.push(l),
      removeListener: () => {},
    };
    replies.mcpStatus = { ok: true, status: { state: 'connected', port: 17322, urls: [], token: 'sample-token-0001' } };
    await mount();
    button(label('mcpTokenShow'))!.click();
    await flush();
    const base = g.chrome.runtime.sendMessage;
    // 再取得の応答は返さない
    g.chrome.runtime.sendMessage = vi.fn(async (msg: { type: string }) =>
      msg.type === 'mcpStatus' ? new Promise(() => {}) : base(msg));
    await act(() => {
      for (const l of listeners) l({ type: 'mcpStatusChanged' });
    });
    await flush();
    expect(document.body.textContent).not.toContain('sample-token-0001');
    expect($('.mcp-token')).toBeNull();
    g.chrome.runtime.sendMessage = base;
  });

  it('別の画面で連携がオフになった通知は、トークンと URL をすぐ消す', async () => {
    await updateSettings({ mcpBridge: true });
    replies.mcpStatus = {
      ok: true,
      status: { state: 'connected', port: 17322, urls: ['http://127.0.0.1:17322/mcp'], token: 'sample-token-0001' },
    };
    const listeners: Array<(msg: unknown) => void> = [];
    (globalThis as any).chrome.runtime.onMessage = {
      addListener: (l: (msg: unknown) => void) => listeners.push(l),
      removeListener: () => {},
    };
    await mount();
    replies.mcpStatus = { ok: true, status: { state: 'disabled', port: 17322, urls: [] } };
    await act(() => {
      for (const l of listeners) l({ type: 'mcpStatusChanged' });
    });
    await flush();
    expect($('.mcp-token')).toBeNull();
    expect($('.mcp-urls')).toBeNull();
  });
});

describe('作り直しが拒否されたとき (第 8 回レビュー)', () => {
  it('mcpRotateToken が ok:false のとき、古いトークンを出さず、理由を出す', async () => {
    await updateSettings({ mcpBridge: true });
    replies.mcpStatus = {
      ok: true,
      status: { state: 'connected', port: 17322, urls: [], token: 'sample-token-0001' },
    };
    replies.mcpRotateToken = {
      ok: false,
      status: {
        state: 'connected',
        port: 17322,
        urls: [],
        token: 'sample-token-0001',
        errorMessage: 'the current settings are not applied yet; try again shortly',
      },
    };
    await mount();
    button(label('mcpTokenRotate'))!.click();
    await flush();
    // 確認の「作り直す」を押す (同じ文言のボタンのうち、後ろのもの)
    button(label('mcpTokenRotate'))!.click();
    // 拒否のあとの読み直し: ホストは構成の反映待ちで、トークンを返さない
    replies.mcpStatus = { ok: true, status: { state: 'connecting', port: 17322, urls: [] } };
    await flush();
    expect(sent.map((m) => m.type)).toContain('mcpRotateToken');
    expect(document.body.textContent).not.toContain('sample-token-0001');
    expect($('.mcp-token')).toBeNull();
    expect(document.body.textContent).toContain(label('mcpStatusConnecting'));
    expect(document.body.textContent).not.toContain('the current settings are not applied yet');
    // 接頭辞「接続エラー:」が二重にならない (T7-r2 Low 7)
    expect(document.body.textContent).not.toContain('接続エラー: 接続エラー:');
  });
});

describe('作り直しの応答と通知の順番 (第 9 回レビュー)', () => {
  it('作り直しの途中に mcpStatusChanged が届いても、拒否の理由は消えない', async () => {
    await updateSettings({ mcpBridge: true });
    const g = globalThis as any;
    const listeners: Array<(msg: unknown) => void> = [];
    g.chrome.runtime.onMessage = {
      addListener: (l: (msg: unknown) => void) => listeners.push(l),
      removeListener: () => {},
    };
    replies.mcpStatus = { ok: true, status: { state: 'connected', port: 17322, urls: [], token: 'sample-token-0001' } };
    const base = g.chrome.runtime.sendMessage;
    let releaseRotate!: () => void;
    const rotateGate = new Promise<void>((r) => (releaseRotate = r));
    g.chrome.runtime.sendMessage = vi.fn(async (msg: { type: string }) => {
      if (msg.type === 'mcpRotateToken') {
        await rotateGate;
        return {
          ok: false,
          status: {
            state: 'connecting',
            port: 17322,
            urls: [],
            token: 'sample-token-0001',
            errorMessage: 'the current settings are not applied yet; try again shortly',
          },
        };
      }
      return base(msg);
    });
    await mount();
    button(label('mcpTokenRotate'))!.click();
    await flush();
    button(label('mcpTokenRotate'))!.click();
    await flush();
    // 作り直しの応答が返る前に、通知で読み直しが始まる
    await act(() => {
      for (const l of listeners) l({ type: 'mcpStatusChanged' });
    });
    await flush();
    releaseRotate();
    await flush();
    expect(document.body.textContent).toContain(label('mcpStatusConnecting'));
    expect(document.body.textContent).not.toContain('the current settings are not applied yet');
    expect(document.body.textContent).not.toContain('sample-token-0001');
    g.chrome.runtime.sendMessage = base;
  });
});

describe('作り直しの後の状態の取り直し (第 10 回レビュー)', () => {
  it('作り直しが終わると、最新の状態を取り直す', async () => {
    await updateSettings({ mcpBridge: true });
    replies.mcpStatus = { ok: true, status: { state: 'connected', port: 17322, urls: [], token: 'sample-token-0001' } };
    await mount();
    button(label('mcpTokenRotate'))!.click();
    await flush();
    sent.length = 0;
    button(label('mcpTokenRotate'))!.click();
    await flush();
    const types = sent.map((m) => m.type);
    expect(types).toContain('mcpRotateToken');
    expect(types.indexOf('mcpStatus')).toBeGreaterThan(types.indexOf('mcpRotateToken'));
  });
});

describe('未翻訳のエラー詳細を承認済みキーで表示する (T7 Low 2)', () => {
  it('connectNative failed でも英語の内部文言をそのまま出さない', async () => {
    await updateSettings({ mcpBridge: true });
    replies.mcpStatus = {
      ok: true,
      status: { state: 'error', port: 17322, urls: [], errorMessage: 'connectNative failed' },
    };
    replies.mcpConnect = replies.mcpStatus;
    await mount();
    expect(document.body.textContent).toContain(t('mcpStatusConnectFailed'));
    expect(document.body.textContent).not.toContain('connectNative failed');
  });

  it('接続済みでも status.rotateError があれば失敗理由を表示する (T7-r3 Medium 4)', async () => {
    await updateSettings({ mcpBridge: true });
    replies.mcpStatus = {
      ok: true,
      status: {
        state: 'connected',
        port: 17322,
        urls: ['http://127.0.0.1:17322/mcp'],
        token: 'sample-token-0001',
        rotateError: 'disk full',
      },
    };
    await mount();
    expect(document.body.textContent).toContain('disk full');
  });
});
