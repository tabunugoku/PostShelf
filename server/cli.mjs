import { randomUUID } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { once } from 'node:events';
import { spawn } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';
import { withCleanup } from './cleanup.mjs';

const supervised = !!process.channel;

function defaultDirectory() {
  const home = homedir();
  if (process.platform === 'darwin') return join(home, 'Library', 'Application Support', 'PostShelf Server');
  if (process.platform === 'win32') return join(process.env.LOCALAPPDATA || join(home, 'AppData', 'Local'), 'PostShelfServer');
  return join(process.env.XDG_DATA_HOME || join(home, '.local', 'share'), 'postshelf-server');
}

function check(condition) {
  if (!condition) throw new Error('INVALID_ARGUMENTS');
}

// 画像の検査とコピーで API のイベントループを止めない。
function daily(dir) {
  let running = false;
  const tick = () => {
    if (running || !existsSync(join(dir, 'backup.json'))) return;
    running = true;
    const child = spawn(process.execPath, [process.argv[1], 'backup-due', dir], {
      windowsHide: true,
      stdio: ['ignore', 'ignore', 'inherit'],
    });
    child.once('error', () => console.error('BACKUP_START_FAILED'));
    child.once('close', code => {
      running = false;
      if (code !== 0) console.error('BACKUP_ALERT');
    });
  };
  tick();
  return setInterval(tick, 3600000).unref();
}

// Windows のタスクは終了コード 1 でも完了扱いになることがある。短時間の失敗は 3 回まで再試行する。
async function supervise(dir) {
  let failures = 0;
  for (;;) {
    const started = Date.now();
    const child = spawn(process.execPath, [process.argv[1], 'serve', dir], {
      windowsHide: true,
      stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
    });
    const [code] = await once(child, 'exit');
    if (code === 0) return;
    if (Date.now() - started >= 300000) failures = 0;
    failures++;
    if (failures > 3) throw new Error('RESTART_LIMIT');
    await delay(10000);
  }
}

// 診断は失敗の理由も固定した分類で返す。OS の応答やファイル内の文字列をそのまま表示しない。
async function diagnose(dir) {
  const { DatabaseSync } = await import('node:sqlite');
  const { BETA_VERSION } = await import('./src/version.mjs');
  const { VERSION } = await import('./src/schema.mjs');
  const { destination } = await import('./src/destination.mjs');
  const { verifyDatabase } = await import('./src/recovery.ts');
  const { service, matchesRuntime } = await import('./src/service.mjs');
  const { backupWarning } = await import('./src/libraryApi.ts');
  const file = join(dir, 'library.sqlite');
  const result = {
    version: BETA_VERSION, node: process.versions.node, platform: process.platform,
    runtimeMatches: matchesRuntime(dir),
    configuration: 'invalid', database: 'unavailable', service: 'unknown', backupWarning: backupWarning(file),
  };
  try {
    const config = join(dir, 'server.json');
    check(lstatSync(config).isFile());
    const { port, proxy } = JSON.parse(readFileSync(config, 'utf8'));
    destination(port, proxy);
    result.configuration = proxy ? 'serve' : 'local';
  } catch {
    // 設定が壊れていても他の項目は調べる。
  }
  try {
    check(lstatSync(file).isFile());
    const db = new DatabaseSync(file, { readOnly: true });
    try {
      db.exec('PRAGMA trusted_schema = OFF; BEGIN');
      result.database = verifyDatabase(db) === VERSION ? 'ok' : 'migration-required';
    } finally {
      db.close();
    }
  } catch {
    // ロック競合でも本文やエラーの詳細は返さない。
  }
  try {
    const state = (await service('status', dir)).toLowerCase();
    if (['running', 'active'].includes(state)) result.service = 'running';
    if (['ready', 'stopped', 'inactive', 'not running'].includes(state)) result.service = 'stopped';
    if (['failed', 'disabled', 'not-installed'].includes(state)) result.service = state;
  } catch {
    // 常駐登録を照合できない場合は unknown を保つ。
  }
  console.log(JSON.stringify(result));
}

