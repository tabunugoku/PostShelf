// esbuild の metafile から、バンドルに入った第三者のパッケージとライセンス全文を集める。
// 配布物は 1 ファイル (npm と GitHub Release で同じ postshelf-mcp.mjs) なので、通知は同じファイルの末尾にコメントで入れる。
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

const LICENSE_FILE = /^(licen[cs]e|copying)(\.(md|txt))?$/i;
// 自前のコード (mcp/src と、拡張と共有する src/shared)。これ以外で node_modules の外にある入力は、取りこぼしを防ぐため止める
const OWN_SOURCE = /^(?:src\/|\.\.\/src\/shared\/)/;

/** metafile の入力パスから、同梱したパッケージのディレクトリを重複なく名前順で返す */
export function bundledPackageDirs(inputPaths) {
  const dirs = new Set();
  const unknown = [];
  for (const raw of inputPaths) {
    const path = raw.replaceAll('\\', '/');
    // 入れ子の node_modules では、いちばん内側のパッケージを取る
    const match = path.match(/^(.*node_modules\/(?:@[^/]+\/)?[^/]+)\//);
    if (match) {
      dirs.add(match[1]);
    } else if (!OWN_SOURCE.test(path)) {
      unknown.push(path);
    }
  }
  if (unknown.length > 0) {
    throw new Error(`node_modules の外の入力の出どころが分かりません: ${unknown.join(', ')}`);
  }
  return [...dirs].sort();
}

/** package.json のライセンスを SPDX の文字列にする。古い形式 ({ type }・licenses の配列) も読み、読めなければ止める */
export function licenseOf(pkg) {
  const { license, licenses } = pkg;
  if (typeof license === 'string' && license.trim()) return license.trim();
  if (typeof license?.type === 'string' && license.type.trim()) return license.type.trim();
  if (Array.isArray(licenses)) {
    const types = licenses.map((l) => (typeof l === 'string' ? l : l?.type));
    if (types.length > 0 && types.every((t) => typeof t === 'string' && t.trim())) {
      return types.map((t) => t.trim()).join(' OR ');
    }
  }
  throw new Error(`${pkg.name}@${pkg.version} の package.json からライセンスを読めません`);
}

/** 同梱したパッケージの名前・版・ライセンスと全文を、バンドル末尾に置くコメントにする */
export function thirdPartyNotices(inputPaths, root = '.') {
  const packages = bundledPackageDirs(inputPaths).map((dir) => {
    const pkg = JSON.parse(readFileSync(join(root, dir, 'package.json'), 'utf8'));
    const licenseFiles = readdirSync(join(root, dir)).filter((f) => LICENSE_FILE.test(f));
    if (licenseFiles.length === 0) {
      throw new Error(`${pkg.name}@${pkg.version} のライセンスファイルが見つかりません`);
    }
    const text = licenseFiles.map((f) => readFileSync(join(root, dir, f), 'utf8').trim()).join('\n\n');
    if (text.includes('*/')) {
      throw new Error(`${pkg.name}@${pkg.version} のライセンス文に */ があり、コメントに入れられません`);
    }
    return { name: pkg.name, version: pkg.version, license: licenseOf(pkg), text };
  });
  // 同じ名前・版が別の場所に入れ子で入っていても、通知は 1 回でよい
  const unique = [...new Map(packages.map((p) => [`${p.name}@${p.version}`, p])).values()];
  const lines = [
    '/*!',
    'Third-party notices for postshelf-mcp',
    'postshelf-mcp is licensed under the MIT License. This file bundles the following packages.',
    '',
    ...unique.map((p) => `- ${p.name} ${p.version} (${p.license})`),
    ...unique.flatMap((p) => ['', `---- ${p.name} ${p.version} (${p.license}) ----`, '', p.text]),
    '*/',
  ];
  return `${lines.join('\n')}\n`;
}
