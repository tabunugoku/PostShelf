import { createHash, randomUUID } from 'node:crypto';
import {
  constants, createReadStream, createWriteStream, linkSync, lstatSync, mkdtempSync, openAsBlob, readFileSync,
  realpathSync, renameSync, rmSync, statfsSync, unlinkSync, writeFileSync,
} from 'node:fs';
import { open } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { pipeline } from 'node:stream/promises';
import { isDeepStrictEqual } from 'node:util';
import { inspectBackup, raster, referencedImages, sha256 } from '../src/shared/backup';
import { PortableZip } from '../src/shared/portableZip';
import { validatePortableData, type ExportData } from '../src/shared/storage';
import { portableSettings } from '../src/shared/settings';
import { ARCHIVE_ID, RECENT_ID } from '../src/shared/query';
import { preferencesFormat } from './preferences';
import { accountIdOf, ALL_FOLDER_ID, INBOX_ID, UNKNOWN_ACCOUNT_ID } from '../src/shared/libraryModels';
import { captureCatalog, selectLive, type Catalog } from './src/imageRecovery';
import { withFrozenLibrary, verifyDatabase } from './src/recovery';
import { SCHEMA } from './src/schema.mjs';
import { archiveFile } from './archiveFile';
import { libraryProof } from './proof';
import { transaction } from './src/transaction.mjs';

const source = 'source.postshelf';
const pending = 'pending.sqlite';
const active = 'library.sqlite';

function check(ok: unknown, code = 'INVALID_MIGRATION'): asserts ok {
  if (!ok) throw new Error(code);
}

function regular(file: string) {
  const info = lstatSync(file);
  check(info.isFile());
  return info.size;
}

function capacity(parent: string, bytes: number) {
  const stats = statfsSync(parent, { bigint: true });
  check(stats.bavail * stats.bsize >= BigInt(bytes), 'INSUFFICIENT_SPACE');
}

/** 画像索引の作成前に、原本の検査と固定 ID・復元世代の照合を行う。 */
export async function imageInputs(dir: string) {
  const info = lstatSync(dir);
  check(info.isDirectory() && (!process.getuid || (info.uid === process.getuid() && !(info.mode & 0o077))));
  const path = join(dir, active);
  regular(path);
  const migrated = [source, 'mapping.json', pending].some(name =>
    lstatSync(join(dir, name), { throwIfNoEntry: false }));
  const original = migrated ? await readOriginal(dir) : undefined;
  const db = new DatabaseSync(path);
  try {
    // 索引の公開まで他の書き込みを止める。ライブラリへの変更は行わない。
    db.exec('BEGIN IMMEDIATE');
    // 第 3 版の移行前にも画像付きの退避を準備できるようにする。
    check(verifyDatabase(db) >= 3);
    const { server_id, epoch } = db.prepare('SELECT server_id, epoch FROM metadata').get()!;
    if (original) {
      // 移行時の作成順で照合する。改名後のハンドルで画像を別人に結び付けない。
      const ids = db.prepare('SELECT id FROM accounts ORDER BY rowid').all();
      const { receipt, mapping, backup } = original;
      check(receipt.serverId === server_id && receipt.epoch === epoch, 'GENERATION_CHANGED');
      const handles = Array.from(accountHandles(backup.data));
      check(mapping.length === handles.length && new Set(mapping.map(row => row.id)).size === handles.length);
      check(mapping.every((row, i) => row.handle === handles[i] && row.id === ids[i]?.id));
    }
    const posts = db.prepare('SELECT account, tweet, data FROM posts').all();
    return { original, posts, serverId: String(server_id), epoch: String(epoch), close: () => db.close() };
  } catch (error) {
    db.close();
    throw error;
  }
}

async function digest(file: string) {
  const hash = createHash('sha256');
  for await (const bytes of createReadStream(file)) hash.update(bytes);
  return hash.digest('hex');
}

async function inspect(file: string) {
  regular(file);
  const backup = await inspectBackup(archiveFile(file), undefined, true);
  for (const [hash, blob] of backup.blobs) {
    check(await sha256(await raster(new Blob([await blob.arrayBuffer()]))) === hash, 'INVALID_IMAGE');
  }
  return backup;
}

type Mapping = { handle: string; id: string }[];

