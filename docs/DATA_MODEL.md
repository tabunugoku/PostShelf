# データモデル (保存データ)

すべて `chrome.storage.local`。スキーマは **v83 でバージョン 3** (`schemaVersion`)。保存と読み込みは `src/shared/storage.ts` (フォルダ/ブックマーク) と `src/shared/settings.ts` (設定・状態) に集約する。

## `folders`: Folder[]
`{ id, name, icon, color?, order, accountId, parentId? }` (**v9**: `accountId` を追加。フォルダはアカウントごとに分かれる。**v46**: `parentId` を追加)
- `parentId` (**v46**、省略可): 親フォルダの ID。同じアカウントの中のユーザーのフォルダだけを指せる。無い = 1 段目。最大 3 段。取り込み時に、存在しない親・循環・4 段目以降は `parentId` を外して 1 段目に戻す。`order` は同じ親の中での連番
- 子・孫に入れたポストは、祖先にも所属する (`folderIds` に祖先を含めて保存する。`withAncestors`)。フォルダを削除すると、子・孫ごと消え、残る祖先への所属は保つ
- 「未分類」(`id: 'inbox'`) はアカウントごとに 1 つ。`id` が同じでも `accountId` が違えば別のフォルダ
- 「すべて」は保存しない仮想フォルダ (`id: 'all'`)。表示名は `t('allFolderName')`
- 「未分類」(`id: 'inbox'`) は名前を `''` で保存し、表示時に `t('inboxName')` へ解決する (ユーザーが改名したらその名前)
- `color` はどのアイコンでも指定できる (許可リストの 8 色のみ)。無い = 色なし
- 取り込み時の検証 (**v65**): `icon` が候補 (`ICONS`) に無ければ既定の `ti-folder` にし、`color` が許可リストに無ければ外す。CSS に入る値なので。フォルダ自体は取り込む (`cleanFolderLook`)

## `bm:<accountId>:<tweetId>`: Bookmark (1 件ずつのキー)
`{ accountId, tweetId, folderIds, savedAt, snapshot, archived?, archivedAt? }`
- **v90** アーカイブ中は `archived: true`、`archivedAt` は操作時刻（Unix ミリ秒）、`folderIds: []`。通常は両項目を省略する。保存日時は変えない。
- 専用ビュー `@archive` だけに表示する。解除時は未分類に戻す。操作直後の取り消しでは残存する元の所属を復元する。X から再取り込みしても解除しない。JSON バックアップはアーカイブも含み、同じキーは従来どおり取り込み側の状態を使う。
- アカウントを統合するとき、同じ投稿が両方にあれば通常状態を優先して所属を残す。両方がアーカイブ済みなら新しい方のアーカイブ日時を採用する。
- **v83**: 1 件ごとに `bm:<accountId>:<tweetId>` のキーへ保存する。値の `Bookmark` の型は変わらない。同じポストを別アカウントで保存すると別のキーになる
- キーの一覧は Chrome 130 以降の `chrome.storage.local.getKeys()` で読み、`bm:` または `bm:<accountId>:` で絞る。目次のキーは持たない。更新は変わったポストのキーだけを保存する
- `folderIds` が空になる操作 (manager の「フォルダから外す」) では、ポストを消さず `['inbox']` に移す。削除は明示的な「削除」だけ
- x.com のポップオーバーで最後のチェックを外すと、削除ではなく「未分類」に戻る。ブックマークの削除は、ポップオーバー下部のごみ箱のアイコン (「PostShelf から削除」) と、manager の「削除」だけ

