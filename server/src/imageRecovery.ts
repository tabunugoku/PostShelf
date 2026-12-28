import { createHash } from 'node:crypto';
import { lstatSync, mkdirSync, readFileSync, statfsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { isTwimgUrl, rasterType, visitPostImages, withImageSize } from '../../src/shared/media.ts';
import { imageSchema, profileSchema } from './imageSchema.ts';
import { transaction } from './transaction.mjs';

type Profile = { account: string; key: string; generation: string };
type Link = { account: string; key: string; hash: string; bytes: number };
export type Catalog = { server: string; epoch: string; profiles: Profile[]; links: Link[] };
type Reference = Link & { tweet: string };
const identity = (account: string, key: string) => JSON.stringify([account, key]);
const info = (path: string) => lstatSync(path, { throwIfNoEntry: false });
const digest = (data: Uint8Array) => createHash('sha256').update(data).digest('hex');
const catalogName = 'images.json';

function check(ok: unknown, message = 'INVALID_IMAGE_INDEX'): asserts ok {
  if (!ok) throw new Error(message);
}

// 同じキーを別の投稿でも参照する場合を含め、配信 API と同じ固定 ID とキーの組で照合する。
export function references(db: DatabaseSync, catalog: Catalog) {
  const meta = db.prepare('SELECT server_id, epoch FROM metadata').get()!;
  check(catalog.server === meta.server_id && catalog.epoch === meta.epoch, 'GENERATION_CHANGED');
  const accounts = new Set(db.prepare('SELECT id FROM accounts').all().map(row => row.id));
  const profiles = new Set<string>();
  const result: Reference[] = [];
  const missing = new Set<string>();
  const links = new Map<string, Link>();
  for (const link of catalog.links) {
    const { key, hash, bytes, account } = link;
    check(typeof key === 'string' && typeof hash === 'string' && /^[a-f0-9]{64}$/.test(hash));
    check(typeof account === 'string' && Number.isSafeInteger(bytes) && bytes > 0 && bytes <= 32 * 1024 * 1024);
    const id = identity(account, key);
    const old = links.get(id);
    check(!old || old.hash === hash && old.bytes === bytes);
    links.set(id, link);
  }
  function add(account: string, tweet: string, key: string) {
    const link = links.get(identity(account, key));
    if (link) result.push({ ...link, tweet });
    else missing.add(identity(account, key));
  }
  for (const { account, key, generation } of catalog.profiles) {
    check(accounts.has(account) && !profiles.has(account) && typeof key === 'string' && isTwimgUrl(key));
    check(typeof generation === 'string' && generation.length > 0);
    profiles.add(account);
    add(account, '', key);
  }
  for (const row of db.prepare('SELECT account,tweet,data FROM posts').iterate()) {
    const post = JSON.parse(String(row.data));
    check(post.accountId === row.account && post.tweetId === row.tweet);
    const keys = new Set<string>();
    visitPostImages(post, url => keys.add(withImageSize(url, 'large')));
    for (const key of keys) add(post.accountId, post.tweetId, key);
  }
  return { rows: result, missing: missing.size };
}

/** ライブラリの書き込みを止めている間に、転送や登録の情報を含まない対応表を確定する。 */
export function captureCatalog(root: string): Catalog | undefined {
  const file = join(root, 'images.sqlite');
  const migrated = ['source.postshelf', 'pending.sqlite', 'mapping.json'].some(name => info(join(root, name)));
  if (!info(file)) {
    check(!migrated && !info(join(root, 'images')), 'IMAGE_INDEX_REQUIRED');
    return;
  }
  check(info(file)?.isFile());
  // 転送中に停止した場合は SQLite が未確定分を巻き戻してから読む。
  const index = new DatabaseSync(file);
  try {
    index.exec('PRAGMA trusted_schema = OFF; BEGIN');
    check(index.prepare('PRAGMA integrity_check(1)').get()?.integrity_check === 'ok');
    check(!index.prepare('PRAGMA foreign_key_check').get());
    const has = (table: string) => index.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?").get(table);
    check(!migrated || has('source_keys'), 'IMAGE_INDEX_REQUIRED');
    const generations = index.prepare('SELECT server,epoch FROM generation LIMIT 2').all();
    check(generations.length === 1);
    const { server, epoch } = generations[0];
    check(typeof server === 'string' && typeof epoch === 'string');
    const profiles = index.prepare(has('profiles') ? 'SELECT account,key,generation FROM profiles' :
      "SELECT account,key,lower(hex(randomblob(16))) AS generation FROM refs WHERE tweet=''").all() as Profile[];
    const links = index.prepare('SELECT DISTINCT account,key,hash,bytes FROM refs LEFT JOIN images USING(hash)')
      .all() as Link[];
    return { server, epoch, profiles, links };
  } finally {
    index.close();
  }
}

/** ロック解放後に複製から参照を集計し、対応表を現存する参照に絞る。 */
export function selectLive(db: DatabaseSync, catalog: Catalog) {
  const { rows, missing } = references(db, catalog);
  const live = new Set(rows.map(row => identity(row.account, row.key)));
  catalog.links = catalog.links.filter(row => live.has(identity(row.account, row.key)));
  return { images: new Set(catalog.links.map(row => row.hash)).size, missing };
}

function copyObjects(root: string, dir: string, links: Link[], extraBytes: number) {
  const files = new Map<string, number>();
  for (const { hash, bytes } of links) {
    check(!files.has(hash) || files.get(hash) === bytes);
    files.set(hash, bytes);
  }
  const source = join(root, 'images');
  if (files.size) check(info(source)?.isDirectory(), 'MISSING_IMAGE');
  const { bavail, bsize } = statfsSync(dir, { bigint: true });
  let required = 1048576n + BigInt(extraBytes);
  for (const bytes of files.values()) required += BigInt(bytes) + bsize;
  check(bavail * bsize >= required, 'INSUFFICIENT_SPACE');
  const dest = join(dir, 'images');
  mkdirSync(dest, { mode: 0o700 });
  const failures: string[] = [];
  for (const [hash, bytes] of files) {
    const path = join(source, hash);
    const file = info(path);
    if (!file?.isFile() || file.size !== bytes) {
      failures.push('MISSING_IMAGE: ' + hash);
      continue;
    }
    const data = readFileSync(path);
    if (data.length !== bytes || digest(data) !== hash || !rasterType(data)) {
      failures.push('INVALID_IMAGE: ' + hash);
      continue;
    }
    if (!failures.length) writeFileSync(join(dest, hash), data, { flag: 'wx', mode: 0o600, flush: true });
  }
  if (failures.length) throw new Error(failures.join('\n'));
}

/** 実体は内容ごとに一度だけ独立したファイルにコピーする。 */
export function saveCatalog(root: string, dir: string, catalog: Catalog) {
  const data = Buffer.from(JSON.stringify(catalog));
  check(data.length <= 128 * 1024 * 1024, 'IMAGE_INDEX_TOO_LARGE');
  copyObjects(root, dir, catalog.links, data.length);
  writeFileSync(join(dir, catalogName), data, { mode: 0o600, flag: 'wx', flush: true });
  return digest(data);
}

/** 元世代と参照の対応を検査し、新世代の確定済みの表だけを作る。 */
export function restoreCatalog(
  root: string, dir: string, db: DatabaseSync, expected: string, epoch: string,
  transform?: (catalog: Catalog) => void,
) {
  const file = join(root, catalogName);
  const entry = info(file);
  check(entry?.isFile() && entry.size <= 128 * 1024 * 1024);
  const data = readFileSync(file);
  check(digest(data) === expected, 'CHECKSUM_MISMATCH');
  const catalog: Catalog = JSON.parse(data.toString('utf8'));
  check(Array.isArray(catalog.links) && Array.isArray(catalog.profiles));
  let { rows } = references(db, catalog);
  check(new Set(rows.map(row => identity(row.account, row.key))).size === catalog.links.length);
  if (transform) {
    transform(catalog);
    rows = references(db, catalog).rows;
  }
  const estimate = rows.reduce((total, row) => total + 512 + 3 * Buffer.byteLength(row.key), data.length);
  copyObjects(root, dir, catalog.links, estimate);
  const path = join(dir, 'images.sqlite');
  writeFileSync(path, '', { mode: 0o600, flag: 'wx' });
  const index = new DatabaseSync(path);
  try {
    transaction(index, () => {
      index.exec(imageSchema + profileSchema);
      index.prepare('INSERT INTO generation VALUES (?,?)').run(catalog.server, epoch);
      const profile = index.prepare('INSERT INTO profiles VALUES (?,?,?)');
      for (const row of catalog.profiles) profile.run(row.account, row.key, row.generation);
      const image = index.prepare('INSERT OR IGNORE INTO images VALUES (?,?)');
      const ref = index.prepare('INSERT INTO refs VALUES (?,?,?,?)');
      for (const row of rows) {
        image.run(row.hash, row.bytes);
        ref.run(row.account, row.tweet, row.key, row.hash);
      }
    });
  } finally {
    index.close();
  }
}
