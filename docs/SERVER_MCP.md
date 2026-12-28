# 常駐サーバーの MCP（Phase 5）

## 脅威モデル

6C-2 では、切替途中の旧ホストからの操作、許可先と違う accountId、一括入力の一部だけが古い場合、
同じ操作 ID での対象差し替えも扱う。端末の書き込み停止と、常駐側の登録・版・再送の照合を独立して行う。
検索語、入力配列、画像、本文は監査に記録しない。所有者が別途発行した他の登録の停止は対象外。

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

## 保存先の切替と権限（6C-2）

ブラウザ内保存では従来の任意許可と設定を使う。移行前にエージェントを停止する。
試用版で保存先を凍結すると Native Messaging を切断する。切替中と Server 選択後は再接続しない。
凍結は通常版の書き込みと同じロックで行い、切替後に古い要求が来ても端末には確定しない。
切替画面で取り消すと拡張が自動的に再読み込みされ、元の接続設定が適用される。
切替後は接続設定を入れ替え、常駐側で発行した資格情報だけを使う。旧ホストへの自動転送や代替接続はしない。
他のプロファイルのホストや別途発行済みの常駐トークンは独立しているため、所有者が停止・失効させる。

| 操作 | Native Messaging | 常駐 MCP |
|---|---|---|
| 一覧・検索・詳細 | 連携オンと任意許可。複数アカウント | read。登録した1アカウント |
| 作成・追加・解除 | フォルダ分けを許可 | classify |
| アーカイブ・解除 | アーカイブと解除を許可 | archive |
| 一括出力 | 従来の export | 不可 |
| 削除、画像実体の配信、端末管理 | 不可 | 不可 |

## ツール

接続後に tools/list で権限と引数を確認する。通常版との次の差異は公開前に所有者の承認が必要。

- list_accounts の accounts は1件。accountId には返された固定 ID だけを指定できる。省略しても範囲は広がらない。
  list_folders は所属件数を祖先にも数える。accountId 指定時は通常版と同じく未分類を省く。
- search_posts は accountId を指定すると通常版の本文部分一致、author、folderId、hasMedia、since、until、
  archiveStatus（active、archived、all）を使う。日付だけの until は UTC の当日末まで。既定50件、limit は1〜200。
  応答が4 MiBを超えたら TOO_LARGE を返す。limit を下げて再試行する。
  total が全件数。nextCursor を同じ条件の cursor に渡す。変更があれば先頭から読み直す。
  accountId と新しい検索条件を省いた旧試用版の query・folderId・archived・offset は引用を含む検索と25件の nextOffset を維持。
  両形式は混在させない。get_post は accountId を付けると post（不在なら null）、省略時は従来の単件形式。
  どちらも画像実体、画像 URL、アイコン等の添付情報を返さない。本文自体に含まれる文字列はそのまま返す。
- create_folder は name と任意の parentId、icon、color を受け取る。書き込みは毎回新しい UUID の operationId が必須。
  旧試用版の単件形式は tweetId と version 内の generation、revision、分類時は folderId を指定する。
- add_to_folders、remove_from_folders、archive_posts、unarchive_posts の一括形式は tweetIds（1〜500件）、
  同じ順の versions（検索・詳細の version、不在を想定した位置だけ null）、分類時は folderIds（1〜100件）を渡す。
  通常版の版指定なしの書き込みは拒否する。たとえば次の引数で2投稿を2フォルダに追加する。

```json
{
  "accountId": "a", "operationId": "e359ae84-159b-4765-8f39-e718629c7064",
  "tweetIds": ["100", "101"], "folderIds": ["sample1", "sample2"],
  "versions": [{"generation": "sample", "revision": 1}, null]
}
```

投稿の不在は missingTweetIds に列挙し、変更件数を updated に返す。重複や変更不要な投稿は重ねて数えない。
親から外すと子孫からも外れる。アーカイブ中は分類せず skippedArchivedIds に列挙する。アーカイブすると所属を外し、解除すると未分類へ戻す。
不正なフォルダや版違い（STALE_POST と最初の該当投稿 ID）は全件を戻す。再取得して内容を見直す。
応答を失ったときだけ同じ登録・同じ操作 ID・同じ引数で再送する。結果の保存期限後は再適用しない。
audit は直近100件の時刻、登録、操作、対象（単件は対象 ID、一括は操作 ID）、結果を表示する。
不在やアーカイブ中の分類見送りを含む場合は partial。投稿本文や検索語、トークン、対象一覧を記録しない。

## 確認状況

6C-2 の自動試験では通常版と常駐版に同じ架空の投稿を与え、時差つきの期限、ページ送り、分類の部分成功を照合した。
SDK でも単件と一括の再送を確認した。Windows、Node 24.22.3 のローカル環境で、未アーカイブの500投稿を
100フォルダへ一括追加し、所属5万件を照合した。1回の測定で書き込みは約867 ms、同時に要求した単件読み取りは
開始から約869 ms で完了した。長文200件で TOO_LARGE を受け、10件で再試行して取得できた。
これらは架空データでの測定であり、実クライアントの結果は[手動試験表](MANUAL_TEST.md)に残す。

ローカルの架空データで、`npm ci --prefix mcp` 後の `node mcp/check-server.mjs` による SDK の接続・検索・再送と、
Chromium 終了中の分類変更および再起動後の表示を確認した。公開済みの beta.1 はブラウザ終了後に再登録が必要。
beta.2 は[登録情報を期限まで保持する](SERVER_MIGRATION.md)。開いたままの管理画面は、編集していないときに再表示・フォーカス復帰・オンライン復帰で読み直す。
2026-12-26、所有者が beta.2 で Mac mini と Muse の Tailscale 経由の接続、PC 停止中の分類、Windows 再起動後の反映、権限外の操作の拒否、失効後の HTTP 401 と監査記録を確認した。未分類の folderIds は ["inbox"]。
