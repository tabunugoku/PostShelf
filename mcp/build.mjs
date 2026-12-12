// esbuild で mcp/src/cli.ts を 1 ファイルの実行可能 ESM (mcp/dist/postshelf-mcp.mjs) にまとめる。
// 依存パッケージも同梱するので、利用者は Node 20 以上があれば `npx postshelf-mcp install` または単体ファイルで動かせる。
// 同梱したパッケージのライセンス全文は、同じファイルの末尾にコメントで入れる (notices.mjs)。
import { chmodSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { build } from 'esbuild';
import { BUILD_OPTIONS, OUTFILE } from './build-options.mjs';
import { thirdPartyNotices } from './notices.mjs';

const result = await build({ ...BUILD_OPTIONS, logLevel: 'info' });

const [bundle] = result.outputFiles;
mkdirSync(dirname(OUTFILE), { recursive: true });
writeFileSync(OUTFILE, `${bundle.text}${thirdPartyNotices(Object.keys(result.metafile.inputs))}`);

if (process.platform !== 'win32') {
  chmodSync(OUTFILE, 0o755);
}
