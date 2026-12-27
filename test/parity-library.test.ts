import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { preview } from '../server/migration';
import { makeParityBackup, observeParity } from './parity-library';

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it('復元・検索・全文補完・共有画像の最終参照削除がタグ版の記録と一致する', async () => {
  const expected = JSON.parse(readFileSync('test/fixtures/parity-reference.json', 'utf8'));
  const actual = await observeParity(await makeParityBackup());
  expect(actual).toEqual(expected);
  expect(fetch).not.toHaveBeenCalled();
});

it('移行前検査で同一投稿の別アカウント保存と未割当を区別する', async ({ onTestFinished }) => {
  const dir = mkdtempSync(join(tmpdir(), 'postshelf-parity-'));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'library.postshelf');
  writeFileSync(file, new Uint8Array(await (await makeParityBackup()).arrayBuffer()));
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
