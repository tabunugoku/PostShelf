import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { getSettings, updateSettings } from '../src/shared/settings';
import { applyLanguage, readMessages, t, uiLang } from '../src/shared/strings';
import { installChromeMock, loadMessages } from './chrome-mock';

beforeEach(() => {
  installChromeMock('ja');
});

afterEach(async () => {
  await applyLanguage('auto');
  vi.unstubAllGlobals();
});

it('既定と不正値は自動選択、サイドバーは無効になる', async () => {
  expect(await getSettings()).toMatchObject({ language: 'auto', showXSidebar: false });
  await chrome.storage.local.set({ settings: { language: '../ja', showXSidebar: 'true' } });
  expect(await getSettings()).toMatchObject({ language: 'auto', showXSidebar: false });
  expect(await readMessages('constructor')).toBeUndefined();
});

it('言語の保存と同梱辞書の置換、自動選択への復帰', async () => {
  await updateSettings({ language: 'en' });
  const fetch = vi.fn(async () => Response.json(loadMessages('en')));
  vi.stubGlobal('fetch', fetch);
  await applyLanguage((await getSettings()).language);
  expect(t('importDone', 3)).toBe('Imported 3 posts');
  expect(uiLang()).toBe('en');
  await applyLanguage('auto');
  expect(t('allFolderName')).toBe('すべて');
  expect(fetch).toHaveBeenCalledTimes(1);
});

it('X で言語を続けて変えても後から届いた旧言語に戻らない', async () => {
  let resolve!: (value: unknown) => void;
  chrome.runtime.sendMessage = vi.fn()
    .mockReturnValueOnce(new Promise((done) => { resolve = done; }))
    .mockResolvedValueOnce(loadMessages('zh_TW'));
  const earlier = applyLanguage('en', true);
  await applyLanguage('zh_TW', true);
  resolve(loadMessages('en'));
  await earlier;
  expect(uiLang()).toBe('zh-TW');
  expect(t('displayLanguage')).toBe('顯示語言');
});
