import { mkdtempSync, openAsBlob, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { activate, exportGeneration, preview, stage } from '../server/migration';
import { SqliteLibrary } from '../server/src/sqlite';
import { inspectBackup } from '../src/shared/backup';
import { makeParityBackup, observeParity } from './parity-library';

const expected = JSON.parse(readFileSync('test/fixtures/parity-reference.json', 'utf8'));

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it('復元・検索・全文補完・共有画像の最終参照削除がタグ版の記録と一致する', async () => {
  const actual = await observeParity(await makeParityBackup());
  expect(actual).toEqual(expected);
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
      expect([...restored.refs]).toEqual(refs);
      expect(restored.blobs.size).toBe(refs.length);
      expect(restored.data.bookmarks.some(b => b.accountId === 'sample_b' && b.tweetId === '102')).toBe(true);
    }
  } finally {
    db.close();
  }
  expect(readFileSync(join(dir, 'source.postshelf'))).toEqual(readFileSync(file));
  expect(fetch).not.toHaveBeenCalled();
});