### `snapshot`
`{ text, author, handle, avatar?, media: string[], createdAt?, url, hasVideo?, hasLink?, videoPoster?, truncated?, segments?, translated?, quote? }`
- `text` / `author` / `handle` / `url`: 本文、投稿者名、ハンドル、ポストの URL。必須。`media`: 画像の URL の配列 (動画は入れない)
- `avatar?` / `createdAt?`: 投稿者のアイコンの URL、投稿日時 (ISO 8601)
- **v7**: `hasVideo?: boolean` / `hasLink?: boolean` (真偽値のみ。内容は保存しない)。保存時に content script が判定する
- **v11**: `videoPoster?: string` (動画の `<video poster>` の URL。保存時に取れたときだけ。古い保存分は未定義 = 動画アイコンの枠だけ。特別な移行はしない)。**v69**: 保存するのは https の URL だけ (`blob:` などは捨てる。引用の動画のサムネイルと同じ規則)
- **v24**: `truncated?: boolean` (X が「さらに表示」とたたんでいた状態で保存したか。真のあいだは本文が途中までの可能性がある。全文を取れたら偽にする。無い保存分は全文として扱う)。`segments?: Segment[]` (リンクを含む本文の、順序つきの部品。`text` は検索と書き出しのために残す。無い保存分は `text` だけで表示する)
- `translated?: true`: 画面の本文が翻訳後のものだったときだけ入る印。原文は取らない
- `quote?`: 引用元として表示されていた内容 (`QuoteSnapshot`)。`{ author, handle, text, media, avatar?, createdAt?, url?, segments?, translated?, hasVideo?, videoPoster? }`。見えていた範囲をそのまま保存する (再生や原文の取得はしない)
- 読み込み時に欠けていても動く。**v6 以前に保存したポストは `hasVideo` / `hasLink` が未定義 = 未判定**で、「動画あり」「リンクあり」の絞り込みには出ない。URL や拡張子からの推定はしない
- 「画像あり」は `media.length > 0` で判定できるので既存データでも使える
- 保存し直す (フォルダを変更する) と、その時点のスナップショットで `hasVideo` / `hasLink` が入る
- **取り込み時の検証** (`cleanSnapshot` / `cleanQuote`): 画像の URL (`media`・`avatar`・`videoPoster`、引用の同じ項目) は、X の画像の置き場 (`https://pbs.twimg.com/` と `https://abs.twimg.com/`) のものだけ残す (**v68**。知らないサーバーへの要求や `javascript:` を通さない)。満たさない要素だけ捨て、ポストは取り込む。ポストの `url` が x.com / twitter.com のものでなければ、ポスト自体を取り込まない。不正な `segments` / `quote` は、その項目だけ捨てて `text` で表示する

### 欠けた項目の補完 (v47)
保存済みポストの空の項目を、あとから画面で読めた値で埋める (`fillMissing`。規則は `missingFields` に 1 か所)。**既にある値は上書きしない**。本文・所属先・`savedAt` は変えず、保存されていないポストは作らない。補えるものが無ければ書き込まない。
- `avatar`: 保存側が無く、画面側が https の URL。img が読み込み済み (src があり `complete` で幅が 0 より大きい) のときだけ画面側の値にする
- `media`: 保存側が空で動画ではなく、画面側に画像がある。`hasVideo` / `videoPoster`: v45 と同じ条件
- `author`: 保存側が `handle` から @ を除いたもの (= 名前が取れず代用されていた) と同じで、画面側が違う空でない名前
- `createdAt`: 保存側が無く、画面側にある。`hasLink`: 保存側が偽・無しで、画面側が真
- `quote`: 保存側に引用が無ければ、検証した引用を丸ごと入れる。あれば、`avatar` / `media` / `createdAt` / `videoPoster` の空のものだけ入れる (https の URL のみ)
- 補う経路は 3 つ: 画面に出ているポスト (`src/content/media.ts`)、個別ページの主役のポスト (`src/content/fulltext.ts`)、裏のタブの全文取得 (`src/background/fulltext.ts`。本文の更新が失敗しても行う)
- 表示側 (manager) では、`snapshot.avatar` が空のとき、同じハンドル (小文字) の他のポストのうち `savedAt` が最も新しいもののアイコンを使う。保存データは変えない

## `settings`

