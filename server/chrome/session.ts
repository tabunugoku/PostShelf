import { cached, pendingAccounts, synchronize, type Change } from './sync';
import { frozenLibrary } from '../../src/shared/storage';
import {
  assertLibraryMode, assertLibraryTarget, browserWrites, type LibraryMode, supportsWrite,
} from '../../src/shared/libraryAccess';
import { libraryProof } from '../proof';
import type { Bookmark, Folder } from '../../src/shared/libraryModels';
import { destination } from '../src/destination.mjs';
import { clearRegistration, readRegistration, saveRegistration } from './registration';
import { imageTransfer } from './imageTransfer';

declare const __SERVER_ENDPOINT__: string;
/** 通常版と保存先を切り替えるベータのみ、端末登録を保持する。 */
export const beta = typeof __SERVER_ENDPOINT__ !== 'undefined';
/** 試用版の画面間で共通の製品名。 */
export const serverName = 'PostShelf Server';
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
  handle?: string;
  scopes?: string[];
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
  backupWarning?: boolean;
  cursor?: number;
  overviewCursor?: number;
  account: string;
  serverId: string;
  epoch: string;
  handle: string;
  scopes: string[];
  api: number;
  writes?: unknown;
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
  if (saved?.handle !== undefined && !validHandle(saved.handle)) return false;
  if (saved?.scopes !== undefined && !validScopes(saved.scopes)) return false;
  if (saved?.binding !== undefined && (typeof saved.binding !== 'string' ||
      !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(saved.binding))) return false;
  if (!saved || !nonEmpty(saved.account) || saved.account === 'unknown' || !nonEmpty(saved.serverId) || !nonEmpty(saved.epoch) ||
      !nonEmpty(saved.token) || !/^[\w-]{43}$/.test(saved.token) || !validExpiry(saved.expires ?? 0) ||
      !nonEmpty(saved.endpoint)) return false;
  try {
    return normalizeEndpoint(saved.endpoint) === saved.endpoint;
  } catch {
    return false;
  }
}

function validHandle(value: unknown): value is string {
  return typeof value === 'string' && /^[a-z0-9_]{1,15}$/.test(value) && value !== 'unknown';
}

function validScopes(value: unknown): value is string[] {
  return Array.isArray(value) && value.includes('read') && value.every(scope => typeof scope === 'string');
}

type Device = Session & { endpoint: string };

// 単一登録の旧データも読み込む。期限切れの選択を他の登録で自動的に補わない。
async function registrations() {
  const stored = await readRegistration();
  const multiple = stored?.version === 2 && Array.isArray(stored.devices);
  const rows: Session[] = multiple ? stored.devices : [stored];
  const devices = rows.filter(validDevice);
  const first = devices[0];
  const ids = new Set(devices.map(device => device.account));
  const bindings = new Set(devices.map(registrationBinding));
  if (ids.size !== devices.length || bindings.size !== devices.length ||
      devices.some(device => device.endpoint !== first.endpoint ||
        device.serverId !== first.serverId || device.epoch !== first.epoch)) {
    // 破損した組から任意の一件を選ばない。設定画面で旧形式の破損と同様に解除する。
    return { devices: [], active: undefined, prune: true };
  }
  const selected = multiple ? stored.selected : first?.account;
  return { devices, active: devices.find(device => device.account === selected), prune: rows.length !== devices.length };
}

// 選択と全登録を一つの暗号文に収め、途中で終了しても別の登録を選択しない。
async function saveDevices(devices: Device[], active?: Device) {
  await saveRegistration({ version: 2, selected: active?.account ?? null, devices });
}

/** 期限外の登録は再利用しない。従来の単独試験版は一時保存のままにする。 */
export async function current(): Promise<Session | undefined> {
  if (!beta) return (await chrome.storage.session.get<{ device?: Session }>('device')).device;
  return (await registrations()).active;
}

async function checkTarget(endpoint: string) {
  const selected = await mode();
  if (!selected || (selected !== 'pending' && selected.endpoint !== endpoint)) throw new Error('409');
}

