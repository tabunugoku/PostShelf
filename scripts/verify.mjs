// npm run verify で拡張と MCP の検査をまとめて実行する
import { execSync } from 'node:child_process';

const steps = [
  ['.', 'npm run lint'],
  ['.', 'npm run typecheck'],
  ['.', 'npm test'],
  ['.', 'node server/build-chrome.mjs'],
  ['.', 'node server/build-migration.mjs'],
  ['.', 'npm run build'],
  ['.', 'node server/build-beta.mjs'],
  ['.', 'node scripts/check-local-entries.mjs'],
  ['.', 'npm run check:dist'],
  ['.', 'node server/package-beta.mjs --candidate'],
  ['mcp', 'npm run typecheck'],
  ['mcp', 'npm test'],
  ['.', 'node mcp/check-server.mjs'],
  ['mcp', 'npm run build'],
  ['mcp', 'npm run check:notices'],
];

for (const [cwd, cmd] of steps) {
  console.log(`\n$ (${cwd}) ${cmd}`);
  execSync(cmd, { stdio: 'inherit', cwd });
}

console.log('\nverify OK');
