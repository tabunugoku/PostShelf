import { mkdtempSync, rmdirSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { SqliteLibrary } from '../server/src/sqlite';
import { libraryContract } from './library-contract';

const command = {
  kind: 'save' as const,
  input: {
    tweetId: '101',
    folderIds: [],
    snapshot: {
      author: '見本',
      handle: 'sample_post',
      text: '公園の桜',
      url: 'https://x.com/sample_post/status/101',
      media: [],
    },
  },
};

describe('SQLite の保存契約', () => {
  let path: string;
  let dir: string;
  let library: SqliteLibrary;
  let inspect: DatabaseSync;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'postshelf-'));
    path = join(dir, 'test.sqlite');
    library = new SqliteLibrary(path);
    inspect = new DatabaseSync(path);
  });
  afterEach(() => {
    inspect.close();
    library.close();
    unlinkSync(path);
    rmdirSync(dir);
  });

  libraryContract((id) => library.account(id));

  it('再起動後の再送では元の結果を返し、後の編集を上書きしない', async () => {
    const original = library.apply('sample_a', 'first', command);
    const folder = await library.account('sample_a').createFolder({ name: '花' });
    await library.account('sample_a').save({ ...command.input, folderIds: [folder.id] });
    library.close();
    library = new SqliteLibrary(path);
    expect(library.apply('sample_a', 'first', command)).toEqual(original);
    expect((await library.account('sample_a').get('101'))?.folderIds).toEqual([folder.id]);
    expect(inspect.prepare('SELECT revision FROM posts').get()?.revision).toBe(2);
    expect(inspect.prepare('SELECT count(*) AS n FROM operations').get()?.n).toBe(3);
  });

  it('別の要求による操作 ID の再利用を同一アカウント内で拒否する', () => {
    const create = { kind: 'create' as const, input: { name: '資料' } };
    library.apply('sample_a', 'one', command);
    expect(() => library.apply('sample_a', 'one', create)).toThrow('OPERATION_CONFLICT');
    expect(library.apply('sample_b', 'one', create)).toMatchObject({ accountId: 'sample_b' });
  });

  it('他人のフォルダに保存しない', async () => {
    const folder = await library.account('sample_b').createFolder({ name: '月' });
    const a = library.account('sample_a');
    await expect(a.save({ ...command.input, folderIds: [folder.id] })).rejects.toThrow('UNKNOWN_FOLDER');
    expect(await a.posts()).toEqual([]);
  });

  it('古い版・別世代・新規限定での上書きを拒否し、確定済み操作の再送は許す', () => {
    const apply = (id: string, base: ReturnType<SqliteLibrary['version']>) =>
      library.apply('sample_a', id, { ...command, base });
    const first = apply('1', null);
    const base = library.version('sample_a', '101')!;
    apply('2', base);
    expect(apply('1', null)).toEqual(first);
    expect(() => apply('3', base)).toThrow('STALE_POST');
    expect(() => apply('4', null)).toThrow('STALE_POST');
    expect(() => apply('5', { generation: 'other', revision: 2 })).toThrow('STALE_POST');
    expect(library.version('sample_a', '101')).toEqual({ ...base, revision: 2 });
  });

  it('変更番号より後の対象だけを本文なしで返す', () => {
    library.apply('sample_a', '1', command);
    library.apply('sample_b', '1', command);
    library.apply('sample_a', '2', command);
    expect(library.changes('sample_a', 1)).toEqual([{ seq: 3, kind: 'save', target: '101' }]);
    expect(library.changes('sample_b', 2)).toEqual([]);
  });

  it('結果の書き込み失敗なら履歴と未分類とポストを含め全体を取り消す', () => {
    inspect.exec("CREATE TRIGGER fail BEFORE INSERT ON receipts BEGIN SELECT RAISE(ABORT, 'failed'); END");
    expect(() => library.apply('sample_a', 'one', command)).toThrow('failed');
    for (const table of ['accounts', 'folders', 'posts', 'operations']) {
      expect(inspect.prepare('SELECT 1 FROM ' + table).get()).toBeUndefined();
    }
    inspect.exec('DROP TRIGGER fail');
    expect(library.apply('sample_a', 'one', command)).toMatchObject({ tweetId: '101' });
  });

  it.each(['PRAGMA user_version = 9', 'PRAGMA application_id = 0; PRAGMA user_version = 0'])(
    '未知の版や別の DB は変更しない (%s)',
    (sql) => {
      inspect.exec(sql);
      const version = inspect.prepare('PRAGMA user_version').get();
      expect(() => new SqliteLibrary(path)).toThrow('UNSUPPORTED_DATABASE');
      expect(inspect.prepare('PRAGMA user_version').get()).toEqual(version);
    },
  );
});
