# v86 の文言の提案: AI エージェント連携 (MCP)

設定の「データ」のグループの下に、上級者向けの任意機能「AI エージェント連携 (MCP)」の欄を置く。既定はオフ。オンにするときに任意の権限 `nativeMessaging` を求め、オフにするときに返還する。

- 新しいキーは 31 件 (すべて `mcp` 接頭辞)。
- プレースホルダーは以下の 2 件だけ:
  - `mcpStatusPortInUse`: `$PORT$` (`content: "$1"`, `example: "17322"`)
  - `mcpStatusError`: `$DETAIL$` (`content: "$1"`, `example: "Connection closed"`)
- メインの説明 (`mcpEnableDesc`) には、接続した AI エージェントがデータを外部の AI サービスへ送ることがある旨を必ず入れる。
- 「新しいタブで開きます」の言い方は、各言語の既存の `updateAvailableLinkAria` にそろえる。
- 「MCP」「Tailscale」「Chrome」「PostShelf」「127.0.0.1」「0.0.0.0」「17322」「nativeMessaging」などの固有名詞・技術名はそのまま使う。

採用するなら、利用者の承認のあと (T6) にこの表の文言を 8 言語の `_locales` に足す。直したい文言があれば、そのキーを指定してください。

## ja / en

| キー | ja | en |
|---|---|---|
| mcpSection | AI エージェント連携 (MCP) | AI agent integration (MCP) |
| mcpEnable | AI エージェント連携を使う | Enable AI agent integration |
| mcpEnableDesc | 上級者向けの任意機能です。オンにすると、この PC のローカルホスト (127.0.0.1) で MCP サーバーを起動し、AI エージェントから保存済みのポストやフォルダを読み取れるようにします。接続したエージェントが、読み取ったデータを外部の AI サービスへ送ることがあります。 | Optional feature for advanced users. When enabled, PostShelf starts a local MCP server on 127.0.0.1 so AI agents can read your saved posts and folders. Connected agents may send the data they read to external AI services. |
| mcpPermNote | オンにするとき、Chrome が PC 上のホストと通信するための権限 (nativeMessaging) の許可を求めます。オフにすると、この許可は外れます。 | When you turn this on, Chrome asks for permission (nativeMessaging) to communicate with the host on your computer. Turning it off removes this permission. |
| mcpPermDenied | ホストとの通信が許可されなかったため、オンにできませんでした。もう一度オンにして許可してください。 | Could not enable because permission to communicate with the host was denied. Turn it on again and allow the permission. |
| mcpAllowWrite | AI エージェントにフォルダ分けを許す | Allow AI agents to organize folders |
| mcpAllowWriteDesc | オンにすると、エージェントが新しいフォルダの作成と、保存済みポストのフォルダへの出し入れを行えます。削除・名前変更・アカウントの操作は行いません。 | When enabled, agents can create folders and add or remove saved posts from folders. They cannot delete items, rename folders, or manage accounts. |
| mcpPortLabel | ポート番号 | Port |
| mcpPortNote | 既定は 17322 です。変えるとホストへつなぎ直します。 | Default is 17322. Changing this reconnects the host. |
| mcpTailscale | Tailscale 経由の接続を許す | Allow connections over Tailscale |
| mcpTailscaleDesc | オンにすると、127.0.0.1 に加えて、この PC の Tailscale の IP でも待ち受けます。0.0.0.0 では待ち受けません。 | When enabled, the host also listens on this computer’s Tailscale IP in addition to 127.0.0.1. It never binds to 0.0.0.0. |
| mcpStatusLabel | 接続の状態 | Connection status |
| mcpStatusConnecting | 接続しています… | Connecting… |
| mcpStatusConnected | つながっています | Connected |
| mcpStatusDisconnected | 停止中 | Stopped |
| mcpStatusNotInstalled | ホストが登録されていません | Host is not registered |
| mcpStatusPortInUse | ポート $PORT$ は他のアプリまたは別の Chrome プロファイルで使用中です | Port $PORT$ is already in use by another app or Chrome profile |
| mcpStatusPermMissing | ホストとの通信の許可がありません | Permission to communicate with the host is missing |
| mcpStatusError | 接続エラー: $DETAIL$ | Connection error: $DETAIL$ |
| mcpGuideHint | はじめに、PC にホストを登録してください。 | First, register the host on your computer. |
| mcpGuideLink | セットアップ手順を開く | Open setup guide |
| mcpGuideLinkAria | セットアップ手順を開く（新しいタブで開きます） | Open setup guide (opens in a new tab) |
| mcpUrlLabel | 接続先の URL | Endpoint URL |
| mcpTokenLabel | 認証トークン | Bearer token |
| mcpTokenShow | 表示 | Show |
| mcpTokenHide | 隠す | Hide |
| mcpCopy | コピー | Copy |
| mcpCopied | コピーしました | Copied |
| mcpTokenRotate | トークンを作り直す | Regenerate token |
| mcpTokenRotateConfirm | 認証トークンを作り直しますか？ 今まで設定していた AI エージェントは、新しいトークンを入れ直すまで接続できなくなります。 | Regenerate the bearer token? Any AI agent already configured will not be able to connect until you update it with the new token. |
| mcpReconnect | つなぎ直す | Reconnect |

