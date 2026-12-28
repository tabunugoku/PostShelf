import { createHash, randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { serverFill } from '../../src/shared/libraryFill.ts';
import type { BulkCommand, FolderEdit } from '../../src/shared/libraryAccess.ts';
import {
  ancestors, canParent, descendants, flattenFolders, normalizeFolderIds, rankFolders,
  reparentedFolderResolver, withAncestorResolver, withoutDeletedFolders, withoutDescendants, withoutDescendantsResolver,
} from '../../src/shared/folderRules.ts';
import {
  mergeAssignedPost, preparePost,
  withInboxFolder,
  type AccountLibrary,
  type NewFolder,
  type SavePost,
} from '../../src/shared/library.ts';
import { COLORS, FOLDER_ICON, ICONS, INBOX_ID, type Bookmark, type Folder } from '../../src/shared/libraryModels.ts';
import { resolveHandle } from './accounts.ts';
import { transaction } from './transaction.mjs';
import { APPLICATION_ID, SCHEMA, VERSION } from './schema.mjs';

function initialize(db: DatabaseSync) {
  transaction(db, () => {
    const id = db.prepare('PRAGMA application_id').get()?.application_id;
    const version = db.prepare('PRAGMA user_version').get()?.user_version;
    if (id === APPLICATION_ID && version === VERSION) return;
    if (id === APPLICATION_ID && (version === 2 || version === 3 || version === 4)) throw new Error('MIGRATION_REQUIRED');
    // 移行手順がない版や他のアプリの DB を初期化しない。
    if (id !== 0 || version !== 0 || db.prepare('SELECT 1 FROM sqlite_schema LIMIT 1').get()) {
      throw new Error('UNSUPPORTED_DATABASE');
    }
    db.exec(SCHEMA);
    db.prepare('INSERT INTO metadata VALUES (?, ?)').run(randomUUID(), randomUUID());
  });
}

function checkId(id: string) {
  if (!id || typeof id !== 'string' || id.includes('\0') || Buffer.from(id).toString() !== id) {
    throw new Error('INVALID_ID');
  }
}

function readFolders(db: DatabaseSync, account: string): Folder[] {
  return db.prepare('SELECT data FROM folders WHERE account = ? ORDER BY rowid')
    .all(account).map((row) => JSON.parse(String(row.data)));
}

function visibleFolders(db: DatabaseSync, account: string) {
  const folders = readFolders(db, account);
  return [
    ...folders.filter(f => f.id === INBOX_ID),
    ...flattenFolders(folders.filter(f => f.id !== INBOX_ID)).map(row => row.folder),
  ];
}

function cursorOf(db: DatabaseSync, account: string) {
  return Number(db.prepare('SELECT max(seq) AS n FROM changes WHERE account = ?').get(account)!.n);
}

// 所属は正規化した表だけを正本とし、操作結果は応答時点の配列を保つ。
const SELECT_POSTS = `
  SELECT p.data, (
    SELECT json_group_array(m.folder ORDER BY m.position)
    FROM memberships m WHERE m.account = p.account AND m.tweet = p.tweet
  ) AS ids FROM posts p WHERE p.account = ?
`;

function toPost(row: Record<string, unknown>): Bookmark {
  return { ...JSON.parse(String(row.data)), folderIds: JSON.parse(String(row.ids)) };
}

function readPost(db: DatabaseSync, account: string, tweet: string): Bookmark | undefined {
  checkId(tweet);
  const row = db.prepare(SELECT_POSTS + ' AND p.tweet = ?').get(account, tweet);
  return row && toPost(row);
}

function recordChange(db: DatabaseSync, account: string, kind: 'create' | 'save' | 'delete', target: string) {
  db.prepare('INSERT INTO changes(account, kind, target) VALUES (?, ?, ?)').run(account, kind, target);
}

function insertFolder(db: DatabaseSync, account: string, folder: Folder) {
  db.prepare('INSERT INTO folders VALUES (?, ?, ?, ?)').run(
    account, folder.id, folder.parentId ?? null, JSON.stringify(folder),
  );
  recordChange(db, account, 'create', folder.id);
}

function appearance(input: NewFolder, inbox = false) {
  const name = input.name.trim();
  const icon = input.icon ?? FOLDER_ICON;
  const { color } = input;
  if ((!name && !inbox) || !(ICONS as readonly string[]).includes(icon)) throw new Error('INVALID_FOLDER');
  if (color !== undefined && !(COLORS as readonly string[]).includes(color)) throw new Error('INVALID_COLOR');
  return { name, icon, color };
}

function create(db: DatabaseSync, account: string, input: NewFolder): Folder {
  const folders = readFolders(db, account);
  const { name, icon, color } = appearance(input);
  const { parentId } = input;
  if (parentId !== undefined) {
    checkId(parentId);
    if (virtual(parentId)) throw new Error('INVALID_PARENT');
  }
  if (!canParent(folders, undefined, parentId, account)) throw new Error('INVALID_PARENT');
  const order = folders.filter((f) => f.parentId === parentId).reduce((max, f) => Math.max(max, f.order), -1) + 1;
  const folder: Folder = {
    id: randomUUID(), name, icon, order, accountId: account,
    ...(parentId ? { parentId } : {}),
    ...(color ? { color } : {}),
  };
  insertFolder(db, account, folder);
  return folder;
}

function save(db: DatabaseSync, account: string, input: SavePost, collectedAt?: number): Bookmark {
  const prev = readPost(db, account, input.tweetId);
  const folders = readFolders(db, account);
  const post = preparePost(account, folders, prev, input);
  if (!prev && collectedAt !== undefined) post.savedAt = collectedAt;
  if (post.archived) return post;
  return storePost(db, account, post, folders);
}

function storePost(db: DatabaseSync, account: string, post: Bookmark, folders = readFolders(db, account)): Bookmark {
  if (post.folderIds.includes(INBOX_ID) && !folders.some((f) => f.id === INBOX_ID)) {
    const inbox = withInboxFolder(folders, account).at(-1)!;
    insertFolder(db, account, inbox);
  }
  const { folderIds, ...data } = post;
  db.prepare(`
    INSERT INTO posts VALUES (?, ?, ?, 1, ?)
    ON CONFLICT(account, tweet) DO UPDATE SET data = excluded.data, revision = posts.revision + 1
  `).run(account, post.tweetId, randomUUID(), JSON.stringify(data));
  db.prepare('DELETE FROM memberships WHERE account = ? AND tweet = ?').run(account, post.tweetId);
  const insert = db.prepare('INSERT INTO memberships VALUES (?, ?, ?, ?)');
  folderIds.forEach((folder, position) => insert.run(account, post.tweetId, folder, position));
  recordChange(db, account, 'save', post.tweetId);
  return post;
}

const virtual = (id: string) => id === 'all' || id === '@recent' || id === '@archive';

function editTree(db: DatabaseSync, account: string, edit: FolderEdit, base: number): Folder {
  // 削除確認後に増えた子や所属も保護するため、投稿を含む一覧の位置を照合する。
  const cursor = cursorOf(db, account);
  if (base !== cursor) {
    // 見た目だけの編集は、対象に変更がなく履歴で照合できる場合に限り受け付ける。
    if (edit.action !== 'edit' || !Number.isSafeInteger(base) || base < 0 || base > cursor ||
        db.prepare('SELECT 1 FROM sync_limits WHERE account = ? AND floor > ?').get(account, base) ||
        db.prepare(`SELECT 1 FROM changes WHERE account = ? AND target = ? AND seq > ?
          AND kind IN ('create','folder-move','folder-update','folder-delete')`).get(account, edit.id, base)) {
      throw new Error('STALE_FOLDER');
    }
  }
  if (edit.action === 'create') {
    return create(db, account, {
      name: edit.name, icon: edit.icon, color: edit.color ?? undefined, parentId: edit.parentId ?? undefined,
    });
  }
  const folders = readFolders(db, account);
  const target = folders.find(folder => folder.id === edit.id);
  if (!target || virtual(target.id)) throw new Error('UNKNOWN_FOLDER');
  const update = db.prepare('UPDATE folders SET parent = ?, data = ? WHERE account = ? AND id = ?');
  function write(folder: Folder) {
    update.run(folder.parentId ?? null, JSON.stringify(folder), account, folder.id);
  }
  if (edit.action === 'edit') {
    const style = { name: edit.name, icon: edit.icon, color: edit.color ?? undefined };
    const next = { ...target, ...appearance(style, target.id === INBOX_ID) };
    if (edit.color === null) delete next.color;
    write(next);
    return next;
  }
  if (target.id === INBOX_ID) throw new Error('INVALID_FOLDER');
  const affected = [target, ...descendants(folders, target.id)];
  const ids = new Set(affected.map(f => f.id));
  let next: Folder[];
  let resolve: (ids: readonly string[]) => string[];
  if (edit.action === 'move') {
    const { orderedIds, parentId } = edit;
    const known = new Set(folders.map(f => f.id));
    if ((parentId !== null && (!parentId || virtual(parentId))) || !canParent(folders, target.id, parentId, account) ||
        new Set(orderedIds).size !== orderedIds.length || !orderedIds.includes(target.id) ||
        orderedIds.some(id => virtual(id) || !known.has(id))) throw new Error('INVALID_PARENT');
    const old = ancestors(folders, target.id).map(f => f.id);
    if (parentId === null) delete target.parentId;
    else target.parentId = parentId;
    next = rankFolders(folders, orderedIds);
    resolve = reparentedFolderResolver(next, target.id, old);
    for (const folder of next) write(folder);
  } else if (edit.action === 'delete') {
    next = folders.filter(f => !ids.has(f.id));
    resolve = current => normalizeFolderIds(withoutDeletedFolders(current, ids));
  } else throw new Error('INVALID_REQUEST');

  // 所属の更新中に検索結果が変わらないよう、対象の投稿 ID を先に確定する。
  const tweets = db.prepare(`
    SELECT DISTINCT tweet FROM memberships WHERE account = ? AND folder IN (SELECT value FROM json_each(?))
  `).all(account, JSON.stringify([...ids]));
  for (const { tweet } of tweets) {
    const post = readPost(db, account, String(tweet))!;
    const folderIds = resolve(post.folderIds);
    if (JSON.stringify(folderIds) === JSON.stringify(post.folderIds)) continue;
    if (folderIds.includes(INBOX_ID) && !next.some(f => f.id === INBOX_ID)) {
      next = [...next, { id: INBOX_ID, name: '', icon: 'ti-star', order: 0, accountId: account }];
      insertFolder(db, account, next.at(-1)!);
    }
    storePost(db, account, { ...post, folderIds }, next);
  }
  if (edit.action === 'delete') {
    // 親と子を一文で削除し、外部キーを文末で検査する。
    db.prepare('DELETE FROM folders WHERE account = ? AND id IN (SELECT value FROM json_each(?))')
      .run(account, JSON.stringify([...ids]));
    return target;
  }
  return next.find(f => f.id === target.id)!;
}

type Version = { generation: string; revision: number };
type Binding = { handle: string; serverId: string; epoch: string };
type BulkReceipt = {
  agent?: { updated: number; missingTweetIds: string[]; skippedArchivedIds?: string[] };
  accountId: string;
  tweetId: string;
  bulk?: {
    binding: Binding;
    kind: BulkCommand['edit']['kind'];
    tweetIds: string[];
    cursor: number;
    before: (Pick<Bookmark, 'tweetId' | 'folderIds' | 'archived' | 'archivedAt'> & { deleted?: Bookmark; position?: number })[];
  };
};

/** 一括操作で基準版が一致しなかった最初の投稿。 */
export class StaleAgentPost extends Error {
  readonly tweetId: string;
  constructor(tweetId: string) {
    super('STALE_POST');
    this.tweetId = tweetId;
  }
}

/** 常駐 MCP のみ。版は投稿 ID と同順で、未取得の投稿は null に限る。 */
export type AgentBatch = {
  kind: 'agentBatch';
  action: 'add' | 'remove' | 'archive' | 'unarchive';
  tweetIds: string[];
  versions: (Version | null)[];
  folderIds: string[];
};

type Operation =
  | AgentBatch
  | BulkCommand
  | { kind: 'folder'; input: { edit: FolderEdit }; base: number }
  | { kind: 'archive' | 'unarchive'; input: { tweetId: string }; base: Version }
  | { kind: 'add' | 'remove'; input: { tweetId: string; folderIds: string[] }; base: Version }
  | { kind: 'delete'; input: { tweetId: string }; base: Version }
  | { kind: 'restore'; input: SavePost; parents?: string[][]; base: null; deletion: number }
  | { kind: 'enrich'; input: SavePost; base: Version }
  | { kind: 'create'; input: NewFolder }
  | { kind: 'save'; input: SavePost; parents?: string[][]; base?: Version | null; collectedAt?: number }
  | { kind: 'order'; base: Version;
      input: { tweetId: string; below: string; belowGeneration: string; collectedAt: number } }
  | { kind: 'classify'; parents?: string[][]; input: Pick<SavePost, 'tweetId' | 'folderIds'>; base: Version };

function deletePost(db: DatabaseSync, account: string, tweetId: string) {
  db.prepare('DELETE FROM memberships WHERE account = ? AND tweet = ?').run(account, tweetId);
  db.prepare('DELETE FROM posts WHERE account = ? AND tweet = ?').run(account, tweetId);
  recordChange(db, account, 'delete', tweetId);
}

function editPost(db: DatabaseSync, account: string, command: Extract<Operation, { kind: 'add' | 'remove' | 'archive' | 'unarchive' }>) {
  const { tweetId } = command.input;
  const post = readPost(db, account, tweetId);
  if (!post) throw new Error('STALE_POST');
  if ('folderIds' in command.input) {
    if (post.archived) throw new Error('STALE_POST');
    const folders = readFolders(db, account);
    const ids = command.input.folderIds;
    if (ids.some(id => id === INBOX_ID || !folders.some(f => f.id === id))) throw new Error('UNKNOWN_FOLDER');
    const add = command.kind === 'add';
    if (ids.every(id => post.folderIds.includes(id) === add)) return post;
    const folderIds = add
      ? [...post.folderIds, ...ids]
      : withoutDescendants(post.folderIds, ids, folders);
    return classify(db, account, { tweetId, folderIds });
  }
  const archive = command.kind === 'archive';
  if (archive === !!post.archived) return post;
  if (archive) return storePost(db, account, { ...post, archived: true, archivedAt: Date.now(), folderIds: [] });
  const { archived, archivedAt, ...active } = post;
  return storePost(db, account, { ...active, folderIds: [INBOX_ID] });
}

function classify(db: DatabaseSync, account: string, input: Pick<SavePost, 'tweetId' | 'folderIds'>) {
  const post = readPost(db, account, input.tweetId);
  if (!post || post.archived) throw new Error('STALE_POST');
  // 所属の検査と祖先の補完だけを使い、端末が知らない投稿項目も残す。
  const folders = readFolders(db, account);
  const { folderIds } = preparePost(account, folders, post, { ...input, snapshot: post.snapshot });
  return storePost(db, account, { ...post, folderIds }, folders);
}

// 端末で再シリアライズしても同じ要求になるように、配列の順は保ち、オブジェクトのキーだけを並べる。
function requestHash(command: Operation): string {
  const json = JSON.stringify(command, (_, value) => {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return value;
    return Object.fromEntries(Object.keys(value).sort().map((key) => [key, value[key]]));
  });
  return createHash('sha256').update(json).digest('hex');
}

/** 信頼済みのローカル操作用。外部入力の認可・検証は通信層の実装まで公開しない。 */
export class SqliteLibrary {
  private readonly db: DatabaseSync;

  readonly path: string;

  constructor(path: string) {
    this.path = path;
    if (Number(process.versions.node.split('.')[0]) < 24) throw new Error('NODE_24_REQUIRED');
    const db = new DatabaseSync(path, { enableForeignKeyConstraints: true });
    try {
      db.exec('PRAGMA busy_timeout = 3000');
      initialize(db);
      this.db = db;
    } catch (error) {
      db.close();
      throw error;
    }
  }

  /** 移行確認時だけ、許可されたアカウントのアーカイブを含む件数を集計する。 */
  totals(account: string, handle: string) {
    return transaction(this.db, () => {
      if (resolveHandle(this.db, handle) !== account) throw new Error('ACCOUNT_MISMATCH');
      const counts = this.db.prepare(`
        SELECT count(*) AS posts, count(*) FILTER (WHERE json_extract(data, '$.archived') = 1) AS archived,
          (SELECT count(*) FROM folders WHERE account = ?) AS folders
        FROM posts WHERE account = ?
      `).get(account, account);
      const meta = this.db.prepare('SELECT server_id, epoch FROM metadata').get()!;
      return {
        posts: Number(counts!.posts), folders: Number(counts!.folders), archived: Number(counts!.archived),
        serverId: meta.server_id, epoch: meta.epoch, api: 1,
      };
    }, true);
  }

  /** ページごとにアカウント対応と版が一致するスナップショットを読み出す。 */
  page(account: string, handle: string, query: string, folder: string, offset: number, archived = false) {
    return transaction(this.db, () => {
      if (resolveHandle(this.db, handle) !== account) throw new Error('ACCOUNT_MISMATCH');
      const meta = this.db.prepare('SELECT server_id, epoch FROM metadata').get()!;
      const terms = query.normalize('NFKC').toLowerCase().split(/\s+/).filter(Boolean);
      const posts = [];
      const sql = SELECT_POSTS + `
        AND coalesce(json_extract(p.data, '$.archived'), 0) = ?
        AND (? = '' OR EXISTS (
          SELECT 1 FROM memberships f WHERE f.account = p.account AND f.tweet = p.tweet AND f.folder = ?
        )) ORDER BY json_extract(p.data, '$.savedAt') DESC, p.rowid ASC
      `;
      for (const row of this.db.prepare(sql).iterate(account, Number(archived), folder, folder)) {
        const post = toPost(row);
        const { text, handle: authorHandle, author, quote } = post.snapshot;
        const haystack = [text, authorHandle, author, quote?.text, quote?.author, quote?.handle]
          .join(' ').normalize('NFKC').toLowerCase();
        if (!terms.every(term => haystack.includes(term))) continue;
        if (offset > 0) {
          offset--;
          continue;
        }
        posts.push({ ...post, version: this.version(account, post.tweetId) });
        if (posts.length > 25) break;
      }
      return {
        serverId: meta.server_id, epoch: meta.epoch, api: 1,
        cursor: cursorOf(this.db, account),
        folders: visibleFolders(this.db, account), posts: posts.slice(0, 25), more: posts.length > 25,
      };
    }, true);
  }

  // 同じ投稿への後続の書き込みと木の変更を検出する。無関係な投稿の更新は妨げない。
  private checkSelection(account: string, cursor: number, ids: string[]) {
    this.checkCursor(account, cursor);
    if (cursor > cursorOf(this.db, account) || this.db.prepare(`
      SELECT 1 FROM changes WHERE account = ? AND seq > ?
        AND (kind NOT IN ('save','delete') OR target IN (SELECT value FROM json_each(?))) LIMIT 1
    `).get(account, cursor, JSON.stringify(ids))) throw new Error('STALE_POST');
  }

  private bulk(account: string, command: BulkCommand, binding: Binding): BulkReceipt {
    const db = this.db;
    const { edit, tweetIds, base } = command;
    const receipt = { accountId: account, tweetId: tweetIds[0] };
    const folders = readFolders(db, account);
    if ('undo' in edit) {
      const row = db.prepare(`
        SELECT result FROM operations JOIN receipts USING(seq) WHERE account = ? AND operation = ?
      `).get(account, 'sync:' + edit.undo);
      if (!row) throw new Error('OPERATION_RESULT_EXPIRED');
      const prior: BulkReceipt['bulk'] = JSON.parse(String(row.result)).bulk;
      if (!prior || prior.kind !== edit.kind || prior.binding.handle !== binding.handle ||
          prior.binding.serverId !== binding.serverId || prior.binding.epoch !== binding.epoch ||
          JSON.stringify(prior.tweetIds) !== JSON.stringify(tweetIds)) throw new Error('OPERATION_CONFLICT');
      this.checkSelection(account, prior.cursor, tweetIds);
      // 選択順に依存せず、同時刻の投稿は元の行順に戻す。再利用済みの位置は上書きしない。
      const restorePosition = db.prepare(`
        UPDATE posts SET rowid = ? WHERE account = ? AND tweet = ?
          AND NOT EXISTS (SELECT 1 FROM posts WHERE rowid = ?)
      `);
      for (const old of prior.before.sort((a, b) => (a.position ?? 0) - (b.position ?? 0))) {
        if (old.deleted) {
          // 再保存は新しい世代。削除前の端末が持つ版は再利用しない。
          storePost(db, account, old.deleted, folders);
          if (old.position !== undefined) {
            restorePosition.run(old.position, account, old.tweetId, old.position);
          }
        } else {
          const current = readPost(db, account, old.tweetId);
          if (!current) throw new Error('STALE_POST');
          const { archived, archivedAt, ...active } = current;
          storePost(db, account, { ...active, ...old }, folders);
        }
      }
      return receipt;
    }

    if (base === null) throw new Error('INVALID_REQUEST');
    this.checkSelection(account, base, tweetIds);
    const before: NonNullable<BulkReceipt['bulk']>['before'] = [];
    const now = Date.now();
    const include = withAncestorResolver(folders);
    const exclude = withoutDescendantsResolver(edit.kind === 'bulkClassify' ? edit.remove : [], folders);
    if (edit.kind === 'bulkClassify') {
      const known = new Set(folders.map(f => f.id));
      if ([...edit.add, ...edit.remove].some(id => id !== INBOX_ID && !known.has(id))) {
        throw new Error('UNKNOWN_FOLDER');
      }
    }
    // 未分類が存在しない場合は最初の書き込みで一度だけ作る。
    let available = folders;
    for (const tweetId of tweetIds) {
      const post = readPost(db, account, tweetId);
      if (!post) throw new Error('STALE_POST');
      const { folderIds, archived, archivedAt, ...active } = post;
      if (edit.kind === 'bulkDelete') {
        if (!!archived !== edit.archived) throw new Error('STALE_POST');
        const row = db.prepare('SELECT rowid AS n FROM posts WHERE account = ? AND tweet = ?').get(account, tweetId)!;
        before.push({ tweetId, folderIds, deleted: post, position: Number(row.n) });
        deletePost(db, account, tweetId);
        continue;
      }
      let next: Bookmark;
      if (edit.kind === 'bulkClassify') {
        if (archived) throw new Error('STALE_POST');
        const ids = edit.add.includes(INBOX_ID) ? [INBOX_ID] : include([...exclude(folderIds), ...edit.add]);
        if (ids.length === folderIds.length && ids.every(id => folderIds.includes(id))) continue;
        next = { ...active, folderIds: ids };
      } else {
        if (!!archived === edit.archived) continue;
        next = edit.archived ? { ...active, archived: true, archivedAt: now, folderIds: [] }
          : { ...active, folderIds: [INBOX_ID] };
      }
      before.push({ tweetId, folderIds, archived, archivedAt });
      storePost(db, account, next, available);
      if (next.folderIds.includes(INBOX_ID) && !available.some(f => f.id === INBOX_ID)) {
        available = readFolders(db, account);
      }
    }
    return { ...receipt, bulk: { binding, kind: edit.kind, tweetIds, cursor: cursorOf(db, account), before } };
  }

  /** 同じ操作 ID は同じ要求に限って確定済みの結果を返す。 */
  apply(
    account: string,
    operation: string,
    command: Operation,
    binding?: Binding,
  ): Bookmark | Folder | BulkReceipt {
    checkId(account);
    checkId(operation);
    const db = this.db;
    const request = requestHash(command);
    return transaction(db, () => {
      if (binding) {
        const meta = db.prepare('SELECT server_id, epoch FROM metadata').get()!;
        if (meta.server_id !== binding.serverId || meta.epoch !== binding.epoch ||
            resolveHandle(db, binding.handle) !== account) throw new Error('ACCOUNT_MISMATCH');
      }
      const prior = db.prepare(`
        SELECT request, result FROM operations LEFT JOIN receipts USING(seq)
        WHERE account = ? AND operation = ?
      `)
        .get(account, operation);
      if (prior) {
        if (prior.request !== request) throw new Error('OPERATION_CONFLICT');
        if (prior.result === null) throw new Error('OPERATION_RESULT_EXPIRED');
        return JSON.parse(String(prior.result));
      }
      // 再送済みの操作を先に返し、初回確定だけ選択時の祖先と照合する。
      if ('parents' in command && command.parents) {
        const folders = readFolders(db, account);
        const paths = command.input.folderIds.map(id => ancestors(folders, id).map(f => f.id));
        if (JSON.stringify(paths) !== JSON.stringify(command.parents)) throw new Error('STALE_FOLDER');
      }
      // null は新規限定。省略できるのは同一プロセス内で最新状態に適用するときだけ。
      if (command.kind !== 'agentBatch' && command.kind !== 'bulk' && command.kind !== 'create' &&
          command.kind !== 'folder' && command.base !== undefined) {
        const current = this.version(account, command.input.tweetId);
        if (current?.generation !== command.base?.generation || current?.revision !== command.base?.revision) {
          throw new Error('STALE_POST');
        }
      }
      db.prepare('INSERT INTO accounts VALUES (?) ON CONFLICT DO NOTHING').run(account);
      let result: Bookmark | Folder | BulkReceipt;
      if (command.kind === 'agentBatch') {
        if (!binding) throw new Error('INVALID_REQUEST');
        result = this.agentBatch(account, command);
      } else if (command.kind === 'bulk') {
        if (!binding) throw new Error('INVALID_REQUEST');
        result = this.bulk(account, command, binding);
      } else if (command.kind === 'create') result = create(db, account, command.input);
      else if (command.kind === 'folder') result = editTree(db, account, command.input.edit, command.base);
      else if (command.kind === 'classify') result = classify(db, account, command.input);
      else if (command.kind === 'delete') {
        const { tweetId } = command.input;
        result = readPost(db, account, tweetId)!;
        deletePost(db, account, tweetId);
      } else if (command.kind === 'order') {
        const { tweetId, below, belowGeneration, collectedAt } = command.input;
        const upper = readPost(db, account, tweetId)!;
        const lower = readPost(db, account, below);
        // 先に直下の投稿が補正された場合も、同じ世代・計算どおりの日時なら続ける。
        if (upper.archived || upper.folderIds.length !== 1 || upper.folderIds[0] !== INBOX_ID ||
            !lower || lower.archived || this.version(account, below)?.generation !== belowGeneration ||
            upper.savedAt > lower.savedAt || collectedAt !== lower.savedAt + 1) throw new Error('STALE_POST');
        result = storePost(db, account, { ...upper, savedAt: collectedAt });
      } else if (command.kind === 'enrich') {
        const prev = readPost(db, account, command.input.tweetId)!;
        const next = command.input.snapshot;
        const changedLanguage = !!prev.snapshot.translated !== !!next.translated;
        const full = prev.snapshot.truncated && !next.truncated && next.text.length > 0;
        if (prev.snapshot.handle !== next.handle || (changedLanguage && !full)) {
          throw new Error('STALE_POST');
        }
        const snapshot = { ...prev.snapshot, ...serverFill(prev.snapshot, next) };
        if (changedLanguage || ((!snapshot.text || snapshot.truncated) && !next.truncated &&
            next.text.length >= snapshot.text.length)) {
          // カードは本文より断片を優先する。全文と一致する断片がなければ本文から表示する。
          const segments = next.segments ?? (changedLanguage ? undefined : snapshot.segments);
          if (segments?.map(part => part.v).join('') === next.text) snapshot.segments = segments;
          else delete snapshot.segments;
          snapshot.text = next.text;
          if (next.translated) snapshot.translated = true;
          else delete snapshot.translated;
          delete snapshot.truncated;
        }
        // beta.3 で本文だけ補完された投稿も、同じ全文を受け取った時点で直す。
        if (snapshot.text === next.text && snapshot.segments &&
            snapshot.segments.map(part => part.v).join('') !== snapshot.text) delete snapshot.segments;
        if (!snapshot.segments && snapshot.text === next.text && next.segments &&
            next.segments.map(part => part.v).join('') === snapshot.text) snapshot.segments = next.segments;
        result = prev.archived || JSON.stringify(snapshot) === JSON.stringify(prev.snapshot)
          ? prev : storePost(db, account, { ...prev, snapshot });
      } else if (command.kind === 'save' || command.kind === 'restore') {
        if (command.base === null) {
          const deletion = this.deletion(account, command.input.tweetId);
          if (command.kind === 'restore' ? deletion !== command.deletion : deletion !== null) {
            throw new Error('STALE_POST');
          }
        }
        result = save(db, account, command.input, command.kind === 'save' ? command.collectedAt : undefined);
      } else if (command.kind === 'add' || command.kind === 'remove' ||
          command.kind === 'archive' || command.kind === 'unarchive') {
        result = editPost(db, account, command);
      } else throw new Error('INVALID_REQUEST');
      // 既存 DB の操作結果は投稿とフォルダの 2 区分。実際の変更種別は changes に残す。
      const target = 'tweetId' in result ? result.tweetId : result.id;
      const row = db.prepare('INSERT INTO operations(account, operation, kind, target, committed_at, request) VALUES (?, ?, ?, ?, ?, ?)')
        .run(account, operation, 'tweetId' in result ? 'save' : 'create', target, Date.now(), request);
      const receipt = command.kind === 'delete' ? { accountId: account, tweetId: command.input.tweetId } : result;
      db.prepare('INSERT INTO receipts VALUES (?, ?)').run(row.lastInsertRowid, JSON.stringify(receipt));
      return result;
    });
  }

  // apply の同一トランザクションで処理する。不在だけを部分成功とし、版違いは全件を戻す。
  private agentBatch(account: string, command: AgentBatch): BulkReceipt {
    const { tweetIds, versions, folderIds, action } = command;
    const classify = action === 'add' || action === 'remove';
    if (classify) {
      const ids = new Set(readFolders(this.db, account).map(f => f.id));
      if (folderIds.some(id => id === INBOX_ID || virtual(id) || !ids.has(id))) throw new Error('UNKNOWN_FOLDER');
    }
    const missingTweetIds: string[] = [];
    const skippedArchivedIds: string[] = [];
    let updated = 0;
    for (const [index, tweetId] of tweetIds.entries()) {
      const current = this.version(account, tweetId);
      if (!current) {
        missingTweetIds.push(tweetId);
        continue;
      }
      const base = versions[index];
      if (!base || current.generation !== base.generation || current.revision !== base.revision) {
        throw new StaleAgentPost(tweetId);
      }
      if (classify && readPost(this.db, account, tweetId)?.archived) {
        skippedArchivedIds.push(tweetId);
        continue;
      }
      editPost(this.db, account, classify
        ? { kind: action, input: { tweetId, folderIds }, base }
        : { kind: action, input: { tweetId }, base });
      if (this.version(account, tweetId)?.revision !== current.revision) updated++;
    }
    const agent = { updated, missingTweetIds, ...(skippedArchivedIds.length && { skippedArchivedIds }) };
    return { accountId: account, tweetId: tweetIds[0], agent };
  }

  /** 検索結果の件数と各投稿の版を同じ読み取り時点で返す。 */
  searchAgent(account: string, handle: string, matches: (post: Bookmark) => boolean, offset: number, limit: number) {
    return transaction(this.db, () => {
      if (resolveHandle(this.db, handle) !== account) throw new Error('ACCOUNT_MISMATCH');
      const sql = SELECT_POSTS + " ORDER BY json_extract(p.data, '$.savedAt') DESC, p.rowid ASC";
      const posts = [];
      let total = 0;
      for (const row of this.db.prepare(sql).iterate(account)) {
        const post = toPost(row);
        if (!matches(post)) continue;
        total++;
        if (total <= offset || posts.length >= limit) continue;
        posts.push({ ...post, version: this.version(account, post.tweetId) });
      }
      if (offset > total) throw new Error('INVALID_CURSOR');
      return { total, posts };
    }, true);
  }

  /** ポスト本文を読み込まず、認可されたフォルダだけを取得する。 */
  folderList(account: string, handle: string) {
    return transaction(this.db, () => {
      if (resolveHandle(this.db, handle) !== account) throw new Error('ACCOUNT_MISMATCH');
      const rows = this.db.prepare(
        'SELECT folder, count(*) AS n FROM memberships WHERE account = ? GROUP BY folder',
      ).all(account);
      const counts = new Map(rows.map(row => [String(row.folder), Number(row.n)]));
      return readFolders(this.db, account).map(f => ({ ...f, postCount: counts.get(f.id) ?? 0 }));
    }, true);
  }

  /** 画像の参照照合から転送処理の確定まで、投稿と本人対応の変更を待たせる。 */
  withImagePost<T>(
    account: string, handle: string, tweet: string, server: string, epoch: string,
    run: (path: string, post?: Bookmark, version?: Version) => T,
  ) {
    return transaction(this.db, () => {
      const meta = this.db.prepare('SELECT server_id, epoch FROM metadata').get()!;
      if (server !== meta.server_id || epoch !== meta.epoch || resolveHandle(this.db, handle) !== account) {
        throw new Error('STALE_IMAGE');
      }
      // プロフィールと予約の取消は投稿に依存しない。画像索引内で本人の参照または転送の所有を検査する。
      if (tweet === '') return run(this.path);
      const post = readPost(this.db, account, tweet);
      const version = this.version(account, tweet);
      if (!post || !version) throw new Error('STALE_IMAGE');
      return run(this.path, post, version);
    });
  }

  /** MCP 用の単件読み取り。表示内容と編集の基準版は同じ時点のものを返す。 */
  detail(account: string, handle: string, tweet: string) {
    return transaction(this.db, () => {
      if (resolveHandle(this.db, handle) !== account) throw new Error('ACCOUNT_MISMATCH');
      const post = readPost(this.db, account, tweet);
      if (!post) throw new Error('UNKNOWN_POST');
      return { ...post, version: this.version(account, tweet) };
    }, true);
  }

  /** 明示的な再保存の確認時だけ使う削除位置。 */
  deletion(account: string, tweet: string) {
    return this.db.prepare("SELECT max(seq) AS n FROM changes WHERE account = ? AND kind = 'delete' AND target = ?")
      .get(account, tweet)!.n;
  }

  private checkCursor(account: string, after: number) {
    if (!Number.isSafeInteger(after) || after < 0 ||
        this.db.prepare('SELECT 1 FROM sync_limits WHERE account = ? AND floor > ?').get(account, after)) {
      throw new Error('INVALID_CURSOR');
    }
  }

  /** 初回は履歴のない移行分も読む。途中の更新は初回開始時の位置から差分で回収する。 */
  sync(account: string, handle: string, after: number | null, key: string | null) {
    const db = this.db;
    return transaction(db, () => {
      if (resolveHandle(db, handle) !== account) throw new Error('ACCOUNT_MISMATCH');
      const meta = db.prepare('SELECT server_id, epoch FROM metadata').get()!;
      const end = cursorOf(db, account);
      if (after !== null) this.checkCursor(account, after);
      if (after !== null && (after > end || (after > 0 &&
          !db.prepare('SELECT 1 FROM changes WHERE account = ? AND seq = ?').get(account, after)))) {
        throw new Error('INVALID_CURSOR');
      }
      const initial = after === null || key !== null;
      const rows = initial
        ? db.prepare('SELECT tweet AS target FROM posts WHERE account = ? AND tweet > ? ORDER BY tweet LIMIT 26')
          .all(account, key ?? '')
        : db.prepare('SELECT seq, kind, target FROM changes WHERE account = ? AND seq > ? ORDER BY seq LIMIT 26')
          .all(account, after);
      const batch = rows.slice(0, 25);
      const posts = [];
      const removed = [];
      // フォルダと投稿は ID の名前空間が異なる。初回の行には kind がない。
      const postRows = initial ? batch : batch.filter(row => row.kind === 'save' || row.kind === 'delete');
      for (const id of new Set(postRows.map(row => String(row.target)))) {
        const post = readPost(db, account, id);
        if (post) posts.push({
          ...post, version: this.version(account, id),
          position: Number(db.prepare('SELECT rowid AS n FROM posts WHERE account = ? AND tweet = ?').get(account, id)!.n),
        });
        else removed.push(id);
      }
      const more = rows.length > 25;
      const cursor = initial ? after ?? end : Number(batch.at(-1)?.seq ?? after);
      return {
        api: 1, serverId: meta.server_id, epoch: meta.epoch, account, handle, cursor,
        key: initial && more ? String(batch.at(-1)!.target) : null,
        more: more || cursor < end, posts, removed,
        folders: after === null || postRows.length !== batch.length ? visibleFolders(db, account) : undefined,
      };
    });
  }

  /** ポストの世代と版を返す。存在しなければ新規限定の基準とする。 */
  version(account: string, tweet: string): Version | null {
    checkId(account);
    checkId(tweet);
    const row = this.db.prepare('SELECT generation, revision FROM posts WHERE account = ? AND tweet = ?')
      .get(account, tweet);
    return row ? { generation: String(row.generation), revision: Number(row.revision) } : null;
  }

  /** 指定した位置より後の変更対象だけを返し、再送用の本文は含めない。 */
  changes(account: string, after: number) {
    checkId(account);
    return transaction(this.db, () => {
      this.checkCursor(account, after);
      return this.db.prepare('SELECT seq, kind, target FROM changes WHERE account = ? AND seq > ? ORDER BY seq LIMIT 100')
        .all(account, after);
    }, true);
  }

  /** 確認済みの対応がなければ保存先を開かない。 */
  accountForHandle(handle: string): AccountLibrary | undefined {
    const id = resolveHandle(this.db, handle);
    return id === undefined ? undefined : this.account(id);
  }

  /** ハンドル解決後の固定 ID で保存先を開く。 */
  account(account: string): AccountLibrary {
    checkId(account);
    const db = this.db;
    return {
      folders: async () => readFolders(db, account),
      createFolder: async (input) => this.apply(account, randomUUID(), { kind: 'create', input }) as Folder,
      posts: async () => db.prepare(SELECT_POSTS).all(account).map(toPost),
      savedIds: async () => new Set(db.prepare('SELECT tweet FROM posts WHERE account = ?')
        .all(account).map((row) => String(row.tweet))),
      get: async (tweet) => readPost(db, account, tweet),
      save: async (input) => this.apply(account, randomUUID(), { kind: 'save', input }) as Bookmark,
    };
  }

  /** 使用中の接続を閉じる。 */
  close() {
    if (this.db.isOpen) this.db.close();
  }
}

/** 非公開の復元先で、移動先にある同じ投稿と所属を通常版と同じ規則で統合する。 */
export function mergeAccount(db: DatabaseSync, from: string, to: string) {
  const folders = readFolders(db, to);
  const source = readFolders(db, from);
  const names = new Set(folders.filter(f => f.id !== INBOX_ID).map(f => f.name));
  const sameNames = source.filter(f => f.id !== INBOX_ID && names.has(f.name)).length;
  const used = new Set(folders.map(f => f.id));
  const deleted = db.prepare("SELECT target FROM changes WHERE account=? AND kind='folder-delete'").all(to);
  for (const row of deleted) used.add(String(row.target));
  const remap = new Map<string, string>();
  for (const f of source) {
    if (f.id !== INBOX_ID && used.has(f.id)) remap.set(f.id, randomUUID());
  }
  const id = (value: string) => remap.get(value) ?? value;
  let order = folders.reduce((n, f) => Math.max(n, f.order), -1);
  for (const f of source) {
    if (f.id === INBOX_ID && used.has(f.id)) continue;
    const folder = { ...f, accountId: to, id: id(f.id), order: ++order };
    if (f.parentId) folder.parentId = id(f.parentId);
    insertFolder(db, to, folder);
    folders.push(folder);
  }
  let merged = 0;
  let moved = 0;
  let restored = 0;
  const removed = new Set(db.prepare("SELECT target FROM changes WHERE account=? AND kind='delete'")
    .all(to).map(row => row.target));
  for (const row of db.prepare(SELECT_POSTS + ' ORDER BY p.rowid').all(from)) {
    const post = toPost(row);
    const existing = readPost(db, to, post.tweetId);
    const ids = post.folderIds.map(id);
    if (existing) {
      const result = mergeAssignedPost(existing, post, ids);
      // SQLite では通常の所属と「未分類」は排他。
      if (result.folderIds.length > 1) result.folderIds = result.folderIds.filter(fid => fid !== INBOX_ID);
      storePost(db, to, result, folders);
      merged++;
    } else {
      if (removed.has(post.tweetId)) restored++;
      storePost(db, to, { ...post, accountId: to, folderIds: ids }, folders);
      moved++;
    }
  }
  return { merged, moved, restored, renamedIds: remap.size, sameNames };
}
