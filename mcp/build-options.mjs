// build.mjs と check-notices.mjs が同じ設定でバンドルするための、esbuild の設定。
/** 配布するホストのファイル */
export const OUTFILE = 'dist/postshelf-mcp.mjs';

/** esbuild の設定。出力はファイルに書かず、metafile から通知を作ってから書く */
export const BUILD_OPTIONS = {
  entryPoints: ['src/cli.ts'],
  bundle: true,
  platform: 'node',
  target: 'node20',
  format: 'esm',
  banner: { js: '#!/usr/bin/env node' },
  outfile: OUTFILE,
  metafile: true,
  write: false,
};
