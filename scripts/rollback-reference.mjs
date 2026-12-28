// parity-reference.mjs が隔離した v2.2.2 の test/ に置いて実行する。
import { execFileSync } from 'node:child_process';
import { openAsBlob, readFileSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { join, resolve } from 'node:path';
import { IDBFactory } from 'fake-indexeddb';
import { expect, it, vi } from 'vitest';
import { makeParityBackup } from './parity-library';
import { installChromeMock } from './chrome-mock';
import { inspectBackup, restoreBackup } from '../src/shared/backup';
import { readRestored, restoredIndex } from '../src/shared/restoredImages';
import { getSettings, portableSettings } from '../src/shared/settings';
import { exportData, importData } from '../src/shared/storage';

const run = (script, ...args) => execFileSync(process.execPath, [resolve('../../..', script), ...args], {
  encoding: 'utf8', stdio: 'pipe',
});
const migrate = (...args) => JSON.parse(run('reports/migrate.mjs', ...args));
const read = path => JSON.parse(readFileSync(path, 'utf8'));
const save = (path, value) => writeFileSync(path, JSON.stringify(value));

it('切り戻し後に旧版で JSON の統合とバックアップの統合・置換、画像、設定を再検査する', async () => {
  const input = await makeParityBackup();
  const original = await inspectBackup(input);
  writeFileSync('input.postshelf', new Uint8Array(await input.arrayBuffer()));
  const { dir, confirmation, mapping } = migrate('stage', 'input.postshelf', '.');
  migrate('activate', dir, confirmation, '--confirm');
  migrate('images', dir, '--confirm');
  // 移行後に本人アイコンを更新し、原本にない実体を追加する。
  const account = mapping.find(row => row.handle === 'sample_a').id;
  const avatar = 'https://pbs.twimg.com/profile_images/42/sample.png';
  const index = new DatabaseSync(join(dir, 'images.sqlite'));
  try {
    index.prepare('INSERT INTO profiles VALUES (?,?,?)').run(account, avatar, 'new');
  } finally {
    index.close();
  }
  const bytes = Buffer.from('R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==', 'base64');
  bytes[13] = 128; // 既存の動画サムネイルとは別の色にする。
  const hash = createHash('sha256').update(bytes).digest('hex');
  expect(original.blobs.has(hash)).toBe(false);
  writeFileSync('avatar.gif', bytes);
  migrate('add-image', dir, account, avatar, 'avatar.gif', hash, '--confirm');
  original.data.accounts.find(row => row.id === 'sample_a').avatar = avatar;
  original.refs.set(avatar, hash);
  original.blobs.set(hash, new Blob([bytes]));
  run('server/cli.mjs', 'init', dir);
  run('server/cli.mjs', 'devices', dir);
  migrate('rollback-plan', dir, 'plan.json');
  const plan = { ...read('plan.json'), writesStopped: true, allProfilesChecked: true };
  save('plan.json', plan);
  expect(() => migrate('rollback', dir, '.', 'plan.json', '--settings', 'none')).toThrow(/UNCONFIRMED_DEVICES/);
  save('plan.json', { ...plan, noCurrentRegistrationsConfirmed: true });
  const settings = portableSettings(await getSettings());
  settings.triageKeyFolders = ['gone', 'child', '', 'root'];
  save('device.json', { format: 'postshelf-preferences-1', capturedAt: Date.now(), settings });
  expect(() => migrate('rollback', dir, '.', 'plan.json')).toThrow();
  const { output, images } = migrate('rollback', dir, '.', 'plan.json', '--settings-file', 'device.json');
  const data = read(join(output, 'bookmarks.json'));
  const backup = await inspectBackup(await openAsBlob(join(output, 'library.postshelf')));
  expect(backup.data).toEqual(data);
  expect(data).toEqual({ ...original.data, exportedAt: expect.any(Number) });
  expect(images).toBeGreaterThan(0);
  expect(backup.refs).toEqual(original.refs);
  installChromeMock();
  vi.stubGlobal('indexedDB', new IDBFactory());
  const compare = async () => expect(await exportData()).toEqual({ ...data, exportedAt: expect.any(Number) });
  await importData(data);
  await importData(data);
  await compare();
  const extra = { ...data.bookmarks[0], tweetId: '99999' };
  await importData({ ...data, bookmarks: [extra] });
  for (const replace of [false, true]) {
    await restoreBackup(backup, replace, true, { checkpoint: async () => {}, progress() {}, committing() {} });
    if (replace) await compare();
    else expect((await exportData()).bookmarks).toEqual(expect.arrayContaining([...data.bookmarks, extra]));
    expect((await getSettings()).triageKeyFolders).toEqual(['', 'child', '', 'root']);
    expect(await restoredIndex()).toEqual(original.refs);
    for (const [hash, blob] of original.blobs) {
      const restored = await readRestored(hash);
      expect(await restored.arrayBuffer()).toEqual(await blob.arrayBuffer());
    }
  }
  expect(fetch).not.toHaveBeenCalled();
}, 30000);
