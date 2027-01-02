# PostShelf 開発計画

## PostShelf Server（v3.0.0-beta.3 試用中）

v2.2.2 の操作とデータを維持し、自分の PC やサーバーに保存先を切り替えられるようにする。
ブラウザ内保存が既定。beta.2 の常駐 MCP、beta.3 の同期・復元は[実機記録](MANUAL_TEST.md#server-tests)の範囲で確認した。

v2.2.2 の[共通試験データと期待値](SERVER_PARITY.md#reference-data)を採取した。
R01 で投稿削除後の画像の再出力を、R02 で全文補完後のカード表示を修正した。
R03 で[新規 DB・SQLite 復元先からの出力](SERVER_MIGRATION.md#export-db)を追加した。
P03 で通常版の更新時の回帰試験を追加した。Windows の Chrome で[同一 ID の上書き更新](MANUAL_TEST.md#chrome-v222-update)と[再起動後の保持](MANUAL_TEST.md#chrome-restart)を一部確認した。
P04 で[保存先と認可の契約](SERVER_SYNC.md)を定義し、切替前の応答の反映を防ぐ試験を追加した。
P04a で試用版の設定画面から同一サーバーの複数登録を選べるようにした。登録ごとに固定 ID と権限を分ける。
P04b で[片側更新時の読み書き](SERVER_SYNC.md)を定義し、未対応の送信を保留するようにした。
P05 で投稿と引用の詳細を保存し、全文補完・同期・再出力後にも一致することを自動試験で確認した。
P05a で自動取り込みの保存日時の計算を共通化し、再送・重複時の扱いを自動試験で確認した。
P06 で管理タブに Server の一覧・件数・更新通知を接続した。
4A-1 で移行原本と新規画像の索引作成・容量検査を CLI に追加し、4A-2 で[画像の分割転送と再開](SERVER_IMAGES.md)を実装した。
4B-1 で試用版の管理タブと Server 画面に画像のオフライン表示を追加した。Server 画面で未収録画像を補完できる。
4C-1 で [DB と参照画像の手動退避・復元](SERVER_DB.md)を実装した。
4C-2 で任意の日次退避、世代保持、容量警告と失敗通知を追加した。
6A-0 でフォルダ変更履歴、削除後の復旧検査と[旧 DB の移行](SERVER_DB.md)を追加した。
4D-1 で[画像と履歴の整理](SERVER_DB.md)を追加した。
6A-1 で[フォルダ管理 API と端末同期](SERVER_SYNC.md)を追加した。管理画面への接続は 6B-1。
6A-1b で[未送信操作の重複拒否と競合確認](SERVER_SYNC.md)を追加した。
6A-2 で[一括操作と取消の API・端末同期](SERVER_SYNC.md)を追加した。
6B-1 で通常版の管理タブに Server の編集、画像、競合解消と再同期を接続した。
6B-2 で popup、サイドパネル、X 上の保存とオーバーレイを接続した。
6B-3 で手動・自動取り込みと全文・画像補完を試用版に接続した。実機確認は [MANUAL_TEST](MANUAL_TEST.md) に残す。
6C-1 で試用版の設定画面に登録管理・日次退避の警告・端末コピーの整理を統合した。
6C-1b では所有者が退避から移動・消去した新しい世代を作る。端末設定の初期化は別操作。
[6C-2](SERVER_MCP.md) で常駐 MCP の検索・一括操作と切替を実装。差異の承認と実機確認は残る。
6D-0 で所有者承認済みの通信範囲と[候補版の検査](PUBLISH.md)を反映した。遠隔 IP 直結は対象外。
6D-1 で所有者が代替 VPN を今回の公開条件から外すことを承認した。
[6D](SERVER_SYNC.md) で保存先の選択を非公開の候補版に統合した。
[6E-1](SERVER_MIGRATION.md) で可搬設定の出所を選べるようにした。6E で全端末の確認票と旧版への切り戻しを実装した。[6F](SERVER_SERVICE.md) で日英の運用手順と自動再起動を実装。[macOS の異常終了復帰](MANUAL_TEST.md#service-recovery)を確認した。[別 PC 復旧](MANUAL_TEST.md#cross-pc-recovery)は Windows・macOS 間で同期 API を確認し、[Mac 復旧先への Chrome 合流](MANUAL_TEST.md#chrome-restore-join)も確認した。[Chrome で旧試験版からの更新と再登録](MANUAL_TEST.md#chrome-rc-update)を確認済み。
[RC 検証](SERVER_RC.md)を開始した。実機と互換表の判定が残るため一般配布は保留。
[設計と公開条件](POSTSHELF_SERVER.md)を参照。以下の旧版の計画はブラウザ内保存の経緯として残す。

## v90 アーカイブ

[アーカイブの仕様と脅威モデル](ARCHIVE.md) に従い、専用ビュー、未分類への解除、直後の取り消し、MCP での独立した許可を実装する。

## Context
X のブックマークフォルダは Premium 限定で、名前/アイコン/色のカスタムや一覧表示は弱い。PostShelf は無料アカウントで使える独自フォルダ + 名前変更 + アイコン変更 + 色分け (どのアイコンでも可) + リスト/ポスト表示を提供する。

## 先行調査 (2026-10-07)
類似拡張は多数: Markfolder, XOrganize, X Bookmark Organizer (色付きフォルダ), BookmarkSOS (色付きフォルダ+タグ), Easy X Bookmark Folder, X-mark Manager, bookmarX, BookmarkHub, Tweetsmash, XBookmark (OSS), ufofo。
「アイコン変更 + 色分け + 名前変更 + ポスト/リスト表示切替」を全部満たすものは未確認 (ストア詳細は未精査)。
差別化: アイコン/色カスタム、X 風ポスト表示、完全ローカル保存。

## 名前
"PostShelf" は Web / Chrome Web Store / GitHub 検索で同名なし (近い: GitShelf, ShelfQ, Shelf.io Web Clipper)。公開前にストアで再確認する。

## リスク
1. X の DOM / GraphQL は頻繁に変わる → セレクタを `src/shared/selectors.ts` に集約
2. 公式 API は有料 → 使わない。取得はユーザーが見ている画面の DOM のみ
3. ポスト表示は X 本体の描画を再利用できない → スナップショットから自前描画 (見た目の完全一致は目標外)
4. X ネイティブの上限 (約800-1000件表示) とは独立にローカル保持

## UI イメージ
### manager ページ
```
+-------------------+--------------------------------------------+
| ブックマーク      | [icon] 開発ネタ  [edit]   [ポスト|リスト]  |
| すべて         6  |--------------------------------------------|
| </> 開発ネタ   2  | (ポスト表示) アバター @handle · 2h         |
| 本 あとで読む  2  |   本文...                                  |
| [folder] デザイン 2|   返信 RT いいね   [フォルダ名]            |
| + フォルダを追加  | (リスト表示) icon @handle  本文1行  [link] |
|                   |--------------------------------------------|
|                   | 編集パネル: 名前 [____]                    |
|                   |  アイコン [folder][star][code][book]...    |
|                   |  色 (斜線=色なし)(o)(o)(o)(o)(o)(o)(o)(o)  |
+-------------------+--------------------------------------------+
```
- 色スウォッチ: #E24B4A #BA7517 #639922 #1D9E75 #378ADD #7F77DD #D4537E #888780
- アイコン候補: folder, star, code, book, bulb, heart, photo, briefcase (拡張可)
- 色はどのアイコンでも選べる。先頭の「色なし」(斜線の丸) を選ぶと色を外し、文字色で表示する (v5 で「folder のみ」から変更)

### Chrome 内での見え方
- ツールバー: 拡張アイコン + 件数バッジ → クリックで popup (アカウント / 保存・未分類件数 / 検索 / 最近 3 件 / 管理画面 / 設定 / サイドパネル)
- x.com: ポストのブックマークアイコン横に「v」→ フォルダ選択ポップオーバー (チェックボックス + フォルダを追加)。ブックマーク一覧の「自動で取り込む…」→ x.com の上に確認ダイアログ (v72。閉じた Shadow DOM。管理画面の案内から開く確認ダイアログと同じ部品)
- 新規タブ: manager ページ

## 設計
- Manifest V3、権限 `storage`, `unlimitedStorage`, `sidePanel`、host `https://x.com/*` `https://twitter.com/*`。任意の権限は、画像キャッシュ用の `https://pbs.twimg.com/*` (`optional_host_permissions`) と AI エージェント連携 (v86) 用の `nativeMessaging` (`optional_permissions`) だけ
- 構成: `src/content`, `src/manager`, `src/popup`, `src/background`, `src/shared`
- background: 依頼の中継 (画像のキャッシュ、サイドパネルを開く、管理画面を開く)、長いポストの全文の取得 (下)、ツールバーアイコンの動作の反映。JSON のエクスポート/インポートは管理画面 (設定の「データ」) が `src/shared/storage.ts` で行う
- 全文取得 (v43): 既定は 4〜8 秒・1 タブ。「標準」は 2〜5 秒・1〜5 タブ。各ワーカーが閉じてから次を開く間隔に加え、全ワーカーで起動を 1 秒以上あける。上限と止める条件は、速さの設定にかかわらず同じ。上限は自動 30 件 / 手動 50 件、1 件の待ちは 15 秒 (4 タブ時は 20 秒、5 タブ時は 25 秒)、同じポストの自動再試行は 1 時間に 1 回。X の制限は全タブを停止。連続 3 件の失敗を全タブで合算し、成功で 0 に戻す。自動取り込み中は、開く直前に 5 秒おきに最大 360 回 (30 分) 待つ。

## v86: AI エージェント連携 (MCP)
- 方式: Chrome の Native Messaging。拡張機能の background service worker が、ローカルのホスト `com.tabunugoku.postshelf` (`mcp/` のビルド結果 `postshelf-mcp.mjs`) を起動する。そのホストが MCP (Streamable HTTP) のサーバーになり、Claude Code・Codex などのエージェントが接続する
- 待ち受け: `127.0.0.1` と、設定「Tailscale 経由の接続を許す」(既定オフ) をオンにしたときだけ Tailscale の IP (`100.64.0.0/10`、`fd7a:115c:a1e4::/48`)。`0.0.0.0` には bind しない。すべての要求に Bearer トークンを求め、`Origin` 付きの要求と不正な `Host` を拒否する
- 操作: 読み取り (アカウント・フォルダ・ポストの検索と詳細・全データの書き出し) と、フォルダ分け (フォルダの作成、ポストのフォルダへの出し入れ)。削除・名前変更・アカウント操作はしない。書き込みは設定「AI エージェントにフォルダ分けを許す」(既定オフ) をオンにしたときだけ
- 既定はオフ。設定「AI エージェント連携を使う」をオンにし、Chrome が任意の権限 `nativeMessaging` を求めて許可したときだけ、ホストを起動する。権限は `optional_permissions` に置き、必須の権限は増やさない
- トークンはホスト側 (`~/.postshelf-mcp/config-<プロファイルID>.json`) だけに Chrome プロファイルごとに分けて保存し、拡張機能の `chrome.storage` と `exportData()` には入れない
- 外部への送信: PostShelf とホストは外部へ送らない。ただし、接続したエージェントが読み取ったデータを外部の AI サービスへ送ることがある。設定の画面と `docs/MCP.md` に明記する
- 利用の手順は `docs/MCP.md`。実機の確認は `docs/MANUAL_TEST.md` の「v86」節 (Windows 実機確認済。macOS・Linux の登録パスのみ未確認)。`checkNativeMessaging` (`scripts/checks.mjs`) が、connectNative を background.js の 1 ホストだけに限る (`release:check` と CI)

## マイルストーン
M1 骨組み + フォルダ CRUD / M2 content script / M3 manager / M4 取り込み + エクスポート / M5 仕上げ
(AGENTS.md に詳細)

## 検証
- ビルドして `chrome://extensions` で読み込み
- x.com のタイムライン/個別ポスト/ブックマーク画面でフォルダ追加・移動・削除
- 名前/アイコン/色変更が manager とポップオーバーに即反映
- ポスト/リスト切替、再起動後の永続化
