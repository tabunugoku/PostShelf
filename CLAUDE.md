# PostShelf

Chrome 拡張 (Manifest V3)。x.com (旧 Twitter) のブックマークを独自フォルダに分類する。無料アカウントで使える。データは完全ローカル保存。

詳細な計画は `docs/PLAN.md`。最初に読むこと。

## 現在のタスク
v2〜v93 は実装済み。バージョン 2.2.2 の変更点と更新手順は `docs/releases/v2.2.2.md` を参照。公開状況は GitHub Releases で確認する。それ以降の作業は、進行中のブランチ (`codex/*`・`tabunugoku/*`) と PR を見る。実機での確認は `docs/MANUAL_TEST.md` のチェックリストを使う (各節の見出しに、実機で確かめたかどうかを書く)。

## 機能要件
1. ポスト (tweet) のブックマーク先をフォルダ分けできる (1 ポストが複数フォルダ可)
2. 保存済みポストを「リスト表示」と「ポスト表示 (X 風カード)」で見られる
3. フォルダの名前変更、アイコン変更が可能。どのアイコンでも色を選べる (v5 で変更。以前は folder のみ)
4. 組み込みフォルダ「すべて」は名前/アイコン/色の変更不可・削除不可
5. フォルダは最大 3 段のツリーで、開閉を端末に保存する。子・孫への所属は祖先にも保存し、仕分けの数字キーの対象を自動または手動で選べる。親子の付け替えは、管理画面のサイドバーでのドラッグだけで行う (作成・編集のメニューに親の選択は無い)。投稿の所属先の表示は、いちばん下のフォルダだけ
6. このほかの機能: 仕分けモード、サイドパネル、引用元の保存、ブックマーク一覧の取り込み (同意した自動取り込みを含む)、長いポストの全文取得、画像キャッシュ (任意)、JSON の書き出しと取り込み、複数アカウント、8 言語。詳細は `docs/PLAN.md` と `docs/MANUAL_TEST.md`

## UI の構成 (4 画面)
- content script: x.com の各ポストのブックマークボタン横にフォルダ選択ポップオーバー (チェックボックス式、「フォルダを追加」ボタンつき)。ブックマーク一覧の「自動で取り込む…」からは、x.com の上に自動取り込みの確認ダイアログ (閉じた Shadow DOM。部品は `src/shared/AutoCollectDialog.tsx`、管理画面と共通)
- manager ページ (`chrome-extension://.../manager.html`): 左にフォルダ一覧 (ツリー。幅は変えられる)、右にポスト一覧。ヘッダーに編集ボタンと「ポスト表示 / リスト表示」切替。編集パネルは名前入力、アイコン 8 種以上のグリッド、色スウォッチ 8 色
- popup: アカウント、保存・未分類件数、検索、最近3件、管理画面・設定・サイドパネルへの導線
- サイドパネル: manager と同じコード (`src/manager`) の、狭い画面向けの表示。サイドバーの幅は変えられない

## 技術スタック
- アイコンは Keyline Icons (stroke、vendor/keyline/stroke.json) と GitHub マーク (Octicons) をローカル同梱 (CDN 禁止: MV3 の CSP とプライバシーのため)
- テスト: Vitest の `node` と `jsdom` を使う。新規のテストは原則 `.test.ts` (Node)、DOM が必要なら `.dom.test.ts` または `.test.tsx` (jsdom) にする。既存の例外は `vitest.config.ts` の `jsdomTests` を参照。環境別に実行するときは `npm test -- --project node` または `npm test -- --project jsdom`。x.com の DOM は `test/fixtures/*.html` に固定して検証
- 権限は最小: `storage`, `unlimitedStorage`, `sidePanel`、host `https://x.com/*` `https://twitter.com/*`。画像キャッシュ用の `https://pbs.twimg.com/*` と、AI エージェント連携 (MCP) 用の `nativeMessaging` は、利用者が許可したときだけ使う任意の権限。`tabs` の権限は使わない。リモートコード/外部通信は禁止 (例外は「守ること」の更新の確認と Server 対応版の登録先だけ。`npm run release:check` が検査する)

## データモデル (`src/shared/models.ts`)
型 (`Folder` / `Account` / `Bookmark` と `snapshot` の全項目) は `src/shared/models.ts` と `docs/DATA_MODEL.md` を読む。
ポストは `bm:<accountId>:<tweetId>` のキーに 1 件ずつ保存する (スキーマ 3)。

