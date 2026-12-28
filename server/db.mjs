import { lstatSync } from 'node:fs';
import { resolve } from 'node:path';
import { withCleanup } from './cleanup.mjs';

// 所有者が手元で実行する試作 DB 専用のコマンド。対応変更は現在の値と明示確認を要求する。
const [mode, source, ...args] = process.argv.slice(2);

async function main() {
  if (Number(process.versions.node.split('.')[0]) < 24) throw new Error('NODE_24_REQUIRED');
  if (mode === 'maintain' && source && (!args.length || (args.length === 1 && args[0] === '--confirm'))) {
    const { maintain } = await import('./src/maintenance.ts');
    console.log(JSON.stringify(maintain(source, args.length === 1)));
    return;
  }
  if (mode === 'account-data' && source) {
    const [parent, kind, ...ids] = args;
    const at = ids.indexOf('--confirm');
    if (at !== -1 && at !== ids.length - 2) throw new Error('INVALID_CONFIRMATION');
    const confirm = at === -1 ? undefined : ids.splice(at)[1];
    const preferDestination = kind === 'move' && ids.length === 3 && ids[2] === '--prefer-destination';
    if (preferDestination) ids.pop();
    if (!parent || !['move', 'erase', 'reset'].includes(kind) ||
        ids.length !== ({ move: 2, erase: 1, reset: 0 })[kind] || ids.some(id => !id)) {
      throw new Error('INVALID_ACCOUNT_ACTION');
    }
    const { editBackup } = await import('./src/accountData.ts');
    const action = { kind };
    if (preferDestination) action.preferDestination = true;
    if (ids.length) action.from = ids[0];
    if (ids.length === 2) action.to = ids[1];
    console.log(JSON.stringify(await editBackup(source, parent, action, confirm)));
    return;
  }
  const report = mode === 'backup' && args.length === 2 && args[1] === '--report';
  const modes = ['backup', 'backup-db', 'restore', 'migrate'];
  if (source && modes.includes(mode) && (args.length === 1 || report) && args[0]) {
    const { copyDatabase, migrateDatabase } = await import('./src/recovery.ts');
    if (mode === 'migrate') {
      console.log(await migrateDatabase(source, args[0]) ?? 'ALREADY_CURRENT');
    } else {
      const counts = report ? {} : undefined;
      const path = await copyDatabase(mode, source, args[0], counts);
      console.log(report ? JSON.stringify({ path, ...counts }) : path);
    }
    return;
  }

  const list = mode === 'accounts' && args.length === 0;
  const register = mode === 'register' && args.length === 2 && args[1] === '--confirm';
  const link = mode === 'link' && args.length === 4 && args[3] === '--confirm';
  if (!source || !(list || register || link)) {
    throw new Error([
      'node server/db.mjs backup <database> <output-directory> [--report]',
      'node server/db.mjs backup-db|migrate <database> <output-directory>',
      'node server/db.mjs restore <backup-directory> <output-directory>',
      'node server/db.mjs account-data <backup-directory> <output-directory> move FROM TO [--prefer-destination]|erase ID|reset [--confirm VALUE]',
      'node server/db.mjs accounts <database>',
      'node server/db.mjs register <database> <handle> --confirm',
      'node server/db.mjs link <database> <id> <current|-> <next|-> --confirm',
    ].join('\n'));
  }
  const { DatabaseSync } = await import('node:sqlite');
  const { listAccounts, confirmAccount } = await import('./src/accounts.ts');
  const { verifyDatabase } = await import('./src/recovery.ts');
  const path = resolve(source);
  if (!lstatSync(path).isFile()) throw new Error('INVALID_SOURCE');
  const inspection = new DatabaseSync(path, { readOnly: true });
  const { VERSION } = await import('./src/schema.mjs');
  await withCleanup(() => {
    inspection.exec('PRAGMA busy_timeout = 3000');
    if (verifyDatabase(inspection) !== VERSION) throw new Error('MIGRATION_REQUIRED');
    if (list) console.log(JSON.stringify(listAccounts(inspection)));
  }, () => inspection.close());
  if (list) return;

  const db = new DatabaseSync(path);
  await withCleanup(() => {
    db.exec('PRAGMA busy_timeout = 3000; PRAGMA trusted_schema = OFF');
    const result = confirmAccount(db, register ? { kind: 'register', handle: args[0] } : {
      kind: 'link',
      id: args[0],
      expected: args[1] === '-' ? null : args[1],
      handle: args[2] === '-' ? null : args[2],
    });
    console.log(JSON.stringify(result));
  }, () => db.close());
}

try {
  await main();
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
