import { McpBridge } from '../src/background/mcpbridge';
import { updateSettings } from '../src/shared/settings';
import { connectListening, rpc as nativeRpc, setup as setupNative } from './mcp-port';
import type { FolderEdit } from '../src/shared/libraryAccess';
import { COLORS, ICONS } from '../src/shared/libraryModels';
import { request } from 'node:http';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { DatabaseSync } from 'node:sqlite';
import { statfsSync, utimesSync } from 'node:fs';
import { existsSync, mkdtempSync, openAsBlob, readdirSync, rmSync, rmdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { imageTransfer } from '../server/chrome/imageTransfer';
import { sha256 } from '../src/shared/backup';
import { capturePost } from '../server/chrome/snapshot';
import { exportGeneration } from '../server/migration';
import { inspectBackup } from '../src/shared/backup';
import type { Snapshot } from '../src/shared/libraryModels';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { IDBFactory } from 'fake-indexeddb';
import { managerBackend } from '../server/chrome/managerBackend';
import { bulkChanges, pendingAccounts, pendingCount, synchronize, type Pending, type Change } from '../server/chrome/sync';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { temporaryDatabaseCleanup, withCleanup } from '../server/cleanup.mjs';
import { maintain } from '../server/src/maintenance';
import { verifyDatabase } from '../server/src/recovery';
import { Devices } from '../server/src/devices';
import { listen } from '../server/src/listener';
import { SqliteLibrary } from '../server/src/sqlite';
import { addCollected, listBookmarksOf } from '../src/shared/storage';
import { installChromeMock } from './chrome-mock';
import type { Page } from '../server/chrome/session';
import { seedBookmarks } from './stored-bookmarks';

const origin = 'chrome-extension://' + 'a'.repeat(32);
const snapshot = { author: '見本', handle: '@sample_post', text: '春のＡＢＣと桜', media: [] };
const input = {
  tweetId: '100', handle: 'sample_a',
  snapshot: { ...snapshot, quote: { author: '見本', handle: '@sample_quote', text: '花見' }, truncated: true },
};
const list = { account: 'a', query: '', folder: '', offset: 0 };
let library: SqliteLibrary;
let dir: string;
let devices: Devices;
let db: DatabaseSync;
let endpoint: string;
let token: string;
let meta: { serverId: string; epoch: string };

async function post(path: string, data: unknown, credential = token, browser = true) {
  return fetch(endpoint + '/v1/' + path, {
    method: 'POST',
    headers: {
      ...(browser ? { Origin: origin } : {}),
      'Content-Type': 'application/json',
      Authorization: 'Bearer ' + credential,
    },
    body: JSON.stringify(data),
  });
}

async function register(scopes: string, agent = false) {
  const grant = devices.issue('sample', agent ? 'agent' : 'browser', 'a', scopes, endpoint, agent ? '-' : origin, 1);
  const fields = { name: 'sample', endpoint, account: 'a' };
  const response = await post('pair', fields, grant.code, !agent);
  expect(response.status).toBe(200);
  return { ...grant, token: (await response.json()).token as string };
}

function operation(kind: string, data: unknown, base: unknown = null) {
  return { ...meta, account: 'a', operation: randomUUID(), kind, input: data, base };
}

beforeEach(async ({ onTestFinished }) => {
  dir = mkdtempSync(join(tmpdir(), 'postshelf-chrome-'));
  const file = join(dir, 'library.sqlite');
  library = new SqliteLibrary(file);
  db = new DatabaseSync(file);
  db.exec(`INSERT INTO accounts VALUES ('a'), ('b');
    INSERT INTO account_links VALUES ('a','sample_a'), ('b','sample_b')`);
  devices = new Devices(':memory:', db);
  const server = await listen(devices, 0, undefined, library);
  onTestFinished(async () => {
    server.close();
    await once(server, 'close');
    await withCleanup(() => devices.close(), () => db.close(), () => library.close(),
      () => rmSync(join(dir, 'backup.json'), { force: true }),
      ...temporaryDatabaseCleanup(join(dir, 'image-guard.sqlite')),
      ...temporaryDatabaseCleanup(file), ...temporaryDatabaseCleanup(join(dir, 'images.sqlite')),
      () => rmSync(join(dir, 'images'), { recursive: true, force: true }), () => rmdirSync(dir));
  });
  const addr = server.address();
  if (!addr || typeof addr === 'string') throw new Error('NO_PORT');
  endpoint = 'http://127.0.0.1:' + addr.port;
  token = (await register('read,save,classify')).token;
  const { serverId, epoch, api } = await (await post('library', list)).json();
  expect(api).toBe(1);
  meta = { serverId, epoch };
});

it('X からの分類付き保存は両権限と対応版を必要とし、所属まで一度だけ確定する', async () => {
  const { id } = await (await post('operations', operation('create', { name: '春', parentId: null }))).json();
  const save = operation('save', { ...input, folderIds: [id], parents: [[]] });
  const body = { ...save, writeApi: 1, durable: true };
  const limited = await register('read,save');
  expect((await post('operations', save)).status).toBe(400);
  expect((await post('operations', body, limited.token)).status).toBe(403);
  expect((await post('operations', body)).status).toBe(200);
  expect((await post('operations', body)).status).toBe(200);
  const result = await (await post('library', list)).json();
  expect(result.posts.map((p: { folderIds: string[] }) => p.folderIds)).toEqual([[id]]);
});

it('選択後に親が変わった保存も分類も拒否し、無関係な更新は許す', async () => {
  const create = async (name: string, parentId: string | null) =>
    (await (await post('operations', operation('create', { name, parentId }))).json()).id;
  const parent = await create('春', null);
  const child = await create('桜', parent);
  const send = (op: object) => post('operations', { ...op, writeApi: 1, durable: true });
  const data = { ...input, folderIds: [child], parents: [[]] };
  expect((await send(operation('save', data))).status).toBe(409);
  expect(library.version('a', '100')).toBeFalsy();
  await create('秋', null);
  expect((await send(operation('save', { ...data, parents: [[parent]] }))).status).toBe(200);
  const base = library.version('a', '100');
  const edit = { tweetId: '100', folderIds: [child], parents: [[]] };
  expect((await send(operation('classify', edit, base))).status).toBe(409);
  expect((await (await post('library', list)).json()).posts[0].folderIds.sort()).toEqual([parent, child].sort());
});

const key = 'https://pbs.twimg.com/media/sample.png';
const sample = new Blob([Buffer.from('R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==', 'base64'),
  new Uint8Array(140000)]);

async function imageTarget() {
  await library.account('a').save({
    tweetId: '100', folderIds: [], snapshot: { ...snapshot, url: '', media: [key] },
  });
  return { tweet: '100', key, ...library.version('a', '100')! };
}

vi.mock('node:fs', async importOriginal => {
  const fs = await importOriginal<typeof import('node:fs')>();
  return { ...fs, statfsSync: vi.fn(fs.statfsSync) };
});

async function uploadStart() {
  const target = await imageTarget();
  return { ...meta, account: 'a', ...target, imageApi: 1, action: 'start', upload: true,
    bytes: sample.size, hash: await sha256(sample) };
}

async function imageSend(body: object, credential = token) {
  const response = await post('images', { ...meta, account: 'a', ...body }, credential);
  if (!response.ok) throw new Error(String(response.status));
  return response.json();
}

it.each([true, false])('転送中の切断後は検査済みの区間を再送しない（追加 %s）', async upload => {
  const target = await imageTarget();
  if (!upload) await imageTransfer(imageSend, target, sample)();
  const sent: number[] = [];
  const resume = imageTransfer(async body => {
    if ('part' in body) {
      sent.push(Number(body.part));
      if (sent.length === 2) throw new Error('OFFLINE');
    }
    return imageSend(body);
  }, target, upload ? sample : undefined);
  await expect(resume()).rejects.toThrow('OFFLINE');
  if (upload) await expect(imageTransfer(imageSend, target)()).rejects.toThrow('404');
  const result = await resume();
  expect(sent).toEqual([0, 1, 1]);
  expect(await sha256(result)).toBe(await sha256(sample));
  expect(readdirSync(join(dir, 'images'))).toEqual([await sha256(sample)]);
});

it('途中まで受け取った区間は予約期限後に予約と一緒に回収する', async () => {
  const target = await imageTarget();
  const submit = imageTransfer(async body => {
    if ('part' in body && body.part === 1) throw new Error('OFFLINE');
    return imageSend(body);
  }, target, sample);
  await expect(submit()).rejects.toThrow('OFFLINE');
  const index = new DatabaseSync(join(dir, 'images.sqlite'));
  const file = join(dir, 'library.sqlite');
  try {
    expect(() => maintain(file, true)).toThrow('TRANSFER_IN_PROGRESS');
    expect(index.prepare('SELECT count(*) AS n FROM parts').get()?.n).toBe(1);
    index.exec('UPDATE transfers SET expires = 0');
    maintain(file, true);
    expect(index.prepare('SELECT 1 FROM parts').get()).toBeUndefined();
    expect(index.prepare('SELECT 1 FROM transfers').get()).toBeUndefined();
  } finally {
    index.close();
  }
});

it('表示中断時に取得の予約を解放する', async () => {
  const target = await imageTarget();
  await imageTransfer(imageSend, target, sample)();
  const controller = new AbortController();
  const actions: string[] = [];
  const run = imageTransfer(async body => {
    if ('action' in body) {
      actions.push(String(body.action));
      if (body.action === 'part') controller.abort();
    }
    return imageSend(body);
  }, target, undefined, controller.signal);
  await expect(run()).rejects.toThrow();
  expect(actions).toEqual(['start', 'status', 'part', 'cancel']);
});

it('投稿削除後でも同じ登録だけが予約を取り消せる', async () => {
  const start = await uploadStart();
  const { id } = await imageSend(start);
  const other = await register('read,save');
  const cancel = { ...start, id, action: 'cancel' };
  library.apply('a', randomUUID(), { kind: 'delete', input: { tweetId: '100' }, base: library.version('a', '100')! });
  await expect(imageSend(cancel, other.token)).rejects.toThrow('409');
  expect(await imageSend(cancel)).toEqual({ cancelled: true });
});

it('本人のアイコン変更で旧版を無効化し、読み取り登録には変更させない', async () => {
  const profile = { action: 'profile', imageApi: 1 };
  const key = 'https://pbs.twimg.com/profile_images/sample.jpg';
  const read = await register('read');
  await expect(imageSend({ ...profile, key }, read.token)).rejects.toThrow('403');
  expect((await imageSend(profile)).profile).toBeNull();
  const result = await imageSend({ ...profile, key });
  const ref = { ...result.profile, tweet: '', revision: 1 };
  await imageTransfer(imageSend, ref, sample)();
  expect(await sha256(await imageTransfer(body => imageSend(body, read.token), ref)())).toBe(await sha256(sample));
  await imageSend({ ...profile, key: key + '2' });
  await expect(imageTransfer(imageSend, ref)()).rejects.toThrow('409');
});

it('逆順・重複を許し、区間の改変・欠落・範囲外を拒否し、確定結果を再取得する', async () => {
  const start = await uploadStart();
  const { id, chunk } = await imageSend(start);
  const request = { ...start, id };
  const part = async (n: number, blob: Blob) => imageSend({
    ...request, action: 'part', part: n, digest: await sha256(blob), data: Buffer.from(await blob.arrayBuffer()).toString('base64'),
  });
  const finish = () => imageSend({ ...request, action: 'finish' });
  await part(1, sample.slice(chunk));
  await part(1, sample.slice(chunk));
  await expect(part(1, new Blob(['x', sample.slice(chunk + 1)]))).rejects.toThrow('409');
  await expect(part(2, sample)).rejects.toThrow('400');
  await expect(finish()).rejects.toThrow('409');
  await part(0, sample.slice(0, chunk));
  expect(await finish()).toEqual({ done: true });
  expect(await finish()).toEqual({ done: true });
  expect(await imageSend({ ...request, action: 'status' })).toEqual({ done: true, parts: [] });
});

it('画像の登録・世代・投稿の版・対象キーと読み書き権限を照合する', async () => {
  const start = await uploadStart();
  const read = await register('read');
  const agent = await register('read', true);
  await expect(imageSend(start, read.token)).rejects.toThrow('403');
  const { hash, bytes, ...readTarget } = start;
  await expect(imageSend({ ...readTarget, upload: false }, agent.token)).rejects.toThrow('401');
  await expect(imageSend({ ...start, account: 'b' })).rejects.toThrow('403');
  await expect(imageSend({ ...start, key: key + 'x' })).rejects.toThrow('403');
  await expect(imageSend({ ...start, imageApi: 2 })).rejects.toThrow('400');
  const writer = await register('read,save');
  const { id } = await imageSend(start, writer.token);
  const check = { ...start, id, action: 'status' };
  await expect(imageSend(check)).rejects.toThrow('409');
  await expect(imageSend({ ...check, epoch: 'old' }, writer.token)).rejects.toThrow('409');
  await expect(imageSend({ ...check, revision: 2 }, writer.token)).rejects.toThrow('409');
  devices.revoke(writer.id);
  await expect(imageSend(check, writer.token)).rejects.toThrow('401');
});

it('画像の予約で空き容量とサーバー全体の件数・総量を検査する', async () => {
  const start = await uploadStart();
  vi.mocked(statfsSync).mockReturnValueOnce({ ...statfsSync(dir, { bigint: true }), bavail: 0n });
  await expect(imageSend(start)).rejects.toThrow('507');
  const db = new DatabaseSync(join(dir, 'images.sqlite'));
  try {
    const insert = db.prepare('INSERT INTO transfers(id,owner,hash,bytes,expires) VALUES(?,?,?,?,?)');
    for (const [count, bytes] of [[128, 1], [8, 32 * 1024 * 1024]]) {
      db.exec('BEGIN');
      for (let i = 0; i < count; i++) {
        insert.run(randomUUID(), JSON.stringify(['other' + i]), start.hash, bytes, Date.now() + 60000);
      }
      db.exec('COMMIT');
      await expect(imageSend(start)).rejects.toThrow('429');
      db.exec('DELETE FROM transfers');
    }
    expect(await imageSend(start)).toHaveProperty('id');
  } finally {
    db.close();
  }
});

it('別端末との同時確定と応答消失後の再開で実体と参照を増やさない', async () => {
  const target = await imageTarget();
  const other = await register('read,save');
  const first = imageTransfer(async body => {
    const result = await imageSend(body);
    if ('action' in body && body.action === 'finish') throw new Error('OFFLINE');
    return result;
  }, target, sample);
  const second = imageTransfer(body => imageSend(body, other.token), target, sample);
  await Promise.all([expect(first()).rejects.toThrow('OFFLINE'), second()]);
  await first();
  const index = new DatabaseSync(join(dir, 'images.sqlite'), { readOnly: true });
  try {
    expect(index.prepare('SELECT count(*) AS n FROM refs').get()?.n).toBe(1);
    expect(readdirSync(join(dir, 'images'))).toEqual([await sha256(sample)]);
  } finally {
    index.close();
  }
  const changed = new Blob([sample, 'x']);
  await expect(imageTransfer(imageSend, target, changed)()).rejects.toThrow('409');
});

it.each(['delete', 'epoch', 'revoke', 'hash'])('画像転送の確定直前の変更を拒否する（%s）', async change => {
  const target = await imageTarget();
  const writer = await register('read,save');
  const send = async (body: object) => {
    if (change === 'hash') Object.assign(body, { hash: '0'.repeat(64) });
    if ('action' in body && body.action === 'finish') {
      if (change === 'delete') {
        const base = library.version('a', '100')!;
        library.apply('a', randomUUID(), { kind: 'delete', input: { tweetId: '100' }, base });
      }
      if (change === 'epoch') db.prepare('UPDATE metadata SET epoch = ?').run(randomUUID());
      if (change === 'revoke') devices.revoke(writer.id);
    }
    const result = await imageSend(body, writer.token);
    if (change === 'hash' && result.hash) result.hash = await sha256(sample);
    return result;
  };
  // 復元世代が変わると登録自体が失効し、画像の版照合より先に拒否される。
  const status = { delete: '409', epoch: '401', revoke: '401', hash: '400' }[change];
  await expect(imageTransfer(send, target, sample)()).rejects.toThrow(status);
  const index = new DatabaseSync(join(dir, 'images.sqlite'), { readOnly: true });
  try {
    expect(index.prepare('SELECT count(*) AS n FROM refs').get()?.n).toBe(0);
  } finally {
    index.close();
  }
});

it('画像転送で他アカウントの同じ投稿と同じキーから実体を読めない', async () => {
  const target = await imageTarget();
  await imageTransfer(imageSend, target, sample)();
  await library.account('b').save({
    tweetId: '100', folderIds: [], snapshot: { ...snapshot, url: '', media: [key] },
  });
  const grant = devices.issue('second', 'browser', 'b', 'read', endpoint, origin, 1);
  const response = await post('pair', { name: 'second', account: 'b', endpoint }, grant.code);
  const other = (await response.json()).token;
  const read = imageTransfer(body => imageSend({ ...body, account: 'b' }, other), {
    ...target, ...library.version('b', '100')!,
  });
  await expect(read()).rejects.toThrow('404');
});

it('移行原本に対する索引がなければ転送を宣言せず、空の索引でも受け付けない', async () => {
  const start = await uploadStart();
  const path = join(dir, 'source.postshelf');
  const index = join(dir, 'images.sqlite');
  writeFileSync(path, '');
  try {
    const totals = async () => (await post('library', { account: 'a', totals: true })).json();
    expect((await totals()).imageApi).toBeUndefined();
    await expect(imageSend(start)).rejects.toThrow('409');
    expect(existsSync(index)).toBe(false);
    writeFileSync(index, '');
    await expect(imageSend(start)).rejects.toThrow('409');
    const old = new DatabaseSync(index);
    old.exec('CREATE TABLE generation(server TEXT, epoch TEXT)');
    old.prepare('INSERT INTO generation VALUES (?, ?)').run(meta.serverId, meta.epoch);
    old.close();
    await expect(imageSend(start)).rejects.toThrow('409');
  } finally {
    unlinkSync(path);
  }
});

it('引用の写真・動画サムネイル・アイコンを同じ規則で転送する', async () => {
  const avatar = key + 'avatar';
  const videoPoster = key + 'video';
  const quote = { ...snapshot, media: [key], avatar, videoPoster, hasVideo: true as const };
  await library.account('a').save({
    tweetId: '100', folderIds: [], snapshot: { ...snapshot, url: '', quote },
  });
  for (const url of [key, avatar, videoPoster]) {
    const target = { tweet: '100', key: url, ...library.version('a', '100')! };
    await imageTransfer(imageSend, target, sample)();
    expect(await sha256(await imageTransfer(imageSend, target)())).toBe(await sha256(sample));
  }
  expect(readdirSync(join(dir, 'images'))).toHaveLength(1);
});

it('画像転送の予約を取り消して再利用し、未知の項目を拒否する', async () => {
  const start = await uploadStart();
  await expect(imageSend({ ...start, extra: true })).rejects.toThrow('400');
  const { id } = await imageSend(start);
  expect(await imageSend({ ...start, id, action: 'cancel' })).toEqual({ cancelled: true });
  expect((await imageSend(start)).id).not.toBe(id);
});

it('2件の予約後は上限で拒否し、期限経過後に旧転送を破棄して再開する', async () => {
  const start = await uploadStart();
  const { id } = await imageSend(start);
  await imageSend({ ...start, hash: '1'.repeat(64) });
  await expect(imageSend({ ...start, hash: '2'.repeat(64) })).rejects.toThrow('429');
  const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 16 * 60000);
  try {
    await expect(imageSend({ ...start, action: 'status', id })).rejects.toThrow('409');
    expect((await imageSend(start)).id).not.toBe(id);
  } finally {
    clock.mockRestore();
  }
});

