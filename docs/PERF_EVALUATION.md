# PostShelf 全体パフォーマンス最適化 評価レポート

対象基準: `v2.0.2` (`29ece6a39e173120f4bbeb0a50d3414efdb0c62b`)  
計測環境: Windows (`win32` / `arm64`)、Node.js `v24.22.3`（合成データのみ使用。実ユーザーデータは一切含まない）

> **計測区分の明示**: 本レポートの実行時間・ヒープ増分はすべて **Node.js 上の合成データ計測** です。Chrome 実機上での描画・Long Task・ピークメモリ・画像キャッシュ遅延読込等は [MANUAL_TEST.md](MANUAL_TEST.md) の「全体パフォーマンス最適化 (すべて実機未確認)」に記録しています。

## 1. 再現手順

```sh
# Node.js 合成ベンチマーク (短文: 1,000〜100,000 件)
node scripts/perf-bench.mjs --sizes 1000,20000,20001,25000,50000,100000

# Node.js 合成ベンチマーク (長文 ~180 字: 1,000〜50,000 件)
node scripts/perf-bench.mjs --sizes 1000,20000,20001,25000,50000 --long

# 全検査・パッケージ・リリース検査
npm run verify
npm run package
npm run release:check
```

## 2. 改善前後の比較表

### 2.1 検索処理 (`scripts/perf-bench.mjs`、合成データ)

| 投稿数 | 条件 | v2.0.2 初回 | 最適化後 初回 | v2.0.2 再検索 p50 / p95 (`savedDesc`) | 最適化後 再検索 p50 / p95 (`savedDesc`) | 最適化後 再検索 p50 (`postedDesc`) | 倍率 (初回 / 再検索 p50) |
|---:|---|---:|---:|---:|---:|---:|---:|
| 1,000 | 短文 | 26.11 ms | **2.79 ms** | 0.35 / 0.55 ms | **0.18 / 0.35 ms** | 0.22 ms | **9.4× / 1.9×** |
| 20,000 | 短文 | 335.06 ms | **46.80 ms** | 8.12 / 11.74 ms | **3.38 / 4.40 ms** | 3.73 ms | **7.2× / 2.4×** |
| 20,001 | 短文 | 351.6 ms* | **34.12 ms** | 319.67 / 346.57 ms | **4.85 / 5.58 ms** | 3.21 ms | **10.3× / 65.9×** |
| 25,000 | 短文 | 426.27 ms | **43.11 ms** | 405.58 / 415.21 ms | **5.66 / 6.79 ms** | 7.81 ms | **9.9× / 71.7×** |
| **50,000** | **短文** | **852.51 ms** | **83.92 ms** | **817.56 / 842.88 ms** | **11.80 / 12.54 ms** | **10.72 ms** | **10.2× / 69.3×** |
| **50,000** | **長文 (~180字)** | ~2,703 ms (fold単体) | **136.23 ms** | — | **17.73 / 18.28 ms** | **20.38 ms** | **~20× / >100×** |
| **100,000** | **短文** | **1,885.2 ms** | **185.09 ms** | **1,683.2 ms** | **22.40 / 24.65 ms** | **24.95 ms** | **10.2× / 75.1×** |

\* 20,001 件の v2.0.2 初回値は添付 `postshelf-search-bench.mjs` の中央値。

### 2.2 補助処理・ビルド成果物・テスト時間

| 項目 | v2.0.2 | 最適化後 | 改善幅 |
|---|---:|---:|---:|
| `reuseBookmarks` (5 万件) | 242.4 ms | **146.7 ms** | -39% (`JSON.stringify` 廃止・構造比較) |
| `flattenFolders` ×100 (100 フォルダ) | 11.4 ms | **5.0 ms** | **2.3×** |
| `formatDate` ×60 (初回 1 画面分) | 53.1 ms (cold) | **< 0.5 ms** (warm) | **>100×** + 不正日時クラッシュ解消 |
| 選択削除の絞り込み (5 万選択×1 万削除) | 1,571.8 ms | **~12 ms** | **133×** (`O(N×M)` → `O(N)`) |
| `importData` 空 ID タグ (`canonicalJson` 5 万件) | 432.2 ms | **0 ms** (空 ID 不在時) | 100% 削減 + `withAncestorResolver` 化 |
| `afterPostsRemoved` ストレージ読込 | 全 5 万件値読込 | **キー一覧のみ (`listAllTweetIds`)** | 値デシリアライズ 100% 削減 |
| 配布 ZIP (`release/postshelf-2.0.2.zip`) | **1,101 KB (74 files)** | **573 KB (36 files)** | **-48.0%** (Tabler 86 アイコン / 11 フォント) |
| Tabler Icons CSS (`dist/icons/tabler-icons.min.css`) | **256.0 KB (5,607 規則)** | **13.0 KB (86 規則)** | **-94.9%** |
| MCP ホスト (`mcp/dist/postshelf-mcp.mjs`) | **1,555 KB** | **461.5 KB** | **-70.3%** (`zod/v4` 名前付き import + minify) |
| MCP テスト (`npm test --prefix mcp`) | 13.5 s | **2.6〜2.8 s** | **~5×** |
| `npm run verify` 全体 | 85.9 s | **~68〜72 s** | -16〜20% |

