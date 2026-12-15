import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { installChromeMock } from './chrome-mock';
import { formatDate, t } from '../src/shared/strings';
import { ensureContextValid, isContextValid, onContextInvalidated } from '../src/content/context';
import { watchBody } from '../src/content/domwatch';
import { ensureCollectButton, refreshCollectButton } from '../src/content/collect';
import { cleanupButtonUi, injectButtons } from '../src/content/buttons';
import { resetAccount, setCurrentAccount } from '../src/content/account';

function invalidateChromeContext(): void {
  const err = () => {
    throw new Error('Extension context invalidated.');
  };
  const c = (globalThis as any).chrome;
  c.runtime.id = undefined;
  c.runtime.getManifest = err;
  c.runtime.getURL = err;
  c.i18n.getMessage = err;
  c.i18n.getUILanguage = err;
  c.storage.local.get = async () => err();
  c.storage.local.set = async () => err();
}

describe('extension context invalidation', () => {
  beforeEach(() => {
    installChromeMock('ja');
    (globalThis as any).chrome.runtime.id = 'test-ext-id';
    resetAccount();
    setCurrentAccount({ id: 'me', handle: 'me', lastSeenAt: 0 });
    document.body.innerHTML = '';
    history.replaceState(null, '', '/i/history');
  });

  afterEach(() => {
    cleanupButtonUi();
    document.body.innerHTML = '';
    vi.restoreAllMocks();
  });

  it('t() and formatDate() fall back cleanly when chrome.i18n throws Extension context invalidated', () => {
    invalidateChromeContext();
    expect(() => t('collectTitle')).not.toThrow();
    expect(t('collectTitle')).toBe('collectTitle');
    expect(() => formatDate('2026-10-01T12:00:00Z')).not.toThrow();
    expect(formatDate('2026-10-01T12:00:00Z')).not.toBe('');
  });

  it('runs registered cleanups once when runtime.id disappears and skips DOM/collect updates', async () => {
    expect(isContextValid()).toBe(true);
    ensureCollectButton();
    expect(document.querySelector('.postshelf-collect')).not.toBeNull();

    const cleanup = vi.fn();
    const unreg = onContextInvalidated(cleanup);
    const bodyCb = vi.fn();
    const unwatch = watchBody(bodyCb);

    invalidateChromeContext();
    expect(isContextValid()).toBe(false);
    expect(ensureContextValid()).toBe(false);
    expect(cleanup).toHaveBeenCalledTimes(1);
    // 2 回目以降は重複実行しない
    expect(ensureContextValid()).toBe(false);
    expect(cleanup).toHaveBeenCalledTimes(1);

    // 無効化後の呼び出しは例外も未処理の拒否も起こさない
    await expect(refreshCollectButton()).resolves.toBeUndefined();
    expect(() => injectButtons()).not.toThrow();

    unreg();
    unwatch();
  });
});