it('新規保存は再送しても一度だけ確定し、別アカウントの同じ ID を検索結果に混ぜない', async () => {
  await library.account('b').save({
    tweetId: '100', folderIds: [], snapshot: { ...snapshot, url: 'https://x.com/sample_post/status/100' },
  });
  const request = operation('save', input);
  expect((await post('operations', request)).status).toBe(200);
  expect((await post('operations', request)).status).toBe(200);
  expect((await post('operations', { ...request, input: { ...input, tweetId: '101' } })).status).toBe(409);
  expect((await post('operations', operation('save', input))).status).toBe(409);
  const result = await (await post('library', { ...list, query: 'abc 桜', folder: 'inbox' })).json();
  expect(result.posts).toHaveLength(1);
  expect(result.posts[0]).toMatchObject({ accountId: 'a', folderIds: ['inbox'], version: { revision: 1 } });
  expect((await (await post('library', { ...list, query: '海' })).json()).posts).toEqual([]);
});

it('分類は本文と祖先を保ち、古い版・別フォルダへの操作を取り消す', async () => {
  const create = async (name: string, parentId: string | null) => {
    const response = await post('operations', operation('create', { name, parentId }));
    expect(response.status).toBe(200);
    return (await response.json()).id;
  };
  const parent = await create('春', null);
  const child = await create('桜', parent);
  const other = await library.account('b').createFolder({ name: '他' });
  await post('operations', operation('save', input));
  const base = library.version('a', '100');
  const classify = (ids: string[]) => operation('classify', { tweetId: '100', folderIds: ids }, base);
  expect((await post('operations', classify([other.id]))).status).toBe(400);
  const request = classify([child]);
  expect((await post('operations', request)).status).toBe(200);
  expect((await post('operations', request)).status).toBe(200);
  expect((await post('operations', classify([]))).status).toBe(409);
  const result = await (await post('library', { ...list, folder: parent })).json();
  expect(result.posts[0].folderIds.sort()).toEqual([parent, child].sort());
  expect(result.posts[0].snapshot).toMatchObject(input.snapshot);
  const quotes = await (await post('library', { ...list, query: '花見' })).json();
  expect(quotes.posts).toHaveLength(1);
});

it('権限と対象を端末側の申告に任せず、未許可の操作は記録を変更しない', async () => {
  const read = await register('read');
  const classify = await register('read,classify');
  const agent = await register('read,classify', true);
  const request = operation('save', input);
  expect((await post('library', { ...list, account: 'b' })).status).toBe(403);
  expect((await post('library', list, agent.token, false)).status).toBe(401);
  expect((await post('operations', request, classify.token)).status).toBe(403);
  expect((await post('operations', operation('create', { name: '春', parentId: null }), read.token)).status).toBe(403);
  expect((await post('operations', { ...request, account: 'b' })).status).toBe(403);
  expect((await post('operations', { ...request, epoch: 'other' })).status).toBe(409);
  expect((await post('operations', operation('save', { ...input, handle: 'sample_b' }))).status).toBe(403);
  devices.revoke(read.id);
  expect((await post('library', list, read.token)).status).toBe(401);
  expect(library.changes('a', 0)).toEqual([]);
  expect(library.changes('b', 0)).toEqual([]);
});

it('過大な本文や任意の URL を拒否し、画面の文字列を監査ログに含めない', async () => {
  for (const data of [{ text: 'x'.repeat(50001) }, { media: ['https://example.invalid/'] }, { url: 'file:///a' }]) {
    const request = operation('save', { ...input, snapshot: { ...snapshot, ...data } });
    expect((await post('operations', request)).status).toBe(400);
  }
  expect((await post('library', { ...list, query: 'x'.repeat(262144) })).status).toBe(413);
  await post('operations', operation('save', input));
  expect(JSON.stringify(devices.audit())).not.toContain(snapshot.text);
});

it('保存日時が同じでもページの重複を避け、アーカイブを除外する', async () => {
  for (let i = 1; i <= 27; i++) {
    await library.account('a').save({
      tweetId: String(i), folderIds: [], snapshot: { ...snapshot, url: 'https://x.com/sample_post/status/' + i },
    });
  }
  db.exec(`UPDATE posts SET data = json_set(data, '$.savedAt', 1);
    UPDATE posts SET data = json_set(data, '$.archived', json('true')) WHERE tweet = '27';
    DELETE FROM memberships WHERE tweet = '27'`);
  const first = await (await post('library', list)).json();
  const second = await (await post('library', { ...list, offset: 25 })).json();
  expect(first.posts).toHaveLength(25);
  expect(first.more).toBe(true);
  expect(first.posts[0].tweetId).toBe('1');
  expect(second.posts.map((p: { tweetId: string }) => p.tweetId)).toEqual(['26']);
  expect(second.more).toBe(false);
});

