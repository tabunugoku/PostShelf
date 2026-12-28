import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { sharedLibraryFiles } from '../server/src/service.mjs';
import { BETA_VERSION } from '../server/src/version.mjs';
import { makeZip } from './lib.mjs';
import {
  checkKeyId, checkManifestFilesInZip, checkNativeMessaging, checkNoRemoteCode, checkServerManifest,
  checkServerNetwork, distNames, readJson, LOCALES,
} from './checks.mjs';

const server = [
  'LICENSE', 'THIRD_PARTY_NOTICES.md', 'reports/migrate.mjs',
  'docs/SERVER_OPERATIONS.ja.md', 'docs/SERVER_OPERATIONS.en.md',
  'server/cli.mjs', 'server/db.mjs', 'server/cleanup.mjs',
  ...['accounts.ts', 'destination.mjs', 'devices.ts', 'libraryApi.ts', 'listener.ts', 'mcp.ts',
    'accountData.ts', 'imageApi.ts', 'imageSchema.ts', 'imageRecovery.ts', 'maintenance.ts', 'recovery.ts', 'schema.mjs', 'service.mjs', 'sqlite.ts',
    'schedule.ts', 'transaction.mjs', 'version.mjs'].map(file => 'server/src/' + file),
  ...sharedLibraryFiles.map(file => 'src/shared/' + file),
  ...['CLI', 'DB', 'SERVICE', 'CHROME', 'MIGRATION', 'IMAGES', 'MCP', 'SYNC'].map(name => 'docs/SERVER_' + name + '.md'),
];

const extra = ['library.css', 'settings.html', 'settings.js'];
const replaced = new Set(['manifest.json', 'background.js', 'content.js', 'manager.js', 'popup.js']);
const version = BETA_VERSION;
const dir = 'reports/server-beta';

/** 拡張の通常版との違いと、実行する通信箇所を検査してから梱包する。 */
export function chromeEntries() {
  const manifest = readJson(join(dir, 'manifest.json'));
  const names = distNames(dir).sort();
  const expected = [
    ...extra, ...replaced, ...LOCALES.map(lang => '_locales/' + lang + '/messages.json'),
    ...[16, 32, 48, 128].map(size => 'brand/icon-' + size + '.png'),
    'manager.html', 'popup.html', 'overlay.html', 'sidepanel.html', 'manager.css', 'popup.css',
    'autocollect-dialog.css', 'icons/keyline.css', 'THIRD_PARTY_NOTICES.md',
  ].sort();
  if (!isDeepStrictEqual(names, expected)) throw new Error('INVALID_CHROME_FILES');
  const errors = [
    ...checkServerManifest(manifest, version),
    ...checkKeyId(manifest, readFileSync('docs/INSTALL.md', 'utf8')),
    ...checkManifestFilesInZip(manifest, names),
    ...checkNoRemoteCode(dir),
    ...checkNativeMessaging(dir, 'src'),
  ];
  const entries = names.map(name => {
    const data = readFileSync(join(dir, name));
    if (name.endsWith('.js')) errors.push(...checkServerNetwork(name, data.toString()));
    if (name === 'settings.html') {
      const html = readFileSync('dist/manager.html', 'utf8').replace('src="manager.js"', 'src="settings.js"');
      if (!html.includes('src="settings.js"') || html !== data.toString()) errors.push(name);
    } else if (!replaced.has(name) && !name.endsWith('.js')) {
      let source = join('dist', name);
      if (name === 'library.css') source = 'server/chrome/library.css';
      if (!readFileSync(source).equals(data)) errors.push(name);
    }
    return { name, data };
  });
  if (errors.length) throw new Error(errors.join('\n'));
  return entries;
}

/** 同梱するファイルを列挙し、データベースや資格情報が混ざらないようにする。 */
export function serverEntries() {
  const shared = [
    'avatar.ts', 'folderRules.ts', 'library.ts', 'libraryAccess.ts', 'libraryFill.ts', 'libraryModels.ts',
    'mcpSearch.ts', 'media.ts', 'segments.ts',
  ];
  if (!isDeepStrictEqual([...sharedLibraryFiles].sort(), shared)) throw new Error('INVALID_SHARED_FILE');
  const pkg = { name: 'postshelf-server', version, private: true, type: 'module' };
  return [
    { name: 'README.md', data: readFileSync(`docs/releases/v${version}.md`) },
    { name: 'package.json', data: Buffer.from(JSON.stringify(pkg)) },
    ...server.map(name => ({ name, data: readFileSync(name) })),
  ];
}

