import { randomBytes } from 'node:crypto';
import {
  appendFileSync,
  chmodSync,
  closeSync,
  constants,
  existsSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

/** 設定ファイル (トークン) を置くディレクトリの既定値 (`~/.postshelf-mcp`) */
export function defaultConfigDir(home: string = homedir()): string {
  return join(home, '.postshelf-mcp');
}

/** config.json の中身。トークンは拡張に保存せず、このファイルだけに置く */
export interface HostConfig {
  token: string;
  /** 最後に待ち受けたポート (`stdio` モードの中継先を決めるため) */
  port?: number;
  createdAt: string;
}

const CONFIG_FILE = 'config.json';

/** トークンの形式: 乱数 32 バイトを 16 進 64 文字にしたもの。これ以外は不正として作り直す */
const TOKEN_PATTERN = /^[0-9a-f]{64}$/;

/** Bearer トークンを 256 ビットの乱数から作る */
export function generateToken(): string {
  return randomBytes(32).toString('hex');
}

/** トークンの形式が正しいか。エラーには値を含めず、形式だけで判定する */
export function isValidToken(value: unknown): value is string {
  return typeof value === 'string' && TOKEN_PATTERN.test(value);
}

/** 設定ファイルのパス */
export function configFilePath(dir: string): string {
  return join(dir, CONFIG_FILE);
}

/** 設定ディレクトリを作る。POSIX では 0700 にする (Windows は ACL に任せる) */
export function ensureConfigDir(dir: string): void {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (process.platform !== 'win32') chmodSync(dir, 0o700);
}

/**
 * 設定ファイルを読む。無い・通常ファイルでない (シンボリックリンク含む)・壊れている・トークンが不正なら undefined。
 * POSIX で権限が緩い (グループや他人に読める) ときは 0600 に締め直す。
 */
export function readConfig(dir: string): HostConfig | undefined {
  const file = configFilePath(dir);
  if (!existsSync(file)) return undefined;
  const stat = lstatSync(file);
  if (!stat.isFile()) return undefined;
  if (process.platform !== 'win32' && (stat.mode & 0o077) !== 0) chmodSync(file, 0o600);
  let parsed: Partial<HostConfig>;
  try {
    parsed = JSON.parse(readFileSync(file, 'utf8')) as Partial<HostConfig>;
  } catch {
    return undefined;
  }
  if (!isValidToken(parsed.token)) return undefined;
  const port = typeof parsed.port === 'number' && Number.isInteger(parsed.port) ? parsed.port : undefined;
  return { token: parsed.token, port, createdAt: typeof parsed.createdAt === 'string' ? parsed.createdAt : '' };
}

/**
 * 設定ファイルを書く。一時ファイルは PID と乱数の付いた名前で、O_EXCL により排他的に作る。
 * 書き終えてから rename で置き換えるので、途中の状態は見えない。
 */
export function writeConfig(dir: string, config: HostConfig): void {
  ensureConfigDir(dir);
  const file = configFilePath(dir);
  const tmp = `${file}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`;
  const fd = openSync(tmp, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY, 0o600);
  try {
    writeSync(fd, JSON.stringify(config, null, 2) + '\n');
  } finally {
    closeSync(fd);
  }
  try {
    renameSync(tmp, file);
  } catch (error) {
    rmSync(tmp, { force: true });
    throw error;
  }
}

/** 設定を読む。無い・不正なら作って保存する (ホストの初回起動と、壊れたファイルの作り直し) */
export function loadOrCreateConfig(dir: string): HostConfig {
  const existing = readConfig(dir);
  if (existing) return existing;
  const created: HostConfig = { token: generateToken(), createdAt: new Date().toISOString() };
  writeConfig(dir, created);
  return created;
}

/** トークンを作り直して保存する。旧トークンはこの時点で使えなくなる */
export function rotateToken(dir: string, port?: number): HostConfig {
  const latest = loadOrCreateConfig(dir);
  const next: HostConfig = { token: generateToken(), port: port ?? latest.port, createdAt: new Date().toISOString() };
  writeConfig(dir, next);
  return next;
}

/**
 * ポートだけを更新して保存する。トークンは必ずディスク上の最新の値を使う
 * (古いメモリの値で、別の経路で作り直された新しいトークンを上書きしないため)。
 */
export function savePort(dir: string, port: number): HostConfig {
  const latest = loadOrCreateConfig(dir);
  const next: HostConfig = { ...latest, port };
  writeConfig(dir, next);
  return next;
}

/** ログファイルの大きさの上限。超えたら 1 世代だけ残して作り直す */
const LOG_MAX_BYTES = 1024 * 1024;

/**
 * ログを stderr と `log.txt` に書く。stdout は Native Messaging 専用なので使わない。
 * トークンは書く前に伏せ字にする (呼び出し側が誤って渡しても出さないため)。
 */
export function createLogger(dir: string): (message: string, secret?: string) => void {
  const file = join(dir, 'log.txt');
  return (message, secret) => {
    let line = `${new Date().toISOString()} ${message}`;
    if (secret) line = line.split(secret).join('[REDACTED]');
    process.stderr.write(line + '\n');
    try {
      ensureConfigDir(dir);
      if (existsSync(file) && statSync(file).size > LOG_MAX_BYTES) renameSync(file, `${file}.old`);
      appendFileSync(file, line + '\n', { encoding: 'utf8', mode: 0o600 });
    } catch {
      // ログが書けなくても拡張とエージェントの動作は止めない
    }
  };
}
