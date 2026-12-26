import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { configDefaults, defineConfig } from 'vitest/config';

const CSS_TEXT_PREFIX = '\0css-text:';

// 新規の .test.ts は原則 node。DOM を使う場合は .dom.test.ts にする。.test.tsx はすべて jsdom。
// 既存の .test.ts はヘルパー経由の DOM 依存も含め、同じパターンを jsdom の対象と node の除外に使う。
const jsdomTests = [
  'test/**/*.test.tsx',
  'test/**/*.dom.test.ts',
  'test/{account-change-events,account-focus,accounts,autocollect,autocollect-account-wait}.test.ts',
  'test/{avatar-backfill-detail-page,avatar-backfill-display,avatar-emoji-detection}.test.ts',
  'test/{body-watch,button-*,buttons,buttons-*,dom-watch-unsubscribe,x-buttons-leaf-count}.test.ts',
  'test/collect{,-avatar-wait,-background-tab-timing,-button-requests,-count-*}.test.ts',
  'test/collect-{diagnosis-position,diff-save,late-load-wait,main-link-read-once,media-pending}.test.ts',
  'test/collect-{order-insert,pending-*,refresh-scheduling,reparse-seen,skip-seen-articles}.test.ts',
  'test/collect-{timeout-reread,vanished-*,wait-*}.test.ts',
  'test/{content,content-*,filters,health,messages-article-id,native,popover-*,settle-diagnosis}.test.ts',
  'test/folder-{button-resize-observer,create,create-menu-extra-icons,edit-menu-draft}.test.ts',
  'test/{fulltext-detail-page-read,fulltext-queue,imagecache,import-folder-validation,io}.test.ts',
  'test/media-backfill-{cache-guard,display,pending,read-targets}.test.ts',
  'test/quote-{nested-exclusion,not-added-on-resave,resave-and-fulltext,snapshot}.test.ts',
  'test/{selectors,selectors-first-match,snapshot-*,status-link-*,theme,translation-mark,video-poster-https}.test.ts',
  // Node のバージョンによって navigator や navigator.locks の有無が異なる。
  'test/{mcp-bridge,settings-web-lock,storage-web-lock}.test.ts',
];

export default defineConfig({
  // build.mjs の loader: { '.css': 'text' } と同じく、CSS を文字列として取り込む。
  // vitest は .css で終わる ID の中身を空にするので、拡張子を付け替えた ID にして、実際のファイルを読む
  plugins: [
    {
      name: 'css-as-text',
      enforce: 'pre',
      resolveId(source, importer) {
        if (source.endsWith('.css') && !source.startsWith(CSS_TEXT_PREFIX) && importer) return CSS_TEXT_PREFIX + resolve(dirname(importer), source).replace(/\.css$/, '.css-text');
      },
      load(id) {
        if (id.startsWith(CSS_TEXT_PREFIX)) {
          return `export default ${JSON.stringify(readFileSync(id.slice(CSS_TEXT_PREFIX.length).replace(/\.css-text$/, '.css'), 'utf8'))};`;
        }
      },
    },
  ],
  test: {
    globals: true,
    projects: [
      {
        extends: true,
        test: {
          name: 'node',
          environment: 'node',
          include: ['test/**/*.test.ts'],
          // 既存の拡張と MCP の開発環境では node:sqlite がなくても検査できるようにする。
          exclude: [
            ...configDefaults.exclude,
            ...jsdomTests,
            ...(Number(process.versions.node.split('.')[0]) < 24 ? ['test/sqlite-library.test.ts'] : []),
          ],
        },
      },
      {
        extends: true,
        test: {
          name: 'jsdom',
          environment: 'jsdom',
          include: jsdomTests,
          setupFiles: ['test/setup.ts'],
        },
      },
    ],
  },
});
