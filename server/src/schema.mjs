/** PostShelf 用 SQLite ファイルの識別子。 */
export const APPLICATION_ID = 0x50534846;
/** 現行の DB スキーマ版。 */
export const VERSION = 2;

/** 作成時と退避時の照合で共用する。既存 DB と比較するため SQL 内の空白も維持する。 */
export const SCHEMA = `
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
    `;
