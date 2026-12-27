import { readFileSync } from 'node:fs';
import { afterAll, beforeAll, beforeEach, expect, it, vi } from 'vitest';

const id = 'a'.repeat(32);
const getURL = (page: string) => 'chrome-extension://' + id + '/' + page;
const sender = { id, url: getURL('manager.html') };
const addListener = vi.fn();
const reply = vi.fn();

beforeAll(async () => {
  vi.stubGlobal('chrome', { runtime: { id, getURL, onMessage: { addListener } } });
  await import('../server/chrome/capture');
});

beforeEach(() => {
  reply.mockReset();
  history.replaceState(null, '', '/sample_post/status/1234567890');
  document.body.innerHTML = '<button data-testid="SideNav_AccountSwitcher_Button">@sample_a</button>' +
    readFileSync('test/fixtures/tweet.html', 'utf8').replaceAll('yamada', 'sample_post');
});

afterAll(() => {
  vi.unstubAllGlobals();
  document.body.replaceChildren();
  history.replaceState(null, '', '/');
});

it('管理ページの要求に対してだけ、表示中のポストとログイン中のハンドルを返す', () => {
  const receive = addListener.mock.calls[0][0];
  receive('currentPost', sender, reply);
  expect(reply).toHaveBeenCalledWith({
    handle: 'sample_a',
    tweetId: '1234567890',
    snapshot: {
      author: '山田 太郎',
      handle: '@sample_post',
      avatar: 'https://pbs.twimg.com/profile_images/1/a.jpg',
      createdAt: '2026-10-01T12:00:00.000Z',
      hasLink: false,
      hasVideo: false,
      text: 'こんにちは 世界',
      media: ['https://pbs.twimg.com/media/x.jpg'],
    },
  });
});

it('X 側からの要求、他の拡張、任意の命令に応答しない', () => {
  const receive = addListener.mock.calls[0][0];
  receive('currentPost', { ...sender, url: 'https://x.com/' }, reply);
  receive('currentPost', { ...sender, id: 'b'.repeat(32) }, reply);
  receive('token', sender, reply);
  expect(reply).not.toHaveBeenCalled();
});

it('アカウント不明やページ遷移中は別のポストを返さない', () => {
  const receive = addListener.mock.calls[0][0];
  const switcher = document.body.firstElementChild!;
  switcher.remove();
  receive('currentPost', sender, reply);
  expect(reply).toHaveBeenLastCalledWith(null);
  document.body.prepend(switcher);
  history.replaceState(null, '', '/sample_post/status/1');
  receive('currentPost', sender, reply);
  expect(reply).toHaveBeenLastCalledWith(null);
});
