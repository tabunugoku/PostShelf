import { randomBytes, randomUUID } from 'node:crypto';
import {
  closeSync,
  constants,
  existsSync,
  fchmodSync,
  fstatSync,
  fsyncSync,
  linkSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  statSync,
  unlinkSync,
  writeSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { isValidMcpProfileId, MCP_MAX_PORT, MCP_MIN_PORT } from '../../src/shared/mcpprotocol.js';

/** 設定ファイル (トークン) を置くディレクトリの既定値 (`~/.postshelf-mcp`) */
export function defaultConfigDir(home: string = homedir()): string {
  return join(home, '.postshelf-mcp');
}

/**
 * config.json の中身。トークンだけを置く。ポートなどの実行時の情報は runtime-<pid>.json に分ける。
 */
export interface HostConfig {
  token: string;
  createdAt: string;
}

/**
 * runtime-<pid>.json の中身。そのプロセスが待ち受けている間だけ存在する。
 * instanceId は Native Messaging の接続ごとに 1 回作る乱数 (同じ接続で待ち受けを作り直しても変えない)。
 * 証明に含め、ポートが再利用されても別のホストへ転送しないために使う。
 */
export interface RuntimeInfo {
  port: number;
  pid: number;
  startedAt: string;
  instanceId: string;
  /** このホストが使う設定ファイルの識別子 (Chrome プロファイル単位でトークンを分離する。省略時は既定の config.json) */
  profileId?: string;
}

const CONFIG_FILE = 'config.json';
/** 設定を作るときの排他ロック。複数のプロセスが同時に作って、互いのトークンを上書きしないため */
const CONFIG_LOCK_FILE = 'config.lock';
/** 古いロックの回収を 1 プロセスだけに限る排他ファイル */
const CONFIG_REAP_LOCK_FILE = 'config.lock.reap';
/** この時間より古いロックは、途中で落ちたプロセスの残骸として消す (ms) */
const CONFIG_LOCK_STALE_MS = 10_000;
/** 中身が空や壊れたままのロックを、途中で落ちた残骸として消すまでの時間 (ms) */
const CONFIG_LOCK_BROKEN_STALE_MS = 5_000;
/** linkSync に対応していない環境を示すエラーコード。このときは O_EXCL で直接作る */
const LINK_UNSUPPORTED_CODES = ['ENOTSUP', 'ENOSYS', 'EOPNOTSUPP', 'EPERM'];
/** ロックを待つ既定の上限 (ms)。これを超えたら例外にし、トークン無しで待ち受けない */
const CONFIG_LOCK_WAIT_MS = 5_000;
/** ロックを取れないときに試す間隔 (ms) と、試行回数の上限 (時間の上限と合わせて、無限に待たないため) */
const CONFIG_LOCK_RETRY_MS = 20;
const CONFIG_LOCK_MAX_ATTEMPTS = 1000;
const RUNTIME_PATTERN = /^runtime-(\d+)\.json$/;

/** トークンの形式: 乱数 32 バイトを 16 進 64 文字にしたもの。これ以外は不正として作り直す */
const TOKEN_PATTERN = /^[0-9a-f]{64}$/;

/** POSIX では O_NOFOLLOW でシンボリックリンクを開かない。Windows には無いので 0 にする */
const NOFOLLOW = constants.O_NOFOLLOW ?? 0;

/** Bearer トークンを 256 ビットの乱数から作る */
export function generateToken(): string {
  return randomBytes(32).toString('hex');
}

/** トークンの形式が正しいか。エラーには値を含めず、形式だけで判定する */
export function isValidToken(value: unknown): value is string {
  return typeof value === 'string' && TOKEN_PATTERN.test(value);
}

/** 設定ファイルのファイル名 (profileId があればプロファイル単位で分ける。不正な形式は拒否する) */
export function configFileName(profileId?: string): string {
  if (profileId === undefined) return CONFIG_FILE;
  if (!isValidMcpProfileId(profileId)) throw new Error('プロファイル ID の形式が正しくありません');
  return `config-${profileId}.json`;
}

/** 設定ファイルのロックファイル名 */
function configLockFileName(profileId?: string): string {
  if (profileId === undefined) return CONFIG_LOCK_FILE;
  if (!isValidMcpProfileId(profileId)) throw new Error('プロファイル ID の形式が正しくありません');
  return `config-${profileId}.lock`;
}

/** 設定ファイルのパス */
export function configFilePath(dir: string, profileId?: string): string {
  return join(dir, configFileName(profileId));
}

/** プロセスごとの実行時情報ファイルのパス (複数の Chrome プロファイルが互いを上書きしないように分ける) */
export function runtimeFilePath(dir: string, pid: number): string {
  return join(dir, `runtime-${pid}.json`);
}

/** パスの比較。Windows はファイル名の大文字・小文字を区別しないので、そのとき無視する */
function samePath(a: string, b: string): boolean {
  return process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b;
}

/**
 * 指定パスが存在するなら、シンボリックリンクや別の場所への転送 (ジャンクションなど) を拒否する。
 * lstat でリンクそのものを見たあと、realpath の結果が「実ディレクトリ + 同じ名前」と一致するかも確かめる。
 * 存在しないパスは通す (これから作るため)。
 */
function assertNotRedirected(path: string): void {
  let stat;
  try {
    stat = lstatSync(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw error;
  }
  if (stat.isSymbolicLink()) throw new Error('シンボリックリンクは使えません');
  const real = realpathSync.native(path);
  const expected = join(realpathSync.native(dirname(path)), basename(path));
  if (!samePath(real, expected)) throw new Error('転送されたパスは使えません');
}

/** 設定ディレクトリを作る。自身と親がシンボリックリンクや転送なら拒否し、POSIX では 0700 にする */
export function ensureConfigDir(dir: string): void {
  assertNotRedirected(dir);
  assertNotRedirected(dirname(dir));
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const stat = lstatSync(dir);
  if (!stat.isDirectory()) throw new Error('設定ディレクトリがディレクトリではありません');
  if (process.platform !== 'win32') chmodSync0700(dir);
}

function chmodSync0700(dir: string): void {
  const fd = openSync(dir, constants.O_RDONLY | NOFOLLOW);
  try {
    fchmodSync(fd, 0o700);
  } finally {
    closeSync(fd);
  }
}

/** 全バイトを書き切る (writeSync は部分的にしか書けないことがあるため) */
function writeAll(fd: number, buffer: Buffer): void {
  let offset = 0;
  while (offset < buffer.length) {
    offset += writeSync(fd, buffer, offset, buffer.length - offset);
  }
}

/**
 * JSON ファイルを読む。同じ fd に対して fstat (通常ファイルか・権限) を行い、
 * POSIX で権限が緩ければ fchmod で 0600 に締め直してから読む。無い・シンボリックリンク・壊れているなら undefined。
 */
function readJsonFile(file: string): unknown {
  // 開く前に転送 (シンボリックリンク・ジャンクション) を拒否する。NOFOLLOW が効かない Windows では、この確認が要になる
  // 設定ディレクトリ自体が転送 (ジャンクション等) されていないことも確かめる
  try {
    assertNotRedirected(dirname(file));
    assertNotRedirected(file);
  } catch {
    return undefined;
  }
  let fd: number;
  try {
    fd = openSync(file, constants.O_RDONLY | NOFOLLOW);
  } catch {
    return undefined;
  }
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile()) return undefined;
    if (process.platform !== 'win32' && (stat.mode & 0o077) !== 0) fchmodSync(fd, 0o600);
    return JSON.parse(readFileSync(fd, 'utf8'));
  } catch {
    return undefined;
  } finally {
    closeSync(fd);
  }
}

