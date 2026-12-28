import { execFileSync, spawn } from 'node:child_process';
import { request } from 'node:http';
import { mkdtempSync, readdirSync, rmdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createServer } from 'node:net';
import { once } from 'node:events';
import { beforeEach, it, expect, vi } from 'vitest';
import { Devices } from '../server/src/devices';
import { confirmAccount, resolveHandle } from '../server/src/accounts';
import { destination } from '../server/src/destination.mjs';
import { listen } from '../server/src/listener';
import { SCHEMA } from '../server/src/schema.mjs';

let db: DatabaseSync;
let devices: Devices;
let endpoint: string;
const origin = 'chrome-extension://' + 'a'.repeat(32);
const name = '試験PC';

beforeEach(async ({ onTestFinished }) => {
  db = new DatabaseSync(':memory:');
  db.exec(SCHEMA);
  db.exec(`INSERT INTO metadata VALUES ('sample','epoch');
    INSERT INTO accounts VALUES ('a'), ('b');
    INSERT INTO account_links VALUES ('a','sample_a'), ('b','sample_b')`);
  devices = new Devices(':memory:', db);
  const server = await listen(devices, 0);
  onTestFinished(async () => {
    vi.restoreAllMocks();
    server.close();
    await once(server, 'close');
    devices.close();
    db.close();
  });
  const addr = server.address();
  if (!addr || typeof addr === 'string') throw new Error('NO_ADDRESS');
  expect(addr.address).toBe('127.0.0.1');
  endpoint = destination(addr.port);
});

const issue = (replace?: string) => devices.issue(name, 'browser', 'a', 'read,classify', endpoint, origin, 1, replace);
const pair = (code: string) => post('/v1/pair', code, { name, endpoint });
const check = (token: string, account = 'a', scope = 'read') => post('/v1/check', token, { account, scope });

function post(path: string, secret: string, body: unknown, caller = origin) {
  return fetch(endpoint + path, {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + secret, 'Content-Type': 'application/json', Origin: caller },
    body: JSON.stringify(body),
    redirect: 'error',
  });
}

it('同時登録でも一度だけ成功し、再発行と失効が次の要求に反映される', async () => {
  const { code, id } = issue();
  const responses = await Promise.all([pair(code), pair(code)]);
  expect(responses.map(r => r.status).sort()).toEqual([200, 401]);
  const { token } = await responses.find(r => r.ok)!.json();
  expect((await check(token)).status).toBe(200);
  const next = issue(id);
  expect((await check(token)).status).toBe(401);
  const renewed = await (await pair(next.code)).json();
  devices.revoke(next.id);
  expect((await check(renewed.token)).status).toBe(401);
  const listing = JSON.stringify([devices.list(), devices.audit()]);
  for (const value of [code, token, next.code, renewed.token]) expect(listing).not.toContain(value);
});

it('別のアカウント・権限・呼び出し元を拒否し、対応解除後も使えない', async () => {
  const { token } = await (await pair(issue().code)).json();
  expect((await check(token, 'b')).status).toBe(403);
  expect((await check(token, 'a', 'classify')).status).toBe(200);
  expect((await check(token, 'a', 'archive')).status).toBe(403);
  const fields = { account: 'a', scope: 'read' };
  expect((await post('/v1/check', token, fields, origin.replaceAll('a', 'b'))).status).toBe(401);
  db.exec('DELETE FROM account_links');
  expect((await check(token)).status).toBe(401);
  expect(() => issue()).toThrow('UNLINKED_ACCOUNT');
});

it('改名後に元のハンドルを別人が使っても、旧登録と旧コードを引き継げない', async () => {
  const { token } = await (await pair(issue().code)).json();
  const unused = issue();
  confirmAccount(db, { kind: 'link', id: 'a', expected: 'sample_a', handle: 'sample_renamed' });
  expect(resolveHandle(db, 'sample_a')).toBeUndefined();
  expect(resolveHandle(db, 'sample_renamed')).toBe('a');
  const other = confirmAccount(db, { kind: 'register', handle: 'sample_a' });
  expect(other.id).not.toBe('a');
  expect((await check(token)).status).toBe(401);
  expect((await check(token, other.id)).status).toBe(401);
  expect((await pair(unused.code)).status).toBe(401);
});