// ブラウザの ID を固定 ID に直接流用しない。未設定は対応表に載せず、端末を登録できないようにする。
function accountHandles(data: ExportData) {
  const handles = new Set<string>();
  for (const account of data.accounts) {
    check(account.id === accountIdOf(account.handle) && /^[a-z0-9_]{1,15}$/.test(account.id), 'INVALID_HANDLE');
    handles.add(account.id);
  }
  for (const rows of [data.folders, data.bookmarks]) {
    for (const { accountId } of rows) {
      check(accountId && /^[a-z0-9_]{1,15}$/.test(accountId), 'UNRESOLVED_ACCOUNT');
      handles.add(accountId);
    }
  }
  return handles;
}

function populate(db: DatabaseSync, data: ExportData, mapping: Mapping) {
  const ids = new Map(mapping.map(row => [row.handle, row.id]));
  db.exec(SCHEMA);
  db.exec('PRAGMA defer_foreign_keys = ON');
  db.prepare('INSERT INTO metadata VALUES (?, ?)').run(randomUUID(), randomUUID());
  for (const { handle, id } of mapping) {
    db.prepare('INSERT INTO accounts VALUES (?)').run(id);
    if (handle !== UNKNOWN_ACCOUNT_ID) db.prepare('INSERT INTO account_links VALUES (?, ?)').run(id, handle);
  }
  const folder = db.prepare('INSERT INTO folders VALUES (?, ?, ?, ?)');
  for (const row of data.folders) {
    const accountId = ids.get(row.accountId!)!;
    check(!row.id.includes('\0') && row.id.length <= 128 && !row.parentId?.includes('\0'));
    folder.run(accountId, row.id, row.parentId ?? null, JSON.stringify({ ...row, accountId }));
  }
  const post = db.prepare('INSERT INTO posts VALUES (?, ?, ?, 1, ?)');
  const member = db.prepare('INSERT INTO memberships VALUES (?, ?, ?, ?)');
  for (const { folderIds, ...row } of data.bookmarks) {
    const accountId = ids.get(row.accountId)!;
    check(/^[0-9]{1,32}$/.test(row.tweetId));
    post.run(accountId, row.tweetId, randomUUID(), JSON.stringify({ ...row, accountId }));
    folderIds.forEach((id, position) => {
      check(!id.includes('\0'));
      member.run(accountId, row.tweetId, id, position);
    });
  }
}

function snapshot(db: DatabaseSync, original: ExportData, mapping: Mapping, before = true): ExportData {
  check(verifyDatabase(db) >= 3);
  const handles = new Map(mapping.map(row => [row.id, row.handle]));
  const links = db.prepare('SELECT id, handle FROM accounts LEFT JOIN account_links ON id = account ORDER BY accounts.rowid').all();
  check(handles.size === mapping.length);
  const profiles = new Map(original.accounts.map(a => [a.id, a]));
  const accounts: ExportData['accounts'] = [];
  if (before) check(handles.size === links.length);
  const seen = new Set<string>();
  for (const row of links) {
    const id = String(row.id);
    const old = handles.get(id);
    // 解除した旧ハンドルに新しい所有者がいる場合は、同一アカウントに合流させない。
    const handle = String(row.handle ?? old ?? UNKNOWN_ACCOUNT_ID);
    check(!seen.has(handle), 'AMBIGUOUS_ACCOUNT');
    seen.add(handle);
    if (before) check(old === handle && (row.handle !== null || old === UNKNOWN_ACCOUNT_ID));
    handles.set(id, handle);
    const profile = old && profiles.get(old);
    if (profile) {
      accounts.push(old === handle ? profile : { ...profile, id: handle, handle });
    } else if (old !== handle && handle !== UNKNOWN_ACCOUNT_ID) {
      accounts.push({ id: handle, handle, lastSeenAt: 0 });
    }
  }
  const folders = db.prepare('SELECT data FROM folders ORDER BY rowid').all().map(row => {
    const folder = JSON.parse(String(row.data));
    return { ...folder, accountId: handles.get(folder.accountId) };
  });
  const bookmarks = [];
  const rows = db.prepare(`
    SELECT p.data, (SELECT json_group_array(folder ORDER BY position)
      FROM memberships WHERE account = p.account AND tweet = p.tweet) AS ids
    FROM posts p ORDER BY p.rowid
  `);
  for (const row of rows.iterate()) {
    const post = JSON.parse(String(row.data));
    bookmarks.push({ ...post, accountId: handles.get(post.accountId), folderIds: JSON.parse(String(row.ids)) });
  }
  return validatePortableData({ ...original, accounts, folders, bookmarks });
}

