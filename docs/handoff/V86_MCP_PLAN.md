# PostShelf を AI エージェントから MCP で使えるようにする (v86 案、Native Messaging 版)

## Context
保存したポストを AI エージェントに分析させたいが、今は JSON を書き出して渡すしかなく手間がかかる。MCP サーバーを用意し、エージェントがポストとフォルダを直接読めるようにする。フォルダ分け (フォルダの作成と、ポストのフォルダへの出し入れ) も許す。
接続できるのは、同じ PC で動くエージェントと、Tailscale (tailnet) 経由のエージェントだけ。

利用者が決めたこと:
- 方式は Native Messaging。拡張が MCP サーバーを起動する (初めの案の WebSocket 中継から切り替えた。スタートアップへの登録と起動順の制約をなくすため)
- 操作の範囲は、読み取りとフォルダ分け。削除・名前変更はしない
- 上級者向けの任意機能。既定はオフで、ストア版にも入れる
- 開発は Orca で行う (後述の「開発体制」)。Claude Code のこのセッションは、計画と引き継ぎ指示書を作るところまで

## 全体の構成
```
AI エージェント ──MCP (Streamable HTTP, Bearer トークン)──▶ postshelf-mcp (Node。Chrome が起動する Native Messaging ホスト)
  (ローカル: 127.0.0.1 / tailnet: 100.x の IP)                 ▲ stdin/stdout (Chrome の Native Messaging)
                                                              └── PostShelf の service worker (chrome.runtime.connectNative)
```
- 利用者は、初回に 1 度だけ `node postshelf-mcp.mjs install` を実行する。ホストを決まった場所 (Windows は `%LOCALAPPDATA%\PostShelf\mcp`、ほかは `~/.postshelf-mcp`) にコピーし、Chrome に登録する (Windows はレジストリの `HKCU\Software\Google\Chrome\NativeMessagingHosts\com.tabunugoku.postshelf`。macOS と Linux は所定のディレクトリの JSON)。管理者の権限は要らない。`allowed_origins` は、固定の拡張 ID (`static/manifest.json` の `key`) だけにする。`uninstall` で消す
  - Windows では、ホストの `path` に `.cmd` の起動用ファイルを置き、その中で `install` を実行した Node の絶対パス (`process.execPath`) を呼ぶ (Chrome の環境では PATH を当てにできないため)
  - 対応するのは Chrome だけ。Edge・Chromium は登録先が違うので、後で `--browser` で足す
- 拡張は、設定がオンのときに `chrome.runtime.connectNative('com.tabunugoku.postshelf')` でホストを起動する。最初のメッセージで設定 (ポート、Tailscale のオンオフ) を渡す。ホストは HTTP の MCP サーバーを立て、エージェントの要求を、stdin/stdout の RPC で拡張に問い合わせる
- ポートを開いている間は、service worker が止まらない (Chrome 105 以降)。ポートが切れると、ホストは終わる。Chrome を閉じればホストも終わる
- Native Messaging のメッセージの上限は、ホスト → 拡張が 1 MB、拡張 → ホストが 64 MB。ホストからの要求は小さいので問題ない。拡張からの大きな応答 (書き出し) は 64 MB を超えないよう、`postshelf://export` は分割して返す
- ホストの stdout は Native Messaging 専用。ログは stderr か `~/.postshelf-mcp/log.txt` に出す

## 権限
- `nativeMessaging` を **任意の権限** (`optional_permissions`) に足す。設定をオンにする操作の中で `chrome.permissions.request` を呼ぶ。オフにしたら `chrome.permissions.remove` で返す
- 必須の権限・host 権限は増やさない。`tabs` も使わない
- 手順 0 で、任意の権限として許可した直後に `connectNative` が使えるか (拡張の再読み込みが要らないか) を実機で確かめる

## セキュリティ
- **拡張 ↔ ホスト**: Chrome が仲介し、ホストの登録で許した拡張 ID からしか起動・接続できない。ペアリングのトークンや Origin の検査は要らない
- **エージェント ↔ ホスト**:
  - すべての要求に `Authorization: Bearer <token>` を求める。トークンはホストが最初の起動時に作り、`~/.postshelf-mcp/config.json` に置く (POSIX は 0600)。管理画面に表示し (ホストから受け取る。拡張には保存しない。`exportData()` にも入らない)、「作り直す」ボタンを付ける
  - bind は `127.0.0.1` だけ。設定で Tailscale をオンにしたときは、PC の Tailscale の IP (100.64.0.0/10、fd7a:115c:a1e4::/48。`os.networkInterfaces()` から探す) にも bind する。`0.0.0.0` には決して bind しない
  - 接続元の IP を毎回確かめ、ループバックと Tailscale の範囲以外は 403 にする
  - DNS リバインディング対策: `Host` ヘッダーが、bind したアドレスか、その PC の MagicDNS の名前 (`tailscale status --json` の `Self.DNSName`。取れなければ IP だけ) かを確かめる。`Origin` のある要求 (ブラウザからの要求) は拒否する
