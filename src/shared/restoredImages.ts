import { withImageSize } from './media';
import { restoredImageVersion, type ExportData } from './storage';

// 通常のキャッシュの容量制限・自動整理とは別に、復元したファイルを保持する。
// 公開中の URL 一覧を一度に差し替え、準備途中の画像が画面に出ないようにする。
const STORE = 'files';
type Refs = Map<string, string>;

/** ビューアで画質を切り替えても同じ画像を参照する。 */
export const imageKey = (url: string) => withImageSize(url, 'large');

// 数千枚の復元時に画像ごとに DB を開き直さない。
const connections = new WeakMap<IDBFactory, Promise<IDBDatabase>>();

function connection(factory: IDBFactory) {
  const existing = connections.get(factory);
  if (existing) return existing;
  const opened = new Promise<IDBDatabase>((resolve, reject) => {
    const open = factory.open('PostShelfRestored', 1);
    open.onupgradeneeded = () => open.result.createObjectStore(STORE);
    open.onsuccess = () => {
      const db = open.result;
      db.onversionchange = db.onclose = () => {
        connections.delete(factory);
        db.close();
      };
      resolve(db);
    };
    open.onerror = () => {
      connections.delete(factory);
      reject(open.error);
    };
  });
  connections.set(factory, opened);
  return opened;
}

async function useFiles<T>(mode: IDBTransactionMode, action: (store: IDBObjectStore) => IDBRequest<T>) {
  const db = await connection(indexedDB);
  return new Promise<T>((resolve, reject) => {
    const tx = db.transaction(STORE, mode);
    tx.onabort = () => reject(tx.error ?? new Error('IDB'));
    const req = action(tx.objectStore(STORE));
    tx.oncomplete = () => resolve(req.result);
  });
}

/** 復元された画像の URL と内容の識別子。画像本体は表示時だけ読む。 */
export async function restoredIndex(version?: string): Promise<Refs> {
  if (typeof indexedDB === 'undefined') return new Map();
  const key = version ?? await restoredImageVersion();
  if (!key) return new Map();
  return (await useFiles<Refs | undefined>('readonly', (store) => store.get(key))) ?? new Map();
}

/** 画像の実体を読む。 */
export function readRestored(hash: string): Promise<Blob | undefined> {
  return useFiles('readonly', (store) => store.get(hash));
}

/** 検証済みの画像を保存する。元のファイルが消えても使えるようにコピーする。 */
export async function stageImage(hash: string, data: Blob) {
  await useFiles('readwrite', (store) => store.put(data, hash));
}

/** 複数の管理タブで復元・削除を同時に行わない。 */
export function withRestoreLock<T>(action: () => Promise<T>): Promise<T> {
  if (!globalThis.navigator?.locks) return action();
  return navigator.locks.request('postshelf-restore', action) as Promise<T>;
}

/** 新しい参照表を保存する。ポストと同時にキーを書き込むまで表示には使わない。 */
export async function stageIndex(version: string, refs: Refs) {
  if (typeof indexedDB === 'undefined' && !refs.size) return;
  await useFiles('readwrite', (store) => store.put(refs, version));
}

/** 復元または取り消しの後に、参照されなくなった画像だけを消す。 */
export async function pruneImages(version: string, refs: Refs) {
  if (typeof indexedDB === 'undefined') return;
  const hashes = new Set(refs.values());
  const keys = await useFiles('readonly', (store) => store.getAllKeys());
  await useFiles('readwrite', (store) => {
    for (const key of keys) {
      if (typeof key === 'string' && key !== version && !hashes.has(key)) store.delete(key);
    }
    return store.count();
  });
}

/** アカウントまたはポストを削除した後に、その画像が別の保存データで使われていないか調べる。 */
export async function cleanRestored(read: () => Promise<ExportData>) {
  if (typeof indexedDB === 'undefined') return;
  await withRestoreLock(async () => {
    const version = await restoredImageVersion();
    const refs = await restoredIndex(version);
    if (!refs.size) return;
    const data = await read();
    const live = new Set<string>();
    for (const account of data.accounts) if (account.avatar) live.add(imageKey(account.avatar));
    for (const b of data.bookmarks) {
      for (const s of [b.snapshot, b.snapshot.quote]) {
        if (!s) continue;
        for (const url of [...s.media, s.avatar, s.videoPoster]) if (url) live.add(imageKey(url));
      }
    }
    for (const url of refs.keys()) if (!live.has(url)) refs.delete(url);
    await stageIndex(version, refs);
    await pruneImages(version, refs);
  });
}

/** 全削除は復元と同じロックの中でデータと画像を消す。 */
export function deleteWithImages(remove: () => Promise<void>) {
  return withRestoreLock(async () => {
    await remove();
    if (typeof indexedDB === 'undefined') return true;
    return useFiles('readwrite', (store) => store.clear()).then(() => true, () => false);
  });
}
