import { frozenLibrary } from '../../src/shared/storage';
import { libraryProof } from '../proof';
import type { Bookmark, Folder } from '../../src/shared/libraryModels';
import { destination } from '../src/destination.mjs';
import { clearRegistration, readRegistration, saveRegistration } from './registration';

declare const __SERVER_ENDPOINT__: string;
/** 通常版と保存先を切り替えるベータのみ、端末登録を保持する。 */
export const beta = typeof __SERVER_ENDPOINT__ !== 'undefined';
const loopback = destination(17323);
/** 接続先を初めて入力するときの既定値。 */
export const defaultEndpoint = beta ? __SERVER_ENDPOINT__ : loopback;

/** ローカルの固定ポートか、サーバーと同じ形式の Tailscale Serve 名だけを許す。 */
export function normalizeEndpoint(input: string) {
  const value = input.trim().replace(/\/$/, '');
  if (value === loopback) return loopback;
  if (!beta) throw new Error('403');
  return destination(17323, value);
}

function permissionFor(endpoint: string) {
  const url = new URL(normalizeEndpoint(endpoint));
  return { origins: [url.protocol + '//' + url.hostname + '/*'] };
}

type Session = {
  endpoint?: string;
  account: string;
  token: string;
  serverId: string;
  epoch: string;
  expires?: number;
};

/** 所属の編集時に照合する版を含む一覧。 */
export type Page = {
  account: string;
  serverId: string;
  epoch: string;
  handle: string;
  scopes: string[];
  api: number;
  folders: Folder[];
  posts: (Bookmark & { version: { generation: string; revision: number } })[];
  more: boolean;
};

/** 期限外の登録は再利用しない。従来の単独試験版は一時保存のままにする。 */
export async function current(): Promise<Session | undefined> {
  if (!beta) return (await chrome.storage.session.get<{ device?: Session }>('device')).device;
  const saved = await readRegistration();
  if (!saved || !Number.isSafeInteger(saved.expires) || saved.expires <= Date.now() ||
      typeof saved.endpoint !== 'string' || normalizeEndpoint(saved.endpoint) !== saved.endpoint) return;
  return saved;
}