it('Origin・サーバー ID・ハンドルが異なる場合は拒否する', async () => {
  const response = await fetch(endpoint + '/v1/library', {
    method: 'POST',
    headers: {
      Origin: 'chrome-extension://' + 'b'.repeat(32),
      Authorization: 'Bearer ' + token,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(list),
  });
  expect(response.status).toBe(401);
  const request = operation('save', input);
  expect((await post('operations', { ...request, serverId: 'other' })).status).toBe(409);
  db.exec("UPDATE account_links SET handle = 'renamed' WHERE account = 'a'");
  expect((await post('operations', request)).status).toBe(401);
  expect((await post('library', list)).status).toBe(401);
  expect(library.changes('a', 0)).toEqual([]);
  expect(() => devices.issue('sample', 'agent', 'a', 'read,save', endpoint, '-', 1)).toThrow('INVALID_GRANT');
});

it('旧端末の分類でも未知の投稿項目と本文の追加情報を残す', async () => {
  await post('operations', operation('save', input));
  db.exec(`UPDATE posts SET data = json_set(data, '$.future', json('[1,2]'), '$.snapshot.future', '見本')`);
  const base = library.version('a', '100');
  const request = operation('classify', { tweetId: '100', folderIds: [] }, base);
  expect((await post('operations', request)).status).toBe(200);
  expect(await library.account('a').get('100')).toMatchObject({ future: [1, 2], snapshot: { future: '見本' } });
});

it('未知の書込版と操作は確定せず、版指定の有無をまたいだ再送は一度だけ確定する', async () => {
  const page = await (await post('library', list)).json();
  expect(page.writes).toMatchObject({ version: 1, operations: expect.arrayContaining(['save']) });
  const request = { ...operation('save', input), durable: true };
  expect((await post('operations', { ...request, writeApi: 2 })).status).toBe(400);
  expect((await post('operations', { ...request, writeApi: 1, kind: 'future' })).status).toBe(400);
  expect(db.prepare('SELECT * FROM operations').all()).toHaveLength(0);
  expect(await library.account('a').get('100')).toBeFalsy();
  expect((await post('operations', request)).status).toBe(200);
  expect((await post('operations', { ...request, writeApi: 1 })).status).toBe(200);
  expect(db.prepare('SELECT * FROM operations').all()).toHaveLength(1);
});

it('アーカイブしたポストは現在の版を指定しても分類できない', async () => {
  await post('operations', operation('save', input));
  db.exec(`UPDATE posts SET data = json_set(data, '$.archived', json('true'));
    DELETE FROM memberships`);
  const base = library.version('a', '100');
  const request = operation('classify', { tweetId: '100', folderIds: [] }, base);
  expect((await post('operations', request)).status).toBe(409);
  expect(library.version('a', '100')).toEqual(base);
  expect((await library.account('a').get('100'))?.archived).toBe(true);
});

it('移行の件数は登録したアカウントに限定し、本文を返さない', async () => {
  const response = await post('library', { account: 'a', totals: true });
  expect(response.status).toBe(200);
  const counts = await response.json();
  expect(counts).toMatchObject({ handle: 'sample_a', posts: 0, archived: 0, folders: 0 });
  expect(Object.keys(counts).sort()).toEqual([
    'api', 'archived', 'epoch', 'folders', 'handle', 'imageApi', 'posts', 'serverId', 'writes',
  ]);
  expect((await post('library', { account: 'b', totals: true })).status).toBe(403);
});

function rpc(credential: string, method: string, params: unknown = {}, browser = false) {
  return fetch(endpoint + '/mcp', {
    method: 'POST',
    headers: {
      ...(browser ? { Origin: origin } : {}),
      Authorization: 'Bearer ' + credential,
      'MCP-Protocol-Version': '2025-11-25',
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  });
}

async function call(credential: string, name: string, args: unknown = {}) {
  const response = await rpc(credential, 'tools/call', { name, arguments: args });
  expect(response.status).toBe(200);
  return response.json();
}

it('同じ投稿を両 MCP で検索・分類し、ページ、時差、部分成功を照合する', async () => {
  const agent = await register('read,classify', true);
  const data = installChromeMock();
  const account = library.account('a');
  const folder = await account.createFolder({ name: '架空の棚' });
  data.accounts = { a: { id: 'a', handle: 'sample_a', lastSeenAt: 1 } };
  data.folders = [folder];
  const posts = [];
  for (const tweetId of ['101', '102', '103']) {
    const createdAt = '2026-02-01T0' + tweetId.slice(-1) + ':00:00Z';
    posts.push(await account.save({ tweetId, folderIds: [], snapshot: { ...snapshot, createdAt, url: '' } }));
  }
  seedBookmarks(data, posts);
  await updateSettings({ mcpBridge: true, mcpAllowWrite: true });
  const { deps, ports } = setupNative();
  await connectListening(new McpBridge(deps), ports);
  const query = { accountId: 'a', until: '2026-02-01T11:00:00+09:00', limit: 1, author: 'sample' };
  for (const cursor of ['0', '1']) {
    const args = { ...query, cursor };
    const native = await nativeRpc(ports[0], 's' + cursor, 'search_posts', args);
    const remote = (await call(agent.token, 'search_posts', args)).result.structuredContent;
    expect(native.result.total).toBe(2);
    expect(remote.total).toBe(native.result.total);
    expect(remote.nextCursor).toBe(native.result.nextCursor);
    expect(remote.posts[0].tweetId).toBe(native.result.posts[0].tweetId);
  }
  const change = { accountId: 'a', tweetIds: ['101', '102', '104'], folderIds: [folder.id] };
  const native = await nativeRpc(ports[0], 'add', 'add_to_folders', change);
  const remote = await call(agent.token, 'add_to_folders', {
    ...change, operationId: randomUUID(), versions: change.tweetIds.map(id => library.version('a', id)),
  });
  expect(native.result).toEqual({ updated: 2, missingTweetIds: ['104'] });
  expect(remote.result.structuredContent).toEqual(native.result);
});

it('常駐 MCP は許可された一覧で本文・投稿者・期間・動画・状態を絞り込み、件数と次の位置を返す', async () => {
  const agent = await register('read', true);
  for (const tweetId of ['100', '101']) {
    await library.account('a').save({
      tweetId, folderIds: [],
      snapshot: { ...snapshot, createdAt: '2026-01-05T23:59:59Z', hasVideo: true, url: 'https://x.com/sample_post/status/' + tweetId },
    });
  }
  const args = {
    accountId: 'a', query: '春', author: '@SAMPLE', hasMedia: true, since: '2026-01-05', until: '2026-01-05',
    limit: 1, archiveStatus: 'all',
  };
  const search = async (extra = {}) => (await call(agent.token, 'search_posts', { ...args, ...extra })).result;
  const first = (await search()).structuredContent;
  expect(first).toMatchObject({ total: 2, nextCursor: '1', posts: [{ hasVideo: true, mediaCount: 0 }] });
  const last = (await search({ cursor: first.nextCursor })).structuredContent;
  expect(last.posts[0].tweetId).not.toBe(first.posts[0].tweetId);
  expect(last.nextCursor).toBeUndefined();
  for (const extra of [{ hasMedia: false }, { author: 'other' }, { query: '見本' }, { archiveStatus: 'archived' }]) {
    expect((await search(extra)).structuredContent.total).toBe(0);
  }
  expect((await search({ until: '2026-02-30' })).isError).toBe(true);
  expect((await search({ cursor: '3' })).isError).toBe(true);
  expect((await call(agent.token, 'search_posts', { accountId: 'b' })).error.message).toBe('NOT_ALLOWED');
  expect((await call(agent.token, 'get_post', { accountId: 'a', tweetId: '111' })).result.structuredContent.post).toBeNull();
});

it('常駐 MCP の複数投稿と複数フォルダの部分成功は、再送時にも同じ結果を返す', async () => {
  const agent = await register('read,classify', true);
  for (const tweetId of ['100', '101']) {
    await library.account('a').save({ tweetId, folderIds: [], snapshot: { ...snapshot, url: 'https://x.com/sample_post/status/' + tweetId } });
  }
  const folderIds: string[] = [];
  for (const name of ['見本1', '見本2']) {
    const result = await call(agent.token, 'create_folder', { accountId: 'a', operationId: randomUUID(), name });
    folderIds.push(result.result.structuredContent.folder.id);
  }
  const tweetIds = ['100', '101', '102', '101'];
  const versions = tweetIds.map(id => library.version('a', id));
  const args = { accountId: 'a', operationId: randomUUID(), tweetIds, versions, folderIds };
  const add = (extra = {}) => call(agent.token, 'add_to_folders', { ...args, ...extra });
  for (let i = 0; i < 2; i++) {
    expect((await add()).result.structuredContent).toEqual({ updated: 2, missingTweetIds: ['102'] });
  }
  expect(devices.audit()).toContainEqual(expect.objectContaining({ target: args.operationId, result: 'partial' }));
  expect(JSON.stringify(devices.audit())).not.toContain('見本');
  expect((await add({ accountId: 'b' })).error.message).toBe('NOT_ALLOWED');
  expect((await add({ folderIds: folderIds.slice(1) })).result.content[0].text).toBe('OPERATION_CONFLICT');
  const list = await call(agent.token, 'list_folders', { accountId: 'a' });
  expect(list.result.structuredContent.folders.map((f: { postCount: number }) => f.postCount)).toEqual([2, 2]);
  const remove = await call(agent.token, 'remove_from_folders', {
    ...args, operationId: randomUUID(), versions: tweetIds.map(id => library.version('a', id)),
  });
  expect(remove.result.structuredContent.updated).toBe(2);
  expect((await library.account('a').get('100'))?.folderIds).toEqual(['inbox']);
});

it('常駐 MCP は版違いを全件戻し、権限外・版なし・単件との混在・上限超過を拒否する', { timeout: 30_000 }, async () => {
  const agent = await register('read,archive', true);
  await post('operations', operation('save', input));
  const base = library.version('a', '100')!;
  const args = { accountId: 'a', operationId: randomUUID(), tweetIds: ['100'], versions: [base] };
  const archive = (extra = {}) => call(agent.token, 'archive_posts', { ...args, ...extra });
  for (const extra of [
    { versions: undefined }, { versions: [{ ...base, text: 'x' }] }, { tweetId: '100' },
    { tweetIds: Array(501).fill('100'), versions: Array(501).fill(base) },
  ]) expect((await archive(extra)).error.message).toBe('INVALID_PARAMS');
  expect((await call(agent.token, 'add_to_folders', args)).error.message).toBe('NOT_ALLOWED');
  await library.account('a').save({ tweetId: '101', folderIds: [], snapshot: { ...snapshot, url: 'https://x.com/sample_post/status/101' } });
  const stale = await archive({ tweetIds: ['100', '101'], versions: [base, null] });
  expect(stale.result.content[0].text).toBe('STALE_POST');
  expect(JSON.parse(stale.result.content[1].text)).toEqual({ tweetId: '101' });
  expect(library.version('a', '100')).toEqual(base);
  const tweetIds = Array.from({ length: 500 }, (_, i) => String(100 + i));
  for (const tweetId of tweetIds.slice(2)) {
    await library.account('a').save({ tweetId, folderIds: [], snapshot: { ...snapshot, url: '' } });
  }
  const full = {
    tweetIds, versions: tweetIds.map(id => library.version('a', id)),
    operationId: randomUUID(),
  };
  const accepted = await archive(full);
  expect(accepted.result.structuredContent.updated).toBe(500);
  const writer = await register('read,classify', true);
  const folderIds: string[] = [];
  for (let i = 0; i < 100; i++) {
    folderIds.push((await library.account('a').createFolder({ name: '棚' + i })).id);
  }
  const classify = await call(writer.token, 'add_to_folders', {
    tweetIds, versions: tweetIds.map(id => library.version('a', id)), folderIds, operationId: randomUUID(),
  });
  expect(classify.result.structuredContent.skippedArchivedIds).toEqual(tweetIds);
  const undo = await call(agent.token, 'unarchive_posts', {
    ...args, operationId: randomUUID(), versions: [library.version('a', '100')],
  });
  expect(undo.result.structuredContent.updated).toBe(1);
  expect((await archive(full)).result.structuredContent.updated).toBe(500);
  expect((await library.account('a').get('100'))?.archived).toBeFalsy();
});

it('MCP はブラウザ・Origin 付き・失効済み・復元前の資格情報を拒否する', async () => {
  const agent = await register('read', true);
  expect((await rpc(token, 'tools/list')).status).toBe(401);
  expect((await rpc(agent.token, 'tools/list', {}, true)).status).toBe(403);
  expect((await rpc(agent.token, 'tools/list')).status).toBe(200);
  devices.revoke(agent.id);
  expect((await rpc(agent.token, 'tools/list')).status).toBe(401);
  const next = await register('read', true);
  db.exec("UPDATE metadata SET epoch = 'restored'");
  expect((await rpc(next.token, 'ping')).status).toBe(401);
});

it('MCP の一覧と実行を同じ権限に絞り、別アカウントの本文や画像を返さない', async () => {
  const agent = await register('read', true);
  await library.account('b').save({
    tweetId: '100', folderIds: [], snapshot: { ...snapshot, url: 'https://x.com/sample_post/status/100' },
  });
  const result = await (await rpc(agent.token, 'tools/list')).json();
  expect(result.result.tools.map((tool: { name: string }) => tool.name)).toEqual([
    'list_accounts', 'list_folders', 'search_posts', 'get_post',
  ]);
  for (const name of ['add_to_folders', 'archive_posts', 'create_folder', 'export_data', 'delete_post']) {
    expect((await call(agent.token, name)).error.code).toBe(-32602);
  }
  expect((await call(agent.token, 'get_post', { tweetId: '100' })).result.isError).toBe(true);
  expect((await call(agent.token, 'search_posts', { account: 'b' })).error.code).toBe(-32602);
  expect((await call(agent.token, 'list_accounts')).result.structuredContent.posts).toBe(0);
  expect((await (await rpc(agent.token, 'resources/read')).json()).error.code).toBe(-32601);
  await post('operations', operation('save', input));
  const data = (await call(agent.token, 'get_post', { tweetId: '100' })).result.structuredContent;
  expect(data.quote.text).toBe('花見');
  expect(data.media).toBeUndefined();
});

it('MCP は分類を一度だけ反映し、Chrome の古い版と別内容の再送を拒否する', async () => {
  const agent = await register('read,classify', true);
  await post('operations', operation('save', input));
  const base = library.version('a', '100');
  const create = async (name: string, parentId?: string) => {
    const res = await call(agent.token, 'create_folder', { operationId: randomUUID(), name, parentId });
    return res.result.structuredContent.id;
  };
  const parent = await create('架空の分類');
  const child = await create('架空の子', parent);
  const args = { tweetId: '100', folderId: child, operationId: randomUUID(), ...base };
  for (let i = 0; i < 2; i++) expect((await call(agent.token, 'add_to_folders', args)).result.isError).toBeFalsy();
  expect(library.version('a', '100')?.revision).toBe(2);
  expect((await call(agent.token, 'remove_from_folders', args)).result.isError).toBe(true);
  expect((await call(agent.token, 'archive_posts', args)).error.message).toBe('NOT_ALLOWED');
  const page = await (await post('library', { ...list, folder: parent })).json();
  expect(page.posts).toHaveLength(1);
  expect(page.posts[0].folderIds).toEqual([child, parent]);
  const same = { ...args, ...page.posts[0].version, operationId: randomUUID() };
  expect((await call(agent.token, 'add_to_folders', same)).result.isError).toBeFalsy();
  expect(library.version('a', '100')).toEqual(page.posts[0].version);
  const stale = operation('classify', { tweetId: '100', folderIds: [] }, base);
  expect((await post('operations', stale)).status).toBe(409);
  const remove = { ...args, operationId: randomUUID(), folderId: parent, ...page.posts[0].version };
  expect((await call(agent.token, 'remove_from_folders', remove)).result.isError).toBeFalsy();
  expect((await library.account('a').get('100'))?.folderIds).toEqual(['inbox']);
  const audit = devices.audit();
  expect(audit).toContainEqual(expect.objectContaining({ actor: agent.id, action: 'add_to_folders', target: '100' }));
  for (const privateValue of [agent.token, snapshot.text, '架空の分類', args.operationId]) {
    expect(JSON.stringify(audit)).not.toContain(privateValue);
  }
});

it('アーカイブ専用の MCP は分類できず、解除では未分類に戻す', async () => {
  const agent = await register('read,archive', true);
  await post('operations', operation('save', input));
  const args = () => ({ tweetId: '100', operationId: randomUUID(), ...library.version('a', '100') });
  expect((await call(agent.token, 'create_folder')).error.message).toBe('NOT_ALLOWED');
  const archive = args();
  expect((await call(agent.token, 'archive_posts', archive)).result.isError).toBeFalsy();
  expect((await call(agent.token, 'search_posts')).result.structuredContent.posts).toHaveLength(0);
  expect((await call(agent.token, 'search_posts', { archived: true })).result.structuredContent.posts).toHaveLength(1);
  expect((await call(agent.token, 'unarchive_posts', { ...archive, operationId: randomUUID() })).result.isError).toBe(true);
  expect((await call(agent.token, 'unarchive_posts', args())).result.isError).toBeFalsy();
  expect((await library.account('a').get('100'))?.folderIds).toEqual(['inbox']);
});

it.each(['GET', 'DELETE'])('MCP の %s は接続元と資格情報を検査してから 405 を返す', async method => {
  const agent = devices.agentToken('sample', 'a', 'read', endpoint, 1);
  const get = (key: string, extra = {}) => fetch(endpoint + '/mcp', {
    method, headers: { Authorization: 'Bearer ' + key, ...extra },
  });
  expect((await get(token)).status).toBe(401);
  expect((await get(agent.token, { Origin: origin })).status).toBe(403);
  expect((await get(agent.token, { 'X-Forwarded-Host': 'sample.invalid' })).status).toBe(403);
  const res = await get(agent.token);
  expect(res.status).toBe(405);
  expect(res.headers.get('allow')).toBe('POST');
});

it('初期化通知は 202 で JSON ヘッダーも本文も返さない', async () => {
  const { token } = devices.agentToken('sample', 'a', 'read', endpoint, 1);
  const res = await fetch(endpoint + '/mcp', {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }),
  });
  expect(res.status).toBe(202);
  expect(res.headers.has('content-type')).toBe(false);
  expect(res.headers.get('content-length')).toBe('0');
  expect(await res.text()).toBe('');
});

it('所有者の MCP 再発行は登録制限と独立し、同じアカウントの旧端末だけを失効させる', async () => {
  const agent = devices.agentToken('sample', 'a', 'read', endpoint, 1);
  for (let i = 0; i < 10; i++) devices.request(true, 'invalid', endpoint, '-', {});
  expect(() => devices.agentToken('sample', 'b', 'read', endpoint, 1, agent.id)).toThrow('UNKNOWN_DEVICE');
  expect((await rpc(agent.token, 'ping')).status).toBe(200);
  const next = devices.agentToken('sample', 'a', 'read,classify', endpoint, 1, agent.id);
  expect((await rpc(agent.token, 'ping')).status).toBe(401);
  expect((await rpc(next.token, 'ping')).status).toBe(200);
  expect(JSON.stringify(devices.audit())).not.toContain(next.token);
});

it('MCP は不正な Host を拒否し、長さ未定の転送にも上限と旧版の応答形式を適用する', async () => {
  const { token } = devices.agentToken('sample', 'a', 'read', endpoint, 1);
  function send(method: string, body: string, host = new URL(endpoint).host) {
    return new Promise<{ status?: number; text: string }>((resolve, reject) => {
      const req = request(endpoint + '/mcp', {
        method,
        headers: {
          Host: host, Authorization: 'Bearer ' + token, 'Content-Type': 'application/json',
          Accept: ['application/json', 'text/event-stream'], 'MCP-Protocol-Version': '2025-03-26',
        },
      }, res => {
        let text = '';
        res.setEncoding('utf8');
        res.on('data', part => { text += part; });
        res.on('end', () => resolve({ status: res.statusCode, text }));
      });
      req.on('error', reject);
      if (body) req.write(body);
      req.end();
    });
  }
  expect((await send('GET', '', 'sample.invalid')).status).toBe(403);
  expect((await send('POST', ' '.repeat(256 * 1024 + 1))).status).toBe(413);
  const res = await send('POST', JSON.stringify({
    jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'list_accounts' },
  }));
  expect(res.status).toBe(200);
  const { result } = JSON.parse(res.text);
  expect(result.structuredContent).toBeUndefined();
  expect(JSON.parse(result.content[0].text).account).toBe('a');
});

function syncClient(storage: IDBFactory, credential = token, adapt = (page: Record<string, unknown>) => page) {
  const changed = vi.fn();
  const sent: unknown[] = [];
  let offline = false;
  let drop = false;
  let expired = false;
  let refused = 0;
  const identity = { ...meta, account: 'a' };
  const send = async (path: string, body: object) => {
    if (offline) throw new Error('OFFLINE');
    if (expired && path === 'changes') {
      expired = false;
      throw new Error('410');
    }
    if (refused && path === 'operations') {
      const status = refused;
      refused = 0;
      throw new Error(String(status));
    }
    if (path === 'operations') sent.push(body);
    const response = await post(path, { ...identity, ...body }, credential);
    if (!response.ok) {
      const error = new Error(String(response.status));
      if (response.status === 409) {
        const detail = await response.json();
        if (detail.deletion) Object.assign(error, { deletion: detail.deletion });
      }
      throw error;
    }
    const result = await response.json();
    if (drop && path === 'operations') {
      drop = false;
      throw new Error('OFFLINE');
    }
    return path === 'changes' ? adapt(result) : result;
  };
  return {
    sent,
    offline(value: boolean) { offline = value; },
    expireCursor() { expired = true; },
    rejectNext(status: number) { refused = status; },
    dropResponse() { drop = true; },
    changed,
    run(change?: Change, overview: boolean | Page = false, archived = false, manager?: true | Page) {
      vi.stubGlobal('indexedDB', storage);
      vi.stubGlobal('navigator', { locks: { request: (_: string, run: () => unknown) => run() } });
      return synchronize({
        identity, endpoint, changed, check: async () => {},
        pull: (after, key) => send('changes', { after, key }),
        push: ({ operation, kind, input, base }, writeApi) =>
          send('operations', { operation, kind, input, base, durable: true, writeApi }),
      }, { ...list, overview, archived, manager }, change);
    },
  };
}

