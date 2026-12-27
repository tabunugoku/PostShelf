// npm run check:dist — ビルド直後の dist/ と src/ を機械的に検査する (CI でも実行する)
import { readFileSync } from 'node:fs';
import { isDeepStrictEqual } from 'node:util';
import { extensionIdFromKey } from './lib.mjs';
import { bundledNotices } from './notices.mjs';
import {
  LOCALES,
  ALLOWED_NETWORK_HOSTS,
  ALLOWED_NETWORK_URLS,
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

// 検査側の許可リストと配布物が同時に変わっても、通常版の基準との差を検出する。
function checkLocalUpdate() {
  const previous = readJson('test/fixtures/parity-update.json');
  const errors = [];
  for (const [dir, item] of Object.entries({ static: manifest, dist: distManifest })) {
    if (!item.key || extensionIdFromKey(item.key) !== previous.id) errors.push(dir + ': 拡張 ID が変更された');
    for (const [name, value] of Object.entries(previous.exposure)) {
      if (!isDeepStrictEqual(item[name] ?? null, value)) errors.push(dir + ': ' + name);
    }
    for (const [name, values] of Object.entries(previous.permissions)) {
      if (!Array.isArray(item[name]) || !isDeepStrictEqual([...item[name]].sort(), [...values].sort())) {
        errors.push(dir + ': ' + name);
      }
    }
  }
  if (!isDeepStrictEqual(ALLOWED_NETWORK_HOSTS, previous.hosts)) errors.push('通信先ホストの変更');
  if (!isDeepStrictEqual(ALLOWED_NETWORK_URLS, previous.urls)) errors.push('通信先 URL の変更');
  return errors;
}

const results = [
  ['通常版の拡張 ID、権限、通信許可先が v2.2.2 と一致', checkLocalUpdate()],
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