- 書き込みのツールは、拡張の設定「AI エージェントにフォルダ分けを許す」(既定はオフ) がオンのときだけ通す。判定は拡張側で行う
- 拡張の UI の説明に、「エージェントがデータを外部の AI サービスへ送ることがある」と書く

## MCP のツール (ホストが公開するもの)
読み取り:
- `list_accounts`: アカウントの一覧 (id, handle, displayName, 件数)
- `list_folders {accountId?}`: フォルダのツリー (id, name, parentId, 件数)
- `search_posts {accountId?, folderId?, query?, author?, since?, until?, hasMedia?, limit≤200, cursor?}`: 本文と投稿者で絞った一覧 (snapshot の主な項目と folderIds)
- `get_post {accountId, tweetId}`: 1 件の全項目 (引用元を含む)
- resource `postshelf://export`: `exportData()` と同じ形の JSON。まとめて分析したいとき用

書き込み (許可したときだけ):
- `create_folder {accountId, name, parentId?}`: 3 段の上限など、既存の検査に従う
- `add_to_folders` / `remove_from_folders {accountId, tweetIds[], folderIds[]}`: 1 回 500 件まで

拡張がつながっていないとき (Chrome が閉じている、設定がオフ) は、ホスト自体が動いていないので、エージェントからは接続できない。stdio で起動するモード (`postshelf-mcp stdio`) では、「PostShelf を開いた Chrome で、AI エージェント連携をオンにしてください」と返す

## 拡張の変更
- `src/background/mcpbridge.ts` (新規): `connectNative`、切断時の再接続 (数回まで)、RPC の振り分け、状態の通知 (つながった / ホストが登録されていない / ポートが使用中)。読み取りは `src/shared/storage.ts` の既存の関数を使う (`listAccounts`、`listAllBookmarks`、`getBookmarkOf`、`exportData`)
- 接続の開始: 設定がオンで、権限があるときに、`chrome.runtime.onStartup`・`onInstalled`・設定の変更で。管理画面を開いたときも、切れていればつなぎ直す (既存の onMessage に `mcpConnect` を足す)
- `src/shared/storage.ts` に、accountId を引数で受ける書き込みを 2 つ足す (`refreshFullText` と同じ形)。既存の `createFolder`・`setBookmarkFolders` はモジュールの `scope` を使い、`setBookmarkFolders` は snapshot も要るので、そのままでは使えない。service worker では全文の取得・画像のキャッシュと scope を共有するので、`setAccountScope` で切り替えると競合する
  - `createFolderOf(accountId, input)`: `createFolder` の中身を accountId で動かす (`canParent` の検査を通す)。`createFolder` はこれを呼ぶ形にして重複させない
  - `changeFoldersOf(accountId, tweetIds, { add, remove })`: `serial()` の中で、保存済みのポストだけを対象にする (未保存は数えて返す)。`folderIds` を変えて `withAncestors` で祖先を足す。外すときは、そのフォルダの子孫も一緒に外す (残すと `withAncestors` で親が戻るため)。空になったら、既存と同じく「未分類」(INBOX_ID と `withInboxFolder`) にする
  - 同じアカウントのフォルダか、組み込みの「すべて」でないかを検査する
- `src/background/index.ts`: ブリッジの起動を足す
- `src/shared/settings.ts`: `mcpBridge`、`mcpAllowWrite`、`mcpTailscale` (bool)、`mcpPort` (number、既定 17322) を `DEFAULT_SETTINGS` に足す
- `src/manager/Settings.tsx`: 「AI エージェント連携 (MCP)」の節。オンオフ (権限を求める)、ポート、Tailscale、書き込みの許可、接続の状態、トークンの表示と作り直し、接続先の URL のコピー。ホストが未登録なら、`docs/MCP.md` への案内を出す。既存の `updateCheck` のトグルと同じ書き方
- `static/manifest.json`: `"optional_permissions": ["nativeMessaging"]`
- 文言: 8 言語の案を `docs/V86_TRANSLATIONS.md` に書いて提案する。`_locales` へは、利用者の承認のあとに入れる