afterEach(() => vi.unstubAllGlobals());

function managerClient(client: ReturnType<typeof syncClient>, page: Page) {
  return managerBackend(page, async add => {
    const result = await client.run({ add }, false, false, page);
    if (result.pending.some(item => item.operation === add.operation)) throw new Error('PENDING');
    return result;
  });
}

it('管理タブで作成した直後の分類、アーカイブ、取消を別画面でも読める', async () => {
  const { storage, ids } = await bulkSetup();
  const client = syncClient(storage, (await register('read,save,classify,archive,delete,folders')).token);
  const open = async () => managerClient(client, (await client.run(undefined, false, false, true)).page);
  const initial = await open();
  const created = await initial.createFolder({ name: '試験' });
  await initial.changeBookmarkFolders(ids, [created.id], ['inbox']);
  const classified = await open();
  expect(await classified.folderDeletionImpact(created.id)).toEqual({ folders: 1, posts: 2 });
  const before = await classified.setArchived(ids, true);
  const archived = await open();
  expect(archived.posts.every(p => p.archived)).toBe(true);
  await archived.restoreBookmarks(before);
  expect((await open()).posts.map(p => p.folderIds)).toEqual(ids.map(() => [created.id]));
  await (await open()).deleteFolder(created.id);
  expect((await open()).posts.map(p => p.folderIds)).toEqual(ids.map(() => ['inbox']));
});

it('管理タブの古い木からは子だけを送り、別タブの親変更を巻き戻さない', async () => {
  const { page, client, root, child, other, ids, storage } = await bulkSetup();
  const manager = managerClient(client, page);
  const writer = syncClient(storage, (await register('read,classify,folders')).token);
  await managerClient(writer, page).reorderFolders([root.id, other.id, child.id], { id: child.id, parentId: other.id });
  await expect(manager.addToFolders(ids, [root.id, child.id])).rejects.toThrow('PENDING');
  const replica = await client.run(undefined, false, false, true);
  expect(replica.pending[0]).toMatchObject({ conflict: true, input: { add: [child.id] }, base: page.cursor });
  expect(replica.page.posts.every(p => p.folderIds.includes('inbox'))).toBe(true);
});

it('オフライン削除を別画面で再送し、再起動後に管理タブから取り消す', async () => {
  const { page, client, ids, credential, storage } = await bulkSetup();
  client.offline(true);
  await expect(managerClient(client, page).deleteBookmarks(ids)).rejects.toThrow('PENDING');
  const waiting = await client.run(undefined, false, false, true);
  expect(waiting.resumed).toEqual([]);
  expect(waiting.pending).toHaveLength(1);
  await syncClient(storage, credential).run();
  const next = syncClient(storage, credential);
  const confirmed = await next.run(undefined, false, false, true);
  expect(confirmed.page.posts).toHaveLength(0);
  expect(confirmed.resumed).toHaveLength(1);
  expect(confirmed.resumed![0].input.undo).toBe(waiting.pending[0].operation);
  const restored = await next.run({ add: confirmed.resumed![0] }, false, false, true);
  expect(restored.page.posts.map(p => p.tweetId)).toEqual(ids);
  expect(restored.resumed).toEqual([]);
});

it('管理タブで別端末の変更後に古い選択を削除すると競合として残す', async () => {
  const { page, client, ids, credential } = await bulkSetup();
  const manager = managerClient(client, page);
  const other = syncClient(new IDBFactory(), credential);
  await other.run();
  await managerClient(other, page).setArchived([ids[0]], true);
  await expect(manager.deleteBookmarks(ids, false)).rejects.toThrow('PENDING');
  const replica = await client.run(undefined, false, false, true);
  expect(replica.pending[0]).toMatchObject({ conflict: true, kind: 'bulkDelete', base: page.cursor });
  expect(replica.page.posts).toHaveLength(2);
});

async function bulkSetup() {
  const account = library.account('a');
  const root = await account.createFolder({ name: '親' });
  const child = await account.createFolder({ name: '子', parentId: root.id });
  const other = await account.createFolder({ name: '別' });
  const ids = ['100', '200'];
  for (const tweetId of ids) await post('operations', operation('save', { ...input, tweetId }));
  const credential = (await register('read,save,classify,archive,delete')).token;
  const storage = new IDBFactory();
  const client = syncClient(storage, credential);
  const page = (await client.run()).page;
  return { account, page, ids, client, storage, credential, root, child, other };
}

it('一括追加・親からの移動・解除・未分類と取消が別端末にも反映される', async () => {
  const { ids, client, page, root, child, other } = await bulkSetup();
  const classify = (view: Page, add: string[], remove: string[]) =>
    bulkChanges(view, ids, { kind: 'bulkClassify', add, remove });
  const first = await client.run(classify(page, [child.id], []));
  expect(first.pending).toEqual([]);
  expect(first.page.posts.map(p => p.folderIds)).toEqual(ids.map(() => [child.id, root.id]));
  const move = classify(first.page, [other.id], [root.id]);
  const moved = await client.run(move);
  expect(moved.page.posts.map(p => p.folderIds)).toEqual(ids.map(() => [other.id]));
  const remove = classify(moved.page, [], [other.id]);
  const empty = await client.run(remove);
  expect(empty.page.posts.map(p => p.folderIds)).toEqual(ids.map(() => ['inbox']));
  await post('operations', operation('save', { ...input, tweetId: '300' }));
  const restored = await client.run({ add: remove.undo });
  expect(restored.pending).toEqual([]);
  const reader = syncClient(new IDBFactory());
  expect((await reader.run()).page.posts.filter(p => ids.includes(p.tweetId)).map(p => p.folderIds))
    .toEqual(ids.map(() => [other.id]));
  const reset = await client.run(classify(restored.page, ['inbox'], []));
  expect(reset.page.posts.every(p => p.folderIds.join() === 'inbox')).toBe(true);
  verifyDatabase(db);
});

it('アーカイブは通常検索から除外し、取消は所属と日時を復元、解除は未分類に戻す', async () => {
  const { ids, client, page, child } = await bulkSetup();
  const active = await client.run(bulkChanges(page, ids, { kind: 'bulkClassify', add: [child.id], remove: [] }));
  const archive = bulkChanges(active.page, ids, { kind: 'bulkArchive', archived: true });
  const result = await client.run(archive);
  expect(result.pending).toEqual([]);
  expect(result.page.posts).toEqual([]);
  await client.run({ collect: batch(9000, ...ids) });
  const archived = await client.run(undefined, false, true);
  expect(archived.page.posts).toHaveLength(2);
  expect(archived.page.posts.every(p => p.archived && !p.folderIds.length)).toBe(true);
  expect(new Set(archived.page.posts.map(p => p.archivedAt)).size).toBe(1);
  const undo = await client.run({ add: archive.undo });
  expect(undo.page.posts.map(p => p.folderIds)).toEqual(active.page.posts.map(p => p.folderIds));
  const again = await client.run(bulkChanges(undo.page, ids, { kind: 'bulkArchive', archived: true }));
  const unarchive = bulkChanges(again.page, ids, { kind: 'bulkArchive', archived: false });
  const returned = await client.run(unarchive);
  expect(returned.page.posts.map(p => p.folderIds)).toEqual(ids.map(() => ['inbox']));
  const reverted = await client.run({ add: unarchive.undo }, false, true);
  expect(reverted.page.posts).toHaveLength(2);
  verifyDatabase(db);
});

it('一括削除と取消は応答を失っても一度だけ確定し、別アカウントを変えない', async () => {
  const { ids, client, page, storage, credential } = await bulkSetup();
  await library.account('b').save({ tweetId: '100', snapshot: { ...snapshot, url: '' }, folderIds: [] });
  const group = bulkChanges(page, ids, { kind: 'bulkDelete', archived: false });
  client.offline(true);
  expect((await client.run(group)).pending).toEqual([group.add]);
  await expect(client.run({ add: group.undo })).rejects.toThrow('PENDING');
  await expect(client.run({ add: { kind: 'save', operation: randomUUID(), input, base: null } })).rejects.toThrow('PENDING');
  expect((await client.run({ collect: batch(8000, '100') })).skipped).toEqual(['100']);
  const restarted = syncClient(storage, credential);
  restarted.dropResponse();
  expect((await restarted.run()).pending).toEqual([group.add]);
  expect((await restarted.run()).page.posts).toEqual([]);
  expect(restarted.sent[1]).toEqual(restarted.sent[0]);
  restarted.dropResponse();
  await restarted.run({ add: group.undo });
  const restored = await restarted.run();
  expect(restored.pending).toEqual([]);
  expect(restarted.sent[3]).toEqual(restarted.sent[2]);
  for (const before of page.posts) {
    const after = restored.page.posts.find(p => p.tweetId === before.tweetId)!;
    expect(after.snapshot).toEqual(before.snapshot);
    expect(after.savedAt).toBe(before.savedAt);
    expect(after.version.generation).not.toBe(before.version.generation);
  }
  expect(library.version('b', '100')?.revision).toBe(1);
  verifyDatabase(db);
});

it('同時刻の投稿を逆順に選択して削除しても、取消後は未選択分を含めて表示順が戻る', async () => {
  const ids = ['300', '200', '100', '400'];
  for (const tweetId of ids) await post('operations', operation('save', { ...input, tweetId }));
  db.exec("UPDATE posts SET data = json_set(data, '$.savedAt', 9000)");
  const client = syncClient(new IDBFactory(), (await register('read,save,delete')).token);
  const page = (await client.run()).page;
  expect(page.posts.map(p => p.tweetId)).toEqual(ids);
  const group = bulkChanges(page, ['400', '100', '300'], { kind: 'bulkDelete', archived: false });
  await client.run(group);
  const restored = await client.run({ add: group.undo });
  expect(restored.page.posts.map(p => p.tweetId)).toEqual(ids);
  expect(library.page('a', input.handle, '', '', 0).posts.map(p => p.tweetId)).toEqual(ids);
  verifyDatabase(db);
});

it('一括操作の後半で対象が欠けても先行分・履歴・再送記録を残さない', async () => {
  const { ids, page, client } = await bulkSetup();
  const group = bulkChanges(page, [...ids, '999'], { kind: 'bulkDelete', archived: false });
  const rejected = await client.run(group);
  expect(rejected.pending).toEqual([{ ...group.add, conflict: true }]);
  expect(rejected.page.posts).toEqual(page.posts);
  expect(rejected.page.cursor).toBe(page.cursor);
  expect(db.prepare('SELECT seq FROM operations WHERE operation = ?').get('sync:' + group.add.operation)).toBeUndefined();
});

it('別端末の分類後は一部も取り消さず、古い一覧からの削除も拒否する', async () => {
  const { client, ids, page, child, other } = await bulkSetup();
  const group = bulkChanges(page, ids, { kind: 'bulkClassify', add: [child.id], remove: [] });
  const changed = (await client.run(group)).page;
  library.apply('a', randomUUID(), {
    kind: 'add', input: { tweetId: '200', folderIds: [other.id] }, base: library.version('a', '200')!,
  });
  const conflict = await client.run({ add: group.undo });
  expect(conflict.pending[0].conflict).toBe(true);
  expect(conflict.page.posts.every(p => p.folderIds.includes(child.id))).toBe(true);
  expect(conflict.page.posts.find(p => p.tweetId === '200')!.folderIds).toContain(other.id);
  await client.run({ remove: group.undo.operation });
  const stale = await client.run(bulkChanges(changed, ids, { kind: 'bulkDelete', archived: false }));
  expect(stale.pending[0].conflict).toBe(true);
  expect(stale.page.posts).toEqual(conflict.page.posts);
});

it('一括競合を残しても個別の分類と取り込みを続けられる', async () => {
  const { client, page, child, ids } = await bulkSetup();
  const pending = bulkChanges(page, [...ids, '999'], { kind: 'bulkDelete', archived: false });
  const conflict = (await client.run(pending)).pending;
  expect(conflict[0].conflict).toBe(true);
  const result = await client.run({ add: {
    kind: 'classify', operation: randomUUID(), base: library.version('a', '100'),
    input: { tweetId: '100', folderIds: [child.id] },
  } });
  expect(result.pending).toEqual(conflict);
  expect(result.page.posts.find(p => p.tweetId === '100')?.folderIds).toContain(child.id);
  const collected = await client.run({ collect: batch(9000, '100', '999') });
  expect(collected.skipped).toEqual([]);
  expect(collected.pending).toEqual(conflict);
  expect(collected.page.posts.some(p => p.tweetId === '999')).toBe(true);
});

it('HTTP 経由で 500 件をまとめて確定・取消し、501 件は全件拒否する', async () => {
  const account = library.account('a');
  const ids = Array.from({ length: 500 }, (_, index) => String(1000 + index));
  for (const tweetId of ids) await account.save({ tweetId, snapshot: { ...snapshot, url: '' }, folderIds: [] });
  const credential = (await register('read,archive')).token;
  const page = (await syncClient(new IDBFactory(), credential).run()).page;
  const edit = { kind: 'bulkArchive', archived: true } as const;
  const send = async (input: object, base: number | null) => {
    const request = { ...operation(edit.kind, input, base), durable: true, writeApi: 1 };
    const response = await post('operations', request, credential);
    return { operation: request.operation, status: response.status };
  };
  const tooMany = [...ids, '999'];
  expect(() => bulkChanges(page, tooMany, edit)).toThrow('400');
  expect((await send({ tweetIds: tooMany, archived: true }, page.cursor!)).status).toBe(400);
  const archived = await send({ tweetIds: ids, archived: true }, page.cursor!);
  expect(archived.status).toBe(200);
  expect((await account.posts()).filter(p => p.archived)).toHaveLength(500);
  expect((await send({ tweetIds: ids, undo: archived.operation }, null)).status).toBe(200);
  expect((await account.posts()).filter(p => !p.archived)).toHaveLength(500);
  verifyDatabase(db);
});

it('元の結果を整理した後は取消を競合として残す', async () => {
  const { client, page, ids } = await bulkSetup();
  const group = bulkChanges(page, ids, { kind: 'bulkDelete', archived: false });
  await client.run(group);
  db.exec('UPDATE operations SET committed_at = 0');
  maintain(join(dir, 'library.sqlite'), true);
  const result = await client.run({ add: group.undo });
  expect(result.pending).toEqual([{ ...group.undo, conflict: true }]);
  expect(result.page.posts).toEqual([]);
});

it('削除後に別端末が復活させた投稿を取消で上書きしない', async () => {
  const { client, ids, page } = await bulkSetup();
  const group = bulkChanges(page, ids, { kind: 'bulkDelete', archived: false });
  await client.run(group);
  const restore = operation('restore', input, library.deletion('a', '100'));
  expect((await post('operations', restore)).status).toBe(200);
  const conflict = await client.run({ add: group.undo });
  expect(conflict.pending[0].conflict).toBe(true);
  expect(conflict.page.posts.map(p => p.tweetId)).toEqual(['100']);
});

it('一括操作と取消で権限・版・操作 ID・選択のすり替えを検査する', async () => {
  const { page, credential, ids } = await bulkSetup();
  const data = { tweetIds: ids, archived: false };
  const request = { ...operation('bulkDelete', data, page.cursor), input: data, durable: true, writeApi: 1 };
  const send = async (body: object, auth = credential) => (await post('operations', body, auth)).status;
  expect(await send(request, token)).toBe(403);
  expect(await send({ ...request, writeApi: undefined })).toBe(400);
  expect(await send({ ...request, durable: undefined })).toBe(400);
  expect(await send({ ...request, input: { ...request.input, tweetIds: ['100', '100'] } })).toBe(400);
  expect(await send({ ...request, input: { ...request.input, tweetIds: [] } })).toBe(400);
  expect(await send({ ...request, input: { ...request.input, unknown: true } })).toBe(400);
  expect(await send(request)).toBe(200);
  expect(await send({ ...request, input: { ...request.input, tweetIds: ['100'] } })).toBe(409);
  const undo = { ...request, operation: randomUUID(), input: { tweetIds: ids, undo: request.operation }, base: null };
  expect(await send(undo, (await register('read,delete')).token)).toBe(403);
  expect(await send({ ...undo, kind: 'bulkArchive' })).toBe(409);
  expect(await send({ ...undo, input: { ...undo.input, tweetIds: ['100'] } })).toBe(409);
  expect(await send(undo)).toBe(200);
});

