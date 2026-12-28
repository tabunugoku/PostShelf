import { createHash } from 'node:crypto';
import { statSync } from 'node:fs';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { withInboxFolder } from '../../src/shared/library.ts';
import { listAccounts } from './accounts.ts';
import { references, selectLive, type Catalog } from './imageRecovery.ts';
import { restoreEdited } from './recovery.ts';
import { SCHEMA } from './schema.mjs';
import { mergeAccount } from './sqlite.ts';
import { transaction } from './transaction.mjs';

type Action = { kind: 'move'; from: string; to: string; preferDestination?: true } | { kind: 'erase'; from: string } | { kind: 'reset' };

function clearSource(db: DatabaseSync, account: string) {
  // 元の固定 ID と対応は残す。旧操作の結果から消去済みの本文を取り出せないようにする。
  db.prepare('DELETE FROM receipts WHERE seq IN (SELECT seq FROM operations WHERE account=?)').run(account);
  db.prepare('DELETE FROM operations WHERE account=?').run(account);
  db.prepare('DELETE FROM sync_limits WHERE account=?').run(account);
  db.prepare('DELETE FROM posts WHERE account=?').run(account);
  db.prepare("DELETE FROM folders WHERE account=? AND id <> 'inbox'").run(account);
  const inbox = withInboxFolder([], account)[0];
  db.prepare("UPDATE folders SET data=? WHERE account=? AND id='inbox'").run(JSON.stringify(inbox), account);
  db.prepare('DELETE FROM changes WHERE account=?').run(account);
}

function reset(db: DatabaseSync) {
  // 全初期化だけは未公開の複製で空のスキーマを作り直す。稼働中の未分類保護は変えない。
  const server = db.prepare('SELECT server_id, epoch FROM metadata').get()!;
  db.exec(`
    DROP TABLE receipts;
    DROP TABLE operations;
    DROP TABLE sync_limits;
    DROP TABLE changes;
    DROP TABLE memberships;
    DROP TABLE posts;
    DROP TABLE folders;
    DROP TABLE account_links;
    DROP TABLE accounts;
    DROP TABLE metadata;
  `);
  db.exec(SCHEMA);
  db.prepare('INSERT INTO metadata VALUES (?,?)').run(server.server_id, server.epoch);
}

function images(db: DatabaseSync, catalog: Catalog, action: Action, postKeys: Map<string, Set<string>>) {
  if (action.kind === 'reset') {
    catalog.profiles = [];
    catalog.links = [];
  } else {
    // 本人アイコンは移動しない。移動後の投稿が実際に参照するキーだけを引き継ぐ。
    catalog.profiles = catalog.profiles.filter(p => p.account !== action.from);
    const kept = catalog.links.filter(l => l.account !== action.from);
    if (action.kind === 'move') {
      const existing = new Map(kept.filter(l => l.account === action.to).map(l => [l.key, l.hash]));
      const conflicts = new Set<string>();
      for (const link of catalog.links) {
        if (link.account !== action.from || !postKeys.has(link.key)) continue;
        const hash = existing.get(link.key);
        if (hash && hash !== link.hash) conflicts.add(link.key);
        if (!hash) kept.push({ ...link, account: action.to });
      }
      // 衝突は統合後も同じ投稿が使う画像に限る。移動先の本人アイコンは対象外。
      const live = references(db, { ...catalog, links: kept }).rows;
      const relevant = new Set(live.filter(row => row.account === action.to &&
        postKeys.get(row.key)?.has(row.tweet)).map(row => row.key));
      const imageConflicts = [...conflicts].filter(key => relevant.has(key)).sort();
      if (imageConflicts.length && !action.preferDestination) {
        throw new Error('IMAGE_CONFLICT ' + JSON.stringify({ count: imageConflicts.length, keys: imageConflicts }));
      }
      catalog.links = kept.filter(link => link.account !== action.to || existing.has(link.key) || relevant.has(link.key));
      return { ...selectLive(db, catalog), imageConflicts };
    }
    catalog.links = kept;
  }
  return selectLive(db, catalog);
}

/** 所有者が退避から作る新しい世代。確認値は操作、固定 ID、退避の検査値に結び付ける。 */
export async function editBackup(source: string, parent: string, action: Action, confirm?: string) {
  const preview = new Error('PREVIEW');
  let report: Record<string, unknown> = {};
  try {
    const path = await restoreEdited(source, parent, (db, sum, catalog) => {
      const accounts = listAccounts(db);
      const affected = accounts.filter(a => action.kind === 'reset' || a.id === action.from ||
        (action.kind === 'move' && a.id === action.to));
      if (action.kind === 'move' && !accounts.some(a => a.id === action.to && a.handle)) {
        throw new Error('UNLINKED_DESTINATION');
      }
      if (action.kind !== 'reset' && affected.length !== (action.kind === 'move' ? 2 : 1)) {
        throw new Error('INVALID_ACCOUNT');
      }
      const metadata = db.prepare('SELECT server_id, epoch FROM metadata').get();
      const confirmation = action.kind + '-' + createHash('sha256')
        .update(JSON.stringify([sum, action])).digest('hex').slice(0, 20);
      if (confirm !== undefined && confirmation !== confirm) throw new Error('CONFIRMATION_MISMATCH');
      const count = (account: string) => db.prepare(`
        SELECT (SELECT count(*) FROM posts WHERE account=?) posts,
          (SELECT count(*) FROM folders WHERE account=? AND id<>'inbox') folders
      `).get(account, account);
      const before = affected.map(a => ({ ...a, ...count(String(a.id)) }));
      const original = catalog && references(db, catalog);
      const postKeys = new Map<string, Set<string>>();
      for (const row of original?.rows ?? []) {
        if (action.kind !== 'move' || row.account !== action.from || !row.tweet) continue;
        const tweets = postKeys.get(row.key) ?? new Set<string>();
        tweets.add(row.tweet);
        postKeys.set(row.key, tweets);
      }
      const imageCount = catalog ? new Set(catalog.links.map(l => l.hash)).size : null;
      db.exec('PRAGMA secure_delete=ON');
      transaction(db, () => {
        db.exec('PRAGMA defer_foreign_keys=ON');
        const merge = action.kind === 'move' ? mergeAccount(db, action.from, action.to) : undefined;
        if (action.kind === 'reset') reset(db);
        else clearSource(db, action.from);
        const after = catalog ? images(db, catalog, action, postKeys) : null;
        report = {
          action, metadata, before, merge, imageCount, after, confirmation,
          snapshotModified: statSync(join(source, 'snapshot.sqlite')).mtime.toISOString(),
          missing: original?.missing ?? null,
          warning: catalog ? undefined : 'DATABASE_ONLY_NO_IMAGES',
        };
        if (confirm === undefined) throw preview;
      });
    });
    return { ...report, path };
  } catch (error) {
    if (error !== preview) throw error;
    return report;
  }
}
