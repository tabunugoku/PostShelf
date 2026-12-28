// 版: Server RC
import { closeSync, mkdtempSync, openSync, renameSync, rmSync, utimesSync, writeFileSync, writeSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { archiveFile } from '../server/archiveFile';

function temporaryFile(cleanup: (callback: () => void) => void) {
  const dir = mkdtempSync(join(tmpdir(), 'postshelf-range-'));
  cleanup(() => rmSync(dir, { recursive: true, force: true }));
  return join(dir, 'sample.postshelf');
}

// Windows では穴の部分にも実容量を使う可能性がある。Linux CI ではスパースファイルで境界を通す。
it.runIf(process.platform === 'linux')('4 GiB をまたぐ読み出しと末尾からの位置を保つ', async ({ onTestFinished }) => {
  const path = temporaryFile(onTestFinished);
  const boundary = 2 ** 32;
  const fd = openSync(path, 'wx');
  try {
    writeSync(fd, Buffer.from('abcd'), 0, 4, boundary - 2);
  } finally {
    closeSync(fd);
  }
  const file = archiveFile(path);
  expect(file.size).toBe(boundary + 2);
  expect(await file.slice(-4).text()).toBe('abcd');
  expect(await file.slice(boundary).text()).toBe('cd');
});

it('入れ子の範囲を超えて隣の画像を読まない', async ({ onTestFinished }) => {
  const path = temporaryFile(onTestFinished);
  writeFileSync(path, '0123456789');
  const part = archiveFile(path).slice(2, 6);
  expect(await part.slice(-9, 9).text()).toBe('2345');
  expect(await part.slice(1, -1).text()).toBe('34');
  expect(await part.slice(3, 1).text()).toBe('');
});

it('検査後に原本が変わったら未読の範囲を使わない', async ({ onTestFinished }) => {
  const path = temporaryFile(onTestFinished);
  writeFileSync(path, '0123456789');
  const part = archiveFile(path).slice(2, 6);
  writeFileSync(path, 'changed');
  await expect(part.text()).rejects.toThrow('ARCHIVE_CHANGED');
});

it('同じサイズで上書きされたら読み出しを拒否する', async ({ onTestFinished }) => {
  const path = temporaryFile(onTestFinished);
  writeFileSync(path, 'abcd');
  // ファイルシステムの時刻精度によらず更新時刻の変化を作る。
  utimesSync(path, 1600000000, 1600000000);
  const part = archiveFile(path).slice(1, 3);
  expect(await part.text()).toBe('bc');
  writeFileSync(path, '1234');
  await expect(part.text()).rejects.toThrow('ARCHIVE_CHANGED');
});

it('同じサイズと更新時刻の別ファイルへの差し替えを拒否する', async ({ onTestFinished }) => {
  const path = temporaryFile(onTestFinished);
  const replacement = path + '.new';
  writeFileSync(path, 'abcd');
  writeFileSync(replacement, '1234');
  for (const file of [path, replacement]) utimesSync(file, 1600000000, 1600000000);
  const part = archiveFile(path).slice(1, 3);
  expect(await part.text()).toBe('bc');
  renameSync(replacement, path);
  await expect(part.text()).rejects.toThrow('ARCHIVE_CHANGED');
});