it('旧版には一括操作を送らず、別の保存先から選択を流用しない', async () => {
  const { ids, client, storage, credential, page } = await bulkSetup();
  const edit = { kind: 'bulkArchive', archived: true } as const;
  const group = bulkChanges(page, ids, edit);
  await expect(client.run(bulkChanges({ ...page, account: 'b' }, ids, edit))).rejects.toThrow('409');
  client.offline(true);
  await client.run(group);
  const old = syncClient(storage, credential, ({ writes, ...rest }) => rest);
  expect((await old.run()).pending).toEqual([group.add]);
  expect(old.sent).toEqual([]);
  expect((await syncClient(storage, credential).run()).pending).toEqual([]);
});

const style = { icon: ICONS[0], color: COLORS[0] };

function folderChange(edit: FolderEdit, base: number): Pending {
  return { kind: 'folder', operation: randomUUID(), input: { edit }, base };
}

it('フォルダ管理は明示許可したブラウザと現行の書込版に限り、同じ操作は一度だけ確定する', async () => {
  const auth = (await register('read,folders')).token;
  await expect(register('read,folders', true)).rejects.toThrow();
  const edit: FolderEdit = { action: 'create', name: '  海  ', parentId: null, ...style };
  const request = { ...operation('folder', { edit }, 0), writeApi: 1 };
  expect((await post('operations', request)).status).toBe(403);
  expect((await post('operations', { ...request, writeApi: undefined }, auth)).status).toBe(400);
  const send = (fields: object) => post('operations', { ...request, ...fields }, auth);
  for (const patch of [{ name: ' ' }, { color: 'red' }, { icon: 'unknown' }, { extra: 1 }, { parentId: '@recent' }]) {
    expect((await send({ input: { edit: { ...edit, ...patch } } })).status).toBe(400);
  }
  expect((await send({})).status).toBe(200);
  expect((await send({})).status).toBe(200);
  expect((await send({ input: { edit: { ...edit, name: '山' } } })).status).toBe(409);
  expect(library.page('a', 'sample_a', '', '', 0)).toMatchObject({
    folders: [{ name: '海', ...style }], cursor: 1,
  });
});

it.each(['move', 'delete'] as const)('別端末の %s と未送信の新規保存・分類が交差しても旧祖先を戻さない', async action => {
  const a = library.account('a');
  const parent = await a.createFolder({ name: '旧' });
  const child = await a.createFolder({ name: '子', parentId: parent.id });
  const dest = await a.createFolder({ name: '新' });
  const extra = await a.createFolder({ name: '追加' });
  await a.save({ tweetId: '11', snapshot: { ...snapshot, url: '' }, folderIds: [child.id] });
  const client = syncClient(new IDBFactory());
  const initial = (await client.run()).page;
  client.offline(true);
  const classify: Pending = {
    operation: randomUUID(), kind: 'classify', base: initial.posts[0].version, original: [parent.id, child.id],
    input: { tweetId: '11', folderIds: [parent.id, child.id, extra.id] },
  };
  await client.run({ add: classify });
  await client.run({ add: { kind: 'save', operation: randomUUID(), input, base: null } });
  const edit: FolderEdit = action === 'move'
    ? { action, id: child.id, parentId: dest.id, orderedIds: [child.id] }
    : { action, id: child.id };
  library.apply('a', 'other', { kind: 'folder', input: { edit }, base: initial.cursor! });
  client.offline(false);
  const result = await client.run();
  expect(library.detail('a', 'sample_a', '100')?.folderIds).toEqual(['inbox']);
  const assigned = library.detail('a', 'sample_a', '11')!.folderIds;
  if (action === 'move') {
    expect(result.pending).toEqual([]);
    expect(new Set(assigned)).toEqual(new Set([child.id, dest.id, extra.id]));
  } else {
    expect(result.pending).toMatchObject([{ operation: classify.operation, conflict: true }]);
    expect(assigned).toEqual([parent.id]);
  }
});

it('既定名の未分類は別の保存後も色を変えられ、同じ対象の古い編集は拒否する', async () => {
  const auth = (await register('read,folders')).token;
  const a = library.account('a');
  await a.save({ tweetId: '11', snapshot: { ...snapshot, url: '' }, folderIds: [] });
  const base = library.page('a', 'sample_a', '', '', 0).cursor;
  await a.save({ tweetId: '12', snapshot: { ...snapshot, url: '' }, folderIds: [] });
  const send = (name: string) => post('operations', {
    ...operation('folder', { edit: { action: 'edit', id: 'inbox', name, ...style } }, base), writeApi: 1,
  }, auth);
  expect((await send('')).status).toBe(200);
  expect((await send('別名')).status).toBe(409);
  expect(await a.folders()).toMatchObject([{ id: 'inbox', name: '', ...style }]);
});

it('親変更を二端末で同期し、旧親を別の子に必要な場合だけ残す', async () => {
  const writer = syncClient(new IDBFactory(), (await register('read,folders')).token);
  const reader = syncClient(new IDBFactory());
  const a = library.account('a');
  const left = await a.createFolder({ name: '左' });
  const right = await a.createFolder({ name: '右' });
  const child = await a.createFolder({ name: '子', parentId: left.id });
  const leaf = await a.createFolder({ name: '孫', parentId: child.id });
  const sibling = await a.createFolder({ name: '隣', parentId: left.id });
  for (let n = 1; n <= 28; n++) {
    await a.save({
      tweetId: String(n), folderIds: n === 1 ? [leaf.id, sibling.id] : [leaf.id],
      snapshot: { ...snapshot, url: '' },
    });
  }
  await reader.run();
  const before = (await writer.run()).page;
  const add = folderChange({
    action: 'move', id: child.id, parentId: right.id, orderedIds: [right.id, left.id, child.id],
  }, before.cursor!);
  writer.dropResponse();
  expect((await writer.run({ add })).pending).toHaveLength(1);
  expect((await writer.run()).pending).toEqual([]);
  const view = (await reader.run(undefined, true)).page;
  const fresh = (await syncClient(new IDBFactory()).run(undefined, true)).page;
  expect(view.folders.map(f => f.name)).toEqual(['右', '子', '孫', '左', '隣']);
  expect(view.folders).toEqual(fresh.folders);
  expect(view.posts).toEqual(fresh.posts);
  expect(view.posts).toHaveLength(28);
  expect(view.posts.filter(p => p.folderIds.includes(left.id)).map(p => p.tweetId)).toEqual(['1']);
  expect(view.posts.every(p => p.folderIds.includes(right.id) && p.version.revision === 2)).toBe(true);
  const changes = library.changes('a', before.cursor!);
  expect(changes.filter(row => row.kind === 'save')).toHaveLength(28);
  expect(changes.filter(row => row.kind === 'folder-move')).toHaveLength(1);
});

it('循環、深さ超過、他アカウントと仮想ビューへの変更は確定前に拒否する', async () => {
  const auth = (await register('read,folders')).token;
  const a = library.account('a');
  const root = await a.createFolder({ name: '親' });
  const child = await a.createFolder({ name: '子', parentId: root.id });
  const leaf = await a.createFolder({ name: '孫', parentId: child.id });
  const other = await library.account('b').createFolder({ name: '別' });
  const initial = library.page('a', 'sample_a', '', '', 0);
  const send = async (edit: FolderEdit) => {
    const request = { ...operation('folder', { edit }, initial.cursor), writeApi: 1 };
    return (await post('operations', request, auth)).status;
  };
  for (const parentId of [leaf.id, root.id, other.id, 'all', 'inbox', '@recent', '@archive']) {
    expect(await send({ action: 'move', id: root.id, parentId, orderedIds: [root.id] })).toBe(400);
  }
  for (const id of ['all', '@archive', '@recent', other.id]) expect(await send({ action: 'delete', id })).toBe(400);
  expect(await send({ action: 'create', name: '深すぎる', parentId: leaf.id, ...style })).toBe(400);
  for (const orderedIds of [[root.id, other.id], [root.id, root.id], []]) {
    expect(await send({ action: 'move', id: root.id, parentId: null, orderedIds })).toBe(400);
  }
  expect(library.page('a', 'sample_a', '', '', 0)).toEqual(initial);
});

it('古い削除確認を拒否し、子孫を削除して残る親と未分類を同期する', async () => {
  const a = library.account('a');
  const root = await a.createFolder({ name: '親' });
  const child = await a.createFolder({ name: '子', parentId: root.id });
  const leaf = await a.createFolder({ name: '孫', parentId: child.id });
  const writer = syncClient(new IDBFactory(), (await register('read,folders')).token);
  const reader = syncClient(new IDBFactory());
  const first = (await writer.run()).page;
  await a.save({ tweetId: '11', snapshot: { ...snapshot, url: '' }, folderIds: [leaf.id] });
  await reader.run();
  const stale = folderChange({ action: 'delete', id: root.id }, first.cursor!);
  const conflict = await writer.run({ add: stale });
  expect(conflict.pending).toEqual([{ ...stale, conflict: true }]);
  const change = async (edit: FolderEdit) => {
    const add = folderChange(edit, (await writer.run()).page.cursor!);
    expect((await writer.run({ add })).pending).toEqual([]);
    return (await reader.run()).page;
  };
  await writer.run({ remove: stale.operation });
  const subset = await change({ action: 'delete', id: child.id });
  expect(subset.folders.map(f => f.id)).toEqual([root.id]);
  expect(subset.posts[0].folderIds).toEqual([root.id]);
  const last = await change({ action: 'delete', id: root.id });
  expect(last.posts[0].folderIds).toEqual(['inbox']);
  const renamed = await change({ action: 'edit', id: 'inbox', name: 'あとで', ...style });
  expect(renamed.folders).toMatchObject([{ id: 'inbox', name: 'あとで', ...style }]);
  const reset = await change({ action: 'edit', id: 'inbox', name: '整理中', ...style, color: null });
  expect(reset.folders[0]).not.toHaveProperty('color');
  expect(reset.posts[0].version).toEqual(last.posts[0].version);
  for (const edit of [
    { action: 'delete', id: 'inbox' },
    { action: 'move', id: 'inbox', parentId: null, orderedIds: ['inbox'] },
  ] as const) {
    expect((await post('operations', { ...operation('folder', { edit }, reset.cursor), writeApi: 1 },
      (await register('read,folders')).token)).status).toBe(400);
  }
  expect(verifyDatabase(db)).toBe(5);
});

it('所属更新の途中で失敗するとフォルダ、所属、版、履歴、再送記録をまとめて戻す', async () => {
  const a = library.account('a');
  const folder = await a.createFolder({ name: '見本' });
  await a.save({ tweetId: '11', snapshot: { ...snapshot, url: '' }, folderIds: [folder.id] });
  const before = library.page('a', 'sample_a', '', '', 0);
  const edit: FolderEdit = { action: 'delete', id: folder.id };
  const command = { kind: 'folder' as const, input: { edit }, base: before.cursor };
  db.exec("CREATE TRIGGER stop BEFORE DELETE ON folders BEGIN SELECT RAISE(ABORT,'STOP'); END");
  expect(() => library.apply('a', 'remove', command)).toThrow('STOP');
  db.exec('DROP TRIGGER stop');
  expect(library.page('a', 'sample_a', '', '', 0)).toEqual(before);
  library.apply('a', 'remove', command);
  expect(library.version('a', '11')?.revision).toBe(2);
  expect(verifyDatabase(db)).toBe(5);
});

it('別画面の保存を通知し、管理タブではページをまたいで全件を読む', async () => {
  const storage = new IDBFactory();
  const writer = syncClient(storage);
  const view = syncClient(storage);
  for (let n = 101; n <= 126; n++) {
    await library.account('a').save({ tweetId: String(n), folderIds: [], snapshot: { ...snapshot, url: '' } });
  }
  const initial = (await view.run(undefined, true)).page;
  expect(initial.posts).toHaveLength(26);
  expect((await view.run(undefined, initial)).page).toBe(initial);
  await writer.run({ add: { operation: randomUUID(), kind: 'save', input, base: null } });
  expect(writer.changed).toHaveBeenCalledTimes(1);
  const { page } = await view.run(undefined, initial);
  expect(page.posts).toHaveLength(27);
  expect(page.posts.some(p => p.tweetId === input.tweetId)).toBe(true);
  await writer.run();
  expect(writer.changed).toHaveBeenCalledTimes(1);
});

it('初回同期の途中で切断したら部分件数を出さず、続きから取得する', async () => {
  const storage = new IDBFactory();
  for (let n = 101; n <= 126; n++) {
    await library.account('a').save({ tweetId: String(n), folderIds: [], snapshot: { ...snapshot, url: '' } });
  }
  const view = syncClient(storage, (await register('read,folders')).token, batch => {
    if (batch.key) view.offline(true);
    return batch;
  });
  await expect(view.run(undefined, true)).rejects.toThrow('OFFLINE');
  const base = library.page('a', 'sample_a', '', '', 0).cursor;
  await expect(view.run({ add: folderChange({ action: 'delete', id: 'sample' }, base) })).rejects.toThrow('409');
  view.offline(false);
  expect((await view.run(undefined, true)).page.posts).toHaveLength(26);
});

it('管理タブの閲覧では保留中の保存を送らず、新しい操作も受け付けない', async () => {
  const storage = new IDBFactory();
  const writer = syncClient(storage);
  const view = syncClient(storage);
  await writer.run();
  writer.offline(true);
  const add: Pending = { operation: randomUUID(), kind: 'save', input, base: null };
  await writer.run({ add });
  const result = await view.run(undefined, true);
  expect(result.page.posts).toHaveLength(0);
  expect(view.sent).toEqual([]);
  expect(await pendingCount(endpoint, { ...meta, account: 'a' })).toBe(1);
  await expect(view.run({ add }, true)).rejects.toThrow('403');
});

it('初期取得中の更新は次の差分で回収し、異なる世代やアカウントを拒否する', async () => {
  const account = library.account('a');
  for (let n = 100; n < 126; n++) {
    await account.save({ tweetId: String(n), folderIds: [], snapshot: { ...snapshot, url: '' } });
  }
  const start = { ...meta, account: 'a', after: null, key: null };
  const first = await (await post('changes', start)).json();
  expect(first.posts).toHaveLength(25);
  await account.save({ tweetId: '10', folderIds: [], snapshot: { ...snapshot, url: '' } });
  const after = first.cursor;
  const last = await (await post('changes', { ...start, after, key: first.key })).json();
  expect(last).toMatchObject({ cursor: after, more: true, key: null });
  const delta = await (await post('changes', { ...start, after })).json();
  expect(delta.posts.map((p: typeof input) => p.tweetId)).toEqual(['10']);
  expect((await post('changes', { ...start, account: 'b' })).status).toBe(403);
  expect((await post('changes', { ...start, epoch: 'old' })).status).toBe(409);
  expect((await post('changes', { ...start, after: 99999 })).status).toBe(410);
});

