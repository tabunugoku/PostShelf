import { mcpRequest } from './mcp.ts';
import { libraryRequest } from './libraryApi.ts';
import { imageRequest } from './imageApi.ts';
import type { SqliteLibrary } from './sqlite';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { destination } from './destination.mjs';
import type { Devices } from './devices';

const loopback = '127.0.0.1';

function send(res: ServerResponse, status: number, body?: unknown) {
  res.writeHead(status, {
    ...(status === 202 ? { 'Content-Length': '0' } : { 'Content-Type': 'application/json' }),
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    Connection: 'close',
  });
  res.end(status === 202 ? undefined : JSON.stringify(body ?? {}));
}

async function handle(req: IncomingMessage, res: ServerResponse, devices: Devices, remote?: string, library?: SqliteLibrary) {
  const headers = req.headers;
  const mcp = library && req.url === '/mcp';
  if (mcp && headers.origin !== undefined) return send(res, 403);
  const unsupported = mcp && (req.method === 'GET' || req.method === 'DELETE');
  const pair = req.url === '/v1/pair';
  const browse = req.url === '/v1/library';
  const sync = req.url === '/v1/changes';
  const images = req.url === '/v1/images';
  const api = library && (sync || browse || images || req.url === '/v1/operations');
  const origin = headers.origin;
  const endpoint = destination(req.socket.localPort!, remote);
  if (req.rawHeaders.length > 128 || (!unsupported && req.method !== 'POST') || (!mcp && !api && !pair && req.url !== '/v1/check') ||
      headers.host !== new URL(endpoint).host ||
      (origin !== undefined && !/^chrome-extension:\/\/[a-p]{32}$/.test(origin)) ||
      Object.entries(req.headersDistinct).some(([name, values]) => values?.length !== 1 && !(mcp && name === 'accept')) ||
      Object.keys(headers).some(key => key === 'forwarded' || key.startsWith('x-forwarded-') && !remote) ||
      (remote && headers['x-forwarded-proto'] !== 'https')) return send(res, 403);

  const credential = /^Bearer ([A-Za-z0-9_-]{43})$/.exec(headers.authorization ?? '')?.[1];
  if (unsupported) {
    if (!credential) return send(res, 401);
    const reply = devices.agent(credential, endpoint, () => ({ status: 405, action: 'mcp', result: 'unsupported' }));
    if (reply.status === 405) res.setHeader('Allow', 'POST');
    return send(res, reply.status);
  }
  const json = mcp
    ? /^application\/json(?:;\s*charset=utf-8)?$/i.test(headers['content-type'] ?? '')
    : headers['content-type'] === 'application/json';
  const streaming = mcp && headers['transfer-encoding'] === 'chunked' && !headers['content-length'];
  if (!json || headers['content-encoding'] ||
      (!streaming && (headers['transfer-encoding'] || !headers['content-length']))) return send(res, 400);
  const limit = api || mcp ? 256 * 1024 : 2048;
  if (Number(headers['content-length']) > limit) return send(res, 413);
  if (!credential) return send(res, 401);
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    size += chunk.length;
    if (size > limit) return send(res, 413);
    chunks.push(chunk);
  }
  let fields;
  try {
    fields = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks)));
  } catch {
    return send(res, 400);
  }
  if (mcp && library) {
    const protocol = headers['mcp-protocol-version'];
    if (Array.isArray(protocol)) return send(res, 400);
    const reply = mcpRequest(library, devices, credential, endpoint, fields, protocol);
    return send(res, reply.status, reply.body);
  }
  if (api && library) {
    if (!fields || typeof fields !== 'object' || Array.isArray(fields)) return send(res, 400);
    const reply = images
      ? imageRequest(library, devices, credential, endpoint, origin ?? '-', fields)
      : libraryRequest(library, devices, credential, endpoint, origin ?? '-', browse, fields, sync);
    return send(res, reply.status, reply.body);
  }
  const keys = pair ? ['name', 'endpoint'] : ['account', 'scope'];
  if (pair && fields && Object.hasOwn(fields, 'account')) keys.push('account');
  if (!fields || Object.keys(fields).length !== keys.length ||
      keys.some(key => typeof fields[key] !== 'string' || !fields[key])) return send(res, 400);
  const result = devices.request(pair, credential, endpoint, origin ?? '-', fields);
  send(res, result.status, result.body);
}

/** 外向きのインターフェースには bind しない。認証済みの接続状態を保持しない。 */
export function listen(devices: Devices, port: number, remote?: string, library?: SqliteLibrary) {
  destination(port === 0 ? 17323 : port, remote);
  const server = createServer({ maxHeaderSize: 8192, headersTimeout: 5000, requestTimeout: 10000 }, (req, res) => {
    handle(req, res, devices, remote, library).catch(() => {
      if (!res.headersSent) send(res, 500);
      else res.destroy();
    });
  });
  // Node の件数切り捨てで末尾の Origin を見落とさないよう、総バイト数と rawHeaders で拒否する。
  server.maxHeadersCount = 0;
  server.maxConnections = 32;
  server.setTimeout(10000, socket => socket.destroy());
  return new Promise<typeof server>((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, loopback, () => resolve(server));
  });
}