function counts(data: ExportData) {
  const summaries = new Map<string, {
    handle: string; folders: number; posts: number; archived: number; quotes: number; memberships: number;
  }>();
  for (const handle of accountHandles(data)) {
    summaries.set(handle, { handle, folders: 0, posts: 0, archived: 0, quotes: 0, memberships: 0 });
  }
  for (const row of data.folders) summaries.get(row.accountId!)!.folders++;
  for (const row of data.bookmarks) {
    const summary = summaries.get(row.accountId)!;
    summary.posts++;
    summary.archived += Number(!!row.archived);
    summary.quotes += Number(!!row.snapshot.quote);
    summary.memberships += row.folderIds.length;
  }
  return [...summaries.values()];
}

function compare(db: DatabaseSync, data: ExportData, mapping: Mapping) {
  const result = snapshot(db, data, mapping);
  check(isDeepStrictEqual(data, result), 'READBACK_MISMATCH');
  return counts(result);
}

async function trial(file: string) {
  const backup = await inspect(file);
  const mapping = Array.from(accountHandles(backup.data), handle => ({ handle, id: randomUUID() }));
  const memory = new DatabaseSync(':memory:');
  try {
    transaction(memory, () => populate(memory, backup.data, mapping));
    const verified = compare(memory, backup.data, mapping);
    const pages = Number(memory.prepare('PRAGMA page_count').get()!.page_count);
    const size = Number(memory.prepare('PRAGMA page_size').get()!.page_size);
    const bytes = regular(file) + pages * size * 2 + 1024 * 1024;
    const report = {
      bytes, verified, images: backup.refs.size, uniqueImages: backup.blobs.size, missing: backup.missing,
      settings: !!backup.prefs,
    };
    return { backup, mapping, report };
  } finally {
    memory.close();
  }
}

/** 書き込み前に全件を SQLite の制約と照合し、必要容量を見積もる。 */
export async function preview(file: string, parent: string) {
  const { report } = await trial(file);
  capacity(parent, report.bytes);
  return report;
}

async function seal(dir: string) {
  const hash = createHash('sha256');
  for (const name of [pending, 'mapping.json']) {
    const file = join(dir, name);
    regular(file);
    hash.update(await digest(file));
  }
  return hash.digest('hex');
}

