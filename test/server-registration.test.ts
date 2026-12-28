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

async function register(scopes = ['read', 'classify']) {
  const api = await import('../server/chrome/session');
  fetch.mockResolvedValueOnce(Response.json({ token, expires: Date.now() + 60000 }));
  fetch.mockResolvedValueOnce(Response.json({ ...identity, api: 1, handle: 'sample', scopes }));
  await api.pair('sample', 'account', 'code', endpoint + '/');
  permissions.getAll.mockResolvedValue({ origins: [endpoint + '/*'] });
  return api;
}

it('画像転送を宣言しない旧サーバーへ画像を送らない', async () => {
  const api = await register();
  local.get.mockResolvedValue({ serverMode: identity });
  fetch.mockResolvedValueOnce(Response.json({
    ...identity, api: 1, handle: 'sample', posts: 1, archived: 0, folders: 0,
  }));
  const run = api.connection((await api.current())!).image({
    tweet: '100', generation: 'a', revision: 1, key: 'https://pbs.twimg.com/media/sample.jpg',
  }, new Blob(['sample']));
  await expect(run()).rejects.toThrow('409');
  expect(fetch.mock.calls.some(([url]) => String(url).endsWith('/images'))).toBe(false);
});

async function twoAccounts() {
  const api = await register();
  local.get.mockResolvedValue({ serverMode: identity });
  const first = (await api.current())!;
  fetch.mockResolvedValueOnce(Response.json({ token: 'b'.repeat(43), expires: Date.now() + 60000 }));
  fetch.mockResolvedValueOnce(Response.json({ ...identity, api: 1, handle: 'sample_b', scopes: ['read'] }));
  await api.pair('other', 'account_b', 'code', endpoint, undefined, first);
  const { choices } = await api.registrationOptions();
  expect(choices.map(choice => choice.account)).toEqual(['account', 'account_b']);
  expect(JSON.stringify(choices)).not.toContain(token);
  expect(await api.current()).toEqual(first);
  return { api, first, second: choices[1] };
}

it('A→B→A と選び直しても古い編集を拒否し、選択した登録の権限だけを使う', async () => {
  const { api, first, second } = await twoAccounts();
  fetch.mockResolvedValueOnce(Response.json({ ...identity, api: 1, handle: 'sample_b', scopes: ['read'] }));
  await api.selectRegistration(second.binding, first);
  vi.resetModules();
  const reopened = await import('../server/chrome/session');
  const next = (await reopened.current())!;
  expect(next.account).toBe('account_b');
  fetch.mockResolvedValueOnce(Response.json({ ...identity, api: 1, handle: 'sample_b', scopes: ['read'] }));
  expect((await reopened.connection(next).list('', '', 0)).scopes).toEqual(['read']);
  const request = fetch.mock.calls.at(-1)![1]!;
  expect(request.headers).toMatchObject({ Authorization: 'Bearer ' + 'b'.repeat(43) });
  expect(JSON.parse(String(request.body)).account).toBe('account_b');
  await expect(api.disconnect(first)).rejects.toThrow('409');
  fetch.mockResolvedValueOnce(Response.json({ ...identity, api: 1, handle: 'sample', scopes: ['read', 'classify'] }));
  await reopened.selectRegistration(api.registrationBinding(first), next);
  expect((await api.current())?.account).toBe('account');
  await expect(api.connection(first).write('create', { name: '見本' })).rejects.toThrow('401');
});

it('選択中の登録を解除しても他方に自動で切り替えず、最後の解除で権限を返す', async () => {
  const { api, first, second } = await twoAccounts();
  await api.disconnect(first);
  expect(await api.current()).toBeUndefined();
  expect((await api.registrationOptions()).choices).toEqual([second]);
  expect(permissions.remove).not.toHaveBeenCalled();
  fetch.mockResolvedValueOnce(Response.json({ ...identity, api: 1, handle: 'sample_b', scopes: ['read'] }));
  await api.selectRegistration(second.binding);
  await api.disconnect(await api.current());
  expect(await readRegistration()).toBeUndefined();
  expect(permissions.remove).toHaveBeenCalledWith({ origins: [endpoint + '/*'] });
});