it('登録先、端末名、Origin、サイズ、URL の条件をすべて確認する', async () => {
  const { code } = issue();
  expect((await post('/v1/pair', code, { name, endpoint: 'https://example.invalid' })).status).toBe(403);
  expect((await post('/v1/pair', code, { name: '別端末', endpoint })).status).toBe(403);
  expect((await post('/v1/pair', code, { name, endpoint }, 'https://example.invalid')).status).toBe(403);
  expect((await post('/v1/pair', code, { name: 'a'.repeat(2049), endpoint })).status).toBe(413);
  expect((await post('/v1/pair?x=1', code, { name, endpoint })).status).toBe(403);
  expect((await pair(code)).status).toBe(200);
});

it('1 分あたりの登録回数とコード・資格情報の期限を制限する', async () => {
  const clock = vi.spyOn(Date, 'now');
  const start = Date.now();
  clock.mockReturnValue(start);
  const { code } = issue();
  const { token } = await (await pair(issue().code)).json();
  for (let i = 0; i < 9; i++) expect((await pair('x'.repeat(43))).status).toBe(401);
  expect((await pair(code)).status).toBe(429);
  clock.mockReturnValue(start + 300000);
  expect((await pair(code)).status).toBe(401);
  clock.mockReturnValue(start + 86400000);
  expect((await check(token)).status).toBe(401);
});

it('Host や転送元が異なる要求ではコードを消費しない', async () => {
  const { code } = issue();
  const body = JSON.stringify({ name, endpoint });
  function attempt(headers: Record<string, string>) {
    return new Promise((resolve, reject) => {
      const req = request(endpoint + '/v1/pair', {
        method: 'POST',
        headers: {
          Origin: origin,
          Authorization: 'Bearer ' + code,
          'Content-Type': 'application/json',
          'Content-Length': Buffer.byteLength(body),
          ...headers,
        },
      }, (res) => {
        res.resume();
        resolve(res.statusCode);
      });
      req.on('error', reject);
      req.end(body);
    });
  }
  expect(await attempt({ Host: 'example.invalid' })).toBe(403);
  expect(await attempt({ 'X-Forwarded-Proto': 'https' })).toBe(403);
  expect((await pair(code)).status).toBe(200);
});

it('認証 DB を開き直しても有効で、復元世代が変わると旧端末は使えない', ({ onTestFinished }) => {
  const dir = mkdtempSync(join(tmpdir(), 'postshelf-auth-'));
  const path = join(dir, 'devices.sqlite');
  onTestFinished(() => {
    rmSync(path, { force: true });
    rmdirSync(dir);
  });
  function open<T>(run: (auth: Devices) => T) {
    const auth = new Devices(path, db);
    try {
      return run(auth);
    } finally {
      auth.close();
    }
  }
  const token = open(auth => {
    const { code } = auth.issue('sample_ai', 'agent', 'a', 'read', endpoint, '-', 1);
    const result = auth.request(true, code, endpoint, '-', { name: 'sample_ai', endpoint });
    if (!result.body || !('token' in result.body) || !result.body.token) throw new Error('REGISTRATION_FAILED');
    return result.body.token;
  });
  const verify = () => open(auth => auth.request(false, token, endpoint, '-', { account: 'a', scope: 'read' }));
  expect(verify().status).toBe(200);
  open(auth => {
    db.exec("UPDATE metadata SET epoch = 'restored'");
    expect(auth.request(false, token, endpoint, '-', { account: 'a', scope: 'read' }).status).toBe(401);
    expect(auth.audit()[0]).toMatchObject({ action: 'check', result: 'denied' });
  });
  expect(verify().status).toBe(401);
});

it('プロキシ設定時は指定した Host と HTTPS 転送が揃ったときだけ登録する', async () => {
  const remote = 'https://sample.example.ts.net';
  const proxy = await listen(devices, 0, remote);
  try {
    const addr = proxy.address();
    if (!addr || typeof addr === 'string') throw new Error('NO_PORT');
    const { code } = devices.issue(name, 'agent', 'a', 'read', remote, '-', 1);
    const body = JSON.stringify({ name, endpoint: remote });
    const attempt = (host: string, protocol: string) => new Promise((resolve, reject) => {
      const req = request(destination(addr.port) + '/v1/pair', {
        method: 'POST',
        headers: {
          Host: host,
          'X-Forwarded-Proto': protocol,
          Authorization: 'Bearer ' + code,
          'Content-Type': 'application/json',
          'Content-Length': Buffer.byteLength(body),
        },
      }, res => {
        res.resume();
        resolve(res.statusCode);
      });
      req.on('error', reject);
      req.end(body);
    });
    expect(await attempt('other.example.ts.net', 'https')).toBe(403);
    expect(await attempt('sample.example.ts.net', 'http')).toBe(403);
    expect(await attempt('sample.example.ts.net', 'https')).toBe(200);
  } finally {
    proxy.close();
    await once(proxy, 'close');
  }
});