(v28) 任意の項目 `recentFolderIds?: string[]` (x.com の保存ポップオーバーの「最近使った」。最大 3 件、新しい順。「未分類」と「すべて」は入れない。無い・不正な値は空として扱う)。
`{ syncNative, buttonMode, actionMode, lastFolderId, viewMode, sortKey, viewAccount, imageCache, autoCollect, fullText, fullTextSpeed, fullTextTabs, triageMulti, showInAncestors, ... }` (初期値は `src/shared/settings.ts` の `DEFAULT_SETTINGS` に 1 か所だけ)
- `autoCollect` (**v15**): `{ enabled: true, speed: 'slow' | 'normal', cap: number, offers: Record<accountId, 'dismissed' | 'done'> }`。初期化の対象 (`offers` も戻る)。`cap` は 0 (止めない)、または 1〜100000 の整数 (既定 300。範囲外は 300 に戻す)。`offers` は案内の記録 (dismissed = 「このアカウントでは表示しない」/ done = 取り込みが終わった)
- `imageCache` (**v11**): `{ enabled: false, backend: 'idb' | 'dir', maxBytes: 1 GB, quality: 'large' | 'orig', onFull: 'evict' | 'stop' }`。初期化の対象
- `viewAccount` (**v9**): 手動で選んだ表示アカウントの ID。`''` = 選んでいない (x.com で最後に読み取ったアカウントに追従)
- `lastFolderId` / `viewMode` (`post|list|grid`) / `sortKey` は manager の最後の表示状態 (**v7**。`localStorage` は使わない)
- **v46**: `triageKeyMode` (`'auto' | 'manual'`)、`triageKeyFolders` (手動の数字キー 1〜9 に入れるフォルダの ID。最大 9 件。空きは `''` で、後ろを詰めない)、`folderTreeCollapsed` (たたんだ親の ID)、`sidebarWidth` (タブの管理画面のサイドバーの幅 px。初期値 240、180 以上)。いずれも端末ごとで、設定の初期化の対象
- **v24 / v43**: `fullText` (長いポストの全文を取得する。既定オン。無ければオンとして扱う)、`fullTextSpeed` (`'slow'` = 既定、4〜8 秒・1 タブ / `'standard'` = 2〜5 秒・同時に 1〜5 タブ)、`fullTextTabs` (`1 | 2 | 3 | 4 | 5`。「標準」のときだけ使う)。いずれも設定の初期化の対象
- `triageMulti` (仕分けで複数のフォルダを選び、Enter で確定する。既定オフ)、`showInAncestors` (親・祖先のフォルダにも表示する。既定オン。保存済みの所属は変えない)。端末ごとで、設定の初期化の対象
- **v86** (AI エージェント連携 (MCP)。既定はすべてオフ): `mcpBridge` (boolean、既定 false。オンで Native Messaging のホストを起動する)、`mcpAllowWrite` (boolean、既定 false。オンでフォルダ分けを許す)、`mcpAllowArchive`（v90、既定 false。アーカイブと解除を独立して許す）、`mcpTailscale` (boolean、既定 false。オンで Tailscale の IP でも待ち受ける)、`mcpPort` (number、既定 17322。`MCP_MIN_PORT`〜`MCP_MAX_PORT` の整数。不正な値は既定に戻す)。この 5 項目は `settings` に加えて、別のキー `mcpSettings` にも保存する (別の文脈が古い `settings` を丸ごと書いても、MCP の設定が巻き戻らないため)。`mcpSettings` があれば、その 5 項目を正とする。アーカイブの許可は正本にない場合は常にオフとする。
- **認証トークンは、ホスト側 (`~/.postshelf-mcp/config-<プロファイルID>.json`) だけに Chrome プロファイルごとに分けて保存する**。拡張機能の `chrome.storage` (`settings` と `mcpSettings` を含む) にも、`exportData()` (JSON の書き出し) にも入れない。拡張機能の background では、トークンをメモリにだけ置く (`src/background/mcpbridge.ts`)。`chrome.storage.local` の `mcpProfileId` はプロファイル識別のための非秘密 UUID のみで、`exportData()` には含まれない
- 全文の取得の状態: `fullTextRun` (進み具合。`chrome.storage.local`) と `fullTextTries` (自動の再試行の記録)。取得のために開いた裏のタブの記録 `fullTextTab` は、ブラウザの終了で消える **`chrome.storage.session`** に置く (**v65**。タブ ID は 1 回の起動の中でだけ一意なので、起動をまたぐと別のタブを指しうる。旧版が `storage.local` に残した記録は、閉じずに捨てる)
- 不正値は読み込み時に既定値へ戻す

