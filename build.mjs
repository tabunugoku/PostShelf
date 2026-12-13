import { build } from 'esbuild';
import { cp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { readFileSync, realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { cssFontUrls, walk } from './scripts/checks.mjs';
import { bundledNotices } from './scripts/notices.mjs';

/** Tabler Icons の webfont (配布パッケージの中身) */
const TABLER_DIR = 'node_modules/@tabler/icons-webfont/dist';
/** 使っているアイコンの名前を探す場所。テストの中の名前は配布物に要らないので除く */
const ICON_SOURCE_DIRS = ['src', 'static'];
const ICON_SOURCE_EXT = /\.(ts|tsx|js|mjs|html|css)$/;
/** `ti-名前` の形。前に英数字・`-`・`_` が付くものは別の語なので除く */
const ICON_NAME = /(?<![\w-])ti-[a-z0-9]+(?:-[a-z0-9]+)*/g;
/** CSS の `.ti-名前:before{content:"\xxxx"}` の規則 (1 つ目は名前、2 つ目は 16 進のコードポイント) */
const ICON_RULE = /\.(ti-[a-z0-9-]+):before\{content:"\\([0-9a-fA-F]+)"\}/g;
/** CSS の @font-face のブロック (値に `}` は含まれない) */
const FONT_FACE = /@font-face\{[^}]*\}/g;
const UNICODE_RANGE = /U\+([0-9a-fA-F]+)(?:-([0-9a-fA-F]+))?/g;

/**
 * src/ と static/ に書かれた ti-* の名前を集める。ICONS の配列や UI のアイコンも文字列リテラルなので、ここで拾える。
 * 組み立てて作る名前 (`ti-${x}` のような式) は見つけられないので、それを使うときは名前を文字列で書く。
 */
export function collectUsedIcons(dirs = ICON_SOURCE_DIRS) {
  const used = new Set();
  for (const dir of dirs) {
    for (const file of walk(dir)) {
      if (!ICON_SOURCE_EXT.test(file) || /\.test\./.test(file)) continue;
      for (const m of readFileSync(file, 'utf8').matchAll(ICON_NAME)) used.add(m[0]);
    }
  }
  return used;
}

/**
 * Tabler の CSS から、使うアイコンの規則と、その規則のグリフを含む @font-face だけを残す。
 * ヘッダーのライセンス・共通の .ti の規則は、そのまま残す。CSS にない名前があれば例外にして、ビルドを止める。
 */
export function subsetTablerCss(css, used) {
  const rules = [...css.matchAll(ICON_RULE)];
  // 規則の形式が変わって読めなくなったときに、アイコンが黙って消えないようにする
  const selectorCount = css.match(/\.ti-[a-z0-9-]+:before/g)?.length ?? 0;
  if (rules.length !== selectorCount) {
    throw new Error(`Tabler Icons の CSS の .ti-*:before の形式が読めません (${rules.length}/${selectorCount})`);
  }
  const codeByName = new Map(rules.map((m) => [m[1], parseInt(m[2], 16)]));
  const missing = [...used].filter((name) => !codeByName.has(name));
  if (missing.length > 0) {
    throw new Error(`使っているアイコンが Tabler Icons の CSS にありません: ${missing.join(', ')}`);
  }
  const codes = [...used].map((name) => codeByName.get(name));
  // unicode-range に、使うアイコンのコードポイントが入る @font-face だけ残す
  const kept = css.replace(FONT_FACE, (fontFace) => (codes.some((code) => faceCovers(fontFace, code)) ? fontFace : ''));
  // 残した @font-face のどれにも入らないグリフがあれば、フォントの書式が変わった可能性が高い。黙って豆腐にせず止める
  const keptFaces = kept.match(FONT_FACE) ?? [];
  const uncovered = codes.filter((code) => !keptFaces.some((fontFace) => faceCovers(fontFace, code)));
  if (uncovered.length > 0) {
    throw new Error(`アイコンのグリフを含む @font-face がありません (コードポイント ${uncovered.map((c) => c.toString(16)).join(', ')})`);
  }
  return kept.replace(ICON_RULE, (rule, name) => (used.has(name) ? rule : ''));
}

/** @font-face のブロックの unicode-range が、そのコードポイントを含むか */
function faceCovers(fontFace, code) {
  const range = fontFace.match(/unicode-range:([^;}]+)/)?.[1] ?? '';
  return [...range.matchAll(UNICODE_RANGE)].some((m) => {
    const low = parseInt(m[1], 16);
    const high = parseInt(m[2] ?? m[1], 16);
    return code >= low && code <= high;
  });
}

/**
 * node build.mjs で直接実行されたか (テストから import されたときは false)。
 * Windows はドライブ文字の大文字・小文字の違いと、シンボリックリンクを正規化して比べる。
 */
function isMainModule() {
  if (!process.argv[1]) return false;
  const normalize = (p) => (process.platform === 'win32' ? p.toLowerCase() : p);
  return normalize(realpathSync(process.argv[1])) === normalize(fileURLToPath(import.meta.url));
}

async function main() {
  await rm('dist', { recursive: true, force: true });
  await mkdir('dist', { recursive: true });

  await build({
    entryPoints: {
      content: 'src/content/index.ts',
      background: 'src/background/index.ts',
      manager: 'src/manager/index.tsx',
      popup: 'src/popup/index.tsx',
    },
    outdir: 'dist',
    bundle: true,
    format: 'iife',
    // static/manifest.json の minimum_chrome_version (130) に合わせる
    target: 'chrome130',
    jsx: 'automatic',
    jsxImportSource: 'preact',
    // content script は、確認ダイアログの CSS を文字列で読み、閉じた Shadow DOM の中に入れる
    loader: { '.css': 'text' },
    minify: false,
    logLevel: 'info',
  });

  await cp('static', 'dist', { recursive: true });
  await writeFile('dist/THIRD_PARTY_NOTICES.md', bundledNotices());

  // Tabler Icons (outline) をローカル同梱 (CDN 禁止)。使うアイコンの規則と、そのグリフのフォントだけを入れる
  const used = collectUsedIcons();
  const subsetCss = subsetTablerCss(await readFile(`${TABLER_DIR}/tabler-icons.min.css`, 'utf8'), used);
  await mkdir('dist/icons/fonts', { recursive: true });
  await writeFile('dist/icons/tabler-icons.min.css', subsetCss);
  // CSS が実際に読むフォントだけを入れる (3.50 から種類ごとの woff2 に分かれ、名前も数も版で変わる)
  const fonts = cssFontUrls(subsetCss);
  for (const font of fonts) {
    await cp(`${TABLER_DIR}/${font}`, `dist/icons/${font}`);
  }
  console.log(`Tabler Icons: アイコン ${used.size} 個、フォント ${fonts.length} 個を同梱`);
}

// node build.mjs で実行したときだけビルドする。テストからは上の関数だけを読む
if (isMainModule()) {
  await main();
}
