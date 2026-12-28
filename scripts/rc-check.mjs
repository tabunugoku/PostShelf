// 自分で生成した架空データだけを使う。中断した場合も測定用のディレクトリを残す。
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, statfsSync, unlinkSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { archiveFile } from '../server/archiveFile.ts';
import { readPortableZip } from '../src/shared/portableZip.ts';
import { SqliteLibrary } from '../server/src/sqlite.ts';

const mode = process.argv[2];
assert(process.argv.length === 3 && ['--small', '--zip64', '--full'].includes(mode));
const scale = { '--small': 2, '--zip64': 10, '--full': 1000 }[mode];
const cwd = mkdtempSync(resolve('reports/rc-'));
console.log(cwd);
const { bavail, bsize } = statfsSync(cwd);
const required = mode === '--zip64' ? 10_000_000_000 : scale * 60_000_000;
assert(bavail * bsize > required, '空き容量不足');

function run(script, ...args) {
  const start = performance.now();
  const monitor = "process.on('exit', () => console.error('maxRSS KiB', process.resourceUsage().maxRSS))";
  const output = execFileSync(process.execPath, [
    '--import', 'data:text/javascript,' + encodeURIComponent(monitor), resolve(script), ...args,
  ], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'] });
  console.log(args[0], Math.round(performance.now() - start), 'ms');
  return output.trim();
}

const migrate = (...args) => JSON.parse(run('reports/migrate.mjs', ...args));
console.log(run('scripts/rc-fixture.mjs', mode));
const stage = migrate('stage', 'input.postshelf', '.');
assert.equal(stage.uniqueImages, 39 * scale);
assert.equal(stage.missing, 0);
assert.equal(stage.verified.reduce((n, row) => n + row.posts, 0), 27 * scale);
migrate('activate', stage.dir, stage.confirmation, '--confirm');
if (mode === '--zip64') {
  // stage が検証済みのコピーを残す。CI で入力と出力の計 2 ファイル分の容量に収める。
  unlinkSync(join(cwd, 'input.postshelf'));
  const exported = migrate('export', stage.dir, 'output.postshelf', '--settings', 'none');
  assert.equal(exported.missing, 0);
  assert.equal(exported.images, stage.images);
  const before = await contents(join(stage.dir, 'source.postshelf'));
  const after = await contents(join(cwd, 'output.postshelf'));
  assert.deepEqual(after, before);
  console.log('ZIP64 OK', after.posts.bookmarks.length, after.images.size);
} else {
  checkRecovery();
}

// 再出力は日時と項目順が変わり得る。投稿・所属は内容で、画像は URL と実体のハッシュで比較する。
async function contents(path) {
  const file = archiveFile(path);
  assert(file.size > 2 ** 32);
  const files = await readPortableZip(file);
  const posts = JSON.parse(await files.get('bookmarks.json').text());
  delete posts.exportedAt;
  const manifest = JSON.parse(await files.get('manifest.json').text());
  const images = new Map(manifest.images);
  assert.equal(images.size, stage.uniqueImages);
  assert.equal(files.size, images.size + 2);
  for (const digest of images.values()) {
    const bytes = await files.get('images/' + digest).arrayBuffer();
    assert.equal(createHash('sha256').update(new Uint8Array(bytes)).digest('hex'), digest);
  }
  return { posts, images };
}

function checkRecovery() {
  const index = migrate('images', stage.dir, '--confirm');
  assert.equal(index.images, stage.uniqueImages);
  assert.equal(index.missing, 0);
  console.log(index);

  const db = join(stage.dir, 'library.sqlite');
  const backup = JSON.parse(run('server/db.mjs', 'backup', db, '.', '--report'));
  assert.equal(backup.images, index.images);
  assert.equal(backup.missing, 0);
  mkdirSync(join(cwd, 'restored'));
  const restored = run('server/db.mjs', 'restore', dirname(backup.path), 'restored');
  compare(db, restored, ['accounts', 'folders', 'posts', 'memberships', 'changes']);
  compare(join(stage.dir, 'images.sqlite'), join(dirname(restored), 'images.sqlite'), ['refs']);
  probe(restored, stage);
}

function compare(source, target, tables) {
  const conn = new DatabaseSync(source, { readOnly: true });
  try {
    conn.prepare('ATTACH DATABASE ? AS restored').run(target);
    for (const table of tables) {
      for (const [a, b] of [['main', 'restored'], ['restored', 'main']]) {
        assert.equal(conn.prepare(
          `SELECT * FROM ${a}.${table} EXCEPT SELECT * FROM ${b}.${table} LIMIT 1`,
        ).get(), undefined, table);
      }
    }
  } finally {
    conn.close();
  }
}

// 画面描画や通信を含まない。再開時に同じ投稿を二度返さないことと、再送の冪等性を検査する。
function probe(path, original) {
  const handle = 'sample_a';
  const { id } = original.mapping.find(row => row.handle === handle);
  let library = new SqliteLibrary(path);
  try {
    const start = performance.now();
    const page = library.page(id, handle, '', '', 0);
    console.log('page ms', performance.now() - start);
    assert.notEqual(page.epoch, original.epoch);
    const search = performance.now();
    const found = library.page(id, handle, '引用', '', 0);
    console.log('search ms', performance.now() - search);
    assert.equal(found.posts.length, 1);
    const ids = new Set();
    let part = library.sync(id, handle, null, null);
    let bytes = 0;
    let pages = 0;
    for (;;) {
      pages++;
      bytes += Buffer.byteLength(JSON.stringify(part));
      for (const post of part.posts) {
        assert(!ids.has(post.tweetId));
        ids.add(post.tweetId);
      }
      if (!part.more) break;
      if (pages === 1) {
        library.close();
        library = new SqliteLibrary(path);
      }
      part = library.sync(id, handle, part.cursor, part.key);
    }
    assert.equal(ids.size, original.verified.find(row => row.handle === handle).posts);
    assert(pages > 1);
    const { tweetId, version } = found.posts[0];
    const change = { kind: 'classify', base: version, input: { tweetId, folderIds: ['root'] } };
    const operation = randomUUID();
    // 確定直後、応答を返す前に書き手だけを強制終了し、別の接続から再送する。
    const worker = spawnSync(process.execPath, ['--input-type=module', '-e', `
      import { SqliteLibrary } from './server/src/sqlite.ts';
      import { readFileSync } from 'node:fs';
      const { path, id, operation, change } = JSON.parse(readFileSync(0, 'utf8'));
      new SqliteLibrary(path).apply(id, operation, change);
      process.kill(process.pid, 'SIGKILL');
    `], { input: JSON.stringify({ path, id, operation, change }), encoding: 'utf8', timeout: 30000 });
    if (worker.error) throw worker.error;
    assert(worker.signal === 'SIGKILL' || (process.platform === 'win32' && worker.status === 1), worker.stderr);
    const delta = library.sync(id, handle, part.cursor, null);
    assert.deepEqual(delta.posts.map(post => post.folderIds), [['root']]);
    assert.throws(() => library.apply(id, randomUUID(), change), /STALE_POST/);
    library.apply(id, operation, change);
    const replay = library.sync(id, handle, delta.cursor, null);
    assert.equal(replay.cursor, delta.cursor);
    assert.deepEqual(replay.posts, []);
    const edit = { action: 'edit', id: 'root', name: '改名後', icon: 'ti-folder', color: null };
    library.apply(id, randomUUID(), { kind: 'folder', input: { edit }, base: delta.cursor });
    const renamed = library.sync(id, handle, delta.cursor, null);
    assert.equal(renamed.folders.find(folder => folder.id === 'root').name, edit.name);
    console.log({ pages, bytes, deltaBytes: Buffer.byteLength(JSON.stringify(delta)) });
  } finally {
    library.close();
  }
}
