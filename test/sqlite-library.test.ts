import { confirmAccount } from '../server/src/accounts';
import { mkdtempSync, rmdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { SqliteLibrary } from '../server/src/sqlite';
import { temporaryDatabaseCleanup, withCleanup } from '../server/cleanup.mjs';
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
  let library: SqliteLibrary;
  let inspect: DatabaseSync;

  beforeEach(({ onTestFinished }) => {
    const dir = mkdtempSync(join(tmpdir(), 'postshelf-'));
    const file = join(dir, 'test.sqlite');
    path = file;
    // 初期化が途中で失敗しても、この試験で取得したものだけを解放する。
    const cleanup = [...temporaryDatabaseCleanup(file), () => rmdirSync(dir)];
    onTestFinished(() => withCleanup(...cleanup));
    const opened = new SqliteLibrary(file);
    cleanup.unshift(() => opened.close());
    const inspection = new DatabaseSync(file);
    cleanup.unshift(() => {
      if (inspection.isOpen) inspection.close();
    });
    library = opened;
    inspect = inspection;
  });

  it.each(['unknown', '@', 'sample-a', '＠sample', 'a'.repeat(16)])('不正なハンドル %s は登録しない', (handle) => {
    expect(() => confirmAccount(inspect, { kind: 'register', handle })).toThrow('INVALID_HANDLE');
  });

  it('未特定の固定 ID と存在しない固定 ID を対応付けない', () => {
    const link = (id: string) => confirmAccount(inspect, { kind: 'link', id, expected: null, handle: 'sample_a' });
    expect(() => link('unknown')).toThrow('INVALID_ACCOUNT');
    expect(() => link('missing')).toThrow('UNKNOWN_ACCOUNT');
  });

  function archive(account: string, tweet: string) {
    const result = inspect.prepare(`
      UPDATE posts SET data = json_set(data, '$.archived', json('true'))
      WHERE account = ? AND tweet = ?
    `).run(account, tweet);
    expect(result.changes).toBe(1);
    inspect.prepare('DELETE FROM memberships WHERE account = ? AND tweet = ?').run(account, tweet);
  }

  libraryContract((id) => library.account(id), async (account, tweet) => archive(account, tweet));

  it('取り消しにも失敗したら元の書き込みエラーと両方を残す', () => {
    const exec = DatabaseSync.prototype.exec;
    const failure = new Error('rollback failed');
    const spy = vi.spyOn(DatabaseSync.prototype, 'exec').mockImplementation(function (this: DatabaseSync, sql) {
      exec.call(this, sql);
      if (sql === 'ROLLBACK') throw failure;
    });
    try {
      const input = { ...command.input, folderIds: ['missing'] };
      expect(() => library.apply('sample_a', 'one', { kind: 'save', input })).toThrow(
        expect.objectContaining({
          cause: expect.objectContaining({ message: 'UNKNOWN_FOLDER' }),
          errors: [expect.objectContaining({ message: 'UNKNOWN_FOLDER' }), failure],
        }),
      );
    } finally {
      spy.mockRestore();
    }
  });

  it('すでに閉じた接続や削除した一時 DB の後始末も成功する', () => {
    inspect.close();
    library.close();
    rmSync(path);
  });

  it('異常終了後の付随ファイルが残っていても試験用ディレクトリを片付ける', () => {
    inspect.close();
    library.close();
    // 一つでも残れば onTestFinished の rmdirSync が失敗する。
    for (const suffix of ['-journal', '-wal', '-shm']) {
      writeFileSync(path + suffix, '');
    }
  });

  it('再起動後の再送では元の結果を返し、後の編集を上書きしない', async () => {
    const original = library.apply('sample_a', 'first', command);
    const folder = await library.account('sample_a').createFolder({ name: '花' });
    await library.account('sample_a').save({ ...command.input, folderIds: [folder.id] });
    library.close();
    const restarted = new SqliteLibrary(path);
    await withCleanup(async () => {
      expect(restarted.apply('sample_a', 'first', command)).toEqual(original);
      expect((await restarted.account('sample_a').get('101'))?.folderIds).toEqual([folder.id]);
    }, () => restarted.close());
    expect(inspect.prepare('SELECT revision FROM posts').get()?.revision).toBe(2);
    expect(inspect.prepare('SELECT count(*) AS n FROM operations').get()?.n).toBe(3);
  });

  it('別の要求による操作 ID の再利用を同一アカウント内で拒否する', () => {
    const create = { kind: 'create' as const, input: { name: '資料' } };
    library.apply('sample_a', 'one', command);
    expect(() => library.apply('sample_a', 'one', create)).toThrow('OPERATION_CONFLICT');
    expect(library.apply('sample_b', 'one', create)).toMatchObject({ accountId: 'sample_b' });
  });

  it('再送時に入れ子を含むキー順の違いを無視する', () => {
    const original = library.apply('sample_a', 'one', command);
    const { snapshot, ...rest } = command.input;
    const { author, ...details } = snapshot;
    const input = { snapshot: { ...details, author }, ...rest };
    expect(library.apply('sample_a', 'one', { input, kind: 'save' })).toEqual(original);
  });

  it('配列の順序は変更しない', async () => {
    const account = library.account('sample_a');
    const first = await account.createFolder({ name: '春' });
    const second = await account.createFolder({ name: '夏' });
    const save = (folderIds: string[]) =>
      library.apply('sample_a', 'two', { kind: 'save', input: { ...command.input, folderIds } });
    save([first.id, second.id]);
    expect(() => save([second.id, first.id])).toThrow('OPERATION_CONFLICT');
  });

  it('結果の消去後は操作を繰り返さず、別要求との衝突も検出する', () => {
    const request = { ...command, base: null };
    library.apply('sample_a', 'one', request);
    inspect.exec('DELETE FROM receipts');
    expect(() => library.apply('sample_a', 'one', request)).toThrow('OPERATION_RESULT_EXPIRED');
    expect(() => library.apply('sample_a', 'one', command)).toThrow('OPERATION_CONFLICT');
    expect(library.version('sample_a', '101')?.revision).toBe(1);
  });

  it('アーカイブ済みなら変更を配信せず再送用の結果だけを残す', () => {
    library.apply('sample_a', 'one', command);
    archive('sample_a', '101');
    const result = library.apply('sample_a', 'two', command);
    expect(result).toMatchObject({ archived: true });
    expect(library.changes('sample_a', 2)).toEqual([]);
    expect(library.version('sample_a', '101')?.revision).toBe(1);
    expect(inspect.prepare('SELECT count(*) AS n FROM receipts').get()?.n).toBe(2);
  });

  it('接続を二度閉じても失敗しない', () => {
    library.close();
    library.close();
  });

  it('後始末に失敗しても元の例外を残し、残りを実行する', async () => {
    const initial = new Error('initial');
    const cleanup = new Error('cleanup');
    let finished = false;
    await expect(withCleanup(
      () => Promise.reject(initial),
      () => Promise.reject(cleanup),
      () => { finished = true; },
    )).rejects.toMatchObject({ cause: initial, errors: [initial, cleanup] });
    expect(finished).toBe(true);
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
    expect(library.changes('sample_a', 0)).toEqual([
      { seq: 1, kind: 'create', target: 'inbox' },
      { seq: 2, kind: 'save', target: '101' },
      { seq: 5, kind: 'save', target: '101' },
    ]);
    expect(library.changes('sample_a', 2)).toEqual([{ seq: 5, kind: 'save', target: '101' }]);
    expect(library.changes('sample_b', 4)).toEqual([]);
  });

  it('結果の書き込み失敗なら履歴と未分類とポストを含め全体を取り消す', () => {
    inspect.exec("CREATE TRIGGER fail BEFORE INSERT ON receipts BEGIN SELECT RAISE(ABORT, 'failed'); END");
    expect(() => library.apply('sample_a', 'one', command)).toThrow('failed');
    for (const table of ['accounts', 'folders', 'posts', 'memberships', 'operations', 'changes']) {
      expect(inspect.prepare('SELECT 1 FROM ' + table).get()).toBeUndefined();
    }
    inspect.exec('DROP TRIGGER fail');
    expect(library.apply('sample_a', 'one', command)).toMatchObject({ tweetId: '101' });
  });

  it.each(['PRAGMA user_version = 1', 'PRAGMA user_version = 9', 'PRAGMA application_id = 0; PRAGMA user_version = 0'])(
    '未知の版や別の DB は変更しない (%s)',
    (sql) => {
      inspect.exec(sql);
      const version = inspect.prepare('PRAGMA user_version').get();
      expect(() => new SqliteLibrary(path)).toThrow('UNSUPPORTED_DATABASE');
      expect(inspect.prepare('PRAGMA user_version').get()).toEqual(version);
    },
  );
});
