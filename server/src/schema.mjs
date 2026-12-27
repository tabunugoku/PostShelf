/** PostShelf 用 SQLite ファイルの識別子。 */
export const APPLICATION_ID = 0x50534846;
/** 現行の DB スキーマ版。 */
export const VERSION = 5;

/** 作成時と退避時の照合で共用する。既存 DB と比較するため SQL 内の空白も維持する。 */
export const SCHEMA_V2 = `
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
      PRAGMA user_version = 2;
    `;

/** 第 2 版からの移行と新規作成で同じ表を使う。 */
export const ADD_RELATIONS = `
  CREATE TABLE account_links (
    account TEXT PRIMARY KEY REFERENCES accounts(id) CHECK (account NOT IN ('', 'unknown')),
    handle TEXT NOT NULL UNIQUE CHECK (
      length(handle) BETWEEN 1 AND 15 AND handle NOT GLOB '*[^a-z0-9_]*' AND handle <> 'unknown'
    )
  ) STRICT;
  CREATE TABLE memberships (
    account TEXT NOT NULL, tweet TEXT NOT NULL, folder TEXT NOT NULL,
    position INTEGER NOT NULL CHECK(position >= 0),
    PRIMARY KEY(account, tweet, folder),
    UNIQUE(account, tweet, position),
    FOREIGN KEY(account, tweet) REFERENCES posts(account, tweet) ON DELETE CASCADE,
    FOREIGN KEY(account, folder) REFERENCES folders(account, id)
  ) STRICT;
  CREATE INDEX folder_members ON memberships(account, folder, tweet);
  PRAGMA user_version = 3;
`;

/** 所属を別表に移した旧版。退避時も当時の構造と照合する。 */
export const SCHEMA_V3 = SCHEMA_V2 + ADD_RELATIONS;

/** 更新と同じトランザクションで変更位置を残す。移行時の既存フォルダには作成履歴を足さない。 */
export const ADD_FOLDER_HISTORY = `
  CREATE INDEX target_history ON changes(account, target, kind, seq);
  CREATE TRIGGER folder_identity BEFORE UPDATE ON folders
    WHEN OLD.account <> NEW.account OR OLD.id <> NEW.id
    BEGIN SELECT RAISE(ABORT, 'INVALID_FOLDER'); END;
  CREATE TRIGGER folder_update AFTER UPDATE ON folders
    WHEN OLD.data <> NEW.data OR OLD.parent IS NOT NEW.parent
    BEGIN
      INSERT INTO changes(account, kind, target)
        VALUES (NEW.account, CASE WHEN OLD.parent IS NOT NEW.parent THEN 'folder-move' ELSE 'folder-update' END, NEW.id);
    END;
  CREATE TRIGGER folder_delete AFTER DELETE ON folders
    BEGIN
      SELECT RAISE(ABORT, 'INVALID_FOLDER') WHERE OLD.id = 'inbox';
      INSERT INTO changes(account, kind, target) VALUES (OLD.account, 'folder-delete', OLD.id);
    END;
  CREATE TRIGGER folder_reuse BEFORE INSERT ON folders
    WHEN EXISTS (SELECT 1 FROM folders WHERE account = NEW.account AND id = NEW.id)
      OR EXISTS (SELECT 1 FROM changes WHERE account = NEW.account AND target = NEW.id AND kind = 'folder-delete')
    BEGIN SELECT RAISE(ABORT, 'INVALID_FOLDER'); END;
  PRAGMA user_version = 4;
`;

/** 第 4 版の退避と検査用。 */
export const SCHEMA_V4 = SCHEMA_V3 + ADD_FOLDER_HISTORY;

/** 削除記録を残しても、その位置から差分を読ませないための下限。 */
export const ADD_RETENTION = `
  CREATE TABLE sync_limits(
    account TEXT PRIMARY KEY REFERENCES accounts(id),
    floor INTEGER NOT NULL CHECK(floor > 0) REFERENCES changes(seq)
  ) STRICT;
  PRAGMA user_version = ${VERSION};
`;

/** 新規 DB 用のスキーマ。 */
export const SCHEMA = SCHEMA_V4 + ADD_RETENTION;
