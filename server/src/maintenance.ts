import { createHash } from 'node:crypto';
import { lstatSync, readFileSync, readdirSync, unlinkSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { captureCatalog, references } from './imageRecovery.ts';
import { protectImages, verifyDatabase } from './recovery.ts';
import { VERSION } from './schema.mjs';
import { transaction } from './transaction.mjs';

const lifetime = 30 * 86400000;
const windowSize = 10000;

function pruneHistory(db: DatabaseSync, now: number) {
  // 操作の識別子と要求のハッシュは期限後も残す。
  const receipts = db.prepare(`
    DELETE FROM receipts WHERE seq IN (SELECT seq FROM operations WHERE committed_at <= ?)
  `).run(now - lifetime).changes;
  const boundary = db.prepare('SELECT seq FROM changes WHERE account = ? ORDER BY seq DESC LIMIT 1 OFFSET ?');
  const advance = db.prepare(`
    INSERT INTO sync_limits VALUES (?,?) ON CONFLICT(account) DO UPDATE SET floor = excluded.floor
    WHERE excluded.floor > floor
  `);
  for (const { id } of db.prepare('SELECT id FROM accounts').all()) {
    const row = boundary.get(id, windowSize);
    if (row) advance.run(id, row.seq);
  }
  // 下限そのもの、復活の基準となる最後の削除、再利用を禁止したフォルダ ID は残す。
  const changes = db.prepare(`
    DELETE FROM changes AS c WHERE seq < (SELECT floor FROM sync_limits WHERE account = c.account)
      AND kind <> 'folder-delete' AND (kind <> 'delete' OR EXISTS (
        SELECT 1 FROM changes d WHERE d.account = c.account AND d.target = c.target
          AND d.kind = 'delete' AND d.seq > c.seq))
  `).run().changes;
  return { receipts, changes };
}

function collectImages(db: DatabaseSync, root: string, confirm: boolean, now: number) {
  const catalog = captureCatalog(root);
  if (!catalog) return { images: 0, bytes: 0, missing: null };
  const { rows, missing } = references(db, catalog);
  const live = new Set(rows.map(row => row.hash));
  const dir = join(root, 'images');
  const stat = lstatSync(dir, { throwIfNoEntry: false });
  if (stat && !stat.isDirectory()) throw new Error('INVALID_IMAGE_DIRECTORY');
  const files = new Map<string, number>();
  const index = new DatabaseSync(join(root, 'images.sqlite'));
  try {
    index.exec('PRAGMA trusted_schema = OFF');
    transaction(index, () => {
      const transfers = index.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='transfers'").get();
      if (transfers && index.prepare('SELECT 1 FROM transfers WHERE expires > ?').get(now)) {
        throw new Error('TRANSFER_IN_PROGRESS');
      }
      // 索引更新後に停止して残った実体も、内容がファイル名と一致する場合だけ回収する。
      for (const name of stat ? readdirSync(dir) : []) {
        if (!/^[a-f0-9]{64}$/.test(name) || live.has(name)) continue;
        const path = join(dir, name);
        const file = lstatSync(path);
        if (!file.isFile() || file.size > 32 * 1024 * 1024) continue;
        if (createHash('sha256').update(readFileSync(path)).digest('hex') === name) files.set(path, file.size);
      }
      if (!confirm) return;
      if (transfers) index.prepare('DELETE FROM transfers WHERE expires <= ?').run(now);
      index.exec('DELETE FROM refs');
      const insert = index.prepare('INSERT INTO refs VALUES (?,?,?,?)');
      for (const row of rows) insert.run(row.account, row.tweet, row.key, row.hash);
      index.exec('DELETE FROM images WHERE hash NOT IN (SELECT hash FROM refs)');
    });
  } finally {
    index.close();
  }
  if (confirm) for (const path of files.keys()) unlinkSync(path);
  return { images: files.size, bytes: [...files.values()].reduce((sum, n) => sum + n, 0), missing };
}

/** 所有者の明示操作で整理する。確認なしなら同じ条件で候補だけを数える。 */
export function maintain(source: string, confirm = false) {
  const path = resolve(source);
  const root = dirname(path);
  if (path !== join(root, 'library.sqlite') || !lstatSync(path).isFile()) throw new Error('INVALID_SOURCE');
  const db = new DatabaseSync(path);
  try {
    return transaction(db, () => {
      if (verifyDatabase(db) !== VERSION) throw new Error('MIGRATION_REQUIRED');
      const guard = protectImages(root, 'collect');
      try {
        const now = Date.now();
        db.exec('SAVEPOINT preview');
        const history = pruneHistory(db, now);
        if (!confirm) db.exec('ROLLBACK TO preview');
        db.exec('RELEASE preview');
        return { confirmed: confirm, ...history, ...collectImages(db, root, confirm, now) };
      } finally {
        guard.close();
      }
    });
  } finally {
    db.close();
  }
}
