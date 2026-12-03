// esbuild で mcp/src/cli.ts を 1 ファイルの ESM (mcp/dist/postshelf-mcp.mjs) にまとめる。
// 依存パッケージも同梱するので、利用者は Node 20 以上があれば動かせる (npm には公開しない)。
import { build } from 'esbuild';

await build({
  entryPoints: ['src/cli.ts'],
  bundle: true,
  platform: 'node',
  target: 'node20',
  format: 'esm',
  outfile: 'dist/postshelf-mcp.mjs',
  logLevel: 'info',
});
