import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { beforeEach, expect, it, vi } from 'vitest';
import { imageSchema, profileSchema } from '../server/src/imageSchema';
import { copyDatabase, migrateDatabase, verifyDatabase } from '../server/src/recovery';
import { ADD_FOLDER_HISTORY, SCHEMA_V3 } from '../server/src/schema.mjs';
import { withImageSize } from '../src/shared/media';
import { SqliteLibrary } from '../server/src/sqlite';

let root: string;
let file: string;
let db: DatabaseSync;

beforeEach(({ onTestFinished }) => {
  root = mkdtempSync(join(tmpdir(), 'postshelf-folders-'));
  file = join(root, 'library.sqlite');
  db = new DatabaseSync(file);
  onTestFinished(() => {
    db.close();
    rmSync(root, { recursive: true, force: true });
  });
  db.exec(SCHEMA_V3);
  db.exec(`
    INSERT INTO metadata VALUES ('server','epoch');
    INSERT INTO accounts VALUES ('a'), ('b');
    INSERT INTO account_links VALUES ('a','sample_a');
    INSERT INTO folders VALUES ('a','root',NULL,'{"accountId":"a","id":"root"}');
    INSERT INTO folders VALUES ('a','child','root','{"accountId":"a","id":"child","parentId":"root"}');
    INSERT INTO folders VALUES ('b','child',NULL,'{"accountId":"b","id":"child"}');
    INSERT INTO changes(account,kind,target) VALUES ('a','create','child');
  `);
});

it('第 4 版を退避し、差分の下限を未設定のまま引き継ぐ', async () => {
  db.exec(ADD_FOLDER_HISTORY);
  const backup = new DatabaseSync((await migrateDatabase(file, root))!, { readOnly: true });
  try {
    expect(verifyDatabase(backup)).toBe(4);
    expect(verifyDatabase(db)).toBe(5);
    expect(db.prepare('SELECT * FROM sync_limits').all()).toEqual([]);
    expect(db.prepare('SELECT * FROM changes').all()).toEqual(backup.prepare('SELECT * FROM changes').all());
  } finally {
    backup.close();
  }
});

it.each(['wal', 'delete'])('第 3 版の画像索引と履歴を退避し、版とカーソルを検査する（%s）', async mode => {
  expect(createHash('sha256').update(SCHEMA_V3).digest('hex'))
    .toBe('47834402d60a04c227ddbfa8457ea4e0dec87f0d4f596529e701257834bd7123');
  db.exec('PRAGMA journal_mode=' + mode);
  const url = 'https://pbs.twimg.com/media/sample.jpg';
  const image = Buffer.from('R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==', 'base64');
  const hash = createHash('sha256').update(image).digest('hex');
  const post = { accountId: 'a', tweetId: '100', snapshot: { text: '見本', media: [url] } };
  const receipt = JSON.stringify({ ...post, folderIds: ['child', 'root'] });
  db.prepare("INSERT INTO posts VALUES ('a','100','original',7,?)").run(JSON.stringify(post));
  db.exec("INSERT INTO memberships VALUES ('a','100','child',0),('a','100','root',1)");
  db.prepare("INSERT INTO operations VALUES (1,'a','op','save','100',1,?)").run('a'.repeat(64));
  db.prepare('INSERT INTO receipts VALUES (1,?)').run(receipt);
  mkdirSync(join(root, 'images'));
  writeFileSync(join(root, 'images', hash), image);
  const index = new DatabaseSync(join(root, 'images.sqlite'));
  index.exec(imageSchema + profileSchema + "INSERT INTO generation VALUES ('server','epoch')");
  index.prepare('INSERT INTO images VALUES (?,?)').run(hash, image.length);
  index.prepare("INSERT INTO refs VALUES ('a','100',?,?)").run(withImageSize(url, 'large'), hash);
  index.close();
  expect(() => new SqliteLibrary(file)).toThrow('MIGRATION_REQUIRED');
  const saved = await migrateDatabase(file, root);
  expect(verifyDatabase(db)).toBe(5);
  expect(db.prepare('SELECT * FROM changes').all()).toEqual([{ seq: 1, account: 'a', kind: 'create', target: 'child' }]);
  expect(db.prepare('SELECT * FROM account_links').get()?.handle).toBe('sample_a');
  expect(db.prepare('SELECT result FROM receipts').get()?.result).toBe(receipt);
  const library = new SqliteLibrary(file);
  try {
    expect(library.version('a', '100')).toEqual({ generation: 'original', revision: 7 });
    expect(await library.account('a').get('100')).toEqual(JSON.parse(receipt));
    expect(library.sync('a', 'sample_a', 1, null)).toMatchObject({ cursor: 1, posts: [], more: false });
  } finally {
    library.close();
  }
  expect(await migrateDatabase(file, root)).toBeNull();
  const restored = await copyDatabase('restore', dirname(saved!), root);
  const old = new DatabaseSync(restored);
  try {
    expect(verifyDatabase(old)).toBe(3);
    expect(readdirSync(dirname(restored))).toContain('images.sqlite');
    expect(readFileSync(join(dirname(restored), 'images', hash))).toEqual(image);
  } finally {
    old.close();
  }
});

