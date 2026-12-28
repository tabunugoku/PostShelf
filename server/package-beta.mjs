// npm と通常版の配布物に触れず、ベータの拡張とホストを別々に梱包する。
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { checkManifestFilesInZip, distNames, readJson } from '../scripts/checks.mjs';
import { makeZip } from '../scripts/lib.mjs';
import { sharedLibraryFiles } from './src/service.mjs';

for (const script of ['build.mjs', 'server/build-beta.mjs', 'server/build-migration.mjs']) {
  execFileSync(process.execPath, [script], { stdio: 'inherit' });
}
const dir = 'reports/server-beta';
const manifest = readJson(join(dir, 'manifest.json'));
const version = manifest.version_name;
if (!/^\d+\.\d+\.\d+-beta\.\d+$/.test(version) || !version.startsWith(manifest.version + '-') ||
    manifest.key !== readJson('static/manifest.json').key ||
    !manifest.optional_host_permissions.includes('http://127.0.0.1/*')) throw new Error('INVALID_BETA');
const files = distNames(dir).sort();
const errors = checkManifestFilesInZip(manifest, files);
if (errors.length) throw new Error(errors.join('\n'));
const output = join('release', version);
mkdirSync(output, { recursive: true });
const sums = [];
async function pack(name, entries) {
  const file = `postshelf-${name}-${version}.zip`;
  const bytes = await makeZip(entries);
  writeFileSync(join(output, file), bytes);
  sums.push(createHash('sha256').update(bytes).digest('hex') + '  ' + file);
}

await pack('chrome', files.map(name => ({ name, data: readFileSync(join(dir, name)) })));
// 常駐インストーラーが参照する相対パスを保つ。データや資格情報は収集しない。
const server = [
  'LICENSE', 'THIRD_PARTY_NOTICES.md', 'reports/migrate.mjs',
  'server/cli.mjs', 'server/db.mjs', 'server/cleanup.mjs',
  ...['accounts.ts', 'destination.mjs', 'devices.ts', 'libraryApi.ts', 'listener.ts', 'mcp.ts',
    'accountData.ts', 'imageApi.ts', 'imageSchema.ts', 'imageRecovery.ts', 'maintenance.ts', 'recovery.ts', 'schema.mjs', 'service.mjs', 'sqlite.ts',
    'schedule.ts', 'transaction.mjs', 'version.mjs'].map(file => 'server/src/' + file),
  ...sharedLibraryFiles.map(file => 'src/shared/' + file),
  ...['CLI', 'DB', 'SERVICE', 'CHROME', 'MIGRATION', 'IMAGES', 'MCP', 'SYNC'].map(name => 'docs/SERVER_' + name + '.md'),
];
await pack('server', [
  { name: 'README.md', data: readFileSync(`docs/releases/v${version}.md`) },
  { name: 'package.json', data: Buffer.from(JSON.stringify({ name: 'postshelf-server', version, private: true, type: 'module' })) },
  ...server.map(name => ({ name, data: readFileSync(name) })),
]);
writeFileSync(join(output, 'SHA256SUMS.txt'), sums.join('\n') + '\n');
console.log(sums.join('\n'));
