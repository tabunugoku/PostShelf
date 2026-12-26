import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

// 開発用の起動試験。永続データや接続先を引数に取らず、別プロセスから同じ一時 DB を開く。
const directory = mkdtempSync(join(tmpdir(), 'postshelf-check-'));
const entry = join(directory, 'check.mjs');
try {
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
  console.log('PostShelf SQLite OK', process.platform, process.arch, process.version);
} finally {
  for (const file of ['check.mjs', 'check.sqlite', 'check.sqlite-journal']) {
    rmSync(join(directory, file), { force: true });
  }
  rmdirSync(directory);
}
