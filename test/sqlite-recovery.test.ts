import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { appendFileSync, chmodSync, mkdtempSync, readdirSync, readFileSync, rmdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { beforeEach, expect, it } from 'vitest';
import { temporaryDatabaseCleanup, withCleanup } from '../server/cleanup.mjs';
import { copyDatabase } from '../server/src/recovery';
import { SqliteLibrary } from '../server/src/sqlite';
import { SCHEMA_V2 } from '../server/src/schema.mjs';

const post = {
  tweetId: '101',
  folderIds: [],
  snapshot: {
    handle: 'sample_port', author: '見本', text: '船が出た。',
    media: [], url: 'https://x.com/sample_port/status/101',
  },
};

let dir: string;
let source: string;
let db: SqliteLibrary;
let inspect: DatabaseSync;

beforeEach(({ onTestFinished }) => {
  const root = mkdtempSync(join(tmpdir(), 'postshelf recovery '));
  const file = join(root, 'original.sqlite');
  const cleanup = [...temporaryDatabaseCleanup(file), () => rmdirSync(root)];
  onTestFinished(() => withCleanup(...cleanup));
  const library = new SqliteLibrary(file);
  cleanup.unshift(() => library.close());
  const connection = new DatabaseSync(file);
  cleanup.unshift(() => connection.close());
  dir = root;
  source = file;
  db = library;
  inspect = connection;
});

function track(file: string) {
  const folder = dirname(file);
  expect(dirname(folder)).toBe(dir);
  return file;
}

function cleanupOutput(file: string) {
  return withCleanup(
    ...temporaryDatabaseCleanup(file),
    () => rmSync(join(dirname(file), 'snapshot.sha256'), { force: true }),
    () => rmdirSync(dirname(file)),
  );
}

it('CLI で WAL の確定分を退避し、変更後も元の時点を別世代に復元する', async ({ onTestFinished }) => {
  const run = (mode: string, input: string) => {
    const path = track(execFileSync(process.execPath, ['server/db.mjs', mode, input, dir], { encoding: 'utf8' }).trim());
    onTestFinished(() => cleanupOutput(path));
    return path;
  };
  inspect.exec('PRAGMA journal_mode = WAL');
  const metadata = inspect.prepare('SELECT * FROM metadata').get()!;
  const folder = await db.account('sample_a').createFolder({ name: '港' });
  const command = { kind: 'save' as const, input: { ...post, folderIds: [folder.id] } };
  const saved = db.apply('sample_a', 'first', command);
  await db.account('sample_b').save(post);
  accounts('link', 'sample_a', '-', 'sample_port', '--confirm');
  const file = run('backup', source);
  const before = readFileSync(file);
  await db.account('sample_a').save({ ...post, snapshot: { ...post.snapshot, text: '後の編集' } });
  const target = run('restore', dirname(file));
  expect(readFileSync(file).equals(before)).toBe(true);
  expect((await db.account('sample_a').get('101'))?.snapshot.text).toBe('後の編集');
  expect(inspect.prepare('SELECT * FROM metadata').get()).toEqual(metadata);
  const copy = new DatabaseSync(target, { readOnly: true });
  await withCleanup(() => {
    const restored = copy.prepare('SELECT * FROM metadata').get()!;
    expect(restored.server_id).toBe(metadata.server_id);
    expect(restored.epoch).not.toBe(metadata.epoch);
  }, () => copy.close());
  const recovered = new SqliteLibrary(target);
  await withCleanup(async () => {
    expect(await recovered.accountForHandle('@Sample_Port')?.get('101')).toEqual(saved);
    expect(await recovered.account('sample_a').folders()).toEqual([folder]);
    expect((await recovered.account('sample_b').get('101'))?.folderIds).toEqual(['inbox']);
    expect(recovered.apply('sample_a', 'first', command)).toEqual(saved);
    expect(recovered.changes('sample_a', 0)).toHaveLength(2);
  }, () => recovered.close());
});

it('既存の第 2 版 DB との照合に使う SQL は空白も含めて保持する', () => {
  expect(createHash('sha256').update(SCHEMA_V2).digest('hex'))
    .toBe('d253a5e2ee4d7dac62ab070e96e00782e5c411f35c97261d0dcea891cac881cd');
});

it('読み取り専用の退避先から復元し、結果を消去した操作を再実行しない', async ({ onTestFinished }) => {
  const command = { kind: 'save' as const, input: post };
  db.apply('sample_a', 'expired', command);
  inspect.exec('DELETE FROM receipts');
  const file = track(await copyDatabase('backup', source, dir));
  onTestFinished(() => withCleanup(() => chmodSync(file, 0o600), () => cleanupOutput(file)));
  chmodSync(file, 0o400);
  const target = track(await copyDatabase('restore', dirname(file), dir));
  onTestFinished(() => cleanupOutput(target));
  const recovered = new SqliteLibrary(target);
  await withCleanup(() => {
    expect(() => recovered.apply('sample_a', 'expired', command)).toThrow('OPERATION_RESULT_EXPIRED');
    expect(recovered.version('sample_a', '101')?.revision).toBe(1);
  }, () => recovered.close());
});

it('循環したフォルダを退避しない', async () => {
  await db.account('sample_a').createFolder({ name: '島' });
  inspect.exec("UPDATE folders SET parent = id, data = json_set(data, '$.parentId', id)");
  await expect(copyDatabase('backup', source, dir)).rejects.toThrow('INVALID_HIERARCHY');
});

it('破損した退避ファイルを拒否し、途中の復元先を残さない', async ({ onTestFinished }) => {
  const file = track(await copyDatabase('backup', source, dir));
  onTestFinished(() => cleanupOutput(file));
  appendFileSync(file, 'broken');
  const before = readdirSync(dir);
  await expect(copyDatabase('restore', dirname(file), dir)).rejects.toThrow('CHECKSUM_MISMATCH');
  expect(readdirSync(dir)).toEqual(before);
});

it('退避ファイルが開かれている可能性がある場合は復元を中止する', async ({ onTestFinished }) => {
  const file = track(await copyDatabase('backup', source, dir));
  onTestFinished(() => cleanupOutput(file));
  appendFileSync(file + '-wal', 'pending');
  const before = readdirSync(dir);
  await expect(copyDatabase('restore', dirname(file), dir)).rejects.toThrow('BACKUP_IN_USE');
  expect(readdirSync(dir)).toEqual(before);
});

it('存在しない入力を新規 DB として作らない', async () => {
  const before = readdirSync(dir);
  await expect(copyDatabase('backup', join(dir, 'missing.sqlite'), dir)).rejects.toThrow('ENOENT');
  expect(readdirSync(dir)).toEqual(before);
});

it.each([
  ['PRAGMA user_version = 99', 'UNSUPPORTED_DATABASE'],
  ['CREATE TABLE extra(id TEXT)', 'SCHEMA_MISMATCH'],
  ['DELETE FROM metadata', 'INVALID_METADATA'],
  ["UPDATE operations SET request = 'broken'", 'INVALID_HISTORY'],
  ["UPDATE operations SET kind = 'unknown'", 'INVALID_HISTORY'],
  ["UPDATE changes SET target = 'missing'", 'INVALID_HISTORY'],
  ["UPDATE posts SET data = json_set(data, '$.accountId', 'sample_b')", 'INVALID_RECORD'],
])('不正な DB を退避せず、元のファイルを変更しない (%s)', async (sql, message) => {
  await db.account('sample_a').save(post);
  inspect.exec(sql);
  const before = readFileSync(source);
  await expect(copyDatabase('backup', source, dir)).rejects.toThrow(message);
  expect(readFileSync(source).equals(before)).toBe(true);
  expect(readdirSync(dir)).toEqual(['original.sqlite']);
});

function accounts(mode: string, ...args: string[]) {
  return JSON.parse(execFileSync(process.execPath, ['server/db.mjs', mode, source, ...args], {
    encoding: 'utf8',
    stdio: 'pipe',
  }));
}

it('明示確認がない登録と重複登録ではアカウントが増えない', () => {
  expect(() => accounts('register', 'sample_a')).toThrow();
  expect(accounts('accounts')).toEqual([]);
  const entry = accounts('register', '@Sample_A', '--confirm');
  expect(entry.handle).toBe('sample_a');
  expect(() => accounts('register', 'sample_A', '--confirm')).toThrow(/HANDLE_IN_USE/);
  expect(accounts('accounts')).toEqual([entry]);
});

it('改名と解除には現在の対応を要求し、再利用したハンドルに旧ポストを渡さない', async () => {
  await db.account('sample_a').save(post);
  expect(db.accountForHandle('sample_a')).toBeUndefined();
  const link = (before: string, after: string) => accounts('link', 'sample_a', before, after, '--confirm');
  link('-', 'sample_a');
  link('@SAMPLE_A', 'sample_b');
  expect(() => link('sample_a', '-')).toThrow(/STALE_ACCOUNT_LINK/);
  expect(await db.accountForHandle('sample_b')?.get('101')).toBeDefined();
  link('sample_b', '-');
  expect(db.accountForHandle('sample_b')).toBeUndefined();
  const next = accounts('register', 'sample_b', '--confirm');
  expect(next.id).not.toBe('sample_a');
  expect(await db.accountForHandle('sample_b')!.get('101')).toBeUndefined();
  expect(await db.account('sample_a').get('101')).toBeDefined();
});
