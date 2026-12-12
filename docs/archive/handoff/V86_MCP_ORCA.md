# 引き継ぎ指示書: v86 AI エージェント連携 (MCP) を Orca で進める

宛先: Gemini 4 Neon (Orca の Run のコーディネーター)
作成: 2026-12-03 (Claude Code が計画を作り、ここで手を離す)
計画の本文: [`V86_MCP_PLAN.md`](V86_MCP_PLAN.md) (承認済み。設計の根拠はそちら)

## 1. 目的
保存したポストを、AI エージェントが MCP で直接読めるようにする。フォルダ分け (フォルダの作成と、ポストのフォルダへの出し入れ) も許す。今は JSON を書き出して渡すしかなく、分析の手間がかかっている。

利用者が決めたこと (変えない):
- 方式は **Native Messaging**。拡張が `chrome.runtime.connectNative` で、PC 上のホスト `postshelf-mcp` (Node) を起動する。ホストが MCP (Streamable HTTP) を公開する
- 接続できるのは、**同じ PC のエージェント (127.0.0.1) と、Tailscale 経由のエージェント (100.64.0.0/10、fd7a:115c:a1e4::/48) だけ**。`0.0.0.0` には bind しない
- 操作の範囲は、**読み取りとフォルダ分け**。削除・名前変更・アカウントの操作はしない
- **上級者向けの任意機能**。既定はオフ。`nativeMessaging` は任意の権限で、オンにしたときだけ求める。ストア版にも入れる

## 2. 体制
| 役割 | 担当 | Orca での形 |
|---|---|---|
| 統括: 設計、開発の指揮、スキルの取捨選択、Task の分割と spec、コミット、PR | Gemini 4 Neon | Run のコーディネーター (`antigravity` / `--model gemini-4-neon-high`) |
| 実装 | Claude Haiku | ワーカー: `--agent claude --model claude-haiku-5-5` |
| 敵対的レビュー | GPT-6.2 Sol | ワーカー: `--agent codex --model gpt-6.2-sol` (2026-12-26 まで) |
| 承認、実機の確認、main へのマージ | 利用者 | — |

**Sol の契約は 2026-12-26 で切れる。** 契約終了後の敵対的レビューは Neon が受け持つ。ただし、統括の会話の中ではやらず、`--agent antigravity --model gemini-4-neon-high` の**別のワーカー**として起動する (`~/.gemini/antigravity-cli/settings.json` には既定モデルの明示設定がないため、モデル ID を明示指定する)。そのワーカーには設計の経緯を渡さず、差分・`CLAUDE.md`・計画の本文だけを読ませる (書いた側の見方に引きずられないため)。

決まり:
- **コミットと push は Neon が行う。** ワーカーはコミットしない。1 項目 1 コミットにそろえ、各コミットで `npm run typecheck`・`npm test`・`npm run build` が通るようにする
- **`static/_locales` を変えるのは Neon だけ**。利用者が文言を承認したあとに限る。Claude Code のフック `locales-guard.sh` は claude のワーカーでしか働かないので、ほかのワーカーには `_locales` を触らせない
- **main へのマージは、利用者の指示を待つ**
- `.claude/skills/codex-workflow`・`codex-prompt` と `codex/` のスクリプトは、旧体制 (Opus + Codex) のもの。使わない。`CLAUDE.md` の「Codex との分担」は T1 で書き直す
- ワーカーは Task ごとに `--worktree new-child --name <名前>` で別の worktree にする。並べるのは、触るファイルが重ならない Task だけ

## 3. 最初に読むもの
1. `CLAUDE.md` (とくに「守ること」「コードとコメントの書き方」「進め方」)
2. [`V86_MCP_PLAN.md`](V86_MCP_PLAN.md) の全体
3. `src/shared/storage.ts` の `createFolder` (450 行目付近)、`setBookmarkFolders` と `withInboxFolder` (600〜640 行目付近)、`refreshFullText` (accountId を引数で受ける書き込みの手本)
4. `src/background/index.ts` の `chrome.runtime.onMessage` (64 行目付近)
5. `scripts/checks.mjs` の権限の定数 (5〜14 行目) と `checkNoRemoteCode`
6. `src/manager/Settings.tsx` の `updateCheck` のトグル (設定 UI の手本)

## 4. Task と順番
| Task | 担当 | 依存 | 触るファイル | 終わりの証拠 |
|---|---|---|---|---|
| T0 実機の確認 | 利用者 + Neon (材料は Haiku が scratch に作る) | — | リポジトリは触らない | 下の 3 点の結果。結果で計画の「権限」を確定する |
| T1 土台 | Neon | T0 | `src/shared/mcpprotocol.ts`、`docs/MCP.md` (骨子)、`CLAUDE.md`、`docs/V86_TRANSLATIONS.md` | **利用者の承認** (文言と CLAUDE.md) |
| T2 ホスト | Haiku (`v86-mcp-host`) | T1 | `mcp/` だけ | `mcp/` の test・build が通る。テストの一覧 |
| T3 拡張側 | Haiku (`v86-mcp-extension`) | T1 | `src/background/mcpbridge.ts` (新規)、`src/background/index.ts`、`src/shared/storage.ts`、`src/shared/settings.ts`、`src/manager/Settings.tsx`、`static/manifest.json`、`test/` | ルートの typecheck・test・build が通る |
| T4 レビュー | Sol (契約後は Neon の別ワーカー) | T2、T3 それぞれ | 読むだけ | 指摘の一覧 (重さ順、ファイルと行) |
| T5 チェックと文書 | Haiku | T2・T3 の統合 | `scripts/checks.mjs` とテスト、CI の設定、`docs/` の PLAN・DATA_MODEL・MANUAL_TEST・FAQ・PUBLISH、紹介サイト | `npm run release:check` が通る |
| T6 文言の反映 | Neon | T1 の承認、T3 | `static/_locales/*` | `test/i18n.test.ts` が通る |
| T7 最終レビュー | Sol (契約後は Neon の別ワーカー) | T5、T6 | 読むだけ | 指摘なし、または対応済み。→ Neon が PR を作る |