/** 一時ファイルを排他的に作り、全部書いて fsync する。作ったパスを返す */
function writeTemp(file: string, content: unknown): string {
  ensureConfigDir(dirname(file));
  assertNotRedirected(file);
  const tmp = `${file}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`;
  const fd = openSync(tmp, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | NOFOLLOW, 0o600);
  try {
    writeAll(fd, Buffer.from(JSON.stringify(content, null, 2) + '\n', 'utf8'));
    fsyncSync(fd);
  } catch (error) {
    closeSync(fd);
    tryUnlink(tmp);
    throw error;
  }
  closeSync(fd);
  return tmp;
}

function tryUnlink(path: string): void {
  try {
    unlinkSync(path);
  } catch {
    // 既に無ければ、それで良い
  }
}

/** JSON を原子的に置き換える。失敗したら一時ファイルを消す */
function writeFileAtomic(dir: string, file: string, content: unknown): void {
  const tmp = writeTemp(file, content);
  try {
    renameSync(tmp, file);
  } catch (error) {
    tryUnlink(tmp);
    throw error;
  }
}

/** 設定 (トークン) を読む。無い・シンボリックリンク・壊れている・トークンが不正なら undefined */
export function readConfig(dir: string, profileId?: string): HostConfig | undefined {
  let file: string;
  try {
    file = configFilePath(dir, profileId);
  } catch {
    return undefined;
  }
  const parsed = readJsonFile(file) as Partial<HostConfig> | undefined;
  if (!parsed || !isValidToken(parsed.token)) return undefined;
  return { token: parsed.token, createdAt: typeof parsed.createdAt === 'string' ? parsed.createdAt : '' };
}

