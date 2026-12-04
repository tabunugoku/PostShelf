// esbuild で mcp/src/cli.ts を 1 ファイルの実行可能 ESM (mcp/dist/postshelf-mcp.mjs) にまとめる。
// 依存パッケージも同梱するので、利用者は Node 20 以上があれば `npx postshelf-mcp install` または単体ファイルで動かせる。
import { chmodSync } from 'node:fs';
import { build } from 'esbuild';

const outfile = 'dist/postshelf-mcp.mjs';

await build({
  entryPoints: ['src/cli.ts'],
  bundle: true,
  platform: 'node',
  target: 'node20',
  format: 'esm',
  banner: { js: '#!/usr/bin/env node' },
  outfile,
  logLevel: 'info',
});

if (process.platform !== 'win32') {
  chmodSync(outfile, 0o755);
}