async function post(endpoint: string, path: 'pair' | 'library' | 'operations', credential: string, body: unknown) {
  if (!await chrome.permissions.contains(permissionFor(endpoint))) throw new Error('403');
  const response = await fetch(endpoint + '/v1/' + path, {
    method: 'POST',
    redirect: 'error',
    credentials: 'omit',
    cache: 'no-store',
    signal: AbortSignal.timeout(10000),
    headers: { Authorization: 'Bearer ' + credential, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  if (!response.ok) throw new Error(String(response.status));
  return response.json();
}

/** 管理用の登録画面からだけ呼ぶ。別端末への切り替えには明示的な解除を要求する。 */
export async function pair(name: string, account: string, code: string, input = defaultEndpoint) {
  const endpoint = normalizeEndpoint(input);
  const permission = permissionFor(endpoint);
  // ユーザー操作中に要求し、別画面で先に登録された場合はその権限を残す。
  if (!await chrome.permissions.request(permission)) throw new Error('403');
  await navigator.locks.request('device', async () => {
    const existing = await current();
    if (existing) {
      if (beta && existing.endpoint !== endpoint) await chrome.permissions.remove(permission);
      throw new Error('409');
    }
    try {
      if (beta) {
        const selected = await mode();
        if (!selected || (selected !== 'pending' && selected.endpoint !== endpoint)) throw new Error('409');
        const old = await readRegistration();
        if (old && old.endpoint !== endpoint) await chrome.permissions.remove(permissionFor(old.endpoint));
      }
      const { token, expires } = await post(endpoint, 'pair', code, { name, endpoint, account });
      if (typeof token !== 'string' || !/^[\w-]{43}$/.test(token)) throw new Error('401');
      const { serverId, epoch, api } = await post(endpoint, 'library', token, {
        account, query: '', folder: '', offset: 0,
      });
      if (api !== 1 || !serverId || !epoch) throw new Error('409');
      const device = { token, account, serverId, epoch, endpoint };
      if (beta) {
        if (!Number.isSafeInteger(expires) || expires <= Date.now()) throw new Error('401');
        const selected = await mode();
        if (!selected || (selected !== 'pending' &&
          (selected.serverId !== serverId || selected.epoch !== epoch || selected.endpoint !== endpoint))) {
          throw new Error('409');
        }
        await saveRegistration({ ...device, expires });
      } else {
        await chrome.storage.session.set({ device });
      }
    } catch (error) {
      await chrome.permissions.remove(permission);
      throw error;
    }
    if (beta) await notifyChange();
  });
}

// 管理画面に変更だけを通知し、資格情報を別のストレージに複製しない。
async function notifyChange() {
  await chrome.storage.session.set({ registrationChanged: crypto.randomUUID() });
}

async function forget() {
  const saved = beta ? await readRegistration() : undefined;
  if (beta) {
    await clearRegistration();
    await notifyChange();
  }
  await chrome.storage.session.remove('device');
  if (!beta || saved) await chrome.permissions.remove(permissionFor(saved?.endpoint ?? loopback));
}

/** オプションを開いた際、期限や権限を失った登録を残さない。 */
export async function registrationForOptions() {
  if (!beta) return current();
  return navigator.locks.request('device', async () => {
    const saved = await current();
    if (saved?.endpoint && await chrome.permissions.contains(permissionFor(saved.endpoint))) return saved;
    if (await readRegistration()) await forget();
    return undefined;
  });
}

/** サーバー側の失効とは別にブラウザ内の資格情報を破棄する。 */
export async function disconnect() {
  await navigator.locks.request('device', forget);
}

/** 開いた時点の登録先と同じ場合だけ読み書きする。 */
export function connection(session: Session) {
  const { account, serverId, epoch, token, endpoint = loopback } = session;
  async function check() {
    const saved = await current();
    if (!saved || saved.token !== token || saved.account !== account || saved.endpoint !== session.endpoint ||
        saved.serverId !== serverId || saved.epoch !== epoch) throw new Error('401');
    if (beta) {
      const selected = await mode();
      if (!selected || selected === 'pending' || selected.serverId !== serverId ||
          selected.epoch !== epoch || selected.endpoint !== endpoint) throw new Error('409');
    }
  }
  return {
    async list(query: string, folder: string, offset: number): Promise<Page> {
      await check();
      const page = await post(endpoint, 'library', token, { account, query, folder, offset });
      if (page.serverId !== serverId || page.epoch !== epoch || page.api !== 1) throw new Error('409');
      return { ...page, account };
    },
    async write(kind: 'save' | 'create' | 'classify', input: unknown, base: unknown = null) {
      const fields = { account, serverId, epoch, operation: crypto.randomUUID(), kind, input, base };
      await check();
      try {
        await post(endpoint, 'operations', token, fields);
      } catch (error) {
        // 応答の消失時だけ同じ要求を一度再送する。認可や版の拒否は再送しない。
        if (!(error instanceof TypeError || (error instanceof DOMException && error.name === 'TimeoutError'))) throw error;
        await check();
        await post(endpoint, 'operations', token, fields);
      }
    },
  };
}

type Mode = 'pending' | { serverId: string; epoch: string; endpoint: string };

/** 保存先だけはブラウザ終了後も残し、資格情報が消えてもローカル保存に戻さない。 */
export async function mode() {
  return (await chrome.storage.local.get<{ serverMode?: Mode }>('serverMode')).serverMode;
}

/** 登録先を読み取り、確定時にも同じアカウントの件数を再確認する。 */
export async function totals() {
  const device = await current();
  if (!device) throw new Error('401');
  const { account, token, serverId, epoch, endpoint = loopback } = device;
  const result = await post(endpoint, 'library', token, { account, totals: true });
  if (result.api !== 1 || result.serverId !== serverId || result.epoch !== epoch ||
      !/^[a-z0-9_]{1,15}$/.test(result.handle) ||
      ![result.posts, result.archived, result.folders].every(n => Number.isSafeInteger(n) && n >= 0)) {
    throw new Error('409');
  }
  const { handle, posts, archived, folders } = result;
  return {
    endpoint, serverId, epoch, account, handle: String(handle),
    posts: Number(posts), archived: Number(archived), folders: Number(folders),
  };
}

/** 照合に使うのはローカルの記録だけ。別のアカウントの件数や識別子は送信しない。 */
export async function comparison(server: Awaited<ReturnType<typeof totals>>) {
  const local = await frozenLibrary();
  const posts = local.bookmarks.filter(b => b.accountId === server.handle);
  const folders = local.folders.filter(f => f.accountId === server.handle);
  const proof = local.accounts.length || local.bookmarks.length || local.folders.length ? await libraryProof(local) : '';
  const archived = posts.filter(b => b.archived).length;
  const matches = !proof || (posts.length === server.posts && folders.length === server.folders &&
    archived === server.archived && (posts.length || folders.length || local.accounts.some(a => a.id === server.handle)));
  return { proof, matches: !!matches, posts: posts.length, archived, folders: folders.length };
}

/** CLI が示した移行元・世代と、登録したアカウントの固定 ID を確認する。 */
export async function verifyReceipt(file: Blob, server: Awaited<ReturnType<typeof totals>>) {
  if (file.size > 4 * 1024 * 1024) throw new Error('409');
  const row = JSON.parse(await file.text());
  if (row.serverId !== server.serverId || row.epoch !== server.epoch || typeof row.proof !== 'string' ||
      !Array.isArray(row.mapping) || !row.mapping.some((item: { handle: string; id: string }) =>
        item.id === server.account && item.handle === server.handle)) throw new Error('409');
  return row.proof as string;
}

/** 未確定時だけ取り消せる。登録解除で旧コピーを再開しない。 */
export async function choose(expected?: Awaited<ReturnType<typeof totals>>, proof = '') {
  await navigator.locks.request('device', async () => {
    if (await mode() !== 'pending') throw new Error('409');
    if (expected) {
      const local = await comparison(expected);
      if (!local.matches || local.proof !== proof) throw new Error('409');
      const result = await totals();
      if (JSON.stringify(result) !== JSON.stringify(expected)) throw new Error('409');
      const { serverId, epoch, endpoint } = result;
      await chrome.storage.local.set({ serverMode: { serverId, epoch, endpoint } });
    } else {
      await forget();
      await chrome.storage.local.remove('serverMode');
    }
  });
}