async function main() {
  if (Number(process.versions.node.split('.')[0]) < 24) throw new Error('NODE_24_REQUIRED');
  const [action, directory = '-', ...args] = process.argv.slice(2);
  if (action === 'help') {
    check(['ja', 'en', '-'].includes(directory) && !args.length);
    const lang = directory === '-' ? 'ja' : directory;
    console.log(readFileSync(new URL('../docs/SERVER_OPERATIONS.' + lang + '.md', import.meta.url), 'utf8'));
    return;
  }
  const dir = directory === '-' ? defaultDirectory() : directory;
  check(isAbsolute(dir));
  const config = join(dir, 'server.json');
  const file = join(dir, 'library.sqlite');
  const auth = join(dir, 'devices.sqlite');
  const { DatabaseSync } = await import('node:sqlite');
  const { verifyDatabase } = await import('./src/recovery.ts');
  const { destination } = await import('./src/destination.mjs');
  const { listen } = await import('./src/listener.ts');
  if (action === 'init') {
    check(args.length <= 2 && !existsSync(config));
    destination(Number(args[0] ?? 17323), args[1]);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
  }
  const stat = lstatSync(dir);
  if (!stat.isDirectory() || (process.getuid && (stat.uid !== process.getuid() || (stat.mode & 0o077)))) {
    throw new Error('PRIVATE_DIRECTORY_REQUIRED');
  }
  if (action === 'supervise') {
    check(process.platform === 'win32' && !args.length);
    return supervise(dir);
  }
  if (action === 'diagnose') {
    check(!args.length);
    return diagnose(dir);
  }
  if (['start', 'stop', 'status', 'uninstall'].includes(action)) {
    check(args.length === 0);
    const { service } = await import('./src/service.mjs');
    const status = await service(action, dir);
    if (status !== undefined) console.log(status);
    return;
  }
  if (action === 'init' && !existsSync(file)) {
    check(['mapping.json', 'source.postshelf', 'pending.sqlite'].every(name => !existsSync(join(dir, name))));
    const { SCHEMA } = await import('./src/schema.mjs');
    const { transaction } = await import('./src/transaction.mjs');
    writeFileSync(file, '', { flag: 'wx', mode: 0o600 });
    const fresh = new DatabaseSync(file);
    await withCleanup(() => transaction(fresh, () => {
      fresh.exec(SCHEMA);
      fresh.prepare('INSERT INTO metadata VALUES (?, ?)').run(randomUUID(), randomUUID());
    }), () => fresh.close());
  }
  if (action !== 'init') check(lstatSync(config).isFile());
  if (['backup-set', 'backup-off', 'backup-status', 'backup-due'].includes(action)) {
    const { schedule } = await import('./src/schedule.ts');
    const result = await schedule(dir, action, args);
    if (result) console.log(JSON.stringify(result));
    return;
  }
  const settings = action === 'init'
    ? { port: Number(args[0] ?? 17323), proxy: args[1] }
    : JSON.parse(readFileSync(config, 'utf8'));
  const endpoint = destination(settings.port, settings.proxy);
  check(lstatSync(file).isFile());
  const library = new DatabaseSync(file, { readOnly: true });
  await withCleanup(async () => {
    library.exec('PRAGMA busy_timeout = 3000');
    const { VERSION } = await import('./src/schema.mjs');
    if (verifyDatabase(library) !== VERSION) throw new Error('MIGRATION_REQUIRED');
    if (action === 'init') {
      writeFileSync(config, JSON.stringify(settings), { flag: 'wx', mode: 0o600 });
      console.log(JSON.stringify({ dir, endpoint }));
      return;
    }
    if (action === 'install') {
      check(args.length === 0);
      const { service } = await import('./src/service.mjs');
      console.log(await service(action, dir));
      return;
    }
    const { Devices } = await import('./src/devices.ts');
    if (!existsSync(auth)) writeFileSync(auth, '', { flag: 'wx', mode: 0o600 });
    check(lstatSync(auth).isFile());
    let store;
    const devices = new Devices(auth, library);
    await withCleanup(async () => {
      if (action === 'serve') {
        check(args.length === 0);
        const { SqliteLibrary } = await import('./src/sqlite.ts');
        store = new SqliteLibrary(file);
        const server = await listen(devices, settings.port, settings.proxy, store);
        const stop = () => {
          server.close();
          server.closeAllConnections();
        };
        // タスクの停止で監視側だけが終了しても、子を残さない。
        if (supervised) process.once('disconnect', stop);
        process.once('SIGINT', stop);
        process.once('SIGTERM', stop);
        let timer;
        try {
          console.log('READY', endpoint);
          timer = daily(dir);
          const closed = once(server, 'close');
          if (supervised && !process.connected) stop();
          await closed;
        } finally {
          clearInterval(timer);
          process.off('disconnect', stop);
          if (supervised && process.connected) process.disconnect();
          if (server.listening) stop();
        }
      } else if (action === 'mcp-token' || action === 'mcp-reissue') {
        const replace = action === 'mcp-reissue' ? args.shift() : undefined;
        const [name, account, scopes, days, confirm] = args;
        check(args.length === 5 && confirm === '--confirm');
        if (!process.stdout.isTTY) throw new Error('INTERACTIVE_TERMINAL_REQUIRED');
        const grant = devices.agentToken(name, account, scopes, endpoint, Number(days), replace);
        console.log(JSON.stringify({ url: endpoint + '/mcp', ...grant }));
      } else if (action === 'issue' || action === 'reissue') {
        const replace = action === 'reissue' ? args.shift() : undefined;
        const [name, role, account, scopes, origin, days, confirm] = args;
        check(args.length === 7 && confirm === '--confirm');
        // パイプや常駐ログに登録コードを流さない。
        if (!process.stdout.isTTY) throw new Error('INTERACTIVE_TERMINAL_REQUIRED');
        console.log(JSON.stringify(devices.issue(name, role, account, scopes, endpoint, origin, Number(days), replace)));
      } else if (action === 'revoke') {
        check(args.length === 2 && args[1] === '--confirm');
        devices.revoke(args[0]);
      } else {
        check(['devices', 'audit'].includes(action) && !args.length);
        console.log(JSON.stringify(action === 'audit' ? devices.audit() : devices.list()));
      }
    }, () => store?.close(), () => devices.close());
  }, () => library.close());
}

try {
  await main();
} catch (error) {
  const reason = /^[A-Z0-9_]+$/.test(error.message) ? error.message : error.code ?? 'SERVER_FAILED';
  console.error(process.argv[2] === 'diagnose' ? 'DIAGNOSTICS_UNAVAILABLE' : reason);
  process.exitCode = 1;
}
