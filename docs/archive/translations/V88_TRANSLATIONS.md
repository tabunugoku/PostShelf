# v88 の文言の提案: 自動取り込みの 3 秒待機オプション

設定画面の「自動取り込み」セクションに、開始前の 3 秒カウントダウンをオン／オフするスイッチを追加する（既定はオン）。

- 新しいキーは 2 件（プレースホルダーなし）。
- 利用者の承認後に、この表の文言を 8 言語の `static/_locales/*/messages.json` へ追加し、`src/manager/Settings.tsx` にスイッチを組み込む。

## ja / en

| キー | ja | en |
|---|---|---|
| acCountdownSwitch | 開始前に 3 秒待つ | Wait 3 seconds before starting |
| acCountdownSwitchDesc | オンのときは、開始前に 3 秒のカウントダウンを表示します。オフにすると、同意後すぐに自動取り込みを始めます。 | When enabled, shows a 3-second countdown before starting. When disabled, auto-import starts immediately after confirmation. |

## zh_CN / zh_TW

| キー | zh_CN | zh_TW |
|---|---|---|
| acCountdownSwitch | 开始前等待 3 秒 | 開始前等待 3 秒 |
| acCountdownSwitchDesc | 开启时，开始前会显示 3 秒倒计时。关闭后，确认同意后会立即开始自动导入。 | 開啟時，開始前會顯示 3 秒倒數計時。關閉後，確認同意後會立即開始自動匯入。 |

## ko / es

| キー | ko | es |
|---|---|---|
| acCountdownSwitch | 시작 전 3초 대기 | Esperar 3 segundos antes de empezar |
| acCountdownSwitchDesc | 켜면 시작 전에 3초 카운트다운을 표시합니다. 끄면 동의 후 바로 자동 가져오기를 시작합니다. | Cuando está activado, muestra una cuenta regresiva de 3 segundos antes de empezar. Cuando está desactivado, la importación automática comienza de inmediato tras confirmar. |

## pt_BR / fr

| キー | pt_BR | fr |
|---|---|---|
| acCountdownSwitch | Aguardar 3 segundos antes de começar | Attendre 3 secondes avant de démarrer |
| acCountdownSwitchDesc | Quando ativado, exibe uma contagem regressiva de 3 segundos antes de começar. Quando desativado, a importação automática começa imediatamente após a confirmação. | Lorsqu’elle est activée, un compte à rebours de 3 secondes s’affiche avant le démarrage. Lorsqu’elle est désactivée, l’importation automatique démarre immédiatement après confirmation. |
