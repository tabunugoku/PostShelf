import { readFileSync } from 'node:fs';
import type { ExportData } from '../src/shared/storage';
import { render } from 'preact';
import { act } from 'preact/test-utils';
import { BroadcastChannel } from 'node:worker_threads';
import { beforeEach, afterEach, expect, it, vi } from 'vitest';
import { installChromeMock } from './chrome-mock';
import { updateSettings } from '../src/shared/settings';
import { mount } from '../server/chrome/overview';

const sync = vi.hoisted(() => vi.fn());
vi.mock('../server/chrome/session', async importOriginal => ({
  ...await importOriginal<typeof import('../server/chrome/session')>(),
  current: async () => ({ binding: 'sample' }),
  connection: () => ({ sync }),
}));

beforeEach(() => {
  installChromeMock();
  vi.stubGlobal('BroadcastChannel', BroadcastChannel);
  for (const area of [chrome.storage.session, chrome.storage.local]) {
    Object.assign(area, { onChanged: chrome.storage.onChanged });
  }
  document.body.innerHTML = '<div id="app"></div>';
  history.replaceState(null, '', '/manager.html');
  sync.mockReset();
});

afterEach(() => {
  act(() => render(null, document.getElementById('app')!));
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it('popup で登録先の未分類と最近3件を表示し、アーカイブは数えない', async () => {
  history.replaceState(null, '', '/popup.html');
  const posts = Array.from({ length: 5 }, (_, i) => ({
    tweetId: String(100 + i), savedAt: i, folderIds: ['inbox'], archived: i === 4,
    snapshot: { text: '架空の投稿' + i, handle: '@sample_post', author: '見本', media: [] },
  }));
  sync.mockResolvedValue({ page: { handle: 'sample_a', account: 'a', folders: [], posts }, pending: [] });
  act(() => mount());
  await vi.waitFor(() => expect(document.querySelector('.hd-count')?.textContent).toContain('4'));
  expect(document.querySelector('.popup-account')?.textContent).toContain('sample_a');
  expect(document.body.textContent).toContain('架空の投稿3');
  expect(document.body.textContent).not.toContain('架空の投稿0');
  expect(document.body.textContent).not.toContain('架空の投稿4');
});

it.each(['manager', 'sidepanel'])('%s の変更通知で一覧と件数を更新し、失効したら表示を消す', async surface => {
  history.replaceState(null, '', '/' + surface + '.html');
  const page = { handle: 'sample_a', folders: [], posts: [] };
  const post = {
    tweetId: '100', folderIds: ['inbox'], savedAt: Date.now(),
    snapshot: { text: '架空の投稿', handle: '@sample_post', author: '見本', media: [] },
  };
  sync.mockResolvedValueOnce({ page })
    .mockResolvedValueOnce({ page: { ...page, posts: [post] } })
    .mockRejectedValueOnce(new Error('401'));
  const channel = new BroadcastChannel('postshelf:changes:sample');
  try {
    act(() => mount());
    const count = () => document.querySelector('.bar-count')?.textContent;
    await vi.waitFor(() => expect(count()).toContain('0'));
    channel.postMessage(null);
    await vi.waitFor(() => expect(count()).toContain('1'));
    expect(document.querySelector('[data-row="100"]')?.textContent).toContain('架空の投稿');
    channel.postMessage(null);
    await vi.waitFor(() => expect(document.querySelector('[role=status]')?.textContent).toContain('401'));
    expect(document.querySelector('[data-row]')).toBeNull();
  } finally {
    channel.close();
  }
});

it('追加表示前に全選択した投稿の削除には、別タブで更新する前の位置を使う', async () => {
  const posts = Array.from({ length: 35 }, (_, index) => ({
    accountId: 'a', tweetId: String(100 + index), folderIds: ['inbox'], savedAt: Date.now() - index,
    version: { generation: 'sample', revision: 1 },
    snapshot: { text: '架空の投稿', handle: '@sample_post', author: '見本', media: [] },
  }));
  const page = {
    handle: 'sample_a', folders: [], posts, account: 'a', cursor: 35, serverId: 'sample', epoch: 'one',
    scopes: ['read', 'delete', 'save'], writes: { version: 1, operations: ['bulkDelete'] },
  };
  sync.mockResolvedValueOnce({ page, pending: [] })
    .mockResolvedValue({ page: { ...page, cursor: 36 }, pending: [] });
  act(() => mount());
  const row = await vi.waitFor(() => {
    const first = document.querySelector<HTMLElement>('[data-row="100"]');
    if (!first) throw new Error('一覧待ち');
    return first;
  });
  function press(key: string) {
    act(() => void row.dispatchEvent(new KeyboardEvent('keydown', { key, ctrlKey: key === 'a', bubbles: true })));
  }
  press('a');
  act(() => void window.dispatchEvent(new Event('online')));
  await vi.waitFor(() => expect(sync).toHaveBeenCalledTimes(2));
  press('Delete');
  const button = document.querySelector<HTMLButtonElement>('.danger-solid')!;
  expect(button.closest('.dialog')?.textContent).toContain(chrome.i18n.getMessage('serverRetained'));
  act(() => button.click());
  await vi.waitFor(() => expect(sync).toHaveBeenCalledTimes(3));
  const change = sync.mock.calls[2][1];
  expect(change.add).toMatchObject({ kind: 'bulkDelete', base: 35, input: { archived: false } });
  expect(change.add.input.tweetIds).toHaveLength(35);
});

it('仕分けの印を付けた後で別端末が分類しても、仕分け開始時の位置を渡す', async () => {
  await updateSettings({ triageMulti: true });
  history.replaceState(null, '', '#triage');
  const post = {
    accountId: 'a', tweetId: '100', folderIds: ['inbox'], savedAt: Date.now(),
    version: { generation: 'sample', revision: 1 },
    snapshot: { text: '架空の投稿', handle: '@sample_post', author: '見本', media: [] },
  };
  const page = {
    handle: 'sample_a', posts: [post], account: 'a', cursor: 1, serverId: 'sample', epoch: 'one',
    folders: ['first', 'second'].map((id, order) => ({ id, name: id, icon: 'ti-folder', order, accountId: 'a' })),
    scopes: ['read', 'classify'], writes: { version: 1, operations: ['bulkClassify'] },
  };
  sync.mockResolvedValueOnce({ page, pending: [] }).mockResolvedValue({
    page: { ...page, cursor: 2, posts: [{ ...post, folderIds: ['second'] }] }, pending: [],
  });
  act(() => mount());
  await vi.waitFor(() => expect(document.querySelector('.triage-confirm')).not.toBeNull());
  act(() => document.querySelector<HTMLButtonElement>('[data-key-slot="0"]')!.click());
  act(() => void window.dispatchEvent(new Event('online')));
  await vi.waitFor(() => expect(sync).toHaveBeenCalledTimes(2));
  act(() => document.querySelector<HTMLButtonElement>('.triage-confirm')!.click());
  await vi.waitFor(() => expect(sync).toHaveBeenCalledTimes(3));
  expect(sync.mock.calls[2][1].add).toMatchObject({ kind: 'bulkClassify', base: 1, input: { add: ['first'] } });
});

it('編集中に別端末が子を移動しても、削除確認の件数を計算した位置で送る', async () => {
  const parent = { id: 'parent', accountId: 'a', order: 0, icon: 'ti-folder', name: '親' };
  const child = { ...parent, id: 'child', order: 1, name: '子' };
  const page = {
    handle: 'sample_a', account: 'a', cursor: 7, serverId: 'sample', epoch: 'one',
    folders: [parent, child], posts: [], scopes: ['read', 'folders'], writes: { version: 1, operations: ['folder'] },
  };
  sync.mockResolvedValueOnce({ page, pending: [] }).mockResolvedValue({
    page: { ...page, cursor: 8, folders: [parent, { ...child, parentId: parent.id }] }, pending: [],
  });
  act(() => mount());
  const edit = '[data-folder-id="parent"] .more-btn';
  await vi.waitFor(() => expect(document.querySelector(edit)).not.toBeNull());
  act(() => document.querySelector<HTMLButtonElement>(edit)!.click());
  act(() => void window.dispatchEvent(new Event('online')));
  await vi.waitFor(() => expect(sync).toHaveBeenCalledTimes(2));
  const del = document.querySelector<HTMLButtonElement>('.menu-edit .ti-trash')!.closest('button')!;
  act(() => del.click());
  await vi.waitFor(() => expect(document.querySelector('.danger-solid')).not.toBeNull());
  act(() => document.querySelector<HTMLButtonElement>('.danger-solid')!.click());
  await vi.waitFor(() => expect(sync).toHaveBeenCalledTimes(3));
  expect(sync.mock.calls[2][1].add).toMatchObject({ base: 7, input: { edit: { action: 'delete', id: 'parent' } } });
});

it('P02 の複数所属・未分類・アーカイブと全半角検索で通常版の件数と投稿順を保つ', async () => {
  const { restored, views }: { restored: ExportData; views: Record<string, string[]> } =
    JSON.parse(readFileSync('test/fixtures/parity-reference.json', 'utf8'));
  const page = {
    account: 'sample_a', handle: 'sample_a', scopes: ['read'],
    folders: restored.folders.filter(f => f.accountId === 'sample_a'),
    posts: restored.bookmarks.filter(p => p.accountId === 'sample_a'),
  };
  sync.mockResolvedValue({ page, pending: [] });
  act(() => mount());
  await vi.waitFor(() => expect(document.querySelector('.bar-count')).not.toBeNull());
  const result = () => [...document.querySelectorAll<HTMLElement>('[data-row]')].map(row => row.dataset.row);
  expect(result()).toEqual(views.saved);
  const search = document.querySelector<HTMLInputElement>('.search input')!;
  act(() => {
    search.value = 'abc';
    search.dispatchEvent(new Event('input', { bubbles: true }));
  });
  expect(result()).toEqual(views.width);
  expect(document.querySelector('[data-row] mark')).not.toBeNull();
  act(() => {
    search.value = '';
    search.dispatchEvent(new Event('input', { bubbles: true }));
  });
  for (const [folder, key] of [['root', 'ancestor'], ['leaf', 'leaf'], ['inbox', 'inbox'], ['@archive', 'archive']]) {
    const row = document.querySelector<HTMLElement>('[data-folder-id="' + folder + '"]')!;
    expect(row.querySelector('.n, .badge')?.textContent).toBe(String(views[key].length));
    act(() => row.click());
    expect(result()).toEqual(views[key]);
  }
});

it('501件の選択上限と、権限・版不足による保留の再開方法を区別して表示する', async () => {
  const posts = Array.from({ length: 501 }, (_, index) => ({
    accountId: 'a', tweetId: String(100 + index), folderIds: ['inbox'], savedAt: Date.now() - index,
    version: { generation: 'sample', revision: 1 },
    snapshot: { text: '架空の投稿', handle: '@sample_post', author: '見本', media: [] },
  }));
  sync.mockResolvedValue({
    page: { account: 'a', handle: 'sample_a', posts, folders: [], scopes: ['read', 'archive'] },
    remote: {},
    pending: [
      { operation: 'one', kind: 'bulkDelete', input: { tweetIds: ['100'] } },
      { operation: 'two', kind: 'bulkArchive', input: { tweetIds: ['101'] } },
    ],
  });
  act(() => mount());
  await vi.waitFor(() => expect(document.querySelector('[data-row]')).not.toBeNull());
  const event = new KeyboardEvent('keydown', { key: 'a', ctrlKey: true, bubbles: true });
  act(() => void document.querySelector('[data-row]')!.dispatchEvent(event));
  for (const key of ['serverBatchLimit', 'serverNeedUpdate', 'serverNeedGrant', 'serverWaitUndo']) {
    expect(document.body.textContent).toContain(chrome.i18n.getMessage(key));
  }
  expect(sync).toHaveBeenCalledTimes(1);
});