## `importHint`: Record<accountId, `{ pending, dismissed }`> (v7、v9 でアカウントごとに)
- `pending`: ブックマーク一覧 (`/i/history`) を開いたときに content script が記録した「画面に出ている未取り込み件数」(最後の観測値)
- `dismissed`: manager の取り込み案内バナーを閉じた時点の `pending`。`pending > dismissed` のときだけバナーを出す
- 件数が減ったとき (取り込んだ等) は `dismissed` も下げ、次の増加で再び案内する

## 自動取り込みの状態 (v15)
- `collectRun`: `{ status: countdown|running|paused|limit|stopped|done, accountId, startedAt, imported, skipped, failed, oldestSeenPostDate?, recentPostDate?, speed, cap, reason?, updatedAt }`。x.com のタブが書き、管理画面が読む (進行表示と、ページを閉じたあとの前回の状態)。**設定の初期化の対象外**
- `collectCommand`: `{ id, type: start|pause|resume|stop, consent?, speed?, cap?, accountId?, at }`。管理画面が書き、x.com のブックマークのタブが読んで消す (1 回限り)。`start` は `consent: true` が無ければ動かない。2 分より古いものは捨てる
- **`savedAt` の決め方 (取り込み)**: 取り込んだ時刻ではなく、一覧での位置から決める (`src/shared/ordering.ts` の `assignOrder`)。新しいポストが連続する区間ごとに、すぐ上の取り込み済み (U) とすぐ下の取り込み済み (L) の `savedAt` を使う: U と L の両方がある (U > L) ときは 2 つのあいだを等間隔 (`L + (U − L) × (n − i) / (n + 1)`、小数でもよい)、U だけなら `U − (i + 1) × 1000`、L だけ (いちばん上) なら開始時刻 T から `T − i × 1000` (L より大きくならなければ L の上に積む)、どちらも無ければ `T − i × 1000`、U ≤ L のときは `U − (i + 1)` ミリ秒。取り込み済みのポストの `savedAt` は変えない。既存のデータは移行しない

## アカウント (v9)
- `accounts`: Record<accountId, `{ id, handle, displayName?, avatar?, lastSeenAt }`>。`id` は正規化したハンドル (小文字、`@` なし)。`handle` は X での大文字小文字のまま
- `lastSeenAccount`: 同じ形。content script が x.com の画面 (左メニュー下部のアカウント切替ボタン) から読み取るたびに更新する。manager / サイドパネル / popup の既定の表示アカウント
- `schemaVersion`: `3`
- 特別なアカウント `unknown` (表示名「アカウント未設定」): v9 より前に保存したデータと、アカウントを判定できなかったとき用。`accounts` には保存しない
- ハンドルは変更できる。変更すると別のアカウント扱いになるため、manager の「割り当て」で付け替える

### 移行 (スキーマ 1 → 2)
- 裏方 (service worker) の `runStorageMigration` が、スキーマ 1 のデータに `migrateToV2` をメモリ上で適用し、続けてスキーマ 3 に移す
- `accountId` の無いフォルダとブックマークを `unknown` に入れ、ブックマークのキーを `unknown:<tweetId>` にする
- メモリ上で結果を検証 (件数・ID・中身が元と同じ) し、1 件でも違えば**何も書き込まず**に失敗する。スキーマ 2 の途中状態は保存せず、次のスキーマ 3 の書き込みにまとめる
- 冪等: 移行済みのデータに対してもう一度実行しても変わらない (テスト: `test/accounts.test.ts`)

