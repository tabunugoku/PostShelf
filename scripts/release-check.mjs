// npm run release:check — typecheck / test / build / package と、リリース前の機械的な確認
import { execSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { keylineCss } from '../build.mjs';
import {
  LOCALES, checkKeyId, checkLocales, checkManifestFilesInZip, checkMcpVersion, checkNativeMessaging,
  checkNoRemoteCode, checkPermissions, checkReleaseNotes, checkVersion, listZip, readJson,
} from './checks.mjs';

const run = (cmd, cwd = '.') => {
  console.log(`\n$ (${cwd}) ${cmd}`);
  execSync(cmd, { stdio: 'inherit', cwd });
};
for (const cmd of ['npm run typecheck', 'npm test', 'npm run build', 'npm run package']) run(cmd);
// check:notices は、GitHub Release と npm に出す mcp/dist/postshelf-mcp.mjs そのものの通知を確かめる
for (const cmd of ['npm run typecheck', 'npm test', 'npm run build', 'npm run check:notices']) run(cmd, 'mcp');

const pkg = readJson('package.json');
const manifest = readJson('static/manifest.json');
const distManifest = readJson('dist/manifest.json');
const locales = Object.fromEntries(LOCALES.map((l) => [l, readJson(`static/_locales/${l}/messages.json`)]));
const zipPath = `release/postshelf-${pkg.version}.zip`;

const notesPath = `docs/releases/v${pkg.version}.md`;
const notes = existsSync(notesPath) ? readFileSync(notesPath, 'utf8') : '';
const notesErrors = checkReleaseNotes(notes).map((e) => `${notesPath}: ${e}`);

const site = readFileSync('site/index.html', 'utf8');
const siteErrors = [];
if (!site.includes(`v${pkg.version} ·`)) siteErrors.push(`site/index.html の版の表示が v${pkg.version} ではありません`);
if (!site.includes(`postshelf-${pkg.version}.zip`)) siteErrors.push(`site/index.html の zip の名前が postshelf-${pkg.version}.zip ではありません`);

const results = [
  ['紹介サイト (site/index.html) の版と zip の名前が現在の version と同じ', siteErrors],
  ['リリースノート (docs/releases/v<version>.md) に英語の「Added」「Fixed」と、折りたたんだ日本語の「追加」「修正」の節がある', notesErrors],
  ['version が package.json と一致', checkVersion(manifest, pkg)],
  [
    'mcp/package.json と mcp/src/host.ts の SERVER_VERSION が manifest の version と一致',
    checkMcpVersion(manifest, readJson('mcp/package.json'), readFileSync('mcp/src/host.ts', 'utf8')),
  ],
  [
    'permissions / host_permissions / 任意の権限が現在の一覧と同じ',
    [...checkPermissions(manifest), ...checkPermissions(distManifest)],
  ],
  ['8 言語の messages.json のキーとプレースホルダーが一致', checkLocales(locales)],
  ['dist に外部スクリプト URL / eval / new Function / 許可外ホストへの通信が無い', checkNoRemoteCode('dist')],
  ['Native Messaging の connectNative は background.js の com.tabunugoku.postshelf だけ (src も同じ決まりで確かめる)', checkNativeMessaging('dist', 'src')],
  ['manifest が指すファイルがすべて zip に入っている', checkManifestFilesInZip(manifest, listZip(readFileSync(zipPath)))],
  [
    '使用する Keyline アイコンをすべて CSS に埋め込んでいる',
    readFileSync('dist/icons/keyline.css', 'utf8') === keylineCss() ? [] : ['icons/keyline.css がビルド結果と一致しません'],
  ],
  ['key から求めた拡張機能 ID が docs/INSTALL.md と同じ', checkKeyId(manifest, readFileSync('docs/INSTALL.md', 'utf8'))],
];
let failed = false;
console.log('');
for (const [label, errors] of results) {
  console.log(`${errors.length ? 'NG' : 'OK'}  ${label}`);
  for (const e of errors) console.log(`      - ${e}`);
  if (errors.length) failed = true;
}
if (failed) {
  console.error('\nrelease:check 失敗');
  process.exit(1);
}
console.log(`\nrelease:check OK (${zipPath})`);
