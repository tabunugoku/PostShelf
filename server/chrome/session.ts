import { frozenLibrary } from '../../src/shared/storage';
import { libraryProof } from '../proof';
import type { Bookmark, Folder } from '../../src/shared/libraryModels';

/** 試験版は CSP と接続先の両方でポートを固定する。 */
declare const __SERVER_ENDPOINT__: string;
/** ビルド時に検査した単一の接続先。 */
export const beta = typeof __SERVER_ENDPOINT__ !== 'undefined';
/** 接続先は拡張の CSP と一致させる。 */
export const endpoint = beta ? __SERVER_ENDPOINT__ : 'http://127.0.0.1:17323';
const permission = { origins: [new URL(endpoint).protocol + '//' + new URL(endpoint).hostname + '/*'] };

type Session = { endpoint?: string; account: string; token: string; serverId: string; epoch: string };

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

/** 短命な端末情報は既定でコンテンツスクリプトから読めない session だけに保存する。 */
export async function current(): Promise<Session | undefined> {
  const session = (await chrome.storage.session.get<{ device?: Session }>('device')).device;
  if (beta && session?.endpoint !== endpoint) return;
  return session;
}

async function post(path: 'pair' | 'library' | 'operations', credential: string, body: unknown) {
  if (!await chrome.permissions.contains(permission)) throw new Error('403');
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
export async function pair(name: string, account: string, code: string) {
  if (!await chrome.permissions.request(permission)) throw new Error('403');
  await navigator.locks.request('device', async () => {
    if (await current()) throw new Error('409');
    try {
      if (beta) {
        const selected = await mode();
        if (!selected || (selected !== 'pending' && selected.endpoint !== endpoint)) throw new Error('409');
      }
      const { token } = await post('pair', code, { name, endpoint, account });
      if (typeof token !== 'string' || !/^[\w-]{43}$/.test(token)) throw new Error('401');
      const { serverId, epoch, api } = await post('library', token, { account, query: '', folder: '', offset: 0 });
      if (api !== 1 || !serverId || !epoch) throw new Error('409');
      if (beta) {
        const selected = await mode();
        if (!selected || (selected !== 'pending' &&
          (selected.serverId !== serverId || selected.epoch !== epoch || selected.endpoint !== endpoint))) {
          throw new Error('409');
        }
      }
      await chrome.storage.session.set({ device: { token, account, serverId, epoch, endpoint } });
    } catch (error) {
      await chrome.permissions.remove(permission);
      throw error;
    }
  });
}

/** サーバー側の失効とは別にブラウザ内の資格情報を破棄する。 */
export async function disconnect() {
  await navigator.locks.request('device', async () => {
    await chrome.storage.session.remove('device');
    await chrome.permissions.remove(permission);
  });
}

/** 開いた時点の登録先と同じ場合だけ読み書きする。 */
export function connection(session: Session) {
  const { account, serverId, epoch, token } = session;
  async function check() {
    if ((await current())?.token !== token) throw new Error('401');
    if (beta) {
      const selected = await mode();
      if (!selected || selected === 'pending' || selected.serverId !== serverId ||
          selected.epoch !== epoch || selected.endpoint !== endpoint) throw new Error('409');
    }
  }
  return {
    async list(query: string, folder: string, offset: number): Promise<Page> {
      await check();
      const page = await post('library', token, { account, query, folder, offset });
      if (page.serverId !== serverId || page.epoch !== epoch || page.api !== 1) throw new Error('409');
      return { ...page, account };
    },
    async write(kind: 'save' | 'create' | 'classify', input: unknown, base: unknown = null) {
      const fields = { account, serverId, epoch, operation: crypto.randomUUID(), kind, input, base };
      await check();
      try {
        await post('operations', token, fields);
      } catch (error) {
        // 応答の消失時だけ同じ要求を一度再送する。認可や版の拒否は再送しない。
        if (!(error instanceof TypeError || (error instanceof DOMException && error.name === 'TimeoutError'))) throw error;
        await check();
        await post('operations', token, fields);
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
  const { account, token, serverId, epoch } = device;
  const result = await post('library', token, { account, totals: true });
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
      const { serverId, epoch } = result;
      await chrome.storage.local.set({ serverMode: { serverId, epoch, endpoint } });
    } else {
      await chrome.storage.session.remove('device');
      await chrome.permissions.remove(permission);
      await chrome.storage.local.remove('serverMode');
    }
  });
}
