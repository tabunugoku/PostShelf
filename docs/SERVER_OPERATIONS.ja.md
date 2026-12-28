# PostShelf Server の運用（試験用）

同じ版の Server と拡張、Node.js 24 以上、専用の Chrome プロファイルと架空データを使う。
展開した Server のルートで実行する。DIR は本人専用の保存先の絶対パス、DB はその中の library.sqlite の絶対パス。
空白を含むパスは引用符で囲む。POSIX は 0700、Windows は本人だけがアクセスできるフォルダにする。
既存の保存先には init を繰り返さない。英語の手順は node server/cli.mjs help en で開く。

## 接続と登録

1. 同じ PC なら次の順で起動する。接続先は http://127.0.0.1:17323 。
   別の PC からは所有者が Tailscale Serve でこのループバックに転送し、init の末尾に
   17323 https://sample.example.ts.net を加える。例のホスト名を実際の Serve 名に替える。
   同じ HTTPS の接続先を Chrome で選ぶ。遠隔 IP 直結や公開転送は使わない。

```sh
node server/cli.mjs init DIR
node server/cli.mjs install DIR
node server/cli.mjs status DIR
node server/cli.mjs diagnose DIR
```

2. 拡張の設定で接続先を開き、ブラウザ内保存を一時停止して設定を開き直す。
   既存データがあれば docs/SERVER_MIGRATION.md の移行照合を先に行う。保存先を上書きしない。
   accounts で本人の固定 ID を確認する。新規だけ register を実行し、sample_a は確認したハンドルに替える。

```sh
node server/db.mjs accounts DB
node server/db.mjs register DB sample_a --confirm
```

3. 所有者の対話端末で ID を固定 ID、ORIGIN を設定画面の chrome-extension:// で始まる値に替える。
   例は 1 日の閲覧・保存・分類。閲覧だけなら read を指定する。

```sh
node server/cli.mjs issue DIR sample_pc browser ID read,save,classify ORIGIN 1 --confirm
```

   5 分以内に端末名 sample_pc、固定 ID、code の値を入力する。選んだホストだけを許可し、件数・世代を照合して確定する。
   X のタブを再読み込みし、管理画面で同期を確認する。コード、トークン、端末一覧は公開しない。

## 失効・再登録と診断

```sh
node server/cli.mjs devices DIR
node server/cli.mjs revoke DIR DEVICE_ID --confirm
```

DEVICE_ID は登録の ID。端末紛失時はすぐ失効させる。期限切れ・失効後は端末コピーを消さず、
未送信と競合を控え、設定で古い登録だけを解除する。同じ固定 ID で新しいコードを発行し再登録する。
同期して未送信と競合を解消する。401 は登録と X の本人、403 は許可した操作、409 は版・世代と競合を確認する。

diagnose は通信せず設定、DB、OS の登録状態、日次退避の警告を調べる。configuration は local または serve、
database は ok、常駐時の service は running が目安。停止中なら start DIR、未導入なら install DIR を使う。
unknown や unavailable は OS の定義・権限、保存先と空き容量を調べる。backupWarning が true なら
node server/cli.mjs backup-status DIR を所有者だけで確認する。診断だけでは疎通や退避の成功は保証されない。
接続できない場合は両側の版、接続先、Chrome のホスト許可、Serve の転送先を照合する。
version は実行した CLI の版。runtimeMatches が false なら常駐用のコピーを更新する。未導入なら null。
Windows の running は監視側の状態で、再試行中でも表示される。復帰しなければ stop DIR で停止し、
node server/cli.mjs serve DIR を端末から実行して起動エラーを確認する。Ctrl+C で止めてから start DIR に戻す。

## 更新・別の PC への復旧・撤去

全端末の操作、取り込み、MCP を止め、未送信・競合を解消する。未確認の端末があれば中断する。
BACKUPS と DEST は保存先の外に用意した本人専用の別フォルダ。
退避は暗号化されない。日次分も含め、完了した世代のフォルダ全体をアクセス制限した別 PC か外部媒体にも保管する。
同じディスクだけに保管すると故障時に復旧できない。

```sh
node server/cli.mjs stop DIR
node server/db.mjs backup DB BACKUPS --report
```

画像数と未収録数を確認する。missing が null なら画像索引なし。予想と違えば中断する。
更新は旧版で uninstall DIR を実行し、新しい配布物で診断する。migration-required の場合だけ
node server/db.mjs migrate DB BACKUPS を実行する。install DIR で再登録し、拡張も更新する。

更新に失敗したら新版を停止し、更新前の退避を対応する旧版で別の保存先に復元する。新 DB を旧版で直接開かない。
元の PC が起動しなければ旧ホストのネットワーク接続・自動起動を遮断し、利用できる直近の完了した退避を選ぶ。
退避後の変更は含まれない。未送信や競合は古いコピーに残し、自動で引き継がない。旧 PC を再接続する前に
オフラインで旧常駐登録を解除する。端末の未送信と退避後の変更は、別途内容を照合するまで再送しない。

通常の復旧は元の常駐登録を解除し、退避した snapshot.sqlite を含むフォルダ全体を安全に別の PC に移す。
そのフォルダの絶対パスを SNAPSHOT に指定する。退避は暗号化されない。

```sh
node server/db.mjs restore SNAPSHOT DEST
```

表示された library.sqlite の親を新しい DIR として init と install を行う。復元で世代が変わる。
遠隔接続なら旧 PC の専用転送を解除し、新 PC で Serve を設定する。init DIR の末尾に 17323 と新しい HTTPS URL を渡す。
接続先が変わると以前のプロファイルでは登録できない。各端末で空の専用プロファイルを作り、新しい URL に登録する。
同じ接続先でも旧世代の未送信と競合を確認して控え、旧登録をすべて解除してから復元先に合流する。
accounts で固定 ID を照合し、全端末と必要な MCP を再登録する。件数、画像、同期を確認し、日次退避を再設定する。
旧コピーへの単純な上書きは避ける。ブラウザ内保存へ戻す場合は docs/SERVER_MIGRATION.md の rollback 手順を使う。

```sh
node server/cli.mjs uninstall DIR
```

撤去時は先に各登録を失効させ、拡張で登録を解除する。uninstall 後は status が not-installed になる。
DB、画像、退避、旧 runtime、端末コピーは残る。復旧を確かめてから所有者が個別に管理する。
専用の Serve 転送も解除する。他のアプリの転送設定は残す。
