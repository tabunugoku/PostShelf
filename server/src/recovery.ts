import { createHash, randomUUID } from 'node:crypto';
import {
  chmodSync, createReadStream, createWriteStream, existsSync, lstatSync, mkdtempSync,
  readFileSync, renameSync, rmdirSync, rmSync, writeFileSync,
} from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { type Catalog, captureCatalog, restoreCatalog, saveCatalog, selectLive } from './imageRecovery.ts';
import { backup, DatabaseSync } from 'node:sqlite';
import { pipeline } from 'node:stream/promises';
import { temporaryDatabaseCleanup, withCleanup } from '../cleanup.mjs';
import {
  ADD_FOLDER_HISTORY, ADD_RELATIONS, ADD_RETENTION, APPLICATION_ID, SCHEMA, SCHEMA_V2, SCHEMA_V3, SCHEMA_V4, VERSION,
} from './schema.mjs';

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
  const version = db.prepare('PRAGMA user_version').get()?.user_version;
  if (db.prepare('PRAGMA application_id').get()?.application_id !== APPLICATION_ID ||
      (version !== 2 && version !== 3 && version !== 4 && version !== VERSION)) {
    throw new Error('UNSUPPORTED_DATABASE');
  }
  return version;
}

/** 退避・復元・移行時にスキーマとアカウント境界を検査する。 */
export function verifyDatabase(db: DatabaseSync) {
  const version = checkVersion(db);
  // 同じ版を名乗る別の DB や、復元時の更新に反応する追加トリガーを拒否する。
  const reference = new DatabaseSync(':memory:');
  try {
    const schemas = { 2: SCHEMA_V2, 3: SCHEMA_V3, 4: SCHEMA_V4, 5: SCHEMA };
    reference.exec(schemas[version]);
    if (JSON.stringify(schema(db)) !== JSON.stringify(schema(reference))) throw new Error('SCHEMA_MISMATCH');
  } finally {
    reference.close();
  }
  if (db.prepare('PRAGMA integrity_check(1)').get()?.integrity_check !== 'ok' ||
      db.prepare('PRAGMA foreign_key_check').get()) throw new Error('INVALID_DATABASE');

  const rows = db.prepare('SELECT server_id, epoch FROM metadata LIMIT 2').all();
  if (rows.length !== 1 || !rows[0].server_id || !rows[0].epoch) throw new Error('INVALID_METADATA');
  if (version >= 5 && db.prepare(`
    SELECT 1 FROM sync_limits s JOIN changes c ON c.seq = s.floor WHERE s.account <> c.account
    UNION ALL
    SELECT 1 FROM changes c JOIN sync_limits s USING(account)
      WHERE c.seq < s.floor AND c.kind NOT IN ('delete','folder-delete') LIMIT 1
  `).get()) throw new Error('INVALID_HISTORY');
  // 結果を期限切れで消去した操作も、再実行を防ぐため操作自体は残す。
  if (db.prepare(`
    SELECT 1 FROM operations
      WHERE kind NOT IN ('save', 'create') OR operation = '' OR target = ''
         OR length(request) <> 64 OR request GLOB '*[^0-9a-f]*'
    UNION ALL
    SELECT 1 FROM changes c WHERE target = ''
      OR (kind NOT IN ('save', 'create', 'delete') AND
          (? < 4 OR kind NOT IN ('folder-update','folder-move','folder-delete')))
      OR (kind = 'save' AND NOT EXISTS (SELECT 1 FROM posts p WHERE p.account = c.account AND p.tweet = c.target)
          AND NOT EXISTS (SELECT 1 FROM changes d WHERE d.account = c.account AND d.target = c.target
            AND d.kind = 'delete' AND d.seq > c.seq))
      OR (kind IN ('create','folder-update','folder-move')
          AND NOT EXISTS (SELECT 1 FROM folders f WHERE f.account = c.account AND f.id = c.target)
          AND NOT EXISTS (SELECT 1 FROM changes d WHERE d.account = c.account AND d.target = c.target
            AND d.kind = 'folder-delete' AND d.seq > c.seq))
      OR (kind = 'folder-delete' AND (target IN ('all','inbox')
          OR EXISTS (SELECT 1 FROM folders f WHERE f.account = c.account AND f.id = c.target)
          OR EXISTS (SELECT 1 FROM changes d WHERE d.account = c.account AND d.target = c.target
            AND d.kind = 'folder-delete' AND d.seq > c.seq)))
    LIMIT 1
  `).get(version)) throw new Error('INVALID_HISTORY');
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
  if (version >= 3) verifyMemberships(db);
  return version;
}

