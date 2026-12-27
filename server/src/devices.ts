import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { destination } from './destination.mjs';
import { transaction } from './transaction.mjs';

const secret = () => randomBytes(32).toString('base64url');
const digest = (value: string) => createHash('sha256').update(value).digest('hex');
const minute = 60_000;

type Grant = {
  id: string;
  name: string;
  role: 'browser' | 'agent';
  account: string;
  handle: string;
  scopes: string;
  endpoint: string;
  origin: string;
  expires: number;
  lifetime: number;
  state: string;
};

/** 認証情報は退避対象のライブラリに書かず、復元世代・確認済みの対応に結び付ける。 */
export class Devices {
  private db: DatabaseSync;
  private library: DatabaseSync;
  private get key() {
    const meta = this.library.prepare('SELECT server_id, epoch FROM metadata').get()!;
    return JSON.stringify([meta.server_id, meta.epoch]);
  }

  constructor(file: string, library: DatabaseSync) {
    this.library = library;
    this.db = new DatabaseSync(file);
    try {
      this.db.exec(`
        PRAGMA busy_timeout = 3000;
        PRAGMA trusted_schema = OFF;
        CREATE TABLE IF NOT EXISTS devices (
          id TEXT PRIMARY KEY, realm TEXT NOT NULL, name TEXT NOT NULL,
          role TEXT NOT NULL, account TEXT NOT NULL, handle TEXT NOT NULL, scopes TEXT NOT NULL,
          endpoint TEXT NOT NULL, origin TEXT NOT NULL, state TEXT NOT NULL,
          hash TEXT UNIQUE, expires INTEGER NOT NULL, lifetime INTEGER NOT NULL
        ) STRICT;
        CREATE TABLE IF NOT EXISTS audit (
          time INTEGER NOT NULL, actor TEXT NOT NULL, action TEXT NOT NULL, target TEXT NOT NULL, result TEXT NOT NULL
        ) STRICT;
        CREATE INDEX IF NOT EXISTS audit_failed ON audit(actor, action, time);
        CREATE TABLE IF NOT EXISTS attempts (time INTEGER NOT NULL) STRICT;
      `);
    } catch (error) {
      this.db.close();
      throw error;
    }
  }

  private record(actor: string, action: string, target: string, result: string) {
    this.db.prepare('INSERT INTO audit VALUES (?, ?, ?, ?, ?)').run(Date.now(), actor, action, target, result);
  }

  private handle(account: string) {
    return this.library.prepare('SELECT handle FROM account_links WHERE account = ?').get(account)?.handle;
  }

  /** 所有者が確認した 1 アカウント、接続先、呼び出し元に限って 5 分間有効なコードを発行する。 */
  issue(name: string, role: string, account: string, scopes: string, endpoint: string, origin: string, days: number,
    replace?: string) {
    return this.register(name, role, account, scopes, endpoint, origin, days, false, replace);
  }

  /** 所有者の対話端末専用。外部の登録試行枠を使わず、再発行と失効を同時に確定する。 */
  agentToken(name: string, account: string, scopes: string, endpoint: string, days: number, replace?: string) {
    const grant = this.register(name, 'agent', account, scopes, endpoint, '-', days, true, replace);
    return { token: grant.code, id: grant.id, expires: grant.expires };
  }