- T2 と T3 は並行できる (触るファイルが重ならない。共有するのは T1 で作る `src/shared/mcpprotocol.ts` だけで、T2・T3 では変えない。変える必要が出たら、ワーカーは `ask` で Neon に聞く)
- T4 の指摘は Neon が読み、直すものを元の Haiku のワーカーへ `orca orchestration send` で返す。新しいワーカーは立てない
- T0 で確かめる 3 点:
  1. 任意の権限の `nativeMessaging` を許可した直後に、拡張を再読み込みせずに `connectNative` が使えるか
  2. Windows で、ホストの `path` に置いた `.cmd` 経由で Node が起動するか
  3. Native Messaging のポートを開いている間、service worker が止まらないか

## 5. 止まって利用者に聞くところ
- T0 の実機の確認 (Chrome での操作は利用者が行う)
- T1 のあと: 8 言語の文言の案と、`CLAUDE.md` の変更の承認
- 計画と違う設計にしたくなったとき (権限を増やす、操作の範囲を広げる、bind の範囲を広げる、など)
- Sol の契約の終了日 (分からなければ聞く)
- main へのマージ

## 6. Task の spec の雛形
spec は、それだけで完結させる (ワーカーはこの指示書も計画も読んでいない前提で書く。読ませたいなら、パスを spec に書く)。

```text
目的: <1 文>
読むもの: CLAUDE.md、docs/handoff/V86_MCP_PLAN.md の「<節の名前>」、<関係するファイル>
変えるもの: <ファイルの一覧>
触ってはいけないもの: 上に無いファイルすべて。static/_locales は絶対に触らない
守ること: CLAUDE.md の「コードとコメントの書き方」(コメントは日本語、2 スペース、単引用符、1 行 120 字まで)。UI の文字は t() 経由で、キーは docs/V86_TRANSLATIONS.md のもの
テスト: <確かめること>。テストデータは架空のアカウント (@me、@sample_*) と架空の本文だけ
終わりの証拠: npm run typecheck / npm test / npm run build の結果 (mcp/ の Task は mcp/ でも)。変えたファイルの一覧
コミットと push はしない。迷ったら ask で聞く
```

## 7. 敵対的レビューの観点 (T4・T7 の spec に入れる)
- **接続の範囲**: bind は 127.0.0.1 と Tailscale の IP だけか。接続元の IP の検査、`Host` の検査 (MagicDNS の名前を含む)、`Origin` つきの要求の拒否、Bearer トークンの検査が、すべての経路 (ツール・resource・初期化) にかかっているか
- **トークン**: 拡張に保存していないか。`exportData()` や `postshelf://export` に混ざらないか。ログに出していないか。`config.json` の権限 (POSIX は 0600)
- **書き込み**: 設定「フォルダ分けを許す」がオフのとき、拡張側で拒否しているか (ホスト側の判定だけに頼っていないか)。他のアカウントのフォルダ、組み込みの「すべて」、未保存のポストを扱えないか。`changeFoldersOf` の祖先・子孫・「未分類」の扱い。1 回 500 件の上限
- **scope の競合**: service worker の中で `setAccountScope` を切り替えていないか (全文の取得・画像のキャッシュと共有しているため)
- **Native Messaging**: ホスト → 拡張のメッセージが 1 MB を超えないか。拡張 → ホストの大きな応答 (書き出し) を分割しているか。stdout にログを出していないか
- **権限**: 必須の権限・host 権限が増えていないか。`nativeMessaging` は任意の権限だけか。`connectNative` を呼ぶのは background だけで、ホスト名は `com.tabunugoku.postshelf` だけか
- **登録**: `install` が書くホストの JSON の `allowed_origins` が、固定の拡張 ID だけか。管理者の権限を求めていないか
- **CLAUDE.md の「守ること」全体**: 外部通信 (ホストは外へ送らない)、文言は `t()` 経由、実在のアカウントや本文を使っていないか、X の DOM や API に触れていないか

## 8. 未確定のこと
- Edge・Chromium への対応 (今回は Chrome だけ。`install --browser` で後から足す)

確定済み (2026-12-03):
- T0 実機確認の結果 (3 点すべて OK。任意の権限 `optional_permissions: ["nativeMessaging"]` の方針で確定):
  1. `chrome.permissions.request({ permissions: ['nativeMessaging'] })` の許可直後に、拡張の再読み込みなしで service worker の `chrome.runtime.connectNative` が `function` になり接続・通信できた
  2. Windows の `.cmd` 経由で Node (`process.execPath`) が起動し、ping/pong が通った (実測 `argv` には `chrome-extension://<id>/` と `--parent-window=0` が渡るため、`mcp/src/cli.ts` はこれらを通常起動の引数として受け入れる必要がある)
  3. ポートを開いたまま無通信で 134 秒放置しても service worker は停止せず (同一インスタンス ID・同一ホスト PID)、`port.disconnect()` でホストは `stdin end` により即終了した
- Sol の契約終了日: 2026-12-26
- Sol のモデル ID: `gpt-6.2-sol` (`~/.codex/models_cache.json` で確認)
- Neon のモデル ID: `gemini-4-neon-high` (`agy models` で確認。`~/.gemini/antigravity-cli/settings.json` に既定モデルの明示設定がないため、`--agent antigravity --model gemini-4-neon-high` を明示指定する)
