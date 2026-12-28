import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { beforeEach, expect, it } from 'vitest';
import { editBackup } from '../server/src/accountData';
import { imageSchema, profileSchema } from '../server/src/imageSchema';
import { copyDatabase, verifyDatabase } from '../server/src/recovery';
import { SCHEMA } from '../server/src/schema.mjs';
import { withImageSize } from '../src/shared/media';

let root: string;
let source: string;
const move = { kind: 'move', from: 'a', to: 'b' } as const;
const erase = { kind: 'erase', from: 'a' } as const;
const reset = { kind: 'reset' } as const;

beforeEach(async ({ onTestFinished }) => {
  root = mkdtempSync(join(tmpdir(), 'postshelf-owner-'));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  const file = join(root, 'library.sqlite');
  const db = new DatabaseSync(file);
  db.exec(SCHEMA);
  db.exec(`
    INSERT INTO metadata VALUES ('server','epoch');
    INSERT INTO accounts VALUES ('a'),('b'),('c');
    INSERT INTO account_links VALUES ('a','sample_a'),('b','sample_b');
  `);
  const image = Buffer.from('R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==', 'base64');
  const hash = createHash('sha256').update(image).digest('hex');
  mkdirSync(join(root, 'images'));
  writeFileSync(join(root, 'images', hash), image);
  const index = new DatabaseSync(join(root, 'images.sqlite'));
  index.exec(imageSchema + profileSchema + "INSERT INTO generation VALUES ('server','epoch')");
  index.prepare('INSERT INTO images VALUES (?,?)').run(hash, image.length);
  for (const accountId of ['a', 'b', 'c']) {
    for (const id of ['inbox', 'root', 'child']) {
      const parentId = id === 'child' ? 'root' : undefined;
      const f = { accountId, id, name: id + accountId, parentId, order: 1 };
      db.prepare('INSERT INTO folders VALUES (?,?,?,?)').run(accountId, id, parentId ?? null, JSON.stringify(f));
    }
    const url = 'https://pbs.twimg.com/media/sample.jpg';
    const snapshot = { text: '見本の全文', media: [url] };
    const data = { accountId, tweetId: '100', snapshot, savedAt: accountId === 'a' ? 10 : 20 };
    db.prepare("INSERT INTO posts VALUES (?,'100','g',1,?)").run(accountId, JSON.stringify(data));
    db.prepare("INSERT INTO memberships VALUES (?,'100','child',0),(?,'100','root',1)").run(accountId, accountId);
    index.prepare("INSERT INTO refs VALUES (?,'100',?,?)").run(accountId, withImageSize(url, 'large'), hash);
  }
  db.exec(`
    UPDATE posts SET data=json_set(data,'$.snapshot.truncated',json('true'),'$.snapshot.text','見本') WHERE account='b';
    INSERT INTO posts VALUES ('a','101','g',1,'{"tweetId":"101","accountId":"a","snapshot":{"text":"例","media":[]},"savedAt":5}');
    INSERT INTO memberships VALUES ('a','101','inbox',0);
  `);
  index.close();
  db.close();
  source = dirname(await copyDatabase('backup', file, root));
});

async function apply(action: typeof move | typeof erase | typeof reset) {
  const plan = await editBackup(source, root, action);
  const result = await editBackup(source, root, action, String(plan.confirmation));
  const path = String(result.path);
  const db = new DatabaseSync(path);
  const index = new DatabaseSync(join(dirname(path), 'images.sqlite'));
  try {
    expect(verifyDatabase(db)).toBe(5);
    const epoch = db.prepare('SELECT epoch FROM metadata').get()?.epoch;
    expect(epoch).not.toBe('epoch');
    expect(index.prepare('SELECT epoch FROM generation').get()?.epoch).toBe(epoch);
    const refs = index.prepare('SELECT account FROM refs ORDER BY account').all().map(r => r.account);
    const posts = db.prepare('SELECT data FROM posts ORDER BY account,tweet').all().map(r => JSON.parse(String(r.data)));
    const folders = db.prepare("SELECT folder FROM memberships WHERE account='b' AND tweet='100'").all();
    const accounts = db.prepare('SELECT id FROM accounts').all();
    if (action.kind !== 'reset') {
      expect(() => db.exec("DELETE FROM folders WHERE account='a' AND id='inbox'")).toThrow('INVALID_FOLDER');
    }
    return { refs, posts, folders, accounts, plan };
  } finally {
    db.close();
    index.close();
  }
}

