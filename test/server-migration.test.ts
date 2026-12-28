import { execFileSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { confirmAccount } from '../server/src/accounts';
import { existsSync, mkdirSync, mkdtempSync, openAsBlob, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { readdirSync } from 'node:fs';
import { maintain } from '../server/src/maintenance';
import { copyDatabase, protectImages } from '../server/src/recovery';
import { schedule } from '../server/src/schedule';
import { beforeEach, expect, it, vi } from 'vitest';
import { indexImages } from '../server/images';
import { imageReady, imageRequest } from '../server/src/imageApi';
import { Devices } from '../server/src/devices';
import { imageTransfer } from '../server/chrome/imageTransfer';
import { renameSync, statfsSync, unlinkSync } from 'node:fs';
import { installChromeMock } from './chrome-mock';
import { capturePreferences } from '../server/preferences';
import { getSettings } from '../src/shared/settings';
import { restorePortableData } from '../src/shared/storage';
import { activate, exportGeneration, preview, rollback, rollbackPlan, stage } from '../server/migration';
import { SqliteLibrary } from '../server/src/sqlite';
import { inspectBackup, sha256 } from '../src/shared/backup';
import { PortableZip } from '../src/shared/portableZip';
import { imageKey } from '../src/shared/restoredImages';

let parent: string;
vi.mock('node:fs', async importOriginal => {
  const fs = await importOriginal<typeof import('node:fs')>();
  return { ...fs, statfsSync: vi.fn(fs.statfsSync), renameSync: vi.fn(fs.renameSync), unlinkSync: vi.fn(fs.unlinkSync) };
});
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
  const url = mode === 'small' ? media + '?name=small' : media;
  const snapshot = { ...quote, quote, media: [url], url: 'https://x.com/sample_quote/status/10' };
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
  const settings = json(mode === 'stale-settings'
    ? { language: 'ja', lastFolderId: 'deleted', triageKeyFolders: ['gone', 'deleted'] }
    : { language: 'ja' });
  const hash = mode === 'hash' ? '0'.repeat(64) : await sha256(image);
  const blobs: Blob[] = [];
  const zip = new PortableZip(async chunk => { blobs.push(chunk); });
  await zip.add('bookmarks.json', posts);
  if (mode !== 'no-settings') await zip.add('settings.json', settings);
  if (mode !== 'missing') await zip.add('images/' + hash, image);
  const images = mode === 'missing' ? [] : [[imageKey(url), hash]];
  if (mode === 'sharedHash') images.push([imageKey(quotedMedia), hash]);
  await zip.add('manifest.json', json({
    app: 'PostShelf', version: 1, bookmarks: await sha256(posts),
    settings: mode === 'no-settings' ? null : await sha256(settings),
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
  const { data, missing, prefs } = await inspectBackup(await openAsBlob(file));
  expect(prefs).toBeUndefined();
  const output = join(dirname(file), 'with-settings.postshelf');
  await expect(exportGeneration(parent, output, 'export-db', 'source')).rejects.toThrow('NO_SOURCE_SETTINGS');
  const local = installChromeMock();
  local.settings = { language: 'es', lastFolderId: '@archive' };
  const pathToSettings = join(dirname(file), 'settings.json');
  writeFileSync(pathToSettings, JSON.stringify(await capturePreferences()));
  await exportGeneration(parent, output, 'export-db', { file: pathToSettings });
  expect((await inspectBackup(await openAsBlob(output))).prefs).toMatchObject({
    language: 'es', lastFolderId: '@archive',
  });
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

it('移行原本に設定がない場合は省略できるが明示的な原本指定は拒否する', async () => {
  await fixture('no-settings');
  const { dir, confirmation } = await stage(file, parent);
  await activate(dir, confirmation);
  const output = join(parent, 'output.postshelf');
  await expect(exportGeneration(dir, output, 'export', 'source')).rejects.toThrow('NO_SOURCE_SETTINGS');
  expect(await exportGeneration(dir, output)).toMatchObject({ settingsSource: 'none', settings: false });
  expect((await inspectBackup(await openAsBlob(output))).prefs).toBeUndefined();
});

it('移行原本の仕分け先がすべて削除済みでも空き番号を保って読み戻せる', async () => {
  await fixture('stale-settings');
  const { dir, confirmation } = await stage(file, parent);
  await activate(dir, confirmation);
  const output = join(parent, 'output.postshelf');
  const result = await exportGeneration(dir, output, 'export', 'source');
  expect(result.removedFolderReferences).toBe(3);
  expect((await inspectBackup(await openAsBlob(output))).prefs).toMatchObject({
    triageKeyFolders: ['', ''], lastFolderId: 'all',
  });
});

it('取り出した時点の設定を移行原本と区別し、消えたフォルダの数字キーだけを空ける', async () => {
  await fixture();
  const { dir, confirmation } = await stage(file, parent);
  await activate(dir, confirmation);
  const local = installChromeMock();
  local.settings = {
    language: 'fr', lastFolderId: 'deleted', folderTreeCollapsed: ['a', 'deleted'],
    triageKeyMode: 'manual', triageKeyFolders: ['deleted', 'c'], viewAccount: 'sample_a',
    imageCache: { enabled: true }, mcpBridge: true, syncNative: true, updateCheck: true,
  };
  local.serverMode = { endpoint: 'https://sample.demo.ts.net' };
  local.device = { token: 'private' };
  const snapshot = await capturePreferences();
  const path = join(parent, 'preferences.json');
  writeFileSync(path, JSON.stringify(snapshot));
  expect(readFileSync(path, 'utf8')).not.toMatch(/private|ts.net|sample_a|imageCache|mcp|syncNative|updateCheck/i);
  local.settings = { language: 'en', fullText: false };
  const out = join(parent, 'current.postshelf');
  const result = await exportGeneration(dir, out, 'export', { file: path });
  expect(result).toMatchObject({
    settingsSource: 'device', settingsCapturedAt: snapshot.capturedAt, removedFolderReferences: 3,
  });
  const { data, prefs } = await inspectBackup(await openAsBlob(out));
  expect(prefs).toMatchObject({
    language: 'fr', lastFolderId: 'all', folderTreeCollapsed: ['a'], triageKeyFolders: ['', 'c'],
  });
  const target = installChromeMock();
  target.settings = { fullText: false };
  await restorePortableData(data, true, prefs);
  expect(await getSettings()).toMatchObject({ language: 'fr', fullText: false, triageKeyFolders: ['', 'c'] });
  const original = join(parent, 'original.postshelf');
  expect(await exportGeneration(dir, original)).toMatchObject({ settingsSource: 'source', removedFolderReferences: 0 });
  expect((await inspectBackup(await openAsBlob(original))).prefs?.language).toBe('ja');
});

it('設定の省略を選べる。端末用の項目が混じれば出力せず、原本に戻さない', async () => {
  await fixture();
  const { dir, confirmation } = await stage(file, parent);
  await activate(dir, confirmation);
  const output = join(parent, 'none.postshelf');
  installChromeMock();
  const snapshot = await capturePreferences();
  const path = join(parent, 'settings.json');
  writeFileSync(path, JSON.stringify({ ...snapshot, settings: { ...snapshot.settings, token: 'private' } }));
  await expect(exportGeneration(dir, output, 'export', { file: path })).rejects.toThrow('INVALID_SETTINGS_FILE');
  expect(existsSync(output)).toBe(false);
  expect(await exportGeneration(dir, output, 'export', 'none')).toMatchObject({ settingsSource: 'none' });
  expect((await inspectBackup(await openAsBlob(output))).prefs).toBeUndefined();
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

async function indexedFixture(mode = '') {
  await fixture(mode);
  const staged = await stage(file, parent);
  await activate(staged.dir, staged.confirmation);
  return staged;
}

function imageRows(dir: string) {
  const db = new DatabaseSync(join(dir, 'images.sqlite'), { readOnly: true });
  try {
    return db.prepare('SELECT account, tweet, key, hash FROM refs ORDER BY key').all();
  } finally {
    db.close();
  }
}

it('投稿と別アカウントの引用で実体を共有し、削除された側の参照だけを外す', async () => {
  const { dir, mapping } = await indexedFixture('sharedHash');
  const hash = await sha256(image);
  expect(await indexImages(dir)).toEqual({ references: 2, images: 1, missing: 0, addedBytes: image.size });
  expect(imageRows(dir)).toEqual([
    { account: mapping[0].id, tweet: '10', key: imageKey(media), hash },
    { account: mapping[1].id, tweet: '10', key: imageKey(quotedMedia), hash },
  ]);
  const db = new SqliteLibrary(join(dir, 'library.sqlite'));
  try {
    const { id, handle } = mapping[0];
    const base = db.detail(id, handle, '10').version!;
    db.apply(id, 'delete-10', { kind: 'delete', input: { tweetId: '10' }, base });
  } finally {
    db.close();
  }
  expect(await indexImages(dir)).toMatchObject({ references: 1, images: 1, addedBytes: 0 });
  expect(imageRows(dir)).toMatchObject([{ account: mapping[1].id, hash }]);
});

it.each(['server', 'cli', 'backup'])('画像索引の書き込み中に停止しても未確定の削除を巻き戻す（%s）', async route => {
  const { dir } = await indexedFixture();
  await indexImages(dir);
  const rows = imageRows(dir);
  expect(rows.length).toBeGreaterThan(0);
  const file = join(dir, 'images.sqlite');
  const db = new DatabaseSync(file);
  const meta = db.prepare('SELECT * FROM generation').get()!;
  // キャッシュから書き出された時点の DB とジャーナルを対で保存し、停止直後の状態を再現する。
  try {
    db.exec('PRAGMA cache_size=2; BEGIN IMMEDIATE; DELETE FROM refs; CREATE TABLE scratch(data BLOB)');
    db.exec('INSERT INTO scratch VALUES(zeroblob(131072))');
    const data = readFileSync(file);
    const journal = readFileSync(file + '-journal');
    db.exec('ROLLBACK');
    db.close();
    writeFileSync(file, data);
    writeFileSync(file + '-journal', journal);
  } finally {
    if (db.isOpen) db.close();
  }
  const read = new DatabaseSync(file, { readOnly: true });
  try {
    expect(() => read.prepare('SELECT * FROM refs').all()).toThrow();
  } finally {
    read.close();
  }
  if (route === 'server') expect(imageReady(join(dir, 'library.sqlite'), meta.server, meta.epoch)).toBe(true);
  else if (route === 'backup') {
    const saved = await copyDatabase('backup', join(dir, 'library.sqlite'), parent);
    const restored = await copyDatabase('restore', dirname(saved), parent);
    expect(imageRows(dirname(restored))).toEqual(rows);
  } else await indexImages(dir);
  expect(imageRows(dir)).toEqual(rows);
});

it.each(['移行先', '復元先'])('%s で新規登録して正規化したキーで画像を取得し、別内容を拒否する', async route => {
  const { dir: original, mapping } = await indexedFixture('small');
  await indexImages(original);
  let dir = original;
  if (route === '復元先') {
    const saved = await copyDatabase('backup', join(original, 'library.sqlite'), parent);
    dir = dirname(await copyDatabase('restore', dirname(saved), parent));
  }
  const path = join(dir, 'library.sqlite');
  const library = new SqliteLibrary(path);
  const db = new DatabaseSync(path);
  const devices = new Devices(':memory:', db);
  const index = new DatabaseSync(join(dir, 'images.sqlite'));
  try {
    const account = mapping[0].id;
    const endpoint = 'http://127.0.0.1:17323';
    const origin = 'chrome-extension://' + 'a'.repeat(32);
    const grant = devices.issue('sample', 'browser', account, 'read,save', endpoint, origin, 1);
    const pair = devices.request(true, grant.code, endpoint, origin, { name: 'sample', endpoint, account });
    const { token } = pair.body as { token: string };
    const meta = db.prepare('SELECT server_id AS serverId, epoch FROM metadata').get();
    const send = async (body: object) => {
      const result = imageRequest(library, devices, token, endpoint, origin, { ...meta, account, ...body });
      if (result.status !== 200) throw new Error(String(result.status));
      return result.body as Record<string, unknown>;
    };
    const target = { tweet: '10', key: media + '?name=large', ...library.version(account, '10')! };
    expect(await sha256(await imageTransfer(send, target)())).toBe(await sha256(image));
    await imageTransfer(send, target, image)();
    const changed = new Blob([image, 'x']);
    await expect(imageTransfer(send, target, changed)()).rejects.toThrow('409');
    // 移行先では原本のキーだけ残った場合も別内容を拒否する。
    if (route === '移行先') {
      index.prepare('DELETE FROM refs WHERE account = ?').run(account);
      await expect(imageTransfer(send, target, changed)()).rejects.toThrow('409');
    }
  } finally {
    index.close();
    devices.close();
    db.close();
    library.close();
  }
});

it('プロフィールだけの画像にも固定 ID を割り当てる', async () => {
  const { dir, mapping } = await indexedFixture('avatarOnly');
  await indexImages(dir);
  expect(imageRows(dir)).toMatchObject([{ account: mapping[1].id, tweet: '', key: imageKey(media) }]);
  const file = join(dir, 'images.sqlite');
  const db = new DatabaseSync(file);
  const key = 'https://pbs.twimg.com/profile_images/updated.jpg';
  db.prepare('UPDATE profiles SET key = ?, generation = ? WHERE account = ?').run(key, 'next', mapping[1].id);
  db.close();
  await indexImages(dir);
  expect(imageRows(dir)).toEqual([]);
  const rebuilt = new DatabaseSync(file, { readOnly: true });
  try {
    expect(rebuilt.prepare('SELECT * FROM profiles').all()).toEqual([{ account: mapping[1].id, key, generation: 'next' }]);
  } finally {
    rebuilt.close();
  }
});

it('未収録画像は同じキーでも追加したアカウントだけに結びつける', async () => {
  const { dir, mapping } = await indexedFixture('missing');
  const path = join(parent, 'sample.gif');
  writeFileSync(path, new Uint8Array(await image.arrayBuffer()));
  const add = { account: mapping[0].id, key: imageKey(media), file: path, hash: await sha256(image) };
  await expect(indexImages(dir, { ...add, key: imageKey(quotedMedia) })).rejects.toThrow('UNKNOWN_IMAGE_REFERENCE');
  await expect(indexImages(dir, { ...add, hash: '0'.repeat(64) })).rejects.toThrow('INVALID_IMAGE');
  expect(existsSync(join(dir, 'images.sqlite'))).toBe(false);
  expect(await indexImages(dir, add)).toMatchObject({ references: 1, missing: 2, addedBytes: image.size });
  expect(await indexImages(dir)).toMatchObject({ references: 1, missing: 2, addedBytes: 0 });
  expect(imageRows(dir)).toMatchObject([{ account: mapping[0].id }]);
  expect(await indexImages(dir, { ...add, account: mapping[1].id })).toMatchObject({
    images: 1, references: 2, addedBytes: 0,
  });
});

const day = 86400000;
async function scheduled() {
  const { dir } = await indexedFixture('sharedHash');
  await indexImages(dir);
  const status = () => JSON.parse(readFileSync(join(dir, 'backup.json'), 'utf8'));
  await schedule(dir, 'backup-set', [parent, '2', '1', '--confirm']);
  const due = (time: number) => schedule(dir, 'backup-due', [], time);
  await due(day);
  const { target, history } = status();
  return { dir, status, due, target, first: join(target, history[0].name) };
}

it('日次退避は再起動後も間隔を守り、成功時だけ設定した世代数まで整理する', async () => {
  const { dir, status, due, first, target } = await scheduled();
  const manual = await copyDatabase('backup', join(dir, 'library.sqlite'), target);
  expect(await due(day * 2 - 1)).toBeUndefined();
  const running = due(day * 2);
  await expect(due(day * 2)).rejects.toThrow(/locked/);
  await running;
  expect(existsSync(first)).toBe(true);
  await due(day * 3);
  expect(status().history).toHaveLength(2);
  expect(existsSync(first)).toBe(false);
  expect(existsSync(manual)).toBe(true);
  await schedule(dir, 'backup-off', ['--confirm']);
  expect(await due(day * 4)).toBeUndefined();
  expect(status().history[0].time).toBe(day * 3);
});

it.each(['LOW_SPACE', 'IMAGE_COUNT_DROP', 'WRONG_BACKUP_TARGET', 'INVALID_IMAGE'])(
  '日次退避が失敗しても以前の世代は復元できる（%s）', async reason => {
    const { dir, status, due, first, target } = await scheduled();
    await due(day * 2);
    if (reason === 'LOW_SPACE') {
      vi.mocked(statfsSync).mockReturnValueOnce({ ...statfsSync(dir, { bigint: true }), bavail: 0n });
    }
    if (reason === 'IMAGE_COUNT_DROP') {
      const index = new DatabaseSync(join(dir, 'images.sqlite'));
      index.exec('DELETE FROM refs');
      index.close();
    }
    if (reason === 'WRONG_BACKUP_TARGET') writeFileSync(join(target, '.owner'), 'other');
    if (reason === 'INVALID_IMAGE') writeFileSync(join(dir, 'images', await sha256(image)), Buffer.alloc(image.size));
    await expect(due(day * 3)).rejects.toThrow(reason);
    expect(status().alert).toContain(reason);
    expect(status().history).toHaveLength(2);
    const restored = await copyDatabase('restore', first, parent);
    expect(imageRows(dirname(restored)).length).toBeGreaterThan(0);
  },
);

it('状態ファイルの置換が一時的に拒まれても直前の履歴を残して再試行する', async () => {
  const { status, due } = await scheduled();
  const first = status().history[0];
  vi.mocked(renameSync).mockImplementationOnce(() => {
    throw Object.assign(new Error('busy'), { code: 'EPERM' });
  });
  await due(day * 2);
  expect(status().history[1]).toEqual(first);
});

it('中断の場所を記録し、その起動中に退避を再試行する', async () => {
  const { dir, status, due, target } = await scheduled();
  const working = join(target, 'sample');
  mkdirSync(working);
  writeFileSync(join(dir, 'backup.json'), JSON.stringify({ ...status(), working, alert: 'RUNNING' }));
  await due(day * 2);
  expect(status().interrupted[0].folder).toBe(working);
  expect(status().history).toHaveLength(2);
  expect(existsSync(working)).toBe(true);
});

it.each(['partial', 'removed'])('旧世代の整理を再開できる（%s）', async cause => {
  const { status, due, first } = await scheduled();
  await due(day * 2);
  if (cause === 'removed') {
    rmSync(first, { force: true, recursive: true });
  } else {
    const fs = await vi.importActual<typeof import('node:fs')>('node:fs');
    vi.mocked(unlinkSync).mockImplementationOnce(fs.unlinkSync).mockImplementationOnce(() => {
      throw new Error('DELETE_FAILED');
    });
    await expect(due(day * 3)).rejects.toThrow('PRUNE_FAILED');
    expect(status().retiring).toBeDefined();
    expect(existsSync(join(first, 'images'))).toBe(false);
  }
  await due(day * 3);
  expect(status().retiring).toBeUndefined();
  expect(status().history).toHaveLength(2);
  expect(existsSync(first)).toBe(false);
});

it('管理外ファイルで整理が止まっても、次の日の退避を確定し、原因を除いたら整理できる', async () => {
  const { status, due, first, target } = await scheduled();
  const extra = join(first, '.DS_Store');
  writeFileSync(extra, 'sample');
  await due(day * 2);
  for (const time of [day * 3, day * 4]) {
    await expect(due(time)).rejects.toThrow('PRUNE_FAILED');
    const { history, cleanupFailed } = status();
    expect(join(target, cleanupFailed)).toBe(first);
    expect(history[0].time).toBe(time);
    expect(readFileSync(extra, 'utf8')).toBe('sample');
    await copyDatabase('restore', join(target, history[0].name), parent);
  }
  rmSync(extra);
  await due(day * 4);
  expect(status().cleanupFailed).toBeUndefined();
  expect(status().history).toHaveLength(2);
});

it('画像の索引と実体が同時に失われても DB 単体を正常世代に数えない', async () => {
  const { first } = await scheduled();
  const dir = dirname(await copyDatabase('restore', first, parent));
  await schedule(dir, 'backup-set', [parent, '2', '1', '--confirm']);
  await schedule(dir, 'backup-due', [], day);
  rmSync(join(dir, 'images'), { recursive: true });
  rmSync(join(dir, 'images.sqlite'));
  await expect(schedule(dir, 'backup-due', [], day * 2)).rejects.toThrow('IMAGE_INDEX_LOST');
});

it('複数の画像の欠落と破損を一度の検査で通知する', async () => {
  const { dir, due, status } = await scheduled();
  const other = 'a'.repeat(64);
  const index = new DatabaseSync(join(dir, 'images.sqlite'));
  index.prepare('INSERT INTO images VALUES (?,?)').run(other, image.size);
  index.prepare('UPDATE refs SET hash=? WHERE key=(SELECT key FROM refs LIMIT 1)').run(other);
  index.close();
  const hash = await sha256(image);
  writeFileSync(join(dir, 'images', hash), Buffer.alloc(image.size));
  await expect(due(day * 2)).rejects.toThrow();
  expect(status().alert).toContain('MISSING_IMAGE: ' + other);
  expect(status().alert).toContain('INVALID_IMAGE: ' + hash);
});

it('退避先にデータディレクトリや保持数ゼロを指定できない', async () => {
  const { dir } = await indexedFixture();
  await expect(schedule(dir, 'backup-set', [dir, '2', '1', '--confirm'])).rejects.toThrow('INVALID_BACKUP_TARGET');
  await expect(schedule(dir, 'backup-set', [parent, '0', '1', '--confirm'])).rejects.toThrow('INVALID_BACKUP_SETTINGS');
  expect(await schedule(dir, 'backup-status', [])).toEqual({ enabled: false });
});

it('別アカウントの引用と退避中の実体を守り、最後の参照が消えた画像だけ回収する', async () => {
  const { dir, mapping } = await indexedFixture('sharedHash');
  await indexImages(dir);
  const file = join(dir, 'library.sqlite');
  const path = join(dir, 'images', await sha256(image));
  const library = new SqliteLibrary(file);
  function remove(index: number) {
    const { id, handle } = mapping[index];
    const base = library.detail(id, handle, '10').version!;
    library.apply(id, 'remove', { kind: 'delete', input: { tweetId: '10' }, base });
  }
  try {
    remove(0);
    expect(maintain(file, true).images).toBe(0);
    expect(imageRows(dir)).toMatchObject([{ account: mapping[1].id }]);
    const saved = await copyDatabase('backup', file, parent, undefined, {
      started() {},
      inspect() {
        protectImages(dir, 'backup').close();
        remove(1);
        expect(() => maintain(file, true)).toThrow('IMAGE_GUARD_BUSY');
      },
    });
    expect(maintain(file)).toMatchObject({ images: 1, bytes: image.size });
    expect(existsSync(path)).toBe(true);
    expect(imageRows(dir)).toHaveLength(1);
    expect(maintain(file, true).images).toBe(1);
    expect(imageRows(dir)).toHaveLength(0);
    expect(existsSync(path)).toBe(false);
    const restored = await copyDatabase('restore', dirname(saved), parent);
    expect(imageRows(dirname(restored))).toHaveLength(1);
  } finally {
    library.close();
  }
});

it('整理後もプロフィールと管理外のファイルを守る', async () => {
  const { dir } = await indexedFixture('avatarOnly');
  await indexImages(dir);
  const file = join(dir, 'library.sqlite');
  const path = join(dir, 'images', 'a'.repeat(64));
  writeFileSync(path, 'sample');
  expect(maintain(file, true).images).toBe(0);
  expect(imageRows(dir)).toHaveLength(1);
  expect(existsSync(path)).toBe(true);
});

it('退避後に投稿を削除しても別環境で引用と共有画像を一つの新世代に戻せる', async () => {
  const { dir, mapping } = await indexedFixture('sharedHash');
  const file = join(dir, 'library.sqlite');
  await expect(copyDatabase('backup', file, parent)).rejects.toThrow('IMAGE_INDEX_REQUIRED');
  await indexImages(dir);
  const rows = imageRows(dir);
  const hash = await sha256(image);
  const library = new SqliteLibrary(file);
  const backup = () => copyDatabase('backup', file, parent).then(dirname);
  const output = join(parent, 'other');
  mkdirSync(output);
  try {
    const saved = await backup();
    expect(readdirSync(saved).sort()).toEqual(['images', 'images.json', 'snapshot.sha256', 'snapshot.sqlite']);
    expect(readdirSync(join(saved, 'images'))).toEqual([hash]);
    const { id, handle } = mapping[0];
    const base = library.detail(id, handle, '10').version!;
    library.apply(id, 'delete-10', { kind: 'delete', input: { tweetId: '10' }, base });
    const after = await backup();
    const recent = dirname(await copyDatabase('restore', after, output));
    expect(imageRows(recent)).toEqual(rows.filter(row => row.account !== id));
    writeFileSync(join(dir, 'images', hash), 'broken');
    const restored = await copyDatabase('restore', saved, output);
    const root = dirname(restored);
    expect(imageRows(root)).toEqual(rows);
    expect(await sha256(await openAsBlob(join(root, 'images', hash)))).toBe(hash);
    const db = new DatabaseSync(restored);
    try {
      const meta = db.prepare('SELECT server_id,epoch FROM metadata').get()!;
      const catalog = JSON.parse(readFileSync(join(saved, 'images.json'), 'utf8'));
      expect(meta.server_id).toBe(catalog.server);
      expect(meta.epoch).not.toBe(catalog.epoch);
      const index = new DatabaseSync(join(root, 'images.sqlite'));
      try {
        expect(index.prepare('SELECT * FROM generation').get()).toEqual({ server: meta.server_id, epoch: meta.epoch });
      } finally {
        index.close();
      }
    } finally {
      db.close();
    }
    await expect(indexImages(root)).resolves.toMatchObject({ references: 2, images: 1 });
  } finally {
    library.close();
  }
});

it('退避の確定中は別接続の書き込みを止め、完了後に解放する', async () => {
  const { dir } = await indexedFixture('avatarOnly');
  await indexImages(dir);
  const file = join(dir, 'library.sqlite');
  const writer = new DatabaseSync(file);
  const counts = { images: 0, missing: null };
  try {
    writer.exec('PRAGMA busy_timeout=0');
    const pending = copyDatabase('backup', file, parent, counts);
    expect(() => writer.exec('BEGIN IMMEDIATE')).toThrow(/locked/);
    await pending;
    writer.exec('BEGIN IMMEDIATE; ROLLBACK');
    expect(counts.images).toBe(1);
    expect(counts.missing).toEqual(expect.any(Number));
  } finally {
    writer.close();
  }
});

it.each(['missing', 'corrupt', 'capacity'])('画像の退避失敗を通知し、明示時だけ DB を救出する（%s）', async cause => {
  const { dir } = await indexedFixture('avatarOnly');
  await indexImages(dir);
  const file = join(dir, 'library.sqlite');
  const hash = await sha256(image);
  const object = join(dir, 'images', hash);
  const before = readdirSync(parent);
  if (cause === 'missing') rmSync(object);
  if (cause === 'corrupt') writeFileSync(object, Buffer.alloc(image.size));
  if (cause === 'capacity') vi.mocked(statfsSync).mockReturnValueOnce({ ...statfsSync(dir, { bigint: true }), bavail: 0n });
  await expect(copyDatabase('backup', file, parent)).rejects.toThrow(cause === 'capacity' ? 'INSUFFICIENT_SPACE' : hash);
  expect(readdirSync(parent)).toEqual(before);
  const saved = dirname(await copyDatabase('backup-db', file, parent));
  expect(existsSync(join(saved, 'images.json'))).toBe(false);
  const restored = await copyDatabase('restore', saved, parent);
  expect(existsSync(restored)).toBe(true);
});

it.each(['catalog', 'missing', 'corrupt', 'capacity'])('画像付き退避の復元失敗で出力を残さない（%s）', async cause => {
  const { dir } = await indexedFixture('avatarOnly');
  await indexImages(dir);
  const saved = dirname(await copyDatabase('backup', join(dir, 'library.sqlite'), parent));
  const file = join(saved, 'images', await sha256(image));
  const before = readdirSync(parent);
  if (cause === 'catalog') writeFileSync(join(saved, 'images.json'), '{}');
  if (cause === 'missing') rmSync(file);
  if (cause === 'corrupt') writeFileSync(file, Buffer.alloc(image.size));
  if (cause === 'capacity') vi.mocked(statfsSync).mockReturnValueOnce({ ...statfsSync(dir, { bigint: true }), bavail: 0n });
  const errors = { catalog: 'CHECKSUM_MISMATCH', missing: 'MISSING_IMAGE', corrupt: 'INVALID_IMAGE',
    capacity: 'INSUFFICIENT_SPACE' };
  await expect(copyDatabase('restore', saved, parent)).rejects.toThrow(errors[cause as keyof typeof errors]);
  expect(readdirSync(parent)).toEqual(before);
  expect(imageRows(dir)).toHaveLength(1);
});

it('新規実体の容量不足や索引の公開失敗で新しいファイルを残さない', async () => {
  const { dir } = await indexedFixture();
  const path = join(dir, 'images', await sha256(image));
  vi.mocked(statfsSync).mockReturnValueOnce({ ...statfsSync(dir, { bigint: true }), bavail: 0n });
  await expect(indexImages(dir)).rejects.toThrow('INSUFFICIENT_SPACE');
  expect(existsSync(path)).toBe(false);
  vi.mocked(renameSync).mockImplementationOnce(() => {
    expect(existsSync(path)).toBe(true);
    throw new Error('RENAME_FAILED');
  });
  await expect(indexImages(dir)).rejects.toThrow('RENAME_FAILED');
  expect(existsSync(path)).toBe(false);
  expect(existsSync(join(dir, 'images.sqlite'))).toBe(false);
  expect(await indexImages(dir)).toMatchObject({ images: 1, addedBytes: image.size });
});

it('容量不足や既存画像の破損で索引・原本・DB を変更しない', async () => {
  const { dir } = await indexedFixture();
  await indexImages(dir);
  const files = ['images.sqlite', 'source.postshelf', 'library.sqlite'].map(name => join(dir, name));
  const read = () => files.map(path => readFileSync(path));
  const before = read();
  vi.mocked(statfsSync).mockReturnValueOnce({ ...statfsSync(dir, { bigint: true }), bavail: 0n });
  await expect(indexImages(dir)).rejects.toThrow('INSUFFICIENT_SPACE');
  expect(read()).toEqual(before);
  const path = join(dir, 'images', await sha256(image));
  writeFileSync(path, 'GIF89a-broken');
  await expect(indexImages(dir)).rejects.toThrow('INVALID_IMAGE');
  expect(read()).toEqual(before);
  expect(readFileSync(path, 'utf8')).toBe('GIF89a-broken');
  expect(existsSync(join(dir, '.image-stage'))).toBe(false);
});

it('移行原本のない新規 DB で画像を追加し、他の復元世代の索引は拒否する', async () => {
  const dir = join(parent, 'new');
  execFileSync(process.execPath, ['server/cli.mjs', 'init', dir]);
  const path = join(dir, 'library.sqlite');
  const db = new DatabaseSync(path);
  const account = confirmAccount(db, { kind: 'register', handle: 'sample_new' }).id;
  db.close();
  const library = new SqliteLibrary(path);
  try {
    await library.account(account).save({
      tweetId: '42', folderIds: [],
      snapshot: {
        author: '見本', handle: '@sample_star', text: '観測', media: [], videoPoster: media, hasVideo: true,
        url: 'https://x.com/sample_star/status/42',
      },
    });
  } finally {
    library.close();
  }
  const gif = join(parent, 'image.gif');
  writeFileSync(gif, new Uint8Array(await image.arrayBuffer()));
  const incoming = { account, key: imageKey(media), file: gif, hash: await sha256(image) };
  expect(await indexImages(dir, incoming)).toMatchObject({ references: 1, images: 1 });
  const saved = dirname(await copyDatabase('backup', path, parent));
  const target = dirname(await copyDatabase('restore', saved, parent));
  expect(imageRows(target)).toEqual(imageRows(dir));
  expect(readdirSync(target).sort()).toEqual(['images', 'images.sqlite', 'library.sqlite']);
  expect(execFileSync(process.execPath, ['server/cli.mjs', 'init', target], { encoding: 'utf8' })).toContain('endpoint');
  expect(JSON.parse(execFileSync(process.execPath, ['server/cli.mjs', 'devices', target], { encoding: 'utf8' }))).toEqual([]);
  const other = new DatabaseSync(path);
  other.prepare('UPDATE metadata SET epoch = ?').run(crypto.randomUUID());
  other.close();
  await expect(indexImages(dir)).rejects.toThrow('GENERATION_CHANGED');
  await expect(copyDatabase('backup', path, parent)).rejects.toThrow('GENERATION_CHANGED');
});

it('別の処理の作業領域が残っているときは上書きしない', async () => {
  const { dir } = await indexedFixture();
  const work = join(dir, '.image-stage');
  mkdirSync(work);
  await expect(indexImages(dir)).rejects.toMatchObject({ code: 'EEXIST' });
  expect(existsSync(work)).toBe(true);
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

async function rollbackFixture() {
  const { dir, mapping } = await indexedFixture('missing');
  const db = new DatabaseSync(join(dir, 'library.sqlite'));
  const devices = new Devices(join(dir, 'devices.sqlite'), db);
  try {
    const endpoint = 'http://127.0.0.1:17323';
    const origin = 'chrome-extension://' + 'a'.repeat(32);
    for (const { id } of mapping.slice(0, 2)) {
      const grant = devices.issue('sample', 'browser', id, 'read,save', endpoint, origin, 1);
      expect(devices.request(true, grant.code, endpoint, origin, { name: 'sample', endpoint }).status).toBe(200);
      if (id === mapping[1].id) devices.revoke(grant.id);
    }
  } finally {
    devices.close();
    db.close();
  }
  const file = join(parent, 'sample.gif');
  writeFileSync(file, new Uint8Array(await image.arrayBuffer()));
  await indexImages(dir, { account: mapping[0].id, key: imageKey(media), file, hash: await sha256(image) });
  const report = join(parent, 'report.json');
  expect(rollbackPlan(dir, report).registrations).toBe(2);
  const plan = JSON.parse(readFileSync(report, 'utf8'));
  plan.writesStopped = true;
  plan.allProfilesChecked = true;
  for (const row of plan.devices) Object.assign(row, { checked: true, pending: 0, conflicts: 0 });
  return { dir, mapping, report, plan };
}

it('切り戻しは未確認の端末、未送信、競合、登録漏れがあれば退避前に止まる', async () => {
  const { dir, report, plan } = await rollbackFixture();
  const before = readdirSync(parent);
  const run = () => rollback(dir, parent, report, 'none');
  await expect(run()).rejects.toThrow('UNCONFIRMED_DEVICES');
  for (const field of ['writesStopped', 'allProfilesChecked']) {
    writeFileSync(report, JSON.stringify({ ...plan, [field]: false }));
    await expect(run()).rejects.toThrow('UNCONFIRMED_DEVICES');
  }
  for (const change of [{ checked: false }, { pending: 1 }, { conflicts: 1 }]) {
    const copy = structuredClone(plan);
    Object.assign(copy.devices[1], change);
    writeFileSync(report, JSON.stringify(copy));
    await expect(run()).rejects.toThrow('UNCONFIRMED_DEVICES');
  }
  plan.devices.pop();
  writeFileSync(report, JSON.stringify(plan));
  await expect(run()).rejects.toThrow('UNCONFIRMED_DEVICES');
  expect(readdirSync(parent)).toEqual(before);
});

it('照合後に別端末が変更したら止まり、再照合後は削除と移行後の追加画像を反映する', async () => {
  const { dir, mapping, report, plan } = await rollbackFixture();
  writeFileSync(report, JSON.stringify(plan));
  const db = new SqliteLibrary(join(dir, 'library.sqlite'));
  try {
    const { id, handle } = mapping[1];
    const base = db.detail(id, handle, '10').version!;
    db.apply(id, 'delete-10', { kind: 'delete', input: { tweetId: '10' }, base });
  } finally {
    db.close();
  }
  await expect(rollback(dir, parent, report, 'none')).rejects.toThrow('INVENTORY_CHANGED');
  const again = join(parent, 'again.json');
  rollbackPlan(dir, again);
  const updated = JSON.parse(readFileSync(again, 'utf8'));
  plan.accounts = updated.accounts;
  plan.images = updated.images;
  writeFileSync(again, JSON.stringify(plan));
  const result = await rollback(dir, parent, again, 'none');
  expect(existsSync(result.snapshotPath)).toBe(true);
  const backup = await inspectBackup(await openAsBlob(join(result.output, 'library.postshelf')));
  expect(backup.refs.get(imageKey(media))).toBe(await sha256(image));
  expect(backup.data.bookmarks.some(row => row.accountId === mapping[1].handle && row.tweetId === '10')).toBe(false);
  expect(JSON.parse(readFileSync(join(result.output, 'bookmarks.json'), 'utf8'))).toEqual(backup.data);
});

it('登録の旧世代も列挙し、設定の不備と出力先の取り違えを退避前に拒否する', async () => {
  const { dir, plan, report } = await rollbackFixture();
  const auth = new DatabaseSync(join(dir, 'devices.sqlite'));
  try {
    auth.prepare('UPDATE devices SET realm=? WHERE state=?').run(JSON.stringify([plan.serverId, 'old']), 'revoked');
  } finally {
    auth.close();
  }
  const next = join(parent, 'old.json');
  rollbackPlan(dir, next);
  const rows = JSON.parse(readFileSync(next, 'utf8')).devices;
  expect(rows).toContainEqual(expect.objectContaining({ epoch: 'old', checked: false }));
  expect(() => rollbackPlan(dir, join(dir, 'bad.json'))).toThrow('OUTPUT_INSIDE_SERVER');
  writeFileSync(report, JSON.stringify(plan));
  await expect(rollback(dir, parent, report, 'none')).rejects.toThrow('UNCONFIRMED_DEVICES');
  for (const row of plan.devices) if (row.state === 'revoked') row.epoch = 'old';
  writeFileSync(report, JSON.stringify(plan));
  await expect(rollback(dir, parent, report, { file: report })).rejects.toThrow('INVALID_SETTINGS_FILE');
  expect(readdirSync(parent).some(name => name.startsWith('postshelf-backup-'))).toBe(false);
});

it('画像だけの追加で再確認を求め、衝突したキーには提示した実体の選択を必須にする', async () => {
  const { dir, mapping, report, plan } = await rollbackFixture();
  writeFileSync(report, JSON.stringify(plan));
  const other = new Blob([image, new Uint8Array([0])]);
  const path = join(parent, 'another.gif');
  writeFileSync(path, new Uint8Array(await other.arrayBuffer()));
  const hash = await sha256(other);
  await indexImages(dir, { account: mapping[1].id, key: imageKey(media), file: path, hash });
  const run = () => rollback(dir, parent, report, 'none');
  await expect(run()).rejects.toThrow('INVENTORY_CHANGED');
  const next = join(parent, 'new.json');
  rollbackPlan(dir, next);
  plan.images = JSON.parse(readFileSync(next, 'utf8')).images;
  for (const selected of [null, '0'.repeat(64)]) {
    plan.images.conflicts[0].selected = selected;
    writeFileSync(report, JSON.stringify(plan));
    await expect(run()).rejects.toThrow('IMAGE_CONFLICT');
  }
  plan.images.conflicts[0].selected = hash;
  writeFileSync(report, JSON.stringify(plan));
  const { output } = await run();
  const archive = await inspectBackup(await openAsBlob(join(output, 'library.postshelf')));
  expect(archive.refs.get(imageKey(media))).toBe(hash);
});

it('出力の公開に失敗しても退避は残し、途中の出力を片付ける', async () => {
  const { dir, report, plan } = await rollbackFixture();
  writeFileSync(report, JSON.stringify(plan));
  const rename = vi.mocked(renameSync);
  const original = rename.getMockImplementation()!;
  rename.mockImplementationOnce(original).mockImplementationOnce(() => { throw new Error('FAILED'); });
  await expect(rollback(dir, parent, report, 'none')).rejects.toThrow('FAILED');
  const files = readdirSync(parent);
  expect(files.some(name => name.startsWith('postshelf-backup-'))).toBe(true);
  expect(files.some(name => name.includes('rollback-'))).toBe(false);
});

it('移行原本があれば画像索引なしの切り戻しを拒否し、転送途中も判定を保留する', async () => {
  const { dir } = await rollbackFixture();
  const path = join(dir, 'images.sqlite');
  const index = new DatabaseSync(path);
  try {
    index.exec('CREATE TABLE transfers(done INTEGER, expires INTEGER)');
    index.prepare('INSERT INTO transfers VALUES(0,?)').run(Date.now() + 60000);
  } finally {
    index.close();
  }
  const next = join(parent, 'images.json');
  expect(() => rollbackPlan(dir, next)).toThrow('TRANSFER_PENDING');
  renameSync(path, join(parent, 'disabled.sqlite'));
  expect(() => rollbackPlan(dir, next)).toThrow('IMAGE_INDEX_REQUIRED');
});

it('登録のない台帳では追加の確認が必要で、原本画像の索引漏れも退避前に止める', async () => {
  const { dir } = await indexedFixture();
  await indexImages(dir);
  const db = new DatabaseSync(join(dir, 'library.sqlite'));
  try {
    new Devices(join(dir, 'devices.sqlite'), db).close();
  } finally {
    db.close();
  }
  const index = new DatabaseSync(join(dir, 'images.sqlite'));
  try {
    index.exec('DELETE FROM refs');
  } finally {
    index.close();
  }
  const report = join(parent, 'report.json');
  rollbackPlan(dir, report);
  const plan = JSON.parse(readFileSync(report, 'utf8'));
  Object.assign(plan, { writesStopped: true, allProfilesChecked: true });
  writeFileSync(report, JSON.stringify(plan));
  const run = () => rollback(dir, parent, report, 'none');
  await expect(run()).rejects.toThrow('UNCONFIRMED_DEVICES');
  plan.noCurrentRegistrationsConfirmed = true;
  writeFileSync(report, JSON.stringify(plan));
  await expect(run()).rejects.toThrow('IMAGE_INDEX_INCOMPLETE');
  expect(readdirSync(parent).some(name => name.startsWith('postshelf-backup-'))).toBe(false);
});

it('本人アイコンの所有者を旧版で特定できなければ退避前に止まる', async () => {
  const { dir, mapping, plan } = await rollbackFixture();
  const index = new DatabaseSync(join(dir, 'images.sqlite'));
  try {
    const unassigned = mapping.find(row => row.handle === 'unknown')!;
    index.prepare('INSERT INTO profiles VALUES (?,?,?)').run(unassigned.id, imageKey(media), 'new');
  } finally {
    index.close();
  }
  const report = join(parent, 'profile.json');
  rollbackPlan(dir, report);
  plan.images = JSON.parse(readFileSync(report, 'utf8')).images;
  writeFileSync(report, JSON.stringify(plan));
  await expect(rollback(dir, parent, report, 'none')).rejects.toThrow('PROFILE_MISMATCH');
  expect(readdirSync(parent).some(name => name.startsWith('postshelf-backup-'))).toBe(false);
});