/** 設定 (トークン) を書く (既存のファイルは原子的に置き換える)。作成と同じロックの中で書く */
export function writeConfig(dir: string, config: HostConfig, profileId?: string): void {
  withConfigLock(dir, () => writeFileAtomic(dir, configFilePath(dir, profileId), config), CONFIG_LOCK_WAIT_MS, profileId);
}

/** 同期的に待つ (ロックの取得を待つ間だけ使う。イベントループは使わない) */
function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/** ロックファイルの中身。作ったプロセスの pid と、作るたびに新しい所有 ID を持つ */
interface LockInfo {
  pid: number;
  ownerId: string;
  createdAt: string;
}

/** ロックファイルの中身を読む。壊れていれば undefined */
function readLockInfo(lock: string): LockInfo | undefined {
  try {
    const parsed = JSON.parse(readFileSync(lock, 'utf8')) as Partial<LockInfo>;
    if (!Number.isInteger(parsed.pid) || typeof parsed.ownerId !== 'string') return undefined;
    return { pid: parsed.pid as number, ownerId: parsed.ownerId, createdAt: String(parsed.createdAt ?? '') };
  } catch {
    return undefined;
  }
}

/**
 * pid のプロセスが生きているか。確認できない権限 (EPERM) は生きているものとして扱う。
 * 存在しない (ESRCH) ときだけ false を返す。
 */
function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/**
 * 古いロックを消す。対象は、(a) 期限切れで所有プロセスが存在しないロック、(b) 5 秒を超えても中身が読めないロック (空や壊れたもの)。
 * lockPath を直接は消さず、まず一意な名前へ renameSync で退避する。退避できた 1 プロセスだけが、退避したファイルが
 * 最初に調べたもの (同じ inode と mtime) か確かめてから消す。他のプロセスが直前に作った新しいロックを誤って消さないため。
 * 別のロックを退避してしまったときは元に戻す (戻せなければ、退避したファイルは残す)。
 */
function reclaimStaleConfigLock(lock: string): void {
  const reapLock = `${lock}.reap`;
  // 回収は、排他ファイル (config.lock.reap) を取れた 1 プロセスだけが行う。複数の待機者が同時に回収して、新しいロックを誤って退避しないため
  if (!acquireReapLock(reapLock)) return;
  try {
    reclaimUnderReapLock(lock);
  } finally {
    tryUnlink(reapLock);
  }
}

/** 回収用の排他ファイルを O_EXCL で新規に作る。作れたら true */
function tryCreateReapLock(reapLock: string): boolean {
  try {
    closeSync(openSync(reapLock, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | NOFOLLOW, 0o600));
    return true;
  } catch {
    return false;
  }
}

/**
 * 回収用の排他ファイルを取る。取れたら true。
 * 既にあるファイルが古い (CONFIG_LOCK_STALE_MS を超えた) 残骸なら、一意な名前へ renameSync で退避する。
 * 退避できた 1 プロセスだけが、退避したものの中身と期限を確かめてから消す。
 * 他の待機者が同時に消して作り直していても、退避したものが新しければ元に戻し、取れなかった扱いにする。
 */
function acquireReapLock(reapLock: string): boolean {
  if (tryCreateReapLock(reapLock)) return true;
  const moved = `${reapLock}.stale.${process.pid}.${randomBytes(6).toString('hex')}`;
  try {
    renameSync(reapLock, moved);
  } catch {
    // 既に他のプロセスが退避した、または消えた
    return false;
  }
  let stale = false;
  try {
    stale = Date.now() - lstatSync(moved).mtimeMs > CONFIG_LOCK_STALE_MS;
  } catch {
    stale = false;
  }
  if (!stale) {
    // 退避したのは新しい排他ファイルだったので、元の名前へ戻す (戻せなければ、その排他は失われるが、回収は次の機会に行う)
    try {
      linkSync(moved, reapLock);
    } catch {
      // 戻せなかった
    }
    tryUnlink(moved);
    return false;
  }
  tryUnlink(moved);
  return tryCreateReapLock(reapLock);
}