### 移行 (スキーマ 2 → 3)
- 移行は裏方だけが行う。service worker の起動時・インストール時と、`migrateStorage` メッセージを受けたときに実行し、並行した依頼は 1 つの Promise にまとめる
- 古い `bookmarks` の map を `bm:<accountId>:<tweetId>` のキーと値に変換する。修復の印が無ければ、従来と同じ規則で所属を修復する
- 件数・キー・内容をメモリ上で確かめてから、新しいキー・`schemaVersion: 3`・`folderIdsRepaired: true` (と変更した `folders`) を 1 回の `set` で保存する
- 書いたキーを読み直し、内容が一致した場合だけ `bookmarks` を削除する。中断や読み直しの不一致では古いキーを残す。完了後に再実行しても書き直さない
- 管理画面・サイドパネル・ポップアップ・x.com は裏方に依頼し、`onChanged` でスキーマ 3 になるのを待つ。30 秒で完了しなければ `StorageError` にし、書き込まない。移すデータの無い新規インストール等は、その画面で印だけを付ける
- 古い版に戻した後、スキーマ 3 に `bookmarks` が残っていれば、新形式に無いポストだけを足す。既存のポストは上書きせず、足したキーの読み直しを確かめてから古いキーを削除する。回収が終わるまで、ほかの画面は保存・書き出し・削除を待つ。待たずに進むと、書き出しが旧キーだけのポストを落とし、全削除のあとに旧キーからポストが戻るため。30 秒で終わらなければ、何もせずに失敗する。全削除は旧キーも消す
- `folders`・`accounts`・`lastSeenAccount`・設定・`collectRun` などのキーと形は変わらない

### エクスポート JSON

画像付きの移行には [一括バックアップと復元](BACKUP.md) を使用。復元した画像は IndexedDB の `PostShelfRestored` に内容の SHA-256 をキーに保存する。URL とキーの対応表は世代ごとに保存し、ポストと同じ書き込みで `restoredImageIndex` を更新する。通常の画像キャッシュの容量制限・消去とは独立し、全データ削除時に消去する。
保存スキーマが 3 になっても、書き出す JSON は `version: 2` のまま。`exportedAt` を除き、移行の前後で内容は変わらない。
- `version: 2`: `{ app, version, exportedAt, accounts, folders, bookmarks }` (全アカウント分。フォルダとブックマークに `accountId`)
- `version: 1` (v9 より前) または `version` なし: インポートすると `unknown` に入る

## 画像のキャッシュ (v11)
画像の実体は `chrome.storage.local` には入れない。`src/shared/imagecache.ts` が扱う。
- `idb`: IndexedDB `postshelf-images`。ストア `blobs` (キー `tweetId/名前`、値 `{ buf, type }`)、`meta` (サイズ・保存日・ポストの保存日)、`dirmeta` (フォルダ保存のメタ)、`handles` (選んだフォルダのハンドル)
- `dir`: 選んだフォルダ (`.postshelf`、`README.txt`、`images/<ポストID>/N.ext`・`video-thumb.ext`・`post.json`)。`post.json` は `{ tweetId, handle, displayName, url, savedAt (ISO 8601) }` で、本文は入れない
- 名前は `N` (画像の番号。1 から) と `video-thumb`。拡張子はサーバーが返した形式
- `chrome.storage.local` のキー: `imageCacheFailures` (画像ごとの取得の失敗回数。3 回で諦める)、`imageCacheCleanup` (キャッシュ側の削除が済んでいないときの印)
- キャッシュはポスト ID (tweetId) 単位で、同じポストを複数のアカウントで保存していても 1 組。どのアカウントにも無くなったポストの画像だけ消す
- JSON のエクスポートに画像は含めない (URL のみ)