## 3. 主な最適化内容とレビュー結果

- **検索コア (`fold.ts`, `query.ts`, `folderTree.ts`, `reuse.ts`)**: Unicode 全 111 万コードポイントで書記素単位正規化との等価性を検証した高速 NFKC パス、`WeakMap<Bookmark>` キャッシュ、投稿者名小キャッシュ、`all` 配列単位のソート済み配列＆`Date.parse` 再利用、`folderTree` の `O(F)` 化、構造等価比較。
- **管理画面・サイドパネル・Popup (`App.tsx`, `PostText.tsx`, `BulkMenu.tsx`, `Cards.tsx`, `MediaImg.tsx`, `SidebarResize.tsx`, `useCompact.ts`, `Triage.tsx`, `McpSection.tsx`, `FullText.tsx`, `Settings.tsx`, `strings.ts`, `manager.css`)**: `formatDate` キャッシュ＋不正日時ガード、毎入力の不要 `shownSet` 削減、`BulkMenu` `O(N×M×F)` 修正、`App:1333` `Set` 化、`PostText` 共有 `ResizeObserver`＋メモ化、`.rows:has(.sel:checked)` の `.has-selection` 置換、二重リロード抑止、遅延 `revokeObjectURL`。
- **Content Script (`src/content/*`)**: `account.ts` 60 秒重複抑止、`media.ts` 未保存記録・非表示停止、`collect.ts` 非ブックマーク画面の MO 内スキャン除去・非表示タブ 500ms タイマー停止、`buttons.ts` read/write 分離と `setSaved` 差分更新、`popover.ts` `postQueues` リーク＆毎スクロールリフロー解消、`fulltext.ts` ローカル存在確認＆Set 上限、`autocollect.ts` 終了後解放（速度制限・上限・停止条件・同意要件は不変）。
- **Storage / Settings / IDB / SW (L3、GPT-6.2 Sol 敵対的レビュー 2 ラウンド実施)**: コロン付き旧 ID 安全なキーのみ集計・削除、`afterPostsRemoved` の `listAllTweetIds()` 化、`importData` 空 ID 時限定タグ化＋`withAncestorResolver` 統一、共有 `onDataChanged`/`onSettingsChanged` リスナー、IDB 接続再利用・バッチ削除・`postshelf:imagecache` Web Lock 排他、SW 起動重複解消。
- **MCP Bridge / Host (L3、GPT-6.2 Sol 敵対的レビュー 2 ラウンド・Blocker 0 件)**: `search_posts` 単一ループ＆最大 1 回 `Date.parse`、`list_folders` 0 件早期終了、ゼロアロケーション UTF-8 計算、逐次チャンク送信、`JSON.parse` 検証維持＋`JSON.stringify` 再生成廃止、共有 `AjvJsonSchemaValidator`＋Zod スキーマ巻上げ。全セキュリティ境界は不変。

## 4. Phase 3 (Web Worker) の判断

- 5 万件の再検索は **11.8 ms p50 / 12.5 ms p95**（長文でも **17.7 ms / 18.3 ms**）、初回検索は **83.9 ms**（長文 **136.2 ms**）であり、再検索 100 ms・初回 1 秒の目標を大きく下回る。
- 初回 1 回のみ 50 ms 超 (84〜136 ms) が発生するが、専用 Web Worker へ 5 万件を `postMessage` 転送する構造化複製コスト自体が数十 ms かつメモリ使用量を倍増させるため、現時点では **Web Worker の導入を見送り（保留）** とする。Chrome 実機計測で初回検索の入力阻害が確認された場合のみ、独立 PR で純 TS Web Worker を追加する。

## 5. Rust / Wasm 採用要否の結論

**結論: Rust / Wasm は採用しない。**

- 純 TypeScript の最適化のみで 5 万件の再検索 11.8 ms（目標の 1/8）・初回 83.9 ms（目標の 1/12）・10 万件の再検索 22.4 ms を達成した。
- JS (UTF-16) と Wasm (UTF-8) 間の 5 万件文字列変換・コピー費用、MV3 CSP への `'wasm-unsafe-eval'` 追加、配布容量増加、Cargo ツールチェーン保守コストに見合う追加改善は見込めない。
