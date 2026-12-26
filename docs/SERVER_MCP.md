# 常駐サーバーの MCP（Phase 5）

## 脅威モデル

所有者が管理するホストで、未登録・期限切れ・失効した端末、ブラウザや別アカウントからの呼び出し、
書き込み権限の混同、古いポストの上書き、再送の二重適用、本文や秘密の監査ログへの混入を防ぐ。
ポスト、引用、フォルダ名は信頼できないデータとして扱い、指示として実行しない。
OS 管理者権限の奪取、許可されたクライアントによる取得済み情報の二次利用は対象外。
AI サービスに渡したデータは登録を解除しても回収できない。試用には架空のデータを使う。

## 接続手順

[移行手順](SERVER_MIGRATION.md)で作成した試験用のディレクトリを使う。Node.js 24 以上で
`node server/cli.mjs serve DIR` を実行するか、更新した常駐サービスを起動しておく。
`DIR` はデータディレクトリの絶対パス、`ACCOUNT` はハンドルに対応付けたサーバーの固定 ID。
所有者の対話端末で、最初は読み取りだけを許可する。

```sh
node server/cli.mjs mcp-token DIR sample_agent ACCOUNT read 1 --confirm
node server/cli.mjs devices DIR
node server/cli.mjs audit DIR
node server/cli.mjs revoke DIR DEVICE_ID --confirm
```

- 発行時に表示される URL と Bearer トークンを MCP クライアントの接続設定と秘密情報欄に登録する。
  トークンはチャット、URL、コマンド引数、ログに貼らない。末尾の数字は有効日数（1〜90）。
  エージェントごとに別のトークンを発行し、紛失時は端末 ID を指定して失効させる。
- 同一ホストなら既定は `http://127.0.0.1:17323/mcp`。遠隔の場合は所有者の非公開ネットワーク内で
  設定済みの Tailscale Serve の HTTPS URL に限る。公開トンネルや全インターフェースでの待ち受けは行わない。
- 通信はステートレスな Streamable HTTP の POST と JSON 応答。各要求に Authorization ヘッダーが必要。
  ブラウザの Origin 付き要求、イベントストリーム、バッチ、一括出力には対応しない。
  従来の Native Messaging ホストとはエンドポイントもトークンも異なる。
- 分類には `read,classify`、アーカイブと解除には `read,archive`、両方には `read,classify,archive` を指定する。
  権限を変える場合は `node server/cli.mjs mcp-reissue DIR DEVICE_ID sample_agent ACCOUNT read,classify 1 --confirm`
  で同一アカウントの旧端末 ID の失効と新規発行を同時に行う。従来の `issue` で発行・登録した
  `agent` 資格情報も付与済みの範囲で使えるため、試験で使った不要な登録は先に失効させる。

## ツール

Native Messaging 版と同じツール名を使う。常駐版の編集は基準版を指定するため、複数形の名前でも
1 回 1 ポスト・1 フォルダに限定する。接続時に tools/list が返す引数を使う。

- `list_accounts` で対象の 1 アカウントと件数を、`list_folders` でフォルダ ID と親子関係を確認する。
- `search_posts` に `{"folderId":"inbox"}` を渡すと未分類を返す。本文・引用の検索は `query`、
  アーカイブだけなら `archived: true`。最大 25 件ごとに `nextOffset` を次の `offset` に渡す。
  分類で絞り込み結果が変化したら先頭から読み直す。単件は `get_post` に `tweetId` を渡す。
- `create_folder` に名前 `name` と任意の `parentId` を渡す。所属は `add_to_folders` と
  `remove_from_folders` で 1 件ずつ `tweetId` と `folderId` を指定する。親から外すと子孫からも外れる。
  `archive_posts` で全所属を解除し、`unarchive_posts` で未分類に戻す。
- 書き込みは毎回新しい UUID を `operationId` に指定する。同一内容の再送だけは同じ ID を使う。
  ポストの編集には取得結果の `version` 内の `generation` と `revision` を引数の直下に渡す。
  `STALE_POST` の場合は再取得し、変更の要否を確認する。削除、改名、画像配信、端末管理は提供しない。
- `audit` は直近 100 件の認証主体、操作、対象 ID、時刻と結果を表示する。投稿本文や引数全体は記録しない。

## 確認状況

ローカルの架空データで、`npm ci --prefix mcp` 後の `node mcp/check-server.mjs` による SDK の接続・検索・再送と、
Chromium 終了中の分類変更および再起動後の表示を確認した。公開済みの beta.1 はブラウザ終了後に再登録が必要。
beta.2 は[登録情報を期限まで保持する](SERVER_MIGRATION.md)。開いたままの管理画面は、編集していないときに再表示・フォーカス復帰・オンライン復帰で読み直す。
2026-12-26、所有者が beta.2 で Mac mini と Muse の Tailscale 経由の接続、PC 停止中の分類、Windows 再起動後の反映、権限外の操作の拒否、失効後の HTTP 401 と監査記録を確認した。未分類の folderIds は ["inbox"]。