it('同じ投稿は全文・古い保存日時と両方の親子所属を残し、別投稿も移動する', async () => {
  const { plan, posts, refs, folders } = await apply(move);
  expect(plan.merge).toEqual({ moved: 1, merged: 1, renamedIds: 2, sameNames: 0, restored: 0 });
  expect(posts[0]).toMatchObject({ savedAt: 10, accountId: 'b', snapshot: { text: '見本の全文' } });
  expect(posts[1]).toMatchObject({ accountId: 'b', tweetId: '101' });
  expect(folders).toHaveLength(4);
  expect(refs).toEqual(['b', 'c']);
});

it('単独消去で別アカウントと共有画像を残す', async () => {
  const { refs, posts } = await apply(erase);
  expect(refs).toEqual(['b', 'c']);
  expect(posts.map(p => p.accountId)).toEqual(['b', 'c']);
});

it('全初期化の後も元の退避から復旧できる', async () => {
  expect(await apply(reset)).toMatchObject({ accounts: [], refs: [], posts: [] });
  expect((await editBackup(source, root, move)).merge).toMatchObject({ moved: 1 });
});

it('確認だけでは世代を作らず、別操作の確認値・未割当先・同一 ID を拒否する', async () => {
  const before = readdirSync(root);
  const plan = await editBackup(source, root, move);
  await expect(editBackup(source, root, reset, String(plan.confirmation))).rejects.toThrow('CONFIRMATION_MISMATCH');
  await expect(editBackup(source, root, { ...move, to: 'c' })).rejects.toThrow('UNLINKED_DESTINATION');
  await expect(editBackup(source, root, { ...move, to: 'a' })).rejects.toThrow('INVALID_ACCOUNT');
  expect(readdirSync(root)).toEqual(before);
});

it('所有者用 CLI は退避の差し替えと余分な引数を拒否し、確認した世代だけを出力する', async () => {
  const run = (folder: string, ...args: string[]) => spawnSync(process.execPath, [
    'server/db.mjs', 'account-data', folder, root, 'erase', 'a', ...args,
  ], { encoding: 'utf8' });
  const preview = run(source);
  expect(preview.status, preview.stderr).toBe(0);
  const { confirmation } = JSON.parse(preview.stdout);
  expect(run(source, '--confirm').status).not.toBe(0);
  const file = join(root, 'library.sqlite');
  const db = new DatabaseSync(file);
  db.exec("UPDATE account_links SET handle='sample_changed' WHERE account='a'");
  db.close();
  const other = dirname(await copyDatabase('backup', file, root));
  expect(run(other, '--confirm', confirmation).stderr).toContain('CONFIRMATION_MISMATCH');
  const completed = run(source, '--confirm', confirmation);
  expect(completed.status, completed.stderr).toBe(0);
  expect(JSON.parse(completed.stdout).path).toMatch(/library\.sqlite$/);
});

it('画像なしの退避でも新しい世代を作り、未収録数を推測しない', async () => {
  source = dirname(await copyDatabase('backup-db', join(root, 'library.sqlite'), root));
  const plan = await editBackup(source, root, erase);
  expect(plan).toMatchObject({ imageCount: null, after: null });
  const output = await editBackup(source, root, erase, String(plan.confirmation));
  const db = new DatabaseSync(String(output.path), { readOnly: true });
  try {
    expect(verifyDatabase(db)).toBe(5);
    expect(db.prepare("SELECT * FROM posts WHERE account='a'").all()).toEqual([]);
  } finally {
    db.close();
  }
});

async function changeLibrary(sql: string) {
  const file = join(root, 'library.sqlite');
  const db = new DatabaseSync(file);
  try {
    db.exec(sql);
  } finally {
    db.close();
  }
  source = dirname(await copyDatabase('backup', file, root));
}

