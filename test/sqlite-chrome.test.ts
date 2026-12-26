import { request } from 'node:http';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, rmdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeEach, expect, it } from 'vitest';
import { temporaryDatabaseCleanup, withCleanup } from '../server/cleanup.mjs';
import { Devices } from '../server/src/devices';
import { listen } from '../server/src/listener';
import { SqliteLibrary } from '../server/src/sqlite';

const origin = 'chrome-extension://' + 'a'.repeat(32);
const snapshot = { author: '見本', handle: '@sample_post', text: '春のＡＢＣと桜', media: [] };
const input = {
  tweetId: '100', handle: 'sample_a',
  snapshot: { ...snapshot, quote: { author: '見本', handle: '@sample_quote', text: '花見' }, truncated: true },
};
const list = { account: 'a', query: '', folder: '', offset: 0 };
let library: SqliteLibrary;
let devices: Devices;
let db: DatabaseSync;
let endpoint: string;
let token: string;
let meta: { serverId: string; epoch: string };

async function post(path: string, data: unknown, credential = token, browser = true) {
  return fetch(endpoint + '/v1/' + path, {
    method: 'POST',
    headers: {
      ...(browser ? { Origin: origin } : {}),
      'Content-Type': 'application/json',
      Authorization: 'Bearer ' + credential,
    },
    body: JSON.stringify(data),
  });
}

async function register(scopes: string, agent = false) {
  const grant = devices.issue('sample', agent ? 'agent' : 'browser', 'a', scopes, endpoint, agent ? '-' : origin, 1);
  const fields = { name: 'sample', endpoint, account: 'a' };
  const response = await post('pair', fields, grant.code, !agent);
  expect(response.status).toBe(200);
  return { ...grant, token: (await response.json()).token as string };
}

function operation(kind: string, data: unknown, base: unknown = null) {
  return { ...meta, account: 'a', operation: randomUUID(), kind, input: data, base };
}

beforeEach(async ({ onTestFinished }) => {
  const dir = mkdtempSync(join(tmpdir(), 'postshelf-chrome-'));
  const file = join(dir, 'library.sqlite');
  library = new SqliteLibrary(file);
  db = new DatabaseSync(file);
  db.exec(`INSERT INTO accounts VALUES ('a'), ('b');
    INSERT INTO account_links VALUES ('a','sample_a'), ('b','sample_b')`);
  devices = new Devices(':memory:', db);
  const server = await listen(devices, 0, undefined, library);
  onTestFinished(async () => {
    server.close();
    await once(server, 'close');
    await withCleanup(() => devices.close(), () => db.close(), () => library.close(),
      ...temporaryDatabaseCleanup(file), () => rmdirSync(dir));
  });
  const addr = server.address();
  if (!addr || typeof addr === 'string') throw new Error('NO_PORT');
  endpoint = 'http://127.0.0.1:' + addr.port;
  token = (await register('read,save,classify')).token;
  const { serverId, epoch, api } = await (await post('library', list)).json();
  expect(api).toBe(1);
  meta = { serverId, epoch };
});

it('新規保存は再送しても一度だけ確定し、別アカウントの同じ ID を検索結果に混ぜない', async () => {
  await library.account('b').save({
    tweetId: '100', folderIds: [], snapshot: { ...snapshot, url: 'https://x.com/sample_post/status/100' },
  });
  const request = operation('save', input);
  expect((await post('operations', request)).status).toBe(200);
  expect((await post('operations', request)).status).toBe(200);
  expect((await post('operations', { ...request, input: { ...input, tweetId: '101' } })).status).toBe(409);
  expect((await post('operations', operation('save', input))).status).toBe(409);
  const result = await (await post('library', { ...list, query: 'abc 桜', folder: 'inbox' })).json();
  expect(result.posts).toHaveLength(1);
  expect(result.posts[0]).toMatchObject({ accountId: 'a', folderIds: ['inbox'], version: { revision: 1 } });
  expect((await (await post('library', { ...list, query: '海' })).json()).posts).toEqual([]);
});

it('分類は本文と祖先を保ち、古い版・別フォルダへの操作を取り消す', async () => {
  const create = async (name: string, parentId: string | null) => {
    const response = await post('operations', operation('create', { name, parentId }));
    expect(response.status).toBe(200);
    return (await response.json()).id;
  };
  const parent = await create('春', null);
  const child = await create('桜', parent);
  const other = await library.account('b').createFolder({ name: '他' });
  await post('operations', operation('save', input));
  const base = library.version('a', '100');
  const classify = (ids: string[]) => operation('classify', { tweetId: '100', folderIds: ids }, base);
  expect((await post('operations', classify([other.id]))).status).toBe(400);
  const request = classify([child]);
  expect((await post('operations', request)).status).toBe(200);
  expect((await post('operations', request)).status).toBe(200);
  expect((await post('operations', classify([]))).status).toBe(409);
  const result = await (await post('library', { ...list, folder: parent })).json();
  expect(result.posts[0].folderIds.sort()).toEqual([parent, child].sort());
  expect(result.posts[0].snapshot).toMatchObject(input.snapshot);
  const quotes = await (await post('library', { ...list, query: '花見' })).json();
  expect(quotes.posts).toHaveLength(1);
});

