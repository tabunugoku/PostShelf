import { render } from 'preact';
import { act } from 'preact/test-utils';
import { BroadcastChannel } from 'node:worker_threads';
import { afterEach, expect, it, vi } from 'vitest';
import { installChromeMock } from './chrome-mock';
import { mount } from '../server/chrome/overview';

const sync = vi.hoisted(() => vi.fn());
vi.mock('../server/chrome/session', async importOriginal => ({
  ...await importOriginal<typeof import('../server/chrome/session')>(),
  current: async () => ({ binding: 'sample' }),
  connection: () => ({ sync }),
}));

afterEach(() => {
  act(() => render(null, document.getElementById('app')!));
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it('同じ登録の変更通知で一覧と件数を更新し、失効したら表示を消す', async () => {
  installChromeMock();
  vi.stubGlobal('BroadcastChannel', BroadcastChannel);
  for (const area of [chrome.storage.session, chrome.storage.local]) {
    Object.assign(area, { onChanged: chrome.storage.onChanged });
  }
  document.body.innerHTML = '<div id="app"></div>';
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
