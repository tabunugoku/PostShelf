import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { IDBFactory } from 'fake-indexeddb';
import { saveRegistration } from '../server/chrome/registration';

const endpoint = 'http://127.0.0.1:17323';
const identity = { serverId: 'sample', epoch: 'initial', endpoint };
const device = { ...identity, account: 'sample_id', token: 'x'.repeat(43) };
const totals = { ...identity, handle: 'sample_a', posts: 1, archived: 0, folders: 1, api: 1 };
const fetch = vi.fn<typeof globalThis.fetch>();
const local = { get: vi.fn(), set: vi.fn(), remove: vi.fn() };

beforeEach(async () => {
  vi.stubGlobal('indexedDB', new IDBFactory());
  await saveRegistration({ ...device, expires: Date.now() + 60000 });
  vi.resetModules();
  vi.stubGlobal('__SERVER_ENDPOINT__', endpoint);
  vi.stubGlobal('navigator', { locks: { request: (_: string, run: () => Promise<void>) => run() } });
  vi.stubGlobal('chrome', {
    permissions: { getAll: async () => ({}), contains: async () => true, remove: vi.fn() },
    storage: { local, session: { set: vi.fn(), remove: vi.fn() } },
  });
  vi.stubGlobal('fetch', fetch);
  local.get.mockResolvedValue({ serverMode: 'pending' });
  fetch.mockImplementation(async () => Response.json(totals));
});

afterEach(() => {
  vi.resetAllMocks();
  vi.unstubAllGlobals();
});

const filters = { query: '', folder: '', offset: 0 };
const batch = {
  ...identity, account: device.account, api: 1, handle: 'sample_a', cursor: 1, key: null,
  posts: [], folders: [], removed: [], more: false, scopes: ['read', 'classify'],
};

async function replaceDevice(change: Partial<typeof device>) {
  await saveRegistration({ ...device, ...change, expires: Date.now() + 60000 });
}

it.each([{ token: 'y'.repeat(43) }, { account: 'sample_b' }, { epoch: 'second' }, { serverId: 'another' }])(
  '一覧の取得中に登録が変わったら応答を返さない（%#）', async change => {
    const api = await import('../server/chrome/session');
    local.get.mockResolvedValue({ serverMode: identity });
    fetch.mockImplementationOnce(async () => {
      await replaceDevice(change);
      return Response.json(batch);
    });
    await expect(api.connection(device).list('', '', 0)).rejects.toThrow('401');
  },
);

it('同じ保存先・同じ件数でも再登録前の確認結果で切り替えられない', async () => {
  const api = await import('../server/chrome/session');
  const shown = await api.totals();
  await replaceDevice({ token: 'y'.repeat(43) });
  await expect(api.choose(shown)).rejects.toThrow('401');
  expect(local.set).not.toHaveBeenCalled();
});

it('送信中に保存先が変わったら旧応答を成功として扱わない', async () => {
  const api = await import('../server/chrome/session');
  local.get.mockResolvedValue({ serverMode: identity });
  fetch.mockResolvedValueOnce(Response.json(totals));
  fetch.mockImplementationOnce(async () => {
    local.get.mockResolvedValue({ serverMode: 'pending' });
    return Response.json({});
  });
  await expect(api.connection(device).write('create', { name: '見本' })).rejects.toThrow('409');
  expect(fetch).toHaveBeenCalledTimes(2);
});

it('端末ロック待ちで登録が変わったら取得結果をキャッシュに書かない', async () => {
  const api = await import('../server/chrome/session');
  local.get.mockResolvedValue({ serverMode: identity });
  const client = api.connection(device);
  fetch.mockResolvedValueOnce(Response.json(batch));
  const locks = { request: async (name: string, run: () => Promise<void>) => {
    if (name === 'device' && fetch.mock.calls.length) await replaceDevice({ account: 'sample_b' });
    return run();
  } };
  vi.stubGlobal('navigator', { locks });
  await expect(client.sync(filters)).rejects.toThrow('401');
  expect(fetch).toHaveBeenCalledTimes(1);
  await replaceDevice({});
  fetch.mockClear();
  fetch.mockRejectedValueOnce(new TypeError('offline'));
  await expect(client.sync(filters)).rejects.toThrow('OFFLINE');
});

