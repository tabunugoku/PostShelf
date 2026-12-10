// npm run verify — ルートと mcp/ の typecheck / test / build と check:dist を一括実行する
import { execSync } from 'node:child_process';

const steps = [
  ['.', 'npm run typecheck'],
  ['.', 'npm test'],
  ['.', 'npm run build'],
  ['.', 'npm run check:dist'],
  ['mcp', 'npm run typecheck'],
  ['mcp', 'npm test'],
  ['mcp', 'npm run build'],
];

for (const [cwd, cmd] of steps) {
  console.log(`\n$ (${cwd}) ${cmd}`);
  execSync(cmd, { stdio: 'inherit', cwd });
}

console.log('\nverify OK');
