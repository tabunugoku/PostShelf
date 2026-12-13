import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { collectUsedIcons, subsetTablerCss } from '../build.mjs';
import { checkCssFontsInZip, cssFontUrls } from '../scripts/checks.mjs';
import { ICONS } from '../src/shared/models';

const TABLER_DIR = 'node_modules/@tabler/icons-webfont/dist';
const fullCss = readFileSync(resolve(process.cwd(), `${TABLER_DIR}/tabler-icons.min.css`), 'utf8');
const fullFontFaces: string[] = fullCss.match(/@font-face\{[^}]*\}/g) ?? [];
const used = collectUsedIcons();
const subset = subsetTablerCss(fullCss, used);
const subsetRules = [...subset.matchAll(/\.(ti-[a-z0-9-]+):before\{content:"\\([0-9a-fA-F]+)"\}/g)];
const subsetFontFaces: string[] = subset.match(/@font-face\{[^}]*\}/g) ?? [];

/** 使うアイコンの 16 進のコードポイント */
const usedCodes = subsetRules.map((m) => parseInt(m[2], 16));

/** @font-face のブロックの unicode-range が、そのコードポイントを含むか */
const faceCovers = (fontFace: string, code: number) => {
  const range = fontFace.match(/unicode-range:([^;}]+)/)?.[1] ?? '';
  return [...range.matchAll(/U\+([0-9a-fA-F]+)(?:-([0-9a-fA-F]+))?/g)].some((m) => {
    const low = parseInt(m[1], 16);
    const high = parseInt(m[2] ?? m[1], 16);
    return code >= low && code <= high;
  });
};

describe('Tabler Icons の配布サブセット', () => {
  it('collects every icon in the ICONS list', () => {
    for (const name of ICONS) expect(used.has(name)).toBe(true);
  });

  it('collects the icons that the UI writes directly', () => {
    for (const name of ['ti-bookmarks', 'ti-search', 'ti-trash', 'ti-settings']) expect(used.has(name)).toBe(true);
  });

  it('keeps one icon rule for each used icon and no other', () => {
    const names = subsetRules.map((m) => m[1]);
    expect(names.length).toBe(used.size);
    for (const name of used) expect(names).toContain(name);
  });

  it('keeps the license header and the shared .ti rule', () => {
    expect(subset.startsWith('/*!')).toBe(true);
    expect(subset).toContain('Tabler Icons');
    expect(subset).toContain('.ti{');
  });

  it('keeps only the @font-face blocks that cover a used icon', () => {
    expect(subsetFontFaces.length).toBeGreaterThan(0);
    expect(subsetFontFaces.length).toBeLessThan(fullFontFaces.length);
    expect(subsetFontFaces.every((face) => usedCodes.some((code) => faceCovers(face, code)))).toBe(true);
    expect(usedCodes.every((code) => subsetFontFaces.some((face) => faceCovers(face, code)))).toBe(true);
  });

  it('loads only font files that exist in the package and pass the zip check', () => {
    const fonts = cssFontUrls(subset);
    expect(fonts.length).toBe(subsetFontFaces.length);
    for (const font of fonts) expect(existsSync(`${TABLER_DIR}/${font}`)).toBe(true);
    expect(checkCssFontsInZip(subset, fonts.map((font) => `icons/${font}`))).toEqual([]);
  });

  it('refuses to build when a used icon is missing from the Tabler CSS', () => {
    expect(() => subsetTablerCss(fullCss, new Set(['ti-folder', 'ti-no-such-icon']))).toThrow('ti-no-such-icon');
  });

  it('refuses to build when no kept @font-face covers a used icon', () => {
    // unicode-range が無くなった (書式が変わった) CSS では、どのフォントも残らず、ビルドが止まる
    const withoutRanges = fullCss.replace(/unicode-range:[^;}]+/g, '');
    expect(() => subsetTablerCss(withoutRanges, used)).toThrow('@font-face がありません');
  });
});
