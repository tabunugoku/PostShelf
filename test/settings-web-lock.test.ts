// 版: v86
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { getSettings, resetSettings, updateSettings } from '../src/shared/settings';
import { installChromeMock } from './chrome-mock';

beforeEach(() => {
  installChromeMock();
  // 拡張のページとして扱う (ロックは拡張のページでだけ使う)
  vi.stubGlobal('location', { protocol: 'chrome-extension:' });
});
afterEach(() => {
  delete (navigator as { locks?: unknown }).locks;
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it('navigator.locks があるとき、設定の書き込みは postshelf:settings のロックの中で行う', async () => {
  const request = vi.fn(async (_name: string, callback: () => unknown) => callback());
  Object.defineProperty(navigator, 'locks', { value: { request }, configurable: true });
  await updateSettings({ mcpBridge: true });
  expect(request).toHaveBeenCalledWith('postshelf:settings', expect.any(Function));
  expect((await getSettings()).mcpBridge).toBe(true);
});

it('reset もロックの中で、バックアップから保存までを行う', async () => {
  const request = vi.fn(async (_name: string, callback: () => unknown) => callback());
  Object.defineProperty(navigator, 'locks', { value: { request }, configurable: true });
  await resetSettings();
  expect(request).toHaveBeenCalledTimes(1);
  expect(request).toHaveBeenCalledWith('postshelf:settings', expect.any(Function));
});

it('navigator.locks が無いときも、設定は書ける', async () => {
  delete (navigator as { locks?: unknown }).locks;
  await updateSettings({ sidebarWidth: 300 });
  expect((await getSettings()).sidebarWidth).toBe(300);
});

it('x.com のページ (拡張のページではない) では、設定の書き込みは navigator.locks を使わない', async () => {
  vi.stubGlobal('location', { protocol: 'https:' });
  const request = vi.fn(async (_name: string, callback: () => unknown) => callback());
  Object.defineProperty(navigator, 'locks', { value: { request }, configurable: true });
  await updateSettings({ mcpBridge: true });
  expect(request).not.toHaveBeenCalled();
  expect((await getSettings()).mcpBridge).toBe(true);
});
