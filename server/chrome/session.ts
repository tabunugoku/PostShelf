import type { Bookmark, Folder } from '../../src/shared/libraryModels';

/** 試験版は CSP と接続先の両方でポートを固定する。 */
export const endpoint = 'http://127.0.0.1:17323';
const permission = { origins: ['http://127.0.0.1/*'] };

type Session = { account: string; token: string; serverId: string; epoch: string };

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
  return (await chrome.storage.session.get<{ device?: Session }>('device')).device;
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
      const { token } = await post('pair', code, { name, endpoint, account });
      if (typeof token !== 'string' || !/^[\w-]{43}$/.test(token)) throw new Error('401');
      const { serverId, epoch, api } = await post('library', token, { account, query: '', folder: '', offset: 0 });
      if (api !== 1 || !serverId || !epoch) throw new Error('409');
      await chrome.storage.session.set({ device: { token, account, serverId, epoch } });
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