async function post(
  endpoint: string, path: 'pair' | 'library' | 'operations' | 'changes' | 'images', credential: string, body: unknown,
  check?: () => Promise<void>,
) {
  // 許可を照合した文字列と、実際に送信する文字列を一致させる。
  if (normalizeEndpoint(endpoint) !== endpoint) throw new Error('403');
  if (!['pair', 'library', 'operations', 'changes', 'images'].includes(path)) throw new Error('403');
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

// 旧登録のハンドルは X のタブやキャッシュから推定せず、登録先に確認する。
async function verifyGrant(device: Device) {
  const { endpoint, token, account } = device;
  const page = await post(endpoint, 'library', token, { account, query: '', folder: '', offset: 0 });
  if (page.api !== 1 || page.serverId !== device.serverId || page.epoch !== device.epoch ||
      !validHandle(page.handle) || !validScopes(page.scopes) || (device.handle && page.handle !== device.handle) ||
      !validDevice(device)) throw new Error('409');
  device.handle = page.handle;
  device.scopes = page.scopes;
}

/** 初回の移行が完了してから、同じ保存先の別アカウントだけを追加できる。 */
export async function pair(name: string, account: string, code: string, input = defaultEndpoint,
  acceptRestore?: (before: string, after: string, count: number, rows: { account: string; count: number }[]) => boolean,
  additionalTo?: Session,
) {
  const endpoint = normalizeEndpoint(input);
  const permission = permissionFor(endpoint);
  // 権限の付与直後に別タブが未登録と判断して解除しないよう、要求から保存まで直列化する。
  await navigator.locks.request('device', async () => {
    if (!nonEmpty(account) || account === 'unknown') throw new Error('409');
    if (beta) await checkTarget(endpoint);
    const group = beta ? await registrations() : undefined;
    if (additionalTo) {
      if (!group?.active || !sameDevice(group.active, additionalTo) ||
          group.devices.some(device => device.account === account)) throw new Error('409');
      assertLibraryMode(group.active, await mode());
    } else if (group?.devices.length) throw new Error('409');
    if (!await chrome.permissions.request(permission)) throw new Error('403');
    if (!beta && await current()) throw new Error('409');
    let changed = false;
    try {
      if (beta) {
        await checkTarget(endpoint);
        if (!additionalTo) changed = await cleanupRegistration(endpoint);
        else if (group?.active && !group.active.handle) await verifyGrant(group.active);
      }
      const { token, expires } = await post(endpoint, 'pair', code, { name, endpoint, account });
      if (typeof token !== 'string' || !/^[\w-]{43}$/.test(token)) throw new Error('401');
      if (beta && !validExpiry(expires)) throw new Error('401');
      const { serverId, epoch, api, handle, scopes } = await post(endpoint, 'library', token, {
        account, query: '', folder: '', offset: 0,
      });
      if (api !== 1 || !nonEmpty(serverId) || !nonEmpty(epoch)) throw new Error('409');
      const device = { token, account, serverId, epoch, endpoint, binding: crypto.randomUUID(), handle, scopes };
      if (beta) {
        if (!validHandle(handle) || !validScopes(scopes)) throw new Error('409');
        if (!validExpiry(expires)) throw new Error('401');
        const selected = await mode();
        if (!selected || (selected !== 'pending' &&
          (selected.serverId !== serverId || selected.endpoint !== endpoint))) {
          throw new Error('409');
        }
        if (additionalTo && group?.active) {
          assertLibraryMode(group.active, selected);
          assertLibraryMode(group.active, device);
          if (!validDevice(group.active)) throw new Error('401');
          if (group.devices.some(saved => saved.handle === handle)) throw new Error('409');
          await saveDevices([...group.devices, { ...device, expires }], group.active);
          changed = true;
          return;
        }
        if (selected !== 'pending' && selected.epoch !== epoch) {
          const rows = await pendingAccounts(endpoint, serverId, selected.epoch);
          const count = rows.reduce((sum, row) => sum + row.count, 0);
          if (!acceptRestore?.(selected.epoch, epoch, count, rows)) throw new Error('409');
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
      if (!additionalTo) await chrome.permissions.remove(permission);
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
    const { devices, active } = await registrations();
    const remaining = devices.filter(device => device !== active);
    if (remaining.length) {
      if (active) {
        await saveDevices(remaining);
        await notifyChange();
      }
      return;
    }
    if (await cleanupRegistration()) await notifyChange();
    return;
  }
  await chrome.storage.session.remove('device');
  await chrome.permissions.remove(permissionFor(loopback));
}

/** device ロック内で非選択の登録も含めて端末コピーの使用中判定を行う。 */
export async function isRegistered(target: Pick<Page, 'serverId' | 'epoch' | 'account'> & { endpoint: string }) {
  const { devices } = await registrations();
  return devices.some(device => device.account === target.account && device.endpoint === target.endpoint &&
    device.epoch === target.epoch && device.serverId === target.serverId);
}

/** アカウント一覧には資格情報を載せない。期限切れやホスト権限を失った登録を整理する。 */
export async function registrationOptions() {
  const choices = (devices: Device[]) => devices.map(device => ({
    account: device.account, handle: device.handle, binding: registrationBinding(device),
  }));
  if (!beta) return { active: await current(), choices: choices([]) };
  return navigator.locks.request('device', async () => {
    const { devices, active, prune } = await registrations();
    const first = devices[0];
    if (first) {
      await chrome.storage.session.remove('device');
      await removeOtherOrigins(first.endpoint);
      // ワイルドカードだけで許可されていた場合、整理後は個別の権限がない。
      if (await chrome.permissions.contains(permissionFor(first.endpoint))) {
        if (prune) {
          await saveDevices(devices, active);
          await notifyChange();
        }
        return { active, choices: choices(devices) };
      }
    }
    if (await cleanupRegistration()) await notifyChange();
    return { active: undefined, choices: choices([]) };
  });
}

/** 登録を選ぶ際にサーバーで対応を再確認する。別アカウントの権限は引き継がない。 */
export async function selectRegistration(binding: string, expected?: Session) {
  if (!beta) throw new Error('409');
  await navigator.locks.request('device', async () => {
    const { devices, active } = await registrations();
    if (active ? !expected || !sameDevice(active, expected) : expected) throw new Error('409');
    const next = devices.find(device => registrationBinding(device) === binding);
    if (!next || next === active) throw new Error('409');
    assertLibraryMode(next, await mode());
    await verifyGrant(next);
    // A → B → A の後でも、最初の A で開いた画面や取り込みを無効にする。
    next.binding = crypto.randomUUID();
    await saveDevices(devices, next);
    await notifyChange();
  });
}

/** 選択できなくなった失効済みの登録も、他の登録を残して個別に解除できる。 */
export async function forgetInactive(binding: string) {
  if (!beta) throw new Error('409');
  await navigator.locks.request('device', async () => {
    const { devices, active } = await registrations();
    const target = devices.find(device => registrationBinding(device) === binding);
    if (!target || target === active) throw new Error('409');
    const remaining = devices.filter(device => device !== target);
    if (remaining.length) await saveDevices(remaining, active);
    else await cleanupRegistration();
    await notifyChange();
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

function channel(session: Session) {
  return new BroadcastChannel('postshelf:changes:' + registrationBinding(session));
}

/** 同じ登録を使う拡張画面の変更通知だけを受け取る。 */
export function observeLibrary(session: Session, refresh: () => void) {
  const updates = channel(session);
  updates.onmessage = refresh;
  return () => updates.close();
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
  async function send(path: 'operations' | 'changes' | 'images', body: unknown) {
    try {
      const result = await post(endpoint, path, token, body, check);
      if (path === 'changes' && initial.handle && result.handle !== initial.handle) throw new Error('409');
      return result;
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
  async function imageCall(body: object) {
    const result = await send('images', { ...body, ...identity, imageApi: 1 });
    await check();
    return result;
  }
  return {
    check,
    cacheIdentity: () => ({ endpoint, ...identity }),
    async profile(key?: string) {
      const result = await imageCall({ action: 'profile', ...(key && { key }) });
      if (key && beta) {
        const updates = channel(initial);
        updates.postMessage(null);
        updates.close();
      }
      return result.profile;
    },
    async missing(target: Parameters<typeof imageTransfer>[1]) {
      return (await imageCall({ ...target, upload: false, action: 'lookup' })).available === false;
    },
    image(target: Parameters<typeof imageTransfer>[1], source?: Blob, signal?: AbortSignal) {
      const resume = imageTransfer(async body => {
        const result = await send('images', { ...body, ...identity });
        await check();
        return result;
      }, target, source, signal);
      return async () => {
        if ((await readTotals(initial, check)).imageApi !== 1) throw new Error('409');
        const blob = await resume();
        await check();
        return blob;
      };
    },
    savedIds: () => cached({ identity, endpoint, check }, posts => posts.getAllKeys()),
    saved: (tweetId: string): Promise<Page['posts'][number] | undefined> =>
      cached({ identity, endpoint, check }, posts => posts.get(tweetId)),
    sync(
      filters: {
        query: string; folder: string; offset: number; archived?: boolean;
        overview?: boolean | Page; manager?: true | Page; visibleIds?: string[];
      },
      change?: Change,
    ) {
      return synchronize({
        identity, endpoint, check, granted: initial.scopes,
        changed() {
          if (!beta || filters.overview) return;
          const updates = channel(initial);
          updates.postMessage(null);
          updates.close();
        },
        pull: (after, key) => send('changes', { ...identity, after, key }),
        push: ({ operation, kind, input, base }, writeApi) =>
          send('operations', { ...identity, durable: true, operation, kind, input, base, writeApi }),
      }, filters, change);
    },
    async list(query: string, folder: string, offset: number): Promise<Page> {
      await check();
      const page = await post(endpoint, 'library', token, { account, query, folder, offset }, check);
      await check();
      if (initial.handle && page.handle !== initial.handle) throw new Error('409');
      if (page.account !== undefined && page.account !== account) throw new Error('409');
      if (page.posts?.some((post: Bookmark) => post.accountId !== account) ||
          page.folders?.some((folder: Folder) => folder.accountId !== account)) throw new Error('409');
      if (page.serverId !== serverId || page.epoch !== epoch || page.api !== 1) throw new Error('409');
      return { ...page, account };
    },
    async write(kind: 'save' | 'create' | 'classify', input: unknown, base: unknown = null) {
      // 同期を使わない端末では、投稿を取得せずに対応操作だけを確認する。
      await check();
      const { writes } = await readTotals(initial, check);
      if (!supportsWrite(writes, kind, input)) throw new Error('409');
      const writeApi = writes === undefined ? undefined : browserWrites.version;
      const fields = { account, serverId, epoch, operation: crypto.randomUUID(), kind, input, base, writeApi };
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

async function readTotals(device: Session, check?: () => Promise<void>) {
  const { account, token, serverId, epoch, endpoint = loopback } = device;
  const result = await post(endpoint, 'library', token, { account, totals: true }, check);
  await checkDevice(device);
  if (result.api !== 1 || result.serverId !== serverId || result.epoch !== epoch ||
      !validHandle(result.handle) || (device.handle && device.handle !== result.handle) ||
      ![result.posts, result.archived, result.folders].every(n => Number.isSafeInteger(n) && n >= 0)) {
    throw new Error('409');
  }
  return result;
}

/** 登録先を読み取り、確定時にも同じアカウントの件数を再確認する。 */
export async function totals() {
  const device = await current();
  if (!device) throw new Error('401');
  const { account, serverId, epoch, endpoint = loopback } = device;
  const { handle, posts, archived, folders } = await readTotals(device);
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