/** 画像を含む原本を世代ごとに保管する。承認前はサーバーから開けない。 */
export async function stage(file: string, parent: string) {
  privateDirectory(parent);
  const bytes = regular(file);
  capacity(parent, bytes);

  const dir = mkdtempSync(join(resolve(parent), 'postshelf-stage-'));
  try {
    const copy = join(dir, source);
    const input = await open(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    const hash = createHash('sha256');
    try {
      const info = await input.stat();
      check(info.isFile() && info.size === bytes);
      const stream = input.createReadStream();
      stream.on('data', chunk => hash.update(chunk));
      await pipeline(stream, createWriteStream(copy, { flags: 'wx', mode: 0o600, flush: true }));
    } finally {
      await input.close();
    }
    const { backup, mapping, report } = await trial(copy);
    capacity(dir, report.bytes - bytes);
    const path = join(dir, pending);
    writeFileSync(path, '', { flag: 'wx', mode: 0o600 });
    const db = new DatabaseSync(path);
    let identity;
    try {
      transaction(db, () => populate(db, backup.data, mapping));
      compare(db, backup.data, mapping);
      identity = db.prepare('SELECT server_id AS serverId, epoch FROM metadata').get();
    } finally {
      db.close();
    }
    const receipt = { ...identity, mapping, archive: hash.digest('hex'), proof: await libraryProof(backup.data) };
    writeFileSync(join(dir, 'mapping.json'), JSON.stringify(receipt), { flag: 'wx', mode: 0o600, flush: true });
    return { dir, ...identity, mapping, ...report, confirmation: await seal(dir) };
  } catch (error) {
    rmSync(dir, { recursive: true, force: true });
    throw error;
  }
}

type ExportMode = 'export' | 'export-db';

async function readOriginal(dir: string) {
  const map = join(dir, 'mapping.json');
  regular(map);
  const receipt = JSON.parse(readFileSync(map, 'utf8'));
  const mapping: Mapping = receipt.mapping;
  const archive = join(dir, source);
  regular(archive);
  check(receipt.archive === await digest(archive), 'ARCHIVE_CHANGED');
  return { receipt, mapping, backup: await inspect(archive) };
}

async function readGeneration(dir: string, mode: ExportMode | 'activate') {
  const before = mode === 'activate';
  const path = join(dir, before ? pending : active);
  const info = lstatSync(dir);
  check(info.isDirectory() && (!process.getuid || (info.uid === process.getuid() && !(info.mode & 0o077))));
  regular(path);
  // 通常の移行で原本を失った場合に、画像や設定の欠落を見逃さない。
  if (mode === 'export-db') {
    for (const name of [pending, source, 'mapping.json']) {
      check(!lstatSync(join(dir, name), { throwIfNoEntry: false }), 'MIGRATION_FILES_PRESENT');
    }
  }
  const original = mode === 'export-db' ? undefined : await readOriginal(dir);
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    db.exec('BEGIN');
    if (!original) {
      // 固定 ID をブラウザへ渡さず、現在の対応表だけから所有者を復元する。
      const data = snapshot(db, {
        app: 'PostShelf', version: 2, exportedAt: 0, accounts: [], folders: [], bookmarks: [],
      }, [], false);
      return { data, backup: undefined };
    }
    const { receipt, mapping, backup } = original;
    const data = snapshot(db, backup.data, mapping, before);
    const meta = db.prepare('SELECT server_id, epoch FROM metadata').get()!;
    check(receipt.serverId === meta.server_id && (!before || receipt.epoch === meta.epoch), 'GENERATION_CHANGED');
    if (before) check(isDeepStrictEqual(data, backup.data), 'READBACK_MISMATCH');
    return { data, backup };
  } finally {
    db.close();
  }
}

/** 確認した世代だけを公開する。既存の DB 名には上書きしない。 */
export async function activate(dir: string, confirmation: string) {
  check(!lstatSync(join(dir, active), { throwIfNoEntry: false }), 'ALREADY_ACTIVE');
  for (const name of [pending, active]) {
    for (const suffix of ['-wal', '-shm', '-journal']) {
      check(!lstatSync(join(dir, name + suffix), { throwIfNoEntry: false }), 'DATABASE_BUSY');
    }
  }
  check(confirmation === await seal(dir), 'CONFIRMATION_MISMATCH');
  const { data } = await readGeneration(dir, 'activate');
  const rows = counts(data);
  check(confirmation === await seal(dir), 'CONFIRMATION_MISMATCH');
  linkSync(join(dir, pending), join(dir, active));
  unlinkSync(join(dir, pending));
  return rows;
}

const json = (value: unknown) => new Blob([JSON.stringify(value)]);

type Preferences = ReturnType<typeof portableSettings>;
type Selection = 'none' | 'source' | { file: string };

function selectPreferences(choice: Selection, original?: Preferences) {
  if (choice === 'none') return { origin: 'none' };
  if (choice === 'source') {
    check(original, 'NO_SOURCE_SETTINGS');
    return { origin: 'source', prefs: original };
  }
  // 設定ファイルを丸ごと転記しない。通常版で復元できる項目と値だけを受け付ける。
  const stat = lstatSync(choice.file);
  check(stat.isFile() && stat.size <= 4 * 1024 * 1024, 'INVALID_SETTINGS_FILE');
  let raw;
  try {
    raw = JSON.parse(readFileSync(choice.file, 'utf8'));
  } catch {
    throw new Error('INVALID_SETTINGS_FILE');
  }
  check(raw?.format === preferencesFormat && Number.isSafeInteger(raw.capturedAt) &&
    raw.capturedAt > 0 && raw.capturedAt <= 8.64e15, 'INVALID_SETTINGS_FILE');
  const prefs = portableSettings(raw.settings);
  const capturedAt = raw.capturedAt;
  check(isDeepStrictEqual(raw, { format: preferencesFormat, capturedAt, settings: prefs }), 'INVALID_SETTINGS_FILE');
  return { origin: 'device', prefs, capturedAt };
}

