import { useEffect, useRef, useState } from 'preact/hooks';
import { t } from '../shared/strings';
import {
  MCP_API_UNAVAILABLE_MESSAGE,
  MCP_CONNECT_FAILED_MESSAGE,
  MCP_INCOMPATIBLE_HOST_MESSAGE,
  MCP_MAX_PORT,
  MCP_MIN_PORT,
  type McpBridgeStatus,
} from '../shared/mcpprotocol';
import { MCP_GUIDE_URL } from '../shared/links';
import { getSettings, onSettingsChanged, updateSettings, type Settings } from '../shared/settings';
import { reportStorageError } from './errorBus';
import { enableMcpBridge, releaseMcpPermissionIfOff, sendControl, type ControlReply } from './mcpControl';
import { Confirm, Sentences } from './ui';

/**
 * 拡張・ホストの内部の英語メッセージを、承認済みの翻訳キーへ変換する。
 * 既知の内部コード以外は、ホストや Chrome の詳細をそのまま残す (空なら停止中)。
 */
function localizeErrorDetail(detail: string | undefined, s?: McpBridgeStatus | null): string {
  const raw = detail?.trim() ?? '';
  if (raw === 'the current settings are not applied yet; try again shortly') return t('mcpStatusConnecting');
  if (raw === MCP_API_UNAVAILABLE_MESSAGE) return t('mcpStatusApiUnavailable');
  if (raw === MCP_CONNECT_FAILED_MESSAGE) return t('mcpStatusConnectFailed');
  if (raw === MCP_INCOMPATIBLE_HOST_MESSAGE) return t('mcpStatusIncompatible');
  if (raw === 'host_status timeout' || raw === 'rotate_token timeout' || raw === 'rotate_token failed' || raw === 'postMessage failed') {
    return t('mcpStatusDisconnected');
  }
  if (raw === 'unexpected error' || raw === 'profileId unavailable') return t('errorStorage');
  if (raw) return raw;
  if (s?.state === 'connecting') return t('mcpStatusConnecting');
  if (s?.state === 'host_not_installed') return t('mcpStatusNotInstalled');
  if (s?.state === 'permission_missing') return t('mcpStatusPermMissing');
  if (s?.state === 'port_in_use') return t('mcpStatusPortInUse', s.port);
  return t('mcpStatusDisconnected');
}

/** npm 公開パッケージによる 1 コマンドのホスト登録コマンド */
const MCP_INSTALL_COMMAND = 'npx postshelf-mcp install';

/**
 * ホストの登録の案内を出すべき状態か。Chrome がホストを見つけられなかったとき (host_not_installed) だけ。
 * API が無い・起動の例外・非互換では、登録しても直らないことがあるので出さない
 */
function needsHostSetup(s: McpBridgeStatus | null): boolean {
  return s?.state === 'host_not_installed';
}

/** 接続の状態を、1 行の文言にする (ポート番号・エラーの詳細は、文言の引数で入れる) */
function statusText(s: McpBridgeStatus | null): string {
  switch (s?.state) {
    case 'connected':
      return t('mcpStatusConnected');
    case 'connecting':
      return t('mcpStatusConnecting');
    case 'host_not_installed':
      return t('mcpStatusNotInstalled');
    case 'port_in_use':
      return t('mcpStatusPortInUse', s.port);
    case 'permission_missing':
      return t('mcpStatusPermMissing');
    case 'error':
      return t('mcpStatusError', localizeErrorDetail(s.errorMessage, s));
    default:
      return t('mcpStatusDisconnected');
  }
}

/**
 * AI エージェント連携 (MCP、v86) の設定の節。既定はオフ。オンにするときだけ、任意の権限 nativeMessaging を求める。
 * 接続の状態・ポート・Tailscale・書き込みの許可・接続先の URL・トークンを扱う。トークンは service worker のメモリにだけあり、画面にだけ出す。
 */