/** 回収の本体。排他ファイルを取った後に呼ぶ */
function reclaimUnderReapLock(lock: string): void {
  let before: ReturnType<typeof lstatSync>;
  try {
    before = lstatSync(lock);
  } catch {
    return;
  }
  const age = Date.now() - before.mtimeMs;
  const info = readLockInfo(lock);
  const stale = info ? age > CONFIG_LOCK_STALE_MS && !isProcessAlive(info.pid) : age > CONFIG_LOCK_BROKEN_STALE_MS;
  if (!stale) return;
  const reap = join(dirname(lock), `${CONFIG_LOCK_FILE}.reap.${process.pid}.${randomBytes(6).toString('hex')}`);
  try {
    renameSync(lock, reap);
  } catch {
    // 他のプロセスが先に退避した (またはロックが消えた)
    return;
  }
  let moved: ReturnType<typeof lstatSync>;
  try {
    moved = lstatSync(reap);
  } catch {
    return;
  }
  if (moved.ino === before.ino && moved.mtimeMs === before.mtimeMs) {
    tryUnlink(reap);
    return;
  }
  // 別のロック (直前に作られた新しいもの) を退避していた。元の場所に戻す
  try {
    linkSync(reap, lock);
    tryUnlink(reap);
  } catch {
    // 元の場所に別のロックがあるので戻せない。退避したファイルは消さずに残す
  }
}

/**
 * ロックを解放する。中身の所有 ID が自分のものと一致するときだけ消す (他のプロセスのロックを消さないため)。
 */
function releaseConfigLock(lock: string, ownerId: string): void {
  try {
    if (readLockInfo(lock)?.ownerId === ownerId) unlinkSync(lock);
  } catch {
    // 既に消えている、または読めないなら、消すものは無い
  }
}

/**
 * 設定ディレクトリの排他ロックを取る。O_EXCL で作ったロックファイル (中身は一意な所有 ID) の存在で判定する。
 * 試行回数と時間の両方に上限を置き、超えたら例外にする (削除の失敗があっても無限に再試行しない)。
 * 返り値は、自分の所有 ID のロックだけを消す解放の関数。
 */
/**
 * ロックを公開する。中身を全部書いて閉じた一時ファイルを、linkSync で lockPath に作る。
 * 途中の空のロックを他のプロセスに見せないため、中身を書き終えてから公開する。既にロックがあれば false。
 * linkSync に対応しない環境では O_EXCL で直接作る (その間は中身が空に見えうるが、古さの判定で回収される)。
 */