function currentFolders(prefs: Preferences, data: ExportData) {
  const ids = new Set(data.folders.map(folder => folder.id));
  const views = [ALL_FOLDER_ID, INBOX_ID, RECENT_ID, ARCHIVE_ID];
  const last = prefs.lastFolderId;
  const available = (id: string) => ids.has(id) && !views.includes(id);
  return {
    ...prefs,
    lastFolderId: views.includes(last) || ids.has(last) ? last : ALL_FOLDER_ID,
    folderTreeCollapsed: (prefs.folderTreeCollapsed ?? []).filter(available),
    // 数字キーの途中に空きがあっても後続の割り当てを詰めない。
    triageKeyFolders: (prefs.triageKeyFolders ?? []).map(id => available(id) ? id : ''),
  };
}

/** 現在の保存内容を Chrome 復元形式で書き出す。DB 単体の出力は明示した場合だけ許可する。 */
export async function exportGeneration(
  dir: string, output: string, mode: ExportMode = 'export', choice?: Selection,
) {
  check(!lstatSync(output, { throwIfNoEntry: false }), 'OUTPUT_EXISTS');
  const { data, backup } = await readGeneration(dir, mode);
  if (mode === 'export-db') {
    // 自分で出力したファイルを次回の移行原本と取り違えない。別名で参照した親も照合する。
    outsideServer(dir, dirname(output));
  }
  const selected = selectPreferences(choice ?? (backup?.prefs ? 'source' : 'none'), backup?.prefs);
  return writeGeneration(output, data, selected, backup);
}

async function writeGeneration(
  output: string, data: ExportData, selected: ReturnType<typeof selectPreferences>,
  backup?: Pick<Awaited<ReturnType<typeof inspect>>, 'refs' | 'blobs'>,
) {
  const verifiedCounts = counts(data);
  data.exportedAt = Date.now();
  const posts = json(data);
  const prefs = selected.prefs && currentFolders(selected.prefs, data);
  const original = selected.prefs;
  const removedFolderReferences = original && prefs
    ? Number(original.lastFolderId !== undefined && original.lastFolderId !== prefs.lastFolderId) +
      (original.folderTreeCollapsed?.length ?? 0) - prefs.folderTreeCollapsed.length +
      (original.triageKeyFolders ?? []).filter((id, index) => id && !prefs.triageKeyFolders[index]).length
    : 0;
  const settings = prefs && json(prefs);
  const refs = backup ? referencedImages(data, backup.refs) : new Map<string, string>();
  // 異なる画像キーで同じ実体を共有することがある。容量と出力はハッシュ単位で数える。
  const hashes = new Set(refs.values());
  const blobs = backup ? [...backup.blobs].filter(([hash]) => hashes.has(hash)) : [];
  const manifest = json({
    app: 'PostShelf', version: 1, images: [...refs], failed: 0,
    bookmarks: await sha256(posts), settings: settings ? await sha256(settings) : null,
  });
  const images = blobs.reduce((n, [, blob]) => n + blob.size + 512, 0);
  capacity(dirname(output), posts.size + (settings?.size ?? 0) + manifest.size + images + 4096);
  const temp = output + '.' + randomUUID() + '.partial';
  const file = await open(temp, 'wx', 0o600);
  try {
    const zip = new PortableZip(async blob => {
      for (let offset = 0; offset < blob.size; offset += 1024 * 1024) {
        await file.writeFile(new Uint8Array(await blob.slice(offset, offset + 1024 * 1024).arrayBuffer()));
      }
    });
    await zip.add('bookmarks.json', posts);
    if (settings) await zip.add('settings.json', settings);
    for (const [hash, image] of blobs) {
      await zip.add('images/' + hash, new Blob([await image.arrayBuffer()]));
    }
    await zip.add('manifest.json', manifest);
    await zip.finish();
    await file.sync();
    await file.close();
    const verified = await inspect(temp);
    check(isDeepStrictEqual(verified.data, data) &&
      isDeepStrictEqual(verified.prefs, prefs) && isDeepStrictEqual(verified.refs, refs), 'READBACK_MISMATCH');
    linkSync(temp, output);
    return {
      verified: verifiedCounts, images: verified.refs.size, missing: verified.missing, settings: !!verified.prefs,
      settingsSource: selected.origin, settingsCapturedAt: selected.capturedAt ?? null, removedFolderReferences,
    };
  } finally {
    await file.close();
    rmSync(temp, { force: true });
  }
}

