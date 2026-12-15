import { randomUUID } from 'node:crypto';
import { watch, type FSWatcher } from 'node:fs';
import type { Readable } from 'node:stream';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { AjvJsonSchemaValidator } from '@modelcontextprotocol/sdk/validation/ajv';
import {
  isValidMcpProfileId,
  MCP_MAX_PORT,
  MCP_MIN_PORT,
  MCP_PROTOCOL_VERSION,
  type ExtensionToHostMessage,
  type McpHostRuntimeState,
  type McpHostStatusMessage,
} from '../../src/shared/mcpprotocol.js';
import {
  configFileName,
  loadOrCreateConfig,
  readConfig,
  removeRuntime,
  rotateToken,
  writeRuntime,
  type RuntimeInfo,
} from './config.js';
import { startHttpServer, PortInUseError, type HttpServerOptions, type RunningHttpServer } from './http.js';
import { errorCodeSuffix, NativeConnection } from './native.js';
import { resolveTailscaleInfo, type TailscaleInfo } from './tailscale.js';
import { registerTools, type RequestContext, type RpcCall } from './tools.js';

/** MCP サーバーに名乗る名前とバージョン (パッケージの版と揃える) */
const SERVER_NAME = 'postshelf';
const SERVER_VERSION = '2.0.5';

/**
 * ツール入力に含めてよい配列要素の総数の上限 (SDK が検査する)。add_to_folders の tweetIds 500 件と folderIds 100 件が通る値
 */
const MAX_TOOL_INPUT_ELEMENTS = 2048;

/**
 * MCP サーバーが使う JSON Schema の検査器。McpServer は要求ごとに作るので、省略すると毎回 Ajv を作り直し、
 * ajv-formats も登録し直す。プロセスで 1 つだけ作って共有する。
 * SDK (1.32) のサーバーがこれを使うのはエリシテーション (elicitInput) だけで、このホストは使わないため、
 * 共有しても検査済みのスキーマは溜まらない。stdio などホスト以外の起動で作らないよう、最初の要求で作る
 */
let sharedJsonSchemaValidator: AjvJsonSchemaValidator | undefined;
const jsonSchemaValidator = (): AjvJsonSchemaValidator => {
  sharedJsonSchemaValidator ??= new AjvJsonSchemaValidator();
  return sharedJsonSchemaValidator;
};

/** Tailscale の状態を見直す間隔 (ms)。後から接続した Tailscale の IP を拾うため */
const TAILSCALE_RECHECK_MS = 30_000;

/**
 * 終了の記録のために見るシグナル。SIGBREAK は Windows だけ (Ctrl+Break)。
 * Chrome が Windows でホストを終わらせるときにシグナルが届くかは、実機未確認
 */
const EXIT_SIGNALS = ['SIGTERM', 'SIGINT', 'SIGHUP', 'SIGBREAK'] as const;

/**
 * シグナルを受けてから、通常の終了の経路で終わるのを待つ上限 (ms)。過ぎたら終了コード 1 で終える。
 * 拡張が stdout を読まなくなると、cli.ts の flushStdout が戻らず、シグナルを受けたのに終われないため
 */
export const SIGNAL_EXIT_DEADLINE_MS = 5000;

/**
 * ホストが終了の記録のために見るプロセス。実際は process、テストでは EventEmitter と偽の exit を渡す。
 * exit は、未処理の例外と、シグナルのあとの期限切れで使う
 */
export type HostProcess = Pick<NodeJS.EventEmitter, 'on' | 'off'> & { exit(code: number): void };

export interface HostDeps {
  configDir: string;
  input: Readable;
  output: { write(chunk: Buffer): boolean };
  /** ログ (stderr と log.txt)。第 2 引数のトークンは伏せ字にする */
  log: (message: string, secret?: string) => void;
  /** HTTP サーバーの起動 (テストで差し替える) */
  startHttp?: (options: HttpServerOptions) => Promise<RunningHttpServer>;
  /** Tailscale の状態の取得 (テストで差し替える) */
  resolveTailscale?: () => Promise<TailscaleInfo>;
  /** runtime.json の書き込み (テストで失敗させて、ロールバックを確かめるために差し替える) */
  writeRuntime?: (dir: string, info: RuntimeInfo) => void;
  /** Tailscale の状態を見直す間隔 (ms)。省略時は TAILSCALE_RECHECK_MS (テストで短くする) */
  tailscaleRecheckMs?: number;
  /**
   * 未処理の例外・シグナル・プロセスの終了を見て、ログに残すための相手 (cli.ts は process を渡す)。
   * 省略時は見ない (テストの実プロセスにリスナーを残さないため)
   */
  processEvents?: HostProcess;
  /** シグナルのあとの終了の期限 (ms)。省略時は SIGNAL_EXIT_DEADLINE_MS (テストで短くする) */
  signalExitDeadlineMs?: number;
}