function verifyMemberships(db: DatabaseSync) {
  // 未分類は単独。ユーザーのフォルダには直上の親も必ず含めるため、祖先もすべて含まれる。
  if (db.prepare(`
    SELECT 1 FROM posts p WHERE json_type(data, '$.folderIds') IS NOT NULL
      OR coalesce(json_type(data, '$.archived'), 'false') NOT IN ('true', 'false')
      OR coalesce(json_extract(data, '$.archived'), 0) = EXISTS (
        SELECT 1 FROM memberships m WHERE m.account = p.account AND m.tweet = p.tweet
      )
    UNION ALL
    SELECT 1 FROM memberships GROUP BY account, tweet
      HAVING max(position) <> count(*) - 1 OR (count(*) > 1 AND max(folder = 'inbox'))
    UNION ALL
    SELECT 1 FROM folders WHERE id IN ('', 'all') OR parent IN ('all', 'inbox')
      OR (id = 'inbox' AND parent IS NOT NULL)
    UNION ALL
    SELECT 1 FROM memberships m JOIN folders f ON f.account = m.account AND f.id = m.folder
      WHERE f.parent IS NOT NULL AND NOT EXISTS (
        SELECT 1 FROM memberships a WHERE a.account = m.account AND a.tweet = m.tweet AND a.folder = f.parent
      )
    LIMIT 1
  `).get()) throw new Error('INVALID_MEMBERSHIP');
}

/** コピー中も画像回収だけを止める。プロセス終了時は SQLite が排他を解放する。 */
export function protectImages(root: string, mode: 'backup' | 'collect') {
  const path = join(root, 'image-guard.sqlite');
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (stat && !stat.isFile()) throw new Error('INVALID_IMAGE_GUARD');
  const guard = new DatabaseSync(path);
  try {
    // 退避同士は共有できるが、回収には排他が必要。WAL では読み取りを排除できない。
    guard.exec('PRAGMA trusted_schema = OFF');
    if (guard.prepare('PRAGMA journal_mode').get()?.journal_mode !== 'delete') throw new Error('INVALID_IMAGE_GUARD');
    if (mode === 'backup') guard.exec('BEGIN; SELECT count(*) FROM sqlite_schema');
    else guard.exec('BEGIN EXCLUSIVE');
    return guard;
  } catch (error) {
    guard.close();
    // SQLITE_BUSY の拡張コードも含める。破損や形式違いは待っても直らない。
    if (error instanceof Error && 'errcode' in error && (Number(error.errcode) & 255) === 5) {
      throw new Error('IMAGE_GUARD_BUSY', { cause: error });
    }
    throw error;
  }
}

async function snapshot(
  input: string, stage: string, includeImages: boolean, alreadyLocked: boolean, hold: { guard?: DatabaseSync },
) {
  if (!lstatSync(input).isFile()) throw new Error('INVALID_SOURCE');
  const source = new DatabaseSync(input, { readOnly: true });
  let catalog: ReturnType<typeof captureCatalog>;
  await withCleanup(async () => {
    source.exec('PRAGMA busy_timeout = 3000');
    if (checkVersion(source) === 2 || !includeImages) {
      await backup(source, stage);
      return;
    }
    // 画像 API も library.sqlite の書き込みロックを先に取る。バックアップ自体は別接続で行う。
    // 移行・切り戻し時は元の DB で既に BEGIN IMMEDIATE を取得している。
    const lock = alreadyLocked ? undefined : new DatabaseSync(input);
    try {
      lock?.exec('PRAGMA busy_timeout = 3000; PRAGMA trusted_schema = OFF; BEGIN IMMEDIATE');
      await backup(source, stage);
      catalog = captureCatalog(dirname(input));
      if (catalog) hold.guard = protectImages(dirname(input), 'backup');
    } finally {
      lock?.close();
    }
  }, () => source.close());
  return catalog;
}