function privateDirectory(parent: string) {
  const root = lstatSync(parent);
  check(root.isDirectory() && (!process.getuid || (root.uid === process.getuid() && !(root.mode & 0o022))),
    'PRIVATE_DIRECTORY_REQUIRED');
}

function imageInventory(dir: string, db: DatabaseSync, catalog?: Catalog) {
  if (!catalog) return null;
  const index = new DatabaseSync(join(dir, 'images.sqlite'), { readOnly: true });
  try {
    if (index.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='transfers'").get()) {
      check(!index.prepare('SELECT 1 FROM transfers WHERE done=0 AND expires>?').get(Date.now()), 'TRANSFER_PENDING');
    }
  } finally {
    index.close();
  }
  return imageSummary(db, catalog);
}

function imageSummary(db: DatabaseSync, catalog: Catalog) {
  const counts = selectLive(db, catalog);
  const byKey = new Map<string, { account: string; hash: string }[]>();
  for (const { key, account, hash } of catalog.links) {
    const rows = byKey.get(key) ?? [];
    rows.push({ account, hash });
    byKey.set(key, rows);
  }
  const conflicts = [...byKey].filter(([, rows]) => rows.some(row => row.hash !== rows[0].hash))
    .map(([key, options]) => ({ key, options, selected: null as string | null }));
  // 旧索引から読むときに仮発行するプロフィールの世代は照合に使わない。
  const profiles = catalog.profiles.map(row => [row.account, row.key]);
  const proof = createHash('sha256').update(JSON.stringify([profiles, catalog.links])).digest('hex');
  return { ...counts, proof, conflicts };
}

function inventory(
  dir: string, db: DatabaseSync, devices: DatabaseSync, confirmed: boolean, catalog?: Catalog,
) {
  const { server_id: serverId, epoch } = db.prepare('SELECT server_id,epoch FROM metadata').get()!;
  const accounts = db.prepare(`
    SELECT id,handle,coalesce(max(seq),0) AS cursor FROM accounts
    LEFT JOIN account_links ON id=account_links.account LEFT JOIN changes ON id=changes.account
    GROUP BY id ORDER BY id`).all().map(row => ({ ...row }));
  const rows = devices.prepare(`
    SELECT id,name,account,state,json_extract(realm,'$[1]') AS epoch FROM devices
    WHERE json_extract(realm,'$[0]')=? AND role='browser' ORDER BY id
  `).all(serverId);
  return {
    serverId, epoch, accounts, images: imageInventory(dir, db, catalog),
    writesStopped: confirmed, allProfilesChecked: confirmed,
    ...(rows.some(row => row.epoch === epoch) ? {} : { noCurrentRegistrationsConfirmed: confirmed }),
    devices: rows.map(row => ({
      ...row, checked: confirmed, pending: confirmed ? 0 : null, conflicts: confirmed ? 0 : null,
    })),
  };
}

/** 端末でしか分からない件数は未記入にする。解除済みの登録も省かない。 */
export function rollbackPlan(dir: string, file: string) {
  outsideServer(dir, dirname(file));
  privateDirectory(dirname(file));
  const library = join(dir, active);
  const auth = join(dir, 'devices.sqlite');
  regular(library);
  regular(auth);
  const db = new DatabaseSync(library);
  try {
    db.exec('PRAGMA trusted_schema = OFF; BEGIN IMMEDIATE');
    const devices = new DatabaseSync(auth);
    try {
      devices.exec('PRAGMA trusted_schema = OFF; BEGIN IMMEDIATE');
      const plan = inventory(dir, db, devices, false, captureCatalog(dir));
      writeFileSync(file, JSON.stringify(plan, null, 2), { flag: 'wx', mode: 0o600 });
      return { registrations: plan.devices.length };
    } finally {
      devices.close();
    }
  } finally {
    db.close();
  }
}

function outsideServer(dir: string, parent: string) {
  const path = relative(realpathSync(dir), realpathSync(parent));
  check(isAbsolute(path) || path === '..' || path.startsWith('..' + sep), 'OUTPUT_INSIDE_SERVER');
}