it('権限と対象を端末側の申告に任せず、未許可の操作は記録を変更しない', async () => {
  const read = await register('read');
  const classify = await register('read,classify');
  const agent = await register('read,classify', true);
  const request = operation('save', input);
  expect((await post('library', { ...list, account: 'b' })).status).toBe(403);
  expect((await post('library', list, agent.token, false)).status).toBe(401);
  expect((await post('operations', request, classify.token)).status).toBe(403);
  expect((await post('operations', operation('create', { name: '春', parentId: null }), read.token)).status).toBe(403);
  expect((await post('operations', { ...request, account: 'b' })).status).toBe(403);
  expect((await post('operations', { ...request, epoch: 'other' })).status).toBe(409);
  expect((await post('operations', operation('save', { ...input, handle: 'sample_b' }))).status).toBe(403);
  devices.revoke(read.id);
  expect((await post('library', list, read.token)).status).toBe(401);
  expect(library.changes('a', 0)).toEqual([]);
  expect(library.changes('b', 0)).toEqual([]);
});

it('過大な本文や任意の URL を拒否し、画面の文字列を監査ログに含めない', async () => {
  for (const data of [{ text: 'x'.repeat(50001) }, { media: ['https://example.invalid/'] }, { url: 'file:///a' }]) {
    const request = operation('save', { ...input, snapshot: { ...snapshot, ...data } });
    expect((await post('operations', request)).status).toBe(400);
  }
  expect((await post('library', { ...list, query: 'x'.repeat(262144) })).status).toBe(413);
  await post('operations', operation('save', input));
  expect(JSON.stringify(devices.audit())).not.toContain(snapshot.text);
});

it('保存日時が同じでもページの重複を避け、アーカイブを除外する', async () => {
  for (let i = 1; i <= 27; i++) {
    await library.account('a').save({
      tweetId: String(i), folderIds: [], snapshot: { ...snapshot, url: 'https://x.com/sample_post/status/' + i },
    });
  }
  db.exec(`UPDATE posts SET data = json_set(data, '$.savedAt', 1);
    UPDATE posts SET data = json_set(data, '$.archived', json('true')) WHERE tweet = '27';
    DELETE FROM memberships WHERE tweet = '27'`);
  const first = await (await post('library', list)).json();
  const second = await (await post('library', { ...list, offset: 25 })).json();
  expect(first.posts).toHaveLength(25);
  expect(first.more).toBe(true);
  expect(first.posts[0].tweetId).toBe('26');
  expect(second.posts.map((p: { tweetId: string }) => p.tweetId)).toEqual(['1']);
  expect(second.more).toBe(false);
});

