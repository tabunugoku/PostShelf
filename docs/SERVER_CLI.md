# PostShelf Server の接続試験（Phase 1C）

Node.js 24 以上を使う。架空データ専用。配布版 Chrome 拡張の保存先、権限、通信先は変更していない。
この接続試験では端末登録と個別の権限判定までを扱う。beta.3 は[同期手順](SERVER_SYNC.md)を参照。旧試作の保存と分類の試験には [Phase 1D の手順](SERVER_CHROME.md) を使う。

6F 対応版の拡張には [日本語](SERVER_OPERATIONS.ja.md) と [English](SERVER_OPERATIONS.en.md) の手順を使う。
`node server/cli.mjs help ja` または `node server/cli.mjs help en` で同じ内容を表示する。
`node server/cli.mjs diagnose DIR` はローカルの設定・DB・常駐状態と日次退避の警告だけを返す。
下記の probe は旧試験専用。

## 初期化と手動起動

リポジトリのルートで実行する。保存先を省略するか `-` にすると、次の個人用ディレクトリを使う。

- Windows は `%LOCALAPPDATA%\PostShelfServer`
- macOS は `~/Library/Application Support/PostShelf Server`
- Linux は `$XDG_DATA_HOME/postshelf-server`（既定は `~/.local/share/postshelf-server`）

```sh
node server/cli.mjs init
node server/cli.mjs serve
```

`init` が表示する絶対パスを控える。空の保存先には第 5 版 DB を作る。
第 2・3・4 版は先に[旧 DB の退避と移行](SERVER_DB.md)を行う。既存の第 5 版は検査して使い、
既存の設定は上書きしない。保存先を指定する場合は全コマンドの `-` を同じ絶対パスに置き換える。
POSIX では所有者専用（0700）とし、Windows では所有者だけがアクセスできる ACL を事前に確認する。
常駐させる前に Ctrl+C で手動起動を止める。[OS 別の常駐と解除](SERVER_SERVICE.md)も参照。

```sh
node server/cli.mjs install
node server/cli.mjs status
node server/cli.mjs stop
node server/cli.mjs start
node server/cli.mjs uninstall
```

## 試験端末を登録する

1. 別の端末ウィンドウで下記の `register` を実行する。保存先の絶対パスと、返された固定 ID を使う。
   既存データの場合は [アカウント対応](SERVER_DB.md#アカウントの対応を確認する)を確認する。
2. 試験用 Chrome プロファイルで `server/probe` だけをパッケージ化されていない拡張として読み込む。
   拡張のオプションを開き、表示された Origin と接続先を確認する。
3. 所有者の対話端末で `issue` を実行する。下の `ID` と `ORIGIN` は固定 ID と表示された
   `chrome-extension://...` に置き換える。コードは秘密として扱い、履歴やログに残さない。
4. オプションの入力欄に左から端末名（例 `sample_pc`）、固定 ID、登録コード（`code` の値だけ）を入れて送信する。
   ループバックへのアクセスを許可する。200 は登録と閲覧権限の確認に成功、401 は認証失敗、
   403 は許可なし、429 は試行上限、× は接続等の失敗。再度送信すると同じ資格情報で権限を確認できる。
5. `devices` で端末 ID を確認して失効させる。リセットで試験拡張のホスト権限を外す。
   ページを閉じると端末側のトークンは消える。ページを閉じてもサーバーの登録は残る。

```sh
node server/db.mjs register /ABSOLUTE/PATH/library.sqlite sample_a --confirm
node server/cli.mjs issue - sample_pc browser ID read ORIGIN 1 --confirm
node server/cli.mjs devices
node server/cli.mjs reissue - DEVICE_ID sample_pc browser ID read ORIGIN 1 --confirm
node server/cli.mjs revoke - DEVICE_ID --confirm
node server/cli.mjs audit
```

再発行すると旧端末 ID は直ちに失効し、新しい ID とコードが発行される。期限は登録後 1〜90 日。
コードは発行から 5 分間、1 回だけ使用できる。登録試行は全体で 1 分間に 10 回まで。
ブラウザで[フォルダ管理](SERVER_SYNC.md)を許す場合のみ、権限の末尾に `,folders` を追加する。
作成・編集・親変更・並べ替え・子孫を含む削除が可能になる。AI には指定できない。

1 資格情報につき 1 アカウント。分類は `read,classify`、アーカイブ操作は `read,archive`、
両方なら `read,classify,archive` を明示する。AI の試験では種別を `agent`、Origin を `-`（ヘッダーなし）
にし、最初は `read` のみを与える。改名・解除前に関連端末を失効させる。
端末に渡したコピーは失効だけでは回収できない。
[常駐 MCP の接続手順](SERVER_MCP.md)にもあるように、エージェント用トークンを対話端末から
`mcp-token` で発行できる。登録済みのエージェントにも権限が適用されるため、不要な登録は失効させる。

## 通信と退避の境界

手動退避と任意の [日次退避の設定・通知・復元](SERVER_DB.md)は所有者用 CLI で行う。

- `POST /v1/pair` は Bearer 登録コードと JSON の `name`、`endpoint` を照合し、成功時にトークンを返す。
  `POST /v1/check` は Bearer トークンと JSON の `account`、`scope`（操作一つ）を毎回検査する。
  登録と確認は Content-Length 付きの application/json、最大 2,048 バイト。一覧と操作は最大 256 KiB。URL に秘密を付けない。
- `devices.sqlite` は照合用ハッシュ、登録先、監査記録を保持する。ライブラリの退避対象に含めない。
  ディレクトリ丸ごとの共有は禁止。復元世代が変わると再登録が必要。監査表示は直近 100 件で保存期間の管理は未実装。
- 既定は `http://127.0.0.1:17323`。試験拡張は [任意のホスト権限](https://developer.chrome.com/docs/extensions/reference/api/permissions)
  を要求し、[ホストパターン](https://developer.chrome.com/docs/extensions/develop/concepts/match-patterns)で絞れない
  ポートを CSP と固定 URL で限定する。リダイレクトと Cookie を使わず、コンテンツスクリプトを持たない。
  配布版に採用する前に権限の説明、プライバシー文書、配布検査とローカル中継方式を比較・更新する。
- 遠隔試験専用に `node server/cli.mjs init - 17323 https://sample.example.ts.net` の形式で
  所有者専用の接続先を一つ指定できる。待ち受けはループバックのまま。転送の設定は行わない。
  同一ホストの Tailscale Serve 側で対象者を制限し、Host の維持と X-Forwarded-Proto の https を確認する。
  公開転送は使わない。probe 拡張はローカル専用で遠隔経路は未確認。beta.3 の A〜G では Tailscale Serve 経由を確認済み。