## zh_CN / zh_TW

| キー | zh_CN | zh_TW |
|---|---|---|
| mcpSection | AI 代理集成 (MCP) | AI 代理整合 (MCP) |
| mcpEnable | 启用 AI 代理集成 | 啟用 AI 代理整合 |
| mcpEnableDesc | 面向高级用户的可选功能。开启后会在本机 (127.0.0.1) 启动 MCP 服务器，使 AI 代理可以读取已保存的帖子和文件夹。已连接的代理可能会将读取的数据发送到外部 AI 服务。 | 面向進階使用者的選用功能。開啟後會在本機 (127.0.0.1) 啟動 MCP 伺服器，讓 AI 代理可以讀取已儲存的貼文與資料夾。已連線的代理可能會將讀取的資料傳送到外部 AI 服務。 |
| mcpPermNote | 开启时，Chrome 会请求与本机宿主通信的权限 (nativeMessaging)。关闭后会撤回此权限。 | 開啟時，Chrome 會要求與本機主機通訊的權限 (nativeMessaging)。關閉後會撤回此權限。 |
| mcpPermDenied | 由于未授予与宿主通信的权限，无法开启。请重新开启并允许权限。 | 由於未授予與主機通訊的權限，無法開啟。請重新開啟並允許權限。 |
| mcpAllowWrite | 允许 AI 代理整理文件夹 | 允許 AI 代理整理資料夾 |
| mcpAllowWriteDesc | 开启后，代理可以创建文件夹以及将已保存的帖子加入或移出文件夹。不会执行删除、重命名或账号操作。 | 開啟後，代理可以建立資料夾以及將已儲存的貼文加入或移出資料夾。不會執行刪除、重新命名或帳號操作。 |
| mcpPortLabel | 端口号 | 連接埠號 |
| mcpPortNote | 默认为 17322。更改后会重新连接宿主。 | 預設為 17322。變更後會重新連線主機。 |
| mcpTailscale | 允许通过 Tailscale 连接 | 允許透過 Tailscale 連線 |
| mcpTailscaleDesc | 开启后，除 127.0.0.1 外，还会在本机的 Tailscale IP 上监听。绝不会绑定到 0.0.0.0。 | 開啟後，除 127.0.0.1 外，還會在本機的 Tailscale IP 上監聽。絕不會繫結到 0.0.0.0。 |
| mcpStatusLabel | 连接状态 | 連線狀態 |
| mcpStatusConnecting | 正在连接… | 正在連線… |
| mcpStatusConnected | 已连接 | 已連線 |
| mcpStatusDisconnected | 已停止 | 已停止 |
| mcpStatusNotInstalled | 未注册宿主 | 未註冊主機 |
| mcpStatusPortInUse | 端口 $PORT$ 已被其他应用或另一个 Chrome 配置文件占用 | 連接埠 $PORT$ 已被其他應用程式或另一個 Chrome 設定檔佔用 |
| mcpStatusPermMissing | 缺少与宿主通信的权限 | 缺少與主機通訊的權限 |
| mcpStatusError | 连接错误：$DETAIL$ | 連線錯誤：$DETAIL$ |
| mcpGuideHint | 请先在本机注册宿主。 | 請先在本機註冊主機。 |
| mcpGuideLink | 打开设置指南 | 開啟設定指南 |
| mcpGuideLinkAria | 打开设置指南（在新标签页中打开） | 開啟設定指南（在新分頁中開啟） |
| mcpUrlLabel | 连接 URL | 連線 URL |
| mcpTokenLabel | 认证令牌 | 驗證權杖 |
| mcpTokenShow | 显示 | 顯示 |
| mcpTokenHide | 隐藏 | 隱藏 |
| mcpCopy | 复制 | 複製 |
| mcpCopied | 已复制 | 已複製 |
| mcpTokenRotate | 重新生成令牌 | 重新產生權杖 |
| mcpTokenRotateConfirm | 要重新生成认证令牌吗？已配置的 AI 代理在更新为新令牌之前将无法连接。 | 要重新產生驗證權杖嗎？已設定的 AI 代理在更新為新權杖之前將無法連線。 |
| mcpReconnect | 重新连接 | 重新連線 |

## ko / es

