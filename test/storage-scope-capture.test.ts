// 版: v86
import { beforeEach, describe, expect, it, vi } from 'vitest';
import * as storage from '../src/shared/storage';
import type { Bookmark } from '../src/shared/models';
import { installChromeMock } from './chrome-mock';
import { seedBookmarks } from './stored-bookmarks';

const bookmark = (accountId: string, tweetId: string, folderIds: string[]): Bookmark => ({
  accountId,
  tweetId,
  savedAt: 100,
  folderIds,
  snapshot: {
    text: `架空の本文 ${accountId}`, author: 'Sample', handle: '@sample_author', media: [],
    url: `https://x.com/sample_author/status/${tweetId}`, createdAt: '2026-01-01T00:00:00.000Z',
  },
});

let data: Record<string, any>;
beforeEach(async () => {
  data = installChromeMock();
  data.accounts = {
    sample_a: { id: 'sample_a', handle: 'sample_a', lastSeenAt: 1 },
    sample_b: { id: 'sample_b', handle: 'sample_b', lastSeenAt: 1 },
  };
  data.folders = [
    { id: 'sample_p', accountId: 'sample_a', name: '架空の棚', icon: 'ti-folder', order: 0 },
    { id: 'sample_r', accountId: 'sample_a', name: '架空の別の棚', icon: 'ti-folder', order: 1 },
    { id: 'sample_q', accountId: 'sample_b', name: '別の架空の棚', icon: 'ti-folder', order: 0 },
  ];
  // 2 つのアカウントに、同じ tweetId のポストを置く
  seedBookmarks(data, [bookmark('sample_a', '1', ['sample_p']), bookmark('sample_b', '1', ['sample_q'])]);
  storage.setAccountScope('sample_a');
  await storage.listFolders();
});

describe('書き込みの対象アカウントは、呼び出し時点で決まる (第 9 回レビュー)', () => {
  it('削除の順番待ちの間に表示のアカウントを切り替えても、元のアカウントのポストだけ消す', async () => {
    const pending = storage.removeBookmark('1');
    storage.setAccountScope('sample_b');
    await pending;
    expect(data['bm:sample_a:1']).toBeUndefined();
    expect(data['bm:sample_b:1']).toBeDefined();
  });

  it('所属の保存の順番待ちの間にアカウントを切り替えても、元のアカウントのポストだけ変える', async () => {
    const pending = storage.setBookmarkFolders('1', ['sample_r'], bookmark('sample_a', '1', []).snapshot);
    storage.setAccountScope('sample_b');
    await pending;
    expect(data['bm:sample_a:1'].folderIds).toEqual(['sample_r']);
    expect(data['bm:sample_b:1'].folderIds).toEqual(['sample_q']);
  });
});

describe('書き出しは、保存の順番の後で読む (第 9 回レビュー)', () => {
  it('保存の後に始めた書き出しは、先に並んだ保存の結果を含む', async () => {
    const write = storage.setBookmarkFolders('1', ['sample_r'], bookmark('sample_a', '1', []).snapshot);
    const exported = storage.exportData();
    await write;
    const out = await exported;
    expect(out.bookmarks.find((b) => b.accountId === 'sample_a' && b.tweetId === '1')?.folderIds).toEqual(['sample_r']);
  });
});

describe('保存の直前の同期の確認と書き出しの 1 回の読み出し (第 10 回レビュー)', () => {
  it('保存の直前の確認が例外を投げたら、フォルダを保存しない', async () => {
    const setSpy = vi.spyOn((globalThis as any).chrome.storage.local, 'set');
    await expect(
      storage.createFolderOf('sample_a', { name: '架空の期限切れの棚' }, undefined, false, () => {
        throw new Error('expired');
      }),
    ).rejects.toThrow('expired');
    expect(setSpy.mock.calls.some((c) => JSON.stringify(c).includes('架空の期限切れの棚'))).toBe(false);
  });

  it('保存の直前の確認が例外を投げたら、所属を変えない', async () => {
    const setSpy = vi.spyOn((globalThis as any).chrome.storage.local, 'set');
    await expect(
      storage.changeFoldersOf('sample_a', ['1'], { add: ['sample_r'] }, undefined, () => {
        throw new Error('expired');
      }),
    ).rejects.toThrow('expired');
    expect(setSpy.mock.calls.some((c) => JSON.stringify(c).includes('bm:sample_a:1'))).toBe(false);
    expect(data['bm:sample_a:1'].folderIds).toEqual(['sample_p']);
  });

  it('書き出しは、全キーの 1 回の読み出しから、アカウント・フォルダ・ポストを作る', async () => {
    const getSpy = vi.spyOn((globalThis as any).chrome.storage.local, 'get');
    const out = await storage.exportData();
    expect(getSpy.mock.calls.some((c) => c[0] === null)).toBe(true);
    expect(out.accounts.map((a) => a.id).sort()).toEqual(['sample_a', 'sample_b']);
    expect(out.folders).toHaveLength(3);
    expect(out.bookmarks.map((b) => `${b.accountId}:${b.tweetId}`).sort()).toEqual(['sample_a:1', 'sample_b:1']);
  });
});

