# v87　MCP の接続エラーの案内（2026-12-12 承認・反映済み）

接続に失敗したとき、原因に応じて次の文を既存の `mcpStatusError` の詳細に入れる。日本語では先頭に「接続エラー: 」が付く。新しいキーにプレースホルダーはない。Chrome がホストを検出できなかったときは、従来の `mcpStatusNotInstalled` とセットアップ手順を表示する。

## mcpStatusApiUnavailable

権限はあるが、拡張機能から Chrome の接続 API を呼び出せないとき。再読み込みは利用者が行う。

| 言語 | 表示する文 |
| --- | --- |
| ja | ホストに接続する機能が使えません。連携をオンにしたまま、chrome://extensions で PostShelf を再読み込みしてください。 |
| en | The host connection feature is unavailable. Leave integration on and reload PostShelf at chrome://extensions. |
| zh_CN | 无法使用主机连接功能。请保持集成开启，在 chrome://extensions 中重新加载 PostShelf。 |
| zh_TW | 無法使用主機連線功能。請保持整合功能開啟，並在 chrome://extensions 重新載入 PostShelf。 |
| ko | 호스트 연결 기능을 사용할 수 없습니다. 연동을 켜 둔 채 chrome://extensions에서 PostShelf를 새로고침하세요. |
| es | La función de conexión al host no está disponible. Deja la integración activada y vuelve a cargar PostShelf en chrome://extensions. |
| pt_BR | O recurso de conexão com o host está indisponível. Mantenha a integração ativada e recarregue o PostShelf em chrome://extensions. |
| fr | La fonction de connexion à l’hôte est indisponible. Laissez l’intégration activée et rechargez PostShelf dans chrome://extensions. |

## mcpStatusConnectFailed

Chrome の接続 API の呼び出しで例外が発生したとき。

| 言語 | 表示する文 |
| --- | --- |
| ja | ホストへの接続を開始できませんでした。「つなぎ直す」を押してください。 |
| en | Could not start a connection to the host. Select “Reconnect”. |
| zh_CN | 无法发起与主机的连接。请点击“重新连接”。 |
| zh_TW | 無法開始連線至主機。請按一下「重新連線」。 |
| ko | 호스트 연결을 시작할 수 없습니다. ‘다시 연결’을 누르세요. |
| es | No se pudo iniciar la conexión con el host. Pulsa «Reconectar». |
| pt_BR | Não foi possível iniciar a conexão com o host. Selecione “Reconectar”. |
| fr | Impossible d’établir la connexion à l’hôte. Cliquez sur « Reconnecter ». |

## mcpStatusIncompatible

ホストからの応答がこのプロファイル用と確認できないとき。

| 言語 | 表示する文 |
| --- | --- |
| ja | ホストの応答を確認できませんでした。ホストを最新版に更新してから、PostShelf を再読み込みしてください。 |
| en | Could not verify the host’s response. Update the host to the latest version, then reload PostShelf. |
| zh_CN | 无法验证主机的响应。请将主机更新到最新版本，然后重新加载 PostShelf。 |
| zh_TW | 無法驗證主機的回應。請將主機更新至最新版本，再重新載入 PostShelf。 |
| ko | 호스트 응답을 확인할 수 없습니다. 호스트를 최신 버전으로 업데이트한 후 PostShelf를 새로고침하세요. |
| es | No se pudo verificar la respuesta del host. Actualiza el host a la última versión y vuelve a cargar PostShelf. |
| pt_BR | Não foi possível verificar a resposta do host. Atualize o host para a versão mais recente e recarregue o PostShelf. |
| fr | Impossible de vérifier la réponse de l’hôte. Installez la dernière version de l’hôte, puis rechargez PostShelf. |