function publishConfigLock(lock: string, content: LockInfo): boolean {
  const bytes = Buffer.from(JSON.stringify(content), 'utf8');
  const tmp = join(dirname(lock), `${CONFIG_LOCK_FILE}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`);
  try {
    const fd = openSync(tmp, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | NOFOLLOW, 0o600);
    try {
      writeAll(fd, bytes);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    try {
      linkSync(tmp, lock);
      return true;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code ?? '';
      if (code === 'EEXIST') return false;
      if (!LINK_UNSUPPORTED_CODES.includes(code)) throw error;
    }
  } finally {
    tryUnlink(tmp);
  }
  let fd: number;
  try {
    fd = openSync(lock, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | NOFOLLOW, 0o600);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') return false;
    throw error;
  }
  try {
    writeAll(fd, bytes);
    fsyncSync(fd);
  } catch (error) {
    closeSync(fd);
    tryUnlink(lock);
    throw error;
  }
  closeSync(fd);
  return true;
}

function acquireConfigLock(dir: string, waitMs: number, profileId?: string): () => void {
  const lock = join(dir, configLockFileName(profileId));
  const ownerId = randomUUID();
  const content: LockInfo = { pid: process.pid, ownerId, createdAt: new Date().toISOString() };
  const deadline = Date.now() + waitMs;
  for (let attempt = 0; attempt < CONFIG_LOCK_MAX_ATTEMPTS && Date.now() <= deadline; attempt++) {
    if (!publishConfigLock(lock, content)) {
      reclaimStaleConfigLock(lock);
      sleepSync(CONFIG_LOCK_RETRY_MS);
      continue;
    }
    return () => releaseConfigLock(lock, ownerId);
  }
  throw new Error('設定ファイルのロックを取れませんでした');
}

/**
 * config.json (または config-<profileId>.json) を書くすべての経路の入口。
 * 設定ディレクトリを確かめ、ロックを取ってから action を実行し、必ず解放する。
 */
export function withConfigLock<T>(
  dir: string,
  action: () => T,
  waitMs: number = CONFIG_LOCK_WAIT_MS,
  profileId?: string,
): T {
  ensureConfigDir(dir);
  const release = acquireConfigLock(dir, waitMs, profileId);
  try {
    return action();
  } finally {
    release();
  }
}

/**
 * 設定を読む。有効な設定が無ければ作る。ロックを取ってから、もう一度読み直し (別のプロセスが先に作っていれば、それを使う)、
 * 無ければ一時ファイルを fsync してから renameSync で置く。有効な設定は上書きしない。
 * 作れなければ例外にし、呼び出し側でトークン無しの待ち受けを防ぐ。
 */
export function loadOrCreateConfig(dir: string, lockWaitMs: number = CONFIG_LOCK_WAIT_MS, profileId?: string): HostConfig {
  const existing = readConfig(dir, profileId);
  if (existing) return existing;
  return withConfigLock(
    dir,
    () => {
      const again = readConfig(dir, profileId);
      if (again) return again;
      const created: HostConfig = { token: generateToken(), createdAt: new Date().toISOString() };
      writeFileAtomic(dir, configFilePath(dir, profileId), created);
      return created;
    },
    lockWaitMs,
    profileId,
  );
}

/** トークンを作り直して保存する。旧トークンはこの時点で使えなくなる。runtime-<pid>.json には触らない */
export function rotateToken(dir: string, profileId?: string): HostConfig {
  const next: HostConfig = { token: generateToken(), createdAt: new Date().toISOString() };
  writeConfig(dir, next, profileId);
  return next;
}

function isRuntimeInfo(value: unknown, pid: number): value is RuntimeInfo {
  if (typeof value !== 'object' || value === null) return false;
  const { port, pid: storedPid, startedAt, instanceId, profileId } = value as Partial<RuntimeInfo>;
  return (
    typeof port === 'number' &&
    Number.isInteger(port) &&
    port >= MCP_MIN_PORT &&
    port <= MCP_MAX_PORT &&
    storedPid === pid &&
    (startedAt === undefined || typeof startedAt === 'string') &&
    typeof instanceId === 'string' &&
    instanceId.length > 0 &&
    (profileId === undefined || isValidMcpProfileId(profileId))
  );
}

/** 指定 pid の実行時情報を読む。形が合わなければ undefined */
export function readRuntime(dir: string, pid: number): RuntimeInfo | undefined {
  const parsed = readJsonFile(runtimeFilePath(dir, pid));
  if (!isRuntimeInfo(parsed, pid)) return undefined;
  return {
    port: parsed.port,
    pid,
    startedAt: parsed.startedAt ?? '',
    instanceId: parsed.instanceId,
    ...(parsed.profileId !== undefined ? { profileId: parsed.profileId } : {}),
  };
}

/** 設定ディレクトリ内の全ての実行時情報を読む (読み込み途中で消えたファイルは無視する) */
export function listRuntimes(dir: string): RuntimeInfo[] {
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return [];
  }
  const found: RuntimeInfo[] = [];
  for (const name of names) {
    const match = RUNTIME_PATTERN.exec(name);
    if (!match) continue;
    const info = readRuntime(dir, Number(match[1]));
    if (info) found.push(info);
  }
  return found;
}

/** 実行時情報を書く (pid ごとのファイル) */
export function writeRuntime(dir: string, info: RuntimeInfo): void {
  writeFileAtomic(dir, runtimeFilePath(dir, info.pid), info);
}

/** 自分の pid の実行時情報を消す。他のホストのファイルには触らない */
export function removeRuntime(dir: string, pid: number): void {
  tryUnlink(runtimeFilePath(dir, pid));
}

/** ログファイルの大きさの上限。超えたら 1 世代だけ残して作り直す */
const LOG_MAX_BYTES = 1024 * 1024;

/**
 * ログを stderr と `log.txt` に書く。stdout は Native Messaging 専用なので使わない。
 * トークンは書く前に伏せ字にする。log.txt はシンボリックリンクを開かない (O_NOFOLLOW)。
 */
export function createLogger(dir: string): (message: string, secret?: string) => void {
  const file = join(dir, 'log.txt');
  return (message, secret) => {
    let line = `${new Date().toISOString()} ${message}`;
    if (secret) line = line.split(secret).join('[REDACTED]');
    process.stderr.write(line + '\n');
    try {
      ensureConfigDir(dir);
      assertNotRedirected(file);
      if (existsSync(file) && statSync(file).size > LOG_MAX_BYTES) renameSync(file, `${file}.old`);
      const fd = openSync(file, constants.O_WRONLY | constants.O_CREAT | constants.O_APPEND | NOFOLLOW, 0o600);
      try {
        writeAll(fd, Buffer.from(line + '\n', 'utf8'));
      } finally {
        closeSync(fd);
      }
    } catch {
      // ログが書けなくても拡張とエージェントの動作は止めない
    }
  };
}