## ホスト (新しいパッケージ `mcp/`)
- `mcp/package.json` (別パッケージ。依存は `@modelcontextprotocol/sdk`、`zod`)。`mcp/src/`:
  - `cli.ts`: 引数なし (Chrome からの起動。Chrome は拡張の origin を引数で渡す)、`install`、`uninstall`、`stdio`
  - `native.ts`: Native Messaging の読み書き (4 バイトの長さ + JSON)。要求ごとに id とタイムアウト (10 秒)
  - `install.ts`: コピーと登録 (Windows はレジストリを `reg add` で、ほかは JSON を書く)
  - `http.ts`: Streamable HTTP、Bearer・IP・Host・Origin の検査
  - `tailscale.ts`: Tailscale の IP と MagicDNS の名前を探す
  - `tools.ts`: ツールの定義 (入力は zod)
- RPC の型は `src/shared/mcpprotocol.ts` に置き、拡張と `mcp/` の両方から使う
- ビルド: esbuild で 1 ファイル (`mcp/dist/postshelf-mcp.mjs`) にまとめる。Node 20 以上。リリースに添付する (npm には公開しない)
- 同じ PC で複数の Chrome プロファイルがオンにすると、ポートがぶつかる。2 つ目は bind に失敗したことを拡張に返し、管理画面に「ポートが使用中」と出す
- 文書 `docs/MCP.md`: Node のインストール、`install`、拡張の設定、Claude Code・Codex などへの登録例 (`claude mcp add --transport http postshelf http://127.0.0.1:17322/mcp --header "Authorization: Bearer ..."`)、Tailscale の使い方 (ACL で絞ることを勧める)、`uninstall`

## 決まりとチェックの更新
- `CLAUDE.md` の「守ること」に例外を足す: 設定「AI エージェント連携」をオンにし、利用者が任意の権限を許可したときだけ、Native Messaging のホスト `com.tabunugoku.postshelf` を起動してデータを渡す。ホストは 127.0.0.1 と Tailscale の IP でだけ待ち受ける。外部サーバーへの送信なしの方針は変えない
- `scripts/checks.mjs`: `optional_permissions` は空、という検査を、`['nativeMessaging']` と一致、に変える (定数 `OPTIONAL_PERMISSIONS`)。`connectNative` を呼ぶのは background だけで、ホスト名は決まった 1 つだけ、という検査を足す。テストも直す
- `docs/PLAN.md`、`docs/DATA_MODEL.md` (設定の項目)、`docs/MANUAL_TEST.md` (実機未確認の項目)、`docs/FAQ.md`・`docs/PUBLISH.md` (ストアの権限の説明と「データは完全ローカル」の言い方)、紹介サイトの同じ言い方 (`.claude/rules/site.md` に従う) を直す

## 開発体制 (Orca のオーケストレーション)
2026-12 から、Claude Code (Opus) と Codex の分担をやめ、Orca で動かす。

| 役割 | 担当 | Orca での形 |
|---|---|---|
| 統括 (設計、開発の指揮、スキルの取捨選択、Task の分割と spec、コミット、PR) | Gemini 4 Neon | Run のコーディネーター (`antigravity`) |
| 実装 | Claude Haiku | ワーカー (`--agent claude --model claude-haiku-5-5`)。Task ごとに `new-child` の worktree |
| 敵対的レビュー | GPT-6.2 Sol。**契約が切れる 12 月中旬以降は Neon** | ワーカー (`--agent codex --model <Sol の ID>`)。切れたあとは `--agent antigravity` の別ワーカー |
| 承認、実機の確認、main へのマージ | 利用者 | — |

- レビューを Neon が兼ねるときは、統括の会話とは別のワーカーとして起動し、設計の経緯を渡さない (差分・CLAUDE.md・この計画だけを読ませる)。書いた本人の見方に引きずられないため
- コミットと push は Neon が行う。ワーカーはコミットしない (1 項目 1 コミットを、統括が差分を読んでからそろえるため)
- `_locales` を変えるのは Neon だけ。利用者が文言を承認してから。Claude Code のフック `locales-guard.sh` は、Haiku のワーカー (claude) でしか効かないため
- `.claude/skills/codex-workflow`・`codex-prompt` と `codex/` のスクリプトは使わない。CLAUDE.md の「Codex との分担」は、この表に合わせて書き直す (T1 に含める)

