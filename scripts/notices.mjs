import { readFileSync } from 'node:fs';
import { readJson } from './checks.mjs';

const components = [
  ['Preact', 'preact'],
  ['Tabler Icons (webfont, outline)', '@tabler/icons-webfont'],
];

/** 配布物にはロックファイルへのリンクを残さず、実際に同梱する版を載せる。 */
export function bundledNotices() {
  let notices = readFileSync('THIRD_PARTY_NOTICES.md', 'utf8');
  for (const [label, name] of components) {
    const { version } = readJson(`node_modules/${name}/package.json`);
    const row = `| ${label} | [package-lock.json](package-lock.json) | MIT |`;
    if (!notices.includes(row)) {
      throw new Error(`THIRD_PARTY_NOTICES.md の ${label} の行とライセンスを確認してください`);
    }
    notices = notices.replace(row, `| ${label} | ${version} | MIT |`);
  }
  return notices;
}