it('旧版で保留した操作は非対応の間送らず、対応後に同じ ID で送る', async () => {
  const storage = new IDBFactory();
  const legacy = syncClient(storage, token, ({ writes, ...page }) => page);
  await legacy.run();
  legacy.offline(true);
  const add: Pending = { operation: randomUUID(), kind: 'save', input, base: null };
  await legacy.run({ add });
  const limited = syncClient(storage, token, page => ({ ...page, writes: { version: 1, operations: ['future'] } }));
  expect(await limited.run()).toMatchObject({ pending: [add], offline: false });
  await expect(limited.run({ add: { ...add, kind: 'create', input: { name: '見本' } } })).rejects.toThrow('409');
  expect(limited.sent).toEqual([]);
  const current = syncClient(storage);
  expect((await current.run()).pending).toEqual([]);
  expect(current.sent).toEqual([{ ...add, durable: true, writeApi: 1 }]);
});

it('読み取り版が違う間は未送信操作を破棄せず復帰後の旧形式で送る', async () => {
  const storage = new IDBFactory();
  const client = syncClient(storage, token, page => ({ ...page, api: 2 }));
  const add: Pending = { operation: randomUUID(), kind: 'save', input, base: null };
  await expect(client.run({ add })).rejects.toThrow('409');
  expect(client.sent).toEqual([]);
  const legacy = syncClient(storage, token, ({ writes, ...page }) => page);
  await legacy.run();
  expect(legacy.sent).toEqual([{ ...add, durable: true, writeApi: undefined }]);
});

it('既存の投稿は旧版の新規保存で置き換えず、全文補完でも未知の項目を残す', async () => {
  await post('operations', operation('save', input));
  db.exec(`UPDATE posts SET data = json_set(data, '$.future', 1, '$.snapshot.quote.extra', '見本')`);
  const base = library.version('a', '100');
  const full = { ...input, snapshot: { ...snapshot, text: snapshot.text + 'の続き' } };
  expect((await post('operations', operation('save', full))).status).toBe(409);
  expect((await post('operations', operation('enrich', full, base))).status).toBe(200);
  expect(await library.account('a').get('100')).toMatchObject({
    future: 1, snapshot: { text: full.snapshot.text, quote: { extra: '見本' } },
  });
});

it('オフライン保存と応答消失をまたいで再登録しても同じ操作を一度だけ確定する', async () => {
  const db = new IDBFactory();
  const a = syncClient(db);
  await a.run();
  a.offline(true);
  const add: Pending = { operation: randomUUID(), kind: 'save', input, base: null };
  expect(await a.run({ add })).toMatchObject({ pending: [add], offline: true });
  a.offline(false);
  a.dropResponse();
  expect((await a.run()).pending).toEqual([add]);
  const b = syncClient(db, (await register('read,save')).token);
  expect(await b.run()).toMatchObject({ pending: [], page: { posts: [{ tweetId: '100' }] } });
  expect(library.version('a', '100')?.revision).toBe(1);
});

it('2台とエージェントによる別々の追加を統合し、同時解除は競合として残す', async () => {
  const account = library.account('a');
  const folders = [];
  for (const name of ['港', '山', '空']) folders.push((await account.createFolder({ name })).id);
  const [one, two, three] = folders;
  await post('operations', operation('save', input));
  const a = syncClient(new IDBFactory());
  const b = syncClient(new IDBFactory(), (await register('read,classify')).token);
  const base = (await a.run()).page.posts[0].version;
  await b.run();
  const update = (id: string): Change => ({ add: {
    operation: randomUUID(), kind: 'classify', original: [], base, input: { tweetId: '100', folderIds: [id] },
  } });
  library.apply('a', randomUUID(), { kind: 'add', input: { tweetId: '100', folderIds: [three] }, base });
  await b.run(update(two));
  const merged = (await a.run(update(one))).page.posts[0];
  expect(new Set(merged.folderIds)).toEqual(new Set(folders));
  expect((await b.run()).page.posts).toEqual((await a.run()).page.posts);
  library.apply('a', randomUUID(), {
    kind: 'remove', input: { tweetId: '100', folderIds: [three] }, base: merged.version,
  });
  const conflict = await b.run({ add: {
    operation: randomUUID(), kind: 'classify', original: folders, base: merged.version,
    input: { tweetId: '100', folderIds: [one, three] },
  } });
  expect(conflict.pending[0].conflict).toBe(true);
  expect((await b.run({ remove: conflict.pending[0].operation })).pending).toEqual([]);
});

it('削除は専用権限を要求し、古い保存や補完で復活しない', async () => {
  await post('operations', operation('save', input));
  const a = syncClient(new IDBFactory());
  const base = (await a.run()).page.posts[0].version;
  const remove = operation('delete', { tweetId: '100' }, base);
  expect((await post('operations', remove)).status).toBe(403);
  const authorized = await register('read,delete');
  expect((await post('operations', remove, authorized.token)).status).toBe(200);
  expect((await a.run()).page.posts).toHaveLength(0);
  expect(() => verifyDatabase(db)).not.toThrow();
  expect((await post('operations', operation('enrich', input, base))).status).toBe(409);
  const stale = await post('operations', operation('save', input));
  expect(stale.status).toBe(409);
  const { deletion } = await stale.json();
  expect((await post('operations', operation('restore', input, deletion))).status).toBe(200);
  expect(library.version('a', '100')?.generation).not.toBe(base.generation);
});

const rich: Snapshot = {
  ...snapshot, url: 'https://x.com/sample_post/status/100',
  avatar: 'https://pbs.twimg.com/profile_images/1/a.png', createdAt: '2026-01-02T03:04:05.000Z',
  hasVideo: true, videoPoster: 'https://pbs.twimg.com/ext_tw_video_thumb/1/pu/img/a.jpg',
  hasLink: false, segments: [{ t: 'link', v: snapshot.text, href: 'https://x.com/sample_star' }],
  quote: {
    ...input.snapshot.quote, avatar: 'https://pbs.twimg.com/profile_images/2/b.png',
    media: ['https://pbs.twimg.com/media/b?format=jpg&name=small'], translated: true,
    url: 'https://x.com/sample_quote/status/99', createdAt: '2025-12-31T00:00:00Z',
    hasVideo: true, videoPoster: 'https://pbs.twimg.com/amplify_video_thumb/2/img/b.jpg',
    segments: [{ t: 'link', v: '花見', href: 'https://example.invalid/star' }],
  },
};

it('表示中の画像補完は翻訳と所属を維持し、同じ版の詳細画面だけで全文を確定する', async () => {
  const client = syncClient(new IDBFactory());
  const handle = input.handle;
  const saved = { ...rich, hasVideo: false, translated: true as const, truncated: true as const };
  delete saved.videoPoster;
  await client.run();
  const first = await client.run({ collect: {
    handle, repair: false, startedAt: 9000, posts: [capturePost(handle, '100', saved)],
  } });
  const before = first.page.posts[0];
  const fill = async (version: typeof before.version, detail: string | null, translated?: true) => {
    const incoming = {
      ...saved, truncated: undefined, text: '春のＡＢＣと桜の続き', segments: undefined, translated,
      media: ['https://pbs.twimg.com/media/test.jpg'],
    };
    const posts = [{ ...capturePost(handle, '100', incoming), version }];
    const result = await client.run({ collect: { handle, repair: true, detail, posts } });
    expect(result.pending).toHaveLength(0);
    return result.page.posts[0];
  };
  const media = await fill(before.version, '100');
  expect(media.snapshot).toMatchObject({ ...saved, media: ['https://pbs.twimg.com/media/test.jpg'] });
  expect((await fill(before.version, '100', true)).snapshot.truncated).toBe(true);
  expect((await fill(media.version, null, true)).snapshot.truncated).toBe(true);
  const full = await fill(media.version, '100', true);
  expect(full.snapshot.text).toBe('春のＡＢＣと桜の続き');
  expect(full.snapshot.translated).toBe(true);
  expect(full.folderIds).toEqual(before.folderIds);
});

it('取得した本文と引用の全項目が同期、全文補完、通常版への再出力で一致する', async () => {
  const client = syncClient(new IDBFactory());
  await client.run();
  const before = { ...rich, truncated: true as const };
  const collect = {
    handle: input.handle, repair: false, startedAt: 9000, posts: [capturePost(input.handle, '100', before)],
  };
  expect((await client.run({ collect })).page.posts[0]?.snapshot).toEqual(before);
  const full = {
    ...rich, text: rich.text + 'の続き', segments: [...rich.segments!, { t: 'text' as const, v: 'の続き' }],
  };
  const repair = { ...collect, repair: true, posts: [capturePost(input.handle, '100', full)] };
  expect((await client.run({ collect: repair })).page.posts[0]?.snapshot).toEqual(full);
  const output = join(tmpdir(), randomUUID() + '.postshelf');
  await exportGeneration(dir, output, 'export-db');
  try {
    const { data } = await inspectBackup(await openAsBlob(output));
    expect(data.bookmarks[0].savedAt).toBe(9000);
    expect(data.bookmarks[0].snapshot).toEqual(full);
  } finally {
    unlinkSync(output);
  }
});

it('旧保存分に同じ投稿の不足項目を補い、既存のアイコンと別の引用を上書きしない', async () => {
  const client = syncClient(new IDBFactory());
  await post('operations', operation('save', input));
  const first = await client.run();
  expect(first.page.posts[0].snapshot.hasVideo).toBeUndefined();
  const repair = async (source: Snapshot) => {
    const posts = [capturePost(input.handle, '100', source)];
    const result = await client.run({ collect: { handle: input.handle, repair: true, posts } });
    return result.page.posts[0].snapshot;
  };
  const quote = { ...rich.quote! };
  delete quote.translated;
  const other = { ...quote, handle: '@sample_other' };
  const saved = await repair({ ...rich, quote: other });
  expect(saved.quote).toEqual({ ...input.snapshot.quote, media: [] });
  expect(saved.hasLink).toBe(false);
  expect(saved.segments).toEqual(rich.segments);
  const next = await repair({ ...rich, avatar: quote.avatar, quote });
  expect(next).toEqual({ ...rich, quote });
});

it('旧形式で送った追加項目は無視せず拒否し、明示した形式では false を保つ', async () => {
  const plain = { ...snapshot, url: rich.url, hasVideo: false, hasLink: false };
  const captured = capturePost(input.handle, '100', plain);
  const request = operation('save', captured);
  expect((await post('operations', request)).status).toBe(400);
  expect((await post('operations', { ...request, writeApi: 1 })).status).toBe(200);
  expect((await library.account('a').get('100'))?.snapshot).toEqual(plain);
});

it('通常の未送信操作は破棄できず、非対応の版で保留した場合だけ破棄できる', async () => {
  const storage = new IDBFactory();
  const client = syncClient(storage);
  await client.run();
  client.offline(true);
  const add: Pending = {
    operation: randomUUID(), kind: 'save', input: capturePost(input.handle, '100', rich), base: null,
  };
  await client.run({ add });
  await expect(client.run({ remove: add.operation })).rejects.toThrow('409');
  const legacy = syncClient(storage, token, ({ writes, ...page }) => page);
  expect((await legacy.run()).pending).toEqual([add]);
  expect((await legacy.run({ remove: add.operation })).pending).toEqual([]);
  expect(legacy.sent).toEqual([]);
});

it('追加項目を扱えない旧サーバーには投稿を縮めて送らない', async () => {
  const storage = new IDBFactory();
  const legacy = syncClient(storage, token, ({ writes, ...page }) => page);
  const add: Pending = {
    operation: randomUUID(), kind: 'save', input: capturePost(input.handle, '100', rich), base: null,
  };
  expect((await legacy.run({ add })).pending).toEqual([add]);
  expect(legacy.sent).toEqual([]);
  const current = syncClient(storage);
  expect((await current.run()).page.posts[0]?.snapshot).toEqual(rich);
});

it.each([
  { avatar: 'https://pbs.twimg.com.example.invalid/a' },
  { createdAt: 'invalid' },
  { hasVideo: 1 },
  { hasLink: 'true' },
  { videoPoster: 'file:///a' },
  { segments: [{ t: 'link', v: snapshot.text, href: 'javascript:void(0)' }] },
  { segments: [{ t: 'text', v: '別の本文' }] },
  { quote: { ...rich.quote, url: 'https://example.invalid/sample_quote/status/2' } },
  { quote: { ...rich.quote, media: ['file:///a'] } },
  { quote: { ...rich.quote, segments: [{ t: 'text', v: '花見', extra: true }] } },
])('不正な投稿項目を保存前に拒否する %j', async patch => {
  const request = operation('save', { ...input, snapshot: { ...snapshot, ...patch } });
  expect((await post('operations', { ...request, writeApi: 1 })).status).toBe(400);
  expect(await library.account('a').get('100')).toBeFalsy();
});

function batch(startedAt: number, ...ids: string[]) {
  const posts = ids.map(id => id.startsWith('#')
    ? { tweetId: id.slice(1) }
    : { ...input, tweetId: id });
  return { handle: input.handle, repair: false, startedAt, posts };
}

it('通常版と同じ20件の区切り・同時刻・再取り込みで全投稿の順序と日時が一致する', async () => {
  vi.stubGlobal('chrome', undefined);
  seedBookmarks(installChromeMock(), []);
  const client = syncClient(new IDBFactory());
  await client.run();
  const ids = Array.from({ length: 22 }, (_, index) => String(200 - index));
  const startedAt = 1_800_000_000_000;
  for (const collect of [
    batch(startedAt, ...ids.slice(0, 20)),
    batch(startedAt, '#' + ids[19], ...ids.slice(20)),
    batch(startedAt, '300'),
    batch(startedAt + 5000, ids[0], ids[1]),
  ]) {
    const items = collect.posts.map(p => 'snapshot' in p
      ? { tweetId: p.tweetId, snapshot: { ...snapshot, url: 'https://x.com/sample_post/status/' + p.tweetId } }
      : { tweetId: p.tweetId });
    await addCollected(items, collect.startedAt, 'sample_a');
    const local = (await listBookmarksOf('sample_a')).sort((a, b) => b.savedAt - a.savedAt);
    const remote = (await client.run({ collect })).page.posts;
    expect(remote.map(p => [p.tweetId, p.savedAt])).toEqual(local.map(p => [p.tweetId, p.savedAt]));
  }
});

it('通信断をまたぐ一括保存で前回末尾を基準にし、再送しても日時を変えない', async () => {
  const client = syncClient(new IDBFactory());
  await client.run();
  client.offline(true);
  await client.run({ collect: batch(9000, '200', '100') });
  const next = batch(9000, '#100', '300', '400');
  await client.run({ collect: next });
  client.offline(false);
  client.dropResponse();
  await client.run();
  const result = await client.run();
  expect(result.page.posts.map(p => [p.tweetId, p.savedAt])).toEqual([
    ['200', 9000], ['100', 8000], ['300', 7000], ['400', 6000],
  ]);
  expect(client.sent[1]).toEqual(client.sent[0]);
  await client.run({ collect: { ...next, startedAt: 99000 } });
  expect(client.sent).toHaveLength(5);
});

it('保存済みの間は小数ミリ秒を維持し、同時刻は元の順で別端末にも表示する', async () => {
  const client = syncClient(new IDBFactory());
  await client.run();
  await client.run({ collect: batch(9001, '200') });
  await client.run({ collect: batch(9000, '100') });
  await client.run({ collect: batch(9000, '50') });
  await client.run({ collect: batch(9999, '#200', '300', '#100') });
  const other = await syncClient(new IDBFactory()).run();
  expect(other.page.posts.map(p => [p.tweetId, p.savedAt])).toEqual([
    ['200', 9001], ['300', 9000.5], ['100', 9000], ['50', 9000],
  ]);
  const page = library.page('a', input.handle, '', '', 0);
  expect(page.posts.map(p => p.tweetId)).toEqual(other.page.posts.map(p => p.tweetId));
});