/** 固定日時で再構成した ZIP とバイト単位で比較し、余分な項目、欠落、内容の差し替えを検出する。 */
export async function checkArchives(output, chrome, host) {
  const sums = [];
  for (const [kind, entries] of [['chrome', chrome], ['server', host]]) {
    const file = `postshelf-${kind}-${version}.zip`;
    const bytes = readFileSync(join(output, file));
    if (!bytes.equals(await makeZip(entries))) throw new Error('INVALID_ARCHIVE ' + file);
    sums.push(createHash('sha256').update(bytes).digest('hex') + '  ' + file);
  }
  if (readFileSync(join(output, 'SHA256SUMS.txt'), 'utf8') !== sums.join('\n') + '\n') {
    throw new Error('INVALID_CHECKSUMS');
  }
}

/** ZIP と一致したファイルだけで起動し、開発ツリーからの暗黙の依存を検出する。 */
export function smokeServer(entries) {
  const cwd = mkdtempSync(join(tmpdir(), 'postshelf-candidate-'));
  try {
    for (const { name, data } of entries) {
      const file = join(cwd, name);
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, data);
    }
    const data = join(cwd, 'data');
    execFileSync(process.execPath, ['server/cli.mjs', 'init', data], { cwd });
    execFileSync(process.execPath, ['server/cli.mjs', 'devices', data], { cwd });
    for (const lang of ['ja', 'en']) {
      const help = execFileSync(process.execPath, ['server/cli.mjs', 'help', lang], { cwd, encoding: 'utf8' });
      for (const action of ['issue', 'revoke', 'diagnose', 'restore', 'uninstall']) {
        if (!help.includes(action)) throw new Error('INCOMPLETE_OPERATIONS_GUIDE');
      }
    }
    const report = execFileSync(process.execPath, ['server/cli.mjs', 'diagnose', data], { cwd, encoding: 'utf8' });
    if (JSON.parse(report).database !== 'ok') throw new Error('INVALID_DIAGNOSIS');
    const db = join(data, 'library.sqlite');
    for (const name of ['backups', 'restored', 'preview']) mkdirSync(join(cwd, name), { mode: 0o700 });
    const snapshot = execFileSync(process.execPath, ['server/db.mjs', 'backup', db, join(cwd, 'backups')],
      { cwd, encoding: 'utf8' }).trim();
    const backup = dirname(snapshot);
    execFileSync(process.execPath, ['server/db.mjs', 'restore', backup, join(cwd, 'restored')], { cwd });
    execFileSync(process.execPath, ['server/db.mjs', 'account-data', backup, join(cwd, 'preview'), 'reset'], { cwd });
    execFileSync(process.execPath, ['--input-type=module', '-e', `
      import { DatabaseSync } from 'node:sqlite';
      import { Devices } from './server/src/devices.ts';
      import { SqliteLibrary } from './server/src/sqlite.ts';
      import { listen } from './server/src/listener.ts';
      const store = new SqliteLibrary('data/library.sqlite');
      const db = new DatabaseSync('data/library.sqlite');
      const devices = new Devices(':memory:', db);
      const server = await listen(devices, 0, undefined, store);
      try {
        const endpoint = 'http://127.0.0.1:' + server.address().port;
        const result = await fetch(endpoint + '/mcp', {
          method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}', redirect: 'error',
        });
        if (result.status !== 401) throw new Error('MCP_AUTH_REQUIRED');
      } finally {
        server.close();
        devices.close();
        db.close();
        store.close();
      }
    `], { cwd, timeout: 30000 });
    const command = ['reports/migrate.mjs', 'export-db', data, join(cwd, 'check.postshelf')];
    for (const args of [['--settings'], ['--settings', 'unknown'], ['--settings-file']]) {
      try {
        execFileSync(process.execPath, [...command, ...args], { cwd, stdio: 'pipe' });
      } catch (error) {
        if (String(error.stderr).includes('INVALID_ARGUMENTS')) continue;
        throw error;
      }
      throw new Error('INVALID_SETTINGS_ACCEPTED');
    }
    execFileSync(process.execPath, [...command, '--settings', 'none'], { cwd });
    // ブラウザで書き出した形式を、展開した CLI だけで読めることも確認する。
    const prefs = join(cwd, 'preferences.json');
    writeFileSync(prefs, readFileSync('test/fixtures/server-preferences.json'));
    const args = [
      'reports/migrate.mjs', 'export-db', data, join(cwd, 'device.postshelf'), '--settings-file', prefs,
    ];
    const result = JSON.parse(execFileSync(process.execPath, args, { cwd, encoding: 'utf8' }));
    if (result.settingsSource !== 'device' || !result.settings || result.removedFolderReferences !== 2) {
      throw new Error('INVALID_SETTINGS_EXPORT');
    }
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
}
