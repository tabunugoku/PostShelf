# PostShelf Server の常駐試作（Phase 1C）

## 対象と制約

信頼する利用者が、自分だけが書き込める永続ディスク上の保存先と、継続して使える Node.js を選ぶ。
管理者権限への昇格やシステム全体への登録は行わない。同一利用者による定義や実行ファイルの悪意ある改ざん、
複数の管理操作の同時実行は対象外。ログイン前の起動は保証しない。

| OS | 登録先 | 起動条件 |
|---|---|---|
| macOS | `~/Library/LaunchAgents/` の plist | GUI ログイン時に launchd が読み込む |
| Linux | `$XDG_CONFIG_HOME/systemd/user/`（既定は `~/.config/systemd/user/`） | systemd のユーザーマネージャーが default.target に到達したとき |
| Windows | タスク スケジューラのルート | 登録した本人のログオン時。対話トークンと制限付き権限を使用 |

Windows は 設計書（リポジトリの docs/POSTSHELF_SERVER.md） の Windows サービスに先立ち、管理者によるサービス登録や専用ラッパーを
必要としないタスクで試す。ログオフ中の常駐は検証できない。Windows PowerShell と ScheduledTasks が必要。
タスクの環境変数展開を避けるため、Windows では Node.js と保存先のパスに `%` を使えない。

## 操作

[初期化](SERVER_CLI.md)後、`node server/cli.mjs <操作> <保存先>` に、毎回同じ保存先を渡す。
各操作は失敗時に例外を返す。登録名は `com.tabunugoku.postshelf.server.<UUID>`。
保存先ごとに固有の名前を割り当てる。ポートは既定の 17323 を使うため、同じ端末で複数起動しない。

1. `install` で保存先の下に `runtime` を新規作成し、`server/` の CLI と実行用コード、`src/shared/` の共通処理をコピーする。
   `runtime/service.json` に OS、保存先、Node.js の絶対パスと UUID を記録する。
   OS には `"<Node.js>" "<保存先>/runtime/server/cli.mjs" serve "<保存先>"` を登録し、起動を要求する。
   npm キャッシュ、対話シェル、追加パッケージには依存しない。Node.js 自体はコピーしない。
2. `status` は OS の状態名（例 `running`、`active`、`Running`）を返す。
   登録記録がない場合は `not-installed`。接続の可否は別途確認する。
3. `stop` で現在の実行を止め、`start` で再開する。次回ログイン時の起動設定は残る。
4. `uninstall` で停止と登録解除を行い、`runtime` を同じ保存先の `runtime-<UUID>` に退避する。
   DB、画像、バックアップは残る。更新時は解除後に新しい配布物から同じ保存先へ登録する。
   Node.js の移動や削除は解除後に行う。

既存の `runtime` は上書きしない。導入が途中で失敗した場合は、記録の UUID と OS 側の登録先を照合する。
登録があればまず `uninstall` を試す。定義が変わっていたら所有者と起動引数を確認し、他の登録は変更しない。
登録が残っていないことを確認したら、残った `runtime` を別名に退避して再試行する。

<a id="service-tests"></a>

## 手動試験（Mac mini で一部確認、3 OS の全手順は未確認）

確認済みの範囲（リポジトリの docs/MANUAL_TEST.md）は beta.2 の Chrome 終了中の接続と beta.3 の同期など。各 OS のログイン前起動や障害復帰は個別に判定する。

- [ ] 架空のデータで手動起動を確認し、停止後に空白と日本語を含む保存先で登録する。
- [ ] 元の配布物を移動し、Chrome を閉じて再起動・ログインした後に読み書きできることを確かめる。
- [ ] ログイン前、ログオフ後、ネットワーク復帰後の挙動を OS ごとに記録する。
- [ ] 停止、再開、状態確認、解除、更新後の再登録を試し、DB・画像・バックアップと他の登録が残ることを確かめる。
