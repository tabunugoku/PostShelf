// 合成データのみを使う再現可能な性能ベンチマーク (Node.js 20+)。
// 実ユーザーのデータ、外部通信、ブラウザへのアクセスは一切行わない。
// 使い方: node scripts/perf-bench.mjs [--sizes 1000,20000,20001,25000,50000] [--long] [--out reports/bench.json]
import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { dirname, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const root = `${pathToFileURL(resolve('src')).href}/`;
registerHooks({
  resolve(specifier, context, next) {
    if (context.parentURL?.startsWith(root) && /^\.\.?\/[^.]+$/.test(specifier)) {
      return next(`${specifier}.ts`, context);
    }
    return next(specifier, context);
  },
});

if (!('chrome' in globalThis)) {
  globalThis.chrome = {
    i18n: { getMessage: (k) => k, getUILanguage: () => 'ja' },
  };
}

const args = process.argv.slice(2);
const argVal = (flag) => {
  const i = args.indexOf(flag);
  return i >= 0 ? args[i + 1] : undefined;
};
const sizes = (argVal('--sizes') ?? '1000,20000,20001,25000,50000')
  .split(',')
  .map((s) => Number(s.trim()))
  .filter((n) => Number.isFinite(n) && n > 0);
const longText = args.includes('--long');
const outPath = argVal('--out');

const { queryBookmarks, countFolders, authorHandles } = await import(`${root}shared/query.ts`);
const { reuseBookmarks } = await import(`${root}manager/reuse.ts`);
const { descendantsMap, flattenFolders, withAncestors, withAncestorResolver } = await import(`${root}shared/folderTree.ts`);
const { formatDate } = await import(`${root}shared/strings.ts`);

/** 架空のフォルダ木を生成する (最大 3 段) */
export function makeSyntheticFolders(count = 100) {
  return Array.from({ length: count }, (_, i) => ({
    id: `f${i}`,
    name: `Sample Folder ${i}`,
    icon: 'ti-folder',
    order: i,
    accountId: 'sample_a',
    parentId: i >= 30 ? `f${i % 30}` : i >= 10 ? `f${i % 10}` : undefined,
  }));
}

/** 架空のブックマークを生成する (日本語・半角濁点・全角英数・英語・絵文字を混在) */
export function makeSyntheticBookmarks(n, folderCount = 100, isLong = false) {
  const baseTime = 1_700_000_000_000;
  const body = isLong
    ? '今日は東京の喫茶店でコーヒーを飲みました。週末はｶﾞｰﾃﾞﾝを散歩して、新しい技術書とＡＢＣの本を読みました。☕ '.repeat(3)
    : '今日は東京の喫茶店でコーヒーを飲みました。週末はｶﾞｰﾃﾞﾝを散歩。';
  return Array.from({ length: n }, (_, i) => ({
    accountId: 'sample_a',
    tweetId: String(1_000_000_000_000_000_000n + BigInt(i)),
    savedAt: baseTime + i * 1000,
    folderIds: i % 5 === 0 ? ['inbox'] : [`f${i % 10}`, `f${10 + (i % 20)}`, `f${30 + (i % Math.max(1, folderCount - 30))}`],
    snapshot: {
      text: `${body}${i}`,
      author: `投稿者サンプル${i % 500}`,
      handle: `@sample_user_${i % 500}`,
      avatar: i % 3 === 0 ? undefined : `https://pbs.twimg.com/profile_images/${i % 500}.jpg`,
      media: i % 4 === 0 ? [`https://pbs.twimg.com/media/${i}.jpg`] : [],
      createdAt: new Date(baseTime - i * 60_000).toISOString(),
      url: `https://x.com/sample_user_${i % 500}/status/${i}`,
      hasVideo: i % 10 === 0,
      hasLink: i % 7 === 0,
    },
  }));
}

const percentile = (values, p) => {
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.floor((sorted.length - 1) * p));
  return Number(sorted[idx].toFixed(2));
};

const rev = execFileSync('git', ['rev-parse', '--short', 'HEAD'], { encoding: 'utf8' }).trim();
const folders = makeSyntheticFolders(100);
const desc = descendantsMap(folders);
const searchResults = [];

for (const n of sizes) {
  const all = makeSyntheticBookmarks(n, 100, longText);
  const queries = ['珈琲', 'コーヒー', 'ガーデン', '大阪'];
  const firstSamples = [];
  const repeatSamples = [];
  const postedRepeatSamples = [];

  const heapBefore = process.memoryUsage().heapUsed;
  const t0 = performance.now();
  const firstRows = queryBookmarks(all, { folderId: 'all', search: queries[0], sort: 'savedDesc' });
  firstSamples.push(performance.now() - t0);
  const heapAfter = process.memoryUsage().heapUsed;

  for (let rep = 0; rep < 3; rep++) {
    for (const q of queries) {
      const s = performance.now();
      queryBookmarks(all, { folderId: 'all', search: q, sort: 'savedDesc' });
      repeatSamples.push(performance.now() - s);
    }
  }
  for (let rep = 0; rep < 2; rep++) {
    for (const q of queries) {
      const s = performance.now();
      queryBookmarks(all, { folderId: 'all', search: q, sort: 'postedDesc' });
      postedRepeatSamples.push(performance.now() - s);
    }
  }

  searchResults.push({
    n,
    longText,
    first_ms: percentile(firstSamples, 0.5),
    repeat_savedDesc_p50_ms: percentile(repeatSamples, 0.5),
    repeat_savedDesc_p95_ms: percentile(repeatSamples, 0.95),
    repeat_postedDesc_p50_ms: percentile(postedRepeatSamples, 0.5),
    first_hits: firstRows.length,
    heap_delta_mb: Number(((heapAfter - heapBefore) / 1_048_576).toFixed(2)),
  });
}

// 補助処理の基準計測 (最大サイズで実施)
const maxN = Math.max(...sizes);
const bmsA = makeSyntheticBookmarks(maxN, 100, longText);
const bmsB = makeSyntheticBookmarks(maxN, 100, longText);
const measure = (fn) => {
  const s = performance.now();
  fn();
  return Number((performance.now() - s).toFixed(2));
};

const aux = {
  n: maxN,
  reuseBookmarks_ms: measure(() => reuseBookmarks(bmsA, bmsB)),
  countFolders_ms: measure(() => countFolders(bmsA, desc)),
  authorHandles_ms: measure(() => authorHandles(bmsA)),
  flattenFolders_x100_ms: measure(() => {
    for (let i = 0; i < 100; i++) flattenFolders(folders);
  }),
  withAncestors_ms: measure(() => {
    for (const b of bmsA) withAncestors(b.folderIds, folders);
  }),
  withAncestorResolver_ms: measure(() => {
    const r = withAncestorResolver(folders);
    for (const b of bmsA) r(b.folderIds);
  }),
  formatDate_x60_ms: measure(() => {
    for (let i = 0; i < Math.min(60, bmsA.length); i++) formatDate(bmsA[i].snapshot.createdAt);
  }),
};

const report = {
  rev,
  node: process.version,
  os: process.platform,
  arch: process.arch,
  timestamp: new Date().toISOString(),
  searchResults,
  aux,
};

const json = JSON.stringify(report, null, 2);
if (outPath) {
  mkdirSync(dirname(outPath), { recursive: true });
  writeFileSync(outPath, `${json}\n`, 'utf8');
}
console.log(json);
