import { readFileSync, statSync } from 'node:fs';
import { resolve } from 'node:path';
import { createRequire } from 'node:module';
import { describe, expect, it, vi } from 'vitest';

const html = readFileSync(resolve('site/index.html'), 'utf8');
// Use the installed jsdom without adding a dependency just for its declarations.
const { JSDOM } = createRequire(import.meta.url)('jsdom') as {
  JSDOM: new (html: string, options: { url: string; runScripts: string; beforeParse?: (window: Window & typeof globalThis) => void }) => { window: Window & typeof globalThis };
};
function page(beforeParse?: (window: Window & typeof globalThis) => void) {
  return new JSDOM(html, { url: 'https://tabunugoku.github.io/PostShelf/', runScripts: 'dangerously', beforeParse(window) {
    Object.defineProperty(window, 'matchMedia', { value: () => ({ matches: false }) });
    beforeParse?.(window);
  } });
}

/** ボタンの押された状態を、data 属性の値ごとに返す */
function pressed(d: Document, selector: string, attribute: string) {
  const buttons = [...d.querySelectorAll(selector)];
  return Object.fromEntries(buttons.map(b => [b.getAttribute(attribute), b.getAttribute('aria-pressed')]));
}

/** 約束の後始末 (then / catch) を走らせる */
const settle = () => new Promise(resolve => setTimeout(resolve, 0));

