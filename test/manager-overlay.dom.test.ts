import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { installManagerOverlay, watchDisplaySettings } from '../src/content/managerOverlay';
import { updateSettings } from '../src/shared/settings';
import { installChromeMock } from './chrome-mock';

const fixture = readFileSync('test/fixtures/manager-navigation.html', 'utf8');
const launchers = () => document.querySelectorAll('.postshelf-launcher');
let stop: () => void;

beforeEach(() => {
  installChromeMock();
  document.body.innerHTML = fixture;
});

afterEach(() => {
  stop?.();
  vi.restoreAllMocks();
});

it('既定では非表示で、設定変更だけで追加と削除ができる', async () => {
  stop = watchDisplaySettings(vi.fn());
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(launchers()).toHaveLength(0);
  await updateSettings({ showXSidebar: true });
  await vi.waitFor(() => expect(launchers()).toHaveLength(1));
  await updateSettings({ showXSidebar: false });
  await vi.waitFor(() => expect(launchers()).toHaveLength(0));
});

it('本体の履歴の直後にだけ置き、X がナビゲーションを置き換えても重複しない', async () => {
  stop = installManagerOverlay();
  expect(launchers()).toHaveLength(1);
  expect(launchers()[0].previousElementSibling?.id).toBe('history');
  expect(launchers()[0].nextElementSibling?.id).toBe('studio');
  const template = document.querySelector('template')!;
  document.querySelector('header')!.replaceWith(template.content.cloneNode(true));
  await Promise.resolve();
  expect(launchers()).toHaveLength(1);
  expect(launchers()[0].previousElementSibling?.querySelector('a')?.id).toBe('bookmarks');
  stop();
  await Promise.resolve();
  expect(launchers()).toHaveLength(0);
});

it('外部リンク・いいねには置かず、同じリンクの再利用に追従する', async () => {
  const link = document.querySelector<HTMLAnchorElement>('#history')!;
  link.href = 'https://example.com/i/history';
  stop = installManagerOverlay();
  expect(launchers()).toHaveLength(0);
  link.href = '/i/history/?q=test';
  await Promise.resolve();
  expect(launchers()).toHaveLength(1);
  link.href = '/i/history/likes';
  await Promise.resolve();
  expect(launchers()).toHaveLength(0);
});

it('ページからの合成クリックで管理画面を開かない', () => {
  const attach = vi.spyOn(HTMLElement.prototype, 'attachShadow');
  const send = vi.fn();
  chrome.runtime.sendMessage = send;
  stop = installManagerOverlay();
  expect(launchers()[0].shadowRoot).toBeNull();
  const root = attach.mock.results[0].value as ShadowRoot;
  root.querySelector('button')!.click();
  expect(send).not.toHaveBeenCalled();
  expect(attach).toHaveBeenCalledTimes(1);
});
