import type { Page } from './session';
import {
  browserScope, browserWrites, supportsWrite, type BrowserChange, type BulkEdit, type FolderEdit,
} from '../../src/shared/libraryAccess';
import { leafMemberFolders, MAX_FOLDER_DEPTH } from '../../src/shared/folderRules';
import { INBOX_ID } from '../../src/shared/libraryModels';
import { serverFill } from '../../src/shared/libraryFill';
import { collectionOrder } from '../../src/shared/ordering';

type Post = Page['posts'][number] & { position: number };
type Identity = Pick<Page, 'account' | 'serverId' | 'epoch'>;
type Cursor = { cursor: number; key: string | null };
type Meta = Cursor & Omit<Page, 'posts' | 'more'> & { incomplete?: boolean };
type Batch = Meta & { removed: string[]; posts: Post[]; more: boolean };

// フォルダ変更時の応答はツリー全体。空配列も削除結果として反映する。
function validTree(folders: Page['folders'], account: string) {
  const parents = new Map<string, string | undefined>();
  for (const folder of folders) {
    if (!folder || folder.accountId !== account || typeof folder.id !== 'string' || !folder.id ||
        folder.id === 'all' || parents.has(folder.id)) return false;
    if (folder.id === INBOX_ID && folder.parentId != null) return false;
    parents.set(folder.id, folder.parentId);
  }
  for (const folder of folders) {
    let parent = folder.parentId;
    let depth = 1;
    while (parent != null) {
      if (++depth > MAX_FOLDER_DEPTH || parent === INBOX_ID || !parents.has(parent)) return false;
      parent = parents.get(parent);
    }
  }
  return true;
}

/** 再送のたびに ID や基準版を作り直さない。認証情報は保存しない。 */
export type Pending = {
  operation: string;
  kind: BrowserChange;
  input: {
    tweetId?: string; handle?: string; folderIds?: string[]; name?: string; snapshot?: { text: string };
    parents?: string[][];
    collectedAt?: number; below?: string; belowGeneration?: string;
    edit?: FolderEdit;
    tweetIds?: string[]; add?: string[]; remove?: string[]; archived?: boolean; undo?: string;
  };
  base: Post['version'] | number | null;
  selection?: Identity;
  original?: string[];
  conflict?: boolean;
  deletion?: number;
  automatic?: boolean;
  runStartedAt?: number;
  failures?: number;
};
/** 所有者の選択による置換は未送信一覧の更新と同時に確定する。 */
export type Change = {
  add?: Pending;
  remove?: string;
  dismiss?: string;
  dismissUndo?: string;
  collect?: {
    handle: string;
    posts: (Pending['input'] & {
      tweetId: string;
      listIndex?: number;
      version?: Post['version'];
    })[];
    detail?: string | null;
    startedAt?: number;
    repair: boolean;
  };
};

/** 選択した時点の一覧で確定と取消の要求を作る。送信・再送時には作り直さない。 */
export function bulkChanges(page: Page, ids: string[], edit: BulkEdit) {
  if (!Number.isSafeInteger(page.cursor) || !ids.length || ids.length > 500 || new Set(ids).size !== ids.length) {
    throw new Error('400');
  }
  const { account, serverId, epoch } = page;
  const selection = { account, serverId, epoch };
  const tweetIds = [...ids];
  const { kind, ...fields } = structuredClone(edit);
  const add: Pending = {
    operation: crypto.randomUUID(), kind, selection, input: { tweetIds, ...fields }, base: page.cursor!,
  };
  const undo: Pending = {
    operation: crypto.randomUUID(), kind, selection, input: { tweetIds, undo: add.operation }, base: null,
  };
  return { add, undo };
}

const prefix = 'postshelf:sync:';

/** 保留の理由を最新の同期情報から求める。競合とは別に扱う。 */
export function holdReason(meta: Pick<Page, 'writes' | 'scopes'>, item: Pending) {
  const scope = browserScope(item.kind);
  if (!scope || scope === 'read' || !meta.scopes.includes(scope)) return 403;
  if ((item.kind === 'save' || item.kind === 'restore') &&
      item.input.folderIds?.length && !meta.scopes.includes('classify')) return 403;
  if (item.kind === 'bulkDelete' && item.input.undo && !meta.scopes.includes('save')) return 403;
  if (!supportsWrite(meta.writes, item.kind, item.input)) return 409;
}