保存は、役割ごとに 1 か所に集約する。他のコードは直接 `chrome.storage` を触らない。
- フォルダ・ブックマーク・アカウント: `src/shared/storage.ts` (`chrome.storage.local`)
- 設定 (端末ごと。ツリーの開閉、サイドバーの幅、数字キーの対象を含む): `src/shared/settings.ts`
- 画像キャッシュ (IndexedDB): `src/shared/imagecache.ts`, `cacheops.ts`

## 守ること
- X の DOM セレクタは `src/shared/selectors.ts` の 1 ファイルに集約 (`data-testid` 優先: `tweet`, `bookmark`, `removeBookmark`, `User-Name`, `tweetText` など)。X の仕様変更はここだけ直せばよい構造にする
- X の非公開 API / GraphQL を直接呼ばない。ユーザーが見ている画面の DOM のみ読む
- 自動スクロールによる取り込みは、ユーザーが確認ダイアログで同意して開始した取り込みに限る (速度を抑え、一時停止・停止ができ、X の制限を検知したら止める)。それ以外の自動スクロールは入れない。インストール直後・アカウント切替直後・ページを開いただけでは自動では始めない (案内を出すだけ)。実装は `src/content/autocollect.ts`。設定「自動取り込みを使う」をオフにすれば、案内も開始ボタンも出ない
- 長いポストの全文の取得 (v24) は、上の自動スクロールの例外と同じ扱いの、もう 1 つの例外: **保存した時点で、X がたたんでいた (「さらに表示」がある) ポストのページを、裏のタブ (`active: false`) で開いて読み、閉じる**。間隔 (既定は 4〜8 秒・1 タブ。設定で「標準」にすると 2〜5 秒、同時に 1〜5 タブ。タブを開く間隔は 1 秒以上あける)・上限 (自動取り込みでは 1 回 30 件、「いま取得する」では 50 件)・止める条件 (X の制限の検知、連続 3 件の失敗) がある。上限と止める条件は、速さの設定にかかわらず同じ (X の制限は全タブを止める。連続 3 件の失敗は全タブで合算する)。設定「長いポストの全文を取得する」でオフにできる。タイムラインの「さらに表示」は押さない。いま見ているタブは移動も操作もしない。自動のスクロールもしない。実装は `src/background/fulltext.ts`。権限 (`tabs` など) は増やさない
- 翻訳のボタン (「翻訳を表示」「原文を表示」) は押さない。原文は取らず、翻訳済みの印だけを保存する
- 外部サーバーへの送信なし。解析/トラッキングなし (例外は更新の確認と次の Server 通信。Native Messaging ホスト自体は外へ送らない)
- PostShelf Server（6D-0、所有者承認済み）: 通常版の権限は増やさない。Server 対応版だけ、利用者の登録操作で選んだ単一ホスト
  (`http://127.0.0.1:17323` または `https://機器名.ネットワーク名.ts.net` の Tailscale Serve) に登録・同期・画像転送等の
  `/v1/` POST を許す。候補の宣言は任意ホスト権限だけ。要求は単一ホストに限り、毎回接続先と許可を検査する。
  Cookie・リダイレクト・ホストの一括許可・遠隔 IP 直結は禁止。X 側には認証情報や汎用通信手段を渡さない。