async function copyForRestore(input: string, stage: string) {
  const file = join(input, SNAPSHOT);
  const checksum = join(input, CHECKSUM);
  const info = lstatSync(checksum);
  if (!info.isFile() || info.size > 160 || !lstatSync(file).isFile()) throw new Error('INVALID_BACKUP');
  if (['-wal', '-shm', '-journal'].some((suffix) => existsSync(file + suffix))) {
    throw new Error('BACKUP_IN_USE');
  }
  // 読み取り専用媒体の属性を復元先に引き継がない。
  await pipeline(createReadStream(file), createWriteStream(stage, { flags: 'wx', mode: 0o600, flush: true }));
  // 検査したファイルをそのまま復元し、検査後に入力を開き直さない。
  const sum = readFileSync(checksum, 'utf8');
  const catalog = /^images-v1:([a-f0-9]{64}):([a-f0-9]{64})$/.exec(sum);
  if (await digest(stage) !== (catalog?.[1] ?? sum)) throw new Error('CHECKSUM_MISMATCH');
  if (!catalog && (existsSync(join(input, 'images.json')) || existsSync(join(input, 'images')))) {
    throw new Error('INVALID_BACKUP');
  }
  return { images: catalog?.[2], sum };
}

/** 所有者の試作 DB を新規ディレクトリに退避、または別世代として復旧する。 */
export async function copyDatabase(
  mode: 'backup' | 'backup-db' | 'restore',
  source: string,
  parent: string,
  report?: { images: number; missing: number | null },
  hooks?: { started(dir: string): void; inspect(db: DatabaseSync): void },
): Promise<string> {
  return copySnapshot(mode, source, parent, false, report, hooks);
}

type Transform = (db: DatabaseSync, sum: string, catalog?: Catalog) => void;

/** 所有者の操作は検証済みの復元先だけに適用し、再検査に通った世代だけを公開する。 */
export function restoreEdited(source: string, parent: string, transform: Transform) {
  return copySnapshot('restore', source, parent, false, undefined, undefined, transform);
}

/** 切り戻しの照合から出力まで、投稿と画像の変更を同じロックで防ぐ。 */
export async function withFrozenLibrary<T>(
  file: string, parent: string, work: (db: DatabaseSync, save: () => Promise<string>) => Promise<T>,
) {
  if (!lstatSync(file).isFile()) throw new Error('INVALID_SOURCE');
  const db = new DatabaseSync(file);
  try {
    db.exec('PRAGMA trusted_schema = OFF; BEGIN IMMEDIATE');
    return await work(db, () => copySnapshot('backup', file, parent, true));
  } finally {
    db.close();
  }
}

