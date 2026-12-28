import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { checkPermissions, checkServerManifest, checkServerNetwork } from '../scripts/checks.mjs';
import { makeZip } from '../scripts/lib.mjs';
import { checkArchives } from '../scripts/server-check.mjs';
import { BETA_VERSION } from '../server/src/version.mjs';

const local = JSON.parse(readFileSync('static/manifest.json', 'utf8'));
const candidate = {
  ...local, version: BETA_VERSION.split('-')[0], version_name: BETA_VERSION, options_page: 'settings.html',
  optional_host_permissions: [...local.optional_host_permissions, 'http://127.0.0.1/*', 'https://*.ts.net/*'],
  content_security_policy: {
    extension_pages: "script-src 'self'; object-src 'none'; form-action 'none'; " +
      "connect-src 'self' http://127.0.0.1:17323 https://*.ts.net https://pbs.twimg.com https://api.github.com",
  },
};

it('通常版と候補版の権限・固定 ID・入口・CSP を別々に検査する', () => {
  expect(checkPermissions(local)).toEqual([]);
  expect(checkPermissions(candidate)).not.toEqual([]);
  expect(checkServerManifest(candidate, BETA_VERSION)).toEqual([]);
  for (const diff of [
    { key: 'different' }, { version_name: 'other' }, { permissions: [...local.permissions, 'tabs'] },
    { host_permissions: [...local.host_permissions, 'http://127.0.0.1/*'] },
    { optional_host_permissions: [...candidate.optional_host_permissions, 'http://*/*'] },
    { optional_permissions: [] }, { externally_connectable: {} }, { options_page: 'pair.html' },
    { content_security_policy: { extension_pages: "script-src 'self'; connect-src *" } },
  ]) expect(checkServerManifest({ ...candidate, ...diff }, BETA_VERSION)).not.toEqual([]);
});

it('動的な要求の追加、ホストの一括許可、Cookie・転送の許可を拒否する', () => {
  const call = 'fetch(endpoint + "/v1/" + path, { redirect: "error", credentials: "omit" })';
  const request = 'chrome.permissions.request(permission)';
  const baseline = { entries: [call, request, 'chrome.permissions.request'], files: { 'pair.js': [0, 1, 2] } };
  const source = call + ';' + request;
  const check = (code: string) => checkServerNetwork('pair.js', code, baseline);
  expect(check(source)).toEqual([]);
  for (const altered of [
    source.replace('omit', 'include'), source.replace('error', 'follow'), source.replace('endpoint', 'other'),
    source.replace('(permission)', '({ origins: ["https://*.ts.net/*"] })'), source + ';fetch(dynamic)',
    source + ';const f = globalThis.fetch; f(url)', source + ';globalThis.fetch.call(null, url)',
    source + ';const obj = { fetch: fetch }', source + ';const ask = chrome.permissions.request; ask(opts)',
    source + ';new WebSocket(dynamic)', source + ';navigator.sendBeacon(dynamic)',
  ]) expect(check(altered)).not.toEqual([]);
});

it('両方の ZIP の内容とチェックサムを検査し、余分な資格情報やファイルの欠落を拒否する', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'postshelf-zip-'));
  try {
    const chrome = [{ name: 'manifest.json', data: Buffer.from('{}') }];
    const server = [{ name: 'server/cli.mjs', data: Buffer.from('export {}') }];
    const sums = [];
    for (const [kind, entries] of [['chrome', chrome], ['server', server]] as const) {
      const file = 'postshelf-' + kind + '-' + BETA_VERSION + '.zip';
      const bytes = await makeZip(entries);
      writeFileSync(join(dir, file), bytes);
      sums.push(createHash('sha256').update(bytes).digest('hex') + '  ' + file);
    }
    const sumFile = join(dir, 'SHA256SUMS.txt');
    writeFileSync(sumFile, sums.join('\n') + '\n');
    await checkArchives(dir, chrome, server);
    writeFileSync(sumFile, '');
    await expect(checkArchives(dir, chrome, server)).rejects.toThrow('INVALID_CHECKSUMS');
    const file = join(dir, 'postshelf-server-' + BETA_VERSION + '.zip');
    for (const entries of [[], [...server, { name: 'devices.sqlite', data: Buffer.from('sample') }]]) {
      writeFileSync(file, await makeZip(entries));
      await expect(checkArchives(dir, chrome, server)).rejects.toThrow('INVALID_ARCHIVE');
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