- 更新の確認 (v73) は、外部通信なしの方針の例外: 設定「新しいバージョンを確かめる」(既定はオフ) をオンにしたときだけ、`https://api.github.com/repos/tabunugoku/PostShelf/releases/latest` を GET で読む。Cookie もデータも送らない。読むのはバージョン番号 (`tag_name`) だけで、新しければ案内とリリースのページへのリンクを出す。ダウンロードと適用はしない (利用者が手で行う)。確かめるのは、管理画面・サイドパネルを開いたときに、前回から 24 時間以上たっていれば 1 回だけ。ポップアップは問い合わせず、前回の結果だけを出す (すぐ閉じられると、時刻だけ記録して 24 時間確かめなくなるため)。権限は増やさない。URL は `src/shared/links.ts` の 1 か所で決め、`release:check` は更新確認先にこの URL だけを許す
- AI エージェント連携 (MCP、v86) は、ローカルの Native Messaging を使う上級者向けの任意機能: 設定「AI エージェント連携を使う」(既定はオフ) をオンにし、利用者が任意の権限 `nativeMessaging` を許可したときだけ、background service worker から Native Messaging のホスト `com.tabunugoku.postshelf` を起動してデータを渡す。ホストは `127.0.0.1` と (設定でオンのときだけ) Tailscale の IP (`100.64.0.0/10`、`fd7a:115c:a1e4::/48`) でだけ待ち受け、`0.0.0.0` には bind しない。すべての要求に Bearer トークンを求め、`Origin` つきの要求や不正な `Host` を拒否する。トークンはホスト側だけに保存し、拡張には保存しない (`exportData()` にも含めない)。読み取りのほか、フォルダ分け (作成・出し入れ) とアーカイブ・解除 (v90) に対応する。削除・名前変更・アカウント操作はしない。書き込みは「AI エージェントにフォルダ分けを許す」と「AI エージェントにアーカイブと解除を許す」(いずれも既定はオフ) を拡張側で独立して確認し、それぞれ許可された操作だけを行う。外部サーバーへの送信なしの方針は変えないが、接続したエージェントが外部の AI サービスへデータを送ることがある旨を UI に明記する
- 公開してはいけないもの: **実在のポスト (本文・投稿者名・アイコン) と、開発者自身のアカウント名を含むスクリーンショット、モックアップ、テスト、文書**。スクリーンショットとモックのサンプルは、架空のアカウント (`@me`、`@sample_*` など) と架空の本文だけを使う。`reports/` と `research_notes/` は Git に入れない (`.gitignore` 済み)
- 不確かな X の DOM 構造は推測で断定せず、fixture とコメントで前提を明記する
- 対応言語は 8 言語 (ja, en, zh_CN, zh_TW, ko, es, pt_BR, fr。`chrome.i18n`, `static/_locales/*`、`docs/I18N.md`)。UI 文字列は直書きせず `t()` 経由。`_locales` の文言は、ユーザーが選んだものだけ変える (編集の前に確認が出る)。足す・変える文言は、8 言語の案を `docs/V<番号>_TRANSLATIONS.md` に書いて提案し、勝手に `_locales` へ入れない (完了後は `docs/archive/translations/` へ移動する)。キーの集合と placeholders は 8 言語で一致させる (`test/i18n.test.ts`)

## コードとコメントの書き方
どのエージェント (Gemini・Claude・Codex・クラウドのセッション) が書いても、同じ見た目にそろえる。

- **整形**: インデントは 2 スペース、文末はセミコロン、文字列は単引用符 (`'...'`)。複数の文を 1 行に詰めない (`if (a) b(); c();` のような書き方、`;` でつないだ複数の文、1 行の長い JSX や三項演算子の入れ子)。1 行はおよそ 120 字まで。超えるときは、引数・属性・条件を 1 つずつ改行する。ただし、もとから長い 1 行の定数 (例: `DEFAULT_SETTINGS`) は、触る必要がなければ、そのままにする
- **JSX**: 属性が 3 つ以上、またはイベントの処理が複数行になるときは、属性を 1 行に 1 つずつ書く。イベントの処理は `onClick={(e) => { ... }}` と、中を改行して書く
- **名前**: 変数・関数は、何を表すかが分かる英語の名前にする。1 文字の名前は、ループ・短いコールバック (`f` = folder, `b` = bookmark, `e` = event) だけ。IDs と ID の区別、`parentId` のような既存の呼び名は、既存のコードに合わせる
- **コメントは日本語**: 新しく書くコメントは、日本語で書く。英語のコメントは書かない (識別子・API 名・定数名はそのまま)。文体は、既存のコードと同じ、短い体言止めまたは「〜する」の常体
- **コメントの中身**: 「なぜそうするか」「前提・制約・落とし穴」を書く。コードを読めば分かること (`// i を 1 増やす`) は書かない。公開する関数・型・コンポーネントには、1 行の `/** ... */` で役割を書く。複雑な条件や、ブラウザ・X の挙動への推測は、実機未確認かどうかも書く
- **無駄を足さない**: 使われないコード・コメントアウトした古いコード・「念のため」の分岐は残さない。既存の関数でできることは、新しく作らず、それを使う。既存のコードを整形し直すだけの変更は、機能の変更と同じコミットに入れない (読みづらくなるので、触った部分だけ整える)
- **文言**: ユーザーに見える文字は、直書きせず `t()` 経由 (上の「守ること」を参照)。コメント・ログ・テスト名は対象外
- **テスト**: ファイル名は、確かめる機能が分かる英語の名前にする (例: `test/autocollect-dialog-on-x.test.tsx`)。版の番号 (`v72` など) はファイル名に付けず、ファイルの先頭のコメント `// 版: v72` に書く。テストの名前 (`it('...')`) は、何を確かめるかが分かる短い文にする。1 つの `it` に、確かめることを詰め込みすぎない。テストの中の説明のコメントも日本語。テストデータは架空のもの (上の「守ること」を参照)
- **確認**: 依存はルートで `npm ci` と `npm ci --prefix mcp` を実行して入れる。push の前に `npm run verify` で Biome、ルートと `mcp/` の `typecheck`・`test`・`build` と `check:dist` を通す (ローカルに Node がなければ、CI の結果で確かめる)
- **Biome**: `npm run lint` で拡張、MCP、テスト、ビルド用スクリプトの重複キーや到達不能な処理などを検出する。テストに限り `.only` も検出する。整形は対象ファイルを指定して行い、既存コードは一括整形しない