it.each([true, false])('両方がアーカイブのときだけ新しいアーカイブ日時を残す（%s）', async both => {
  const condition = both ? "account IN ('a','b')" : "account='a'";
  await changeLibrary(`
    DELETE FROM memberships WHERE tweet='100' AND ${condition};
    UPDATE posts SET data=json_set(data,'$.archived',json('true'),'$.archivedAt',json_extract(data,'$.savedAt')+1)
      WHERE tweet='100' AND ${condition};
  `);
  const { posts, folders } = await apply(move);
  expect(posts[0].archivedAt).toBe(both ? 21 : undefined);
  expect(folders).toHaveLength(both ? 0 : 2);
});

it('削除済みの移動先 ID は再使用せず、未分類と通常所属は混在させない', async () => {
  await changeLibrary(`
    DELETE FROM memberships WHERE account='b';
    INSERT INTO memberships VALUES ('b','100','inbox',0);
    DELETE FROM folders WHERE account='b' AND id='child';
  `);
  const { folders } = await apply(move);
  expect(folders).toHaveLength(2);
  for (const { folder } of folders) expect(['child', 'inbox', 'root']).not.toContain(folder);
});

it('画像だけの差し替えを検出し、本人アイコンは投稿として移動しない', async () => {
  const plan = await editBackup(source, root, erase);
  const image = Buffer.from('R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==', 'base64');
  image[13] = 1;
  const hash = createHash('sha256').update(image).digest('hex');
  writeFileSync(join(root, 'images', hash), image);
  const index = new DatabaseSync(join(root, 'images.sqlite'));
  index.prepare('INSERT INTO images VALUES (?,?)').run(hash, image.length);
  index.prepare("UPDATE refs SET hash=? WHERE account='a'").run(hash);
  index.close();
  const checksum = () => readFileSync(join(source, 'snapshot.sha256'), 'utf8').split(':');
  const before = checksum();
  await changeLibrary('');
  expect(checksum()[1]).toBe(before[1]);
  expect(checksum()[2]).not.toBe(before[2]);
  await expect(editBackup(source, root, erase, String(plan.confirmation))).rejects.toThrow('CONFIRMATION_MISMATCH');
  await expect(editBackup(source, root, move)).rejects.toThrow('IMAGE_CONFLICT');
  const preferred = { ...move, preferDestination: true } as const;
  const preview = await editBackup(source, root, preferred);
  expect(preview.after).toMatchObject({ images: 1, imageConflicts: [expect.stringContaining('sample.jpg')] });
  expect(await editBackup(source, root, preferred, String(preview.confirmation))).toHaveProperty('path');
  const profiles = new DatabaseSync(join(root, 'images.sqlite'));
  profiles.exec(`
    INSERT INTO profiles SELECT account,key,'profile' FROM refs WHERE account='a';
    UPDATE refs SET tweet='' WHERE account='a';
  `);
  profiles.close();
  await changeLibrary("UPDATE posts SET data=json_set(data,'$.snapshot.media',json('[]')) WHERE account='a'");
  expect((await apply(move)).refs).toEqual(['b', 'c']);
});

it('移動元の結果・履歴・差分下限を消し、3段の木と復活件数を確認する', async () => {
  await changeLibrary(`
    INSERT INTO changes VALUES (1,'a','save','101'), (2,'b','delete','101');
    INSERT INTO sync_limits VALUES ('a',1);
    INSERT INTO operations VALUES (1,'a','op','save','101',1,printf('%064d',0));
    INSERT INTO receipts VALUES (1,'{"accountId":"a","tweetId":"101","text":"旧本文"}');
    INSERT INTO folders VALUES ('a','leaf','child','{"accountId":"a","id":"leaf","parentId":"child","order":3}');
  `);
  const plan = await editBackup(source, root, move);
  expect(plan.merge).toMatchObject({ restored: 1 });
  const result = await editBackup(source, root, move, String(plan.confirmation));
  const db = new DatabaseSync(String(result.path), { readOnly: true });
  try {
    for (const table of ['operations', 'changes', 'sync_limits']) {
      expect(db.prepare(`SELECT * FROM ${table} WHERE account='a'`).all()).toEqual([]);
    }
    expect(db.prepare('SELECT * FROM receipts').all()).toEqual([]);
    expect(db.prepare(`
      SELECT 1 FROM folders l JOIN folders p ON p.account=l.account AND p.id=l.parent
      JOIN folders g ON g.account=p.account AND g.id=p.parent WHERE l.account='b' AND l.id='leaf'
    `).get()).toBeDefined();
  } finally {
    db.close();
  }
});