| キー | ko | es |
|---|---|---|
| mcpSection | AI 에이전트 연동 (MCP) | Integración con agentes de IA (MCP) |
| mcpEnable | AI 에이전트 연동 사용 | Activar la integración con agentes de IA |
| mcpEnableDesc | 고급 사용자를 위한 선택 기능입니다. 켜면 이 PC의 127.0.0.1에서 MCP 서버를 시작하여 AI 에이전트가 저장된 포스트와 폴더를 읽을 수 있게 합니다. 연결된 에이전트가 읽은 데이터를 외부 AI 서비스로 보낼 수 있습니다. | Función opcional para usuarios avanzados. Al activarla, PostShelf inicia un servidor MCP local en 127.0.0.1 para que los agentes de IA puedan leer tus publicaciones guardadas y carpetas. Los agentes conectados pueden enviar los datos leídos a servicios de IA externos. |
| mcpPermNote | 켤 때 Chrome이 PC의 호스트와 통신하기 위한 권한(nativeMessaging)을 요청합니다. 끄면 이 권한이 해제됩니다. | Al activarla, Chrome solicita permiso (nativeMessaging) para comunicarse con el host de tu equipo. Al desactivarla, se retira este permiso. |
| mcpPermDenied | 호스트와의 통신 권한이 허용되지 않아 켤 수 없었습니다. 다시 켜고 권한을 허용해 주세요. | No se pudo activar porque se denegó el permiso para comunicarse con el host. Vuelve a activarlo y concede el permiso. |
| mcpAllowWrite | AI 에이전트의 폴더 정리 허용 | Permitir a los agentes de IA organizar carpetas |
| mcpAllowWriteDesc | 켜면 에이전트가 새 폴더를 만들고 저장된 포스트를 폴더에 넣거나 뺄 수 있습니다. 삭제, 이름 변경, 계정 조작은 하지 않습니다. | Al activarlo, los agentes pueden crear carpetas y añadir o quitar publicaciones guardadas de las carpetas. No pueden eliminar elementos, cambiar nombres ni gestionar cuentas. |
| mcpPortLabel | 포트 번호 | Puerto |
| mcpPortNote | 기본값은 17322입니다. 변경하면 호스트에 다시 연결합니다. | El valor predeterminado es 17322. Cambiarlo vuelve a conectar con el host. |
| mcpTailscale | Tailscale을 통한 연결 허용 | Permitir conexiones a través de Tailscale |
| mcpTailscaleDesc | 켜면 127.0.0.1에 더해 이 PC의 Tailscale IP에서도 대기합니다. 0.0.0.0에는 바인드하지 않습니다. | Al activarlo, el host también escucha en la IP de Tailscale de este equipo además de 127.0.0.1. Nunca escucha en 0.0.0.0. |
| mcpStatusLabel | 연결 상태 | Estado de la conexión |
| mcpStatusConnecting | 연결 중… | Conectando… |
| mcpStatusConnected | 연결됨 | Conectado |
| mcpStatusDisconnected | 중지됨 | Detenido |
| mcpStatusNotInstalled | 호스트가 등록되지 않음 | El host no está registrado |
| mcpStatusPortInUse | 포트 $PORT$이(가) 다른 앱 또는 다른 Chrome 프로필에서 사용 중입니다 | El puerto $PORT$ ya está en uso por otra aplicación u otro perfil de Chrome |
| mcpStatusPermMissing | 호스트와 통신할 권한이 없습니다 | Falta el permiso para comunicarse con el host |
| mcpStatusError | 연결 오류: $DETAIL$ | Error de conexión: $DETAIL$ |
| mcpGuideHint | 먼저 PC에 호스트를 등록해 주세요. | Primero registra el host en tu equipo. |
| mcpGuideLink | 설정 안내 열기 | Abrir la guía de configuración |
| mcpGuideLinkAria | 설정 안내 열기(새 탭에서 열림) | Abrir la guía de configuración (se abre en una pestaña nueva) |
| mcpUrlLabel | 연결 URL | URL de conexión |
| mcpTokenLabel | 인증 토큰 | Token de acceso |
| mcpTokenShow | 표시 | Mostrar |
| mcpTokenHide | 숨기기 | Ocultar |
| mcpCopy | 복사 | Copiar |
| mcpCopied | 복사했습니다 | Copiado |
| mcpTokenRotate | 토큰 다시 만들기 | Regenerar token |
| mcpTokenRotateConfirm | 인증 토큰을 다시 만들까요? 기존에 설정한 AI 에이전트는 새 토큰으로 바꿀 때까지 연결할 수 없게 됩니다. | ¿Regenerar el token de acceso? Los agentes de IA ya configurados no podrán conectarse hasta que actualices el token. |
| mcpReconnect | 다시 연결 | Reconectar |

