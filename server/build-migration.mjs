import { build } from 'esbuild';

// Chrome と同じバックアップ検査を Node.js の CLI に同梱する。
await build({
  entryPoints: ['server/migrate.mjs'],
  outfile: 'reports/migrate.mjs',
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node24',
});
