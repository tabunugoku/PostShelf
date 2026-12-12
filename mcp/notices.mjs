// esbuild の metafile から、バンドルに入った第三者のパッケージとライセンス全文を集める。
// 配布物は 1 ファイル (npm と GitHub Release で同じ postshelf-mcp.mjs) なので、通知は同じファイルの末尾にコメントで入れる。
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

const LICENSE_FILE = /^(licen[cs]e|copying)(\.(md|txt))?$/i;

/** metafile の入力パスから、同梱したパッケージのディレクトリを重複なく名前順で返す */
export function bundledPackageDirs(inputPaths) {
  const dirs = new Set();
  for (const path of inputPaths) {
    // 入れ子の node_modules では、いちばん内側のパッケージを取る
    const match = path.replaceAll('\\', '/').match(/^(.*node_modules\/(?:@[^/]+\/)?[^/]+)\//);
    if (match) dirs.add(match[1]);
  }
  return [...dirs].sort();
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
    return { name: pkg.name, version: pkg.version, license: String(pkg.license ?? 'UNKNOWN'), text };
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