it('Origin・サーバー ID・ハンドルが異なる場合は拒否する', async () => {
  const response = await fetch(endpoint + '/v1/library', {
    method: 'POST',
    headers: {
      Origin: 'chrome-extension://' + 'b'.repeat(32),
      Authorization: 'Bearer ' + token,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(list),
  });
  expect(response.status).toBe(401);
  const request = operation('save', input);
  expect((await post('operations', { ...request, serverId: 'other' })).status).toBe(409);
  db.exec("UPDATE account_links SET handle = 'renamed' WHERE account = 'a'");
  expect((await post('operations', request)).status).toBe(401);
  expect((await post('library', list)).status).toBe(401);
  expect(library.changes('a', 0)).toEqual([]);
  expect(() => devices.issue('sample', 'agent', 'a', 'read,save', endpoint, '-', 1)).toThrow('INVALID_GRANT');
});

it('アーカイブしたポストは現在の版を指定しても分類できない', async () => {
  await post('operations', operation('save', input));
  db.exec(`UPDATE posts SET data = json_set(data, '$.archived', json('true'));
    DELETE FROM memberships`);
  const base = library.version('a', '100');
  const request = operation('classify', { tweetId: '100', folderIds: [] }, base);
  expect((await post('operations', request)).status).toBe(409);
  expect(library.version('a', '100')).toEqual(base);
  expect((await library.account('a').get('100'))?.archived).toBe(true);
});

it('移行の件数は登録したアカウントに限定し、本文を返さない', async () => {
  const response = await post('library', { account: 'a', totals: true });
  expect(response.status).toBe(200);
  const counts = await response.json();
  expect(counts).toMatchObject({ handle: 'sample_a', posts: 0, archived: 0, folders: 0 });
  expect(Object.keys(counts).sort()).toEqual(['api', 'archived', 'epoch', 'folders', 'handle', 'posts', 'serverId']);
  expect((await post('library', { account: 'b', totals: true })).status).toBe(403);
});

function rpc(credential: string, method: string, params: unknown = {}, browser = false) {
  return fetch(endpoint + '/mcp', {
    method: 'POST',
    headers: {
      ...(browser ? { Origin: origin } : {}),
      Authorization: 'Bearer ' + credential,
      'MCP-Protocol-Version': '2025-11-25',
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  });
}

async function call(credential: string, name: string, args: unknown = {}) {
  const response = await rpc(credential, 'tools/call', { name, arguments: args });
  expect(response.status).toBe(200);
  return response.json();
}

it('MCP はブラウザ・Origin 付き・失効済み・復元前の資格情報を拒否する', async () => {
  const agent = await register('read', true);
  expect((await rpc(token, 'tools/list')).status).toBe(401);
  expect((await rpc(agent.token, 'tools/list', {}, true)).status).toBe(403);
  expect((await rpc(agent.token, 'tools/list')).status).toBe(200);
  devices.revoke(agent.id);
  expect((await rpc(agent.token, 'tools/list')).status).toBe(401);
  const next = await register('read', true);
  db.exec("UPDATE metadata SET epoch = 'restored'");
  expect((await rpc(next.token, 'ping')).status).toBe(401);
});

it('MCP の一覧と実行を同じ権限に絞り、別アカウントの本文や画像を返さない', async () => {
  const agent = await register('read', true);
  await library.account('b').save({
    tweetId: '100', folderIds: [], snapshot: { ...snapshot, url: 'https://x.com/sample_post/status/100' },
  });
  const result = await (await rpc(agent.token, 'tools/list')).json();
  expect(result.result.tools.map((tool: { name: string }) => tool.name)).toEqual([
    'list_accounts', 'list_folders', 'search_posts', 'get_post',
  ]);
  for (const name of ['add_to_folders', 'archive_posts', 'create_folder', 'export_data', 'delete_post']) {
    expect((await call(agent.token, name)).error.code).toBe(-32602);
  }
  expect((await call(agent.token, 'get_post', { tweetId: '100' })).result.isError).toBe(true);
  expect((await call(agent.token, 'search_posts', { account: 'b' })).error.code).toBe(-32602);
  expect((await call(agent.token, 'list_accounts')).result.structuredContent.posts).toBe(0);
  expect((await (await rpc(agent.token, 'resources/read')).json()).error.code).toBe(-32601);
  await post('operations', operation('save', input));
  const data = (await call(agent.token, 'get_post', { tweetId: '100' })).result.structuredContent;
  expect(data.quote.text).toBe('花見');
  expect(data.media).toBeUndefined();
});

it('MCP は分類を一度だけ反映し、Chrome の古い版と別内容の再送を拒否する', async () => {
  const agent = await register('read,classify', true);
  await post('operations', operation('save', input));
  const base = library.version('a', '100');
  const create = async (name: string, parentId?: string) => {
    const res = await call(agent.token, 'create_folder', { operationId: randomUUID(), name, parentId });
    return res.result.structuredContent.id;
  };
  const parent = await create('架空の分類');
  const child = await create('架空の子', parent);
  const args = { tweetId: '100', folderId: child, operationId: randomUUID(), ...base };
  for (let i = 0; i < 2; i++) expect((await call(agent.token, 'add_to_folders', args)).result.isError).toBeFalsy();
  expect(library.version('a', '100')?.revision).toBe(2);
  expect((await call(agent.token, 'remove_from_folders', args)).result.isError).toBe(true);
  expect((await call(agent.token, 'archive_posts', args)).error.message).toBe('NOT_ALLOWED');
  const page = await (await post('library', { ...list, folder: parent })).json();
  expect(page.posts).toHaveLength(1);
  expect(page.posts[0].folderIds).toEqual([child, parent]);
  const same = { ...args, ...page.posts[0].version, operationId: randomUUID() };
  expect((await call(agent.token, 'add_to_folders', same)).result.isError).toBeFalsy();
  expect(library.version('a', '100')).toEqual(page.posts[0].version);
  const stale = operation('classify', { tweetId: '100', folderIds: [] }, base);
  expect((await post('operations', stale)).status).toBe(409);
  const remove = { ...args, operationId: randomUUID(), folderId: parent, ...page.posts[0].version };
  expect((await call(agent.token, 'remove_from_folders', remove)).result.isError).toBeFalsy();
  expect((await library.account('a').get('100'))?.folderIds).toEqual(['inbox']);
  const audit = devices.audit();
  expect(audit).toContainEqual(expect.objectContaining({ actor: agent.id, action: 'add_to_folders', target: '100' }));
  for (const privateValue of [agent.token, snapshot.text, '架空の分類', args.operationId]) {
    expect(JSON.stringify(audit)).not.toContain(privateValue);
  }
});

it('アーカイブ専用の MCP は分類できず、解除では未分類に戻す', async () => {
  const agent = await register('read,archive', true);
  await post('operations', operation('save', input));
  const args = () => ({ tweetId: '100', operationId: randomUUID(), ...library.version('a', '100') });
  expect((await call(agent.token, 'create_folder')).error.message).toBe('NOT_ALLOWED');
  const archive = args();
  expect((await call(agent.token, 'archive_posts', archive)).result.isError).toBeFalsy();
  expect((await call(agent.token, 'search_posts')).result.structuredContent.posts).toHaveLength(0);
  expect((await call(agent.token, 'search_posts', { archived: true })).result.structuredContent.posts).toHaveLength(1);
  expect((await call(agent.token, 'unarchive_posts', { ...archive, operationId: randomUUID() })).result.isError).toBe(true);
  expect((await call(agent.token, 'unarchive_posts', args())).result.isError).toBeFalsy();
  expect((await library.account('a').get('100'))?.folderIds).toEqual(['inbox']);
});

it.each(['GET', 'DELETE'])('MCP の %s は接続元と資格情報を検査してから 405 を返す', async method => {
  const agent = devices.agentToken('sample', 'a', 'read', endpoint, 1);
  const get = (key: string, extra = {}) => fetch(endpoint + '/mcp', {
    method, headers: { Authorization: 'Bearer ' + key, ...extra },
  });
  expect((await get(token)).status).toBe(401);
  expect((await get(agent.token, { Origin: origin })).status).toBe(403);
  expect((await get(agent.token, { 'X-Forwarded-Host': 'sample.invalid' })).status).toBe(403);
  const res = await get(agent.token);
  expect(res.status).toBe(405);
  expect(res.headers.get('allow')).toBe('POST');
});

it('初期化通知は 202 で JSON ヘッダーも本文も返さない', async () => {
  const { token } = devices.agentToken('sample', 'a', 'read', endpoint, 1);
  const res = await fetch(endpoint + '/mcp', {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }),
  });
  expect(res.status).toBe(202);
  expect(res.headers.has('content-type')).toBe(false);
  expect(res.headers.get('content-length')).toBe('0');
  expect(await res.text()).toBe('');
});

