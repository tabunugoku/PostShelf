import { cached, pendingCount, synchronize, type Change } from './sync';
import { frozenLibrary } from '../../src/shared/storage';
import { assertLibraryTarget, type LibraryMode } from '../../src/shared/libraryAccess';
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
  binding?: string;
  endpoint?: string;
  account: string;
  token: string;
  serverId: string;
  epoch: string;
  expires?: number;
};

/** 再登録前の画面や全文取得を区別する。従来の登録は再登録まで旧形式で識別する。 */
export function registrationBinding(device: Session) {
  return device.binding ?? JSON.stringify([device.account, device.epoch, device.serverId]);
}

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

function validExpiry(value: number) {
  const now = Date.now();
  // 90 日登録でホストの時計が少し進んでいても拒否しない。発行済みの期限自体は延ばさない。
  const clockSkew = 5 * 60000;
  return Number.isSafeInteger(value) && value > now && value <= now + 90 * 86400000 + clockSkew;
}

function nonEmpty(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function validDevice(saved: Session | null | undefined): saved is Session & { endpoint: string } {
  if (saved?.binding !== undefined && (typeof saved.binding !== 'string' ||
      !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(saved.binding))) return false;
  if (!saved || !nonEmpty(saved.account) || !nonEmpty(saved.serverId) || !nonEmpty(saved.epoch) ||
      !nonEmpty(saved.token) || !/^[\w-]{43}$/.test(saved.token) || !validExpiry(saved.expires ?? 0) ||
      !nonEmpty(saved.endpoint)) return false;
  try {
    return normalizeEndpoint(saved.endpoint) === saved.endpoint;
  } catch {
    return false;
  }
}

/** 期限外の登録は再利用しない。従来の単独試験版は一時保存のままにする。 */
export async function current(): Promise<Session | undefined> {
  if (!beta) return (await chrome.storage.session.get<{ device?: Session }>('device')).device;
  const saved = await readRegistration();
  return validDevice(saved) ? saved : undefined;
}

async function checkTarget(endpoint: string) {
  const selected = await mode();
  if (!selected || (selected !== 'pending' && selected.endpoint !== endpoint)) throw new Error('409');
}

async function post(
  endpoint: string, path: 'pair' | 'library' | 'operations' | 'changes', credential: string, body: unknown,
  check?: () => Promise<void>,
) {
  if (!await chrome.permissions.contains(permissionFor(endpoint))) throw new Error('403');
  const start = () => fetch(endpoint + '/v1/' + path, {
    method: 'POST',
    redirect: 'error',
    credentials: 'omit',
    cache: 'no-store',
    signal: AbortSignal.timeout(10000),
    headers: { Authorization: 'Bearer ' + credential, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  // 権限照会中の再登録も検出する。登録処理自身はすでに device を保持している。
  // 通常操作は送信開始までを排他し、応答待ちで登録解除を止めない。
  const pending = check ? await navigator.locks.request('device', async () => {
    await check();
    return { response: start() };
  }) : { response: start() };
  const response = await pending.response;
  if (!response.ok) {
    const error = new Error(String(response.status));
    if (response.status === 409) {
      const detail = await response.json().catch(() => null);
      if (detail?.deletion) Object.assign(error, { deletion: detail.deletion });
    }
    throw error;
  }
  return response.json();
}

/** 管理用の登録画面からだけ呼ぶ。別端末への切り替えには明示的な解除を要求する。 */
export async function pair(name: string, account: string, code: string, input = defaultEndpoint,
  acceptRestore?: (before: string, after: string, count: number) => boolean,
) {
  const endpoint = normalizeEndpoint(input);
  const permission = permissionFor(endpoint);
  // 権限の付与直後に別タブが未登録と判断して解除しないよう、要求から保存まで直列化する。
  await navigator.locks.request('device', async () => {
    if (beta) await checkTarget(endpoint);
    if (!await chrome.permissions.request(permission)) throw new Error('403');
    const existing = await current();
    if (existing) {
      if (beta && existing.endpoint !== endpoint) await chrome.permissions.remove(permission);
      throw new Error('409');
    }
    let changed = false;
    try {
      if (beta) {
        await checkTarget(endpoint);
        changed = await cleanupRegistration(endpoint);
      }
      const { token, expires } = await post(endpoint, 'pair', code, { name, endpoint, account });
      if (typeof token !== 'string' || !/^[\w-]{43}$/.test(token)) throw new Error('401');
      if (beta && !validExpiry(expires)) throw new Error('401');
      const { serverId, epoch, api } = await post(endpoint, 'library', token, {
        account, query: '', folder: '', offset: 0,
      });
      if (api !== 1 || !nonEmpty(serverId) || !nonEmpty(epoch)) throw new Error('409');
      const device = { token, account, serverId, epoch, endpoint, binding: crypto.randomUUID() };
      if (beta) {
        if (!validExpiry(expires)) throw new Error('401');
        const selected = await mode();
        if (!selected || (selected !== 'pending' &&
          (selected.serverId !== serverId || selected.endpoint !== endpoint))) {
          throw new Error('409');
        }
        if (selected !== 'pending' && selected.epoch !== epoch) {
          const count = await pendingCount(endpoint, { serverId, epoch: selected.epoch, account });
          if (!acceptRestore?.(selected.epoch, epoch, count)) throw new Error('409');
        }
        await saveRegistration({ ...device, expires });
        changed = true;
        if (selected !== 'pending' && selected.epoch !== epoch) {
          try {
            await chrome.storage.local.set({ serverMode: { serverId, epoch, endpoint } });
          } catch (error) {
            await clearRegistration();
            throw error;
          }
        }
      } else {
        await chrome.storage.session.set({ device });
      }
    } catch (error) {
      await chrome.permissions.remove(permission);
      throw error;
    } finally {
      if (changed) await notifyChange();
    }
  });
}

// 管理画面に変更だけを通知し、資格情報を別のストレージに複製しない。
async function notifyChange() {
  await chrome.storage.session.set({ registrationChanged: crypto.randomUUID() });
}

// 旧版や破損した登録は接続先を復元できないため、実際に許可されたサーバー権限から選ぶ。
async function removeOtherOrigins(keep?: string) {
  const allowed = keep && permissionFor(keep).origins[0];
  const { origins = [] } = await chrome.permissions.getAll();
  const stale = origins.filter(origin => origin !== allowed &&
    (origin === 'http://127.0.0.1/*' || /^https:\/\/(?:[a-z0-9*-]+\.)+ts\.net\/\*$/.test(origin)));
  if (stale.length) await chrome.permissions.remove({ origins: stale });
}

async function cleanupRegistration(keep?: string) {
  const stored = await readRegistration();
  if (stored !== undefined) await clearRegistration();
  await chrome.storage.session.remove('device');
  await removeOtherOrigins(keep);
  return stored !== undefined;
}

async function forget() {
  if (beta) {
    if (await cleanupRegistration()) await notifyChange();
    return;
  }
  await chrome.storage.session.remove('device');
  await chrome.permissions.remove(permissionFor(loopback));
}

/** オプションを開いた際、期限や権限を失った登録を残さない。 */
export async function registrationForOptions() {
  if (!beta) return current();
  return navigator.locks.request('device', async () => {
    const saved = await current();
    if (saved?.endpoint) {
      await chrome.storage.session.remove('device');
      await removeOtherOrigins(saved.endpoint);
      // ワイルドカードだけで許可されていた場合、整理後は個別の権限がない。
      if (await chrome.permissions.contains(permissionFor(saved.endpoint))) return saved;
    }
    await forget();
    return undefined;
  });
}

/** サーバー側の失効とは別にブラウザ内の資格情報を破棄する。 */
export async function disconnect(expected?: Session) {
  await navigator.locks.request('device', async () => {
    if (beta && expected) {
      const saved = await current();
      if (saved && !sameDevice(saved, expected)) throw new Error('409');
    }
    await forget();
  });
}

function sameDevice(saved: Session, expected: Session) {
  return saved.token === expected.token && saved.binding === expected.binding && saved.account === expected.account &&
    saved.endpoint === expected.endpoint && saved.serverId === expected.serverId && saved.epoch === expected.epoch;
}

async function checkDevice(expected: Session) {
  const saved = await current();
  if (!saved || !sameDevice(saved, expected)) throw new Error('401');
  return saved;
}

/** 開いた時点の登録先と同じ場合だけ読み書きする。 */
export function connection(session: Session) {
  const initial = { ...session };
  const { account, serverId, epoch, token, endpoint = loopback } = initial;
  const target = { account, mode: { endpoint, serverId, epoch } };
  async function check() {
    const saved = await checkDevice(initial);
    if (beta) assertLibraryTarget(target, { account: saved.account, mode: await mode() });
  }
  const identity = { account, serverId, epoch };
  async function send(path: 'operations' | 'changes', body: unknown) {
    try {
      return await post(endpoint, path, token, body, check);
    } catch (error) {
      if (error instanceof TypeError || error instanceof DOMException && error.name === 'TimeoutError') {
        throw new Error('OFFLINE');
      }
      if (error instanceof Error && error.message === '401') {
        await navigator.locks.request('device', async () => {
          const saved = await current();
          if (saved && sameDevice(saved, initial)) await forget();
        });
      }
      throw error;
    }
  }
  return {
    savedIds: () => cached({ identity, endpoint, check }, posts => posts.getAllKeys()),
    saved: (tweetId: string): Promise<Page['posts'][number] | undefined> =>
      cached({ identity, endpoint, check }, posts => posts.get(tweetId)),
    sync(filters: { query: string; folder: string; offset: number }, change?: Change) {
      return synchronize({
        identity, endpoint, check,
        pull: (after, key) => send('changes', { ...identity, after, key }),
        push: ({ operation, kind, input, base }) =>
          send('operations', { ...identity, durable: true, operation, kind, input, base }),
      }, filters, change);
    },
    async list(query: string, folder: string, offset: number): Promise<Page> {
      await check();
      const page = await post(endpoint, 'library', token, { account, query, folder, offset }, check);
      await check();
      if (page.account !== undefined && page.account !== account) throw new Error('409');
      if (page.posts?.some((post: Bookmark) => post.accountId !== account) ||
          page.folders?.some((folder: Folder) => folder.accountId !== account)) throw new Error('409');
      if (page.serverId !== serverId || page.epoch !== epoch || page.api !== 1) throw new Error('409');
      return { ...page, account };
    },
    async write(kind: 'save' | 'create' | 'classify', input: unknown, base: unknown = null) {
      const fields = { account, serverId, epoch, operation: crypto.randomUUID(), kind, input, base };
      await check();
      try {
        await post(endpoint, 'operations', token, fields, check);
      } catch (error) {
        // 応答の消失時だけ同じ要求を一度再送する。認可や版の拒否は再送しない。
        if (!(error instanceof TypeError || (error instanceof DOMException && error.name === 'TimeoutError'))) throw error;
        await check();
        await post(endpoint, 'operations', token, fields, check);
      }
      await check();
    },
  };
}

/** 保存先だけはブラウザ終了後も残し、資格情報が消えてもローカル保存に戻さない。 */
export async function mode() {
  return (await chrome.storage.local.get<{ serverMode?: LibraryMode }>('serverMode')).serverMode;
}

// 件数が同じでも再登録後は再照合する。画面の表示データに資格情報を含めない。
const confirmations = new WeakMap<object, Session>();

/** 登録先を読み取り、確定時にも同じアカウントの件数を再確認する。 */
export async function totals() {
  const device = await current();
  if (!device) throw new Error('401');
  const { account, token, serverId, epoch, endpoint = loopback } = device;
  const result = await post(endpoint, 'library', token, { account, totals: true });
  await checkDevice(device);
  if (result.api !== 1 || result.serverId !== serverId || result.epoch !== epoch ||
      !/^[a-z0-9_]{1,15}$/.test(result.handle) ||
      ![result.posts, result.archived, result.folders].every(n => Number.isSafeInteger(n) && n >= 0)) {
    throw new Error('409');
  }
  const { handle, posts, archived, folders } = result;
  const summary = {
    endpoint, serverId, epoch, account, handle: String(handle),
    posts: Number(posts), archived: Number(archived), folders: Number(folders),
  };
  confirmations.set(summary, device);
  return summary;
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
export async function choose(expected?: Awaited<ReturnType<typeof totals>>, proof = '', join = false) {
  await navigator.locks.request('device', async () => {
    if (await mode() !== 'pending') throw new Error('409');
    if (expected) {
      const device = confirmations.get(expected);
      if (!device) throw new Error('409');
      await checkDevice(device);
      const local = await comparison(expected);
      if (!join && (!local.matches || local.proof !== proof)) throw new Error('409');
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
