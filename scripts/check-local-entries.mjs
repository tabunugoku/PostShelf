// 候補 ZIP と同じバンドルを画面ごとに新しい DOM で動かす。既定設定では外部通信も許可要求もない。
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { JSDOM } from 'jsdom';
import { IDBFactory } from 'fake-indexeddb';

const read = name => readFileSync('reports/server-beta/' + name, 'utf8');
const manifest = JSON.parse(read('manifest.json'));
const messages = JSON.parse(read('_locales/ja/messages.json'));
const base = 'chrome-extension://' + 'a'.repeat(32) + '/';

const previous = JSON.parse(readFileSync('test/fixtures/parity-update.json', 'utf8')).local;

async function check(page, serverMode, existing = false, failSettings = false) {
  const overlay = page === 'overlay.html';
  const content = page === 'content';
  const html = content ? '<main></main>' : read(page.split(/[?#]/)[0]);
  const { window } = new JSDOM(html, {
    url: content ? 'https://x.com/home' : base + page,
    runScripts: 'outside-only',
    pretendToBeVisual: true,
  });
  const observers = [];
  window.MutationObserver = class extends window.MutationObserver {
    constructor(callback) {
      super(callback);
      observers.push(this);
    }
  };
  try {
    const calls = [];
    const blocked = kind => async () => {
      calls.push(kind);
      throw new Error(kind);
    };
    const event = { addListener() {}, removeListener() {} };
    let listening = false;
    const data = existing ? structuredClone(previous) : {};
    if (serverMode) data.serverMode = serverMode;
    let rejected = false;
    const storage = {
      get: async key => {
        if (failSettings && Array.isArray(key) && key.includes('settings')) {
          rejected = true;
          throw new Error('SETTINGS_UNAVAILABLE');
        }
        if (key == null) return structuredClone(data);
        const keys = typeof key === 'string' ? [key] : Array.isArray(key) ? key : Object.keys(key);
        return Object.fromEntries(keys.filter(k => k in data).map(k => [k, structuredClone(data[k])]));
      },
      getKeys: async () => Object.keys(data), set: async () => {}, remove: async () => {}, onChanged: event,
    };
    Object.assign(window, { TextEncoder, TextDecoder, structuredClone });
    window.chrome = {
      storage: { local: storage, session: { ...storage, get: async () => ({}) }, onChanged: event },
      runtime: {
        id: 'a'.repeat(32), getManifest: () => manifest, getURL: path => base + path,
        onMessage: { addListener() { listening = true; }, removeListener() {} },
        sendMessage: async message => message.type === 'overlayGrant', connectNative: blocked('native'),
      },
      i18n: { getMessage: key => messages[key]?.message ?? '', getUILanguage: () => 'ja' },
      permissions: { getAll: async () => ({ origins: [] }), request: blocked('permissions'), contains: async () => false },
      windows: { getCurrent: async () => ({ id: 1 }) },
      tabs: { query: async () => [], onActivated: event, onUpdated: event },
    };
    window.navigator.locks = { request: async (_, action) => action() };
    window.indexedDB = new IDBFactory();
    window.fetch = async url => {
      const path = String(url);
      if (path.startsWith(base + '_locales/')) return Response.json(messages);
      return blocked(path)();
    };
    for (const name of ['XMLHttpRequest', 'WebSocket']) {
      window[name] = class {
        constructor() {
          calls.push(name);
        }
      };
    }
    window.navigator.sendBeacon = () => calls.push('sendBeacon');
    window.addEventListener('unhandledrejection', e => calls.push(String(e.reason)));
    window.matchMedia = () => ({ ...event, matches: false, addEventListener() {}, removeEventListener() {} });
    window.addEventListener('error', e => calls.push(e.message));
    const file = content ? manifest.content_scripts[0].js[0] : window.document.querySelector('script').getAttribute('src');
    if (overlay) window.parent = {};
    window.eval(read(file));
    const replies = [];
    if (overlay) {
      const message = new window.Event('message');
      window.dispatchEvent(Object.assign(message, {
        source: window.parent, origin: 'https://x.com', data: { type: 'overlayGrant', key: 'test' },
        ports: [{ postMessage: value => replies.push(value) }],
      }));
    }
    const ready = () => {
      if (overlay && serverMode === 'pending') return replies.includes('close');
      if (content) return serverMode === 'pending' || listening;
      if (page === 'manager.html#settings') return !!window.document.querySelector('select[name=language]');
      if (existing && page === 'manager.html') return window.document.body.textContent.includes(previous.folders[0].name);
      return !!window.document.body.textContent.trim();
    };
    for (let i = 0; i < 100 && !ready(); i++) await new Promise(resolve => setTimeout(resolve, 20));
    assert.ok(ready(), page + ' did not start');
    // 初期描画に続く設定や一覧の反映が落ち着いてから DOM を破棄する。
    await new Promise(resolve => {
      const deadline = Date.now() + 3000;
      let timer;
      const settle = () => {
        if (Date.now() > deadline) return;
        clearTimeout(timer);
        timer = setTimeout(resolve, 200);
      };
      new window.MutationObserver(settle).observe(window.document.body, { childList: true, subtree: true });
      settle();
    });
    const doc = window.document;
    if (existing && page === 'manager.html') {
      assert.ok(doc.body.textContent.includes(previous.folders[0].name), '既存フォルダが表示されない');
    }
    if (page === 'manager.html#settings') {
      assert.ok(doc.querySelector('select[name=language]'));
      assert.ok(doc.body.textContent.includes(messages.serverEndpoint.message));
    }
    if (page === 'settings.html?registration') {
      assert.ok(doc.querySelector('.pair'));
      assert.equal(rejected, failSettings);
      assert.ok(doc.body.textContent.includes(messages.serverOperationsGuide.message));
      if (serverMode === 'pending') assert.ok(doc.querySelector('input[name=code]'));
      else assert.ok(doc.body.textContent.includes(messages.serverFreeze.message));
    }
    if (serverMode === 'pending') {
      if (content) assert.equal(listening, false);
      if (overlay) assert.equal(doc.body.textContent.trim(), '');
      if (['popup.html', 'sidepanel.html'].includes(page)) {
        assert.ok(doc.querySelector('a[href="settings.html?registration"][target="_blank"]'));
      }
    } else if (serverMode && !content) {
      assert.ok(doc.querySelector('a[href="settings.html"][target="_blank"]'));
      assert.equal(doc.querySelector('.app'), null);
    }
    assert.deepEqual(calls, [], page);
    console.log('OK', page);
  } finally {
    for (const observer of observers) observer.disconnect();
    window.close();
  }
}

await check('settings.html?registration', 'pending', false, true);
const surfaces = ['popup.html', 'sidepanel.html', 'overlay.html', 'content'];
for (const page of [...surfaces, 'manager.html', 'manager.html#settings', 'settings.html#device',
  'settings.html?registration']) {
  await check(page);
  await check(page, undefined, true);
}
for (const page of [...surfaces, 'settings.html?registration']) await check(page, 'pending');
for (const page of [...surfaces, 'manager.html']) {
  await check(page, { serverId: 'test', epoch: 'one', endpoint: 'http://127.0.0.1:17323' });
}