## 進め方 (Orca の Task。1 項目 1 コミット)
- **T0 (利用者 + Neon、実機)**: 最小の拡張とホストで試す。確かめるのは、任意の権限の `nativeMessaging` を許可した直後に `connectNative` が使えるか、Windows の `.cmd` 経由の起動、ポートを開いている間 service worker が止まらないか。試す材料は Haiku が scratch に作り、Chrome での確認は利用者が行う。結果で、計画の「権限」を確定する
- **T1 (Neon)**: RPC の型 `src/shared/mcpprotocol.ts`、`docs/MCP.md` の骨子、CLAUDE.md の例外と体制の書き直し、`docs/V86_TRANSLATIONS.md` の案。→ **利用者の承認の関門** (文言と CLAUDE.md)
- **T2 (Haiku、worktree `v86-mcp-host`)**: `mcp/` のホスト一式とテスト (vitest。Native Messaging は偽の拡張を stdin/stdout につなぎ、HTTP は偽のエージェントで確かめる。IP・Host・Origin・トークンの拒否、install が書く JSON の中身を含む)。触るのは `mcp/` だけ
- **T3 (Haiku、worktree `v86-mcp-extension`)**: 拡張側。`mcpbridge.ts`、`storage.ts` の 2 つの関数、settings、Settings.tsx、manifest、テスト (`connectNative` をモックして、RPC の振り分けと書き込みの許可を確かめる。`changeFoldersOf` の祖先・子孫・未分類の扱い)。`mcp/` には触らない。T2 と並行
- **T4 (Sol)**: T2・T3 の差分を、それぞれ終わった時点で敵対的にレビューする。指摘は Neon が読み、直す Task を元の Haiku に `send` で返す
- **T5 (Haiku)**: `scripts/checks.mjs` とテスト、CI に `mcp/` の typecheck・test・build を足す、文書の更新 (PLAN・DATA_MODEL・MANUAL_TEST・FAQ・PUBLISH・紹介サイト)。T2・T3 を統合したあと
- **T6 (Neon)**: 承認済みの文言を `_locales` へ反映
- **T7 (Sol、または契約後は Neon の別ワーカー)**: 統合したブランチ全体の最終レビュー (「守ること」の点検を含む)。→ Neon が PR を作る。main へのマージは利用者の指示を待つ

## 引き継ぎ指示書
この計画が承認されたら、`docs/handoff/V86_MCP_ORCA.md` に、Neon に渡す引き継ぎ指示書を書く。中身:
1. 目的と、利用者が決めたこと (方式、操作の範囲、任意機能、接続の条件)
2. 体制の表と、Sol の契約が切れたあとの切り替え (日付は利用者が決める)
3. 最初に読むもの (CLAUDE.md、この計画の本文、`src/shared/storage.ts` の該当箇所)
4. Task ごとの spec の雛形 (対象、変えるファイル、触ってはいけないファイル、終わりの証拠)。spec は Orca の決まりどおり、それだけで完結させる
5. 関門 (T0 の実機、T1 の承認、`_locales`、main へのマージ) と、そこで止まって利用者に聞くこと
6. 敵対的レビューの観点 (セキュリティの 5 項目、「守ること」、書き込みの範囲、Native Messaging の 1 MB 上限)
7. 未確定のこと (T0 の結果、Sol と Neon のモデル ID、Edge への対応)
この計画の本文は、`docs/handoff/V86_MCP_PLAN.md` として同じ場所に置き、指示書から参照する

## 確かめ方
- ルートで `npm run typecheck`・`npm test`・`npm run build`・`npm run release:check`。`mcp/` で `npm test`・`npm run build`
- 手元で: `node mcp/dist/postshelf-mcp.mjs install` → 拡張を読み込み、設定でオン (権限の許可) → 状態が「つながった」になる → 表示されたトークンで `claude mcp add` → Claude Code から `list_folders`・`search_posts` を呼ぶ。書き込みの許可がオフなら `add_to_folders` が拒否され、オンなら管理画面に反映される
- 拒否の確認: トークンなし、`Origin` つき、違う `Host` の要求が拒否される。LAN の IP (192.168.x) では接続できない
- Tailscale: 別の端末から `http://<100.x>:17322/mcp` に接続できる
- Chrome を閉じるとホストも終わり、開くと (設定がオンなら) 自動で起動する
- 実機でしか確かめられない項目 (service worker の維持、Chrome の再起動後の自動起動、Tailscale、複数プロファイル) は `docs/MANUAL_TEST.md` に「実機未確認」で残す
