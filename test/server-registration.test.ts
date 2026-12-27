// 版: v97
import { clearRegistration, readRegistration, saveRegistration } from '../server/chrome/registration';
import { IDBFactory } from 'fake-indexeddb';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const endpoint = 'https://sample.demo.ts.net';
const identity = { serverId: 'sample', epoch: 'initial', endpoint };
const token = 'x'.repeat(43);
const fetch = vi.fn<typeof globalThis.fetch>();
const permissions = { getAll: vi.fn(), contains: vi.fn(), request: vi.fn(), remove: vi.fn() };
const local = { get: vi.fn(), set: vi.fn() };
const session = { set: vi.fn(), remove: vi.fn() };

beforeEach(() => {
  vi.resetModules();
  vi.stubGlobal('indexedDB', new IDBFactory());
  vi.stubGlobal('__SERVER_ENDPOINT__', 'http://127.0.0.1:17323');
  vi.stubGlobal('navigator', { locks: { request: (_: string, run: () => Promise<void>) => run() } });
  vi.stubGlobal('chrome', { permissions, storage: { local, session } });
  vi.stubGlobal('fetch', fetch);
  permissions.getAll.mockResolvedValue({ origins: [] });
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
  permissions.getAll.mockResolvedValue({ origins: [endpoint + '/*'] });
  return api;
}

it('同じ接続先へ再登録しても以前の取り込みと接続を再利用しない', async () => {
  const api = await register();
  const first = (await api.current())!;
  const binding = api.registrationBinding(first);
  expect(binding).not.toContain(token);
  expect(api.registrationBinding((await api.current())!)).toBe(binding);
  await api.disconnect(first);
  await register();
  expect(api.registrationBinding((await api.current())!)).not.toBe(binding);
  local.get.mockResolvedValue({ serverMode: identity });
  await expect(api.connection(first).list('', '', 0)).rejects.toThrow('401');
});

it('権限を確認している間に解除された端末からは送信しない', async () => {
  const api = await register();
  const client = api.connection((await api.current())!);
  local.get.mockResolvedValue({ serverMode: identity });
  permissions.contains.mockImplementationOnce(async () => {
    await clearRegistration();
    return true;
  });
  fetch.mockClear();
  await expect(client.write('create', { name: '見本' })).rejects.toThrow('401');
  expect(fetch).not.toHaveBeenCalled();
});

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
  expect(permissions.request).not.toHaveBeenCalled();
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

it('許可ダイアログ中に保存先が確定したら登録を中止して権限を返す', async () => {
  const api = await import('../server/chrome/session');
  permissions.request.mockImplementation(async () => {
    local.get.mockResolvedValue({ serverMode: { ...identity, endpoint: 'https://other.demo.ts.net' } });
    return true;
  });
  await expect(api.pair('sample', 'account', 'code', endpoint)).rejects.toThrow('409');
  expect(fetch).not.toHaveBeenCalled();
  expect(permissions.remove).toHaveBeenCalledWith({ origins: [endpoint + '/*'] });
});

it('登録情報がなくても旧版の一時登録とサーバー権限だけを消す', async () => {
  const api = await import('../server/chrome/session');
  const origins = ['http://127.0.0.1/*', endpoint + '/*', 'https://*.ts.net/*'];
  permissions.getAll.mockResolvedValue({
    origins: [...origins, 'https://x.com/*', 'https://twitter.com/*', 'https://pbs.twimg.com/*'],
  });
  expect(await api.registrationForOptions()).toBeUndefined();
  expect(session.remove).toHaveBeenCalledWith('device');
  expect(permissions.remove).toHaveBeenCalledWith({ origins });
});

it('復号できないレコードも解除時に残さない', async () => {
  const api = await register();
  const decrypt = vi.spyOn(crypto.subtle, 'decrypt').mockRejectedValue(new Error('invalid'));
  try {
    expect(await api.registrationForOptions()).toBeUndefined();
  } finally {
    decrypt.mockRestore();
  }
  expect(await readRegistration()).toBeUndefined();
  expect(permissions.remove).toHaveBeenCalledWith({ origins: [endpoint + '/*'] });
});

it.each([{ endpoint: 'https://example.com' }, { epoch: 2 }, { serverId: {} }, { token: '' }, { account: null }])(
  '保存済みの不正な登録 %o を破棄して再登録に戻す',
  async invalid => {
    const api = await register();
    await saveRegistration({ ...await api.current(), ...invalid });
    expect(await api.current()).toBeUndefined();
    expect(await api.registrationForOptions()).toBeUndefined();
    expect(await readRegistration()).toBeUndefined();
  },
);

it('期限切れ後の再登録に失敗しても古い鍵と暗号文を残さない', async () => {
  const api = await register();
  await saveRegistration({ ...await api.current(), expires: Date.now() - 1 });
  fetch.mockResolvedValueOnce(new Response(null, { status: 401 }));
  await expect(api.pair('sample', 'account', 'code', endpoint)).rejects.toThrow('401');
  expect(await readRegistration()).toBeUndefined();
});

it('90日を超える期限を受け取ったらトークンを使わない', async () => {
  const api = await import('../server/chrome/session');
  fetch.mockResolvedValueOnce(Response.json({ token, expires: Date.now() + 91 * 86400000 }));
  await expect(api.pair('sample', 'account', 'code', endpoint)).rejects.toThrow('401');
  expect(fetch).toHaveBeenCalledOnce();
});

it('サーバーの世代が文字列でなければ保存しない', async () => {
  const api = await import('../server/chrome/session');
  fetch.mockResolvedValueOnce(Response.json({ token, expires: Date.now() + 60000 }));
  fetch.mockResolvedValueOnce(Response.json({ ...identity, epoch: {}, api: 1 }));
  await expect(api.pair('sample', 'account', 'code', endpoint)).rejects.toThrow('409');
  expect(await readRegistration()).toBeUndefined();
});

it('古い設定画面から別タブの新しい登録を削除できない', async () => {
  const api = await register();
  const original = await api.current();
  await saveRegistration({ ...original, token: 'a'.repeat(43) });
  await expect(api.disconnect(original)).rejects.toThrow('409');
  expect(await api.current()).toMatchObject({ token: 'a'.repeat(43) });
});

it('ホストの時計が2分進んでも90日登録を保持し、発行された期限は延ばさない', async () => {
  const api = await import('../server/chrome/session');
  const expires = Date.now() + 90 * 86400000 + 120000;
  fetch.mockResolvedValueOnce(Response.json({ token, expires }));
  fetch.mockResolvedValueOnce(Response.json({ ...identity, api: 1 }));
  await api.pair('sample', 'account', 'code', endpoint);
  expect(await api.registrationForOptions()).toMatchObject({ expires });
});

it.each(['missing', 'corrupt'])('表示後に登録が壊れても解除できる %s', async state => {
  const api = await register();
  const expected = await api.current();
  if (state === 'missing') await clearRegistration();
  else await saveRegistration({ invalid: true });
  await api.disconnect(expected);
  expect(await readRegistration()).toBeUndefined();
  expect(permissions.remove).toHaveBeenCalledWith({ origins: [endpoint + '/*'] });
});

it('包括権限の削除後に個別権限が残っていなければ接続済みにしない', async () => {
  const api = await register();
  permissions.getAll.mockResolvedValue({ origins: ['https://*.ts.net/*'] });
  permissions.remove.mockImplementation(async () => {
    permissions.contains.mockResolvedValue(false);
    permissions.getAll.mockResolvedValue({ origins: [] });
    return true;
  });
  expect(await api.registrationForOptions()).toBeUndefined();
  expect(await api.current()).toBeUndefined();
});

it('再登録の成否が判明するまで登録変更を通知しない', async () => {
  const api = await register();
  await saveRegistration({ ...await api.current(), expires: 1 });
  session.set.mockClear();
  fetch.mockImplementationOnce(async () => {
    expect(session.set).not.toHaveBeenCalled();
    return new Response(null, { status: 401 });
  });
  await expect(api.pair('sample', 'account', 'code', endpoint)).rejects.toThrow('401');
  expect(session.set).toHaveBeenCalledOnce();
});

it('照合結果には応答の接続先を採用せず登録先を使う', async () => {
  const api = await register();
  fetch.mockResolvedValueOnce(Response.json({
    ...identity, endpoint: 'https://other.demo.ts.net', api: 1, handle: 'sample', posts: 0, folders: 0, archived: 0,
  }));
  expect((await api.totals()).endpoint).toBe(endpoint);
});

it('権限要求中に別タブで設定を開いても登録完了まで権限を消さない', async () => {
  const api = await import('../server/chrome/session');
  let queue = Promise.resolve();
  vi.stubGlobal('navigator', { locks: { request: (_: string, run: () => Promise<void>) => {
    const result = queue.then(run);
    queue = result.catch(() => {});
    return result;
  } } });
  let options: ReturnType<typeof api.registrationForOptions> | undefined;
  permissions.request.mockImplementation(async () => {
    permissions.getAll.mockResolvedValue({ origins: [endpoint + '/*'] });
    options = api.registrationForOptions();
    return true;
  });
  await register();
  expect(await options).toMatchObject({ endpoint });
  expect(permissions.remove).not.toHaveBeenCalled();
});
