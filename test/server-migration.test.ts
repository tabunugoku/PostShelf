import { execFileSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { confirmAccount } from '../server/src/accounts';
import { existsSync, mkdirSync, mkdtempSync, openAsBlob, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeEach, expect, it } from 'vitest';
import { activate, exportGeneration, preview, stage } from '../server/migration';
import { SqliteLibrary } from '../server/src/sqlite';
import { inspectBackup, sha256 } from '../src/shared/backup';
import { PortableZip } from '../src/shared/portableZip';
import { imageKey } from '../src/shared/restoredImages';

let parent: string;
let file: string;
const media = 'https://pbs.twimg.com/media/example.jpg';
const quotedMedia = 'https://pbs.twimg.com/media/sample_quote.jpg';
const image = new Blob([Buffer.from('R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==', 'base64')]);
const json = (value: unknown) => new Blob([JSON.stringify(value)]);

beforeEach(({ onTestFinished }) => {
  const root = mkdtempSync(join(tmpdir(), 'postshelf-trial-'));
  parent = root;
  file = join(parent, 'input.postshelf');
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
});

async function fixture(mode = '') {
  const ids = ['sample_a', 'sample_b'];
  const accountId = ids[0];
  const folders = ['a', 'b', 'c'].map((id, order) => ({
    id, accountId, name: id, order, icon: 'ti-star', parentId: ['a', 'b'][order - 1],
  }));
  const quote = { author: '見本', handle: '@sample_quote', text: '引用', media: [] as string[] };
  const snapshot = { ...quote, quote, media: [media], url: 'https://x.com/sample_quote/status/10' };
  const bookmarks = [...ids, 'unknown'].map((owner, i) => ({
    tweetId: '10', accountId: owner, snapshot, savedAt: 100 + i, archived: i > 0,
    folderIds: i > 0 ? [] : mode === 'orphan' ? ['c'] : ['a', 'b', 'c'],
  }));
  if (mode === 'sharedHash') {
    // 別アカウントのアーカイブ済み投稿だけが引用画像を参照する。
    bookmarks[1].snapshot = { ...snapshot, media: [], quote: { ...quote, media: [quotedMedia] } };
    bookmarks[2].snapshot = { ...snapshot, media: [] };
  }
  if (mode === 'avatarOnly') {
    for (const row of bookmarks) row.snapshot = { ...snapshot, media: [] };
  }
  const accounts = (mode === 'noAccount' ? [] : ids).map(id => ({
    id, handle: id, lastSeenAt: 1,
    ...(mode === 'avatarOnly' && id === 'sample_b' ? { avatar: media } : {}),
  }));
  const posts = json({
    app: 'PostShelf', version: 2, exportedAt: 1, folders, bookmarks,
    accounts,
  });
  const settings = json({ language: 'ja' });
  const hash = mode === 'hash' ? '0'.repeat(64) : await sha256(image);
  const blobs: Blob[] = [];
  const zip = new PortableZip(async chunk => { blobs.push(chunk); });
  await zip.add('bookmarks.json', posts);
  await zip.add('settings.json', settings);
  if (mode !== 'missing') await zip.add('images/' + hash, image);
  const images = mode === 'missing' ? [] : [[imageKey(media), hash]];
  if (mode === 'sharedHash') images.push([imageKey(quotedMedia), hash]);
  await zip.add('manifest.json', json({
    app: 'PostShelf', version: 1, bookmarks: await sha256(posts), settings: await sha256(settings),
    images, failed: 0,
  }));
  await zip.finish();
  writeFileSync(file, new Uint8Array(await new Blob(blobs).arrayBuffer()));
}

it('init した DB から現在のハンドルと保存内容を出力し、固定 ID は移送しない', async () => {
  parent = join(parent, 'server');
  execFileSync(process.execPath, ['server/cli.mjs', 'init', parent]);
  const path = join(parent, 'library.sqlite');
  const db = new DatabaseSync(path);
  let id: string;
  try {
    id = confirmAccount(db, { kind: 'register', handle: 'sample_old' }).id;
    confirmAccount(db, { kind: 'link', id, expected: 'sample_old', handle: 'sample_new' });
    confirmAccount(db, { kind: 'register', handle: 'sample_empty' });
  } finally {
    db.close();
  }
  const library = new SqliteLibrary(path);
  try {
    const account = library.account(id);
    const folder = await account.createFolder({ name: '星図' });
    await account.save({
      tweetId: '10', folderIds: [folder.id],
      snapshot: {
        author: '見本', handle: '@sample_star', text: '観測', media: [media], url: 'https://x.com/sample_star/status/10',
      },
    });
  } finally {
    library.close();
  }
  await expect(exportGeneration(parent, file)).rejects.toMatchObject({ code: 'ENOENT' });
  expect(existsSync(file)).toBe(false);
  await exportGeneration(parent, file, 'export-db');
  const { data, missing } = await inspectBackup(await openAsBlob(file));
  expect(data.accounts.map(a => a.id)).toEqual(['sample_new', 'sample_empty']);
  expect(data.folders).toMatchObject([{ accountId: 'sample_new', name: '星図' }]);
  expect(data.bookmarks).toMatchObject([{ accountId: 'sample_new', folderIds: [data.folders[0].id] }]);
  expect(JSON.stringify(data)).not.toContain(id);
  expect(missing).toBe(1);
  await expect(exportGeneration(parent, file, 'export-db')).rejects.toThrow('OUTPUT_EXISTS');
});

it('DB 単体の出力を保存先の直下や配下に作らない', async () => {
  new SqliteLibrary(join(parent, 'library.sqlite')).close();
  mkdirSync(join(parent, 'nested'));
  for (const target of [join(parent, 'source.postshelf'), join(parent, 'nested', 'copy.postshelf')]) {
    await expect(exportGeneration(parent, target, 'export-db')).rejects.toThrow('OUTPUT_INSIDE_SERVER');
    expect(existsSync(target)).toBe(false);
  }
});

it.each(['source.postshelf', 'mapping.json', 'pending.sqlite'])('移行中の %s が残る場合は DB 単体で出力しない', async name => {
  new SqliteLibrary(join(parent, 'library.sqlite')).close();
  writeFileSync(join(parent, name), 'broken');
  await expect(exportGeneration(parent, file, 'export-db')).rejects.toThrow('MIGRATION_FILES_PRESENT');
  expect(existsSync(file)).toBe(false);
});

it('未割当の固定 ID が複数あるときは旧版の未設定に統合しない', async () => {
  const path = join(parent, 'library.sqlite');
  new SqliteLibrary(path).close();
  const db = new DatabaseSync(path);
  try {
    db.exec("INSERT INTO accounts VALUES ('first'), ('second')");
  } finally {
    db.close();
  }
  await expect(exportGeneration(parent, file, 'export-db')).rejects.toThrow('AMBIGUOUS_ACCOUNT');
  expect(existsSync(file)).toBe(false);
});

it('確認後に有効化し、追加したフォルダと全アカウントの画像・引用・所属を再出力する', async () => {
  await fixture();
  const before = await inspectBackup(await openAsBlob(file));
  const { dir, mapping, confirmation, verified } = await stage(file, parent);
  expect(verified[0]).toMatchObject({ posts: 1, quotes: 1, memberships: 3 });
  expect(verified[2]).toMatchObject({ handle: 'unknown', archived: 1 });
  expect(existsSync(join(dir, 'library.sqlite'))).toBe(false);
  await expect(activate(dir, 'wrong')).rejects.toThrow('CONFIRMATION_MISMATCH');
  expect(await activate(dir, confirmation)).toEqual(verified);
  const db = new SqliteLibrary(join(dir, 'library.sqlite'));
  try {
    await db.account(mapping[0].id).createFolder({ name: '追加' });
  } finally {
    db.close();
  }
  const output = join(parent, 'output.postshelf');
  await exportGeneration(dir, output);
  const after = await inspectBackup(await openAsBlob(output));
  expect(after.data.bookmarks).toEqual(before.data.bookmarks);
  expect(after.data.folders.at(-1)?.name).toBe('追加');
  expect(after.refs).toEqual(before.refs);
  expect(after.prefs).toEqual(before.prefs);
  expect(await sha256([...after.blobs.values()][0])).toBe(await sha256(image));
  await expect(exportGeneration(dir, output)).rejects.toThrow();
});

it.each([
  { mode: 'sharedHash', retained: quotedMedia, name: '別キーで同じ実体を参照するアーカイブ済みの引用' },
  { mode: 'sharedKey', retained: media, name: '別アカウントと未割当の同じ画像キー' },
  { mode: 'avatarOnly', retained: media, name: 'アカウントのアイコンだけが参照する画像' },
])('削除後も再出力で画像を保つ（$name）', async ({ mode, retained }) => {
  await fixture(mode);
  const { dir, mapping, confirmation } = await stage(file, parent);
  await activate(dir, confirmation);
  const db = new SqliteLibrary(join(dir, 'library.sqlite'));
  try {
    const { id, handle } = mapping[0];
    const base = db.detail(id, handle, '10').version!;
    db.apply(id, 'delete-10', { kind: 'delete', input: { tweetId: '10' }, base });
  } finally {
    db.close();
  }
  const output = join(parent, 'shared.postshelf');
  await exportGeneration(dir, output);
  const { refs, blobs } = await inspectBackup(await openAsBlob(output));
  const hash = await sha256(image);
  expect([...refs]).toEqual([[imageKey(retained), hash]]);
  expect(await sha256(blobs.get(hash)!)).toBe(hash);
});

it('未収録画像を破損と区別する', async () => {
  await fixture('missing');
  expect(await preview(file, parent)).toMatchObject({ images: 0, missing: 1 });
});

it.each(['orphan', 'hash'])('所属または画像の不整合を拒否する %s', async mode => {
  await fixture(mode);
  await expect(stage(file, parent)).rejects.toThrow();
});

it('確認後に差し替えられた世代を有効化しない', async () => {
  await fixture();
  const original = readFileSync(file);
  const { dir, confirmation } = await stage(file, parent);
  writeFileSync(join(dir, 'source.postshelf'), 'broken');
  await expect(activate(dir, confirmation)).rejects.toThrow('ARCHIVE_CHANGED');
  expect(existsSync(join(dir, 'library.sqlite'))).toBe(false);
  expect(readFileSync(file)).toEqual(original);
});

it('未確定の SQLite ジャーナルが残っている世代は有効化しない', async () => {
  await fixture();
  const { dir, confirmation } = await stage(file, parent);
  writeFileSync(join(dir, 'pending.sqlite-wal'), 'broken');
  await expect(activate(dir, confirmation)).rejects.toThrow('DATABASE_BUSY');
  expect(existsSync(join(dir, 'library.sqlite'))).toBe(false);
});

it('移行後の画像原本を紛失した場合に不完全なバックアップを作らない', async () => {
  await fixture();
  const { dir, confirmation } = await stage(file, parent);
  await activate(dir, confirmation);
  const output = join(parent, 'output.postshelf');
  writeFileSync(join(dir, 'source.postshelf'), 'broken');
  await expect(exportGeneration(dir, output)).rejects.toThrow('ARCHIVE_CHANGED');
  expect(existsSync(output)).toBe(false);
});

it('別の世代にすり替えられた DB の書き出しを拒否する', async () => {
  await fixture();
  const first = await stage(file, parent);
  const second = await stage(file, parent);
  await activate(first.dir, first.confirmation);
  const other = readFileSync(join(second.dir, 'pending.sqlite'));
  writeFileSync(join(first.dir, 'library.sqlite'), other);
  await expect(exportGeneration(first.dir, join(parent, 'output.postshelf'))).rejects.toThrow();
});

it('アカウント情報が未記録でもポストの所有者を区別して移行できる', async () => {
  await fixture('noAccount');
  const { dir, mapping, confirmation } = await stage(file, parent);
  expect(mapping.map(row => row.handle)).toEqual(['sample_a', 'sample_b', 'unknown']);
  await activate(dir, confirmation);
});

it('改名後の固定 ID を維持し、新規アカウントと未割当へのリンクを再出力する', async () => {
  await fixture();
  const { dir, mapping, confirmation } = await stage(file, parent);
  await activate(dir, confirmation);
  const db = new DatabaseSync(join(dir, 'library.sqlite'));
  try {
    confirmAccount(db, { kind: 'link', id: mapping[0].id, expected: 'sample_a', handle: 'sample_renamed' });
    confirmAccount(db, { kind: 'link', id: mapping[2].id, expected: null, handle: 'sample_link' });
    confirmAccount(db, { kind: 'register', handle: 'sample_new' });
  } finally {
    db.close();
  }
  const output = join(parent, 'changed.postshelf');
  await exportGeneration(dir, output);
  const { data } = await inspectBackup(await openAsBlob(output));
  expect(data.accounts.map(a => a.id)).toEqual(['sample_renamed', 'sample_b', 'sample_link', 'sample_new']);
  expect(data.bookmarks.map(b => b.accountId)).toEqual(['sample_renamed', 'sample_b', 'sample_link']);
  expect(data.folders.every(f => f.accountId === 'sample_renamed')).toBe(true);
});
