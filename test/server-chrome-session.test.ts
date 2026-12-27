import { afterEach, expect, it, vi } from 'vitest';
import { connection, disconnect, pair } from '../server/chrome/session';

const device = { account: 'sample', token: 'a'.repeat(43), serverId: 'local', epoch: 'one' };
const counts = { api: 1, serverId: 'local', epoch: 'one', handle: 'sample_a', posts: 1, folders: 1, archived: 0 };

function browser(registered = false) {
  const permissions = {
    request: vi.fn(async () => true),
    contains: vi.fn(async () => true),
    remove: vi.fn(async () => true),
  };
  const session = {
    get: vi.fn(async () => registered ? { device } : {}),
    set: vi.fn(),
    remove: vi.fn(),
  };
  const fetch = vi.fn<typeof globalThis.fetch>();
  vi.stubGlobal('chrome', { permissions, storage: { session } });
  vi.stubGlobal('navigator', { locks: { request: (_: string, run: () => Promise<void>) => run() } });
  vi.stubGlobal('fetch', fetch);
  return { permissions, session, fetch };
}

afterEach(() => {
  vi.unstubAllGlobals();
});

it('登録を拒否されたら接続権限を解除し、端末情報を保存しない', async () => {
  const { permissions, session, fetch } = browser();
  fetch.mockResolvedValueOnce(new Response(null, { status: 403 }));
  await expect(pair('sample', device.account, 'code')).rejects.toThrow('403');
  expect(permissions.remove).toHaveBeenCalledWith({ origins: ['http://127.0.0.1/*'] });
  expect(session.set).not.toHaveBeenCalled();
});

it('既存の登録と競合したらその接続権限を維持する', async () => {
  const { permissions, fetch } = browser(true);
  await expect(pair('sample', device.account, 'code')).rejects.toThrow('409');
  expect(permissions.remove).not.toHaveBeenCalled();
  expect(fetch).not.toHaveBeenCalled();
});

it.each([null, { version: 2, operations: ['create'] }, { version: 1, operations: ['future'] }])(
  '書き込み非対応なら件数の取得だけで止める %j', async writes => {
    const { fetch } = browser(true);
    fetch.mockResolvedValueOnce(Response.json({ ...counts, writes }));
    await expect(connection(device).write('create', { name: 'sample' })).rejects.toThrow('409');
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(String(fetch.mock.calls[0][0])).toContain('/library');
    expect(JSON.parse(String(fetch.mock.calls[0][1]?.body))).toEqual({ account: device.account, totals: true });
  },
);

it('応答を失ったときは同じ操作 ID で一度だけ再送する', async () => {
  const { fetch } = browser(true);
  fetch.mockResolvedValueOnce(Response.json(counts));
  fetch.mockRejectedValueOnce(new TypeError()).mockResolvedValueOnce(Response.json({}));
  await connection(device).write('create', { name: 'sample' });
  expect(fetch).toHaveBeenCalledTimes(3);
  const body = fetch.mock.calls[1][1]?.body;
  expect(JSON.parse(String(body))).not.toHaveProperty('writeApi');
  expect(JSON.parse(String(body)).operation).toBeTruthy();
  expect(fetch.mock.calls[2][1]?.body).toBe(body);
});

it('解除時に資格情報と接続権限を破棄する', async () => {
  const { permissions, session } = browser(true);
  await disconnect();
  expect(session.remove).toHaveBeenCalledWith('device');
  expect(permissions.remove).toHaveBeenCalledOnce();
});
