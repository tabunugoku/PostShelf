import { defineConfig } from 'vitest/config';

// mcp/ は親のリポジトリ (拡張) とは別の設定で動かす。親の vitest.config.ts を読まないよう、ここで固定する。
export default defineConfig({
  test: {
    environment: 'node',
    globals: true,
    include: ['test/**/*.test.ts'],
    root: import.meta.dirname,
  },
});
