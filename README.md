# PostShelf

[![Latest release](https://img.shields.io/github/v/release/tabunugoku/PostShelf?style=flat-square&color=087fc4)](https://github.com/tabunugoku/PostShelf/releases/latest)
[![CI](https://img.shields.io/github/actions/workflow/status/tabunugoku/PostShelf/ci.yml?branch=main&style=flat-square&label=CI)](https://github.com/tabunugoku/PostShelf/actions/workflows/ci.yml)
[![MIT license](https://img.shields.io/badge/license-MIT-526675?style=flat-square)](LICENSE)

A Chrome extension (Manifest V3) that lets you sort your X (formerly Twitter) bookmarks into your own folders. It works with a free account. Your data stays on your computer.

**Website:** https://tabunugoku.github.io/PostShelf/ · **Download:** [Releases](https://github.com/tabunugoku/PostShelf/releases) · **License:** MIT

日本語の説明は、下の「日本語 (Japanese)」を開いてください。

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/readme/en-grid-dark.png">
  <img src="docs/readme/en-grid-light.png" alt="The PostShelf manager in grid view, with folders in the sidebar (sample data)" width="100%">
</picture>

## Features

- Sort saved posts into folders (one post can be in several folders)
- Rename folders, change their icons, and color them (any icon can have a color)
- Post view, list view and grid view; search, filters and sorting
- Side panel: save the post you have open with one tap
- Several X accounts: your data is kept separately for each account
- Import your existing bookmarks from x.com (only after you agree in a confirmation dialog)
- Full text of long posts, with collapse/expand and links inside the text
- Move your data to another browser in one backup file, with optional images and settings. JSON import and export are also available.
- Open the manager from the X sidebar (enable in Settings)
- Images and videos: view images in a large viewer; videos play on X (only the thumbnail is saved)
- Image cache (in Settings, **off by default**): also keep the images of saved posts, either inside the browser or in a folder you choose.
  - Turning it on adds one more destination: `pbs.twimg.com` (X's image server, the same place X itself loads images from). Chrome asks for permission when you turn it on (it is an optional permission, and it is not requested if you leave the cache off).
  - Downloaded images are stored only on your computer and are never sent to any server. A JSON export contains only image URLs, not the images.
- Follow the browser language or choose from 8 languages
- Data is stored in `chrome.storage.local` only. No data is sent out. No analytics. No tracking.
- Check for new versions (in Settings, **off by default**): when on, PostShelf asks GitHub for the latest version number when you open the manager or the side panel, at most once a day, and shows a link to the release page if a newer one exists. No data is sent, but GitHub sees the time of the check, your IP address, your browser type, and that the request comes from PostShelf. Updates are never installed automatically.
- **Archive** removes a post from every folder and keeps it in the Archive view. Press **E** while sorting or use the archive action on one or more posts. **Undo** restores the previous folders. Unarchiving later moves the post to Unsorted. This leaves your X bookmarks unchanged.
- AI agent integration via MCP (in Settings, **off by default**): lets Claude Code, Codex, Antigravity, Muse, and other MCP clients search your saved posts and optionally organize them into folders or archive them with separate permissions over a local Native Messaging host (`127.0.0.1`, or Tailscale only if you enable it). Requests `nativeMessaging` only when turned on. See [AI agent integration (MCP)](#ai-agent-integration-mcp).

## Screens

All screenshots use made-up accounts and posts.

| On x.com | Side panel | Popup |
|---|---|---|
| <img src="docs/readme/en-x-dark.png" alt="The folder popover next to a post on x.com" width="300"> | <img src="docs/readme/en-side-dark.png" alt="The side panel" width="190"> | <img src="docs/readme/en-popup-dark.png" alt="The popup from the toolbar icon" width="190"> |
| Press the PostShelf button next to a post and tick folders. A post can go in several folders | The same manager in a narrow panel next to the page | Counts, search and recent saves. Opens the manager or the side panel |

## How to use

1. Load PostShelf in Chrome (see [Install](#install)). A PostShelf button appears next to the bookmark button of each post on x.com.
2. Press it and tick the folders for the post. "Add folder" creates a new folder on the spot.
3. Open the manager from the toolbar icon. Pick a folder on the left, and switch between "Posts", "List" and "Grid view" at the top right. To move many posts at once, use "Select" and then "Change folders".
4. To bring in bookmarks you already have on X, open "Bookmarks" on x.com and use the import guide (see [Importing bookmarks automatically](#importing-bookmarks-automatically-note-on-xs-terms)). Imported posts go to "Unsorted", and "Sort Unsorted" in the popup helps you file them.

## Install

PostShelf is not distributed on the Chrome Web Store. Download the zip from [Releases](https://github.com/tabunugoku/PostShelf/releases), unzip it, and load the folder with "Developer mode" in Chrome (Chrome 130 or later). To update, **do not remove the extension**: overwrite the same folder and press "Reload", and your saved data is kept. For the steps, see **[docs/INSTALL.en.md](docs/INSTALL.en.md)** ([日本語](docs/INSTALL.md)).

## AI agent integration (MCP)

You can connect MCP-compatible AI agents to your local PostShelf library to search, summarize, and organize your bookmarks. This feature is **off by default** and requires Node.js 20+. Connected agents may send data they read to external AI services.

1. Register the Native Messaging host once in your terminal (or let your local agent run it for you):
   ```bash
   npx postshelf-mcp install
   ```
2. Open PostShelf **Settings → AI agent integration (MCP)** and turn on **Enable AI agent integration** (Chrome will ask for the optional `nativeMessaging` permission).
3. **Ask your AI agent in plain prose** to add the MCP connection—just paste one of the casual prompts below into chat (no manual config editing needed):

- **Claude Code**
  > *"Set up the PostShelf Chrome extension's MCP server (`postshelf`) in Claude Code using `npx -y postshelf-mcp stdio`. If the host isn't registered yet, run `npx postshelf-mcp install` first, then verify the connection with `list_accounts`."*
- **Codex**
  > *"Add the PostShelf MCP server (`postshelf`) to Codex using `npx -y postshelf-mcp stdio` (via `codex mcp add` or `~/.codex/config.toml`). Run `npx postshelf-mcp install` first if needed, and check that it connects."*
- **Antigravity**
  > *"Configure the PostShelf MCP server (`postshelf`) in `~/.gemini/config/mcp_config.json` with `command: "npx"` and `args: ["-y", "postshelf-mcp", "stdio"]`. Run `npx postshelf-mcp install` first if needed so it's ready to use."*
- **Muse** *(enable **Allow connections over Tailscale** in PostShelf Settings first, with both your PC and Muse on the same tailnet)*
  > *"Connect to my PostShelf MCP server running on my PC over Tailscale. Use Streamable HTTP at `http://100.x.y.z:17322/mcp` with header `Authorization: Bearer <TOKEN>`, and test reading it with `list_accounts` or `list_folders`."*

Local `stdio` setups (Claude Code, Codex, Antigravity) authenticate automatically on your PC without pasting a token into chat. For manual config snippets (`claude mcp add`, `config.toml`, `mcp_config.json`), Tailscale ACL notes, multi-profile usage, and everyday prompt examples, see **[docs/MCP.md](docs/MCP.md)** (Japanese).

## Development

```
npm install
npm run build        # outputs to dist/
npm test
npm run typecheck
```

Open `chrome://extensions`, turn on Developer mode, choose "Load unpacked" and select `dist/`.

### Load a build from CI (no Node.js needed)

GitHub Actions builds every push and pull request and saves `dist/` as a zip.

1. Open the **Actions** tab of this repository and open the CI run of the commit you want.
2. Download `postshelf-dist` from **Artifacts** at the bottom and unzip it (it contains `postshelf-dist.zip`; unzip that too, and you get `manifest.json`).
3. Open `chrome://extensions`, turn on Developer mode, choose "Load unpacked" and select the unzipped folder.

No artifact is produced when tests or the type check fail. Artifacts are kept for GitHub's default period (90 days).

### Layout

- `src/shared`: models / storage (the only place that touches `chrome.storage`) / selectors (X DOM selectors) / strings (UI text)
- `src/content`: the post buttons and popover, snapshot extraction, collecting from the bookmarks page
- `src/manager`, `src/popup`: Preact UI
- [Keyline Icons](https://keylineicons.com/) and the GitHub mark from [Octicons](https://github.com/primer/octicons) are bundled locally

### Keeping up with changes on X

All DOM selectors live in `src/shared/selectors.ts`. If a change on X breaks them, fix that file only. PostShelf does not use X's private API. Automatic scrolling is limited to the bookmark import that you start by agreeing in a confirmation dialog (see "Importing bookmarks automatically" below).

For frequently asked questions (importing bookmarks saved on your phone, moving to another computer, and so on), see [docs/FAQ.md](docs/FAQ.md) (Japanese). The manual test checklist is [docs/MANUAL_TEST.md](docs/MANUAL_TEST.md), and the plan is [docs/PLAN.md](docs/PLAN.md) (both in Japanese).

## Full text of long posts (note on X's terms)

X collapses long posts behind "Show more". If a post was saved while collapsed, its full text is missing, so **when you save it, PostShelf opens that post's page in a background tab, reads the full text, and closes the tab** (the tab you are looking at is left alone). By default it uses one background tab and waits 4 to 8 seconds between posts (choosing "Standard" in Settings shortens this to 2 to 5 seconds and allows 1 to 3 tabs at once), and it stops if X shows a limit or a warning. If you turn off "Fetch the full text of long posts" in Settings, only the collapsed text is saved. Nothing is sent outside, and X's private API is not used. Even so, this behavior may be regarded as "automated access" under X's terms (this is not legal advice, and the author cannot take responsibility). See [docs/FAQ.md](docs/FAQ.md) for details.

## Importing bookmarks automatically (note on X's terms)

PostShelf can import your bookmarks from x.com ("History" → "Bookmarks") by scrolling the page automatically. **It runs only after you agree in the confirmation screen and press "Start"** (it never starts right after installation, right after switching accounts, or just because you opened the page). The speed is kept low, you can pause or stop at any time, and it stops by itself if X shows a limit or an error. Nothing is sent outside, and X's private API is not used. If you turn off "Use automatic import" in Settings, neither the guide nor the start button is shown.

However, automatic scrolling may be regarded as "automated access", which X's terms prohibit. **If your account is restricted or anything else happens, the author cannot take responsibility.** Use it at your own risk and only on your own account. See [docs/FAQ.md](docs/FAQ.md) for details.

## Caution

PostShelf relies on X's DOM, so fixture tests cannot detect differences from the real X. Check on a real browser before relying on it.

## License and disclaimer

- Licensed under the MIT License ([LICENSE](LICENSE)). The license covers only PostShelf's code. It does not cover X's content or trademarks such as X's name and logo. For bundled third-party parts, see [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
- PostShelf is an unofficial extension and is not affiliated with X.
- You are responsible for following X's terms of service.
- The author gives no warranty of any kind and takes no responsibility for account suspension or restriction, data loss, or anything else.

<details>
<summary>日本語 (Japanese)</summary>

x.com (旧 Twitter) のブックマークを、無料アカウントでも独自フォルダに分類できる Chrome 拡張 (Manifest V3)。データはパソコンの中だけに保存します。

**紹介サイト:** https://tabunugoku.github.io/PostShelf/ · **ダウンロード:** [Releases](https://github.com/tabunugoku/PostShelf/releases) · **ライセンス:** MIT

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/readme/ja-grid-dark.png">
  <img src="docs/readme/ja-grid-light.png" alt="グリッド表示の管理画面と、左のフォルダの一覧 (架空のデータ)" width="100%">
</picture>

## 機能

- ブックマーク先をフォルダ分け (1 ポストを複数フォルダに入れられる)
- フォルダの名前変更・アイコン変更・色分け (どのアイコンでも色を選べる)
- 「ポスト表示」「リスト表示」「グリッド表示」の切替、検索、絞り込み、並べ替え
- サイドパネル: いま開いているポストを 1 タップで保存
- 複数の X アカウント: データはアカウントごとに分けて保存
- x.com の既存のブックマークの取り込み (確認の画面で同意したときだけ)
- 長いポストの全文の取得、たたむ・広げる、本文中のリンク
- 画像や設定を含めて別のブラウザに移せる[一括バックアップと復元](docs/BACKUP.md)。従来の JSON にも対応
- X のサイドバーから管理画面を開く機能（設定で有効化）
- 画像・動画: ポストの画像を大きく表示できます。動画は X で再生します (サムネイルだけ保存)
- 画像のキャッシュ (設定、**初期値はオフ**): 保存したポストの画像を、ブラウザの中か、自分で選んだフォルダにも残せます。
  - オンにすると、通信先に `pbs.twimg.com` (X の画像サーバー。X が自分で画像を読み込んでいる場所と同じ) が加わります。Chrome がオンにするときに許可を求めます (任意の権限。オフのままなら求めません)
  - 取得した画像は、この PC の中にだけ置きます。外部のサーバーへは送りません。JSON のエクスポートに画像は入りません (URL のみ)
- 表示言語はブラウザに合わせるか、8 言語から選択
- データは `chrome.storage.local` のみ。外部送信・解析・トラッキングなし
- 新しいバージョンを確かめる (設定、**初期値はオフ**): オンにすると、管理画面とサイドパネルを開いたときに 1 日 1 回まで、GitHub に最新のバージョン番号を問い合わせ、新しいバージョンがあればリリースのページへのリンクを出します。送るデータはありませんが、GitHub には、確かめた時刻・IP アドレス・ブラウザの種類と、PostShelf からの問い合わせであることが伝わります。更新は自動では行いません
- AI エージェント連携 (MCP、設定、**初期値はオフ**): Claude Code・Codex・Antigravity・Muse などの AI エージェントから、保存したポストの検索や任意のフォルダ分けを行えます (`127.0.0.1`、設定時のみ Tailscale で待ち受け)。オンにしたときだけ任意の権限 `nativeMessaging` を求めます。詳しくは「[AI エージェント連携 (MCP)](#ai-エージェント連携-mcp)」を参照してください

## 画面

スクリーンショットのアカウントとポストは、すべて架空のものです。

| x.com の上 | サイドパネル | ポップアップ |
|---|---|---|
| <img src="docs/readme/ja-x-dark.png" alt="x.com のポストの横のフォルダ選択のポップオーバー" width="300"> | <img src="docs/readme/ja-side-dark.png" alt="サイドパネル" width="190"> | <img src="docs/readme/ja-popup-dark.png" alt="ツールバーのアイコンから開くポップアップ" width="190"> |
| ポストの横の PostShelf のボタンを押し、フォルダにチェックを入れる。1 つのポストを複数のフォルダに入れられる | 管理画面と同じものを、ページの横の細い枠で開く | 件数・検索・最近の保存。管理画面とサイドパネルを開ける |

## 使い方

1. Chrome に PostShelf を読み込みます (「[インストール](#インストール)」を参照)。x.com の各ポストのブックマークボタンの横に、PostShelf のボタンが出ます。
2. ボタンを押して、ポストを入れるフォルダにチェックを入れます。「フォルダを追加」で、その場で新しいフォルダを作れます。
3. ツールバーのアイコンから管理画面を開きます。左でフォルダを選び、右上で「ポスト表示」「リスト表示」「グリッド表示」を切り替えます。多くのポストをまとめて移すときは、「選択」から「フォルダを変更」を使います。
4. X に保存済みのブックマークを取り込むときは、x.com の「ブックマーク」を開き、取り込みの案内から始めます (「[ブックマークの自動取り込み](#ブックマークの自動取り込み-規約上の注意)」を参照)。取り込んだポストは「未分類」に入り、ポップアップの「未分類を仕分ける」から振り分けられます。

## インストール

Chrome Web Store では配布していません。[Releases](https://github.com/tabunugoku/PostShelf/releases) から zip をダウンロードして展開し、Chrome の「デベロッパーモード」でそのフォルダを読み込みます (Chrome 130 以降)。更新するとき、**拡張機能を削除せず**、同じフォルダに上書きして「再読み込み」を押すと、保存したデータが残ります。手順は **[docs/INSTALL.md](docs/INSTALL.md)** ([English](docs/INSTALL.en.md)) を見てください。

## AI エージェント連携 (MCP)

保存したブックマークやフォルダを MCP 対応の AI エージェントへつなぎ、検索・要約・整理を任せられる任意機能です (**初期値はオフ**、Node.js 20 以上が必要)。接続したエージェントが読み取ったデータを外部の AI サービスへ送ることがあります。

1. ターミナルで初回だけホストを登録します (ローカルのエージェントに頼んで実行してもらうこともできます):
   ```bash
   npx postshelf-mcp install
   ```
2. PostShelf の管理画面 → **設定** → **AI エージェント連携 (MCP)** で **AI エージェント連携を使う** をオンにします (Chrome が任意の権限 `nativeMessaging` を求めます)。
3. **AI エージェントのチャット欄に下のカジュアルな散文をそのまま貼って頼むだけ**で、初回の MCP 連携を追加できます (設定ファイルの手編集は不要です):

- **Claude Code**
  > 「PostShelf という Chrome 拡張の MCP サーバー (`postshelf`) を使えるようにしたいです。`npx -y postshelf-mcp stdio` を stdio の MCP サーバーとして Claude Code に登録してください。ホストが未登録なら先に `npx postshelf-mcp install` も実行して、終わったら `list_accounts` で接続確認までお願いします。」
- **Codex**
  > 「PostShelf の MCP サーバー (`postshelf`) を Codex で使えるように設定してください。`npx -y postshelf-mcp stdio` を MCP サーバーとして登録して (`codex mcp add` か `~/.codex/config.toml`)、ホストがまだなら `npx postshelf-mcp install` も済ませて、接続できるか確認までお願いします。」
- **Antigravity**
  > 「PostShelf の MCP サーバー (`postshelf`) を Antigravity で使えるようにしたいです。`~/.gemini/config/mcp_config.json` に `command: "npx"`、`args: ["-y", "postshelf-mcp", "stdio"]` で追加してください。ホストが未登録なら先に `npx postshelf-mcp install` も実行して、使える状態にしておいて。」
- **Muse** *(先に PC と Muse を同じ Tailscale ネットワークへつなぎ、PostShelf 設定で **Tailscale 経由の接続を許す** をオンにします)*
  > 「私の PC で動かしている PostShelf の MCP サーバーにつないでください。同じ Tailscale ネットワーク上にあって、URL は `http://100.x.y.z:17322/mcp`、方式は Streamable HTTP、認証ヘッダーは `Authorization: Bearer <認証トークン>` です。つながったら `list_accounts` か `list_folders` でちゃんと読めるか確認してみて。」

同じ PC 内のエージェント (Claude Code・Codex・Antigravity) は `stdio` で頼むと自動で認証されるため、チャット履歴にトークンを貼らずに設定できます。手動コマンド・設定ファイル例・Tailscale での注意点・つないだあとの頼み方は **[docs/MCP.md](docs/MCP.md)** を参照してください。

## 開発 (開発版の使い方)

```
npm install
npm run build        # dist/ に出力
npm test
npm run typecheck
```

`chrome://extensions` → デベロッパーモード → 「パッケージ化されていない拡張機能を読み込む」で `dist/` を選択。

### CI の成果物から読み込む (Node.js 不要)

GitHub Actions が push / PR ごとにビルドし、`dist/` を zip にして保存します。

1. リポジトリの **Actions** タブで、対象コミットの CI 実行を開く
2. 下部の **Artifacts** から `postshelf-dist` をダウンロードして展開 (中に `postshelf-dist.zip`、さらに展開すると `manifest.json` がある)
3. `chrome://extensions` → デベロッパーモードをオン → 「パッケージ化されていない拡張機能を読み込む」で、展開したフォルダを選択

テスト・型チェックが失敗した実行では成果物は作られません。成果物の保存期間は GitHub の既定 (90 日) です。

### 構成

- `src/shared`: models / storage (chrome.storage はここだけ) / selectors (X の DOM セレクタ) / strings (UI 文言)
- `src/content`: ポストのボタンとポップオーバー、スナップショット抽出、ブックマーク画面の収集
- `src/manager`, `src/popup`: Preact UI
- [Keyline Icons](https://keylineicons.com/) と [Octicons](https://github.com/primer/octicons) の GitHub マークをローカル同梱

### X の仕様変更への備え

DOM セレクタは `src/shared/selectors.ts` に集約。X の仕様変更で合わなくなったら、そこだけ直す。X の非公開 API は使わない。自動スクロールは、ユーザーが確認ダイアログで同意して始めたブックマークの自動取り込みに限る (下の「ブックマークの自動取り込み」を参照)。

よくある質問 (スマホのブックマークの取り込み、別端末への移行など) は [docs/FAQ.md](docs/FAQ.md)。実機確認項目は [docs/MANUAL_TEST.md](docs/MANUAL_TEST.md)、計画は [docs/PLAN.md](docs/PLAN.md)。

## 長いポストの全文の取得 (規約上の注意)

X は、長いポストを「さらに表示」でたたみます。たたまれた状態で保存すると、全文が取れないので、**保存した時点で、そのポストのページを、裏のタブで開いて全文を読み、閉じます** (いま見ているタブは、そのままです)。既定では裏のタブを 1 つだけ使い、1 件ごとに 4〜8 秒の間隔をあけます (設定で「標準」にすると、間隔は 2〜5 秒、同時に開くタブは 1〜3 個になります)。X が制限や警告を出したら止まります。設定の「長いポストの全文を取得する」をオフにすると、たたまれた分だけを保存します。外部への送信や X の非公開 API の利用はありません。この動作も、X の規約上の「自動化されたアクセス」とみなされる可能性があります (法的な助言ではありません。作者は責任を負えません)。詳しくは [docs/FAQ.md](docs/FAQ.md)。

## ブックマークの自動取り込み (規約上の注意)

x.com の「履歴」→「ブックマーク」を、画面の自動スクロールで取り込む機能があります。**確認の画面で同意して「始める」を押したときだけ動きます** (インストール直後・アカウント切替直後・ページを開いただけでは始まりません)。速度を抑え、いつでも一時停止・停止でき、X が制限やエラーを出したら自動で止まります。外部への送信や X の非公開 API の利用はありません。設定の「自動取り込みを使う」をオフにすると、案内も開始のボタンも出ません。

ただし、自動スクロールは、X の規約が禁じる「自動化されたアクセス」とみなされる可能性があります。**アカウントの制限などが起きても、作者は責任を負えません。** 自分の判断で、自分のアカウントに対してだけ使ってください。詳しくは [docs/FAQ.md](docs/FAQ.md)。

## 注意

X の DOM を前提にしているため、fixture テストでは、実際の X との差異を検出できません。公開前に実機確認が必要です。

## ライセンスと免責

- ライセンスは MIT です ([LICENSE](LICENSE))。対象は PostShelf のコードだけで、X のコンテンツや X の名称・ロゴなどの商標は含みません。同梱の第三者の部品は [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md) を参照してください。
- PostShelf は非公式の拡張機能で、X との提携はありません。
- X の利用規約を守る責任は、利用者にあります。
- 作者は、いかなる保証もしません。アカウントの停止や制限、データの消失などについて、責任を負いません。

</details>
