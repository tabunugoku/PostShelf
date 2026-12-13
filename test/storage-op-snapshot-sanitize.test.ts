// 版: v87
// content script から代理実行する保存で、snapshot の segments と引用を 1 回だけ検証しても、結果が変わらないことを確かめる
import { beforeEach, expect, it } from 'vitest';
import { installChromeMock } from './chrome-mock';
import { handleStorageOp } from '../src/background/storageOps';

let data: Record<string, any>;
beforeEach(() => {
  data = installChromeMock();
});

const base = {
  text: '架空の本文',
  author: 'Sample User',
  handle: '@sample_user',
  url: 'https://x.com/sample_user/status/1',
  media: [],
};

/** setBookmarkFolders を代理実行し、保存された snapshot を返す */
async function saved(snapshot: Record<string, unknown>) {
  const reply = await handleStorageOp('setBookmarkFolders', {
    accountId: 'me',
    tweetId: '1',
    folderIds: [],
    snapshot,
  });
  expect(reply.ok).toBe(true);
  return data['bm:me:1'].snapshot;
}

it('空の segments は保存しない', async () => {
  const snapshot = await saved({ ...base, segments: [] });
  expect(snapshot).toEqual(base);
  expect('segments' in snapshot).toBe(false);
});

it('1 つでも形の不正な部品がある segments は丸ごと落とし、本文は保存する', async () => {
  const snapshot = await saved({ ...base, segments: [{ t: 'text', v: 'a' }, { t: 'bad', v: 'b' }] });
  expect(snapshot).toEqual(base);
});

it('href の不正なリンクは文字に直し、相対リンクは x.com の絶対 URL にする', async () => {
  const snapshot = await saved({
    ...base,
    segments: [
      { t: 'link', v: 'bad', href: 'javascript:alert(1)' },
      { t: 'link', v: 'rel', href: '/sample_user' },
    ],
  });
  expect(snapshot.segments).toEqual([
    { t: 'text', v: 'bad' },
    { t: 'link', v: 'rel', href: 'https://x.com/sample_user' },
  ]);
});

it('必須項目の欠けた引用は落とし、引用の画像は X の画像だけ残す', async () => {
  expect('quote' in (await saved({ ...base, quote: { handle: '@sample_q', text: 'q', media: [] } }))).toBe(false);
  const snapshot = await saved({
    ...base,
    quote: {
      author: 'Sample Q',
      handle: '@sample_q',
      text: '引用の本文',
      media: ['https://pbs.twimg.com/media/sample.jpg', 'https://example.com/a.jpg'],
      segments: [],
    },
  });
  expect(snapshot.quote).toEqual({
    author: 'Sample Q',
    handle: '@sample_q',
    text: '引用の本文',
    media: ['https://pbs.twimg.com/media/sample.jpg'],
  });
});

it('省略できる項目の並びと値は、検証の前と同じにする', async () => {
  const snapshot = await saved({
    ...base,
    segments: [{ t: 'text', v: 'a' }],
    truncated: true,
    translated: true,
    quote: { author: 'Sample Q', handle: '@sample_q', text: 'q', media: [] },
    hasLink: false,
  });
  expect(Object.keys(snapshot)).toEqual([
    'text', 'author', 'handle', 'url', 'media', 'hasLink', 'segments', 'truncated', 'quote', 'translated',
  ]);
});
