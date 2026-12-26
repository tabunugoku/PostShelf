import { createHash, randomUUID } from 'node:crypto';
import {
  chmodSync, createReadStream, createWriteStream, existsSync, lstatSync, mkdtempSync,
  readFileSync, renameSync, rmdirSync, rmSync, writeFileSync,
} from 'node:fs';
import { join, resolve } from 'node:path';
import { backup, DatabaseSync } from 'node:sqlite';
import { pipeline } from 'node:stream/promises';
import { temporaryDatabaseCleanup, withCleanup } from '../cleanup.mjs';
import { APPLICATION_ID, SCHEMA, VERSION } from './schema.mjs';

const SNAPSHOT = 'snapshot.sqlite';
const CHECKSUM = 'snapshot.sha256';

async function digest(file: string) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  return hash.digest('hex');
}

function schema(db: DatabaseSync) {
  return db.prepare('SELECT type, name, tbl_name, sql FROM sqlite_schema ORDER BY type, name').all();
}

function checkVersion(db: DatabaseSync) {
  db.exec('PRAGMA trusted_schema = OFF');
  if (db.prepare('PRAGMA application_id').get()?.application_id !== APPLICATION_ID ||
      db.prepare('PRAGMA user_version').get()?.user_version !== VERSION) {
    throw new Error('UNSUPPORTED_DATABASE');
  }
}

function verify(db: DatabaseSync) {
  checkVersion(db);
  // 同じ版を名乗る別の DB や、復元時の更新に反応する追加トリガーを拒否する。
  const reference = new DatabaseSync(':memory:');
  try {
    reference.exec(SCHEMA);
    if (JSON.stringify(schema(db)) !== JSON.stringify(schema(reference))) throw new Error('SCHEMA_MISMATCH');
  } finally {
    reference.close();
  }
  if (db.prepare('PRAGMA integrity_check(1)').get()?.integrity_check !== 'ok' ||
      db.prepare('PRAGMA foreign_key_check').get()) throw new Error('INVALID_DATABASE');

  const rows = db.prepare('SELECT server_id, epoch FROM metadata LIMIT 2').all();
  if (rows.length !== 1 || !rows[0].server_id || !rows[0].epoch) throw new Error('INVALID_METADATA');
  // 結果を期限切れで消去した操作も、再実行を防ぐため操作自体は残す。
  if (db.prepare(`
    SELECT 1 FROM operations
      WHERE kind NOT IN ('save', 'create') OR operation = '' OR target = ''
         OR length(request) <> 64 OR request GLOB '*[^0-9a-f]*'
    UNION ALL
    SELECT 1 FROM changes c WHERE kind NOT IN ('save', 'create')
      OR (kind = 'save' AND NOT EXISTS (SELECT 1 FROM posts p WHERE p.account = c.account AND p.tweet = c.target))
      OR (kind = 'create' AND NOT EXISTS (SELECT 1 FROM folders f WHERE f.account = c.account AND f.id = c.target))
    LIMIT 1
  `).get()) throw new Error('INVALID_HISTORY');
  // 3 段目より上にも親があれば循環または深さ超過。親の欠損は外部キー検査で検出する。
  if (db.prepare(`
    SELECT 1 FROM folders f
    JOIN folders p ON p.account = f.account AND p.id = f.parent
    JOIN folders g ON g.account = p.account AND g.id = p.parent
    WHERE g.parent IS NOT NULL LIMIT 1
  `).get()) throw new Error('INVALID_HIERARCHY');
  if (db.prepare(`
    SELECT 1 FROM posts WHERE account IS NOT json_extract(data, '$.accountId')
      OR tweet IS NOT json_extract(data, '$.tweetId')
    UNION ALL
    SELECT 1 FROM folders WHERE account IS NOT json_extract(data, '$.accountId')
      OR id IS NOT json_extract(data, '$.id') OR parent IS NOT json_extract(data, '$.parentId')
    UNION ALL
    SELECT 1 FROM operations JOIN receipts USING(seq)
      WHERE account IS NOT json_extract(result, '$.accountId')
      OR target IS NOT json_extract(result, CASE kind WHEN 'save' THEN '$.tweetId' ELSE '$.id' END)
    LIMIT 1
  `).get()) throw new Error('INVALID_RECORD');
}

async function snapshot(input: string, stage: string) {
  if (!lstatSync(input).isFile()) throw new Error('INVALID_SOURCE');
  const source = new DatabaseSync(input, { readOnly: true });
  await withCleanup(async () => {
    source.exec('PRAGMA busy_timeout = 3000');
    checkVersion(source);
    // WAL に確定済みのページも含め、SQLite 自身に一貫したコピーを作らせる。
    await backup(source, stage);
  }, () => source.close());
}

async function copyForRestore(input: string, stage: string) {
  const file = join(input, SNAPSHOT);
  const checksum = join(input, CHECKSUM);
  const info = lstatSync(checksum);
  if (!info.isFile() || info.size !== 64 || !lstatSync(file).isFile()) throw new Error('INVALID_BACKUP');
  if (['-wal', '-shm', '-journal'].some((suffix) => existsSync(file + suffix))) {
    throw new Error('BACKUP_IN_USE');
  }
  // 読み取り専用媒体の属性を復元先に引き継がない。
  await pipeline(createReadStream(file), createWriteStream(stage, { flags: 'wx', mode: 0o600, flush: true }));
  // 検査したファイルをそのまま復元し、検査後に入力を開き直さない。
  if (await digest(stage) !== readFileSync(checksum, 'utf8')) throw new Error('CHECKSUM_MISMATCH');
}

/** 所有者の試作 DB を新規ディレクトリに退避、または別世代として復旧する。 */
export async function copyDatabase(mode: 'backup' | 'restore', source: string, parent: string): Promise<string> {
  if (Number(process.versions.node.split('.')[0]) < 24) throw new Error('NODE_24_REQUIRED');
  if (mode !== 'backup' && mode !== 'restore') throw new Error('INVALID_MODE');
  const input = resolve(source);
  const dir = mkdtempSync(join(resolve(parent), 'postshelf-' + mode + '-'));
  const stage = join(dir, 'pending.sqlite');
  const checksum = join(dir, CHECKSUM);
  const output = join(dir, mode === 'backup' ? SNAPSHOT : 'library.sqlite');
  try {
    if (mode === 'backup') await snapshot(input, stage);
    else await copyForRestore(input, stage);
    chmodSync(stage, 0o600);

    const db = new DatabaseSync(stage);
    await withCleanup(() => {
      verify(db);
      // 単一ファイルとして移動できる状態にしてから、復旧時だけ世代を更新する。
      if (db.prepare('PRAGMA journal_mode = DELETE').get()?.journal_mode !== 'delete') {
        throw new Error('JOURNAL_MODE_FAILED');
      }
      if (mode === 'restore') db.prepare('UPDATE metadata SET epoch = ?').run(randomUUID());
    }, () => db.close());
    if (mode === 'backup') {
      writeFileSync(checksum, await digest(stage), { flag: 'wx', mode: 0o600, flush: true });
    }
    renameSync(stage, output);
    return output;
  } catch (error) {
    await withCleanup(
      () => Promise.reject(error),
      ...temporaryDatabaseCleanup(stage),
      () => rmSync(checksum, { force: true }),
      () => rmdirSync(dir),
    );
    throw error;
  }
}
