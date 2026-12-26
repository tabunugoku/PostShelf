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

it('チャットで文字が枠外に残っても隠し、ホームで再表示する', async () => {
  const link = document.querySelector<HTMLElement>('#history')!;
  const label = link.querySelector('span')!;
  const attach = vi.spyOn(HTMLElement.prototype, 'attachShadow');
  const text = new DOMRect(48, 12, 36, 22);
  vi.spyOn(document, 'createRange').mockReturnValue({
    selectNodeContents: vi.fn(),
    getBoundingClientRect: () => text,
  } as unknown as Range);
  label.getBoundingClientRect = () => text;
  link.getBoundingClientRect = () => new DOMRect(0, 0, link.className ? 60 : 200, 50);
  link.querySelector('svg')!.getBoundingClientRect = () => new DOMRect(12, 12, 26, 26);
  stop = installManagerOverlay();
  const root = attach.mock.results[0].value as ShadowRoot;
  const button = root.querySelector('button')!;
  expect(button.classList.contains('icon-only')).toBe(false);
  link.className = 'chat';
  await Promise.resolve();
  expect(button.classList.contains('icon-only')).toBe(true);
  link.className = '';
  await Promise.resolve();
  expect(button.classList.contains('icon-only')).toBe(false);
});

it('新 UI で行がアイコンと左右の余白より狭いときは行の高さを直径にする', () => {
  const link = document.querySelector<HTMLElement>('#history')!;
  link.querySelector('span')!.remove();
  link.getBoundingClientRect = () => new DOMRect(0, 0, 48, 48);
  link.querySelector('svg')!.getBoundingClientRect = () => new DOMRect(10, 10, 28, 28);
  const attach = vi.spyOn(HTMLElement.prototype, 'attachShadow');
  stop = installManagerOverlay();
  const root = attach.mock.results[0].value as ShadowRoot;
  expect(root.querySelector('button')!.style.getPropertyValue('--diameter')).toBe('48px');
});

it('旧 UI の行の高さを保ち、内側の丸い領域に背景を合わせる', () => {
  document.querySelector('header')!.replaceWith(document.querySelector('template')!.content.cloneNode(true));
  const link = document.querySelector<HTMLElement>('#bookmarks')!;
  const icon = link.querySelector('svg')!;
  const pill = document.createElement('div');
  pill.style.borderTopLeftRadius = '999px';
  link.append(pill);
  pill.append(icon);
  link.getBoundingClientRect = () => new DOMRect(0, 0, 60, 58);
  pill.getBoundingClientRect = () => new DOMRect(6, 5, 48, 48);
  icon.getBoundingClientRect = () => new DOMRect(17, 16, 26, 26);
  const attach = vi.spyOn(HTMLElement.prototype, 'attachShadow');
  stop = installManagerOverlay();
  const root = attach.mock.results[0].value as ShadowRoot;
  const style = root.querySelector('button')!.style;
  expect(style.height).toBe('58px');
  expect(style.getPropertyValue('--diameter')).toBe('48px');
});

it('旧 UI の折りたたみ時はリンクが紫でも履歴の SVG の色と位置に合わせる', async () => {
  document.querySelector('header')!.replaceWith(document.querySelector('template')!.content.cloneNode(true));
  const link = document.querySelector<HTMLElement>('#bookmarks')!;
  link.style.color = 'purple';
  link.getBoundingClientRect = () => new DOMRect(0, 0, 50, 50);
  const icon = link.querySelector('svg')!;
  icon.style.fill = 'rgb(231, 233, 234)';
  icon.getBoundingClientRect = () => new DOMRect(12, 12, 26, 26);
  const attach = vi.spyOn(HTMLElement.prototype, 'attachShadow');
  stop = installManagerOverlay();
  const root = attach.mock.results[0].value as ShadowRoot;
  expect(root.querySelector('button')!.style.color).toBe(icon.style.fill);
  root.querySelector('svg')!.getBoundingClientRect = () => new DOMRect(15, 12, 26, 26);
  link.className = 'chat';
  await Promise.resolve();
  expect(root.querySelector('button')!.style.translate).toBe('-3px');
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
