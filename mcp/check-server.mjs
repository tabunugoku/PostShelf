// Chrome と Native Messaging ホストを起動せず、SDK から常駐サーバーを操作する。
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { Devices } from '../server/src/devices.ts';
import { SqliteLibrary } from '../server/src/sqlite.ts';
import { listen } from '../server/src/listener.ts';
import { temporaryDatabaseCleanup, withCleanup } from '../server/cleanup.mjs';

const dir = mkdtempSync(join(tmpdir(), 'postshelf-sdk-'));
const file = join(dir, 'library.sqlite');
const store = new SqliteLibrary(file);
const db = new DatabaseSync(file);
const devices = new Devices(':memory:', db);
const client = new Client({ name: 'sample', version: '1.0.0' });
let server;
await withCleanup(async () => {
  db.exec("INSERT INTO accounts VALUES ('a'); INSERT INTO account_links VALUES ('a','sample_a')");
  const library = store.account('a');
  const folder = await library.createFolder({ name: '架空の資料' });
  await library.save({
    tweetId: '100', folderIds: [],
    snapshot: { url: 'https://x.com/sample_post/status/100', text: '見本', author: '架空', handle: '@sample_post', media: [] },
  });
  server = await listen(devices, 0, undefined, store);
  const endpoint = 'http://127.0.0.1:' + server.address().port;
  const grant = devices.issue('sample', 'agent', 'a', 'read,classify', endpoint, '-', 1);
  const { token } = devices.request(true, grant.code, endpoint, '-', { name: 'sample', account: 'a', endpoint }).body;
  const transport = new StreamableHTTPClientTransport(new URL(endpoint + '/mcp'), {
    requestInit: { headers: { Authorization: 'Bearer ' + token } },
  });
  await client.connect(transport);
  const { tools } = await client.listTools();
  assert.equal(tools.length, 7);
  for (const tool of tools) {
    for (const key of ['oneOf', 'anyOf', 'allOf']) assert.ok(!(key in tool.inputSchema));
  }
  const call = async (name, args) => {
    const result = await client.callTool({ name, arguments: args });
    assert.ok(!result.isError);
    return result.structuredContent;
  };
  const { posts } = await call('search_posts', { folderId: 'inbox' });
  assert.equal(posts.length, 1);
  const change = { operationId: randomUUID(), tweetId: posts[0].tweetId, folderId: folder.id, ...posts[0].version };
  await call('add_to_folders', change);
  await call('add_to_folders', change);
  assert.equal((await call('search_posts', { folderId: 'inbox' })).posts.length, 0);
  assert.equal(store.page('a', 'sample_a', '', folder.id, 0).posts.length, 1);
  const { accounts } = await call('list_accounts', {});
  const accountId = accounts[0].id;
  const page = await call('search_posts', { accountId, query: '見本', limit: 1 });
  assert.equal(page.total, 1);
  const batch = {
    operationId: randomUUID(), accountId, tweetIds: ['100', '101'],
    versions: [page.posts[0].version, null], folderIds: [folder.id],
  };
  for (let i = 0; i < 2; i++) {
    assert.deepEqual(await call('remove_from_folders', batch), { updated: 1, missingTweetIds: ['101'] });
  }
  console.log('Server MCP SDK OK');
}, () => client.close(), () => server?.close(), () => devices.close(), () => db.close(), () => store.close(),
...temporaryDatabaseCleanup(file), () => rmdirSync(dir));
