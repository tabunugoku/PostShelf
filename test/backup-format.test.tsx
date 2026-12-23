// 版: v93
import { render } from 'preact';
import { act } from 'preact/test-utils';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { BackupSection } from '../src/manager/BackupSection';
import { filterSettings } from '../src/manager/Settings';
import { t } from '../src/shared/strings';
import * as storage from '../src/shared/storage';
import { installChromeMock } from './chrome-mock';

const changed = vi.fn();
const applied = vi.fn();
const host = document.createElement('div');
const input = (selector: string) => host.querySelector<HTMLInputElement>('input' + selector)!;
const click = async (label: string) => {
  await act(async () => [...host.querySelectorAll('button')].find((b) => b.textContent === label)!.click());
};

beforeEach(() => {
  installChromeMock();
  document.body.append(host);
  render(<BackupSection
    onApplied={applied}
    onChanged={changed}
    onExportJson={vi.fn()}
  />, host);
});
afterEach(() => {
  render(null, host);
  host.remove();
  vi.restoreAllMocks();
  vi.clearAllMocks();
});

async function selectFile(text: string) {
  const picker = input('[type=file]');
  const file = {
    name: 'sample.postshelf',
    slice: () => ({ text: async () => text.slice(0, 512) }),
    text: async () => text,
  };
  Object.defineProperty(picker, 'files', { configurable: true, value: [file] });
  await act(async () => {
    picker.dispatchEvent(new Event('change', { bubbles: true }));
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

it('形式を切り替えても画像の選択が残り、旧項目名でも検索できる', async () => {
  expect(input('[value=postshelf]').checked).toBe(true);
  expect(input('[type=file]').accept).toContain('.json');
  expect(input('[type=file]').accept).toContain('.postshelf');
  await act(() => input('[name=backupMedia]').click());
  await act(() => input('[value=json]').click());
  expect(host.querySelectorAll('[type=checkbox]')).toHaveLength(0);
  expect(host.textContent).toContain(t('backupJsonInfo'));
  expect(filterSettings(host, t('dataMoveSection'))).toBe(1);
  await act(() => input('[value=postshelf]').click());
  expect(input('[name=backupMedia]').checked).toBe(false);
});

it('旧 JSON は確認するまで書き込まず、統合だけを許可する', async () => {
  const merge = vi.spyOn(storage, 'importData').mockResolvedValue(1);
  const data = { app: 'PostShelf', version: 1, folders: [], bookmarks: [{ tweetId: '1' }] };
  await selectFile(JSON.stringify(data));
  expect(host.querySelector('[name=restoreMode]')).toBeNull();
  await click(t('cancel'));
  expect(merge).not.toHaveBeenCalled();
  await selectFile(JSON.stringify(data));
  await click(t('backupRestore'));
  expect(merge).toHaveBeenCalledWith(data);
  expect(changed).toHaveBeenCalledOnce();
  expect(applied).not.toHaveBeenCalled();
});

it('読めないファイルは取り込まず、選び直せる', async () => {
  const merge = vi.spyOn(storage, 'importData');
  await selectFile('{"app":"other"}');
  expect(host.textContent).toContain(t('importFail'));
  expect(input('[type=file]')).toBeTruthy();
  expect(merge).not.toHaveBeenCalled();
});
