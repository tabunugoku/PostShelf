import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { transaction } from './transaction.mjs';
import { APPLICATION_ID, VERSION } from './schema.mjs';

function normalize(handle: string) {
  const value = handle.trim().replace(/^@/, '');
  if (!/^[A-Za-z0-9_]{1,15}$/.test(value) || value.toLowerCase() === 'unknown') {
    throw new Error('INVALID_HANDLE');
  }
  return value.toLowerCase();
}

function checkDatabase(db: DatabaseSync) {
  if (db.prepare('PRAGMA application_id').get()?.application_id !== APPLICATION_ID ||
      db.prepare('PRAGMA user_version').get()?.user_version !== VERSION) {
    throw new Error('UNSUPPORTED_DATABASE');
  }
}

/** 対応が未確認のアカウントも含め、固定 ID と現在のハンドルを列挙する。 */
export function listAccounts(db: DatabaseSync) {
  checkDatabase(db);
  return db.prepare('SELECT id, handle FROM accounts LEFT JOIN account_links ON account = id ORDER BY id').all();
}

/** 確認済みの対応だけを引く。ハンドルから固定 ID を推測しない。 */
export function resolveHandle(db: DatabaseSync, handle: string): string | undefined {
  checkDatabase(db);
  const row = db.prepare('SELECT account FROM account_links WHERE handle = ?').get(normalize(handle));
  return row ? String(row.account) : undefined;
}

type Confirmation =
  | { kind: 'register'; handle: string }
  | { kind: 'link'; id: string; expected: string | null; handle: string | null };

/** 所有者が確認した対応を反映する。改名・解除は表示時の対応と一致する場合に限る。 */
export function confirmAccount(db: DatabaseSync, change: Confirmation) {
  const handle = change.handle === null ? null : normalize(change.handle);
  const id = change.kind === 'register' ? randomUUID() : change.id;
  if (!id || id === 'unknown' || id.includes('\0') || Buffer.from(id).toString() !== id) {
    throw new Error('INVALID_ACCOUNT');
  }
  return transaction(db, () => {
    checkDatabase(db);
    if (change.kind === 'register') {
      db.prepare('INSERT INTO accounts VALUES (?)').run(id);
    } else {
      const row = db.prepare('SELECT handle FROM accounts LEFT JOIN account_links ON account = id WHERE id = ?').get(id);
      if (!row) throw new Error('UNKNOWN_ACCOUNT');
      const expected = change.expected === null ? null : normalize(change.expected);
      if (row.handle !== expected) throw new Error('STALE_ACCOUNT_LINK');
    }
    if (handle === null) {
      db.prepare('DELETE FROM account_links WHERE account = ?').run(id);
    } else {
      const owner = resolveHandle(db, handle);
      if (owner !== undefined && owner !== id) throw new Error('HANDLE_IN_USE');
      db.prepare(`
        INSERT INTO account_links(account, handle) VALUES (?, ?)
        ON CONFLICT(account) DO UPDATE SET handle = excluded.handle
      `).run(id, handle);
    }
    return { id, handle };
  });
}