it('順序補正の保留中に同じ取り込みを再試行しても保存のスキップには数えない', async () => {
  const client = syncClient(new IDBFactory());
  await client.run();
  await client.run({ collect: batch(9000, '100', '200') });
  const head = batch(10000, '200', '#100');
  const collect = { ...head, posts: head.posts.map((p, listIndex) => ({ ...p, listIndex })) };
  client.offline(true);
  const first = await client.run({ collect });
  expect(first.pending).toMatchObject([{ kind: 'order', runStartedAt: 10000 }]);
  const retry = await client.run({ collect });
  expect(retry.pending).toEqual(first.pending);
  expect(retry.skipped).toEqual([]);
  expect(retry.notice).toBeUndefined();
});

it('先頭の連続した未分類だけを下から補正する', async () => {
  const client = syncClient(new IDBFactory());
  await client.run();
  await client.run({ collect: batch(9000, '100', '200', '300') });
  const head = batch(10000, '#300', '#200', '#100');
  const posts = head.posts.map((p, listIndex) => ({ ...p, listIndex }));
  const result = await client.run({ collect: { ...head, posts } });
  expect(result.page.posts.map(p => [p.tweetId, p.savedAt])).toEqual([
    ['300', 9002], ['200', 9001], ['100', 9000],
  ]);
});

it('日時指定は対応版の新規保存だけに限り、同じ操作 ID の日時変更を拒否する', async () => {
  const timed = { ...input, collectedAt: 9000 };
  const request = operation('save', timed);
  expect((await post('operations', request)).status).toBe(400);
  for (const collectedAt of ['9000', null, 1e20]) {
    const bad = { ...request, writeApi: 1, input: { ...input, collectedAt } };
    expect((await post('operations', bad)).status).toBe(400);
  }
  expect((await post('operations', { ...request, writeApi: 1 })).status).toBe(200);
  const changed = { ...request, writeApi: 1, input: { ...input, collectedAt: 9999 } };
  expect((await post('operations', changed)).status).toBe(409);
  const update = operation('enrich', timed, library.version('a', '100'));
  expect((await post('operations', { ...update, writeApi: 1 })).status).toBe(400);
  expect(library.detail('a', input.handle, '100').savedAt).toBe(9000);
});

it('取り込み待ちの間に別端末が削除した投稿は復活させず、競合にも残さない', async () => {
  const client = syncClient(new IDBFactory());
  await client.run();
  client.offline(true);
  await client.run({ collect: batch(9000, '100') });
  await post('operations', operation('save', input));
  const authorized = await register('read,delete');
  const remove = operation('delete', { tweetId: '100' }, library.version('a', '100'));
  expect((await post('operations', remove, authorized.token)).status).toBe(200);
  client.offline(false);
  expect(await client.run()).toMatchObject({
    pending: [], page: { posts: [] }, notice: { count: 1, tweetId: '100', reason: 'conflict' },
  });
  expect(client.sent).toMatchObject([{ kind: 'save', input: { collectedAt: 9000 } }]);
});

it('片側更新中は順序情報を捨てず、対応後に取り込み開始時の日時を送る', async () => {
  const storage = new IDBFactory();
  const client = syncClient(storage);
  await client.run();
  client.offline(true);
  const held = await client.run({ collect: batch(9000, '100') });
  const old = syncClient(storage, token, page => ({
    ...page, writes: { version: 1, operations: ['save'], snapshot: 2 },
  }));
  expect((await old.run()).pending).toEqual(held.pending);
  expect(old.sent).toEqual([]);
  await expect(old.run({ collect: batch(8000, '200') })).rejects.toThrow('409');
  client.offline(false);
  expect((await client.run()).page.posts).toMatchObject([{ tweetId: '100', savedAt: 9000 }]);
});

it.each(['classify', 'archive'] as const)('補正の送信前に別端末が %s した投稿を変更しない', async kind => {
  const client = syncClient(new IDBFactory());
  await client.run();
  const first = await client.run({ collect: batch(9000, '100', '200') });
  client.offline(true);
  const head = batch(10000, '#200', '#100');
  const posts = head.posts.map((p, listIndex) => ({ ...p, listIndex }));
  const held = await client.run({ collect: { ...head, posts } });
  expect(held.pending).toMatchObject([{ kind: 'order' }]);
  const base = first.page.posts[1].version;
  const tweetId = '200';
  if (kind === 'classify') {
    const folder = await library.account('a').createFolder({ name: '見本' });
    library.apply('a', randomUUID(), { kind, input: { tweetId, folderIds: [folder.id] }, base });
  } else {
    library.apply('a', randomUUID(), { kind, input: { tweetId }, base });
  }
  const current = library.version('a', tweetId);
  client.offline(false);
  expect((await client.run()).pending).toEqual([]);
  const retry = operation('order', held.pending[0].input, current);
  expect((await post('operations', { ...retry, writeApi: 1 })).status).toBe(409);
  expect(library.version('a', tweetId)).toEqual(current);
  expect(library.detail('a', input.handle, tweetId).savedAt).toBe(8000);
});

it('自動取り込みの重複を抑え、保存済みの短い本文だけを補完する', async () => {
  const client = syncClient(new IDBFactory());
  await client.run();
  const collect = { handle: input.handle, repair: false, startedAt: 9000, posts: [input, input] };
  const first = await client.run({ collect });
  expect(first.page.posts).toHaveLength(1);
  const full = { ...input, snapshot: { ...snapshot, text: snapshot.text + 'の続き' } };
  const repair = { ...collect, repair: true, posts: [full, { ...full, tweetId: '200' }] };
  const next = await client.run({ collect: repair });
  expect(next.page.posts).toMatchObject([{ snapshot: { text: full.snapshot.text }, version: { revision: 2 } }]);
  expect(next.page.posts[0].snapshot.truncated).toBeUndefined();
  expect((await client.run({ collect })).page.posts).toEqual(next.page.posts);
  await expect(client.run({ collect: { ...collect, handle: 'sample_b' } })).rejects.toThrow('403');
});

it('補完で本文が変わらない場合は保存済みのリンクを保つ', async () => {
  const segments = [{ t: 'link' as const, v: snapshot.text, href: 'https://example.invalid/star' }];
  await library.account('a').save({
    tweetId: '100', folderIds: [],
    snapshot: { ...snapshot, url: 'https://x.com/sample_post/status/100', truncated: true, segments },
  });
  const base = library.version('a', '100');
  const shorter = { ...input, snapshot: { ...snapshot, text: '春' } };
  expect((await post('operations', operation('enrich', shorter, base))).status).toBe(200);
  expect(library.detail('a', 'sample_a', '100')).toMatchObject({
    version: base, snapshot: { text: snapshot.text, truncated: true, segments },
  });
  const same = operation('enrich', { ...input, snapshot }, base);
  expect((await post('operations', same)).status).toBe(200);
  const result = library.detail('a', 'sample_a', '100');
  expect(result.snapshot.segments).toEqual(segments);
  expect(result.snapshot.truncated).toBeUndefined();
});

it.each([true, false])('同じ全文を受け取って古い短文の断片を修復する（新しい断片 %s）', async withParts => {
  await library.account('a').save({
    tweetId: '100', folderIds: [],
    snapshot: { ...rich, segments: [{ t: 'text', v: '春' }] },
  });
  const next = capturePost(input.handle, '100', { ...rich, segments: withParts ? rich.segments : undefined });
  const command = operation('enrich', next, library.version('a', '100'));
  expect((await post('operations', { ...command, writeApi: 1 })).status).toBe(200);
  expect(library.detail('a', 'sample_a', '100').snapshot.segments).toEqual(next.snapshot.segments);
});

it.each([true, false])('省略から全文への更新時だけ翻訳の印も入れ替える（翻訳済み %s）', async translated => {
  await library.account('a').save({
    tweetId: '100', folderIds: [],
    snapshot: { ...rich, truncated: true, translated: translated ? undefined : true },
  });
  const next = { ...snapshot, text: '全文', ...(translated && { translated: true }) };
  const command = operation('enrich', { ...input, snapshot: next }, library.version('a', '100'));
  expect((await post('operations', command)).status).toBe(200);
  const result = library.detail('a', 'sample_a', '100');
  expect(result.snapshot.text).toBe('全文');
  expect(!!result.snapshot.translated).toBe(translated);
  expect(result.snapshot.truncated).toBeUndefined();
  expect(result.snapshot.segments).toBeUndefined();
  const other = { ...snapshot, ...(!translated && { translated: true }) };
  const stale = operation('enrich', { ...input, snapshot: other }, result.version);
  expect((await post('operations', stale)).status).toBe(409);
});

it('写真付きの旧投稿に動画とリンクを全文と同じ操作で再送する', async () => {
  const media = ['https://pbs.twimg.com/media/a.jpg'];
  await library.account('a').save({
    tweetId: '100', folderIds: [],
    snapshot: { ...snapshot, url: rich.url, media, truncated: true, createdAt: 'legacy' },
  });
  const client = syncClient(new IDBFactory());
  const base = (await client.run()).page.posts[0].version;
  client.offline(true);
  const full = capturePost(input.handle, '100', { ...rich, text: '春のＡＢＣと桜の全文', hasLink: true });
  const add: Pending = { operation: randomUUID(), kind: 'enrich', input: full, base, automatic: true };
  expect((await client.run({ add })).pending).toEqual([add]);
  client.offline(false);
  expect((await client.run()).page.posts[0].snapshot).toMatchObject({
    text: full.snapshot.text, media, hasLink: true, hasVideo: true, videoPoster: rich.videoPoster,
  });
  expect(client.sent).toHaveLength(1);
});

it('全文に対応する新しいリンク断片を本文と一緒に確定する', async () => {
  await post('operations', operation('save', input));
  const segments = [
    { t: 'text' as const, v: snapshot.text },
    { t: 'link' as const, v: '続き', href: 'https://example.invalid/more' },
  ];
  const full = { ...snapshot, url: 'https://x.com/sample_post/status/100', text: snapshot.text + '続き', segments };
  library.apply('a', randomUUID(), {
    kind: 'enrich', base: library.version('a', '100')!,
    input: { tweetId: '100', folderIds: [], snapshot: full },
  });
  expect(library.detail('a', 'sample_a', '100')).toMatchObject({
    version: { revision: 2 }, snapshot: { text: full.text, segments, quote: input.snapshot.quote },
  });
});

it('同じ投稿の後続操作と操作 ID の使い回しを拒否し、再起動後も別の投稿を順に送る', async () => {
  const storage = new IDBFactory();
  const client = syncClient(storage);
  await client.run();
  client.offline(true);
  const first: Pending = { kind: 'save', operation: randomUUID(), input, base: null };
  await client.run({ add: first });
  const second = { ...first, input: { ...input, tweetId: '200' } };
  await expect(client.run({ add: second })).rejects.toThrow('PENDING');
  for (const kind of ['save', 'classify', 'delete'] as const) {
    await expect(client.run({ add: { ...first, kind, operation: randomUUID() } })).rejects.toThrow('PENDING');
  }
  second.operation = randomUUID();
  expect((await client.run({ add: second })).pending).toEqual([first, second]);
  const restarted = syncClient(storage);
  restarted.rejectNext(401);
  await expect(restarted.run()).rejects.toThrow('401');
  restarted.dropResponse();
  expect((await restarted.run()).pending).toEqual([first, second]);
  expect((await restarted.run()).pending).toEqual([]);
  expect(restarted.sent).toMatchObject([first, first, second]);
});

it('同じフォルダの再編集を拒否し、別のフォルダの外観は続けて変更できる', async () => {
  const account = library.account('a');
  const a = await account.createFolder({ name: '甲' });
  const b = await account.createFolder({ name: '乙' });
  const client = syncClient(new IDBFactory(), (await register('read,folders')).token);
  const cursor = (await client.run()).page.cursor!;
  client.offline(true);
  const edit = (id: string, name: string) => folderChange({ action: 'edit', id, name, ...style }, cursor);
  const first = edit(a.id, '赤');
  const second = edit(b.id, '青');
  await client.run({ add: first });
  await expect(client.run({ add: edit(a.id, '緑') })).rejects.toThrow('PENDING');
  expect((await client.run({ add: second })).pending).toEqual([first, second]);
  client.offline(false);
  expect((await client.run()).pending).toEqual([]);
  expect(client.sent).toMatchObject([first, second]);
});

it.each(['move', 'delete'] as const)('未送信の保存と %s はどちらが先でも後からの追加を拒否する', async action => {
  const { id } = await library.account('a').createFolder({ name: '資料' });
  const client = syncClient(new IDBFactory(), (await register('read,save,folders')).token);
  const save: Pending = { kind: 'save', operation: randomUUID(), input, base: null };
  const change = (base: number) => folderChange(action === 'move'
    ? { action, id, orderedIds: [id], parentId: null } : { action, id }, base);
  const first = (await client.run()).page.cursor!;
  client.offline(true);
  await client.run({ add: save });
  await expect(client.run({ add: change(first) })).rejects.toThrow('PENDING');
  client.offline(false);
  const edit = change((await client.run()).page.cursor!);
  client.offline(true);
  await client.run({ add: edit });
  await expect(client.run({ add: save })).rejects.toThrow('PENDING');
  await expect(client.run({ collect: batch(9000, '200') })).rejects.toThrow('PENDING');
  expect((await client.run()).pending).toEqual([edit]);
});

it('競合済みのフォルダ削除は残し、保存と自動取り込みは継続する', async () => {
  const { id } = await library.account('a').createFolder({ name: '資料' });
  const client = syncClient(new IDBFactory(), (await register('read,save,folders')).token);
  const stale = folderChange({ action: 'delete', id }, (await client.run()).page.cursor!);
  await post('operations', operation('save', { ...input, tweetId: '300' }));
  const conflict = (await client.run({ add: stale })).pending;
  expect(conflict).toEqual([{ ...stale, conflict: true }]);
  await client.run({ add: { kind: 'save', operation: randomUUID(), input, base: null } });
  const result = await client.run({ collect: batch(9000, '200') });
  expect(result.pending).toEqual(conflict);
  expect(result.page.posts.map(post => post.tweetId).sort()).toEqual(['100', '200', '300']);
});

it('自動取り込みのスキップは再起動後も残り、古い画面で新しい通知は閉じられない', async () => {
  const storage = new IDBFactory();
  const client = syncClient(storage);
  await client.run();
  client.offline(true);
  const collect = batch(9000, '100');
  const first = await client.run({ collect });
  const again = await client.run({ collect });
  expect(again.pending).toEqual(first.pending);
  expect(again.skipped).toEqual([]);
  expect(again.notice).toBeUndefined();
  const other = await client.run({ collect: batch(9500, '100') });
  expect(other.skipped).toEqual(['100']);
  await client.run({ collect: { ...collect, repair: true } });
  const restarted = syncClient(storage);
  const result = await restarted.run({ dismiss: other.notice!.id });
  expect(result.notice).toMatchObject({ count: 1, edits: 1, reason: 'pending', tweetId: '100' });
  expect((await restarted.run({ dismiss: result.notice!.id })).notice).toBeUndefined();
  expect(restarted.sent).toHaveLength(1);
});

it('切断中の分類に続く削除を拒否し、別端末の分類と競合したら、確認後の分類だけを新しい版へ適用する', async () => {
  const account = library.account('a');
  const a = await account.createFolder({ name: '海' });
  const b = await account.createFolder({ name: '山' });
  await post('operations', operation('save', input));
  const client = syncClient(new IDBFactory());
  const base = (await client.run()).page.posts[0].version;
  client.offline(true);
  const add: Pending = {
    operation: randomUUID(), kind: 'classify', base, input: { tweetId: '100', folderIds: [a.id] },
  };
  await client.run({ add });
  await expect(client.run({ add: {
    operation: randomUUID(), kind: 'delete', base, input: { tweetId: '100' },
  } })).rejects.toThrow('PENDING');
  library.apply('a', randomUUID(), { kind: 'add', input: { tweetId: '100', folderIds: [b.id] }, base });
  client.offline(false);
  const conflict = await client.run();
  expect(conflict.pending[0].conflict).toBe(true);
  const remote = conflict.remote[add.operation]!;
  expect(remote.folderIds).toEqual([b.id]);
  const result = await client.run({
    remove: add.operation, add: { ...add, operation: randomUUID(), base: remote.version },
  });
  expect(result.pending).toEqual([]);
  expect(result.page.posts[0].folderIds).toEqual([a.id]);
});

