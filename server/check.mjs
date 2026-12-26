import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { withCleanup } from './cleanup.mjs';

if (Number(process.versions.node.split('.')[0]) < 24) throw new Error('NODE_24_REQUIRED');

// 開発用の起動試験。永続データや接続先を引数に取らず、別プロセスから同じ一時 DB を開く。
const directory = mkdtempSync(join(tmpdir(), 'postshelf-check-'));
const entry = join(directory, 'check.mjs');
await withCleanup(async () => {
  await build({
    entryPoints: [fileURLToPath(new URL('./src/check.ts', import.meta.url))],
    bundle: true,
    platform: 'node',
    format: 'esm',
    outfile: entry,
  });
  for (const step of ['save', 'read']) {
    execFileSync(process.execPath, [entry, step], { cwd: directory, stdio: 'inherit' });
  }
},
  ...['check.mjs', 'check.sqlite', 'check.sqlite-journal'].map((file) =>
    () => rmSync(join(directory, file), { force: true })),
  () => rmdirSync(directory),
);
console.log('PostShelf SQLite OK', process.platform, process.arch, process.version);
