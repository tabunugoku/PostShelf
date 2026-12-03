// 版: v86
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { enableMcpBridge, ensureMcpConnected, releaseMcpPermissionIfOff, requestMcpPermission } from '../src/manager/mcpControl';
import { getSettings, resetSettings, restoreSettings, updateSettings } from '../src/shared/settings';
import { installChromeMock } from './chrome-mock';

let perms: { has: boolean; removed: number; requested: number; grant: boolean };
let replies: Record<string, unknown>;
let sent: string[];

beforeEach(() => {
  installChromeMock();
  perms = { has: false, removed: 0, requested: 0, grant: true };
  replies = {};
  sent = [];
  const g = globalThis as any;
  g.chrome.permissions = {
    contains: vi.fn(async () => perms.has),
    request: vi.fn(async () => {
      perms.requested++;
      if (perms.grant) perms.has = true;
      return perms.grant;
    }),
    remove: vi.fn(async () => {
      perms.removed++;
      perms.has = false;
      return true;
    }),
  };
  g.chrome.runtime.sendMessage = vi.fn(async (msg: { type: string }) => {
    sent.push(msg.type);
    return replies[msg.type] ?? { ok: true, status: { state: 'disabled', port: 17322, urls: [] } };
  });
});
afterEach(() => {
  vi.restoreAllMocks();
});

describe('権限の返還は、返す直前に設定を読み直す (指摘 Medium 5)', () => {
  it('設定がまだオフのときだけ、権限を返す', async () => {
    await updateSettings({ mcpBridge: false });
    perms.has = true;
    expect(await releaseMcpPermissionIfOff()).toBe(true);
    expect(perms.removed).toBe(1);
  });

  it('別の画面が直前に連携をオンにしていれば、権限を返さない (先行していたオフの処理が奪わない)', async () => {
    await updateSettings({ mcpBridge: true });
    perms.has = true;
    expect(await releaseMcpPermissionIfOff()).toBe(false);
    expect(perms.removed).toBe(0);
  });

  it('連携をオンにして保存が失敗したら、この操作で新しく得た権限だけを返す', async () => {
    await updateSettings({ mcpBridge: false });
    // 保存 (chrome.storage への書き込み) が失敗する
    const spy = vi.spyOn(chrome.storage.local, 'set').mockRejectedValueOnce(new Error('保存できない'));
    expect(await enableMcpBridge()).toBe('failed');
    expect(perms.removed).toBe(1);
    spy.mockRestore();
  });

  it('連携の権限を前から持っていたときは、取り消しの処理で返さない', async () => {
    await updateSettings({ mcpBridge: false });
    perms.has = true;
    const permission = requestMcpPermission();
    expect(await permission.granted).toBe(true);
    await permission.release();
    expect(perms.removed).toBe(0);
  });

  it('拒否されたら、権限は取らずに denied を返す', async () => {
    await updateSettings({ mcpBridge: false });
    perms.grant = false;
    expect(await enableMcpBridge()).toBe('denied');
    expect((await getSettings()).mcpBridge).toBe(false);
    expect(perms.removed).toBe(0);
  });
});

describe('管理画面を開いたときの再接続 (指摘 Low 4)', () => {
  it('連携がオンで未接続なら、つなぎ直す', async () => {
    await updateSettings({ mcpBridge: true });
    replies.mcpStatus = { ok: true, status: { state: 'error', port: 17322, urls: [] } };
    await ensureMcpConnected();
    expect(sent).toContain('mcpConnect');
  });

  it('接続中・接続済みなら、何もしない (冪等)', async () => {
    await updateSettings({ mcpBridge: true });
    replies.mcpStatus = { ok: true, status: { state: 'connected', port: 17322, urls: [] } };
    await ensureMcpConnected();
    expect(sent).not.toContain('mcpConnect');
  });

  it('連携がオフなら、何もしない', async () => {
    await updateSettings({ mcpBridge: false });
    await ensureMcpConnected();
    expect(sent).toEqual([]);
  });

  it('chrome.runtime.sendMessage が無い環境では、例外を出さない', async () => {
    await updateSettings({ mcpBridge: true });
    (globalThis as any).chrome.runtime.sendMessage = undefined;
    await expect(ensureMcpConnected()).resolves.toBeUndefined();
  });
});

describe('権限の返還と設定の保存は同じロックで直列になる (指摘 3)', () => {
  it('オンの確定のあとに届いた返還は、権限を奪わない', async () => {
    await updateSettings({ mcpBridge: false });
    perms.has = true;
    const update = updateSettings({ mcpBridge: true });
    const release = releaseMcpPermissionIfOff();
    await update;
    expect(await release).toBe(false);
    expect(perms.removed).toBe(0);
  });
});

describe('接続の強制フラグ (指摘 4)', () => {
  it('つなぎ直しの明示クリックだけが force を付ける', async () => {
    const { sendControl } = await import('../src/manager/mcpControl');
    await sendControl('mcpConnect', true);
    await sendControl('mcpConnect');
    const calls = (globalThis as any).chrome.runtime.sendMessage.mock.calls.map((c: unknown[]) => c[0]);
    expect(calls).toContainEqual({ type: 'mcpConnect', force: true });
    expect(calls).toContainEqual({ type: 'mcpConnect' });
  });
});

describe('保存の直前の権限の確認 (指摘 3・4)', () => {
  it('保存の直前に権限が外されていたら、連携をオンに保存せず denied を返す', async () => {
    await updateSettings({ mcpBridge: false });
    const g = globalThis as any;
    g.chrome.permissions.request = vi.fn(async () => true);
    g.chrome.permissions.contains = vi.fn(async () => false);
    expect(await enableMcpBridge()).toBe('denied');
    expect((await getSettings()).mcpBridge).toBe(false);
  });

  it('初期化の取り消しは、保存の直前に権限が無ければ連携をオフにした値で戻す', async () => {
    await updateSettings({ mcpBridge: true });
    const backup = await resetSettings();
    await restoreSettings(backup, async () => false);
    expect((await getSettings()).mcpBridge).toBe(false);
    await restoreSettings(backup, async () => true);
    expect((await getSettings()).mcpBridge).toBe(true);
  });
});
