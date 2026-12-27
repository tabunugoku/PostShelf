/** プロフィールは投稿の削除とは独立して更新する。 */
export const profileSchema = `
  CREATE TABLE IF NOT EXISTS profiles(account TEXT PRIMARY KEY, key TEXT NOT NULL, generation TEXT NOT NULL) STRICT;
`;

/** 停止中の索引作成と端末からの追加で同じ参照表を使う。 */
export const imageSchema = `
  CREATE TABLE generation(server TEXT, epoch TEXT) STRICT;
  CREATE TABLE images(hash TEXT PRIMARY KEY, bytes INTEGER NOT NULL) STRICT;
  CREATE TABLE refs(account TEXT, tweet TEXT, key TEXT, hash TEXT NOT NULL REFERENCES images(hash),
    PRIMARY KEY(account, tweet, key)) STRICT;
  CREATE INDEX image_keys ON refs(account, key);
`;