  private register(name: string, role: string, account: string, scopes: string, endpoint: string, origin: string,
    days: number, active: boolean, replace?: string) {
    const local = /^http:\/\/127\.0\.0\.1:(\d+)$/.exec(endpoint);
    const expected = local ? destination(Number(local[1])) : destination(17323, endpoint);
    if (expected !== endpoint ||
        !/^[\p{L}\p{N}_. -]{1,64}$/u.test(name) || !name.trim() ||
        !['browser', 'agent'].includes(role) || !Number.isInteger(days) || days < 1 || days > 90 ||
        (role !== 'browser' && (scopes.includes('save') || scopes.includes('delete') || scopes.includes('folders'))) ||
        !/^read(?:,save)?(?:,classify)?(?:,archive)?(?:,delete)?(?:,folders)?$/.test(scopes) ||
        (role === 'browser' ? !/^chrome-extension:\/\/[a-p]{32}$/.test(origin) : origin !== '-')) {
      throw new Error('INVALID_GRANT');
    }
    const handle = this.handle(account);
    if (!handle) throw new Error('UNLINKED_ACCOUNT');
    return transaction(this.db, () => {
      if (replace !== undefined) {
        if (active && !this.db.prepare("SELECT 1 FROM devices WHERE id = ? AND role = 'agent' AND account = ?")
          .get(replace, account)) throw new Error('UNKNOWN_DEVICE');
        this.remove(replace);
      }
      const id = randomUUID();
      const code = secret();
      const lifetime = days * 1440 * minute;
      const expires = Date.now() + (active ? lifetime : 5 * minute);
      this.db.prepare('INSERT INTO devices VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
        .run(id, this.key, name, role, account, handle, scopes, endpoint, origin,
          active ? 'active' : 'pending', digest(code), expires, lifetime);
      this.record('owner', active ? 'mcp-token' : 'issue', id, 'ok');
      return { id, name, endpoint, expires, code };
    });
  }

  private remove(id: string) {
    const result = this.db.prepare(`UPDATE devices SET state = 'revoked', hash = NULL
      WHERE id = ? AND realm = ? AND state <> 'revoked'`).run(id, this.key);
    if (!result.changes) throw new Error('UNKNOWN_DEVICE');
    this.record('owner', 'revoke', id, 'ok');
  }

  /** 登録前のコードも即時に無効にする。 */
  revoke(id: string) {
    transaction(this.db, () => this.remove(id));
  }

  /** 秘密や照合用ハッシュは返さない。 */
  list() {
    return this.db.prepare(`SELECT id, name, role, account, handle, scopes, endpoint, origin, expires,
      CASE WHEN expires <= ? AND state != 'revoked' THEN 'expired' ELSE state END AS state
      FROM devices WHERE realm = ?`).all(Date.now(), this.key);
  }

  /** 直近の記録。認証に失敗した要求の任意文字列は保存しない。 */
  audit() {
    return this.db.prepare('SELECT * FROM audit ORDER BY rowid DESC LIMIT 100').all();
  }

  /** 認証したブラウザの権限内で同期処理を実行する。失効操作と同時に進めない。 */
  browser(
    credential: string, endpoint: string, origin: string, account: unknown, action: string, scope: string,
    run: (grant: Pick<Grant, 'id' | 'account' | 'handle' | 'scopes'>) => { status: number; body?: unknown },
  ) {
    return transaction(this.db, () => {
      const grant = this.db.prepare(`SELECT id, account, handle, scopes FROM devices
        WHERE realm = ? AND role = 'browser' AND state = 'active' AND hash = ? AND expires > ?
          AND endpoint = ? AND origin = ?`)
        .get(this.key, digest(credential), Date.now(), endpoint, origin) as Grant | undefined;
      if (!grant || origin === '-' || this.handle(grant.account) !== grant.handle) {
        this.anonymousFailure();
        return { status: 401 };
      }
      const allowed = grant.account === account && grant.scopes.split(',').includes(scope);
      const result = allowed ? run(grant) : { status: 403 };
      this.record(grant.id, action, grant.account, String(result.status));
      return result;
    });
  }

  /** Origin のないエージェント専用。失効処理と排他し、本文や任意の入力を監査に記録しない。 */
  agent(
    credential: string, endpoint: string,
    run: (grant: Pick<Grant, 'id' | 'account' | 'handle' | 'scopes'> & { serverId: string; epoch: string }) =>
      { status: number; body?: unknown; action: string; target?: string; result: string },
  ) {
    return transaction(this.db, () => {
      const realm = this.key;
      const grant = this.db.prepare(`SELECT id, account, handle, scopes FROM devices
        WHERE realm = ? AND role = 'agent' AND state = 'active' AND hash = ? AND expires > ?
          AND endpoint = ? AND origin = '-'`)
        .get(realm, digest(credential), Date.now(), endpoint) as Grant | undefined;
      if (!grant || this.handle(grant.account) !== grant.handle) {
        this.anonymousFailure();
        return { status: 401 };
      }
      const [serverId, epoch] = JSON.parse(realm);
      const reply = run({ ...grant, serverId, epoch });
      this.record(grant.id, reply.action, reply.target ?? grant.account, reply.result);
      return { status: reply.status, body: reply.body };
    });
  }

  private anonymousFailure() {
    if (!this.db.prepare(`SELECT 1 FROM audit WHERE actor = 'anonymous' AND action = 'check'
      AND time > ? LIMIT 1`).get(Date.now() - minute)) {
      this.record('anonymous', 'check', '-', 'denied');
    }
  }

  /** コード消費とトークン発行を一括で確定し、以後も要求ごとに権限を引き直す。 */
  request(pair: boolean, credential: string, endpoint: string, origin: string, fields: Record<string, unknown>) {
    return transaction(this.db, () => {
      const now = Date.now();
      if (pair) {
        this.db.prepare('DELETE FROM attempts WHERE time <= ?').run(now - minute);
        if (this.db.prepare('SELECT 1 FROM attempts LIMIT 1 OFFSET 9').get()) return { status: 429 };
        this.db.prepare('INSERT INTO attempts VALUES (?)').run(now);
      }
      const grant = this.db.prepare(`SELECT * FROM devices
        WHERE realm = ? AND state = ? AND hash = ? AND expires > ? AND endpoint = ? AND origin = ?`)
        .get(this.key, pair ? 'pending' : 'active', digest(credential), now, endpoint, origin) as Grant | undefined;
      if (!grant || this.handle(grant.account) !== grant.handle) {
        // 無認証の連続要求で監査 DB を埋めないよう、匿名の確認失敗は 1 分に 1 件に集約する。
        if (pair) this.record('anonymous', 'pair', '-', 'denied');
        else this.anonymousFailure();
        return { status: 401 };
      }
      if (pair) {
        if (fields.name !== grant.name || fields.endpoint !== endpoint ||
            (fields.account !== undefined && fields.account !== grant.account)) {
          this.record(grant.id, 'pair', grant.id, 'denied');
          return { status: 403 };
        }
        const token = secret();
        const expires = now + grant.lifetime;
        this.db.prepare("UPDATE devices SET hash = ?, state = 'active', expires = ? WHERE id = ?")
          .run(digest(token), expires, grant.id);
        this.record(grant.id, 'pair', grant.id, 'ok');
        return { status: 200, body: { id: grant.id, token, expires } };
      }
      const allowed = fields.account === grant.account && grant.scopes.split(',').includes(String(fields.scope));
      this.record(grant.id, 'check', grant.account, allowed ? 'ok' : 'denied');
      return allowed ? { status: 200, body: { id: grant.id, role: grant.role } } : { status: 403 };
    });
  }

  /** CLI と待ち受けの終了時に認証 DB を閉じる。 */
  close() {
    this.db.close();
  }
}
