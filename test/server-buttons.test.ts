import { expect, it, vi } from 'vitest';
import { buttonRequest, handleButtons } from '../server/chrome/buttonWorker';
import { editor, type ButtonRequest } from '../server/chrome/editor';
import { installChromeMock } from './chrome-mock';
import { browserWrites } from '../src/shared/libraryAccess';

const { sync, current } = vi.hoisted(() => ({ sync: vi.fn(), current: vi.fn() }));
vi.mock('../server/chrome/session', () => ({
  current, connection: () => ({ sync }), registrationBinding: (s: { binding: string }) => s.binding,
}));

const handle = 'sample_a';
const request = { handle, ids: ['123'] };
const snapshot = { author: '見本', text: '架空の投稿', handle: '@sample_author', url: 'https://x.com/sample_author/status/123', media: [] };
const version = { generation: 'one', revision: 1 };
const post = { tweetId: '123', folderIds: ['child', 'parent'], snapshot, version };
const page = {
  handle, scopes: ['read', 'save', 'classify'], writes: browserWrites, posts: [post], cursor: 1,
  folders: [{ id: 'parent' }, { id: 'child', parentId: 'parent' }],
};

it('パネルで長文を新規保存したら全文の取得を background に依頼する', async () => {
  current.mockResolvedValue({ binding: 'one', handle });
  sync.mockResolvedValue({ page: { ...page, posts: [] }, pending: [] });
  const sendMessage = vi.fn(async () => ({ ok: true }));
  vi.stubGlobal('chrome', { runtime: { sendMessage } });
  try {
    await buttonRequest({ ...request, binding: 'one', action: 'set', snapshot: { ...snapshot, truncated: true } });
    expect(sendMessage).toHaveBeenCalledWith({ type: 'serverFullText', binding: 'one', handle, saved: '123' });
  } finally {
    vi.unstubAllGlobals();
  }
});

it('X に本文を返さず、別の登録と投稿の版からの変更を拒む', async () => {
  current.mockResolvedValue({ binding: 'one', handle });
  sync.mockResolvedValue({ page, pending: [] });
  const state = await buttonRequest(request);
  expect(state.posts[0]).not.toHaveProperty('snapshot');
  const change: ButtonRequest = { ...request, binding: state.binding, action: 'remove', base: version };
  await expect(buttonRequest({ ...change, base: { ...version, revision: 2 } })).rejects.toThrow('409');
  await expect(buttonRequest({ ...change, handle: 'sample_b' })).rejects.toThrow('ACCOUNT');
  current.mockResolvedValue({ binding: 'two', handle });
  await expect(buttonRequest(change)).rejects.toThrow('401');
});

it.each([true, false])('親変更が挟まったときは保存前に止める（既存 %s）', async exists => {
  current.mockResolvedValue({ binding: 'one', handle });
  const moved = { ...page, folders: [{ id: 'child' }], posts: exists ? [post] : [] };
  sync.mockResolvedValue({ page: moved, pending: [] });
  await expect(buttonRequest({
    ...request, action: 'set', binding: 'one', base: exists ? version : undefined,
    folderIds: ['child'], parents: [['parent']],
  })).rejects.toThrow('409');
});

it('保留中の構造変更では専用の案内を返し、解決前は保存しない', async () => {
  current.mockResolvedValue({ binding: 'one', handle });
  sync.mockResolvedValue({ page, pending: [{ kind: 'folder', input: { edit: { action: 'move' } } }] });
  expect((await buttonRequest(request)).blocked).toBe(true);
  await expect(buttonRequest({ ...request, binding: 'one', action: 'set', base: version })).rejects.toThrow('BLOCKED');
});

it('表示中の木の葉だけを保存し、次の操作は確定した版を使う', async () => {
  const state = { ...page, binding: 'one', blocked: false };
  const send = vi.fn().mockResolvedValueOnce({ ...state, posts: [] }).mockResolvedValueOnce(state)
    .mockResolvedValueOnce({ ...state, posts: [] });
  const control = await editor(handle, '123', snapshot, send);
  await control.set(['parent', 'child']);
  expect(send.mock.calls[1][0].folderIds).toEqual(['child']);
  await control.remove();
  expect(send.mock.calls[2][0]).toMatchObject({ action: 'remove', base: version, binding: 'one' });
});

it('パネルの保存、フォルダ作成、分類が直前の確定位置と版を引き継ぐ', async () => {
  const state = { ...page, binding: 'one', blocked: false };
  const created = { id: 'new', name: '春' };
  const send = vi.fn().mockResolvedValueOnce({ ...state, posts: [] })
    .mockResolvedValueOnce({ ...state, cursor: 2 })
    .mockResolvedValueOnce({ ...state, cursor: 3, folders: [created], createdId: created.id })
    .mockResolvedValueOnce({ ...state, cursor: 4 });
  const control = await editor(handle, '123', snapshot, send);
  await control.set(['child']);
  await control.createFolder({ name: '春' });
  await control.set(['new']);
  expect(send.mock.calls[2][0]).toMatchObject({ action: 'create', cursor: 2 });
  expect(send.mock.calls[3][0]).toMatchObject({ action: 'set', base: version, folderIds: ['new'], parents: [[]] });
});

it('X の子フレームや別サイトからの要求を受け付けない', () => {
  installChromeMock();
  const sender = { id: chrome.runtime.id, tab: { id: 1 } as chrome.tabs.Tab, url: 'https://x.com/' };
  for (const source of [{ ...sender, frameId: 1 }, { ...sender, frameId: 0, url: 'https://example.org/' }]) {
    expect(handleButtons({ type: 'serverButton', ...request }, source, vi.fn())).toBeUndefined();
  }
});
