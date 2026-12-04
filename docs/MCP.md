# PostShelf AI エージェント連携 (MCP) ガイド

PostShelf に保存したブックマークとフォルダを、Claude Code・Codex・Antigravity・Muse などの AI エージェントから MCP (Model Context Protocol) 経由で直接読み取れるようにする、上級者向けの任意機能です。既定はオフです。

> [!NOTE]
> 接続した AI エージェントが、読み取ったポストやフォルダの情報を外部の AI サービスへ送ることがあります。PostShelf 自体は外部サーバーへデータを送信しませんが、連携するエージェントの扱いに注意してください。

## 1. できること・できないこと

- **読み取り**: アカウント一覧、フォルダ一覧、ポストの検索、1 件の詳細 (引用元を含む)、全データの書き出し (`postshelf://export`)
- **フォルダ分け (任意・既定オフ)**: フォルダの作成、保存済みポストのフォルダへの追加・取り外し
  - 管理画面の設定で「AI エージェントにフォルダ分けを許す」をオンにしたときだけ有効になります
- **できないこと**: ポストの削除、フォルダの削除・名前変更、アカウントの操作、X (x.com) へのアクセス

## 2. 動作条件

- **ブラウザ**: Google Chrome 130 以上 (Edge・Chromium は今後の対応予定)
- **Node.js**: バージョン 20 以上 (`node -v` で確認)
- **ネットワーク**: 接続できるのは同じ PC (`127.0.0.1`) と、設定で許可した場合の Tailscale (`100.64.0.0/10`、`fd7a:115c:a1e4::/48`) だけです。`0.0.0.0` では待ち受けません

## 3. セットアップ

### 手順 1: ホスト (`postshelf-mcp`) を登録する (初回のみ)

ターミナルで次のコマンドを 1 回だけ実行します。管理者権限は不要です。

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

## 4. メジャーな AI エージェントへの登録例

同じ PC 内で使う場合は **Streamable HTTP** (`Authorization: Bearer <認証トークン>`) または **`stdio` モード** (`npx -y postshelf-mcp stdio`) のどちらでも接続できます。別端末や Tailscale 越しに使う場合は Streamable HTTP を使います。

### Claude Code

Streamable HTTP で登録する場合 (管理画面に表示された URL と認証トークンを使います):

```bash
claude mcp add --transport http postshelf http://127.0.0.1:17322/mcp --header "Authorization: Bearer <認証トークン>"
```

同じ PC でトークン貼り付けを省きたい場合は、`stdio` モードでも登録できます:

```bash
claude mcp add postshelf -- npx -y postshelf-mcp stdio
```

### Codex

`~/.codex/config.toml` に Streamable HTTP サーバーとして追加します (トークンは環境変数 `POSTSHELF_MCP_TOKEN` に設定します):

```toml
[mcp_servers.postshelf]
url = "http://127.0.0.1:17322/mcp"
bearer_token_env_var = "POSTSHELF_MCP_TOKEN"
```

同じ PC で手軽に登録したい場合は、`codex mcp add` で `stdio` モードを使うこともできます:

```bash
codex mcp add postshelf -- npx -y postshelf-mcp stdio
```

### Antigravity

グローバル設定 `~/.gemini/config/mcp_config.json` に `stdio` サーバーとして追加します (ローカルのホストと自動で認証するため、トークンの転記は不要です):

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

設定後、Antigravity の画面からは **Additional Options (`...`) > MCP Servers** で `postshelf` の接続状態と公開ツールを確認できます。

### Muse

PC と Muse の両方が同じ Tailscale ネットワーク (tailnet) に参加している構成で、Streamable HTTP 経由で接続します。

1. PostShelf の設定で **Tailscale 経由の接続を許す** をオンにします
2. 管理画面に表示される Tailscale 側の接続先 URL (`http://100.x.y.z:17322/mcp`) と **認証トークン** を確認します
3. Muse の MCP 接続設定 (またはチャット上の設定指示) に、その URL とヘッダー `Authorization: Bearer <認証トークン>` を渡して登録します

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

## 5. AI エージェントへの頼み方 (カジュアルな指示の例)

登録が済めば、MCP のツール名やコマンドを覚える必要はありません。**普段の話し言葉でそのまま頼むだけ**で、エージェントが自動で PostShelf の検索・読み取り・フォルダ分けを呼び出します。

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

## 8. うまくいかないとき

- **「ホストが登録されていません」と出る**: 手順 1 の `npx postshelf-mcp install` (または `node postshelf-mcp.mjs install`) を実行してから、管理画面の「つなぎ直す」を押してください。
- **「ポート 17322 は使用中です」と出る**: 同じ PC で別の Chrome プロファイルがすでにオンにしているか、他のアプリがそのポートを使っています。設定で別のポート番号に変更してください。
- **エージェントから接続できない**: PostShelf を入れた Chrome が起動していて、設定がオンになっているか確認してください。Chrome を閉じるとホストも自動で終了し、次に Chrome を開くと自動で起動します。
- **Chrome を再起動したあとに `stdio` モードが応答しなくなった**: `stdio` モードは接続先ホストの取り違えを防ぐため、最初の接続先確認時にホスト識別子へ固定されます。Chrome を再起動した場合は、AI エージェント側の MCP セッション (またはクライアント) も再起動・再接続してください。
- **トークンを変えたい**: 管理画面の「トークンを作り直す」を押します。古いトークンは即座に無効になります。

## 9. アンインストール

1. PostShelf の設定で **AI エージェント連携を使う** をオフにします (`nativeMessaging` の権限も返還されます)
2. ターミナルで次を実行して、ホストの登録を削除します:

```bash
npx postshelf-mcp uninstall
```

単体ファイルで実行する場合は `node postshelf-mcp.mjs uninstall` を実行します。
