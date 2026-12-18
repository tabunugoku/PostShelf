// 版: v91
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { collectUsedIcons, keylineCss } from '../build.mjs';
import { ICONS } from '../src/shared/models';

const icons = JSON.parse(readFileSync('vendor/keyline/stroke.json', 'utf8'));
const github = readFileSync('vendor/mark-github-16.svg', 'utf8').trim();
const used = collectUsedIcons();

describe('Keyline Icons', () => {
  it('covers the stored folder IDs and every UI icon', () => {
    for (const id of ICONS) expect(used.has(id)).toBe(true);
    expect([...Object.keys(icons), 'ti-brand-github'].sort()).toEqual([...used].sort());
  });

  it('embeds each SVG as a local mask without fonts or external resources', () => {
    const css = keylineCss();
    expect(css).not.toContain('@font-face');
    for (const id of Object.keys(icons)) {
      const { svg } = icons[id];
      expect(svg).toContain('viewBox="0 0 24 24"');
      expect(svg).not.toMatch(/<script|href=|url\(/i);
      expect(css).toContain('.' + id + '{--ps-icon:url("data:image/svg+xml,' + encodeURIComponent(svg) + '")}');
    }
  });

  it('uses the GitHub mark for GitHub links', () => {
    const css = keylineCss(new Set(['ti-brand-github']));
    expect(github).toContain('viewBox="0 0 16 16"');
    expect(css).toContain(encodeURIComponent(github));
  });

  it('includes only requested icons', () => {
    const css = keylineCss(new Set(['ti-folder']));
    expect(css).toContain('.ti-folder{');
    expect(css).not.toContain('.ti-folder-plus{');
  });

  it('fails the build for a missing drawing', () => {
    expect(() => keylineCss(new Set(['ti-missing']))).toThrow('ti-missing');
  });
});
