// npm と通常版の配布物に触れず、ベータの拡張とホストを別々に梱包する。
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { checkArchives, chromeEntries, serverEntries, smokeServer } from '../scripts/server-check.mjs';
import { makeZip } from '../scripts/lib.mjs';
import { BETA_VERSION as version } from './src/version.mjs';

if (process.argv.length > 3 || (process.argv.length === 3 && process.argv[2] !== '--candidate')) {
  throw new Error('INVALID_ARGUMENT');
}
const candidate = process.argv[2] === '--candidate';
if (!candidate) {
  for (const script of ['build.mjs', 'server/build-beta.mjs', 'server/build-migration.mjs']) {
    execFileSync(process.execPath, [script], { stdio: 'inherit' });
  }
}
if (!/^\d+\.\d+\.\d+-beta\.\d+$/.test(version)) throw new Error('INVALID_BETA');
const chrome = chromeEntries();
const host = serverEntries();
const output = join(candidate ? 'reports/server-candidate' : 'release', version);
if (!candidate && existsSync(output)) throw new Error('OUTPUT_EXISTS');
const parent = candidate ? output : 'release';
mkdirSync(parent, { recursive: true });
// 公開用のディレクトリ名は、両 ZIP の照合と起動確認に合格した時点で初めて使う。
const stage = candidate ? output : mkdtempSync(join(parent, '.postshelf-'));
const sums = [];
async function pack(name, entries) {
  const file = `postshelf-${name}-${version}.zip`;
  const bytes = await makeZip(entries);
  writeFileSync(join(stage, file), bytes);
  sums.push(createHash('sha256').update(bytes).digest('hex') + '  ' + file);
}

try {
  await pack('chrome', chrome);
  await pack('server', host);
  writeFileSync(join(stage, 'SHA256SUMS.txt'), sums.join('\n') + '\n');
  await checkArchives(stage, chrome, host);
  smokeServer(host);
  if (!candidate) renameSync(stage, output);
} catch (error) {
  if (!candidate) rmSync(stage, { recursive: true, force: true });
  throw error;
}
console.log(sums.join('\n'));