function liveReferences(db: DatabaseSync, data: ExportData, choices: Map<string, string>, catalog?: Catalog) {
  const refs = new Map<string, string>();
  if (catalog) {
    const handles = new Map(db.prepare('SELECT account,handle FROM account_links').all()
      .map(row => [row.account, row.handle]));
    for (const { account, key } of catalog.profiles) {
      const profile = data.accounts.find(row => row.id === handles.get(account));
      check(profile, 'PROFILE_MISMATCH');
      profile.avatar = key;
    }
    for (const { key, hash } of catalog.links) {
      // 旧版の画像キーにはアカウントの区別がない。
      if (choices.has(key) && choices.get(key) !== hash) continue;
      refs.set(key, hash);
    }
    check(referencedImages(data, refs).size === refs.size, 'IMAGE_REFERENCE_MISMATCH');
  }
  return refs;
}

async function savedImages(
  root: string, db: DatabaseSync, expected: ReturnType<typeof imageInventory>, refs: Map<string, string>,
) {
  const blobs = new Map<string, Blob>();
  const path = join(root, 'images.json');
  check(Boolean(lstatSync(path, { throwIfNoEntry: false })) === !!expected, 'IMAGE_INDEX_REQUIRED');
  if (expected) {
    const catalog: Catalog = JSON.parse(readFileSync(path, 'utf8'));
    check(isDeepStrictEqual(imageSummary(db, catalog), expected), 'INVENTORY_CHANGED');
    for (const hash of new Set(refs.values())) blobs.set(hash, await openAsBlob(join(root, 'images', hash)));
  }
  return { refs, blobs };
}

/** 全登録の申告を再照合し、同世代の退避から旧版用のファイルを一組だけ公開する。 */
export async function rollback(dir: string, parent: string, report: string, choice: Selection) {
  privateDirectory(parent);
  outsideServer(dir, parent);
  regular(report);
  const submitted = JSON.parse(readFileSync(report, 'utf8').replace(/^\uFEFF/, ''));
  const auth = join(dir, 'devices.sqlite');
  regular(auth);
  return withFrozenLibrary(join(dir, active), parent, async (db, save) => {
    const devices = new DatabaseSync(auth);
    try {
      devices.exec('PRAGMA trusted_schema = OFF; BEGIN IMMEDIATE');
      const catalog = captureCatalog(dir);
      const expected = inventory(dir, db, devices, true, catalog);
      check(submitted?.serverId === expected.serverId && submitted.epoch === expected.epoch &&
        isDeepStrictEqual(submitted.accounts, expected.accounts) && submitted.images?.proof === expected.images?.proof,
        'INVENTORY_CHANGED');
      const choices = new Map<string, string>();
      for (const [i, row] of (expected.images?.conflicts ?? []).entries()) {
        const selected = submitted.images?.conflicts?.[i]?.selected;
        check(row.options.some(option => option.hash === selected), 'IMAGE_CONFLICT');
        choices.set(row.key, selected);
        submitted.images.conflicts[i].selected = null;
      }
      check(isDeepStrictEqual(submitted, expected), 'UNCONFIRMED_DEVICES');
      const mode = lstatSync(join(dir, source), { throwIfNoEntry: false }) ? 'export' : 'export-db';
      const { data, backup } = await readGeneration(dir, mode);
      const selected = selectPreferences(choice, backup?.prefs);
      const refs = liveReferences(db, data, choices, catalog);
      if (backup) {
        for (const key of referencedImages(data, backup.refs).keys()) {
          check(refs.has(key), 'IMAGE_INDEX_INCOMPLETE');
        }
      }
      const snapshotPath = await save();
      const images = await savedImages(dirname(snapshotPath), db, expected.images, refs);
      const temp = mkdtempSync(join(resolve(parent), '.rollback-'));
      const output = join(resolve(parent), 'rollback-' + randomUUID());
      try {
        const result = await writeGeneration(join(temp, 'library.postshelf'), data, selected, images);
        const posts = join(temp, 'bookmarks.json');
        writeFileSync(posts, JSON.stringify(data), { mode: 0o600, flag: 'wx', flush: true });
        check(isDeepStrictEqual(JSON.parse(readFileSync(posts, 'utf8')), data), 'READBACK_MISMATCH');
        renameSync(temp, output);
        return { snapshotPath, output, ...result };
      } catch (error) {
        rmSync(temp, { recursive: true, force: true });
        throw error;
      }
    } finally {
      devices.close();
    }
  });
}
