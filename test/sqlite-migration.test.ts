import { execFileSync } from 'node:child_process';
import { mkdtempSync, readdirSync, rmdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { beforeEach, expect, it } from 'vitest';
import { temporaryDatabaseCleanup, withCleanup } from '../server/cleanup.mjs';
import { copyDatabase, migrateDatabase, verifyDatabase } from '../server/src/recovery';
import { SCHEMA_V2 } from '../server/src/schema.mjs';
import { SqliteLibrary } from '../server/src/sqlite';

const snapshot = {
  author: '見本', handle: 'sample_port', text: '船が出た。',
  media: [], url: 'https://x.com/sample_port/status/101',
};
const ids = ['leaf', 'root', 'child', 'other'];
const post = { accountId: 'a', tweetId: '101', folderIds: ids, savedAt: 1, snapshot };

function seed(db: DatabaseSync) {
  db.exec(SCHEMA_V2);
  db.exec("INSERT INTO metadata VALUES ('server','epoch'); INSERT INTO accounts VALUES ('a'), ('b'), ('unknown')");
  const insert = db.prepare('INSERT INTO folders VALUES (?, ?, ?, ?)');
  for (const [id, parent] of [['root', null], ['child', 'root'], ['leaf', 'child'], ['other', null], ['inbox', null]] as const) {
    const folder = { accountId: 'a', id, parentId: parent ?? undefined, name: '棚', order: 0, icon: 'ti-folder' };
    insert.run('a', id, parent, JSON.stringify(folder));
  }
  insert.run('b', 'private', null, JSON.stringify({ accountId: 'b', id: 'private' }));
  const add = db.prepare("INSERT INTO posts VALUES (?, '101', 'generation', 7, ?)");
  add.run('a', JSON.stringify(post));
  add.run('b', JSON.stringify({ ...post, accountId: 'b', archived: true, folderIds: [] }));
}

let dir: string;
let file: string;
let inspect: DatabaseSync;

beforeEach(({ onTestFinished }) => {
  const root = mkdtempSync(join(tmpdir(), 'postshelf-migration-'));
  const path = join(root, 'data.sqlite');
  const db = new DatabaseSync(path);
  onTestFinished(async () => {
    const steps = [() => db.close(), ...temporaryDatabaseCleanup(path)];
    for (const name of readdirSync(root)) {
      if (!/^postshelf-(backup|restore)-[a-zA-Z0-9]{6}$/.test(name)) continue;
      const folder = join(root, name);
      steps.push(...temporaryDatabaseCleanup(join(folder, 'snapshot.sqlite')),
        ...temporaryDatabaseCleanup(join(folder, 'library.sqlite')),
        () => rmSync(join(folder, 'snapshot.sha256'), { force: true }), () => rmdirSync(folder));
    }
    await withCleanup(...steps, () => rmdirSync(root));
  });
  dir = root;
  file = path;
  inspect = db;
  seed(db);
});

it.each(['delete', 'wal'])('移行前に第 2 版を退避し、復旧可能な状態で第 3 版へ切り替える (%s)', async (mode) => {
  inspect.exec('PRAGMA journal_mode = ' + mode);
  expect(() => new SqliteLibrary(file)).toThrow('MIGRATION_REQUIRED');
  const backup = execFileSync(process.execPath, ['server/db.mjs', 'migrate', file, dir], { encoding: 'utf8' }).trim();
  expect(verifyDatabase(inspect)).toBe(3);
  expect(inspect.prepare('SELECT * FROM metadata').get()).toEqual({ server_id: 'server', epoch: 'epoch' });
  expect(inspect.prepare('SELECT * FROM account_links').all()).toEqual([]);
  expect(inspect.prepare("SELECT json_type(data, '$.folderIds') AS ids FROM posts").all())
    .toEqual([{ ids: null }, { ids: null }]);
  const library = new SqliteLibrary(file);
  await withCleanup(async () => {
    expect(await library.account('a').get('101')).toEqual(post);
    expect(await library.account('a').posts()).toEqual([post]);
    expect(library.version('a', '101')).toEqual({ generation: 'generation', revision: 7 });
    expect((await library.account('b').get('101'))?.folderIds).toEqual([]);
    await library.account('a').save({ tweetId: '101', folderIds: ['other'], snapshot });
    expect(inspect.prepare('SELECT folder FROM memberships').all()).toEqual([{ folder: 'other' }]);
  }, () => library.close());
  expect(await migrateDatabase(file, dir)).toBeNull();
  const restored = await copyDatabase('restore', dirname(backup), dir);
  const old = new DatabaseSync(restored, { readOnly: true });
  await withCleanup(() => {
    expect(verifyDatabase(old)).toBe(2);
    expect(JSON.parse(String(old.prepare("SELECT data FROM posts WHERE account = 'a'").get()?.data))).toEqual(post);
  }, () => old.close());
});

it('出力不能なら未移行のままロックを解除する', async () => {
  await expect(migrateDatabase(file, join(dir, 'missing'))).rejects.toThrow();
  expect(verifyDatabase(inspect)).toBe(2);
  inspect.exec('BEGIN IMMEDIATE; ROLLBACK');
});

it('旧版の対応表を照会・変更する前に移行を案内する', () => {
  for (const args of [['accounts', file], ['register', file, 'sample_a', '--confirm']]) {
    expect(() => execFileSync(process.execPath, ['server/db.mjs', ...args], { stdio: 'pipe' }))
      .toThrow(/MIGRATION_REQUIRED/);
  }
  expect(verifyDatabase(inspect)).toBe(2);
});

it.each(['leaf', 'other'])('循環または第 4 階層は退避前に拒否する (%s)', async (parent) => {
  inspect.prepare(`UPDATE folders SET parent = ?, data = json_set(data, '$.parentId', ?)
    WHERE account = 'a' AND id = 'root'`).run(parent, parent);
  await expect(migrateDatabase(file, dir)).rejects.toThrow('INVALID_HIERARCHY');
  expect(readdirSync(dir)).toEqual(['data.sqlite']);
});

it.each([
  { folderIds: ['leaf'] },
  { folderIds: ['missing'] },
  { folderIds: ['private'] },
  { folderIds: ['other', 'other'] },
  { folderIds: [] },
  { folderIds: ['root', 'child', 'leaf', 'inbox'] },
  { folderIds: [1] },
  { folderIds: 'other' },
  { folderIds: ['other'], archived: true },
])('壊れた所属を検出したら元の版とデータを復旧し退避を保持する (%j)', async (fields) => {
  inspect.prepare("UPDATE posts SET data = ? WHERE account = 'a'").run(JSON.stringify({ ...post, ...fields }));
  const before = inspect.prepare('SELECT * FROM posts').all();
  await expect(migrateDatabase(file, dir)).rejects.toThrow(/Backup: .*postshelf-backup-.*snapshot\.sqlite/);
  expect(verifyDatabase(inspect)).toBe(2);
  expect(inspect.prepare('SELECT * FROM posts').all()).toEqual(before);
  expect(readdirSync(dir).filter((name) => name.startsWith('postshelf-backup-'))).toHaveLength(1);
});

it('別の接続の未確定編集とは競合し、退避前に停止する', async () => {
  inspect.exec('BEGIN IMMEDIATE');
  try {
    await expect(migrateDatabase(file, dir)).rejects.toThrow(/locked/);
    expect(readdirSync(dir)).toEqual(['data.sqlite']);
  } finally {
    inspect.exec('ROLLBACK');
  }
}, 10000);