it.each([{ epoch: 'next' }, { serverId: 'other' }, { handle: 'sample' }, { handle: 'unknown' }])(
  '追加先が異なるか対応を確認できなければ元の登録とホスト権限を保つ %o', async change => {
    const api = await register();
    local.get.mockResolvedValue({ serverMode: identity });
    const first = (await api.current())!;
    fetch.mockResolvedValueOnce(Response.json({ token: 'b'.repeat(43), expires: Date.now() + 60000 }));
    fetch.mockResolvedValueOnce(Response.json({ ...identity, api: 1, handle: 'sample_b', scopes: ['read'], ...change }));
    await expect(api.pair('other', 'account_b', 'code', endpoint, undefined, first)).rejects.toThrow('409');
    expect(await api.current()).toEqual(first);
    expect(permissions.remove).not.toHaveBeenCalled();
  },
);

it('失効・改名した登録を選択せず、解除しても選択中の登録は変えない', async () => {
  const { api, first, second } = await twoAccounts();
  fetch.mockResolvedValueOnce(new Response(null, { status: 401 }));
  await expect(api.selectRegistration(second.binding, first)).rejects.toThrow('401');
  fetch.mockResolvedValueOnce(Response.json({ ...identity, api: 1, handle: 'sample_renamed', scopes: ['read'] }));
  await expect(api.selectRegistration(second.binding, first)).rejects.toThrow('409');
  await api.forgetInactive(second.binding);
  expect(await api.current()).toEqual(first);
  expect((await api.registrationOptions()).choices).toHaveLength(1);
  expect(permissions.remove).not.toHaveBeenCalled();
});

it('旧形式の登録を別の登録と併用する前にハンドルを登録先で照合する', async () => {
  const api = await register();
  local.get.mockResolvedValue({ serverMode: identity });
  const legacy = { ...identity, account: 'account', token, expires: Date.now() + 60000 };
  await saveRegistration(legacy);
  fetch.mockResolvedValueOnce(Response.json({ ...identity, api: 1, handle: 'sample', scopes: ['read'] }));
  fetch.mockResolvedValueOnce(Response.json({ token: 'b'.repeat(43), expires: Date.now() + 60000 }));
  fetch.mockResolvedValueOnce(Response.json({ ...identity, api: 1, handle: 'sample_b', scopes: ['read'] }));
  await api.pair('other', 'account_b', 'code', endpoint, undefined, legacy);
  expect((await api.registrationOptions()).choices.map(choice => choice.handle)).toEqual(['sample', 'sample_b']);
});

it('破損して同じ固定 ID が重なった登録は選択せず、設定画面で解除できる', async () => {
  const api = await register();
  const device = await api.current();
  await saveRegistration({ version: 2, selected: 'account', devices: [device, device] });
  expect(await api.current()).toBeUndefined();
  expect((await api.registrationOptions()).choices).toEqual([]);
  expect(await readRegistration()).toBeUndefined();
});

it('復活の再競合で通信層が最新の削除版を未送信一覧に渡す', async () => {
  const scopes = ['read', 'save'];
  const api = await register(scopes);
  local.get.mockResolvedValue({ serverMode: identity });
  const client = api.connection((await api.current())!);
  const filters = { query: '', folder: '', offset: 0 };
  const page = () => Response.json({
    ...identity, api: 1, handle: 'sample', account: 'account', scopes,
    cursor: 9, key: null, more: false, posts: [], folders: [], removed: [],
  });
  fetch.mockResolvedValueOnce(page());
  await client.sync(filters);
  fetch.mockResolvedValueOnce(page())
    .mockResolvedValueOnce(Response.json({ deletion: 9 }, { status: 409 }))
    .mockResolvedValueOnce(page());
  const add = {
    kind: 'restore', operation: crypto.randomUUID(), base: 4,
    input: { tweetId: '100', handle: 'sample', snapshot: { text: '見本' } },
  } as const;
  const result = await client.sync(filters, { add });
  expect(result.pending).toEqual([{ ...add, conflict: true, deletion: 9 }]);
});

