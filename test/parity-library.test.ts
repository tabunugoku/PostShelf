import { mkdtempSync, openAsBlob, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { activate, exportGeneration, preview, stage } from '../server/migration';
import { copyDatabase } from '../server/src/recovery';
import { indexImages } from '../server/images';
import { SqliteLibrary } from '../server/src/sqlite';
import { inspectBackup } from '../src/shared/backup';
import { queryBookmarks } from '../src/shared/query';
import { segmentsOf } from '../src/shared/segments';
import { exportData, restorePortableData } from '../src/shared/storage';
import { installChromeMock } from './chrome-mock';
import { makeParityBackup, observeParity } from './parity-library';

const expected = JSON.parse(readFileSync('test/fixtures/parity-reference.json', 'utf8'));

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it('復元・検索・全文補完・共有画像の最終参照削除がタグ版の記録と一致する', async () => {
  const actual = await observeParity(await makeParityBackup());
  // 並行して収録する画像だけは ZIP 内の順序を問わず、キーとハッシュの組をすべて照合する。
  const reference = structuredClone(expected);
  for (const key of ['before', 'sharedRemaining', 'lastRemoved'] as const) {
    actual.images[key].sort();
    reference.images[key].sort();
  }
  expect(actual).toEqual(reference);
  expect(fetch).not.toHaveBeenCalled();
});

async function inputFile() {
  const dir = mkdtempSync(join(tmpdir(), 'postshelf-parity-'));
  const file = join(dir, 'library.postshelf');
  writeFileSync(file, new Uint8Array(await (await makeParityBackup()).arrayBuffer()));
  return { dir, file };
}

it('移行前検査で同一投稿の別アカウント保存と未割当を区別する', async ({ onTestFinished }) => {
  const { dir, file } = await inputFile();
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  const report = await preview(file, dir);
  expect(report).toMatchObject({
    images: 2, missing: 1,
    verified: [
      { handle: 'sample_a', posts: 4, archived: 1, quotes: 1, memberships: 6 },
      { handle: 'sample_b', posts: 1, memberships: 1 },
      { handle: 'unknown', posts: 1, memberships: 1 },
    ],
  });
  expect(fetch).not.toHaveBeenCalled();
});

it('SQLite 単体の復元先から全アカウントの投稿と所属順を旧版へ戻せる', async ({ onTestFinished }) => {
  const { dir: parent, file } = await inputFile();
  onTestFinished(() => rmSync(parent, { recursive: true, force: true }));
  const { dir, confirmation } = await stage(file, parent);
  await activate(dir, confirmation);
  await indexImages(dir);
  const saved = await copyDatabase('backup', join(dir, 'library.sqlite'), parent);
  const restored = await copyDatabase('restore', dirname(saved), parent);
  const output = join(parent, 'standalone.postshelf');
  const result = await exportGeneration(dirname(restored), output, 'export-db');
  expect(result).toMatchObject({ images: 0, missing: 3, settings: false });
  const { data, refs, prefs } = await inspectBackup(await openAsBlob(output));
  expect(refs.size).toBe(0);
  expect(prefs).toBeUndefined();
  installChromeMock();
  await restorePortableData(data, true);
  const library = await exportData();
  expect(library.accounts).toEqual([
    { id: 'sample_a', handle: 'sample_a', lastSeenAt: 0 },
    { id: 'sample_b', handle: 'sample_b', lastSeenAt: 0 },
  ]);
  expect(library.folders).toEqual(expected.restored.folders);
  expect(library.bookmarks).toEqual(expected.restored.bookmarks);
  expect(fetch).not.toHaveBeenCalled();
});

it('移行後に補完した全文が再出力・復元後の検索とカードで一致する', async ({ onTestFinished }) => {
  const { dir: parent, file } = await inputFile();
  onTestFinished(() => rmSync(parent, { recursive: true, force: true }));
  const { dir, mapping, confirmation } = await stage(file, parent);
  await activate(dir, confirmation);
  const handle = 'sample_a';
  const account = mapping.find(row => row.handle === handle)!.id;
  const db = new SqliteLibrary(join(dir, 'library.sqlite'));
  const text = expected.sameId[0].snapshot.text;
  const search = '観測終了';
  try {
    const { version, snapshot } = db.detail(account, handle, '102');
    expect(snapshot.segments).toEqual([{ t: 'text', v: snapshot.text }]);
    // 現行の Chrome からは表示用断片が届かない。
    const { author, handle: poster, url } = snapshot;
    db.apply(account, 'full-102', {
      kind: 'enrich', base: version!,
      input: { tweetId: '102', folderIds: [], snapshot: { author, handle: poster, url, text, media: [] } },
    });
    expect(db.page(account, handle, search, '', 0).posts.map(p => p.tweetId)).toEqual(['102']);
  } finally {
    db.close();
  }
  const output = join(parent, 'full.postshelf');
  await exportGeneration(dir, output);
  const { data } = await inspectBackup(await openAsBlob(output));
  installChromeMock();
  await restorePortableData(data, true);
  const { bookmarks } = await exportData();
  const matches = queryBookmarks(bookmarks.filter(b => b.accountId === handle), {
    folderId: 'all', search, sort: 'savedDesc',
  });
  expect(matches.map(b => b.tweetId)).toEqual(expected.afterEnrichment.ending);
  const [post] = matches;
  expect(post.snapshot.truncated).toBeFalsy();
  expect(post.snapshot.text).toBe(text);
  expect(segmentsOf(post.snapshot)).toEqual(expected.sameId[0].snapshot.segments);
  expect(bookmarks.find(b => b.accountId === 'sample_b' && b.tweetId === '102')).toEqual(expected.sameId[1]);
});

it('移行後に共有画像を参照する投稿を順に削除し、タグ版と同じ画像だけを再出力する', async ({ onTestFinished }) => {
  const { dir: parent, file } = await inputFile();
  onTestFinished(() => rmSync(parent, { recursive: true, force: true }));
  const { dir, mapping, confirmation } = await stage(file, parent);
  await activate(dir, confirmation);
  const account = mapping.find(row => row.handle === 'sample_a')!.id;
  const db = new SqliteLibrary(join(dir, 'library.sqlite'));
  try {
    for (const [tweetId, refs] of [
      ['101', expected.images.sharedRemaining],
      ['102', expected.images.lastRemoved],
      ['103', []],
    ] as const) {
      const base = db.detail(account, 'sample_a', tweetId).version!;
      db.apply(account, 'delete-' + tweetId, { kind: 'delete', input: { tweetId }, base });
      const output = join(parent, tweetId + '.postshelf');
      const result = await exportGeneration(dir, output);
      expect(result).toMatchObject({ images: refs.length, missing: 0 });
      const restored = await inspectBackup(await openAsBlob(output));
      expect([...restored.refs].sort()).toEqual([...refs].sort());
      expect(restored.blobs.size).toBe(refs.length);
      expect(restored.data.bookmarks.some(b => b.accountId === 'sample_b' && b.tweetId === '102')).toBe(true);
    }
  } finally {
    db.close();
  }
  expect(readFileSync(join(dir, 'source.postshelf'))).toEqual(readFileSync(file));
  expect(fetch).not.toHaveBeenCalled();
});