it('退避後の移行失敗で第 3 版に戻し、移行中の別接続からの書き込みを拒否する', async () => {
  const exec = DatabaseSync.prototype.exec;
  const injected = vi.spyOn(DatabaseSync.prototype, 'exec').mockImplementation(function (this: DatabaseSync, sql) {
    exec.call(this, sql);
    if (sql === ADD_FOLDER_HISTORY) throw new Error('MIGRATION_FAILED');
  });
  try {
    const migration = migrateDatabase(file, root);
    expect(() => db.exec('BEGIN IMMEDIATE')).toThrow(/locked/);
    await expect(migration).rejects.toThrow(/MIGRATION_FAILED.*\nBackup:/);
  } finally {
    injected.mockRestore();
  }
  expect(verifyDatabase(db)).toBe(3);
  const saved = readdirSync(root).find(name => name.startsWith('postshelf-backup-'))!;
  const restored = await copyDatabase('restore', join(root, saved), root);
  const old = new DatabaseSync(restored);
  try {
    expect(verifyDatabase(old)).toBe(3);
  } finally {
    old.close();
  }
});

it('退避できなければ第 3 版を変更しない', async () => {
  await expect(migrateDatabase(file, join(root, 'absent'))).rejects.toThrow();
  expect(verifyDatabase(db)).toBe(3);
});

it('フォルダ管理で親を削除しても同じ ID の別アカウントと未分類への移動を退避・復元できる', async () => {
  await migrateDatabase(file, root);
  const library = new SqliteLibrary(file);
  try {
    await library.account('a').save({
      tweetId: '17', folderIds: ['child'], snapshot: { author: '見本', handle: '@sample_a', text: '山', media: [], url: '' },
    });
    const base = library.page('a', 'sample_a', '', '', 0).cursor;
    library.apply('a', 'remove', { kind: 'folder', base, input: { edit: { action: 'delete', id: 'root' } } });
  } finally {
    library.close();
  }
  const saved = await copyDatabase('backup', file, root);
  const restored = await copyDatabase('restore', dirname(saved), root);
  const copy = new SqliteLibrary(restored);
  try {
    expect(copy.detail('a', 'sample_a', '17')).toMatchObject({ folderIds: ['inbox'], version: { revision: 2 } });
    expect(await copy.account('b').folders()).toMatchObject([{ id: 'child' }]);
  } finally {
    copy.close();
  }
});

it('更新・移動・削除を同時に確定し、作成後に削除した DB を復元する', async () => {
  await migrateDatabase(file, root);
  expect(() => db.exec("INSERT OR REPLACE INTO folders VALUES ('a','child',NULL,'{}')")).toThrow('INVALID_FOLDER');
  db.exec(`
    BEGIN;
    UPDATE folders SET data=json_set(data,'$.name','変更') WHERE account='a' AND id='child';
    UPDATE folders SET parent=NULL,data=json_remove(data,'$.parentId') WHERE account='a' AND id='child';
    DELETE FROM folders WHERE account='a' AND id='child';
    COMMIT;
  `);
  expect(db.prepare('SELECT kind FROM changes ORDER BY seq').all().map(row => row.kind))
    .toEqual(['create', 'folder-update', 'folder-move', 'folder-delete']);
  expect(() => db.exec("INSERT INTO folders VALUES ('a','child',NULL,'{}')")).toThrow('INVALID_FOLDER');
  const saved = await copyDatabase('backup', file, root);
  const restored = await copyDatabase('restore', dirname(saved), root);
  const copy = new DatabaseSync(restored);
  try {
    expect(verifyDatabase(copy)).toBe(5);
    expect(copy.prepare("SELECT account FROM folders WHERE id='child'").all()).toEqual([{ account: 'b' }]);
  } finally {
    copy.close();
  }
});

it.each([
  "DELETE FROM changes WHERE kind='folder-delete'",
  "UPDATE changes SET kind='delete' WHERE kind='folder-delete'",
  "UPDATE changes SET account='b' WHERE kind='folder-delete'",
  "UPDATE changes SET seq=0 WHERE kind='folder-delete'",
  "INSERT INTO changes(account,kind,target) VALUES('a','folder-update','child')",
])('正しい削除記録がない場合は退避を拒否する（%s）', async sql => {
  await migrateDatabase(file, root);
  db.exec("DELETE FROM folders WHERE account='a' AND id='child'");
  db.exec(sql);
  await expect(copyDatabase('backup', file, root)).rejects.toThrow('INVALID_HISTORY');
});

it('移行分の作成履歴がなくても削除でき、取り消し時は履歴も戻る', async () => {
  await migrateDatabase(file, root);
  db.exec("BEGIN; DELETE FROM folders WHERE account='b'; ROLLBACK");
  expect(db.prepare("SELECT 1 FROM changes WHERE account='b'").get()).toBeUndefined();
  db.exec("DELETE FROM folders WHERE account='b'");
  expect(verifyDatabase(db)).toBe(5);
});

it('循環と孤立した所属は削除履歴で正当化できない', async () => {
  await migrateDatabase(file, root);
  db.exec(`BEGIN; UPDATE folders SET parent='child',data=json_set(data,'$.parentId','child')
    WHERE account='a' AND id='root'`);
  expect(() => verifyDatabase(db)).toThrow('INVALID_HIERARCHY');
  db.exec(`ROLLBACK; PRAGMA foreign_keys=OFF;
    INSERT INTO posts VALUES ('a','1','g',1,'{"accountId":"a","tweetId":"1"}');
    INSERT INTO memberships VALUES ('a','1','child',0);
    DELETE FROM folders WHERE account='a' AND id='child'`);
  expect(() => verifyDatabase(db)).toThrow('INVALID_DATABASE');
});