/**
 * Chrome から起動された Native Messaging ホストとして動く。
 * 拡張からの config で HTTP サーバーを立て、rotate_token でトークンを作り直す。
 * stdin が閉じたら (Chrome が切断したら) サーバーを止め、runtime.json を消して戻る。
 */
/** 2 つの Tailscale の状態が同じか (IP は順序に関係なく、名前は完全一致で比べる) */
function sameTailscale(a: TailscaleInfo, b: TailscaleInfo): boolean {
  const sortedA = [...a.ips].sort().join(',');
  const sortedB = [...b.ips].sort().join(',');
  return sortedA === sortedB && a.dnsName === b.dnsName;
}

export function runNativeHost(deps: HostDeps): Promise<void> {
  const startHttp = deps.startHttp ?? startHttpServer;
  const resolveTailscale = deps.resolveTailscale ?? (() => resolveTailscaleInfo());
  const saveRuntime = deps.writeRuntime ?? writeRuntime;

  /** このホスト (Chrome プロファイル) が使う設定ファイルの識別子。config.profileId で受け取る (省略時は既定の config.json) */
  let activeProfileId: string | undefined;

  // トークンは毎回ディスクから読み取り専用で読む (一時的な読取失敗で新しいトークンを作り直さない)。
  // プロファイル未確定 (config 前) や読取失敗時は undefined を返して認証失敗 (fail closed) にする
  const currentToken = (): string | undefined => {
    if (activeProfileId === undefined) return undefined;
    try {
      return readConfig(deps.configDir, activeProfileId)?.token;
    } catch {
      return undefined;
    }
  };
  const logSafe = (message: string) => deps.log(message, currentToken());
  // 失敗の行には、例外のメッセージを入れず、固定の文と許可したコードだけを書く。
  // メッセージには、伏せ字にできない秘密 (config 前・作り直す前のトークン) や受信データが入りうるため
  const logFailure = (what: string, error: unknown) => logSafe(`${what}${errorCodeSuffix(error)}`);
  // Chrome がホストを続けて起動し直すと、複数のプロセスの行が log.txt に混ざる。
  // 起動から終了までの行に pid を入れ、どのプロセスの行かをログだけで追えるようにする
  const pidText = `pid ${process.pid}`;
  // 起動の記録。このあと終了の行が無ければ、終了の記録の前に止まった (強制終了・ログの書き込みの失敗など。どれかは分からない)
  logSafe(`ホストを起動: ${pidText}、版 ${SERVER_VERSION}`);
  /** 拡張から config を 1 度でも受け取ったか (受け取る前の切断を見分けるため) */
  let configReceived = false;

  let running: RunningHttpServer | undefined;
  let runningPort: number | undefined;
  /** config.json の変化を見る監視 (待ち受け中だけ動かす)。対応しない環境では動かさない */
  let configWatcher: FSWatcher | undefined;
  /** 監視が最後に見た自分のトークン (変わったら、古い認証の接続を閉じる) */
  let lastSeenToken: string | undefined;
  let tailscaleInfo: TailscaleInfo = { ips: [] };
  /** 待ち受けが Tailscale ありで始まったか (見直しの対象にするか) */
  let tailscaleOn = false;
  /** 待ち受けを作り直すたびに増える世代。見直しの途中で作り直されたら、古い見直しの結果を使わないため */
  let listenerEpoch = 0;
  /** 今の待ち受けが Tailscale ありで作られているか (止めたあと、見直しの結果を適用しないため) */
  let runningTailscale = false;
  /** 直近の更新で bind できなかった Tailscale の IP がある (状態が同じでも次の見直しで再試行する) */
  let tailscaleRetryPending = false;
  /**
   * この Native Messaging 接続の存続中は同じ ID を使う。Tailscale の再検出やポートの再構成で変えると、
   * 既存の stdio セッションが証明の不一致で復帰できなくなるため、startWith ごとには作り直さない
   */
  const instanceId = randomUUID();
  let tailscaleTimer: ReturnType<typeof setInterval> | undefined;
  /** 受信したメッセージを 1 件ずつ順に処理する (config と rotate_token の競合を防ぐ) */
  let chain: Promise<void> = Promise.resolve();

  // stdin が閉じたら終わる。終了の Promise は接続より先に作っておく
  let resolveDone: () => void = () => undefined;
  const done = new Promise<void>((resolve) => {
    resolveDone = resolve;
  });

  const connection = new NativeConnection({
    input: deps.input,
    output: deps.output,
    log: logSafe,
    onMessage: (message) => {
      if (message.type === 'config') configReceived = true;
      chain = chain
        .then(() => handleMessage(message))
        .catch((error: unknown) => {
          logFailure('メッセージの処理に失敗', error);
        });
    },
    onClose: (reason, detail) => {
      // 片付けの前に同期で書く。Chrome が stdin を閉じた直後にプロセスを終わらせても、理由が残るように
      const detailText = detail !== undefined ? ` (${detail})` : '';
      const beforeConfig = configReceived ? '' : '、config を受け取る前';
      logSafe(`拡張との接続が終了: ${pidText}、${reason}${detailText}${beforeConfig}`);
      chain = chain.then(() => stopServer());
      void chain.then(() => resolveDone());
    },
  });

  watchProcess(deps.processEvents);

  /**
   * 未処理の例外、シグナル、プロセスの終了をログに残す。
   * 例外の名前・メッセージ・スタックは、ログにも stderr にも出さない。メッセージには、伏せ字にできない秘密
   * (config 前・作り直す前のトークン、Authorization の値) やポストの本文が入りうるため。
   * Node の既定の処理は stderr にスタックを出すので、uncaughtException を受けて、固定の文だけ残して終了コード 1 で終える。
   * 未処理の拒否は unhandledRejection で直接受ける。NODE_OPTIONS の --unhandled-rejections=warn-with-error-code などでは
   * uncaughtException に変わらず、受けなければ Node が拒否の理由を stderr に出すため
   */
  function watchProcess(events: HostProcess | undefined): void {
    if (!events) return;
    const exitOnUnhandled = (kind: 'uncaughtException' | 'unhandledRejection') => {
      logSafe(`未処理の例外: ${pidText}、${kind}`);
      events.exit(1);
    };
    events.on('uncaughtException', (_error: unknown, origin: string) => {
      exitOnUnhandled(origin === 'unhandledRejection' ? 'unhandledRejection' : 'uncaughtException');
    });
    events.on('unhandledRejection', () => exitOnUnhandled('unhandledRejection'));
    events.on('exit', (code: number) => {
      logSafe(`ホストを終了: ${pidText}、終了コード ${code}`);
    });
    // シグナルにリスナーを付けると既定の終了が止まるため、接続を閉じて通常の終了の経路に乗せる。
    // 2 回目のシグナルは既定の動作 (即時の終了) に任せる
    const onSignal = (signal: string) => {
      for (const name of EXIT_SIGNALS) events.off(name, onSignal);
      // ログの書き込みで止まっても期限が残るよう、先に予定を入れる
      armExitDeadline(events);
      logSafe(`シグナルを受信: ${pidText}、${signal}`);
      connection.close('requested');
    };
    for (const name of EXIT_SIGNALS) events.on(name, onSignal);
  }

  /**
   * シグナルのあと、期限までに終わらなければ終える。通常の経路 (cli.ts の process.exit) が先なら、この予定は動かない。
   * 解除はしない: done が解決したあとの flushStdout でも止まりうるため。unref で、それ自体は終了を遅らせない。
   * Windows のパイプへの書き込みは同期で、相手が読まないと書き込みの途中でイベントループごと止まり、この予定も動かない
   * (同期の書き込みの途中では、期限は効かない)。Windows で Chrome がホストをどう終えるか、シグナルが届くかは実機未確認
   */
  function armExitDeadline(events: HostProcess): void {
    const timer = setTimeout(() => {
      logSafe(`シグナルのあと期限内に終われないため終了: ${pidText}`);
      events.exit(1);
    }, deps.signalExitDeadlineMs ?? SIGNAL_EXIT_DEADLINE_MS);
    timer.unref();
  }

  /** 拡張からの RPC を、この接続を通して送る */
  const rpc: RpcCall = (method, params, options) => connection.rpc(method, params as never, options);
  const createMcpServer = (context: RequestContext) => {
    const server = new McpServer(
      { name: SERVER_NAME, version: SERVER_VERSION },
      { maxToolInputElements: MAX_TOOL_INPUT_ELEMENTS, jsonSchemaValidator: jsonSchemaValidator() },
    );
    registerTools(server, rpc, context);
    return server;
  };

  /**
   * requestId は対応する config / rotate_token 要求の ID。拡張がこれで古い応答を見分ける。
   * verifiedToken を渡すと、その値を token に載せる (listening の直前に読んだ値を使うため)。
   */
  const sendStatus = (
    state: McpHostRuntimeState,
    port: number,
    message?: string,
    requestId?: string,
    verifiedToken?: string,
  ) => {
    const status: McpHostStatusMessage = {
      type: 'host_status',
      requestId,
      ...(activeProfileId !== undefined ? { profileId: activeProfileId } : {}),
      state,
      port,
      urls: state === 'listening' && running ? running.urls : [],
      token: verifiedToken ?? currentToken(),
      tailscaleIps: tailscaleInfo.ips,
      tailscaleDnsName: tailscaleInfo.dnsName,
      message,
    };
    connection.send(status);
  };

  /**
   * config.json の変化を監視する。トークンが変わっていたら、古い認証の接続をすぐ閉じる
   * (次の要求まで待たない)。監視できない環境では何もしない (要求ごとの読み直しが残る)。
   */
  function startConfigWatch(): void {
    try {
      const watchedProfile = activeProfileId;
      const expectedFile = configFileName(watchedProfile);
      configWatcher = watch(deps.configDir, (_event, filename) => {
        if (filename !== null && filename !== undefined && String(filename) !== expectedFile) return;
        const latest = readConfig(deps.configDir, watchedProfile)?.token;
        if (latest !== lastSeenToken) {
          lastSeenToken = latest;
          running?.invalidateConnections();
          // 最新のトークンを拡張へも知らせる (requestId は付けない。待ち受け中の状態の更新)
          if (running && runningPort !== undefined) {
            try {
              sendStatus('listening', runningPort);
            } catch {
              // 拡張との接続が閉じていれば、通知は不要
            }
          }
        }
      });
      configWatcher.on('error', () => stopConfigWatch());
    } catch {
      configWatcher = undefined;
    }
  }

  function stopConfigWatch(): void {
    configWatcher?.close();
    configWatcher = undefined;
  }

  /** 待ち受けの Tailscale の見直しを止める (待ち受けを止めるとき、張り直すときに必ず呼ぶ) */
  function stopTailscaleRecheck(): void {
    if (tailscaleTimer !== undefined) clearInterval(tailscaleTimer);
    tailscaleTimer = undefined;
  }

  /**
   * Tailscale ありの待ち受けで、一定間隔で状態を見直す予約を入れる。見直しは受信メッセージと同じ列で 1 件ずつ行う。
   */
  function startTailscaleRecheck(port: number): void {
    stopTailscaleRecheck();
    if (!tailscaleOn) return;
    tailscaleTimer = setInterval(() => {
      chain = chain
        .then(() => recheckTailscale(port))
        .catch((error: unknown) => {
          logFailure('Tailscale の見直しに失敗', error);
        });
    }, deps.tailscaleRecheckMs ?? TAILSCALE_RECHECK_MS);
  }

  /**
   * Tailscale の状態を見直す。変わっていれば、待ち受けの Tailscale の IP だけを差分で更新する
   * (127.0.0.1 の待ち受けと見直しの予約は、そのまま続く)。前回 bind できなかった IP は、状態が同じでも再試行する。
   */
  async function recheckTailscale(port: number): Promise<void> {
    if (!running || runningPort !== port || !runningTailscale) return;
    const epochBefore = listenerEpoch;
    const latest = await resolveTailscale();
    // 解決の間に待ち受けが作り直された、または Tailscale を使わない設定に変わったなら、この結果は適用しない
    if (epochBefore !== listenerEpoch || !running || runningPort !== port || !runningTailscale) return;
    if (sameTailscale(latest, tailscaleInfo) && !tailscaleRetryPending) return;
    if (!sameTailscale(latest, tailscaleInfo)) {
      logSafe('Tailscale の状態が変わったため、待ち受けの IP を更新します');
    }
    tailscaleInfo = latest;
    const update = await running.updateTailscale(latest.ips, latest.dnsName);
    tailscaleRetryPending = update.failed.length > 0;
    if (update.failed.length > 0) {
      logSafe(`bind できなかった Tailscale の IP があります (次の見直しで再試行): ${update.failed.join(', ')}`);
    }
    if (update.changed) sendStatus('listening', port);
  }

  async function stopServer(): Promise<void> {
    const server = running;
    const port = runningPort;
    running = undefined;
    runningPort = undefined;
    runningTailscale = false;
    listenerEpoch++;
    stopConfigWatch();
    stopTailscaleRecheck();
    if (server) await server.close();
    // 自分の runtime.json だけを消す (別のホストの情報を消さない)
    if (port !== undefined) {
      try {
        removeRuntime(deps.configDir, process.pid);
      } catch (error) {
        logFailure('runtime.json の削除に失敗', error);
      }
    }
  }

  async function startWith(port: number, tailscale: boolean, requestId?: string, profileId?: string): Promise<void> {
    await stopServer();
    activeProfileId = profileId;
    // トークンが無いまま待ち受けない。設定を読めて (無ければ作れて) から bind する
    try {
      loadOrCreateConfig(deps.configDir, undefined, activeProfileId);
    } catch (error) {
      sendStatus('error', port, `設定 (トークン) を用意できませんでした: ${(error as Error).message}`, requestId);
      logFailure('設定の用意に失敗', error);
      return;
    }
    try {
      tailscaleInfo = tailscale ? await resolveTailscale() : { ips: [] };
      tailscaleOn = tailscale;
      tailscaleRetryPending = false;
      running = await startHttp({
        port,
        getToken: currentToken,
        tailscale,
        tailscaleIps: tailscaleInfo.ips,
        dnsName: tailscaleInfo.dnsName,
        instanceId,
        createMcpServer,
        log: logSafe,
      });
      runningPort = port;
      // 起動時に bind できなかった Tailscale の IP は、次の見直しで再試行する (startHttp は個別の失敗を返さないため)
      tailscaleRetryPending = tailscale;
      runningTailscale = tailscale;
      saveRuntime(deps.configDir, {
        port,
        pid: process.pid,
        startedAt: new Date().toISOString(),
        instanceId,
        ...(activeProfileId !== undefined ? { profileId: activeProfileId } : {}),
      });
      // 監視を先に始めてから、トークンを 1 回だけ読む。読んだ値を監視の基準と通知の両方に使い、起動中の変更の取りこぼしと通知のずれを防ぐ。
      // 読めなければ下の catch で待ち受けを閉じ、error を返す
      startConfigWatch();
      const verifiedConfig = readConfig(deps.configDir, activeProfileId);
      if (!verifiedConfig) throw new Error('設定ファイルを読み込めませんでした');
      const verifiedToken = verifiedConfig.token;
      lastSeenToken = verifiedToken;
      sendStatus('listening', port, undefined, requestId, verifiedToken);
      startTailscaleRecheck(port);
      logSafe(`待ち受けを開始: ${pidText}、${running.urls.join(', ')}`);
    } catch (error) {
      // 起動後の処理 (runtime.json の保存など) が失敗したら、開いた listener を閉じてから通知する
      await stopServer();
      const state: McpHostRuntimeState = error instanceof PortInUseError ? 'port_in_use' : 'error';
      sendStatus(state, port, (error as Error).message, requestId);
      logFailure(state === 'port_in_use' ? '待ち受けに失敗: ポートが使用中' : '待ち受けに失敗', error);
    }
  }

  async function handleMessage(message: ExtensionToHostMessage): Promise<void> {
    if (message.type === 'config') {
      const port = message.port;
      // 拒否の理由は種類だけをログに残す (拡張から届いた値そのものは書かない)
      if (message.protocolVersion !== MCP_PROTOCOL_VERSION) {
        sendStatus('error', port, `プロトコルのバージョンが合いません: ${message.protocolVersion}`, message.requestId);
        logSafe('config を拒否: プロトコルのバージョンが合わない');
        return;
      }
      if (!Number.isInteger(port) || port < MCP_MIN_PORT || port > MCP_MAX_PORT) {
        sendStatus('error', port, `ポート番号が範囲外です: ${port}`, message.requestId);
        logSafe('config を拒否: ポート番号が範囲外');
        return;
      }
      if (!isValidMcpProfileId(message.profileId)) {
        sendStatus('error', port, 'プロファイル ID が必要です (形式が正しくありません)', message.requestId);
        logSafe('config を拒否: プロファイル ID の形式が正しくない');
        return;
      }
      await startWith(port, message.tailscale === true, message.requestId, message.profileId);
      return;
    }
    if (message.type === 'rotate_token') {
      if (activeProfileId === undefined) {
        sendStatus('error', 0, '先に config でプロファイルを指定してください', message.id);
        return;
      }
      try {
        rotateToken(deps.configDir, activeProfileId);
      } catch (error) {
        sendStatus(
          'error',
          runningPort ?? 0,
          `トークンを作り直せませんでした: ${(error as Error).message}`,
          message.id,
        );
        return;
      }
      // 作り直す前の認証で続いている接続を閉じる
      running?.invalidateConnections();
      logSafe('トークンを作り直しました');
      const port = runningPort ?? 0;
      if (running) sendStatus('listening', port, undefined, message.id);
      else {
        sendStatus('error', port, 'サーバーが動いていないため、トークンの表示だけを更新しました', message.id);
      }
    }
  }

  connection.start();
  return done;
}
