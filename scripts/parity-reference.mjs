import { execFileSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import assert from 'node:assert/strict';

// 基準の採り直しで開発版の実装や移動したタグを混ぜない。
const revision = 'c7a4bce1a4b78f7358533f02f8f9bb2cf0e86454';
const tag = execFileSync('git', ['rev-parse', 'v2.2.2^{commit}'], { encoding: 'utf8' }).trim();
assert.equal(tag, revision);
const out = resolve('reports/parity');
mkdirSync(out, { recursive: true });
const dir = mkdtempSync(join(out, 'reference-'));
try {
  const archive = join(dir, 'source.tar');
  execFileSync('git', [
    'archive', '--format=tar', '-o', archive, revision, 'src', 'static/_locales', 'test/chrome-mock.ts', 'package.json',
    'static/manifest.json', 'scripts/checks.mjs', 'scripts/lib.mjs',
  ]);
  execFileSync('tar', ['-xf', archive, '-C', dir]);
  writeFileSync(join(dir, 'vitest.config.mjs'), 'export default {};\n');
  copyFileSync('test/parity-library.ts', join(dir, 'test/parity-library.ts'));
  writeFileSync(join(dir, 'test/reference.test.ts'), `
import { writeFileSync } from 'node:fs';
import { it, expect } from 'vitest';
import { makeParityBackup, observeParity } from './parity-library';
import { openDb } from '../src/shared/imagecache';
import { ALLOWED_NETWORK_HOSTS, ALLOWED_NETWORK_URLS, readJson } from '../scripts/checks.mjs';
import { extensionIdFromKey } from '../scripts/lib.mjs';

// 通常の書き出しでは落ちる端末設定、画像のキーとメタデータも更新前の形で残す。
async function captureUpdate() {
  const manifest = readJson('static/manifest.json');
  const { key, permissions, optional_permissions, host_permissions, optional_host_permissions } = manifest;
  const exposure = ['content_scripts', 'externally_connectable', 'web_accessible_resources', 'content_security_policy'];
  const db = await openDb();
  const stores = {};
  const read = request => new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
  for (const name of Array.from(db.objectStoreNames)) {
    const store = db.transaction(name).objectStore(name);
    const [keys, values] = await Promise.all([read(store.getAllKeys()), read(store.getAll())]);
    stores[name] = keys.map((key, i) => [key, values[i]]);
  }
  db.close();
  const update = {
    id: extensionIdFromKey(key),
    permissions: { permissions, optional_permissions, host_permissions, optional_host_permissions },
    exposure: Object.fromEntries(exposure.map(name => [name, manifest[name] ?? null])),
    hosts: ALLOWED_NETWORK_HOSTS, urls: ALLOWED_NETWORK_URLS,
    local: await chrome.storage.local.get(null),
    images: { name: db.name, version: db.version, stores },
  };
  const encode = (_, value) => value instanceof ArrayBuffer ? Buffer.from(value).toString('base64') : value;
  writeFileSync('update.json', JSON.stringify(update, encode, 2) + '\\n');
}

it('タグ版から互換試験の基準を採取する', async () => {
  const file = await makeParityBackup();
  await captureUpdate();
  const result = await observeParity(file);
  expect(fetch).not.toHaveBeenCalled();
  writeFileSync('library.postshelf', new Uint8Array(await file.arrayBuffer()));
  writeFileSync('reference.json', JSON.stringify(result, null, 2) + '\\n');
});
`);
  execFileSync(process.execPath, [resolve('node_modules/vitest/vitest.mjs'), 'run', 'test/reference.test.ts'], {
    cwd: dir, stdio: 'inherit',
  });
  for (const name of ['reference.json', 'library.postshelf', 'update.json']) {
    copyFileSync(join(dir, name), join(out, name));
  }
  const read = path => JSON.parse(readFileSync(path, 'utf8'));
  assert.deepEqual(read(join(out, 'reference.json')), read('test/fixtures/parity-reference.json'));
  assert.deepEqual(read(join(out, 'update.json')), read('test/fixtures/parity-update.json'));
  console.log('v2.2.2 と一致:', out);
} finally {
  rmSync(dir, { recursive: true, force: true });
}
