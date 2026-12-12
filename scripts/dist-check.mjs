// npm run check:dist — ビルド直後の dist/ と src/ を機械的に検査する (CI でも実行する)
import { readFileSync } from 'node:fs';
import { bundledNotices } from './notices.mjs';
import {
  LOCALES,
  checkKeyId,
  checkLocales,
  checkNativeMessaging,
  checkNoRemoteCode,
  checkPermissions,
  checkVersion,
  readJson,
} from './checks.mjs';

const pkg = readJson('package.json');
const manifest = readJson('static/manifest.json');
const distManifest = readJson('dist/manifest.json');
const locales = Object.fromEntries(LOCALES.map((l) => [l, readJson(`static/_locales/${l}/messages.json`)]));

const results = [
  [
    '配布物の第三者ライセンス表記が同梱した版と一致',
    readFileSync('dist/THIRD_PARTY_NOTICES.md', 'utf8') === bundledNotices() ? [] : ['THIRD_PARTY_NOTICES.md が不一致'],
  ],
  ['version が package.json と一致', checkVersion(manifest, pkg)],
  [
    'permissions / host_permissions / 任意の権限が現在の一覧と同じ',
    [...checkPermissions(manifest), ...checkPermissions(distManifest)],
  ],
  ['8 言語の messages.json のキーとプレースホルダーが一致', checkLocales(locales)],
  ['dist に外部スクリプト URL / eval / new Function / 許可外ホストへの通信が無い', checkNoRemoteCode('dist')],
  ['Native Messaging の connectNative は background.js の com.tabunugoku.postshelf だけ (src も AST で確かめる)', checkNativeMessaging('dist', 'src')],
  ['key から求めた拡張機能 ID が docs/INSTALL.md と同じ', checkKeyId(manifest, readFileSync('docs/INSTALL.md', 'utf8'))],
];

let failed = false;
for (const [label, errors] of results) {
  console.log(`${errors.length ? 'NG' : 'OK'}  ${label}`);
  for (const e of errors) console.log(`      - ${e}`);
  if (errors.length) failed = true;
}
if (failed) {
  console.error('\ncheck:dist 失敗');
  process.exit(1);
}
console.log('\ncheck:dist OK');
