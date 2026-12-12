// npm run check:notices — ビルド済みの dist/postshelf-mcp.mjs が、今の依存で作り直した本体と通知に一致するか確かめる。
// 公開するファイルそのものを読むので、ビルドの書き出しの誤りや古い dist も見つかる。build のあとに実行する。
import { readFileSync } from 'node:fs';
import { build } from 'esbuild';
import { BUILD_OPTIONS, OUTFILE } from './build-options.mjs';
import { thirdPartyNotices } from './notices.mjs';

const result = await build({ ...BUILD_OPTIONS, logLevel: 'silent' });
const notices = thirdPartyNotices(Object.keys(result.metafile.inputs));
const expected = `${result.outputFiles[0].text}${notices}`;
const actual = readFileSync(OUTFILE, 'utf8');

const errors = [];
if (!actual.startsWith('#!/usr/bin/env node\n')) {
  errors.push('1 行目が shebang ではありません');
}
if (!actual.endsWith(notices)) {
  errors.push('末尾の第三者の通知が、同梱したパッケージと一致しません');
}
if (actual !== expected) {
  errors.push('今の依存でビルドし直した内容と一致しません (npm run build を実行してください)');
}

if (errors.length > 0) {
  console.error(`check:notices 失敗 (${OUTFILE})`);
  for (const e of errors) console.error(`  - ${e}`);
  process.exit(1);
}
console.log(`check:notices OK (${OUTFILE})`);