it('削除と競合した保存は確認した削除版と同じ投稿だけで置換し、古い確認を再利用しない', async () => {
  const client = syncClient(new IDBFactory());
  await client.run();
  client.offline(true);
  const save: Pending = { kind: 'save', operation: randomUUID(), input, base: null };
  await client.run({ add: save });
  await post('operations', operation('save', input));
  const remove = operation('delete', { tweetId: '100' }, library.version('a', '100'));
  await post('operations', remove, (await register('read,delete')).token);
  client.offline(false);
  const conflict = (await client.run()).pending[0];
  expect(conflict.deletion).toBeGreaterThan(0);
  const add: Pending = { ...save, kind: 'restore', operation: randomUUID(), base: conflict.deletion! };
  const resolve = { remove: save.operation, add };
  await expect(client.run({ ...resolve, add: { ...add, base: 0 } })).rejects.toThrow('409');
  await expect(client.run({ ...resolve, add: { ...add, input: { ...input, tweetId: '200' } } })).rejects.toThrow('409');
  expect((await client.run()).pending).toEqual([conflict]);
  // 確認後に別端末が保存して再び削除したら、古い削除版で復活させない。
  await post('operations', operation('restore', input, conflict.deletion!));
  const newer = operation('delete', { tweetId: '100' }, library.version('a', '100'));
  await post('operations', newer, (await register('read,delete')).token);
  const retry = (await client.run(resolve)).pending[0];
  expect(retry.deletion).toBeGreaterThan(conflict.deletion!);
  await expect(client.run(resolve)).rejects.toThrow('409');
  const confirmed = { ...add, operation: randomUUID(), base: retry.deletion! };
  expect((await client.run({ remove: add.operation, add: confirmed })).pending).toEqual([]);
  expect(client.sent).toMatchObject([save, add, confirmed]);
});

it('失効後はキャッシュを返さず、読み取り専用で再登録しても未送信の保存を実行しない', async () => {
  const storage = new IDBFactory();
  const device = await register('read,save');
  const client = syncClient(storage, device.token);
  await client.run();
  client.offline(true);
  await client.run({ add: { operation: randomUUID(), kind: 'save', input, base: null } });
  devices.revoke(device.id);
  client.offline(false);
  await expect(client.run()).rejects.toThrow('401');
  const reader = syncClient(storage, (await register('read')).token);
  const held = await reader.run();
  expect(held.page.posts).toEqual([]);
  expect(held.pending[0].conflict).toBeFalsy();
  expect(reader.sent).toEqual([]);
  const writer = syncClient(storage, (await register('read,save')).token);
  expect((await writer.run()).pending).toEqual([]);
  await writer.run();
  expect(writer.sent).toMatchObject([{ operation: held.pending[0].operation }]);
});

it.each([400, 403, 404])('送信拒否 %i でも次の保存を妨げず、失敗分だけを取り消せる', async status => {
  const client = syncClient(new IDBFactory());
  await client.run();
  client.rejectNext(status);
  const posts = [input, { ...input, tweetId: '101' }];
  const result = await client.run({ collect: { handle: input.handle, posts, repair: false, startedAt: 9000 } });
  expect(result.pending).toMatchObject([{ conflict: true, input: { tweetId: '100' } }]);
  expect(result.page.posts.map(p => p.tweetId)).toEqual(['101']);
  expect((await client.run({ remove: result.pending[0].operation })).pending).toEqual([]);
});

it('復元前の未送信を同じ保存先の全アカウントで集計する', async () => {
  vi.stubGlobal('indexedDB', new IDBFactory());
  for (const [account, epoch, count] of [['a', 'old', 1], ['b', 'old', 2], ['a', 'other', 3]] as const) {
    await pendingCount(endpoint, { serverId: 'sample', epoch, account });
    const key = JSON.stringify([endpoint, 'sample', epoch, account]);
    await new Promise<void>((resolve, reject) => {
      const req = indexedDB.open('postshelf:sync:' + key);
      req.onerror = () => reject(req.error);
      req.onsuccess = () => {
        const tx = req.result.transaction('state', 'readwrite');
        tx.objectStore('state').put(Array(count).fill({}), 'pending');
        req.result.close();
        tx.oncomplete = () => resolve();
      };
    });
  }
  expect(await pendingAccounts(endpoint, 'sample', 'old')).toEqual([
    { account: 'a', count: 1 }, { account: 'b', count: 2 },
  ]);
  expect(await pendingAccounts(endpoint, 'other', 'old')).toEqual([]);
  expect(await pendingAccounts('other', 'sample', 'old')).toEqual([]);
});

it.each([false, true])('応答だけが期限切れなら同じ ID を競合に残す（自動 %s）', async automatic => {
  const client = syncClient(new IDBFactory());
  await client.run();
  const add: Pending = { operation: randomUUID(), kind: 'save', input, base: null, automatic };
  client.dropResponse();
  expect((await client.run({ add })).pending).toEqual([add]);
  db.exec('UPDATE operations SET committed_at = 0');
  expect(maintain(join(dir, 'library.sqlite'), true).receipts).toBe(1);
  expect((await client.run()).pending).toEqual([{ ...add, conflict: true }]);
  expect((await client.run()).pending).toEqual([{ ...add, conflict: true }]);
  expect(client.sent).toHaveLength(2);
  expect(library.version('a', '100')?.revision).toBe(1);
});

it('応答消失後に削除された投稿を復活させず、期限切れとは別の未送信を確定する', async () => {
  const client = syncClient(new IDBFactory());
  await client.run();
  const first: Pending = { operation: randomUUID(), kind: 'save', input, base: null, automatic: true };
  client.dropResponse();
  expect((await client.run({ add: first })).pending).toEqual([first]);
  db.exec('UPDATE operations SET committed_at = 0');
  const base = library.version('a', input.tweetId)!;
  library.apply('a', 'remove', { kind: 'delete', input: { tweetId: input.tweetId }, base });
  expect(maintain(join(dir, 'library.sqlite'), true).receipts).toBe(1);
  const second: Pending = { operation: randomUUID(), kind: 'save', input: { ...input, tweetId: '101' }, base: null };
  const result = await client.run({ add: second });
  expect(result.pending).toEqual([{ ...first, conflict: true }]);
  expect(library.version('a', '100')).toBeNull();
  expect(library.version('a', '101')?.revision).toBe(1);
  expect(client.sent).toHaveLength(3);
});

it('履歴整理後に古い端末は未送信を保護して全件を取り直す', async () => {
  const client = syncClient(new IDBFactory());
  await client.run();
  const add: Pending = { operation: randomUUID(), kind: 'save', input, base: null };
  client.offline(true);
  await client.run({ add });
  client.offline(false);
  const command = { kind: 'create' as const, input: { name: '見本' } };
  const folder = library.apply('a', 'first', command);
  db.exec(`
    UPDATE operations SET committed_at = 0;
    INSERT INTO changes(account,kind,target) VALUES ('a','delete','23'), ('a','folder-delete','removed');
    WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<10002)
      INSERT INTO changes(account,kind,target) SELECT 'a','folder-update',id FROM folders,n WHERE account='a';
  `);
  const file = join(dir, 'library.sqlite');
  expect(maintain(file)).toMatchObject({ receipts: 1, changes: 2, confirmed: false });
  expect(library.apply('a', 'first', command)).toEqual(folder);
  expect(library.changes('a', 0)).toHaveLength(100);
  expect(maintain(file, true)).toMatchObject({ receipts: 1, changes: 2 });
  expect(() => library.apply('a', 'first', command)).toThrow('OPERATION_RESULT_EXPIRED');
  expect(library.changes('b', 0)).toEqual([]);
  expect(() => library.changes('a', 2)).toThrow('INVALID_CURSOR');
  expect(library.changes('a', 5)).toHaveLength(100);
  expect(db.prepare('SELECT target FROM changes WHERE seq < 5 ORDER BY seq').all())
    .toEqual([{ target: '23' }, { target: 'removed' }]);
  expect(verifyDatabase(db)).toBe(5);
  const result = await client.run();
  expect(result.page.folders).toContainEqual(folder);
  expect(result.pending).toEqual([{ ...add, conflict: true }]);
  expect(client.sent).toEqual([]);
  expect(maintain(file, true)).toMatchObject({ receipts: 0, changes: 0 });
});

it('差分の期限切れ時は操作を退避し、復元前の未送信件数だけを取得できる', async () => {
  const client = syncClient(new IDBFactory());
  await client.run();
  client.expireCursor();
  const add: Pending = { operation: randomUUID(), kind: 'save', input, base: null };
  const result = await client.run({ add });
  expect(result.pending).toEqual([{ ...add, conflict: true }]);
  expect(result.page.posts).toEqual([]);
  const identity = { ...meta, account: 'a' };
  expect(await pendingCount(endpoint, identity)).toBe(1);
  expect(await pendingCount(endpoint, { ...identity, epoch: 'new' })).toBe(0);
});

it('退避と同じ書き込みロックで待ち時間を超えた保存は解放後に同じ ID で再送できる', async () => {
  const client = syncClient(new IDBFactory());
  await client.run();
  const add: Pending = { operation: randomUUID(), kind: 'save', input, base: null };
  const lock = new DatabaseSync(join(dir, 'library.sqlite'));
  const apply = library.apply.bind(library);
  const write = vi.spyOn(library, 'apply').mockImplementationOnce((...args) => {
    lock.exec('BEGIN IMMEDIATE');
    return apply(...args);
  });
  try {
    expect((await client.run({ add })).pending).toEqual([{ ...add, failures: 1 }]);
  } finally {
    write.mockRestore();
    lock.close();
  }
  const result = await client.run();
  expect(result.pending).toHaveLength(0);
  expect(result.page.posts).toHaveLength(1);
  expect(client.sent).toEqual([expect.objectContaining({ operation: add.operation }), client.sent[0]]);
}, 20000);

it('フォルダの更新・移動・削除をページ境界越しに反映し、全再取得と一致する', async () => {
  const account = library.account('a');
  const root = await account.createFolder({ name: '親' });
  const child = await account.createFolder({ name: '子', parentId: root.id });
  const post = { tweetId: input.tweetId, snapshot: { ...snapshot, url: '' } };
  await account.save({ ...post, folderIds: [child.id] });
  const client = syncClient(new IDBFactory());
  const initial = await client.run();
  expect(initial.page.posts[0].folderIds).toContain(root.id);
  const update = db.prepare("UPDATE folders SET data=json_set(data,'$.name',?) WHERE account='a' AND id=?");
  for (let i = 0; i < 26; i++) update.run('変更' + i, child.id);
  expect((await client.run()).page.folders.find(f => f.id === child.id)?.name).toBe('変更25');
  db.prepare("UPDATE folders SET parent=NULL,data=json_remove(data,'$.parentId') WHERE account='a' AND id=?")
    .run(child.id);
  await account.save({ ...post, folderIds: [child.id] });
  const moved = (await client.run()).page;
  expect(moved.folders.find(f => f.id === child.id)?.parentId).toBeUndefined();
  expect(moved.posts[0].folderIds).toEqual([child.id]);
  await account.save({ ...post, folderIds: [] });
  db.exec("DELETE FROM folders WHERE account='a' AND id<>'inbox'");
  const delta = (await client.run()).page;
  expect(delta.folders.map(f => f.id)).toEqual(['inbox']);
  expect(delta.posts[0].folderIds).toEqual(['inbox']);
  expect(delta).toEqual((await syncClient(new IDBFactory()).run()).page);
  expect(verifyDatabase(db)).toBe(5);
});

it('最後のフォルダを削除すると空の一覧を反映する', async () => {
  db.exec(`INSERT INTO folders VALUES ('a','100',NULL,'{"accountId":"a","id":"100"}')`);
  const client = syncClient(new IDBFactory());
  expect((await client.run()).page.folders).toHaveLength(1);
  db.exec("DELETE FROM folders WHERE account='a'");
  const batch = library.sync('a', 'sample_a', 0, null);
  expect(batch).toMatchObject({ folders: [], removed: [], posts: [] });
  expect((await client.run()).page.folders).toEqual([]);
});

it('投稿と同じ ID のフォルダを更新・削除しても投稿の版や差分を変えない', async () => {
  await library.account('a').save({ tweetId: '100', folderIds: [], snapshot: { ...snapshot, url: '' } });
  db.exec(`INSERT INTO folders VALUES ('a','100',NULL,'{"accountId":"a","id":"100"}')`);
  const before = library.sync('a', 'sample_a', null, null);
  const version = library.version('a', '100');
  expect(version).not.toBeNull();
  db.exec(`UPDATE folders SET data=json_set(data,'$.name','改名') WHERE id='100';
    DELETE FROM folders WHERE id='100'`);
  expect(library.version('a', '100')).toEqual(version);
  expect(library.sync('a', 'sample_a', before.cursor, null)).toMatchObject({ posts: [], removed: [] });
  expect(library.sync('a', 'sample_a', null, null).posts).toEqual(before.posts);
});

it.each(['missing', 'self', 'inbox'])('不正な親を含むツリーで端末の同期位置を進めない（%s）', async parentId => {
  const storage = new IDBFactory();
  const client = syncClient(storage);
  await client.run();
  const folder = await library.account('a').createFolder({ name: '見本' });
  const invalid = syncClient(storage, token, page => ({
    ...page, folders: [{ ...folder, parentId: parentId === 'self' ? folder.id : parentId }],
  }));
  await expect(invalid.run()).rejects.toThrow('409');
  expect((await client.run()).page.folders).toEqual([folder]);
});

it('一時的なサーバーエラーは同じ操作で再送し、繰り返し失敗した場合だけ競合にする', async () => {
  const client = syncClient(new IDBFactory());
  await client.run();
  const add: Pending = { operation: randomUUID(), kind: 'save', input, base: null };
  client.rejectNext(503);
  expect((await client.run({ add })).pending).toEqual([{ ...add, failures: 1 }]);
  expect((await client.run()).page.posts).toHaveLength(1);
  const next = { ...add, operation: randomUUID(), input: { ...input, tweetId: '101' } };
  for (let i = 0; i < 3; i++) {
    client.rejectNext(500);
    await client.run(i ? undefined : { add: next });
  }
  expect((await client.run()).pending).toMatchObject([{ operation: next.operation, conflict: true }]);
});

it('ブラウザ同期は日次退避の警告だけを通知し、退避先や障害の詳細を渡さない', async () => {
  const status = join(dir, 'backup.json');
  const fields = { ...meta, account: 'a', after: null, key: null };
  const sync = async () => (await post('changes', fields)).json();
  expect((await sync()).backupWarning).toBe(false);
  writeFileSync(status, JSON.stringify({ enabled: true, alert: 'FAILED:secret', target: 'secret' }));
  const failed = await sync();
  expect(failed.backupWarning).toBe(true);
  expect(JSON.stringify(failed)).not.toContain('secret');
  writeFileSync(status, JSON.stringify({ enabled: true, alert: 'RUNNING' }));
  expect((await sync()).backupWarning).toBe(false);
  utimesSync(status, 1, 1);
  expect((await sync()).backupWarning).toBe(true);
});
