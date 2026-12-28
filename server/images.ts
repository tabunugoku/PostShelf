import {
  linkSync, lstatSync, mkdirSync, openAsBlob, renameSync, rmSync, statfsSync, unlinkSync, writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { imageKeys, raster, sha256 } from '../src/shared/backup';
import { imageInputs } from './migration';
import { transaction } from './src/transaction.mjs';
import { imageSchema, profileSchema } from './src/imageSchema';
import { randomUUID } from 'node:crypto';

type Incoming = { account: string; key: string; file: string; hash: string };
type Ref = { account: string; tweet: string; key: string };
type Inputs = Awaited<ReturnType<typeof imageInputs>>;
const identity = (account: string, key: string) => JSON.stringify([account, key]);
const info = (path: string) => lstatSync(path, { throwIfNoEntry: false });

function check(value: unknown, message = 'INVALID_IMAGE_INDEX'): asserts value {
  if (!value) throw new Error(message);
}

async function verify(blob: Blob, hash: string) {
  check(/^[a-f0-9]{64}$/.test(hash) && await sha256(await raster(blob)) === hash, 'INVALID_IMAGE');
}

function references({ original, posts }: Inputs) {
  const refs: Ref[] = [];
  const source = new Map<string, string>();
  if (original) {
    const { mapping, backup } = original;
    const ids = new Map(mapping.map(row => [row.handle, row.id]));
    // 原本の画像キーが別アカウントの新しい投稿にも現れても、権限を引き継がせない。
    for (const profile of backup.data.accounts) {
      const account = ids.get(profile.id)!;
      for (const key of imageKeys({ accounts: [profile], bookmarks: [] })) {
        refs.push({ account, tweet: '', key });
        const hash = backup.refs.get(key);
        if (hash) source.set(identity(account, key), hash);
      }
    }
    for (const post of backup.data.bookmarks) {
      for (const key of imageKeys({ accounts: [], bookmarks: [post] })) {
        const hash = backup.refs.get(key);
        if (hash) source.set(identity(ids.get(post.accountId)!, key), hash);
      }
    }
  }
  for (const row of posts) {
    const post = JSON.parse(String(row.data));
    check(post.accountId === row.account && post.tweetId === row.tweet);
    for (const key of imageKeys({ accounts: [], bookmarks: [post] })) {
      refs.push({ account: post.accountId, tweet: post.tweetId, key });
    }
  }
  return { refs, source };
}

type Profile = { account: string; key: string; generation: string };

function previous(path: string, input: Inputs, profiles: Map<string, Profile>) {
  const known = new Map<string, string>();
  if (!info(path)) return known;
  check(info(path)?.isFile());
  // 前回の転送が中断された場合に SQLite がジャーナルを巻き戻せるようにする。
  const db = new DatabaseSync(path);
  try {
    check(db.prepare('PRAGMA integrity_check').get()?.integrity_check === 'ok');
    const meta = db.prepare('SELECT * FROM generation').get();
    check(meta?.server === input.serverId && meta.epoch === input.epoch, 'GENERATION_CHANGED');
    if (db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='profiles'").get()) {
      for (const row of db.prepare('SELECT * FROM profiles').all() as Profile[]) profiles.set(row.account, row);
    }
    for (const row of db.prepare('SELECT account, key, hash FROM refs').iterate()) {
      const id = identity(String(row.account), String(row.key));
      const hash = String(row.hash);
      check(/^[a-f0-9]{64}$/.test(hash) && (!known.has(id) || known.get(id) === hash));
      known.set(id, hash);
    }
    return known;
  } finally {
    db.close();
  }
}

function writeIndex(
  path: string, input: Inputs, rows: (Ref & { hash: string })[], sizes: Map<string, number>,
  originalKeys: Map<string, string>, profiles: Map<string, Profile>,
) {
  writeFileSync(path, '', { flag: 'wx', mode: 0o600 });
  const db = new DatabaseSync(path);
  try {
    transaction(db, () => {
      db.exec(imageSchema);
      db.exec(profileSchema);
      const profile = db.prepare('INSERT INTO profiles VALUES (?, ?, ?)');
      for (const row of profiles.values()) profile.run(row.account, row.key, row.generation);
      if (input.original) {
        // 現在の参照がなくても、同じ画像キーへの別内容の追加で原本と衝突させない。
        db.exec('CREATE TABLE source_keys(identity TEXT PRIMARY KEY, hash TEXT NOT NULL) STRICT');
        const save = db.prepare('INSERT INTO source_keys VALUES (?, ?)');
        for (const [id, hash] of originalKeys) save.run(id, hash);
      }
      db.prepare('INSERT INTO generation VALUES (?, ?)').run(input.serverId, input.epoch);
      const image = db.prepare('INSERT INTO images VALUES (?, ?)');
      for (const [hash, size] of sizes) image.run(hash, size);
      const insert = db.prepare('INSERT INTO refs VALUES (?, ?, ?, ?)');
      for (const { account, tweet, key, hash } of rows) insert.run(account, tweet, key, hash);
    });
  } finally {
    db.close();
  }
}

/** 停止中のライブラリから画像の参照表を再構築し、検証済みの世代だけを公開する。 */
export async function indexImages(dir: string, incoming?: Incoming) {
  check(info(dir)?.isDirectory());
  const work = join(dir, '.image-stage');
  const objects = join(dir, 'images');
  const index = join(dir, 'images.sqlite');
  const staged = join(work, 'index.sqlite');
  const added: string[] = [];
  let locked: Inputs | undefined;
  // 排他に失敗したときは他プロセスの作業領域を片付けない。
  mkdirSync(work, { mode: 0o700 });
  try {
    const input = await imageInputs(dir);
    locked = input;
    const { refs: initial, source } = references(input);
    const originalKeys = new Map(source);
    const profiles = new Map<string, Profile>();
    for (const { account, tweet, key } of initial) {
      if (!tweet) profiles.set(account, { account, key, generation: randomUUID() });
    }
    const known = previous(index, input, profiles);
    const refs = initial.filter(ref => ref.tweet);
    for (const { account, key } of profiles.values()) refs.push({ account, tweet: '', key });
    const blobs = new Map(input.original?.backup.blobs);
    if (incoming) {
      const { account, key, file, hash } = incoming;
      check(refs.some(row => row.account === account && row.key === key), 'UNKNOWN_IMAGE_REFERENCE');
      check(info(file)?.isFile(), 'INVALID_IMAGE');
      const blob = await openAsBlob(file);
      await verify(blob, hash);
      const id = identity(account, key);
      check(!source.has(id) || source.get(id) === hash, 'IMAGE_CONFLICT');
      source.set(id, hash);
      blobs.set(hash, blob);
    }
    const rows = refs.flatMap(ref => {
      const id = identity(ref.account, ref.key);
      const hash = source.get(id) ?? known.get(id);
      check(!known.has(id) || known.get(id) === hash, 'IMAGE_CONFLICT');
      return hash ? [{ ...ref, hash }] : [];
    });
    check(!info(objects) || info(objects)?.isDirectory());
    const sizes = new Map<string, number>();
    const missing = new Map<string, Pick<Blob, 'size' | 'arrayBuffer'>>();
    let bytes = 0;
    for (const { hash } of rows) {
      if (sizes.has(hash)) continue;
      const file = join(objects, hash);
      const stored = info(file);
      if (stored) {
        check(stored.isFile(), 'INVALID_IMAGE');
        await verify(await openAsBlob(file), hash);
        sizes.set(hash, stored.size);
      } else {
        const blob = blobs.get(hash);
        check(blob, 'MISSING_IMAGE');
        missing.set(hash, blob);
        sizes.set(hash, blob.size);
        bytes += blob.size;
      }
    }
    const { bavail, bsize } = statfsSync(dir, { bigint: true });
    const reserve = rows.reduce((sum, row) => sum + 512 + 3 * Buffer.byteLength(row.key), 1024 * 1024);
    check(bavail * bsize >= BigInt(bytes + reserve) + BigInt(missing.size) * bsize, 'INSUFFICIENT_SPACE');
    writeIndex(staged, input, rows, sizes, originalKeys, profiles);
    for (const [hash, blob] of missing) {
      const path = join(work, hash);
      writeFileSync(path, new Uint8Array(await blob.arrayBuffer()), { flag: 'wx', mode: 0o600, flush: true });
      await verify(await openAsBlob(path), hash);
    }
    if (!info(objects)) mkdirSync(objects, { mode: 0o700 });
    // 実体の公開後に索引を差し替える。既存の共有ファイルには書き込まない。
    for (const hash of missing.keys()) {
      const file = join(objects, hash);
      linkSync(join(work, hash), file);
      added.push(file);
    }
    renameSync(staged, index);
    return { references: rows.length, images: sizes.size, missing: refs.length - rows.length, addedBytes: bytes };
  } catch (error) {
    for (const file of added) unlinkSync(file);
    throw error;
  } finally {
    locked?.close();
    rmSync(work, { recursive: true, force: true });
  }
}
