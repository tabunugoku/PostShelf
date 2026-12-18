// 版: v90
import { render } from 'preact';
import { act } from 'preact/test-utils';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { App } from '../src/manager/App';
import { INBOX_ID } from '../src/shared/models';
import { getSettings, updateSettings } from '../src/shared/settings';
import { createFolder, getBookmark, setArchived, setBookmarkFolders } from '../src/shared/storage';
import { t } from '../src/shared/strings';
import { installChromeMock } from './chrome-mock';

const get = (selector: string) => document.querySelector<HTMLElement>(selector)!;
const byText = (selector: string, text: string) =>
  [...document.querySelectorAll<HTMLElement>(selector)].find((el) => el.textContent?.includes(text))!;
const rows = () => [...document.querySelectorAll<HTMLElement>('[data-row]')].map((el) => el.dataset.row);
const flush = () => act(() => new Promise<void>((resolve) => setTimeout(resolve, 15)));
const click = async (el: HTMLElement) => {
  await act(() => el.click());
  await flush();
};
const openArchive = () => click(byText('.fr', t('archiveName')));
const mount = async (surface: 'tab' | 'sidepanel' = 'tab') => {
  Object.defineProperty(window, 'innerWidth', { value: surface === 'tab' ? 1200 : 360, configurable: true });
  await act(() => render(<App surface={surface} />, get('#app')));
  await flush();
};

let folderId: string;
beforeEach(async () => {
  installChromeMock();
  document.body.innerHTML = '<div id="app"></div>';
  folderId = (await createFolder({ name: 'Sample' })).id;
  for (const id of ['1', '2', '3']) {
    await setBookmarkFolders(id, [id === '1' ? folderId : INBOX_ID], {
      author: 'Sample',
      handle: '@sample_notes',
      text: `note ${id}`,
      media: [],
      url: `https://x.com/sample_notes/status/${id}`,
    });
  }
});
afterEach(() => render(null, get('#app')));

it('アーカイブ直後の取り消しで所属と件数が戻る', async () => {
  await mount();
  await click(get(`[data-row="1"] [aria-label="${t('archivePost')}"]`));
  expect(rows()).not.toContain('1');
  expect(byText('.fr', t('archiveName')).querySelector('.n')?.textContent).toBe('1');
  expect(get('.toast').textContent).toContain(t('archivedCount', 1));
  await click(get('.toast button'));
  expect((await getBookmark('1'))?.folderIds).toEqual([folderId]);
  expect(rows()).toContain('1');
});

it('専用一覧はアーカイブ日時順で検索でき、通常の並び順を変えない', async () => {
  await setArchived(['2'], true);
  await flush();
  await setArchived(['1'], true);
  await mount();
  expect(rows()).toEqual(['3']);
  await openArchive();
  expect(rows()).toEqual(['1', '2']);
  expect(get('.sort-btn').textContent).toContain(t('sortArchivedDesc'));
  await click(get('.sort-btn'));
  await click(byText('[role=option]', t('sortSavedAsc')));
  expect((await getSettings()).sortKey).toBe('savedDesc');
  const search = get('input[type=search]') as HTMLInputElement;
  await act(() => {
    search.value = 'note 2';
    search.dispatchEvent(new Event('input', { bubbles: true }));
  });
  expect(rows()).toEqual(['2']);
});

it('一括でアーカイブし、フォルダ変更とドラッグを禁止し、解除すると未分類に戻る', async () => {
  await mount();
  for (const action of ['archivePost', 'unarchivePost']) {
    await click(get('[data-row="1"] .sel'));
    await click(get('[data-row="2"] .sel'));
    await click(get('.bulk-btn'));
    if (action === 'unarchivePost') {
      expect(get('.menu-bulk').textContent).not.toContain(t('changeFolder'));
      expect(get('[data-row]').draggable).toBe(false);
      expect(get(`[data-row] [aria-label="${t('changeFolder')}"]`)).toBeNull();
    }
    await click(byText('.menu-bulk .menu-item', t(action)));
    if (action === 'archivePost') await openArchive();
  }
  expect(rows()).toEqual([]);
  expect(get('.toast').textContent).toContain(t('unarchivedCount', 2));
  expect((await getBookmark('1'))?.folderIds).toEqual([INBOX_ID]);
  await click(get('.toast button'));
  expect(rows().sort()).toEqual(['1', '2']);
});

it('専用一覧で削除して取り消すとアーカイブ済みのまま戻る', async () => {
  await setArchived(['1'], true);
  await mount();
  await openArchive();
  await click(get(`[data-row] [aria-label="${t('deletePost')}"]`));
  await click(get('.dialog-actions button:last-child'));
  expect(rows()).toEqual([]);
  await click(get('.toast button'));
  expect(rows()).toEqual(['1']);
  expect((await getBookmark('1'))?.archived).toBe(true);
});

it('サイドパネルのカードメニューから解除できる', async () => {
  await setArchived(['1'], true);
  await mount('sidepanel');
  await click(get('.folder-btn'));
  await click(byText('.menu-item', t('archiveName')));
  await click(get('.row-actions .icon-btn'));
  expect(get('.menu-card').textContent).not.toContain(t('changeFolder'));
  await click(byText('.menu-card .menu-item', t('unarchivePost')));
  expect((await getBookmark('1'))?.folderIds).toEqual([INBOX_ID]);
});

it.each([true, false])('仕分けの E で 1 件だけ進み、長押しを無視する (複数選択 %s)', async (triageMulti) => {
  await updateSettings({ triageMulti, lastFolderId: INBOX_ID });
  await mount();
  await click(get('.triage-start'));
  const press = async (repeat: boolean) => {
    await act(() => {
      get('.triage').dispatchEvent(new KeyboardEvent('keydown', { key: 'e', bubbles: true, repeat }));
    });
    await flush();
  };
  await act(() => {
    get('.triage').dispatchEvent(new KeyboardEvent('keydown', { key: 'e', ctrlKey: true, bubbles: true }));
    get('.triage').dispatchEvent(new KeyboardEvent('keydown', { key: 'e', isComposing: true, bubbles: true }));
  });
  await flush();
  expect(rows()).toHaveLength(2);
  await press(false);
  await press(true);
  expect(get('.triage-progress').textContent).toBe('2 / 2');
  expect(rows()).toHaveLength(1);
  await click(get('.triage .toast button'));
  expect(rows()).toHaveLength(2);
});
