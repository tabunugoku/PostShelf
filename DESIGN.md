# PostShelf の紹介サイト

## 入口

紹介動画の最後の言葉「保存した、その先へ。」「Beyond the Bookmark.」を大見出しにする。動画冒頭の夕焼けの写真を最初の選択対象にする。最初の操作はインストール前にできる仕分け体験。

## 動きと操作

- スクロールすると余白に散らばった6件のポストが、管理画面を模したグリッドに並ぶ。上下どちらへ動かしても、選択状態とフォルダの中身を保つ。
- ポストの出発点は画面に対する割合、到着点は各カードの実際のレイアウトから決める。広い画面では3列、スマートフォンでは2列。スクロール時の位置の更新は描画フレームごとにまとめる。
- 「仕分けを試す」はグリッドへの近道。動きを減らす設定の場合は見出しと操作画面を縦に並べる。
- サンプルは架空とし、仕分けの操作はページ内だけで完結させる。X へのアクセスは不要。動画と字幕は再生時に選択中の言語の分だけ取得する。

- 検索は選んだフォルダ内に絞る。アーカイブしたポストは専用の一覧だけに表示し、解除すると未分類に戻す。
- 保存や取り込みの説明には本体に合わせた静止画面を添える。拡張機能と MCP のセットアップは別々に案内する。

## 見た目

本体と同じく、白と薄いグレーの面を細い境界線で区切る。ダークモードでも単色の面を使い、選択状態や操作の目印に青を使う。フォルダは地図、カメラ、ハートの絵柄と名前でも区別する。英字は Instrument Sans、日本語の大見出しは Noto Sans JP。大見出しの字形だけを収録しているので、見出し変更時はフォントの収録範囲も確認する。

## 素材

- 日英の動画、字幕、夕焼け、湖、桟橋、星空、ロゴは PostShelf の配布素材。
- [街の灯り](https://images.unsplash.com/photo-1540959733332-eab4deabeeaf) と [珈琲豆](https://images.unsplash.com/photo-1447933601403-0c6688de566e) は [Unsplash License](https://unsplash.com/license) に基づき同梱。
- フォントの OFL、Keyline Icons と GitHub Octicons の MIT ライセンスは site/assets に同梱。

## 開発用スキル

プロジェクトの `.agents/skills/` に以下のディレクトリを置く。スキル本体は公開サイトや拡張の配布ファイルには含めない。

- [Impeccable](https://github.com/pbakaus/impeccable/tree/e27f603ee6259fd7a7bc1429b9006a1bb3f16bca/.agents/skills/impeccable) を `impeccable/` に置く。設計と画面の品質確認に使う。
- [UI/UX Pro Max](https://github.com/nextlevelbuilder/ui-ux-pro-max-skill/tree/b8120d26abb98dd435d8fdc47f780e44475b357b/.claude/skills/ui-ux-pro-max) を `ui-ux-pro-max/` に置く。スクロール演出、操作性、画面サイズ別の設計を調べる。
