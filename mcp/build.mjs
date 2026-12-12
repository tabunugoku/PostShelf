// esbuild で mcp/src/cli.ts を 1 ファイルの実行可能 ESM (mcp/dist/postshelf-mcp.mjs) にまとめる。
// 依存パッケージも同梱するので、利用者は Node 20 以上があれば `npx postshelf-mcp install` または単体ファイルで動かせる。
// 同梱したパッケージのライセンス全文は、同じファイルの末尾にコメントで入れる (notices.mjs)。
import { chmodSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { build } from 'esbuild';
import { thirdPartyNotices } from './notices.mjs';

const outfile = 'dist/postshelf-mcp.mjs';

const result = await build({
  entryPoints: ['src/cli.ts'],
  bundle: true,
  platform: 'node',
  target: 'node20',
  format: 'esm',
  banner: { js: '#!/usr/bin/env node' },
  outfile,
  metafile: true,
  write: false,
  logLevel: 'info',
});

const [bundle] = result.outputFiles;
mkdirSync(dirname(outfile), { recursive: true });
writeFileSync(outfile, `${bundle.text}${thirdPartyNotices(Object.keys(result.metafile.inputs))}`);

if (process.platform !== 'win32') {
  chmodSync(outfile, 0o755);
}
