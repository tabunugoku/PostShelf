# PostShelf AI エージェント連携 (MCP) ガイド

PostShelf に保存したブックマークとフォルダを、Claude Code・Codex・Antigravity・Muse などの AI エージェントから MCP (Model Context Protocol) 経由で直接読み取れるようにする、上級者向けの任意機能です。既定はオフです。

> [!NOTE]
> 接続した AI エージェントが、読み取ったポストやフォルダの情報を外部の AI サービスへ送ることがあります。PostShelf 自体は外部サーバーへデータを送信しませんが、連携するエージェントの扱いに注意してください。

## 1. できること・できないこと

- **読み取り**: アカウント一覧、フォルダ一覧、ポストの検索、1 件の詳細 (引用元を含む)、全データの書き出し (`postshelf://export`)
- **フォルダ分け (任意・既定オフ)**: フォルダの作成、保存済みポストのフォルダへの追加・取り外し
  - 管理画面の設定で「AI エージェントにフォルダ分けを許す」をオンにしたときだけ有効になります
- **アーカイブと解除 (任意・既定オフ)** は、管理画面でフォルダ分けとは別に許可できます。アーカイブすると全フォルダから外れ、解除すると未分類に戻ります。以前の所属は復元されません。X のブックマークは変わりません。
- **できないこと**: ポストの削除、フォルダの削除・名前変更、アカウントの操作、X (x.com) へのアクセス

## 2. 動作条件

- **ブラウザ**: Google Chrome 130 以上 (Edge・Chromium は今後の対応予定)
- **Node.js**: バージョン 20 以上 (`node -v` で確認)
- **ネットワーク**: 接続できるのは同じ PC (`127.0.0.1`) と、設定で許可した場合の Tailscale (`100.64.0.0/10`、`fd7a:115c:a1e4::/48`) だけです。`0.0.0.0` では待ち受けません

## 3. セットアップ

### 手順 1: ホスト (`postshelf-mcp`) を初めて登録する

ターミナルで次のコマンドを実行します。管理者権限は不要です。

```bash
npx postshelf-mcp install
```

ファイル単体で実行したい場合は、GitHub Releases から `postshelf-mcp.mjs` (またはリポジトリでビルドした `mcp/dist/postshelf-mcp.mjs`) をダウンロードして次を実行しても同じです:

```bash
node postshelf-mcp.mjs install
```

実行すると、ホスト本体を所定の場所へコピーし、Chrome の Native Messaging ホスト (`com.tabunugoku.postshelf`) として登録します。

- **Windows**: `%LOCALAPPDATA%\PostShelf\mcp` にコピーし、`HKCU\Software\Google\Chrome\NativeMessagingHosts\com.tabunugoku.postshelf` に登録 (起動用の `.cmd` から `install` 時の Node の絶対パスを呼びます)
- **macOS**: `~/.postshelf-mcp` にコピーし、`~/Library/Application Support/Google/Chrome/NativeMessagingHosts/com.tabunugoku.postshelf.json` に登録
- **Linux**: `~/.postshelf-mcp` にコピーし、`~/.config/google-chrome/NativeMessagingHosts/com.tabunugoku.postshelf.json` に登録

接続できる拡張機能は、PostShelf の固定拡張 ID (`aglgbnegdnodlmbmlfmaagjkneokagnc`) だけに制限されます。

### 手順 2: PostShelf の設定でオンにする

1. PostShelf の管理画面 → **設定** → **AI エージェント連携 (MCP)** を開きます
2. **AI エージェント連携を使う** をオンにします
3. Chrome が `nativeMessaging` の権限を求めたら許可します
4. 接続の状態が「つながっています」に変わり、**接続先の URL** と **認証トークン** が表示されます
   - 認証トークンはホスト側 (`~/.postshelf-mcp/config-<プロファイルID>.json`、POSIX では権限 `0600`) に Chrome プロファイルごとに分けて保存され、拡張機能のデータやエクスポート JSON には含まれません

### ホストを更新するとき

