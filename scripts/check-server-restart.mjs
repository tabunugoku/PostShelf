// 実機専用。既存の保存先には触れず、一時コピーで 1 回だけ異常終了を発生させる。
import { execFileSync } from 'node:child_process';
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { withCleanup } from '../server/cleanup.mjs';
import { sharedLibraryFiles } from '../server/src/service.mjs';

if (!['darwin', 'win32'].includes(process.platform) || process.argv[2] !== '--confirm') {
  throw new Error('USE_MAC_OR_WINDOWS_WITH_CONFIRM');
}
const socket = createServer();
await new Promise((resolve, reject) => socket.once('error', reject).listen(0, '127.0.0.1', resolve));
const port = socket.address().port;
await new Promise(resolve => socket.close(resolve));
socket.removeAllListeners('error');
const root = mkdtempSync(join(tmpdir(), 'postshelf-restart-'));
const data = join(root, 'sample');
const cli = join(root, 'server', 'cli.mjs');
const command = (action, ...args) => execFileSync(process.execPath, [cli, action, data, ...args], {
  encoding: 'utf8', windowsHide: true, timeout: 45000,
}).trim();
const ready = join(data, 'ready');
const crashed = join(data, 'crashed');
const marker = join(data, 'runtime', 'service.json');
await withCleanup(async () => {
  const files = ['server/cli.mjs', 'server/cleanup.mjs', 'server/src', 'docs/SERVER_OPERATIONS.ja.md',
    'docs/SERVER_OPERATIONS.en.md', ...sharedLibraryFiles.map(file => 'src/shared/' + file)];
  for (const file of files) cpSync(file, join(root, file), { recursive: true });
  const code = readFileSync(cli, 'utf8');
  const hook = "console.log('READY', endpoint);";
  if (!code.includes(hook)) throw new Error('MISSING_READY');
  writeFileSync(cli, code.replace(hook, `
    if (!existsSync(join(dir, 'crashed'))) {
      writeFileSync(join(dir, 'crashed'), String(process.pid));
      throw new Error('SIMULATED_STARTUP_FAILURE');
    }
    writeFileSync(join(dir, 'ready'), String(process.pid));
  `));
  command('init', String(port));
  command('install');
  for (let i = 0; i < 150 && !existsSync(ready); i++) await delay(1000);
  if (!existsSync(crashed)) throw new Error('NOT_STARTED');
  if (!existsSync(ready)) throw new Error('NOT_RESTARTED');
  if (JSON.parse(command('diagnose')).service !== 'running') throw new Error('NOT_RUNNING');
  command('stop');
  const pid = readFileSync(ready, 'utf8');
  await delay(70000);
  if (readFileSync(ready, 'utf8') !== pid || JSON.parse(command('diagnose')).service !== 'stopped') {
    throw new Error('UNEXPECTED_RESTART');
  }
  // 監視側だけが停止して待ち受けが残っていないか、同じポートを確保し直す。
  await new Promise((resolve, reject) => socket.once('error', reject).listen(port, '127.0.0.1', resolve));
  await new Promise(resolve => socket.close(resolve));
}, () => {
  if (existsSync(marker)) {
    try {
      command('uninstall');
    } catch (error) {
      console.error('Check temporary registration:', data);
      throw error;
    }
  }
  rmSync(root, { recursive: true, force: true });
});
console.log('restart, stop and uninstall OK');