async function copySnapshot(
  mode: 'backup' | 'backup-db' | 'restore',
  source: string,
  parent: string,
  alreadyLocked: boolean,
  report?: { images: number; missing: number | null },
  hooks?: { started(dir: string): void; inspect(db: DatabaseSync): void },
  transform?: Transform,
): Promise<string> {
  if (Number(process.versions.node.split('.')[0]) < 24) throw new Error('NODE_24_REQUIRED');
  if (!['backup', 'backup-db', 'restore'].includes(mode)) throw new Error('INVALID_MODE');
  const input = resolve(source);
  const dir = mkdtempSync(join(resolve(parent), 'postshelf-' + mode + '-'));
  const stage = join(dir, 'pending.sqlite');
  const checksum = join(dir, CHECKSUM);
  const output = join(dir, mode === 'restore' ? 'library.sqlite' : SNAPSHOT);
  const hold: { guard?: DatabaseSync } = {};
  try {
    hooks?.started(dir);
    const catalog = mode === 'restore' ? undefined : await snapshot(input, stage, mode === 'backup', alreadyLocked, hold);
    const expected = mode === 'restore' ? await copyForRestore(input, stage) : undefined;
    chmodSync(stage, 0o600);

    const db = new DatabaseSync(stage);
    await withCleanup(() => {
      verifyDatabase(db);
      const counts = catalog ? selectLive(db, catalog) : { images: 0, missing: null };
      if (report) Object.assign(report, counts);
      hooks?.inspect(db);
      // 単一ファイルとして移動できる状態にしてから、復旧時だけ世代を更新する。
      if (db.prepare('PRAGMA journal_mode = DELETE').get()?.journal_mode !== 'delete') {
        throw new Error('JOURNAL_MODE_FAILED');
      }
      if (mode === 'restore') {
        const epoch = randomUUID();
        if (!expected) throw new Error('INVALID_BACKUP');
        if (expected.images) {
          restoreCatalog(input, dir, db, expected.images, epoch,
            transform ? catalog => transform(db, expected.sum, catalog) : undefined);
        } else transform?.(db, expected.sum);
        if (transform) verifyDatabase(db);
        db.prepare('UPDATE metadata SET epoch = ?').run(epoch);
      }
    }, () => db.close());
    if (mode !== 'restore') {
      const hash = await digest(stage);
      const sum = catalog ? 'images-v1:' + hash + ':' + saveCatalog(dirname(input), dir, catalog) : hash;
      writeFileSync(checksum, sum, { flag: 'wx', mode: 0o600, flush: true });
    }
    renameSync(stage, output);
    return output;
  } catch (error) {
    await withCleanup(
      () => Promise.reject(error),
      ...temporaryDatabaseCleanup(stage),
      ...temporaryDatabaseCleanup(join(dir, 'images.sqlite')),
      () => rmSync(join(dir, 'images.json'), { force: true }),
      () => rmSync(join(dir, 'images'), { recursive: true, force: true }),
      () => rmSync(checksum, { force: true }),
      () => rmdirSync(dir),
    );
    throw error;
  } finally {
    hold.guard?.close();
  }
}

/** 旧版の書き込みを止めて退避し、検査を通過した場合だけ同じファイルを第 4 版に切り替える。 */
export async function migrateDatabase(source: string, parent: string): Promise<string | null> {
  if (Number(process.versions.node.split('.')[0]) < 24) throw new Error('NODE_24_REQUIRED');
  const file = resolve(source);
  if (!lstatSync(file).isFile()) throw new Error('INVALID_SOURCE');
  const db = new DatabaseSync(file, { enableForeignKeyConstraints: true });
  let snapshotPath: string | null = null;
  await withCleanup(async () => {
    db.exec('PRAGMA busy_timeout = 3000; BEGIN IMMEDIATE');
    const version = verifyDatabase(db);
    if (version === VERSION) return;
    // 同じ接続で backup すると書き込みトランザクションと競合する。別の読み取り接続で退避する。
    snapshotPath = await copySnapshot('backup', file, parent, true);
    if (version === 2) {
      if (db.prepare(`
        SELECT 1 FROM posts WHERE json_type(data, '$.folderIds') IS NOT 'array'
        UNION ALL
        SELECT 1 FROM posts p, json_each(p.data, '$.folderIds') j WHERE j.type <> 'text' LIMIT 1
      `).get()) throw new Error('INVALID_MEMBERSHIP');
      db.exec(ADD_RELATIONS);
      db.exec(`
        INSERT INTO memberships(account, tweet, folder, position)
          SELECT p.account, p.tweet, j.value, j.key FROM posts p, json_each(p.data, '$.folderIds') j;
        UPDATE posts SET data = json_remove(data, '$.folderIds');
      `);
    }
    if (version < 4) db.exec(ADD_FOLDER_HISTORY);
    db.exec(ADD_RETENTION);
    verifyDatabase(db);
    db.exec('COMMIT');
  }, () => {
    if (db.isTransaction) db.exec('ROLLBACK');
  }, () => db.close()).catch((error: unknown) => {
    if (!snapshotPath) throw error;
    throw new Error(`${String(error)}\nBackup: ${snapshotPath}`, { cause: error });
  });
  return snapshotPath;
}
