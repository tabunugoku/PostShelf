import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { overlayGrant } from '../src/background/overlay';
import { installChromeMock } from './chrome-mock';

const sender = (frameId: number, url: string, tab = 1): chrome.runtime.MessageSender => ({
  id: 'x',
  tab: { id: tab } as chrome.tabs.Tab,
  frameId,
  url,
});
const top = sender(0, 'https://x.com/home');
const frame = sender(1, 'chrome-extension://x/overlay.html');

beforeEach(() => {
  installChromeMock();
  Object.assign(chrome.runtime, { id: 'x' });
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

it('X の最上位から得た許可を同じタブの管理フレームで一度だけ使える', () => {
  const key = overlayGrant(top);
  expect(typeof key).toBe('string');
  expect(overlayGrant({ ...frame, id: 'other' }, key)).toBe(false);
  expect(overlayGrant(sender(2, frame.url!, 2), key)).toBe(false);
  expect(overlayGrant(sender(0, frame.url!), key)).toBe(false);
  expect(overlayGrant(sender(1, 'chrome-extension://x/manager.html'), key)).toBe(false);
  expect(overlayGrant(frame, 'wrong')).toBe(false);
  expect(overlayGrant(frame, key)).toBe(true);
  expect(overlayGrant(frame, key)).toBe(false);
});

it('別のサイトや子フレームから許可を発行できない', () => {
  expect(overlayGrant(sender(0, 'https://example.com/'))).toBe(false);
  expect(overlayGrant(sender(1, top.url!))).toBe(false);
  expect(overlayGrant(frame)).toBe(false);
});

it('再発行前の許可と期限切れの許可は使えない', () => {
  const previous = overlayGrant(top);
  const current = overlayGrant(top);
  expect(overlayGrant(frame, previous)).toBe(false);
  vi.advanceTimersByTime(15_001);
  expect(overlayGrant(frame, current)).toBe(false);
});
