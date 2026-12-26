import { expect, it } from 'vitest';
import { preparePost, type AccountLibrary } from '../src/shared/library';
import type { Snapshot } from '../src/shared/models';

const snapshot: Snapshot = {
  author: '見本',
  handle: 'sample_post',
  text: '雨上がりの公園を散歩した。',
  url: 'https://x.com/sample_post/status/101',
  media: [],
};
const post = { tweetId: '101', snapshot, folderIds: [] };

/** ブラウザとサーバーで同じアカウント別の保存規則を検証する。 */
export function libraryContract(
  open: (account: string) => AccountLibrary,
  archive: (account: string, tweet: string) => Promise<unknown>,
) {
  it('同じポスト ID でも別アカウントの保存内容は引き継がない', async () => {
    const foreign = await open('sample_b').save(post);
    for (const archived of [false, true]) {
      expect(() => preparePost('sample_a', [], { ...foreign, archived }, post)).toThrow('ACCOUNT_MISMATCH');
    }
  });

  it('別アカウントでアーカイブ済みの同じ ID を独立して保存できる', async () => {
    const a = open('sample_a');
    const b = open('sample_b');
    await a.save(post);
    await archive('sample_a', post.tweetId);
    const archived = await a.get(post.tweetId);
    expect(archived?.archived).toBe(true);
    const input = { ...post, snapshot: { ...snapshot, text: '夕方', truncated: true } };
    await b.save(input);
    const saved = await b.get(post.tweetId);
    expect(saved?.accountId).toBe('sample_b');
    expect(saved?.snapshot).toEqual(input.snapshot);
    expect(saved?.archived).toBeFalsy();
    expect(await a.get(post.tweetId)).toEqual(archived);
  });

  it('指定したアカウントの対象ポストだけをアーカイブする', async () => {
    const a = open('sample_a');
    const b = open('sample_b');
    await a.save(post);
    const other = await a.save({
      ...post,
      tweetId: '102',
      snapshot: { ...snapshot, url: 'https://x.com/sample_post/status/102' },
    });
    const foreign = await b.save(post);
    await archive('sample_a', post.tweetId);
    expect((await a.get(post.tweetId))?.archived).toBe(true);
    expect(await a.get('102')).toEqual(other);
    expect(await b.get(post.tweetId)).toEqual(foreign);
  });

  it('アーカイブ済みでも未知の保存先を拒否し、正常な再保存でも復帰させない', async () => {
    const a = open('sample_a');
    const mine = await a.createFolder({ name: '資料' });
    const foreign = await open('sample_b').createFolder({ name: '別の棚' });
    await a.save(post);
    await archive('sample_a', post.tweetId);
    const archived = await a.get('101');
    expect(archived?.archived).toBe(true);
    await expect(a.save({ ...post, folderIds: ['missing'] })).rejects.toThrow('UNKNOWN_FOLDER');
    await expect(a.save({ ...post, folderIds: [foreign.id] })).rejects.toThrow('UNKNOWN_FOLDER');
    expect(await a.save({ ...post, folderIds: [mine.id] })).toEqual(archived);
    expect(await a.save(post)).toEqual(archived);
    expect(await a.get('101')).toEqual(archived);
  });

  it('混在する一覧から他のアカウントのフォルダを所属先や祖先に使わない', async () => {
    const foreign = await open('sample_b').createFolder({ name: '別の棚' });
    const mine = await open('sample_a').createFolder({ name: '資料' });
    const mixed = [foreign, { ...mine, parentId: foreign.id }];
    const prepare = (id: string) => preparePost('sample_a', mixed, undefined, { ...post, folderIds: [id] });
    expect(() => prepare(foreign.id)).toThrow('UNKNOWN_FOLDER');
    expect(prepare(mine.id).folderIds).toEqual([mine.id]);
  });

  it('存在しない保存先や他のアカウントのフォルダを拒否する', async () => {
    const foreign = await open('sample_b').createFolder({ name: '月' });
    const a = open('sample_a');
    for (const id of [foreign.id, 'missing']) {
      await expect(a.save({ ...post, folderIds: [id] })).rejects.toThrow('UNKNOWN_FOLDER');
    }
    expect(await a.posts()).toEqual([]);
    expect(await a.folders()).toEqual([]);
  });

  it('同一 ID のポストと件数をアカウント別に保持する', async () => {
    const a = open('sample_a');
    const b = open('sample_b');
    await a.save(post);
    expect(await b.get('101')).toBeUndefined();
    expect(await b.savedIds()).toEqual(new Set());
    await b.save({ ...post, snapshot: { ...snapshot, text: '別の内容' } });
    expect((await a.get('101'))?.snapshot).toEqual(snapshot);
    expect((await b.posts()).map((row) => row.snapshot.text)).toEqual(['別の内容']);
    expect(await a.savedIds()).toEqual(new Set(['101']));
  });

  it('未分類を一度だけ作り、再保存で保存日時や全文を失わない', async () => {
    const a = open('sample_a');
    const first = await a.save(post);
    const next = await a.save({ ...post, snapshot: { ...snapshot, text: '雨', truncated: true } });
    expect(next.snapshot.text).toBe(snapshot.text);
    expect(next.savedAt).toBe(first.savedAt);
    expect(next.folderIds).toEqual(['inbox']);
    expect((await a.folders()).map((folder) => folder.id)).toEqual(['inbox']);
    expect(await a.posts()).toHaveLength(1);
  });

  it('祖先を補い、4 段目と別アカウントの親を拒む', async () => {
    const a = open('sample_a');
    const root = await a.createFolder({ name: '資料' });
    const child = await a.createFolder({ name: '写真', parentId: root.id });
    const leaf = await a.createFolder({ name: '公園', parentId: child.id });
    const saved = await a.save({ ...post, folderIds: ['inbox', leaf.id, leaf.id] });
    expect(saved.folderIds.sort()).toEqual([root.id, child.id, leaf.id].sort());
    await expect(a.createFolder({ name: '春', parentId: leaf.id })).rejects.toThrow();
    const b = open('sample_b');
    await expect(b.createFolder({ name: '冬', parentId: root.id })).rejects.toThrow();
    expect(await b.folders()).toEqual([]);
  });

  it('編集中に追加された所属を差分保存で消さない', async () => {
    const a = open('sample_a');
    const first = await a.createFolder({ name: '山' });
    const second = await a.createFolder({ name: '川' });
    await a.save({ ...post, folderIds: [first.id] });
    await a.save({ ...post, folderIds: [first.id, second.id] });
    const saved = await a.save({ ...post, baseFolderIds: [first.id] });
    expect(saved.folderIds).toEqual([second.id]);
  });
}
