import { cpSync, readFileSync, realpathSync, rmSync, existsSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { BETA_VERSION } from './src/version.mjs';
import { ALLOWED_NATIVE_HOST, readProtocolHostName } from '../scripts/checks.mjs';
import { build } from 'esbuild';
import { destination } from './src/destination.mjs';

// 既存の固定 ID で保存先を切り替える試験用パッケージ。通常の dist には混ぜない。
const host = readProtocolHostName('src');
if (host !== ALLOWED_NATIVE_HOST) throw new Error('INVALID_NATIVE_HOST');
const outdir = 'reports/server-beta';
const endpoint = destination(17323, process.argv[2]);
const file = join(outdir, 'manifest.json');
if (existsSync(outdir)) {
  if (realpathSync(outdir) !== resolve(outdir)) throw new Error('INVALID_OUTPUT');
  rmSync(outdir, { recursive: true });
}
cpSync('dist', outdir, { recursive: true });
const manifest = JSON.parse(readFileSync(file, 'utf8'));
// 通常版の manifest と拡張 ID は維持し、試用版の表示だけを分ける。
manifest.version = BETA_VERSION.split('-')[0];
manifest.version_name = BETA_VERSION;
manifest.options_page = 'settings.html';
cpSync(join(outdir, 'manager.html'), join(outdir, manifest.options_page));
// 宣言は候補の範囲。実際の許可は登録時に選んだホストだけに求める。
manifest.optional_host_permissions.push('http://127.0.0.1/*', 'https://*.ts.net/*');
manifest.content_security_policy = {
  extension_pages: [
    "script-src 'self'", "object-src 'none'", "form-action 'none'",
    "connect-src 'self' http://127.0.0.1:17323 https://*.ts.net https://pbs.twimg.com https://api.github.com",
  ].join('; '),
};
writeFileSync(file, JSON.stringify(manifest, null, 2));
cpSync('server/chrome/library.css', join(outdir, 'library.css'));
for (const name of ['server', 'pair']) {
  writeFileSync(join(outdir, name + '.html'), `<!doctype html>
<meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="connect-src 'self' http://127.0.0.1:17323 https://*.ts.net">
<title>PostShelf Server</title>
<link rel="stylesheet" href="library.css">
<body><script defer src="${name}.js"></script></body>`);
}
await build({
  entryPoints: {
    manager: 'server/chrome/beta-view.ts',
    popup: 'server/chrome/beta-view.ts',
    background: 'server/chrome/beta-background.ts',
    content: 'server/chrome/beta-content.ts',
    server: 'server/chrome/manager.tsx',
    pair: 'server/chrome/pair.tsx',
  },
  define: { __SERVER_BETA__: 'true', __SERVER_ENDPOINT__: JSON.stringify(endpoint) },
  outdir,
  loader: { '.css': 'text', '.png': 'dataurl' },
  bundle: true,
  // 遅延 import で定数が後から代入される形になるため、検査済みのホスト名を呼び出しに埋め込む。
  plugins: [{
    name: 'native-host',
    setup(builder) {
      builder.onLoad({ filter: /[\\/]background[\\/]mcpbridge\.ts$/ }, ({ path }) => {
        const source = readFileSync(path, 'utf8');
        const contents = source.replace(/(\.connectNative(?:\?\.)?\()MCP_HOST_NAME\)/g,
          (_, prefix) => prefix + JSON.stringify(host) + ')');
        return { contents, loader: 'ts' };
      });
    },
  }],
  format: 'iife',
  jsx: 'automatic',
  jsxImportSource: 'preact',
  platform: 'browser',
  target: 'chrome130',
});
console.log(outdir);