export function McpSection(props: { reloadKey?: number }) {
  const [enabled, setEnabled] = useState(false);
  const [allowWrite, setAllowWrite] = useState(false);
  const [allowArchive, setAllowArchive] = useState(false);
  const [tailscale, setTailscale] = useState(false);
  const [port, setPort] = useState(0);
  const [portText, setPortText] = useState('');
  const [status, setStatus] = useState<McpBridgeStatus | null>(null);
  const [denied, setDenied] = useState(false);
  const [tokenShown, setTokenShown] = useState(false);
  // 作り直しの途中か。読み出しの判定 (ref) と、ボタンの表示 (state) を分ける
  const rotatingRef = useRef(false);
  const [rotating, setRotating] = useState(false);
  const [copied, setCopied] = useState<string | null>(null);
  const [rotateOpen, setRotateOpen] = useState(false);
  /** 作り直しが拒否されたときの理由 (画面に出す)。次の作り直しの開始で消す */
  const [rotateError, setRotateError] = useState<string | null>(null);
  /** 操作の世代。接続・切断・作り直し・オフのたびに進め、それより前に送った読み出し・操作の応答は捨てる */
  const epoch = useRef(0);

  const applySettings = (s: Settings) => {
    // オフになったら、接続の状態 (トークン・URL) と、トークンの表示をすぐ消す。届いていない古い応答も捨てる
    if (!s.mcpBridge) {
      epoch.current++;
      setStatus(null);
      setTokenShown(false);
    }
    setEnabled(s.mcpBridge);
    setAllowWrite(s.mcpAllowWrite);
    setAllowArchive(s.mcpAllowArchive);
    setTailscale(s.mcpTailscale);
    setPort(s.mcpPort);
    setPortText(String(s.mcpPort));
  };

  /** 開いたときの接続処理が読んだ設定。最初の load はこれを使い、getSettings() を 2 回続けて呼ばない */
  const firstSettings = useRef<Promise<Settings> | null>(null);
  const copyTimer = useRef<ReturnType<typeof setTimeout>>();

  const load = () => {
    const first = firstSettings.current;
    firstSettings.current = null;
    void (first ?? getSettings()).then(applySettings).catch(() => reportStorageError());
  };

  /** 接続の操作 (つなぐ・切る・作り直す)。送るときに世代を進め、返るまでに別の操作があれば、結果は捨てる (null) */
  const control = async (type: string, force = false): Promise<ControlReply | null> => {
    const my = ++epoch.current;
    const reply = await sendControl(type, force);
    return my === epoch.current ? reply : null;
  };

  /** 状態を読み直す。読んでいるあいだに操作があれば、その読み出しの結果は捨てる */
  const refreshStatus = async () => {
    // 作り直しの途中は、読み出しを使わない (古いトークンを表示・コピーに戻さないため)
    if (rotatingRef.current) return;
    const my = epoch.current;
    const reply = await sendControl('mcpStatus');
    if (rotatingRef.current) return;
    if (reply?.status && my === epoch.current) {
      const next = reply.status;
      // 2 秒ごとの読み直しで、中身が同じなら同じ参照を返して再描画しない
      setStatus((cur) => (cur && JSON.stringify(cur) === JSON.stringify(next) ? cur : next));
    }
  };

  // 開いたとき: 設定がオンで未接続なら、つなぐ (接続中・接続済みなら、そのまま状態を読む)
  useEffect(() => {
    const read = getSettings();
    firstSettings.current = read;
    void (async () => {
      const s = await read.catch(() => null);
      if (!s) return;
      applySettings(s);
      if (!s.mcpBridge) return;
      const my = epoch.current;
      const reply = await sendControl('mcpStatus');
      if (reply?.status && my === epoch.current) setStatus(reply.status);
      const state = reply?.status?.state;
      if (state !== 'connected' && state !== 'connecting') {
        const next = await control('mcpConnect');
        if (next?.status) setStatus(next.status);
      }
    })();
  }, []);

  useEffect(load, [props.reloadKey]);
  // 別のタブ・別の画面での変更も、画面の値には反映する
  useEffect(() => onSettingsChanged(() => load()), []);
  // 別の画面 (管理画面・サイドパネル) での変更は、読み直しを待たずに受け取る (オフ・トークンの作り直しなど)
  useEffect(() => {
    const listener = (msg: unknown) => {
      const m = msg as { type?: unknown } | null;
      if (!m || m.type !== 'mcpStatusChanged') return;
      // 通知にはトークンを載せない。読み出し中の古い応答は捨て、トークンの表示とコピーは先に既定に戻してから読み直す
      epoch.current++;
      setTokenShown(false);
      setCopied(null);
      // 旧トークンを状態からも消す (再取得が終わるまで、コピーボタンも出さない)
      setStatus((cur) => (cur ? { ...cur, token: undefined } : cur));
      void refreshStatus();
    };
    chrome.runtime.onMessage?.addListener(listener);
    return () => chrome.runtime.onMessage?.removeListener?.(listener);
  }, []);
  // オンのあいだは、接続の状態を定期的に読み直す (ホストの起動・ポートの結果は、後から届くため)
  useEffect(() => {
    if (!enabled) return;
    // 見えていないあいだは読まない (表示に戻ったときの次の周期で追いつく)
    const timer = setInterval(() => {
      if (!document.hidden) void refreshStatus();
    }, 2000);
    return () => clearInterval(timer);
  }, [enabled]);

  // 画面が消えたあとに、コピー表示を戻すタイマーを残さない
  useEffect(() => () => clearTimeout(copyTimer.current), []);

  const copyText = async (key: string, text: string) => {
    // 作り直しの途中は、古いトークンをコピーさせない
    if (rotatingRef.current) return;
    try {
      await navigator.clipboard.writeText(text);
      setCopied(key);
      clearTimeout(copyTimer.current);
      copyTimer.current = setTimeout(() => setCopied((c) => (c === key ? null : c)), 2000);
    } catch {
      reportStorageError();
    }
  };

  const toggle = async (checked: boolean) => {
    setDenied(false);
    if (checked) {
      // 権限を求めてから設定を確定する (拒否されたらスイッチはオフのまま。保存できなければ、得た権限も返す)
      const result = await enableMcpBridge();
      if (result === 'denied') {
        setDenied(true);
        load();
        return;
      }
      if (result === 'failed') {
        reportStorageError();
        return;
      }
      const reply = await control('mcpConnect');
      if (reply?.status) setStatus(reply.status);
      load();
      return;
    }
    // オフにしたら、トークンと URL を先に画面から消す (切断の応答を待たない)
    epoch.current++;
    setStatus(null);
    setTokenShown(false);
    try {
      await updateSettings({ mcpBridge: false });
    } catch {
      reportStorageError();
      return;
    }
    const reply = await control('mcpDisconnect');
    if (reply?.status) setStatus(reply.status);
    // オフにしたら権限を返す (返す直前に、まだオフかを確かめる。返せなくても、設定はオフのまま)
    await releaseMcpPermissionIfOff();
    load();
  };

  /** スイッチ (Tailscale・書き込みの許可) の保存。失敗は画面に出す */
  const saveFlag = (patch: Partial<Settings>) => {
    void updateSettings(patch).then(applySettings, () => reportStorageError());
  };

  const savePort = async (input: HTMLInputElement) => {
    const n = Number(input.value);
    if (!Number.isInteger(n) || n < MCP_MIN_PORT || n > MCP_MAX_PORT) {
      // 範囲外の値は保存せず、入力欄も直接、保存されている値に戻す (状態だけでは、欄の文字が残ることがあるため)
      input.value = String(port);
      setPortText(String(port));
      return;
    }
    try {
      const s = await updateSettings({ mcpPort: n });
      applySettings(s);
    } catch {
      reportStorageError();
    }
  };

  // 「つなぎ直す」の明示クリックだけ、強制の再接続にする (既存の接続を閉じて作り直す)
  const reconnect = async () => {
    const reply = await control('mcpConnect', true);
    if (reply?.status) setStatus(reply.status);
  };

  const rotate = async () => {
    setRotateOpen(false);
    setRotateError(null);
    // 作り直しの要求が確定するまで、読み出しの結果を使わない (並行するポーリングや遅延応答で旧トークンを戻さない)
    rotatingRef.current = true;
    setRotating(true);
    // 古いトークンは、作り直しの結果が届くまで出さない。表示とコピーの状態も、既定 (隠したまま) に戻す
    epoch.current++;
    setTokenShown(false);
    setCopied(null);
    setStatus((s) => (s ? { ...s, token: undefined } : s));
    // 作り直しの結果が画面の状態に反映できたか。反映できなければ、あとで読み直す (トークンは戻さない)
    try {
      // 作り直しの結果は、読み出しの世代 (epoch) では捨てない。通知で読み直しが始まっても、拒否の理由を必ず出す
      const reply = await sendControl('mcpRotateToken');
      if (reply?.ok === false) {
        // 作り直せなかった。接続中かつ詳細エラーなし (別画面で作り直し中など) の場合は「停止中」という誤表示を出さない
        const detail = reply.status?.errorMessage;
        if (detail || reply.status?.state !== 'connected') {
          setRotateError(localizeErrorDetail(detail, reply.status));
        }
        if (reply.status) setStatus({ ...reply.status, token: undefined });
      } else if (reply?.status) {
        setStatus(reply.status);
      }
    } finally {
      rotatingRef.current = false;
      setRotating(false);
    }
    // 結果を確定したあと、最新の状態を取り直す (表示を、ホストの現在の状態に常に合わせる)
    void refreshStatus();
  };

  const urls = status?.urls ?? [];
  const token = status?.token ?? '';
  const shownRotateError = rotateError ?? (status?.rotateError ? localizeErrorDetail(status.rotateError, status) : null);

  return (
    <fieldset class="setting-group mcp-section">
      <legend>{t('mcpSection')}</legend>
      <label class="setting">
        <input
          type="checkbox"
          role="switch"
          name="mcpBridge"
          checked={enabled}
          onChange={(e) => void toggle((e.target as HTMLInputElement).checked)}
        />
        <span>
          <strong>{t('mcpEnable')}</strong>
          <span class="muted setting-desc"><Sentences text={t('mcpEnableDesc')} /></span>
          <span class="muted setting-desc"><Sentences text={t('mcpPermNote')} /></span>
        </span>
      </label>
      {denied && <p class="error" role="alert">{t('mcpPermDenied')}</p>}

      {enabled && (
        <>
          <p class="mcp-status" role="status" aria-live="polite">
            <span class="muted">{t('mcpStatusLabel')}:</span>
            <strong>{statusText(status)}</strong>
            <button type="button" onClick={() => void reconnect()}>{t('mcpReconnect')}</button>
          </p>
          {shownRotateError && <p class="error" role="alert">{t('mcpStatusError', shownRotateError)}</p>}
          {needsHostSetup(status) && (
            <div class="mcp-guide">
              <p class="muted setting-desc">
                {t('mcpGuideHint')}{' '}
                <a href={MCP_GUIDE_URL} target="_blank" rel="noopener noreferrer" aria-label={t('mcpGuideLinkAria')}>
                  {t('mcpGuideLink')}
                </a>
              </p>
              <div class="mcp-code-row">
                <code>{MCP_INSTALL_COMMAND}</code>
                <button type="button" onClick={() => void copyText('install', MCP_INSTALL_COMMAND)}>
                  {copied === 'install' ? t('mcpCopied') : t('mcpCopy')}
                </button>
              </div>
            </div>
          )}

          <label class="setting">
            <span>{t('mcpPortLabel')}</span>
            <input
              type="number"
              name="mcpPort"
              min={MCP_MIN_PORT}
              max={MCP_MAX_PORT}
              value={portText}
              onInput={(e) => setPortText((e.target as HTMLInputElement).value)}
              onChange={(e) => void savePort(e.target as HTMLInputElement)}
            />
          </label>
          <p class="muted setting-desc"><Sentences text={t('mcpPortNote')} /></p>

          <label class="setting">
            <input
              type="checkbox"
              role="switch"
              name="mcpTailscale"
              checked={tailscale}
              onChange={(e) => saveFlag({ mcpTailscale: (e.target as HTMLInputElement).checked })}
            />
            <span>
              <strong>{t('mcpTailscale')}</strong>
              <span class="muted setting-desc"><Sentences text={t('mcpTailscaleDesc')} /></span>
            </span>
          </label>

          <label class="setting">
            <input
              type="checkbox"
              role="switch"
              name="mcpAllowWrite"
              checked={allowWrite}
              onChange={(e) => saveFlag({ mcpAllowWrite: (e.target as HTMLInputElement).checked })}
            />
            <span>
              <strong>{t('mcpAllowWrite')}</strong>
              <span class="muted setting-desc"><Sentences text={t('mcpAllowWriteDesc')} /></span>
            </span>
          </label>

          <label class="setting">
            <input
              type="checkbox"
              role="switch"
              name="mcpAllowArchive"
              checked={allowArchive}
              onChange={(e) => saveFlag({ mcpAllowArchive: (e.target as HTMLInputElement).checked })}
            />
            <span>
              <strong>{t('mcpAllowArchive')}</strong>
              <span class="muted setting-desc"><Sentences text={t('mcpAllowArchiveDesc')} /></span>
            </span>
          </label>

          {urls.length > 0 && (
            <div class="mcp-urls">
              <p class="muted setting-desc">{t('mcpUrlLabel')}</p>
              <ul>
                {urls.map((url) => (
                  <li key={url}>
                    <code>{url}</code>{' '}
                    <button type="button" onClick={() => void copyText(url, url)}>
                      {copied === url ? t('mcpCopied') : t('mcpCopy')}
                    </button>
                  </li>
                ))}
              </ul>
            </div>
          )}

          {token && (
            <div class="mcp-token">
              <p class="muted setting-desc">{t('mcpTokenLabel')}</p>
              <code>{tokenShown ? token : '••••••••••••••••'}</code>{' '}
              <button type="button" onClick={() => setTokenShown((v) => !v)}>
                {tokenShown ? t('mcpTokenHide') : t('mcpTokenShow')}
              </button>{' '}
              <button type="button" disabled={!token || rotating} onClick={() => void copyText('token', token)}>
                {copied === 'token' ? t('mcpCopied') : t('mcpCopy')}
              </button>{' '}
              <button
                type="button"
                class="danger"
                disabled={rotating || status?.state !== 'connected'}
                onClick={() => setRotateOpen(true)}
              >
                {t('mcpTokenRotate')}
              </button>
            </div>
          )}
        </>
      )}

      {rotateOpen && (
        <Confirm
          message={t('mcpTokenRotateConfirm')}
          confirmLabel={t('mcpTokenRotate')}
          onCancel={() => setRotateOpen(false)}
          onConfirm={() => void rotate()}
        />
      )}
    </fieldset>
  );
}