it('読み取り専用で再登録した直後のオフライン表示や未送信操作に以前の分類権限を使わない', async () => {
  const api = await register();
  local.get.mockResolvedValue({ serverMode: identity });
  const first = (await api.current())!;
  const filters = { query: '', folder: '', offset: 0 };
  fetch.mockResolvedValueOnce(Response.json({
    ...identity, api: 1, handle: 'sample', account: 'account', scopes: ['read', 'classify'],
    cursor: 1, key: null, more: false, posts: [], folders: [], removed: [],
  }));
  await api.connection(first).sync(filters);
  await api.disconnect(first);
  fetch.mockResolvedValueOnce(Response.json({ token: 'y'.repeat(43), expires: Date.now() + 60000 }));
  fetch.mockResolvedValueOnce(Response.json({ ...identity, api: 1, handle: 'sample', scopes: ['read'] }));
  await api.pair('sample', 'account', 'code', endpoint);
  const client = api.connection((await api.current())!);
  fetch.mockRejectedValue(new TypeError('offline'));
  const add = { kind: 'create', operation: 'example', base: null, input: { name: '見本' } } as const;
  await expect(client.sync(filters, { add })).rejects.toThrow('403');
  const replica = await client.sync(filters);
  expect(replica.offline).toBe(true);
  expect(replica.page.scopes).toEqual(['read']);
  expect(replica.pending).toEqual([]);
});

it('選択中の登録が失効しても別の登録は解除しない', async () => {
  const { api, first, second } = await twoAccounts();
  fetch.mockResolvedValueOnce(new Response(null, { status: 401 }));
  await expect(api.connection(first).sync({ query: '', folder: '', offset: 0 })).rejects.toThrow('401');
  expect(await api.current()).toBeUndefined();
  expect((await api.registrationOptions()).choices).toEqual([second]);
  expect(permissions.remove).not.toHaveBeenCalled();
});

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
  const saved = (await api.registrationOptions()).active;
  expect(saved).toMatchObject({ ...identity, token });
  fetch.mockResolvedValueOnce(Response.json({ ...identity, api: 1, handle: 'sample', scopes: ['read', 'classify'] }));
  await api.connection(saved!).list('', '', 0);
  expect(fetch.mock.calls.map(([url]) => url)).toEqual([
    endpoint + '/v1/pair', endpoint + '/v1/library', endpoint + '/v1/library',
  ]);
});

it.each([
  'https://sample.vpn.example', 'https://192.168.1.10',
  'http://100.64.0.1:17323', 'http://127.0.0.1:17324', 'https://100.64.0.1',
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
    expect((await api.registrationOptions()).active).toBeUndefined();
    expect(permissions.remove).toHaveBeenCalledOnce();
  } finally {
    now.mockRestore();
  }
  expect(await api.current()).toBeUndefined();
});

it('ホスト権限を失った端末は再登録できる状態にする', async () => {
  const api = await register();
  permissions.contains.mockResolvedValue(false);
  expect((await api.registrationOptions()).active).toBeUndefined();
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
  expect((await api.registrationOptions()).active).toBeUndefined();
  expect(session.remove).toHaveBeenCalledWith('device');
  expect(permissions.remove).toHaveBeenCalledWith({ origins });
});

it('復号できないレコードも解除時に残さない', async () => {
  const api = await register();
  const decrypt = vi.spyOn(crypto.subtle, 'decrypt').mockRejectedValue(new Error('invalid'));
  try {
    expect((await api.registrationOptions()).active).toBeUndefined();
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
    expect((await api.registrationOptions()).active).toBeUndefined();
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
  fetch.mockResolvedValueOnce(Response.json({ ...identity, api: 1, handle: 'sample', scopes: ['read', 'classify'] }));
  await api.pair('sample', 'account', 'code', endpoint);
  expect((await api.registrationOptions()).active).toMatchObject({ expires });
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
  expect((await api.registrationOptions()).active).toBeUndefined();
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
  let options: ReturnType<typeof api.registrationOptions> | undefined;
  permissions.request.mockImplementation(async () => {
    permissions.getAll.mockResolvedValue({ origins: [endpoint + '/*'] });
    options = api.registrationOptions();
    return true;
  });
  await register();
  expect(await options).toMatchObject({ active: { endpoint } });
  expect(permissions.remove).not.toHaveBeenCalled();
});