it.each([403, 500])('再登録後に届いた %i で旧キューの競合や失敗回数を変えない', async status => {
  const api = await import('../server/chrome/session');
  local.get.mockResolvedValue({ serverMode: identity });
  const client = api.connection(device);
  const add = { kind: 'create', operation: 'sample', input: { name: '見本' }, base: null } as const;
  fetch.mockResolvedValueOnce(Response.json(batch)).mockImplementationOnce(async () => {
    await replaceDevice({ token: 'y'.repeat(43) });
    return new Response(null, { status });
  });
  await expect(client.sync(filters, { add })).rejects.toThrow('401');
  await replaceDevice({});
  fetch.mockRejectedValueOnce(new TypeError('offline'));
  expect((await client.sync(filters)).pending).toEqual([add]);
});

it('照合中の端末は書き込みを送信できない', async () => {
  const { connection } = await import('../server/chrome/session');
  await expect(connection(device).write('create', { name: '見本' })).rejects.toThrow('409');
  expect(fetch).not.toHaveBeenCalled();
});

it('照合を終えた世代の識別子だけを永続保存する', async () => {
  const api = await import('../server/chrome/session');
  const shown = await api.totals();
  await api.choose(shown);
  expect(local.set).toHaveBeenCalledWith({ serverMode: identity });
  expect(fetch).toHaveBeenCalledTimes(2);
});

it.each([{ posts: 2 }, { epoch: 'next' }, { serverId: 'other' }])('確認画面を開いた後の変更を検出する %o', async change => {
  const api = await import('../server/chrome/session');
  const shown = await api.totals();
  fetch.mockResolvedValueOnce(Response.json({ ...totals, ...change }));
  await expect(api.choose(shown)).rejects.toThrow('409');
  expect(local.set).not.toHaveBeenCalled();
});

it('確定後の解除や古い画面からのキャンセルで旧コピーへ戻さない', async () => {
  const api = await import('../server/chrome/session');
  local.get.mockResolvedValue({ serverMode: identity });
  await api.disconnect();
  await expect(api.choose()).rejects.toThrow('409');
  expect(local.remove).not.toHaveBeenCalled();
});

it('通信断で読み取れなくても保存方式を変えない', async () => {
  const api = await import('../server/chrome/session');
  local.get.mockResolvedValue({ serverMode: identity });
  fetch.mockRejectedValueOnce(new TypeError('offline'));
  await expect(api.connection(device).list('', '', 0)).rejects.toThrow('offline');
  expect(local.set).not.toHaveBeenCalled();
  expect(local.remove).not.toHaveBeenCalled();
});

it('別アカウントだけに変更があっても移行元の記録が一致しない場合は切り替えない', async () => {
  const api = await import('../server/chrome/session');
  const shown = await api.totals();
  const state = {
    serverMode: 'pending', folders: [{ accountId: 'sample_a' }],
    'bm:sample_a:1': { accountId: 'sample_a', snapshot: { text: '元の本文', media: [] } },
    'bm:unknown:2': { accountId: 'unknown', snapshot: { text: '未設定', media: [] } },
  };
  local.get.mockResolvedValue(state);
  const { proof } = await api.comparison(shown);
  expect(proof).not.toBe('');
  await expect(api.choose(shown)).rejects.toThrow('409');
  state['bm:unknown:2'].snapshot.text = '移行後の変更';
  await expect(api.choose(shown, proof)).rejects.toThrow('409');
  expect(local.set).not.toHaveBeenCalled();
});
