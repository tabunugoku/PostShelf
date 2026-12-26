import { createHash, randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { canParent } from '../../src/shared/folderRules';
import {
  preparePost,
  withInboxFolder,
  type AccountLibrary,
  type NewFolder,
  type SavePost,
} from '../../src/shared/library';
import { COLORS, FOLDER_ICON, ICONS, INBOX_ID, type Bookmark, type Folder } from '../../src/shared/libraryModels';

// 未知の SQLite ファイルを PostShelf 用として初期化しない。
const APPLICATION_ID = 0x50534846;
const VERSION = 2;

function transaction<T>(db: DatabaseSync, write: () => T): T {
  db.exec('BEGIN IMMEDIATE');
  try {
    const value = write();
    db.exec('COMMIT');
    return value;
  } catch (error) {
    try {
      if (db.isTransaction) db.exec('ROLLBACK');
    } catch (rollbackError) {
      throw new AggregateError([error, rollbackError], String(error), { cause: error });
    }
    throw error;
  }
}

function initialize(db: DatabaseSync) {
  transaction(db, () => {
    const id = db.prepare('PRAGMA application_id').get()?.application_id;
    const version = db.prepare('PRAGMA user_version').get()?.user_version;
    if (id === APPLICATION_ID && version === VERSION) return;
    // 既存版の移行はバックアップ・復旧手順を実装するまで拒否する。
    if (id !== 0 || version !== 0 || db.prepare('SELECT 1 FROM sqlite_schema LIMIT 1').get()) {
      throw new Error('UNSUPPORTED_DATABASE');
    }
    db.exec(`
      CREATE TABLE metadata (
        server_id TEXT PRIMARY KEY, epoch TEXT NOT NULL
      ) STRICT;
      CREATE TABLE accounts (id TEXT PRIMARY KEY) STRICT;
      CREATE TABLE folders (
        account TEXT NOT NULL REFERENCES accounts(id), id TEXT NOT NULL, parent TEXT,
        data TEXT NOT NULL CHECK(json_valid(data)),
        PRIMARY KEY(account, id),
        FOREIGN KEY(account, parent) REFERENCES folders(account, id)
      ) STRICT;
      CREATE TABLE posts (
        account TEXT NOT NULL REFERENCES accounts(id), tweet TEXT NOT NULL,
        generation TEXT NOT NULL, revision INTEGER NOT NULL,
        data TEXT NOT NULL CHECK(json_valid(data)),
        PRIMARY KEY(account, tweet)
      ) STRICT;
      CREATE TABLE operations (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        account TEXT NOT NULL REFERENCES accounts(id),
        operation TEXT NOT NULL, kind TEXT NOT NULL, target TEXT NOT NULL,
        committed_at INTEGER NOT NULL, request TEXT NOT NULL,
        UNIQUE(account, operation)
      ) STRICT;
      CREATE TABLE changes (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        account TEXT NOT NULL REFERENCES accounts(id),
        kind TEXT NOT NULL, target TEXT NOT NULL
      ) STRICT;
      CREATE INDEX account_changes ON changes(account, seq);
      CREATE TABLE receipts (
        seq INTEGER PRIMARY KEY REFERENCES operations(seq),
        result TEXT NOT NULL CHECK(json_valid(result))
      ) STRICT;
      PRAGMA application_id = ${APPLICATION_ID};
      PRAGMA user_version = ${VERSION};
    `);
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

function readPost(db: DatabaseSync, account: string, tweet: string): Bookmark | undefined {
  checkId(tweet);
  const row = db.prepare('SELECT data FROM posts WHERE account = ? AND tweet = ?').get(account, tweet);
  return row && JSON.parse(String(row.data));
}

function recordChange(db: DatabaseSync, account: string, kind: 'create' | 'save', target: string) {
  db.prepare('INSERT INTO changes(account, kind, target) VALUES (?, ?, ?)').run(account, kind, target);
}

function insertFolder(db: DatabaseSync, account: string, folder: Folder) {
  db.prepare('INSERT INTO folders VALUES (?, ?, ?, ?)').run(
    account, folder.id, folder.parentId ?? null, JSON.stringify(folder),
  );
  recordChange(db, account, 'create', folder.id);
}

function create(db: DatabaseSync, account: string, input: NewFolder): Folder {
  const folders = readFolders(db, account);
  const name = input.name.trim();
  const icon = input.icon ?? FOLDER_ICON;
  const { color, parentId } = input;
  if (!name || !(ICONS as readonly string[]).includes(icon)) throw new Error('INVALID_FOLDER');
  if (color !== undefined && !(COLORS as readonly string[]).includes(color)) throw new Error('INVALID_COLOR');
  if (parentId !== undefined) checkId(parentId);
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

function save(db: DatabaseSync, account: string, input: SavePost): Bookmark {
  const prev = readPost(db, account, input.tweetId);
  const folders = readFolders(db, account);
  const post = preparePost(account, folders, prev, input);
  if (post.archived) return post;
  if (post.folderIds.includes(INBOX_ID) && !folders.some((f) => f.id === INBOX_ID)) {
    const inbox = withInboxFolder(folders, account).at(-1)!;
    insertFolder(db, account, inbox);
  }
  db.prepare(`
    INSERT INTO posts VALUES (?, ?, ?, 1, ?)
    ON CONFLICT(account, tweet) DO UPDATE SET data = excluded.data, revision = posts.revision + 1
  `).run(account, post.tweetId, randomUUID(), JSON.stringify(post));
  recordChange(db, account, 'save', post.tweetId);
  return post;
}

type Version = { generation: string; revision: number };
type Operation = { kind: 'create'; input: NewFolder } | { kind: 'save'; input: SavePost; base?: Version | null };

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

  constructor(path: string) {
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

  /** 同じ操作 ID は同じ要求に限って確定済みの結果を返す。 */
  apply(account: string, operation: string, command: Operation): Bookmark | Folder {
    checkId(account);
    checkId(operation);
    const db = this.db;
    const request = requestHash(command);
    return transaction(db, () => {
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
      // null は新規限定。省略できるのは同一プロセス内で最新状態に適用するときだけ。
      if (command.kind === 'save' && command.base !== undefined) {
        const current = this.version(account, command.input.tweetId);
        if (current?.generation !== command.base?.generation || current?.revision !== command.base?.revision) {
          throw new Error('STALE_POST');
        }
      }
      db.prepare('INSERT INTO accounts VALUES (?) ON CONFLICT DO NOTHING').run(account);
      const result = command.kind === 'create' ? create(db, account, command.input) : save(db, account, command.input);
      const target = 'tweetId' in result ? result.tweetId : result.id;
      const row = db.prepare('INSERT INTO operations(account, operation, kind, target, committed_at, request) VALUES (?, ?, ?, ?, ?, ?)')
        .run(account, operation, command.kind, target, Date.now(), request);
      db.prepare('INSERT INTO receipts VALUES (?, ?)').run(row.lastInsertRowid, JSON.stringify(result));
      return result;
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
    if (!Number.isSafeInteger(after) || after < 0) throw new Error('INVALID_CURSOR');
    return this.db.prepare('SELECT seq, kind, target FROM changes WHERE account = ? AND seq > ? ORDER BY seq LIMIT 100')
      .all(account, after);
  }

  /** ハンドル解決後の固定 ID で保存先を開く。 */
  account(account: string): AccountLibrary {
    checkId(account);
    const db = this.db;
    return {
      folders: async () => readFolders(db, account),
      createFolder: async (input) => this.apply(account, randomUUID(), { kind: 'create', input }) as Folder,
      posts: async () => db.prepare('SELECT data FROM posts WHERE account = ?')
        .all(account).map((row) => JSON.parse(String(row.data))),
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