## 進め方
- 1 項目 1 コミット。各コミットで `npm run verify` が通る状態を保つ。main へのマージは、ユーザーが指示したときだけ
- 実機で確かめられないことは、`docs/MANUAL_TEST.md` に「実機未確認」のチェック項目として残す。実機で確かめたら、ユーザーが印をつける
- 補助ツール (`.claude/`・`.githooks/`): スキル `ci` (CI の確認と成果物のダウンロード)、エージェント `constraints-reviewer` (規約差分点検)。フックは Claude 用の `.claude/hooks/locales-guard.sh` に加え、全エージェント共通の `.githooks/pre-commit` (`scripts/locales-guard.mjs`、`git config core.hooksPath .githooks` で有効化) を置く

## 開発体制 (Orca のオーケストレーション)
タスクの難易度に応じた 3 段階ルーティングで動かす。Codex もこのファイルを読む (`~/.codex/config.toml` の `project_doc_fallback_filenames`)。

| 難易度 | 対象タスク | 実装 | レビュー |
|---|---|---|---|
| L1 (小規模・定型・文書) | 単発バグ修正、文書更新、小規模テスト | Orchestrator 単体 (計画→実行 2 フェーズ、子 worktree なし) | セルフレビュー ＋ `npm run verify` |
| L2 (中規模・独立並列) | 独立 UI 部品、独立テスト追加、並走改修 | Orca 子 worktree (`--worktree new-child`) で並列 (定型は軽量モデル、複雑ロジックは上位モデル) | 統括の差分点検 (`constraints-reviewer` 観点) |
| L3 (高リスク・設計) | 設計変更、並行制御 (`storage.ts`)、セキュリティ境界 (`mcpbridge.ts` / `mcp/`)、サイト/UI 刷新 | 上位モデルで実装 (これらの箇所に軽量モデルは使わない) | 実装と異なる系列の別ワーカーが敵対的レビューを行う |

### ワーカーの選び方

契約は Antigravity (Gemini 枠と 3rd-party `3p` 枠の 2 系統) と ChatGPT Plus (`codex`) を継続し、Claude Pro (`claude`) は 2027-01-02 で解約予定。統括は原則 `--agent antigravity --model gemini-4-neon` (L1 単体作業では `gemini-pro-orchestrator-neon` も可) とし、Antigravity の Gemini 枠が制限中のときは `--agent codex --model gpt-6.3-astra` で代行する (ただし L3 の実装とレビューを別系列に分ける原則は維持する)。

レビュー用モデルの世代は、両期間とも下記の「レビュー用モデルの選び方」に従う。
2027-01-02 までは Claude Pro 枠を優先消化し、次の組み合わせを使う。

| 担当 | Orca の起動オプション |
|---|---|
| L2 の定型作業 | `--agent claude --model claude-haiku-5-5` (枠枯渇時は `--agent codex --model gpt-6-luna`) |
| L2 の複雑な処理 | `--agent claude --model claude-sonnet-5-5` (負荷分散に `--agent codex --model gpt-6.2-sol`) |
| L3 の実装 | `--agent claude --model claude-opus-5-5` (最難関は `claude-fable-5-2`) または `--agent codex --model gpt-6.3-astra` |
| L3 で Claude 系が実装した場合のレビュー | GPT 系 (`codex`) |
| L3 で GPT 系が実装した場合のレビュー | Claude Opus 系 (`claude` または `antigravity`) または Gemini 系 (`antigravity`) |
| L3 で Gemini 系が実装した場合のレビュー | GPT 系 (`codex`) または Claude Opus 系 (`claude` または `antigravity`) |

