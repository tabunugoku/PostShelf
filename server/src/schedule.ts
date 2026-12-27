import { randomUUID } from 'node:crypto';
import {
  existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, rmdirSync,
  statfsSync, unlinkSync, writeFileSync,
} from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, sep } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { copyDatabase } from './recovery.ts';

type Counts = { images: number; missing: number | null };
type Generation = Counts & { name: string; checksum: string; time: number };
type Schedule = {
  enabled: boolean;
  target: string;
  id: string;
  keep: number;
  minMiB: number;
  server: string;
  epoch: string;
  history: Generation[];
  attempt?: number;
  counts?: Counts;
  alert?: string;
  working?: string;
  interrupted?: { time?: number; folder?: string }[];
  cleanupFailed?: string;
  retiring?: Generation;
};

function check(value: unknown, reason = 'INVALID_BACKUP_SETTINGS'): asserts value {
  if (!value) throw new Error(reason);
}

function save(path: string, state: Schedule) {
  const temp = path + '.' + randomUUID();
  writeFileSync(temp, JSON.stringify(state), { flag: 'wx', mode: 0o600, flush: true });
  // Windows では直前の置き換えや別プロセスの読み取りで短時間だけ置換が拒まれる。
  // 退避専用プロセス内で待ち、古い状態ファイルは置換に成功するまで残す。
  for (let attempt = 0; ; attempt++) {
    try {
      renameSync(temp, path);
      return;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (attempt >= 6 || (code !== 'EPERM' && code !== 'EBUSY')) {
        unlinkSync(temp);
        throw error;
      }
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20 * 2 ** attempt);
    }
  }
}

function identity(db: DatabaseSync) {
  const row = db.prepare('SELECT server_id,epoch FROM metadata').get()!;
  return { server: String(row.server_id), epoch: String(row.epoch) };
}

function validate(dir: string, state: Schedule) {
  const { target, id, keep, minMiB } = state;
  check(Number.isInteger(keep) && keep >= 2 && keep <= 365);
  check(Number.isSafeInteger(minMiB) && minMiB >= 0);
  check(isAbsolute(target) && basename(target) === 'postshelf-daily-' + id);
  const path = relative(realpathSync(dir), target);
  check(isAbsolute(path) || path.startsWith('..' + sep), 'INVALID_BACKUP_TARGET');
}

function destination(dir: string, state: Schedule) {
  validate(dir, state);
  const { target, id } = state;
  check(lstatSync(target).isDirectory() && realpathSync(target) === target, 'WRONG_BACKUP_TARGET');
  const marker = join(target, '.owner');
  check(lstatSync(marker).isFile() && readFileSync(marker, 'utf8') === id, 'WRONG_BACKUP_TARGET');
}

function lowSpace(state: Schedule) {
  const { bavail, bsize } = statfsSync(state.target, { bigint: true });
  return bavail * bsize < BigInt(state.minMiB) * 1048576n;
}

// 手動退避や中断した世代は列挙対象にしない。管理外のファイルがあれば削除前に止める。
function expire(target: string, item: Generation, resume: boolean) {
  check(/^postshelf-backup-[a-zA-Z0-9]{6}$/.test(item.name));
  const dir = join(target, item.name);
  const entry = lstatSync(dir, { throwIfNoEntry: false });
  if (!entry) return;
  check(entry.isDirectory());
  const files = ['snapshot.sqlite'];
  const objects = join(dir, 'images');
  const hashes: string[] = [];
  const contents = readdirSync(dir);
  const images = contents.includes('images');
  if (item.missing !== null) files.push('images.json');
  files.push('snapshot.sha256');
  if (images) {
    check(item.missing !== null);
    check(lstatSync(objects).isDirectory());
    for (const hash of readdirSync(objects)) {
      check(/^[0-9a-f]{64}$/.test(hash) && lstatSync(join(objects, hash)).isFile());
      hashes.push(hash);
    }
    check(resume ? hashes.length <= item.images : hashes.length === item.images);
  } else check(resume || item.missing === null);
  check(contents.every(name => name === 'images' || files.includes(name)));
  const remaining = files.filter(name => contents.includes(name));
  check(resume || remaining.length === files.length);
  for (const name of remaining) check(lstatSync(join(dir, name)).isFile());
  if (contents.length) check(readFileSync(join(dir, 'snapshot.sha256'), 'utf8') === item.checksum);
  for (const hash of hashes) unlinkSync(join(objects, hash));
  if (images) rmdirSync(objects);
  for (const name of remaining) unlinkSync(join(dir, name));
  rmdirSync(dir);
}

function prune(path: string, state: Schedule) {
  let current = '';
  try {
    removeExpired(path, state, name => { current = name; });
    if (state.cleanupFailed) {
      delete state.cleanupFailed;
      save(path, state);
    }
  } catch {
    state.cleanupFailed = current;
    throw new Error('PRUNE_FAILED');
  }
}