## pt_BR / fr

| キー | pt_BR | fr |
|---|---|---|
| mcpSection | Integração com agentes de IA (MCP) | Intégration d’agents IA (MCP) |
| mcpEnable | Ativar integração com agentes de IA | Activer l’intégration d’agents IA |
| mcpEnableDesc | Recurso opcional para usuários avançados. Quando ativado, o PostShelf inicia um servidor MCP local em 127.0.0.1 para que agentes de IA possam ler suas postagens salvas e pastas. Agentes conectados podem enviar os dados lidos para serviços de IA externos. | Fonctionnalité facultative pour utilisateurs avancés. Lorsqu’elle est activée, PostShelf démarre un serveur MCP local sur 127.0.0.1 afin que des agents IA puissent lire vos publications enregistrées et vos dossiers. Les agents connectés peuvent envoyer les données lues à des services d’IA externes. |
| mcpPermNote | Ao ativar, o Chrome solicita permissão (nativeMessaging) para se comunicar com o host no seu computador. Ao desativar, essa permissão é removida. | Lors de l’activation, Chrome demande l’autorisation (nativeMessaging) de communiquer avec l’hôte sur votre ordinateur. La désactivation retire cette autorisation. |
| mcpPermDenied | Não foi possível ativar porque a permissão para se comunicar com o host foi negada. Ative novamente e conceda a permissão. | Impossible d’activer, car l’autorisation de communiquer avec l’hôte a été refusée. Réactivez l’option et accordez l’autorisation. |
| mcpAllowWrite | Permitir que agentes de IA organizem pastas | Autoriser les agents IA à organiser les dossiers |
| mcpAllowWriteDesc | Quando ativado, os agentes podem criar pastas e adicionar ou remover postagens salvas de pastas. Eles não excluem itens, não renomeiam pastas nem gerenciam contas. | Lorsqu’elle est activée, les agents peuvent créer des dossiers et ajouter ou retirer des publications enregistrées des dossiers. Ils ne peuvent ni supprimer d’éléments, ni renommer de dossiers, ni gérer les comptes. |
| mcpPortLabel | Porta | Port |
| mcpPortNote | O padrão é 17322. Alterar esse valor reconecta o host. | La valeur par défaut est 17322. La modifier reconnecte l’hôte. |
| mcpTailscale | Permitir conexões via Tailscale | Autoriser les connexions via Tailscale |
| mcpTailscaleDesc | Quando ativado, o host também escuta no IP Tailscale deste computador, além de 127.0.0.1. Ele nunca escuta em 0.0.0.0. | Lorsqu’elle est activée, l’hôte écoute aussi sur l’adresse IP Tailscale de cet ordinateur en plus de 127.0.0.1. Il ne se lie jamais à 0.0.0.0. |
| mcpStatusLabel | Status da conexão | État de la connexion |
| mcpStatusConnecting | Conectando… | Connexion… |
| mcpStatusConnected | Conectado | Connecté |
| mcpStatusDisconnected | Parado | Arrêté |
| mcpStatusNotInstalled | O host não está registrado | L’hôte n’est pas enregistré |
| mcpStatusPortInUse | A porta $PORT$ já está em uso por outro aplicativo ou outro perfil do Chrome | Le port $PORT$ est déjà utilisé par une autre application ou un autre profil Chrome |
| mcpStatusPermMissing | Falta permissão para se comunicar com o host | Autorisation de communiquer avec l’hôte manquante |
| mcpStatusError | Erro de conexão: $DETAIL$ | Erreur de connexion : $DETAIL$ |
| mcpGuideHint | Primeiro, registre o host no seu computador. | Commencez par enregistrer l’hôte sur votre ordinateur. |
| mcpGuideLink | Abrir guia de configuração | Ouvrir le guide de configuration |
| mcpGuideLinkAria | Abrir guia de configuração (abre em uma nova guia) | Ouvrir le guide de configuration (s’ouvre dans un nouvel onglet) |
| mcpUrlLabel | URL de conexão | URL de connexion |
| mcpTokenLabel | Token de acesso | Jeton d’accès |
| mcpTokenShow | Mostrar | Afficher |
| mcpTokenHide | Ocultar | Masquer |
| mcpCopy | Copiar | Copier |
| mcpCopied | Copiado | Copié |
| mcpTokenRotate | Gerar novo token | Régénérer le jeton |
| mcpTokenRotateConfirm | Gerar um novo token de acesso? Os agentes de IA já configurados não conseguirão se conectar até que você atualize o token. | Régénérer le jeton d’accès ? Les agents IA déjà configurés ne pourront plus se connecter tant que vous n’aurez pas mis à jour le jeton. |
| mcpReconnect | Reconectar | Reconnecter |