2027-01-03 以降は Antigravity (Gemini 枠・`3p` 枠) と Codex (ChatGPT Plus) の 3 枠で次の組み合わせを使う。Antigravity の `3p` 枠 (Claude Opus / Sonnet) は定型作業には使わず、L2 の複雑処理や L3 の実装・レビューに温存する。

| 担当 | Orca の起動オプション |
|---|---|
| L2 の定型作業 | `--agent codex --model gpt-6-luna` (Gemini 枠で回す場合は `--agent antigravity --model gemini-4-hydrogen`) |
| L2 の複雑な処理 | `--agent codex --model gpt-6.2-sol` (UI・文言系や負荷分散は `--agent antigravity --model claude-sonnet-5-5`、画面検証系は `--agent codex --model gpt-6.1-terra`) |
| L3 の実装 | `--agent codex --model gpt-6.3-astra` (設計・文脈重視や GPT 枠温存時は `--agent antigravity --model claude-opus-5-5` または `gemini-4-neon`) |
| L3 で GPT 系が実装した場合のレビュー | Gemini 系または Claude Opus 系 (`antigravity`) |
| L3 で Gemini 系が実装した場合のレビュー | GPT 系 (`codex`) |
| L3 で Claude 系 (`3p` 枠) が実装した場合のレビュー | GPT 系 (`codex`) |

起動前に `orca agent models --agent <agent> --environment local` で指定した ID が一覧にあるか確かめる。
実装用の指定モデルが使えない場合は、同じ系列の同等以上のモデルを選ぶ。

### レビュー用モデルの選び方

1. レビューを別ワーカーに依頼するたびに、上表の候補となる各契約枠で
   `orca agent models --agent <agent> --environment local` を実行する。再レビューでも確認する。
2. Claude Opus、Gemini、GPT の各系列で、利用可能な上位モデルの最新世代を選ぶ。
   マイナー版も比較する。同じ系列を複数の枠で使える場合は、世代を優先し、同世代なら契約枠の優先順に従う。
   例えば Claude Pro に Opus 5.5、Antigravity に Opus 5.6 がある場合は後者を使う。
3. 確認した ID を `--model` に指定する。既存ワーカーが旧世代なら新しいワーカーを起動する。
   実行時に選ばれたモデルを確認し、レビュー結果とともに実際のモデル名と版を報告する。
4. 最新世代を使えないときは、表の別系列の最新世代を試す。L3 では実装と異なる系列を必須とする。
   条件を満たせなければ旧世代へ自動で切り替えず、理由とレビュー未完了を統括に報告する。

### レビューと統合

- **レビュー収束ゲート**: 敵対的レビューは原則最大 2 ラウンドとし、指摘を Blocker (仕様違反・データ消失・権限逸脱) と Follow-up (改善・範囲外ケース) に分ける。セキュリティ・AST 検査タスクでは着工前に脅威モデル (対象範囲と範囲外) を明文化する
- **UI・文言タスク**: 関連スキルと実ブラウザ確認を最初からワーカーの spec に含める
- **別ワーカーでのレビュー**: 敵対的レビューを別ワーカーで起動するときは、設計の経緯を渡さず、差分・`CLAUDE.md`・計画の本文だけを読ませる
- **コミットと push は統括が行う**: ワーカーにはコミットも push もさせない。spec には「コミットと push はしない」と書く。統括が差分を読んでから 1 項目 1 コミットにそろえ、各コミットで `npm run verify` を通す
- **`static/_locales` を変えるのは統括だけ**: 利用者が文言を承認したあとに限る。`.claude/hooks/locales-guard.sh` に加え、`.githooks/pre-commit` で全エージェントの誤コミットを防ぐ
- **並行**: 互いに触るファイルが重ならない Task だけを並べる。Task ごとに `--worktree new-child` で別の worktree にし、担当外のファイルを触らせない。完了の通知を受けてから次へ進む

## リリース
手順とリリースノートの書き方は `.claude/rules/release.md` (リリースノートや版のファイルを触るときに読み込まれる)。紹介サイトの決まりは `.claude/rules/site.md`。拡張 ID は `static/manifest.json` の `key` で固定しているので、変えない。

## クラウド環境での注意
実ブラウザでの x.com 動作確認はできない。ローカルに Node が無いこともある。fixture テストとビルド成功 (CI の結果) で担保し、実機確認項目は `docs/MANUAL_TEST.md` にチェックリストとして残す (ユーザーが後で実施)。
