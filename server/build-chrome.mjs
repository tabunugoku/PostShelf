import { cpSync, mkdirSync, writeFileSync } from 'node:fs';
import { build } from 'esbuild';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

// 配布用 dist と混ぜない。辞書は承認済みのものをそのまま使う。
const root = fileURLToPath(new URL('../', import.meta.url));
const outdir = join(root, 'reports', 'server-chrome');
const source = join(root, 'server', 'chrome');
mkdirSync(outdir, { recursive: true });
cpSync(join(root, 'static', '_locales'), join(outdir, '_locales'), { recursive: true });
for (const file of ['manifest.json', 'library.css']) cpSync(join(source, file), join(outdir, file));
for (const page of ['manager', 'pair']) {
  writeFileSync(join(outdir, page + '.html'), `<!doctype html>
<meta charset="utf-8">
<title>PostShelf Server</title>
<link rel="stylesheet" href="library.css">
<body><script defer src="${page}.js"></script></body>`);
}
await build({
  entryPoints: ['manager.tsx', 'pair.tsx', 'capture.ts'].map(file => join(source, file)),
  outdir,
  bundle: true,
  jsx: 'automatic',
  jsxImportSource: 'preact',
  platform: 'browser',
  target: 'chrome120',
});
console.log(outdir);