describe('紹介サイト', () => {
  it('pairs Japanese copy with English copy', () => {
    const dom = page();
    for (const ja of dom.window.document.querySelectorAll('span.ja')) {
      expect(ja.nextElementSibling?.matches('span.en'), ja.textContent ?? '').toBe(true);
    }
    dom.window.close();
  });

  it('loads no external scripts, or external stylesheets', () => {
    const dom = page();
    const d = dom.window.document;
    expect(d.querySelectorAll('script[src]')).toHaveLength(0);
    const sheets = [...d.querySelectorAll('link[rel="stylesheet"]')].map(l => new URL(l.getAttribute('href')!).host);
    expect(sheets).toEqual([]);
    dom.window.close();
  });

  it('links each header item to an existing section', () => {
    const dom = page();
    const d = dom.window.document;
    const links = d.querySelectorAll('header a[href^="#"]');
    expect(links.length).toBeGreaterThanOrEqual(5);
    for (const link of links) {
      const target = link.getAttribute('href')!;
      expect(d.querySelector(target), target).not.toBeNull();
    }
    dom.window.close();
  });

  it('follows the browser language when nothing is saved', () => {
    const en = page();
    expect(en.window.document.documentElement.lang).toBe('en');
    expect(pressed(en.window.document, 'button[lang]', 'lang')).toEqual({ en: 'true', ja: 'false' });
    en.window.close();
    const ja = page(w => Object.defineProperty(w.navigator, 'language', { value: 'ja-JP' }));
    expect(ja.window.document.documentElement.lang).toBe('ja');
    expect(ja.window.document.title).toContain('フォルダに整理する');
    ja.window.close();
  });

  it('switches the language, saves it and updates the title and pressed state', () => {
    const dom = page();
    const d = dom.window.document;
    d.querySelector<HTMLButtonElement>('button[lang][lang="ja"]')!.click();
    expect(d.documentElement.lang).toBe('ja');
    expect(pressed(d, 'button[lang]', 'lang')).toEqual({ en: 'false', ja: 'true' });
    expect(dom.window.localStorage.getItem('ps-lang')).toBe('ja');
    expect(d.querySelector('meta[property="og:locale"]')?.getAttribute('content')).toBe('ja_JP');
    d.querySelector<HTMLButtonElement>('button[lang][lang="en"]')!.click();
    expect(d.documentElement.lang).toBe('en');
    expect(d.title).toContain('Sort your X bookmarks');
    dom.window.close();
  });

  it('prefers the saved language over the browser language', () => {
    const dom = page(w => w.localStorage.setItem('ps-lang', 'ja'));
    expect(dom.window.document.documentElement.lang).toBe('ja');
    dom.window.close();
  });

  it('cycles through all themes and remembers the choice', () => {
    const dom = page();
    const d = dom.window.document;
    expect(d.documentElement.dataset.theme).toBe('auto');
    for (const theme of ['light', 'dark', 'auto']) {
      d.querySelector<HTMLButtonElement>('#theme')!.click();
      expect(d.documentElement.dataset.theme).toBe(theme);
      expect(dom.window.localStorage.getItem('ps-theme')).toBe(theme);
    }
    dom.window.close();
  });

  it('respects the saved theme', () => {
    const dom = page(w => w.localStorage.setItem('ps-theme', 'light'));
    expect(dom.window.document.documentElement.dataset.theme).toBe('light');
    dom.window.close();
  });

  it('works without storage', () => {
    const dom = page(w => {
      Object.defineProperty(w, 'localStorage', { get() { throw new Error('blocked'); } });
    });
    const d = dom.window.document;
    d.querySelector<HTMLButtonElement>('button[lang="ja"]')!.click();
    d.querySelector<HTMLButtonElement>('#theme')!.click();
    expect(d.documentElement.lang).toBe('ja');
    expect(d.documentElement.dataset.theme).toBe('light');
    dom.window.close();
  });

  it('uses only sample account handles in the demo', () => {
    const dom = page();
    const handles = dom.window.document.querySelector('#demo')!.textContent!.match(/@[a-zA-Z0-9_]+/g)!;
    expect(handles.length).toBeGreaterThan(0);
    for (const handle of handles) expect(handle).toMatch(/^@sample_/);
    dom.window.close();
  });

  it('closes the picker with Escape and returns focus to the trigger', () => {
    const dom = page();
    const d = dom.window.document;
    const button = d.querySelector<HTMLButtonElement>('.folder-trigger')!;
    if (!d.getElementById('folder-list')!.hidden) button.click();
    button.click();
    expect(button.getAttribute('aria-expanded')).toBe('true');
    const input = d.querySelector<HTMLInputElement>('.folders input')!;
    input.focus();
    input.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    expect(d.getElementById('folder-list')!.hidden).toBe(true);
    expect(d.activeElement).toBe(button);
    dom.window.close();
  });

  it('keeps selected folders when switching languages', () => {
    const dom = page();
    const d = dom.window.document;
    const summary = d.querySelector('.summary')!;
    for (const input of d.querySelectorAll<HTMLInputElement>('.folders input:checked')) input.click();
    expect(summary.textContent).toBe('Unsorted');
    const folders = d.querySelectorAll<HTMLInputElement>('.folders input');
    folders[0].click();
    folders[1].click();
    expect(summary.children).toHaveLength(2);
    d.querySelector<HTMLButtonElement>('button[lang="ja"]')!.click();
    expect(summary.textContent).toBe('旅行写真');
    dom.window.close();
  });

  it.each(['ja', 'en'])('loads the %s film and captions only on demand', lang => {
    const dom = page();
    const d = dom.window.document;
    const film = d.querySelector('video')!;
    const dialog = d.querySelector('dialog')!;
    dialog.showModal = vi.fn();
    film.play = vi.fn().mockResolvedValue(undefined);
    d.querySelector<HTMLButtonElement>('button[lang="' + lang + '"]')!.click();
    expect(film.hasAttribute('src')).toBe(false);
    d.querySelector<HTMLButtonElement>('#play')!.click();
    expect(dialog.showModal).toHaveBeenCalled();
    expect(film.src).toMatch('/assets/' + lang + '.mp4');
    expect(film.querySelector('track')?.srclang).toBe(lang);
    expect(film.querySelector('track')?.src).toMatch('/assets/' + lang + '.vtt');
    dom.window.close();
  });

  it('ships the films, captions, logo and backgrounds with the page', () => {
    const files = ['en.mp4', 'ja.mp4', 'en.vtt', 'ja.vtt', 'logo.svg', 'lake.jpg', 'pier.jpg', 'stars.jpg', 'sunset.jpg', 'coffee.jpg', 'city.jpg', 'jp-head.ttf', 'instrument.woff2'];
    for (const file of files) expect(statSync(resolve('site/assets', file)).size, file).toBeGreaterThan(0);
  });

  it('offers the film link after a playback error', () => {
    const dom = page();
    const d = dom.window.document;
    const film = d.querySelector('video')!;
    const dialog = d.querySelector('dialog')!;
    dialog.showModal = () => {
      dialog.open = true;
    };
    film.play = vi.fn().mockResolvedValue(undefined);
    d.querySelector<HTMLButtonElement>('#play')!.click();
    film.dispatchEvent(new dom.window.Event('error'));
    expect(d.getElementById('film-error')!.hidden).toBe(false);
    expect(d.querySelector<HTMLAnchorElement>('#film-error a')!.href).toBe(film.src);
    dom.window.close();
  });

  it('marks only the selected folder filter as active', () => {
    const dom = page();
    const d = dom.window.document;
    const choices = d.querySelectorAll<HTMLButtonElement>('.strip button');
    expect(choices).toHaveLength(4);
    choices[2].click();
    expect([...d.querySelectorAll('.strip [aria-pressed="true"]')]).toEqual([choices[2]]);
    dom.window.close();
  });

  it('sorts the selected post, advances and restores it on undo', () => {
    const dom = page();
    const d = dom.window.document;
    const cards = d.querySelectorAll<HTMLButtonElement>('.collection .post');
    cards[2].click();
    d.querySelector<HTMLButtonElement>('.destinations button')!.click();
    expect(cards[3].getAttribute('aria-pressed')).toBe('true');
    expect(cards[2].querySelector('.saved')!.textContent).toBe('Travel');
    d.querySelector<HTMLButtonElement>('.undo')!.click();
    expect(cards[2].getAttribute('aria-pressed')).toBe('true');
    expect(cards[2].querySelector('.saved')!.textContent).toBe('');
    dom.window.close();
  });

  it('shows a post in both selected folders and clears the demo on reset', () => {
    const dom = page();
    const d = dom.window.document;
    const inputs = d.querySelectorAll<HTMLInputElement>('.folders input');
    const filters = d.querySelectorAll<HTMLButtonElement>('.strip button');
    inputs[0].click();
    inputs[1].click();
    for (const i of [1, 2]) {
      filters[i].click();
      expect(d.querySelectorAll('.post:not([hidden])')).toHaveLength(1);
    }
    filters[3].click();
    expect(d.querySelector<HTMLButtonElement>('.destinations button')!.disabled).toBe(true);
    d.querySelector<HTMLButtonElement>('#reset')!.click();
    expect(d.querySelectorAll('.post:not([hidden])')).toHaveLength(6);
    expect(d.querySelector('.summary')!.textContent).toBe('Unsorted');
    dom.window.close();
  });

  it('finds a sample by the handle shown on the card', () => {
    const dom = page();
    const d = dom.window.document;
    const query = d.querySelector<HTMLInputElement>('#query')!;
    query.value = '@sample_surf';
    query.dispatchEvent(new dom.window.Event('input'));
    const matches = d.querySelectorAll('.post:not([hidden])');
    expect(matches).toHaveLength(1);
    expect(matches[0].textContent).toContain(query.value);
    dom.window.close();
  });

  it('removes archived posts from all folders and restores them to Unsorted', () => {
    const dom = page();
    const d = dom.window.document;
    const click = (selector: string) => d.querySelector<HTMLButtonElement>(selector)!.click();
    const visible = () => [...d.querySelectorAll('.post:not([hidden])')];
    const post = d.querySelector('.post[aria-pressed="true"]')!;
    click('.folders input');
    click('#archive-action');
    expect(visible()).not.toContain(post);
    expect(d.querySelectorAll('.strip small')[1].textContent).toBe('0');
    click('#archived');
    expect(visible()).toEqual([post]);
    click('#archive-action');
    expect(d.querySelector('#unsorted')!.getAttribute('aria-pressed')).toBe('true');
    expect(visible()).toContain(post);
    expect(post.querySelector('.saved')!.textContent).toBe('');
    dom.window.close();
  });

  it('offers separate local and Tailscale setup instructions', () => {
    const dom = page();
    const clients = [...dom.window.document.querySelectorAll('#connect details')];
    const client = (name: string) => clients.find(el => el.querySelector('summary')?.textContent === name)!;
    const config = JSON.parse(client('Antigravity').querySelector('.command code')!.textContent!);
    expect(config.mcpServers.postshelf).toEqual({ command: 'npx', args: ['-y', 'postshelf-mcp', 'stdio'] });
    expect(client('Muse').textContent).toMatch(/Tailscale.*Streamable HTTP.*Authorization: Bearer/s);
    dom.window.close();
  });

  it('copies the selected MCP setup command without any labels', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    const dom = page(w => Object.defineProperty(w.navigator, 'clipboard', { value: { writeText } }));
    const commands = dom.window.document.querySelectorAll<HTMLButtonElement>('#connect .command');
    expect(commands).toHaveLength(4);
    for (const button of commands) {
      button.click();
      await settle();
      expect(writeText).toHaveBeenLastCalledWith(button.querySelector('code')!.textContent);
    }
    dom.window.close();
  });

  it('uses number keys only in the sorting demo', () => {
    const dom = page();
    const d = dom.window.document;
    const press = () => new dom.window.KeyboardEvent('keydown', { key: '2', bubbles: true });
    d.body.dispatchEvent(press());
    expect(d.querySelector('.saved')!.textContent).toBe('');
    d.querySelector('.post')!.dispatchEvent(press());
    expect(d.querySelector('.saved')!.textContent).toBe('Photos');
    dom.window.close();
  });

  it('uses the native share dialog when available, without copying', async () => {
    const share = vi.fn().mockResolvedValue(undefined), writeText = vi.fn();
    const dom = page(w => {
      Object.defineProperty(w.navigator, 'share', { value: share });
      Object.defineProperty(w.navigator, 'clipboard', { value: { writeText } });
    });
    const button = dom.window.document.querySelector<HTMLButtonElement>('#share')!;
    expect(button.hidden).toBe(false);
    button.click();
    await settle();
    expect(share).toHaveBeenCalledWith({ url: dom.window.location.href });
    expect(writeText).not.toHaveBeenCalled();
    dom.window.close();
  });

  it.each(['#share', '#copy'])('copies the correct address with %s', async selector => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    const dom = page(w => Object.defineProperty(w.navigator, 'clipboard', { value: { writeText } }));
    const d = dom.window.document;
    d.querySelector<HTMLButtonElement>(selector)!.click();
    await settle();
    expect(writeText).toHaveBeenCalledWith(selector === '#share' ? dom.window.location.href : 'chrome://extensions');
    expect(d.querySelector(selector + '-result')?.textContent).toMatch(/copied/i);
    dom.window.close();
  });

  it.each(['#share', '#copy'])('offers manual copying when %s fails', async selector => {
    const writeText = vi.fn().mockRejectedValue(new Error('denied'));
    const dom = page(w => Object.defineProperty(w.navigator, 'clipboard', { value: { writeText } }));
    const d = dom.window.document;
    d.querySelector<HTMLButtonElement>(selector)!.click();
    await settle();
    expect(d.querySelector(selector + '-result')?.textContent).toMatch(/copy/i);
    dom.window.close();
  });
});
