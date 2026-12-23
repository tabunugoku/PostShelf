import { build } from 'esbuild';
import { cp, mkdir, rm, writeFile } from 'node:fs/promises';
import { readFileSync, realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { walk } from './scripts/checks.mjs';
import { bundledNotices } from './scripts/notices.mjs';

/** 使っているアイコンの名前を探す場所。テストの中の名前は配布物に要らないので除く */
const ICON_SOURCE_DIRS = ['src', 'static'];
const ICON_SOURCE_EXT = /\.(ts|tsx|js|mjs|html|css)$/;
/** `ti-名前` の形。前に英数字・`-`・`_` が付くものは別の語なので除く */
const ICON_NAME = /(?<![\w-])ti-[a-z0-9]+(?:-[a-z0-9]+)*/g;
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

/** 保存済みのフォルダが持つ ti-* の識別子を保ち、使用する SVG だけを埋め込む。 */
export function keylineCss(used = collectUsedIcons()) {
  const icons = JSON.parse(readFileSync('vendor/keyline/stroke.json', 'utf8'));
  const rules = [
    '.ti{display:inline-block;flex:none;vertical-align:-.125em;line-height:1;font-style:normal}',
    '.ti::before{content:"";display:block;width:1em;height:1em;background:currentColor;' +
      // 古いデータに未知の識別子が残っていても、塗りつぶした四角を出さない。
      'mask:var(--ps-icon,linear-gradient(transparent,transparent)) center/contain no-repeat}',
    // 強制カラーでマスクの背景が Canvas 色に置き換わると、絵柄が消える。
    '@media (forced-colors:active){.ti::before{forced-color-adjust:preserve-parent-color}}',
  ];
  for (const id of [...used].sort()) {
    const svg = id === 'ti-brand-github'
      ? readFileSync('vendor/mark-github-16.svg', 'utf8').trim()
      : icons[id]?.svg;
    if (!svg) throw new Error('Keyline Icons に対応する SVG がありません: ' + id);
    rules.push('.' + id + '{--ps-icon:url("data:image/svg+xml,' + encodeURIComponent(svg) + '")}');
  }
  return rules.join('\n') + '\n';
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
    loader: { '.css': 'text', '.png': 'dataurl' },
    minify: false,
    logLevel: 'info',
  });

  await cp('static', 'dist', { recursive: true });
  await writeFile('dist/THIRD_PARTY_NOTICES.md', bundledNotices());

  await mkdir('dist/icons', { recursive: true });
  await writeFile('dist/icons/keyline.css', keylineCss());
}

// node build.mjs で実行したときだけビルドする。テストからは上の関数だけを読む
if (isMainModule()) {
  await main();
}