function removeExpired(path: string, state: Schedule, checking: (name: string) => void) {
  // 手で世代ごと退避・削除された場合は、存在しない世代を保持数に含めない。
  const present = state.history.filter(item => {
    checking(item.name);
    check(/^postshelf-backup-[a-zA-Z0-9]{6}$/.test(item.name));
    const folder = join(state.target, item.name);
    const entry = lstatSync(folder, { throwIfNoEntry: false });
    if (!entry) return false;
    check(entry.isDirectory() && lstatSync(join(folder, 'snapshot.sqlite')).isFile());
    return true;
  });
  if (present.length !== state.history.length) {
    checking(state.history[0].name);
    check(present[0] === state.history[0], 'LATEST_BACKUP_MISSING');
    state.history = present;
    save(path, state);
  }
  while (state.retiring || state.history.length > state.keep) {
    const resume = !!state.retiring;
    const old = state.retiring ?? state.history.pop()!;
    checking(old.name);
    check(!state.history.some(entry => entry.name === old.name));
    state.retiring = old;
    save(path, state);
    expire(state.target, old, resume);
    delete state.retiring;
    save(path, state);
  }
}

function failure(error: unknown) {
  if (error instanceof Error && /^[A-Z_]+(: [a-f0-9]{64}(\n[A-Z_]+: [a-f0-9]{64})*)?$/.test(error.message)) {
    return error.message;
  }
  return (error as NodeJS.ErrnoException)?.code ?? 'BACKUP_FAILED';
}

async function run(dir: string, path: string, state: Schedule, now: number) {
  const last = state.history[0];
  if (!state.enabled) return;
  const due = !last || now < last.time || now - last.time >= 86400000;
  if (!due && !state.retiring && !state.cleanupFailed && state.history.length <= state.keep) return;
  const counts: Counts = { images: 0, missing: null };
  try {
    if (state.alert === 'RUNNING') {
      (state.interrupted ??= []).push({ time: state.attempt, folder: state.working });
      console.error('BACKUP_INTERRUPTED');
    }
    destination(dir, state);
    // 旧世代に管理外のファイルがあっても、次の日の退避を先に確定できるようにする。
    if (!due) {
      prune(path, state);
      delete state.alert;
      save(path, state);
    }
    check(!lowSpace(state), 'LOW_SPACE');
    if (!due) return;
    state.attempt = now;
    state.alert = 'RUNNING';
    delete state.counts;
    delete state.working;
    save(path, state);
    const output = await copyDatabase('backup', join(dir, 'library.sqlite'), state.target, counts, {
      started(folder) {
        state.working = folder;
        save(path, state);
      },
      inspect(db) {
        const { server, epoch } = identity(db);
        check(server === state.server && epoch === state.epoch, 'GENERATION_CHANGED');
        state.counts = counts;
        if (last && last.missing !== null) check(counts.missing !== null, 'IMAGE_INDEX_LOST');
        if (last && last.images > 0) check(counts.images * 2 > last.images, 'IMAGE_COUNT_DROP');
      },
    });
    const folder = dirname(output);
    const checksum = readFileSync(join(folder, 'snapshot.sha256'), 'utf8');
    const item = { ...counts, name: basename(folder), checksum, time: now };
    // 確定を記録できなければ過去の世代を残す。容量警告時も削除しない。
    const next = { ...state, working: undefined, history: [item, ...state.history],
      alert: lowSpace(state) ? 'LOW_SPACE' : undefined };
    save(path, next);
    Object.assign(state, next);
    if (state.alert) throw new Error(state.alert);
    prune(path, state);
    return item;
  } catch (error) {
    if (state.working && !existsSync(state.working)) delete state.working;
    state.alert = failure(error);
    save(path, state);
    throw new Error(state.alert.split(':')[0]);
  }
}

/** 所有者用の設定と日次退避。専用 SQLite の排他は異常終了でも解放される。 */
export async function schedule(dir: string, action: string, args: string[], now = Date.now()) {
  const path = join(dir, 'backup.json');
  const load = (): Schedule => JSON.parse(readFileSync(path, 'utf8'));
  if (action === 'backup-status') {
    check(args.length === 0);
    return existsSync(path) ? load() : { enabled: false };
  }
  const lock = new DatabaseSync(join(dir, 'backup-lock.sqlite'));
  try {
    lock.exec('BEGIN IMMEDIATE');
    if (action === 'backup-set') {
      const [parent, count, threshold, confirm] = args;
      check(args.length === 4 && confirm === '--confirm' && isAbsolute(parent));
      check(/^\d+$/.test(count) && /^\d+$/.test(threshold));
      const id = randomUUID();
      const target = join(realpathSync(parent), 'postshelf-daily-' + id);
      const db = new DatabaseSync(join(dir, 'library.sqlite'), { readOnly: true });
      try {
        const state = { enabled: true, target, id, keep: Number(count), minMiB: Number(threshold),
          ...identity(db), history: [] };
        validate(dir, state);
        mkdirSync(target, { mode: 0o700 });
        writeFileSync(join(target, '.owner'), id, { flag: 'wx', mode: 0o600 });
        destination(dir, state);
        save(path, state);
        return state;
      } finally {
        db.close();
      }
    }
    if (action === 'backup-off') {
      check(args.length === 1 && args[0] === '--confirm');
      const state = load();
      state.enabled = false;
      save(path, state);
      return state;
    }
    check(action === 'backup-due' && !args.length);
    if (existsSync(path)) return await run(dir, path, load(), now);
  } finally {
    lock.close();
  }
}
