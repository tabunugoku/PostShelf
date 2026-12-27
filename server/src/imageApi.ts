import { createHash, randomUUID } from 'node:crypto';
import {
  closeSync, linkSync, lstatSync, mkdirSync, openSync, readFileSync, readSync, statfsSync, unlinkSync, writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { isTwimgUrl, rasterType, visitPostImages, withImageSize } from '../../src/shared/media.ts';
import type { Devices } from './devices';
import { imageSchema, profileSchema } from './imageSchema.ts';
import type { SqliteLibrary } from './sqlite';
import { transaction } from './transaction.mjs';

type Fields = Record<string, unknown>;
type Target = { account: string; tweet: string; key: string; server: string; epoch: string; owner: string };
type Transfer = { id: string; hash: string; bytes: number; done: number };
const chunk = 128 * 1024;
const lifetime = 15 * 60 * 1000;
const mib = 1024 * 1024;
const digest = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');
const validHash = (hash: unknown): hash is string => typeof hash === 'string' && /^[a-f0-9]{64}$/.test(hash);
const info = (path: string) => lstatSync(path, { throwIfNoEntry: false });

function requireImage(ok: unknown, status = 400): asserts ok {
  if (!ok) throw new Error(String(status));
}

function migrated(dir: string) {
  return ['source.postshelf', 'mapping.json', 'pending.sqlite'].some(name => info(join(dir, name)));
}

/** 原本のある環境では、CLI で作った同じ世代の索引を確認してから対応版を宣言する。 */
export function imageReady(path: string, server: unknown, epoch: unknown) {
  const dir = dirname(path);
  if (!migrated(dir)) return true;
  const file = join(dir, 'images.sqlite');
  if (!info(file)?.isFile()) return false;
  try {
    // 参照だけでも、強制終了後は SQLite による巻き戻しが必要になる。
    const db = new DatabaseSync(file);
    try {
      const meta = db.prepare('SELECT * FROM generation').get();
      return !!meta && meta.server === server && meta.epoch === epoch &&
        !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='source_keys'").get();
    } finally {
      db.close();
    }
  } catch {
    return false;
  }
}

function openIndex(dir: string, target: Target) {
  const file = join(dir, 'images.sqlite');
  if (migrated(dir)) requireImage(imageReady(join(dir, 'library.sqlite'), target.server, target.epoch), 409);
  if (!info(file)) writeFileSync(file, '', { flag: 'wx', mode: 0o600 });
  requireImage(info(file)?.isFile(), 409);
  const db = new DatabaseSync(file, { enableForeignKeyConstraints: true });
  try {
    transaction(db, () => {
      if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table'").get()) {
        db.exec(imageSchema);
        db.prepare('INSERT INTO generation VALUES (?, ?)').run(target.server, target.epoch);
      }
      const meta = db.prepare('SELECT * FROM generation').get();
      requireImage(meta?.server === target.server && meta.epoch === target.epoch, 409);
      db.exec(`
        CREATE INDEX IF NOT EXISTS image_keys ON refs(account, key);
        CREATE TABLE IF NOT EXISTS transfers(
          id TEXT PRIMARY KEY, owner TEXT, hash TEXT, bytes INTEGER, expires INTEGER, done INTEGER DEFAULT 0
        ) STRICT;
        CREATE TABLE IF NOT EXISTS parts(
          id TEXT REFERENCES transfers(id) ON DELETE CASCADE, part INTEGER, data BLOB, PRIMARY KEY(id, part)
        ) STRICT;
      `);
      if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='profiles'").get()) {
        db.exec(profileSchema);
        db.exec(`INSERT INTO profiles
          SELECT account, key, lower(hex(randomblob(16))) FROM refs WHERE tweet = ''`);
      }
      db.prepare('DELETE FROM transfers WHERE expires <= ?').run(Date.now());
    });
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

function publish(dir: string, db: DatabaseSync, target: Target, transfer: Transfer) {
  const { id, hash, bytes } = transfer;
  const blocks = db.prepare('SELECT data FROM parts WHERE id = ? ORDER BY part').all(id);
  requireImage(blocks.length === Math.ceil(bytes / chunk), 409);
  const data = Buffer.concat(blocks.map(row => row.data as Uint8Array));
  if (data.length !== bytes || digest(data) !== hash || !rasterType(data)) {
    // 壊れた区間を次の開始で再利用させない。削除を確定した後に HTTP エラーにする。
    db.prepare('DELETE FROM transfers WHERE id = ?').run(id);
    return false;
  }
  const file = join(dir, hash);
  if (!info(file)) {
    // 索引の確定前に、完成した実体だけを上書きなしで公開する。
    const tmp = join(dir, randomUUID() + '.tmp');
    try {
      writeFileSync(tmp, data, { mode: 0o600, flag: 'wx', flush: true });
      linkSync(tmp, file);
    } finally {
      if (info(tmp)) unlinkSync(tmp);
    }
  }
  requireImage(info(file)?.isFile() && info(file)?.size === bytes && digest(readFileSync(file)) === hash, 409);
  db.prepare('INSERT OR IGNORE INTO images VALUES (?, ?)').run(hash, bytes);
  db.prepare('INSERT OR IGNORE INTO refs VALUES (?, ?, ?, ?)').run(target.account, target.tweet, target.key, hash);
  db.prepare('DELETE FROM parts WHERE id = ?').run(id);
  db.prepare('UPDATE transfers SET done = 1 WHERE id = ?').run(id);
  return true;
}

function readPart(dir: string, hash: string, part: number, bytes: number, length: number) {
  const file = join(dir, hash);
  requireImage(info(file)?.isFile() && info(file)?.size === bytes, 409);
  const fd = openSync(file, 'r');
  try {
    const data = Buffer.alloc(length);
    requireImage(readSync(fd, data, 0, length, part * chunk) === length, 409);
    return { data: data.toString('base64'), digest: digest(data) };
  } finally {
    closeSync(fd);
  }
}

function transferImage(db: DatabaseSync, root: string, target: Target, fields: Fields, device: string) {
  const { account, key, owner } = target;
  const { action, part, upload } = fields;
  const dir = join(root, 'images');
  requireImage(!info(dir) || info(dir)?.isDirectory(), 409);
  const known = db.prepare('SELECT hash, bytes FROM refs JOIN images USING(hash) WHERE account = ? AND key = ?')
    .get(account, key);
  if (action === 'lookup' && !upload) return { available: !!known };
  if (!upload) requireImage(known, 404);
  const hash = upload ? fields.hash : known!.hash;
  const bytes = upload ? fields.bytes : known!.bytes;
  requireImage(validHash(hash) && typeof bytes === 'number' && Number.isSafeInteger(bytes) && bytes > 0 && bytes <= 32 * mib);
  requireImage(!known || (known.hash === hash && known.bytes === bytes), 409);
  if (upload && migrated(root)) {
    const original = db.prepare('SELECT hash FROM source_keys WHERE identity = ?').get(JSON.stringify([account, key]));
    requireImage(!original || original.hash === hash, 409);
  }
  const expiry = Date.now() + lifetime;
  if (action === 'start') {
    // 同じ端末の同じ投稿が更新済みなら、旧版の予約を引き継がない。
    db.prepare(`
      DELETE FROM transfers WHERE json_extract(owner,'$[0]') = ? AND json_extract(owner,'$[1]') = ?
        AND json_extract(owner,'$[4]') = ? AND
        (json_extract(owner,'$[6]') <> ? OR json_extract(owner,'$[7]') <> ?)
    `).run(device, account, target.tweet, String(fields.generation), Number(fields.revision));
    const current = db.prepare('SELECT id FROM transfers WHERE owner = ? AND hash = ? AND bytes = ?')
      .get(owner, hash, bytes);
    if (current) return { id: current.id, bytes, hash, chunk };
    const reservations = db.prepare(`
      SELECT count(*) FILTER (WHERE json_extract(owner,'$[0]') = ?) AS n,
        count(*) AS active, coalesce(sum(bytes),0) AS total FROM transfers WHERE done = 0
    `).get(device)!;
    requireImage(Number(reservations.n) < 2 && Number(reservations.active) < 128 &&
      Number(reservations.total) + bytes <= 256 * mib, 429);
    if (upload) {
      const { bavail, bsize } = statfsSync(root, { bigint: true });
      requireImage(bavail * bsize >= BigInt(4 * (Number(reservations.total) + bytes) + mib), 507);
    }
    const id = randomUUID();
    db.prepare('INSERT INTO transfers(id,owner,hash,bytes,expires) VALUES (?,?,?,?,?)')
      .run(id, owner, hash, bytes, expiry);
    return { id, bytes, hash, chunk };
  }
  const id = fields.id;
  requireImage(typeof id === 'string' && id.length === 36);
  const transfer = db.prepare('SELECT * FROM transfers WHERE id = ? AND owner = ?').get(id, owner) as Transfer | undefined;
  requireImage(transfer && transfer.hash === hash && transfer.bytes === bytes, 409);
  if (!transfer.done) db.prepare('UPDATE transfers SET expires = ? WHERE id = ?').run(expiry, id);
  if (action === 'status') {
    return { done: !!transfer.done, parts: db.prepare('SELECT part FROM parts WHERE id = ?').all(id).map(r => r.part) };
  }
  if (action === 'finish') {
    if (!transfer.done) {
      if (upload) {
        if (!info(dir)) mkdirSync(dir, { mode: 0o700 });
        if (!publish(dir, db, target, transfer)) return null;
      } else {
        db.prepare('UPDATE transfers SET done = 1 WHERE id = ?').run(id);
      }
    }
    return { done: true };
  }
  requireImage(action === 'part' && typeof part === 'number' && Number.isSafeInteger(part) &&
    part >= 0 && part < Math.ceil(bytes / chunk));
  const length = Math.min(chunk, bytes - part * chunk);
  if (!upload) return readPart(dir, hash, part, bytes, length);
  requireImage(!transfer.done, 409);
  requireImage(typeof fields.data === 'string');
  const data = Buffer.from(fields.data, 'base64');
  requireImage(data.length === length && data.toString('base64') === fields.data && digest(data) === fields.digest);
  const old = db.prepare('SELECT data FROM parts WHERE id = ? AND part = ?').get(id, part);
  if (old) requireImage(data.equals(old.data as Uint8Array), 409);
  else db.prepare('INSERT INTO parts VALUES (?, ?, ?)').run(id, part, data);
  return { part };
}

/** 登録・投稿・索引の順で排他し、画像の送受信ごとに現在の参照を再検査する。 */
export function imageRequest(
  library: SqliteLibrary, devices: Devices, credential: string, endpoint: string, origin: string, fields: Fields,
) {
  return devices.browser(credential, endpoint, origin, fields.account, 'image', 'read', grant => {
    try {
      const { serverId: server, epoch, tweet, key, generation, revision, upload, imageApi } = fields;
      const { account, handle, id } = grant;
      requireImage(imageApi === 1 && typeof server === 'string' && typeof epoch === 'string');
      if (fields.action === 'profile') {
        const change = Object.hasOwn(fields, 'key');
        requireImage(Object.keys(fields).length === (change ? 6 : 5));
        if (change) {
          requireImage(grant.scopes.split(',').includes('save'), 403);
          requireImage(typeof key === 'string' && key.length <= 4096 &&
            /^https:\/\/pbs\.twimg\.com\/profile_images\/[\w./-]+$/.test(key) && !key.includes('..'));
        }
        const body = library.withImagePost(account, handle, '', server, epoch, path => {
          const db = openIndex(dirname(path), { account, tweet: '', key: '', server, epoch, owner: '' });
          try {
            return transaction(db, () => {
              const read = db.prepare('SELECT key,generation FROM profiles WHERE account = ?');
              const prior = read.get(account);
              if (!change || prior?.key === key) return { profile: prior ?? null };
              db.prepare("DELETE FROM refs WHERE account = ? AND tweet = ''").run(account);
              db.prepare('INSERT OR REPLACE INTO profiles VALUES (?,?,?)').run(account, String(key), randomUUID());
              return { profile: read.get(account) };
            });
          } finally {
            db.close();
          }
        });
        return { status: 200, body };
      }
      requireImage(typeof upload === 'boolean' && typeof tweet === 'string' && /^[0-9]{0,32}$/.test(tweet) &&
        typeof key === 'string' && key.length <= 4096 && isTwimgUrl(key));
      const keys = ['imageApi', 'account', 'serverId', 'epoch', 'tweet', 'key', 'generation', 'revision', 'upload', 'action'];
      if (upload) keys.push('bytes', 'hash');
      if (fields.action !== 'start' && fields.action !== 'lookup') keys.push('id');
      if (fields.action === 'part') {
        keys.push('part');
        if (upload) keys.push('digest', 'data');
      }
      requireImage(Object.keys(fields).length === keys.length && keys.every(k => Object.hasOwn(fields, k)));
      requireImage((!upload && fields.action !== 'lookup') || grant.scopes.split(',').includes('save'), 403);
      const owner = JSON.stringify([id, account, server, epoch, tweet, key, generation, revision, upload]);
      // 取消は画像を返さない。削除後でも同じ登録・同じ転送の未確定分だけ解放できる。
      const cancel = fields.action === 'cancel';
      const body = library.withImagePost(account, handle, cancel ? '' : tweet, server, epoch, (path, post, version) => {
        if (post) {
          requireImage(version && version.generation === generation && version.revision === revision, 409);
          let found = false;
          visitPostImages(post, url => {
            if (withImageSize(url, 'large') === key) found = true;
          });
          requireImage(found, 403);
        }
        const target = { account, tweet, key, server, epoch, owner };
        const db = openIndex(dirname(path), target);
        try {
          return transaction(db, () => {
            if (cancel) {
              requireImage(typeof fields.id === 'string' && fields.id.length === 36);
              const result = db.prepare('DELETE FROM transfers WHERE id = ? AND owner = ? AND done = 0')
                .run(fields.id, owner);
              requireImage(result.changes === 1, 409);
              return { cancelled: true };
            }
            if (!tweet) {
              const profile = db.prepare('SELECT key,generation FROM profiles WHERE account = ?').get(account);
              requireImage(profile?.key === key && profile.generation === generation && revision === 1, 409);
            }
            return transferImage(db, dirname(path), target, fields, id);
          });
        } finally {
          db.close();
        }
      });
      return body === null ? { status: 400 } : { status: 200, body };
    } catch (error) {
      const code = error instanceof Error ? error.message : '';
      if (code === 'STALE_IMAGE') return { status: 409 };
      return { status: ['400', '403', '404', '409', '429', '507'].includes(code) ? Number(code) : 500 };
    }
  });
}