it('所有者の MCP 再発行は登録制限と独立し、同じアカウントの旧端末だけを失効させる', async () => {
  const agent = devices.agentToken('sample', 'a', 'read', endpoint, 1);
  for (let i = 0; i < 10; i++) devices.request(true, 'invalid', endpoint, '-', {});
  expect(() => devices.agentToken('sample', 'b', 'read', endpoint, 1, agent.id)).toThrow('UNKNOWN_DEVICE');
  expect((await rpc(agent.token, 'ping')).status).toBe(200);
  const next = devices.agentToken('sample', 'a', 'read,classify', endpoint, 1, agent.id);
  expect((await rpc(agent.token, 'ping')).status).toBe(401);
  expect((await rpc(next.token, 'ping')).status).toBe(200);
  expect(JSON.stringify(devices.audit())).not.toContain(next.token);
});

it('MCP は不正な Host を拒否し、長さ未定の転送にも上限と旧版の応答形式を適用する', async () => {
  const { token } = devices.agentToken('sample', 'a', 'read', endpoint, 1);
  function send(method: string, body: string, host = new URL(endpoint).host) {
    return new Promise<{ status?: number; text: string }>((resolve, reject) => {
      const req = request(endpoint + '/mcp', {
        method,
        headers: {
          Host: host, Authorization: 'Bearer ' + token, 'Content-Type': 'application/json',
          Accept: ['application/json', 'text/event-stream'], 'MCP-Protocol-Version': '2025-03-26',
        },
      }, res => {
        let text = '';
        res.setEncoding('utf8');
        res.on('data', part => { text += part; });
        res.on('end', () => resolve({ status: res.statusCode, text }));
      });
      req.on('error', reject);
      if (body) req.write(body);
      req.end();
    });
  }
  expect((await send('GET', '', 'sample.invalid')).status).toBe(403);
  expect((await send('POST', ' '.repeat(256 * 1024 + 1))).status).toBe(413);
  const res = await send('POST', JSON.stringify({
    jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'list_accounts' },
  }));
  expect(res.status).toBe(200);
  const { result } = JSON.parse(res.text);
  expect(result.structuredContent).toBeUndefined();
  expect(JSON.parse(result.content[0].text).account).toBe('a');
});
