// 版: v97
import { IDBFactory } from 'fake-indexeddb';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const endpoint = 'https://sample.demo.ts.net';
const identity = { serverId: 'sample', epoch: 'initial', endpoint };
const token = 'x'.repeat(43);
const fetch = vi.fn<typeof globalThis.fetch>();
const permissions = { contains: vi.fn(), request: vi.fn(), remove: vi.fn() };
const local = { get: vi.fn(), set: vi.fn() };
const session = { set: vi.fn(), remove: vi.fn() };

beforeEach(() => {
  vi.resetModules();
  vi.stubGlobal('indexedDB', new IDBFactory());
  vi.stubGlobal('__SERVER_ENDPOINT__', 'http://127.0.0.1:17323');
  vi.stubGlobal('navigator', { locks: { request: (_: string, run: () => Promise<void>) => run() } });
  vi.stubGlobal('chrome', { permissions, storage: { local, session } });
  vi.stubGlobal('fetch', fetch);
  permissions.contains.mockResolvedValue(true);
  permissions.request.mockResolvedValue(true);
  local.get.mockResolvedValue({ serverMode: 'pending' });
});

afterEach(() => {
  vi.resetAllMocks();
  vi.unstubAllGlobals();
});

async function register() {
  const api = await import('../server/chrome/session');
  fetch.mockResolvedValueOnce(Response.json({ token, expires: Date.now() + 60000 }));
  fetch.mockResolvedValueOnce(Response.json({ ...identity, api: 1 }));
  await api.pair('sample', 'account', 'code', endpoint + '/');
  return api;
}

it('登録時は選んだホストだけを要求し、再起動後にも同じ接続先を使う', async () => {
  await register();
  expect(permissions.request).toHaveBeenCalledWith({ origins: [endpoint + '/*'] });
  expect(local.set).not.toHaveBeenCalled();
  expect(JSON.stringify(session.set.mock.calls)).not.toContain(token);
  vi.resetModules();
  const api = await import('../server/chrome/session');
  local.get.mockResolvedValue({ serverMode: identity });
  const saved = await api.registrationForOptions();
  expect(saved).toMatchObject({ ...identity, token });
  fetch.mockResolvedValueOnce(Response.json({ ...identity, api: 1 }));
  await api.connection(saved!).list('', '', 0);
  expect(fetch.mock.calls.map(([url]) => url)).toEqual([
    endpoint + '/v1/pair', endpoint + '/v1/library', endpoint + '/v1/library',
  ]);
});

it.each([
  'http://sample.demo.ts.net', 'https://sample.demo.ts.net.evil.example', 'https://*.demo.ts.net',
  'https://user@sample.demo.ts.net', endpoint + ':444', endpoint + '/path', endpoint + '?query',
  'http://127.0.0.1:8080', 'http://localhost:17323',
])('許可対象外の %s には権限要求も送信もしない', async input => {
  const api = await import('../server/chrome/session');
  await expect(api.pair('sample', 'account', 'code', input)).rejects.toThrow();
  expect(permissions.request).not.toHaveBeenCalled();
  expect(fetch).not.toHaveBeenCalled();
});

it('保存先が確定していると別ホストに登録コードを送らない', async () => {
  local.get.mockResolvedValue({ serverMode: identity });
  const api = await import('../server/chrome/session');
  await expect(api.pair('sample', 'account', 'code', 'https://other.demo.ts.net')).rejects.toThrow('409');
  expect(fetch).not.toHaveBeenCalled();
});

it('登録を削除すると鍵と権限が消え、古い画面から書き込めない', async () => {
  const api = await register();
  const saved = await api.current();
  await api.disconnect();
  expect(await api.current()).toBeUndefined();
  expect(permissions.remove).toHaveBeenCalledWith({ origins: [endpoint + '/*'] });
  await expect(api.connection(saved!).write('save', {})).rejects.toThrow('401');
  expect(fetch).toHaveBeenCalledTimes(2);
});

it('期限切れのトークンを送らずオプションで権限を解除する', async () => {
  const api = await register();
  const saved = await api.current();
  const now = vi.spyOn(Date, 'now').mockReturnValue(saved!.expires!);
  try {
    await expect(api.connection(saved!).list('', '', 0)).rejects.toThrow('401');
    expect(await api.registrationForOptions()).toBeUndefined();
    expect(permissions.remove).toHaveBeenCalledOnce();
  } finally {
    now.mockRestore();
  }
  expect(await api.current()).toBeUndefined();
});

it('ホスト権限を失った端末は再登録できる状態にする', async () => {
  const api = await register();
  permissions.contains.mockResolvedValue(false);
  expect(await api.registrationForOptions()).toBeUndefined();
  expect(await api.current()).toBeUndefined();
});