function databaseName(api: Pick<Transport, 'identity' | 'endpoint'>) {
  const { account, serverId, epoch } = api.identity;
  return prefix + JSON.stringify([api.endpoint, serverId, epoch, account]);
}

/** 自動取り込みと全文補完では、表示順や検索条件に依存せず同期済みのデータを読む。 */
export async function cached<T>(
  api: Pick<Transport, 'identity' | 'endpoint' | 'check'>,
  read: (posts: IDBObjectStore) => IDBRequest<T>,
) {
  await api.check();
  const db = await open(databaseName(api));
  try {
    const result = await request(read(db.transaction('posts').objectStore('posts')));
    await api.check();
    return result;
  } finally {
    db.close();
  }
}

type Transport = {
  changed?: () => void;
  granted?: string[];
  identity: Identity;
  endpoint: string;
  check: () => Promise<void>;
  pull: (after: number | null, key: string | null) => Promise<Batch>;
  push: (item: Pending, writeApi: number | undefined) => Promise<void | { id?: string }>;
};

function request<T>(req: IDBRequest<T>) {
  return new Promise<T>((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

async function open(name: string) {
  const req = indexedDB.open(name, 1);
  req.onupgradeneeded = () => {
    req.result.createObjectStore('state');
    req.result.createObjectStore('posts', { keyPath: 'tweetId' });
  };
  return request(req);
}

/** 端末の複製だけを列挙する。不正な名前や別形式のデータベースには触れない。 */
export async function replicaTargets() {
  const targets = [];
  for (const { name } of await indexedDB.databases()) {
    if (!name?.startsWith(prefix)) continue;
    try {
      const key = JSON.parse(name.slice(prefix.length));
      if (!Array.isArray(key) || key.length !== 4 || key.some(v => typeof v !== 'string' || !v)) continue;
      const [endpoint, serverId, epoch, account] = key as string[];
      const identity = { serverId, epoch, account };
      if (databaseName({ endpoint, identity }) === name) targets.push({ endpoint, ...identity });
    } catch {
      continue;
    }
  }
  return targets;
}

/** 確認後の新しい操作を巻き込まないよう、同期と同じロックで再読込と消去を行う。 */
export async function withReplica<T>(target: Identity & { endpoint: string }, run: (
  snapshot: { pending: string[]; cursor?: number; handle?: string; posts: number }, erase: () => Promise<void>,
) => Promise<T>) {
  const name = databaseName({ endpoint: target.endpoint, identity: target });
  return navigator.locks.request(name, async () => {
    if (!(await indexedDB.databases()).some(db => db.name === name)) throw new Error('409');
    const db = await open(name);
    try {
      const tx = db.transaction(['state', 'posts']);
      const state = tx.objectStore('state');
      const [pending, meta, posts] = await Promise.all([
        request<Pending[] | undefined>(state.get('pending')),
        request<Meta | undefined>(state.get('meta')),
        request(tx.objectStore('posts').count()),
      ]);
      const snapshot = { pending: (pending ?? []).map(p => p.operation), cursor: meta?.cursor, handle: meta?.handle, posts };
      return await run(snapshot, async () => {
        db.close();
        await request(indexedDB.deleteDatabase(name));
      });
    } finally {
      db.close();
    }
  });
}

/** 復元後に自動再送できなくなる操作を切り替え前に知らせる。 */
export async function pendingCount(endpoint: string, identity: Identity) {
  const db = await open(databaseName({ endpoint, identity }));
  try {
    const pending = await request<Pending[] | undefined>(db.transaction('state').objectStore('state').get('pending'));
    return pending?.length ?? 0;
  } finally {
    db.close();
  }
}

/** 登録解除済みの複製も含め、復元前の同じ保存先だけを数える。 */
export async function pendingAccounts(endpoint: string, serverId: string, epoch: string) {
  const rows: { account: string; count: number }[] = [];
  for (const { name } of await indexedDB.databases()) {
    if (!name?.startsWith(prefix)) continue;
    let key: unknown;
    try {
      key = JSON.parse(name.slice(prefix.length));
    } catch {
      continue;
    }
    if (!Array.isArray(key) || typeof key[3] !== 'string') continue;
    const identity = { serverId, epoch, account: key[3] };
    if (databaseName({ endpoint, identity }) !== name) continue;
    const count = await pendingCount(endpoint, identity);
    if (count) rows.push({ account: identity.account, count });
  }
  return rows;
}

function rejected(error: unknown): error is Error {
  return error instanceof Error && error.message !== '401' && /^[45]\d\d$/.test(error.message);
}

// カーソルだけ進んだり、初期取得の途中を一覧として表示したりしない。
function commit(db: IDBDatabase, changes: (state: IDBObjectStore, posts: IDBObjectStore) => void) {
  return new Promise<void>((resolve, reject) => {
    const tx = db.transaction(['state', 'posts'], 'readwrite', { durability: 'strict' });
    tx.oncomplete = () => resolve();
    tx.onabort = () => reject(tx.error ?? new Error('ABORT'));
    try {
      changes(tx.objectStore('state'), tx.objectStore('posts'));
    } catch (error) {
      tx.abort();
      reject(error);
    }
  });
}

function members(meta: Meta, post: Post) {
  return leafMemberFolders(meta.folders, post.folderIds).map(f => f.id).filter(id => id !== INBOX_ID);
}

// 同じ世代で双方とも追加のみの場合に限って和集合にする。解除を推測で上書きしない。
function merge(item: Pending, meta: Meta, post?: Post): Pending | undefined {
  if (!post || post.archived || item.kind !== 'classify' || !item.original ||
      typeof item.base !== 'object' || item.base?.generation !== post.version.generation) return;
  const remote = members(meta, post);
  const local = item.input.folderIds!;
  if (!item.original.every(id => remote.includes(id) && local.includes(id))) return;
  return {
    ...item, operation: crypto.randomUUID(), base: post.version, original: remote,
    input: { ...item.input, folderIds: [...new Set([...remote, ...local])] },
  };
}

// 作成・移動・削除の基準はアカウント全体。先行する自分の書き込みでも位置が進む。
function structural(item: Pending) {
  return item.kind === 'folder' && item.input.edit?.action !== 'edit';
}

function overlaps(prior: Pending, next: Pending) {
  // 競合済みの一括・フォルダ操作は自動再送も置換もしない。後続の個別操作を止めない。
  if (prior.conflict && (prior.kind === 'folder' || prior.input.tweetIds)) return false;
  if (structural(prior) || (structural(next) && !prior.conflict)) return true;
  const previous = prior.input.tweetIds ?? (prior.input.tweetId ? [prior.input.tweetId] : []);
  if (next.input.tweetId) return previous.includes(next.input.tweetId);
  if (next.input.tweetIds) return next.input.tweetIds.some(id => previous.includes(id));
  const a = prior.input.edit;
  const b = next.input.edit;
  return a?.action === 'edit' && b?.action === 'edit' && a.id === b.id;
}

type SkipNotice = { id: string; count: number; edits: number; tweetId: string; reason: 'pending' | 'conflict' };

function canReplace(target: Pending, next: Pending) {
  if (next.operation === target.operation || !target.input.tweetId || next.input.tweetId !== target.input.tweetId) {
    return false;
  }
  if (target.kind === 'save' || target.kind === 'restore') {
    return !!target.deletion && next.kind === 'restore' && next.base === target.deletion;
  }
  return (target.kind === 'delete' || target.kind === 'classify') && next.kind === target.kind;
}

/** アカウント内でだけ未送信操作と現在のサーバー側の内容を比較する。 */
export type Replica = {
  createdId?: string;
  resumed?: Pending[];
  page: Page;
  pending: Pending[];
  notice?: SkipNotice;
  skipped?: string[];
  remote: Record<string, Post | undefined>;
  offline: boolean;
};

/** 端末内の複数画面を直列化し、再起動後も最後に確定したページから再開する。 */
export async function synchronize(
  api: Transport,
  filters: {
    query: string; folder: string; offset: number; metadataOnly?: boolean; archived?: boolean; overview?: boolean | Page;
    manager?: true | Page; visibleIds?: string[];
  },
  change?: Change,
): Promise<Replica> {
  const { account, serverId, epoch } = api.identity;
  const name = databaseName(api);
  if (filters.overview && change) throw new Error('403');
  return navigator.locks.request(name, async () => {
    await api.check();
    const db = await open(name);
    try {
      const read = (store: string) => db.transaction(store).objectStore(store);
      const get = (id: string) => request<Post | undefined>(read('posts').get(id));
      let meta: Meta | undefined = await request(read('state').get('meta'));
      const previousCursor = meta?.cursor;
      const previousKey = meta?.key;
      // 同じ固定 ID に権限を狭めて再登録した直後は、旧キャッシュの権限を使わない。
      const allowed = (scopes: string[]) => scopes.filter(scope => !api.granted || api.granted.includes(scope));
      if (meta && meta.api !== 1) throw new Error('409');
      if (meta) meta.scopes = allowed(meta.scopes);
      const writeApi = () => meta?.writes === undefined ? undefined : browserWrites.version;
      let resumed: Pending[] = await request(read('state').get('resumed')) ?? [];
      let pending: Pending[] = await request(read('state').get('pending')) ?? [];
      // 登録の再確認から IDB の確定まで解除・再登録を待たせる。通信中は端末ロックを持たない。
      const guardedCommit = (changes: Parameters<typeof commit>[1]) => navigator.locks.request('device', async () => {
        await api.check();
        await commit(db, changes);
      });
      let passiveWrite = false;
      let notice: SkipNotice | undefined = await request(read('state').get('notice'));
      const skipped = new Set<string>();
      const skip = (tweetId: string, reason: SkipNotice['reason'], edit: boolean) => {
        notice = {
          id: crypto.randomUUID(), tweetId, reason,
          count: (notice?.count ?? 0) + Number(!edit),
          edits: (notice?.edits ?? 0) + Number(edit),
        };
      };
      const persist = () => guardedCommit(state => {
        state.put(pending, 'pending');
        if (resumed.length) state.put(resumed, 'resumed');
        else state.delete('resumed');
        if (notice) state.put(notice, 'notice');
        else state.delete('notice');
      });
      if (change) {
        if (change.dismissUndo) resumed = resumed.filter(item => item.operation !== change.dismissUndo);
        if (change.dismiss && notice?.id === change.dismiss) notice = undefined;
        if (change.collect) {
          if (pending.some(item => !item.conflict && structural(item))) throw new Error('PENDING');
          const { handle, posts, repair, startedAt } = change.collect;
          if (!meta || meta.handle !== handle || !meta.scopes.includes('save')) throw new Error('403');
          const queued = new Map<string, Pending>();
          for (const item of pending) {
            if (item.input.tweetId) queued.set(item.input.tweetId, item);
            if (item.conflict) continue;
            for (const id of item.input.tweetIds ?? []) queued.set(id, item);
          }
          for (const { tweetId, snapshot } of posts) {
            const prior = queued.get(tweetId);
            if (!snapshot || !prior || skipped.has(tweetId)) continue;
            // 同じ取り込みの再試行なら既に受け付けた保存を使う。補完の見送りは別に数える。
            if (!repair && prior.automatic && !prior.conflict &&
                startedAt !== undefined && prior.runStartedAt === startedAt) continue;
            skipped.add(tweetId);
            if (change.collect.detail === undefined) skip(tweetId, 'pending', repair);
          }
          const saved = new Map<string, Post>();
          for (const id of new Set(posts.map(p => p.tweetId))) {
            const post = await get(id);
            if (post) saved.set(id, post);
          }
          const enqueue = (
            kind: BrowserChange, input: Pending['input'] & { tweetId: string }, base: Pending['base'],
          ) => {
            if (!supportsWrite(meta?.writes, kind, input)) throw new Error('409');
            const item: Pending = { operation: crypto.randomUUID(), kind, input, base, automatic: true };
            if (startedAt !== undefined) item.runStartedAt = startedAt;
            pending.push(item);
            queued.set(input.tweetId, item);
          };
          if (repair) {
            for (const { tweetId, snapshot: candidate, version } of posts) {
              const snapshot = candidate as Post['snapshot'] | undefined;
              const prior = saved.get(tweetId);
              if (snapshot && prior && !prior.archived && !queued.has(tweetId)) {
                const old = prior.snapshot;
                if (old.handle !== snapshot.handle) continue;
                if (version && (version.generation !== prior.version.generation ||
                    version.revision !== prior.version.revision)) continue;
                // 一覧の断片や別の翻訳で本文を置き換えない。詳細ページの全文だけを採用する。
                const complete = (!version || change.collect.detail === tweetId) && (!old.text || old.truncated) &&
                  !snapshot.truncated && !!snapshot.text && (!old.translated || snapshot.translated);
                if (!complete && !Object.keys(serverFill(old, snapshot)).length) continue;
                const next = complete ? snapshot : {
                  ...snapshot, text: '', segments: undefined, truncated: true as const, translated: old.translated,
                };
                enqueue('enrich', { handle, tweetId, snapshot: next }, prior.version);
                passiveWrite = true;
              }
            }
          } else {
            if (typeof startedAt !== 'number' || !Number.isSafeInteger(startedAt)) throw new Error('400');
            const { order, corrections } = collectionOrder(posts, startedAt, id => {
              // 切断中の前回末尾は日時の基準にだけ使い、未確定の投稿を補正しない。
              const item = queued.get(id);
              if (!item) return saved.get(id);
              const savedAt = item.input.collectedAt ?? saved.get(id)?.savedAt;
              if (savedAt !== undefined) return { savedAt, folderIds: [] };
            });
            for (const { tweetId, below, savedAt } of corrections) {
              const lower = saved.get(below);
              if (!lower || queued.has(tweetId)) continue;
              enqueue('order', {
                handle, tweetId, below, belowGeneration: lower.version.generation, collectedAt: savedAt,
              }, saved.get(tweetId)!.version);
            }
            for (const { tweetId, snapshot } of posts) {
              const collectedAt = order.get(tweetId);
              if (snapshot && collectedAt !== undefined && !queued.has(tweetId)) {
                enqueue('save', { handle, tweetId, snapshot, collectedAt }, null);
              }
            }
          }
        }
        if (change.remove) {
          const target = pending.find(item => item.operation === change.remove);
          if (!target || (!target.conflict && (change.add || !meta || !holdReason(meta, target)))) {
            throw new Error('409');
          }
          const next = change.add;
          if (next && !canReplace(target, next)) throw new Error('409');
          pending.splice(pending.indexOf(target), 1);
        }
        if (change.add) {
          const scope = browserScope(change.add.kind);
          if (!scope || scope === 'read' || (api.granted && !api.granted.includes(scope))) throw new Error('403');
          const id = change.add.input.tweetId;
          let item = change.add;
          if (pending.some(prior => overlaps(prior, item))) throw new Error('PENDING');
          if (item.kind === 'folder' || item.kind.startsWith('bulk')) {
            if (!meta || meta.key !== null || meta.incomplete) throw new Error('409');
          }
          if (item.kind.startsWith('bulk')) {
            const target = item.selection;
            if (!target || target.account !== account || target.serverId !== serverId || target.epoch !== epoch) {
              throw new Error('409');
            }
            if (!meta || !meta.scopes.includes(scope) ||
                (item.kind === 'bulkDelete' && item.input.undo && !meta.scopes.includes('save'))) throw new Error('403');
          }
          // 端末が見ていた木で祖先を除く。送信時には移動済みかもしれない。未知の ID は黙って消さない。
          if (item.kind === 'classify' && meta && item.input.folderIds && !item.input.parents) {
            const folders = meta.folders;
            const known = new Set(folders.map(folder => folder.id));
            const selected = (ids: string[]) => {
              if (!ids.every(id => known.has(id))) return ids;
              const leaves = new Set(leafMemberFolders(folders, ids).map(folder => folder.id));
              return ids.filter(id => leaves.has(id));
            };
            item = {
              ...item,
              input: { ...item.input, folderIds: selected(item.input.folderIds) },
              ...(item.original && { original: selected(item.original) }),
            };
          }
          if (id && item.kind === 'save') {
            const existing = await get(id);
            if (existing && item.input.folderIds) throw new Error('409');
            if (existing) item = { ...item, kind: 'enrich', base: existing.version };
          }
          if (meta && !supportsWrite(meta.writes, item.kind, item.input)) throw new Error('409');
          if (pending.some(prior => prior.operation === item.operation)) throw new Error('PENDING');
          // 拒否応答が古くても、呼び出し元の操作に競合や失敗回数を書き戻さない。
          if (item.input.undo) resumed = resumed.filter(entry => entry.input.undo !== item.input.undo);
          pending.push(structuredClone(item));
        }
        await persist();
      }

      async function pull() {
        let reset = false;
        for (;;) {
          await api.check();
          let batch: Batch;
          try {
            batch = await api.pull(meta?.cursor ?? null, meta?.key ?? null);
          } catch (error) {
            if (!(error instanceof Error) || error.message !== '410' || reset) throw error;
            reset = true;
            meta = undefined;
            for (const item of pending) item.conflict = true;
            await persist();
            continue;
          }
          const { key, cursor, handle, folders, scopes, api: version } = batch;
          if (batch.account !== account || batch.serverId !== serverId || batch.epoch !== epoch || version !== 1 ||
              !Number.isSafeInteger(cursor) || cursor < (meta?.cursor ?? 0) ||
              (batch.more && meta && cursor === meta.cursor && key === meta.key) ||
              batch.posts.some(post => post.accountId !== account) ||
              (folders === undefined ? !meta : !Array.isArray(folders) || !validTree(folders, account))) {
            throw new Error('409');
          }
          const next: Meta = { account, serverId, epoch, handle, cursor, key, scopes: allowed(scopes), api: version,
            backupWarning: batch.backupWarning === true,
            incomplete: batch.more, writes: batch.writes, folders: folders ?? meta!.folders };
          await guardedCommit((state, posts) => {
            if (!meta) posts.clear();
            for (const post of batch.posts) posts.put(post);
            for (const id of batch.removed) posts.delete(id);
            state.put(next, 'meta');
          });
          meta = next;
          if (!batch.more) return;
        }
      }

      let offline = false;
      let createdId: string | undefined;
      // 不確実な応答は同じ ID で再試行する。恒久的なエラーで後続の操作を止めない。
      async function defer(item: Pending, error: Error) {
        if (error.message.startsWith('5')) item.failures = (item.failures ?? 0) + 1;
        if (!item.failures || item.failures >= 3 || !error.message.startsWith('5')) item.conflict = true;
        await persist();
      }
      const acknowledged = new Set<Pending>();
      const superseded: Pending[] = [];
      try {
        await pull();
        // 読み取り専用の呼び出しでは差分だけを受信する。
        for (const item of filters.overview ? [] : [...pending]) {
          if (item.conflict) continue;
          await api.check();
          // 片側更新中は未対応の操作を元の ID のまま保留する。
          if (holdReason(meta!, item)) continue;
          try {
            const result = await api.push(item, writeApi());
            if (change?.add?.operation === item.operation && item.input.edit?.action === 'create') {
              createdId = result?.id;
            }
          } catch (error) {
            if (!rejected(error)) throw error;
            if (error.message !== '409') {
              await defer(item, error);
              continue;
            }
            await pull();
            if (item.conflict || holdReason(meta!, item)) continue;
            const post = item.input.tweetId ? await get(item.input.tweetId) : undefined;
            if (post && !post.archived && item.kind === 'classify' &&
                typeof item.base === 'object' && item.base?.generation === post.version.generation) {
              const ids = members(meta!, post);
              if (ids.length === item.input.folderIds!.length && ids.every(id => item.input.folderIds!.includes(id))) {
                acknowledged.add(item);
                continue;
              }
            }
            // 自動取り込みは他の端末の保存・削除を取り消さない。
            if (item.automatic) {
              superseded.push(item);
              acknowledged.add(item);
              continue;
            }
            const merged = post ? merge(item, meta!, post) : undefined;
            if (merged) {
              pending[pending.indexOf(item)] = merged;
              await persist();
              try {
                await api.check();
                await api.push(merged, writeApi());
              } catch (retry) {
                if (!rejected(retry)) throw retry;
                await defer(merged, retry);
                continue;
              }
              acknowledged.add(merged);
            } else {
              item.conflict = true;
              if ('deletion' in error && typeof error.deletion === 'number') item.deletion = error.deletion;
              await persist();
              continue;
            }
          }
          acknowledged.add(item);
        }
        // 送信後の取得に失敗した場合も、次回は同じ操作 ID で結果を確認する。
        if (acknowledged.size) {
          await pull();
          // 応答後の再取得が失敗した場合、次回の再送で二重に数えない。
          for (const item of superseded) {
            const id = item.input.tweetId!;
            skip(id, 'conflict', item.kind !== 'save');
            skipped.add(id);
          }
          // 他の画面・再起動後の再送でも、確認済みの取消と未送信の除去を同時に記録する。
          for (const item of acknowledged) {
            if (item.operation === change?.add?.operation || !item.kind.startsWith('bulk') ||
                !item.input.tweetIds || item.input.undo) continue;
            resumed.push({
              kind: item.kind, selection: item.selection, operation: crypto.randomUUID(), base: null,
              input: { tweetIds: item.input.tweetIds, undo: item.operation },
            });
          }
          pending = pending.filter(entry => !acknowledged.has(entry));
          await persist();
        }
      } catch (error) {
        if (!(error instanceof Error && (error.message === 'OFFLINE' || /^5\d\d$/.test(error.message))) ||
            !meta || (meta.key !== null && !filters.manager)) throw error;
        offline = true;
      }
      await api.check();
      if (!meta) throw new Error('409');
      const edited = change && (change.collect?.detail === undefined || passiveWrite);
      if (meta.cursor !== previousCursor || meta.key !== previousKey || edited || acknowledged.size) api.changed?.();
      const remote: Replica['remote'] = {};
      if (!filters.overview) {
        for (const item of pending) {
          if (item.input.tweetId) remote[item.operation] = await get(item.input.tweetId);
        }
        await api.check();
      }
      const last = filters.overview || filters.manager;
      if (last) {
        const details = filters.manager
          ? { pending, resumed, remote, offline, notice, createdId }
          : { pending: [], remote, offline };
        if (meta.key !== null || (filters.manager && meta.incomplete)) {
          if (!filters.manager || last === true || last.account !== account || last.serverId !== serverId ||
              last.epoch !== epoch || last.handle !== meta.handle || last.overviewCursor === undefined) {
            throw new Error(offline && filters.manager ? 'OFFLINE' : '409');
          }
          return { page: last, ...details };
        }
        if (filters.visibleIds) {
          const found = await Promise.all(filters.visibleIds.map(get));
          const posts = found.filter((p): p is Post => !!p);
          await api.check();
          return { page: { ...meta, posts, more: false }, ...details };
        }
        // 通常のページには overviewCursor がない。全件を取得済みの同じ複製だけを再利用する。
        if (last !== true && last.overviewCursor === meta.cursor && last.account === account &&
            last.serverId === serverId && last.epoch === epoch && last.handle === meta.handle) {
          return { page: filters.manager ? { ...last, scopes: meta.scopes, writes: meta.writes, backupWarning: meta.backupWarning } : last, ...details };
        }
        // 25 件のページをつなぐ間に版が混ざらないよう、同じロック内で一覧と集計の元を一度に読む。
        const posts: Post[] = await request(read('posts').getAll());
        posts.sort((a, b) => a.position - b.position);
        await api.check();
        const page = { ...meta, posts, more: false, overviewCursor: meta.cursor };
        return { page, ...details };
      }
      const { query, folder, offset } = filters;
      const terms = query.normalize('NFKC').toLowerCase().split(/\s+/).filter(Boolean);
      const rows: Post[] = filters.metadataOnly ? [] : await request(read('posts').getAll());
      const posts = rows.filter(post => {
        if (!!post.archived !== !!filters.archived || folder && !post.folderIds.includes(folder)) return false;
        if (!terms.length) return true;
        const { text, handle, author, quote } = post.snapshot;
        const haystack = [text, handle, author, quote?.text, quote?.author, quote?.handle]
          .join(' ').normalize('NFKC').toLowerCase();
        return terms.every(term => haystack.includes(term));
      }).sort((a, b) => {
        if (filters.archived) return (b.archivedAt ?? 0) - (a.archivedAt ?? 0) || a.position - b.position;
        return b.savedAt - a.savedAt || a.position - b.position;
      });
      await api.check();
      return { page: { ...meta, posts: posts.slice(offset, offset + 25), more: posts.length > offset + 25 },
        pending, remote, offline, notice, skipped: [...skipped] };
    } finally {
      db.close();
    }
  });
}