it('遠隔経路でも未登録と失効を拒否し、ローカル専用の待受には転送を許さない', async ({ onTestFinished }) => {
  const remote = 'https://sample.example.ts.net';
  const proxy = await listen(devices, 0, remote);
  onTestFinished(async () => {
    proxy.close();
    await once(proxy, 'close');
  });
  const addr = proxy.address();
  if (!addr || typeof addr === 'string') throw new Error('NO_PORT');
  expect(addr.address).toBe('127.0.0.1');
  const target = destination(addr.port);
  const forwarded = (url: string, token: string) => new Promise<number | undefined>((resolve, reject) => {
    const body = JSON.stringify({ account: 'a', scope: 'read' });
    const req = request(url + '/v1/check', {
      method: 'POST',
      headers: {
        Host: url === target ? new URL(remote).host : new URL(url).host,
        'X-Forwarded-Proto': 'https',
        Authorization: 'Bearer ' + token,
        Origin: origin,
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(body),
      },
    }, res => {
      res.resume();
      resolve(res.statusCode);
    });
    req.on('error', reject);
    req.end(body);
  });
  expect(await forwarded(target, 'a'.repeat(43))).toBe(401);
  const grant = devices.issue(name, 'browser', 'a', 'read', remote, origin, 1);
  const reply = devices.request(true, grant.code, remote, origin, { name, endpoint: remote, account: 'a' });
  if (!reply.body?.token) throw new Error('PAIR_FAILED');
  const token = reply.body.token;
  expect(await forwarded(target, token)).toBe(200);
  devices.revoke(grant.id);
  expect(await forwarded(target, token)).toBe(401);
  const local = await (await pair(issue().code)).json();
  expect((await check(local.token)).status).toBe(200);
  expect(await forwarded(endpoint, local.token)).toBe(403);
});

it('任意の公開先や AI への管理権限を拒否する', () => {
  expect(() => destination(17323, 'https://example.invalid')).toThrow();
  expect(() => devices.issue(name, 'agent', 'a', 'read,delete', endpoint, '-', 1)).toThrow();
  expect(() => devices.issue(name, 'browser', 'a', 'read', endpoint, '-', 1)).toThrow('INVALID_GRANT');
  expect(() => devices.issue(name, 'agent', 'a', 'read', endpoint, origin, 1)).toThrow('INVALID_GRANT');
  expect(() => devices.issue(name, 'agent', 'a', 'read', 'http://example.invalid', '-', 1)).toThrow();
  expect(() => issue('missing')).toThrow('UNKNOWN_DEVICE');
});

it('一時ディレクトリで CLI を起動し、別プロセスから確認する', async ({ onTestFinished }) => {
  const dir = mkdtempSync(join(tmpdir(), 'postshelf serve '));
  onTestFinished(() => {
    for (const file of readdirSync(dir)) rmSync(join(dir, file));
    rmdirSync(dir);
  });
  const probe = createServer().listen(0, '127.0.0.1');
  await once(probe, 'listening');
  const addr = probe.address();
  if (!addr || typeof addr === 'string') throw new Error('NO_PORT');
  probe.close();
  await once(probe, 'close');
  const cli = (action: string, ...args: string[]) => execFileSync(process.execPath,
    ['server/cli.mjs', action, dir, ...args], { encoding: 'utf8', stdio: 'pipe' });
  const target = JSON.parse(cli('init', String(addr.port))).endpoint;
  expect(() => cli('init')).toThrow();
  const child = spawn(process.execPath, ['server/cli.mjs', 'serve', dir], { windowsHide: true });
  try {
    const ready = await Promise.race([once(child.stdout, 'data'), once(child, 'exit')]);
    expect(String(ready[0])).toContain('READY');
    expect((await fetch(target)).status).toBe(403);
    expect(JSON.parse(cli('devices'))).toEqual([]);
  } finally {
    if (child.exitCode === null) {
      child.kill();
      await once(child, 'exit');
    }
  }
}, 15000);
