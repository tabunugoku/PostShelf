// 版: v86
import { render } from 'preact';
import { act } from 'preact/test-utils';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SettingsPage } from '../src/manager/Settings';
import { t } from '../src/shared/strings';
import { getSettings, updateSettings } from '../src/shared/settings';
import { installChromeMock } from './chrome-mock';

const flush = () => act(() => new Promise<void>((r) => setTimeout(r, 30)));
const app = () => document.querySelector('#app')!;
const btn = (text: string) =>
  [...document.querySelectorAll<HTMLButtonElement>('button')].find((b) => b.textContent?.includes(text))!;
const click = async (el: Element) => {
  await act(() => void el.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true })));
  await flush();
};

let sent: string[];

beforeEach(async () => {
  installChromeMock();
  sent = [];
  const g = globalThis as any;
  g.chrome.runtime.sendMessage = vi.fn(async (msg: { type: string }) => {
    sent.push(msg.type);
    return { ok: true, status: { state: 'disabled', port: 17322, urls: [] } };
  });
  g.chrome.permissions = {
    request: vi.fn(async () => true),
    remove: vi.fn(async () => true),
    contains: vi.fn(async () => true),
  };
  document.body.innerHTML = '<div id="app"></div>';
  await act(() => void render(<SettingsPage onChanged={() => {}} onApplied={() => {}} onNotice={() => {}} />, app()));
  await flush();
});
afterEach(() => {
  act(() => void render(null, app()));
  vi.restoreAllMocks();
});

/** 設定の初期化を、確認まで進める */
async function resetSettingsScreen() {
  await click(btn(t('settingsResetBtn')));
  await click(document.querySelector<HTMLButtonElement>('[role=alertdialog] button:last-child')!);
}

describe('初期化とAI エージェント連携 (指摘 9)', () => {
  it('連携がオンだった状態で初期化すると、切断して権限を返す', async () => {
    await updateSettings({ mcpBridge: true });
    await resetSettingsScreen();
    expect(sent).toContain('mcpDisconnect');
    expect((globalThis as any).chrome.permissions.remove).toHaveBeenCalledWith({ permissions: ['nativeMessaging'] });
  });

  it('連携がオフだった状態で初期化しても、残存権限を確実に返す', async () => {
    await resetSettingsScreen();
    expect(sent).toContain('mcpDisconnect');
    expect((globalThis as any).chrome.permissions.remove).toHaveBeenCalledWith({ permissions: ['nativeMessaging'] });
  });

  it('取り消しで連携がオンに戻るとき、権限が拒否されたら連携をオフに戻す', async () => {
    await updateSettings({ mcpBridge: true });
    const g = globalThis as any;
    g.chrome.permissions.request = vi.fn(async () => false);
    const onNotice = vi.fn();
    document.body.innerHTML = '<div id="app"></div>';
    await act(() => void render(<SettingsPage onChanged={() => {}} onApplied={() => {}} onNotice={onNotice} />, app()));
    await flush();
    await resetSettingsScreen();
    // 初期化で権限は返された。取り消しの前には、権限を持っていない
    g.chrome.permissions.contains = vi.fn(async () => false);
    // 初期化の通知の「元に戻す」を押す
    const undo = onNotice.mock.calls.at(-1)![1] as () => Promise<void>;
    await act(() => undo());
    await flush();
    expect(g.chrome.permissions.request).toHaveBeenCalledWith({ permissions: ['nativeMessaging'] });
    expect((await getSettings()).mcpBridge).toBe(false);
  });

  it('取り消しでオフに戻した後は、残っていた任意の権限を返す', async () => {
    const g = globalThis as any;
    const onNotice = vi.fn();
    document.body.innerHTML = '<div id="app"></div>';
    await act(() => void render(<SettingsPage onChanged={() => {}} onApplied={() => {}} onNotice={onNotice} />, app()));
    await flush();
    await resetSettingsScreen();
    // 初期化の通知の「元に戻す」の前に、呼び出しの記録を空にする (オフのまま戻すときに返すことを見る)
    g.chrome.permissions.remove.mockClear();
    const undo = onNotice.mock.calls.at(-1)![1] as () => Promise<void>;
    await act(() => undo());
    await flush();
    expect((await getSettings()).mcpBridge).toBe(false);
    expect(g.chrome.permissions.remove).toHaveBeenCalledWith({ permissions: ['nativeMessaging'] });
  });
});