Chrome は、PC に登録したホストを起動します。拡張機能の zip を上書きしても、ホストは更新されません。

1. エージェント側で PostShelf との接続を切ります。PostShelf の設定では「AI エージェント連携を使う」を**オンのまま**にします。
2. 前回と同じ OS ユーザーで、次のどちらかを実行して新しいホストを登録します。
   - npm から更新する場合は `npx postshelf-mcp@latest install` を実行します。
   - 単体ファイルを使う場合は [GitHub Releases](https://github.com/tabunugoku/PostShelf/releases) から新版の `postshelf-mcp.mjs` をダウンロードし、保存したフォルダで `node postshelf-mcp.mjs install` を実行します。
3. 拡張機能も更新する場合は、[更新手順](INSTALL.md#2-更新するとき-毎回この手順) に沿ってデータをバックアップし、同じフォルダに新版の zip を上書き展開します。手順 2 のホストの登録は一度で済みます。
4. ホストだけを更新した場合も、連携を使う各 Chrome プロファイルで `chrome://extensions` を開き、PostShelf の「再読み込み」(↻) を押します。これで起動中のホストが新しいものに切り替わります。
5. 設定に「つながっています」と表示されたら、エージェント側で PostShelf に再接続し、読み取り専用の `list_accounts` が成功するか確かめます。エラーが出た場合は [うまくいかないとき](#8-うまくいかないとき) を参照してください。

## 4. メジャーな AI エージェントとの連携方法

設定ファイルや長いコマンドを手で書かなくても、**各 AI エージェントのチャット欄に下のカジュアルな文章をそのまま貼って頼むだけ**で、初回の MCP 連携セットアップを任せられます。

> [!TIP]
> 同じ PC 内のエージェント (Claude Code・Codex・Antigravity) は `stdio` モードで頼むとローカルで自動認証されるため、**チャット履歴に認証トークンを貼らずに**セットアップできます。認証トークンをチャットに貼った場合でも、気になったときに PostShelf の設定画面から **トークンを作り直す** を押せば古いトークンを即座に無効化できます。

### Claude Code

**チャットでそのまま頼む (おすすめ):**

> PostShelf という Chrome 拡張の MCP サーバー (`postshelf`) を使えるようにしたいです。`npx -y postshelf-mcp stdio` を stdio の MCP サーバーとして Claude Code に登録してください。ホストが未登録なら先に `npx postshelf-mcp install` も実行して、終わったら `list_accounts` で接続確認までお願いします。

Streamable HTTP でつなぎたいとき (管理画面の URL と認証トークンを使う):

> PostShelf の MCP サーバーを Claude Code に Streamable HTTP で登録してください。URL は `http://127.0.0.1:17322/mcp`、認証ヘッダーは `Authorization: Bearer <認証トークン>` です。登録できたら `list_folders` で疎通確認してください。

<details>
<summary>手動コマンドで登録する場合</summary>

```bash
# ローカル stdio (トークン転記不要)
claude mcp add postshelf -- npx -y postshelf-mcp stdio

# Streamable HTTP
claude mcp add --transport http postshelf http://127.0.0.1:17322/mcp --header "Authorization: Bearer <認証トークン>"
```

</details>

### Codex

**チャットでそのまま頼む (おすすめ):**

> PostShelf の MCP サーバー (`postshelf`) を Codex で使えるように設定してください。`npx -y postshelf-mcp stdio` を MCP サーバーとして登録して (`codex mcp add` か `~/.codex/config.toml`)、ホストがまだなら `npx postshelf-mcp install` も済ませて、接続できるか確認までお願いします。

Streamable HTTP でつなぎたいとき:

> PostShelf の MCP サーバーを `~/.codex/config.toml` に追加してください。名前は `postshelf`、URL は `http://127.0.0.1:17322/mcp`、認証トークンは環境変数 `POSTSHELF_MCP_TOKEN` から読む設定にして、トークンの設定方法も教えてください。

<details>
<summary>手動で設定する場合</summary>

`~/.codex/config.toml` に追加するか、`codex mcp add` を実行します:

```toml
[mcp_servers.postshelf]
url = "http://127.0.0.1:17322/mcp"
bearer_token_env_var = "POSTSHELF_MCP_TOKEN"
```

```bash
codex mcp add postshelf -- npx -y postshelf-mcp stdio
```

</details>

### Antigravity

**チャットでそのまま頼む (おすすめ):**

> PostShelf の MCP サーバー (`postshelf`) を Antigravity で使えるようにしたいです。`~/.gemini/config/mcp_config.json` に `command: "npx"`、`args: ["-y", "postshelf-mcp", "stdio"]` で追加してください。ホストが未登録なら先に `npx postshelf-mcp install` も実行して、使える状態にしておいて。

設定後、Antigravity の画面からは **Additional Options (`...`) > MCP Servers** で `postshelf` の接続状態と公開ツールを確認できます。

<details>
<summary>手動で `~/.gemini/config/mcp_config.json` を編集する場合</summary>

```json
{
  "mcpServers": {
    "postshelf": {
      "command": "npx",
      "args": ["-y", "postshelf-mcp", "stdio"]
    }
  }
}
```

</details>

### Muse

PC と Muse の両方が同じ Tailscale ネットワーク (tailnet) に参加している構成で接続します。先に PostShelf の設定で **Tailscale 経由の接続を許す** をオンにし、管理画面に表示された Tailscale の URL (`http://100.x.y.z:17322/mcp`) と **認証トークン** をコピーしてから、チャットでそのまま頼みます。

**チャットでそのまま頼む:**

> 私の PC で動かしている PostShelf の MCP サーバーにつないでください。同じ Tailscale ネットワーク上にあって、URL は `http://100.x.y.z:17322/mcp`、方式は Streamable HTTP、認証ヘッダーは `Authorization: Bearer <認証トークン>` です。つながったら `list_accounts` か `list_folders` でちゃんと読めるか確認してみて。

> [!NOTE]
> PostShelf のホストはセキュリティのため、同じ PC (`127.0.0.1`) と Tailscale の IP 範囲 (`100.64.0.0/10`、`fd7a:115c:a1e4::/48`) からの接続だけを受け付けます。インターネットへ一般公開するトンネル等を経由した接続には対応していません。

### そのほかのクライアント / `stdio` モード (`postshelf-mcp stdio`)

HTTP に対応していないクライアントから `npx -y postshelf-mcp stdio` (または登録済みホスト `node postshelf-mcp.mjs stdio`) を指定した場合、ローカルの HTTP ホストへ中継します。Chrome が閉じている、または PostShelf の設定がオフのときは「PostShelf を開いた Chrome で、AI エージェント連携をオンにしてください」と案内を返します。

#### 複数の Chrome プロファイルで使うとき

同じ PC で複数の Chrome プロファイルの PostShelf をオンにすると、待ち受けるポートが衝突します。stdio がつなぐホストのポートは、次のどちらかで指定します。両方あるときは `--port` を優先します。

- `npx -y postshelf-mcp stdio --port 17323` (`--port=17323` でも同じ。`--port` は 1 回だけ指定します)
- 環境変数 `POSTSHELF_MCP_PORT=17323` (空なら無いものとして扱います)

どちらも無いときは、候補が複数あると接続先を選ばず、案内を返します。ポート番号は、そのプロファイルの設定で決めた番号に合わせてください。数字でない値や範囲外の値は、起動時にエラーになります。

認証トークンは Chrome プロファイルごとに別のファイルへ分かれるため、あるプロファイルのトークンを渡した HTTP / Tailscale エージェントが別のプロファイルのポートへアクセスすることはできません。なお、`stdio` モードは同じ OS ユーザー権限で `~/.postshelf-mcp/` を読むため、同じ OS ユーザー上で動くローカルの `stdio` エージェントには OS ユーザー単位のファイル参照権限が共有されます。

## 5. つないだあとの頼み方 (普段の使い方の例)

連携が終われば、ツール名やコマンドを覚える必要はありません。**普段の話し言葉でそのまま頼むだけ**で、検索・要約・フォルダ分けまで任せられます。

- **探す・まとめる**
  - 「PostShelf に保存してあるデザイン関連のブックマークから、参考になりそうな投稿を 5 件ピックアップして要約して」
  - 「ここ 1 か月でブックマークした開発ツールの話題、ざっくり一覧にして教えて」
  - 「画像がついてる保存済みポストの中から、配色の参考になるものをリンク付きで並べて」
- **棚卸し・整理の相談**
  - 「未分類にたまってるポストをざっと読んで、どんなフォルダに分けると良さそうか案を出して」
  - 「『あとで読む』フォルダに入ってる投稿のうち、長文の解説ポストだけ優先度順に並べて」
- **フォルダ分けまで任せる** (設定「AI エージェントにフォルダ分けを許す」をオンにしたとき)
  - 「未分類の中から Web デザインの投稿だけ拾って、『デザイン参考』フォルダを作って入れといて」
  - 「さっき挙げてくれた 3 件、『重要』フォルダにも追加しておいて」
- **複数アカウントを使い分けているとき**
  - 「PostShelf のアカウント一覧を見て、サブアカウント側のブックマークから先週保存した記事リンクだけ探して」

## 6. Tailscale 経由での接続

別の端末 (ノート PC・リモートサーバー・Muse など) の AI エージェントから接続したい場合:

1. 両方の端末で Tailscale に接続します
2. PostShelf の設定で **Tailscale 経由の接続を許す** をオンにします
3. 管理画面に表示される Tailscale の IP (`http://100.x.y.z:17322/mcp`) または MagicDNS 名を使って登録します

> [!IMPORTANT]
> Tailscale の ACL (アクセス制御リスト) で、PostShelf のポート (既定 `17322`) へ接続できる端末を自分専用のものに絞ることを強く推奨します。

## 7. 公開される MCP ツールとリソース

| 種類 | 名前 | 概要 |
|---|---|---|
| Tool (読み取り) | `list_accounts` | 保存済みアカウントの一覧と件数 |
| Tool (読み取り) | `list_folders` | フォルダのツリーと件数 (`accountId` で絞り込み可) |
| Tool (読み取り) | `search_posts` | 本文・投稿者・フォルダ・期間・メディア有無で絞り込み (最大 200 件、カーソル対応) |
| Tool (読み取り) | `get_post` | 1 ポストの全項目 (引用元を含む) |
| Resource (読み取り) | `postshelf://export` | `exportData()` と同じ形式の全データ JSON (上限 100 MiB。超える場合は `search_posts` のページ送りか、設定の「エクスポート」を使ってください) |
| Tool (書き込み) | `create_folder` | フォルダを作成 (3 段上限などの制約に従う) |
| Tool (書き込み) | `add_to_folders` | 保存済みポストをフォルダに追加 (1 回 500 件まで) |
| Tool (書き込み) | `remove_from_folders` | 保存済みポストからフォルダを外す (1 回 500 件まで) |
| Tool (書き込み) | `archive_posts` | 全フォルダから外してアーカイブ (1 回 500 件まで) |
| Tool (書き込み) | `unarchive_posts` | アーカイブを解除し、未分類に移動 (1 回 500 件まで) |

### アーカイブ済みのポストを扱う

拡張とホストの両方を[更新](#ホストを更新するとき)してください。通常の件数と検索結果にはアーカイブ済みのポストを含めません。
`search_posts` の `archiveStatus` は `active` (通常、既定)、`archived` (アーカイブ済みのみ)、`all` (両方) から選べます。
検索結果と `get_post` では `archived` と、アーカイブ済みなら `archivedAt` (Unix 時刻のミリ秒) を確認できます。

アーカイブは非公開にする機能ではありません。変更を許可していなくても、接続したエージェントはアーカイブ済みのポストを検索・取得できます。`postshelf://export` にも含まれます。

`archive_posts` と `unarchive_posts` には `accountId` と `tweetIds` (ポスト ID の配列) を渡します。
結果の `updated` は状態が変わった件数、`missingTweetIds` は指定アカウントで見つからなかった ID です。
フォルダへの追加・取り外しではアーカイブ済みのポストを飛ばします。許可のない変更には `WRITE_DISABLED` が返ります。

## 8. うまくいかないとき

- **「ホストが登録されていません」と出る**: Chrome がホストを見つけられません。前回と同じ OS ユーザーで手順 1 の `npx postshelf-mcp install` または `node postshelf-mcp.mjs install` を実行し、「つなぎ直す」を押します。
  - 登録後も同じ表示が出るときは、連携をオンのまま `chrome://extensions` で PostShelf を再読み込みします。「削除」は押さないでください。それでも変わらなければ、Chrome を完全に終了して起動し直します。
- **権限を許可したのに接続機能が使えない**: 連携はオンのまま、`chrome://extensions` で PostShelf を再読み込みします。「削除」は押さないでください。エラーが続くときは、Chrome を完全に終了して起動し直します。
- **接続を開始できない**: 「つなぎ直す」を押します。繰り返すときは連携をオンのまま PostShelf を再読み込みします。
- **ホストの応答を確認できない**: [ホストを更新](#ホストを更新するとき) し、PostShelf を再読み込みします。
- **「ポート 17322 は使用中です」と出る**: 同じ PC で別の Chrome プロファイルがすでにオンにしているか、他のアプリがそのポートを使っています。設定で別のポート番号に変更してください。
- **エージェントから接続できない**: PostShelf を入れた Chrome が起動していて、設定がオンになっているか確認してください。Chrome を閉じるとホストも自動で終了し、次に Chrome を開くと自動で起動します。
- **Chrome を再起動したあとに `stdio` モードが応答しなくなった**: `stdio` モードは接続先ホストの取り違えを防ぐため、最初の接続先確認時にホスト識別子へ固定されます。Chrome を再起動した場合は、AI エージェント側の MCP セッション (またはクライアント) も再起動・再接続してください。
- **トークンを変えたい**: 管理画面の「トークンを作り直す」を押します。古いトークンは即座に無効になります。
- **つながったり切れたりする**: ホストは `~/.postshelf-mcp/log.txt` (Windows は `%USERPROFILE%\.postshelf-mcp\log.txt`) に、起動・待ち受け・拡張との接続終了・終了コードをプロセス ID (pid) 付きで記録します。再起動の前後は pid で見分けられます。
  - **ログを共有する前に**、必要な行だけを抜き出し、トークンやポスト本文、接続先のアドレスなどを伏せてください。更新後も `log.txt` や `log.txt.old` に、旧版が記録したリクエストの URL や例外の詳細が残っていることがあります。
  - 「拡張との接続が終了」の理由が `stdin_end` なら、Chrome 側からの入力が終了しています。終了の行がない場合は、ホストがまだ動いているか、強制終了や書き込みの失敗などで記録が残らなかった可能性があります。
  - 終了シグナルを受けてから 5 秒たっても終了処理が終わらないと、ホストは「シグナルのあと期限内に終われないため終了」と記録して終了します。Windows で応答の書き込みが止まった場合や、どの OS でもログの同期書き込みが止まった場合は、その間タイマーが動きません。
  - 待ち受け直後に切断すると、拡張機能は 1 秒、2 秒、4 秒の間隔でつなぎ直します。3 回とも失敗したら「接続エラー」で止まります。管理画面やサイドパネルを開いても、同じサービスワーカーが動いている間は回数をリセットしません。サービスワーカーが再起動すると数え直します。手動で試すには「つなぎ直す」を押します。

## 9. アンインストール

1. PostShelf の設定で **AI エージェント連携を使う** をオフにします (`nativeMessaging` の権限も返還されます)
2. ターミナルで次を実行して、ホストの登録を削除します:

```bash
npx postshelf-mcp uninstall
```

単体ファイルで実行する場合は `node postshelf-mcp.mjs uninstall` を実行します。
