/**
 * AI エージェント連携 (MCP、v86) の拡張側。Native Messaging のホスト (postshelf-mcp) を起動し、
 * ホストからの RPC (読み取りとフォルダ分け) を保存層の関数に振り分ける。
 * chrome.runtime.connectNative を呼ぶのは、この 1 ファイルだけ。認証トークンはメモリにだけ置き、storage には保存しない。
 */
import { canParent } from '../shared/folderTree';
import { hasNativeMessagingPermission } from '../shared/permissions';
import {
  MCP_API_UNAVAILABLE_MESSAGE,
  MCP_CONNECT_FAILED_MESSAGE,
  MCP_DEFAULT_PORT,
  MCP_INCOMPATIBLE_HOST_MESSAGE,
  MCP_EXPORT_MAX_BYTES,
  MCP_HOST_NAME,
  MCP_PROTOCOL_VERSION,
  MCP_RPC_TIMEOUT_MS,
  MCP_SEARCH_DEFAULT_LIMIT,
  MCP_SEARCH_MAX_LIMIT,
  MCP_WRITE_MAX_POSTS,
  isValidMcpId,
  type ExtensionToHostMessage,
  type HostToExtensionMessage,
  type McpAccountSummary,
  type McpBridgeStatus,
  type McpChangePostsResult,
  type McpFolderSummary,
  type McpPostDetail,
  type McpPostSummary,
  type McpRpcErrorCode,
  type McpRpcRequestMessage,
  type McpSearchPostsResult,
  type McpSegment,
} from '../shared/mcpprotocol';
import { getOrCreateMcpProfileId, getSettings, onSettingsChanged, withSettingsLock, type Settings } from '../shared/settings';
import type { Segment } from '../shared/segments';
import {
  FolderOpError,
  StorageError,
  changeArchiveOf,
  changeFoldersOf,
  createFolderOf,
  exportData,
  getBookmarkOf,
  listMcpAccounts,
  listAllBookmarks,
  listFoldersOf,
} from '../shared/storage';
import { INBOX_ID, bookmarkKey, type Bookmark, type Folder, type Snapshot } from '../shared/models';

/** 予期せぬ切断のあと、再接続を試す上限 (指数バックオフ。ホスト未登録・ポート使用中・権限なし・オフ・明示切断では試さない) */
export const MCP_MAX_RECONNECTS = 3;
/** 再接続までの待ち時間の初回 (ms)。2 回目以降は 2 倍 */
export const MCP_RECONNECT_BASE_MS = 1000;
/**
 * 待ち受けを受けてから、再接続の回数を 0 に戻すまでの時間 (ms)。この間に切れたら、回数は戻さない。
 * listening を受けた瞬間に戻すと、待ち受け直後に終わるホストを 1 秒ごとに起動し続ける (実機で確認)
 */
export const MCP_RETRY_RESET_MS = 10_000;
/** config を送ってから host_status が届くまでの上限 (ms)。過ぎたら、ホストが応じないものとしてつなぎを閉じる */
export const MCP_CONNECT_TIMEOUT_MS = 5000;
/** 1 つの応答 (JSON の UTF-8 バイト長) の上限。Chrome の Native Messaging の 64 MiB より十分小さくして、ポートを壊さない */
export const MCP_RESPONSE_MAX_BYTES = 32 * 1024 * 1024;
/** 書き出しを分けて送るときの 1 チャンクの上限 (UTF-8 バイト) */
export const MCP_EXPORT_CHUNK_BYTES = 8 * 1024 * 1024;

/** Native Messaging のポート (chrome.runtime.Port と同じ使い方の部分だけ。テストで差し替える) */
export interface NativePort {
  postMessage(message: unknown): void;
  disconnect(): void;
  onMessage: { addListener(listener: (message: unknown) => void): void };
  onDisconnect: { addListener(listener: () => void): void };
}

export interface McpBridgeDeps {
  /** ホストを起動する。起動中の service worker に API (chrome.runtime の Native Messaging) が無ければ undefined */
  connectNative: (name: string) => NativePort | undefined;
  hasPermission: () => Promise<boolean>;
  getSettings: () => Promise<Settings>;
  onSettingsChanged: (cb: (s: Settings) => void) => () => void;
  setTimer: (fn: () => void, ms: number) => unknown;
  clearTimer: (handle: unknown) => void;
  /** 切断の理由 (chrome.runtime.lastError の文言)。無ければ undefined */
  lastErrorMessage: () => string | undefined;
  /** host_status を待つ上限 (ms)。テストで短くする。省略時は MCP_CONNECT_TIMEOUT_MS */
  connectTimeoutMs?: number;
  /** 管理画面・サイドパネルに「状態が変わった」とだけ知らせる。状態の中身 (トークンを含む) は運ばない */
  publish: () => void;
  /** 現在時刻 (ms)。RPC の期限の判定に使う。テストで差し替える。省略時は Date.now */
  now?: () => number;
  /** RPC の期限 (ms)。省略時は MCP_RPC_TIMEOUT_MS */
  rpcTimeoutMs?: number;
  /** 書き出し (export_data) の UTF-8 バイト数上限。テストで小さく差し替える。省略時は MCP_EXPORT_MAX_BYTES */
  exportMaxBytes?: number;
  /** 任意の権限が外されたときに呼ばれる (chrome.permissions.onRemoved)。解除関数を返す */
  onPermissionRemoved: (cb: (permissions: string[]) => void) => () => void;
}

const defaultDeps: McpBridgeDeps = {
  // ホスト名は MCP_HOST_NAME の固定定数だけを直接渡す (checks.mjs の AST 検査で素通しラッパーを不要にする)
  connectNative: (name) => {
    if (name !== MCP_HOST_NAME) throw new Error('forbidden native host');
    // 権限があっても、起動中の service worker に API が生えていないことがある。そのときは呼ばずに undefined を返す。
    // typeof や in での参照は checks.mjs の検査が禁じるので、直接の呼び出しの ?.() で確かめる
    return chrome.runtime.connectNative?.(MCP_HOST_NAME) as unknown as NativePort | undefined;
  },
  hasPermission: hasNativeMessagingPermission,
  getSettings,
  onSettingsChanged,
  setTimer: (fn, ms) => setTimeout(fn, ms),
  clearTimer: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
  lastErrorMessage: () => chrome.runtime.lastError?.message,
  connectTimeoutMs: MCP_CONNECT_TIMEOUT_MS,
  onPermissionRemoved: (cb) => {
    const listener = (removed: chrome.permissions.Permissions) => cb(removed.permissions ?? []);
    chrome.permissions?.onRemoved?.addListener(listener);
    return () => chrome.permissions?.onRemoved?.removeListener(listener);
  },
  publish: () => {
    if (typeof chrome.runtime?.sendMessage !== 'function') return;
    try {
      // 中身を持たない通知。開いている画面は、受けたあとに mcpStatus で読み直す (トークンを広げない)
      void Promise.resolve(chrome.runtime.sendMessage({ type: 'mcpStatusChanged' })).catch(() => {});
    } catch {
      // 送れなくても、画面は次の読み出しで追いつく
    }
  },
};

/** RPC の結果 (成功か失敗か)。rpc_response の本体になる */
type RpcOutcome = { ok: true; result: unknown } | { ok: false; error: { code: McpRpcErrorCode; message: string } };

/** 1 回の接続。古い接続からのイベントを無視するために、ポートと一緒に持つ */
interface Session {
  port: NativePort;
  /** 自分で切断した (切断のイベントで再接続しない) */
  stopping: boolean;
  /** config に対する host_status を待つタイマー。対応する host_status で消す */
  helloTimer: unknown;
  /** 待ち受けが MCP_RETRY_RESET_MS 続いたら、再接続の回数を戻すタイマー。切断・無効化で消す */
  stableTimer: unknown;
  /** この接続は作られたときの世代 (McpBridge.generation と比べる) */
  generation: number;
  /** この接続に送った config の構成 (ポートと Tailscale)。今の設定と違えば、旧構成のセッションとして RPC を通さない */
  config: { port: number; tailscale: boolean } | null;
  /** 現行の config に対する listening を受けたか。新しい config を送るたびに false に戻し、対応する listening で true にする (それまで RPC を通さない) */
  ready: boolean;
  /** 構成の世代。新しい config を送るたびに 1 つ進める。受付時の世代と違えば、その RPC は保存も送信もしない */
  configEpoch: number;
  /** トークンの世代。作り直しの開始・トークンの変化で 1 つ進める。旧トークンのもとで受けた RPC は、保存も送信もしない */
  tokenEpoch: number;
}

/** 1 件の RPC の受付時の情報。保存・送信の直前に、構成の世代と期限を照合する */
interface RpcContext {
  configEpoch: number;
  tokenEpoch: number;
  deadline: number;
}

/** エラーコードごとの定型の英語文。RPC の応答には、この文だけを載せる (翻訳文や入力の値は載せない) */
const RPC_MESSAGES: Record<McpRpcErrorCode, string> = {
  WRITE_DISABLED: 'write operation is not authorized',
  INVALID_PARAMS: 'invalid parameters',
  NOT_FOUND: 'not found',
  FORBIDDEN_FOLDER: 'folder is not allowed for this operation',
  DEPTH_EXCEEDED: 'folders are limited to 3 levels',
  INTERNAL_ERROR: 'internal error',
};

/** RPC の失敗。code はそのまま拡張 → ホストの rpc_response に入る。文言は定型文だけを使う (入力値は入れない) */
class RpcFailure extends Error {
  code: McpRpcErrorCode;
  constructor(code: McpRpcErrorCode, message = RPC_MESSAGES[code]) {
    super(message);
    this.code = code;
  }
}

// エージェントに返す文言は、UI の文言ではなくプロトコルのエラーの説明なので、t() を通さない (すべて英語の定型文)
const RESPONSE_TOO_LARGE_MESSAGE = 'Response exceeds Native Messaging size limit';
const EXPORT_TOO_LARGE_MESSAGE = 'Export data exceeds the 100 MiB MCP limit; use search_posts with pagination or manual export in PostShelf settings';

const configMessage = (s: Settings, requestId: string, profileId: string): ExtensionToHostMessage => ({
  type: 'config',
  requestId,
  profileId,
  protocolVersion: MCP_PROTOCOL_VERSION,
  port: s.mcpPort,
  tailscale: s.mcpTailscale,
});

/** 接続の設定の組。どれかが変わったときだけ、接続の張り直しや設定の送り直しをする */
const settingsKey = (s: Settings): string => `${s.mcpBridge}:${s.mcpPort}:${s.mcpTailscale}`;

const invalid = (): RpcFailure => new RpcFailure('INVALID_PARAMS');

const isPlainObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

const ROTATE_NOT_READY_MESSAGE = 'the current settings are not applied yet; try again shortly';

const HOST_STATES: readonly unknown[] = ['listening', 'port_in_use', 'error'];
const isStringArray = (v: unknown): boolean => Array.isArray(v) && v.every((x) => typeof x === 'string');
const isOptionalString = (v: unknown): boolean => v === undefined || typeof v === 'string';

/** host_status の全項目を確かめる。1 つでも合わなければ、丸ごと破棄する (状態やタイマーを壊さないため) */
function isHostStatus(m: Record<string, unknown>): boolean {
  return HOST_STATES.includes(m.state)
    && Number.isInteger(m.port)
    && isStringArray(m.urls)
    && isOptionalString(m.token)
    && (m.tailscaleIps === undefined || isStringArray(m.tailscaleIps))
    && isOptionalString(m.tailscaleDnsName)
    && isOptionalString(m.message)
    && isOptionalString(m.requestId)
    && isOptionalString(m.profileId);
}

/** ホストから届いたメッセージの形を確かめる。型が合わないものは無視する (null)。エージェントからの RPC は params を後で確かめる */
function parseHostMessage(raw: unknown): HostToExtensionMessage | null {
  if (!isPlainObject(raw)) return null;
  if (raw.type === 'host_status') return isHostStatus(raw) ? (raw as unknown as HostToExtensionMessage) : null;
  if (raw.type === 'rpc_request') {
    return typeof raw.id === 'string' && raw.id !== '' && typeof raw.method === 'string'
      ? (raw as unknown as HostToExtensionMessage)
      : null;
  }
  return null;
}

/** 文字列のとき、そのまま返す。空の文字列は無いものとして INVALID_PARAMS にする */
function optionalString(v: unknown): string | undefined {
  if (v === undefined) return undefined;
  if (typeof v !== 'string' || v === '') throw invalid();
  return v;
}

/** 検索語など、空でもよい文字列 (空は絞り込みなし) */
function optionalText(v: unknown): string | undefined {
  if (v === undefined) return undefined;
  if (typeof v !== 'string') throw invalid();
  return v;
}

function optionalBoolean(v: unknown): boolean | undefined {
  if (v === undefined) return undefined;
  if (typeof v !== 'boolean') throw invalid();
  return v;
}

/** accountId / tweetId の形。空や「:」を含むと、保存のキー (bm:<accountId>:<tweetId>) を壊すので拒否する */
function requireId(v: unknown): string {
  if (!isValidMcpId(v)) throw invalid();
  return v;
}

function optionalId(v: unknown): string | undefined {
  return v === undefined ? undefined : requireId(v);
}

/** 1 件以上の文字列の配列 (空配列や空の要素は拒否する) */
function requireStringArray(v: unknown): string[] {
  if (!Array.isArray(v) || v.length === 0 || !v.every((x) => typeof x === 'string' && x !== '')) throw invalid();
  return v as string[];
}

function requireTweetIds(v: unknown): string[] {
  if (!Array.isArray(v) || v.length > MCP_WRITE_MAX_POSTS) throw invalid();
  const ids = requireStringArray(v);
  ids.forEach((id) => requireId(id));
  return ids;
}

/**
 * UTF-8 にしたときのバイト数が maxBytes を超えるか (Native Messaging の上限は、文字数ではなくバイトで効く)。
 * TextEncoder で巨大な Uint8Array を作らず、UTF-16 の単位を走査して数える。対になっていないサロゲートは、
 * TextEncoder と同じく U+FFFD (3 バイト) として数える。超えた時点で走査をやめる
 */
export function exceedsUtf8Bytes(text: string, maxBytes: number): boolean {
  // 1 単位は 1〜3 バイト (代理対は 2 単位で 4 バイト) なので、文字数だけで決まる場合は走査しない
  if (text.length * 3 <= maxBytes) return false;
  if (text.length > maxBytes) return true;
  let bytes = 0;
  for (let i = 0; i < text.length; i++) {
    const unit = text.charCodeAt(i);
    if (unit < 0x80) {
      bytes += 1;
    } else if (unit < 0x800) {
      bytes += 2;
    } else if (unit >= 0xd800 && unit <= 0xdbff && i + 1 < text.length) {
      const next = text.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        bytes += 4;
        i++;
      } else {
        bytes += 3;
      }
    } else {
      bytes += 3;
    }
    if (bytes > maxBytes) return true;
  }
  return false;
}

/**
 * 文字列を UTF-8 で max バイト以下に分けたときの、各チャンクの範囲 [start, end) を順に返す。文字 (コードポイント) の途中では割らない。
 * 空の文字列は、空の範囲 1 つにする。チャンク数の計算・送信・splitByUtf8Bytes が同じ境界を使うよう、分け方はここだけで決める
 */
function* utf8ChunkRanges(text: string, maxBytes: number): Generator<[number, number]> {
  let start = 0;
  let bytes = 0;
  let i = 0;
  while (i < text.length) {
    const cp = text.codePointAt(i) ?? 0;
    const size = cp < 0x80 ? 1 : cp < 0x800 ? 2 : cp < 0x10000 ? 3 : 4;
    if (bytes + size > maxBytes) {
      yield [start, i];
      start = i;
      bytes = 0;
    }
    bytes += size;
    i += cp > 0xffff ? 2 : 1;
  }
  yield [start, text.length];
}

/**
 * 文字列を、UTF-8 で max バイト以下のチャンクに分ける。文字 (コードポイント) の途中では割らない。
 * 空の文字列は、空のチャンク 1 つにする。
 */
export function splitByUtf8Bytes(text: string, maxBytes: number): string[] {
  return Array.from(utf8ChunkRanges(text, maxBytes), ([start, end]) => text.slice(start, end));
}

/** splitByUtf8Bytes と同じ分け方のチャンク数。チャンクの文字列は作らない */
export function countUtf8Chunks(text: string, maxBytes: number): number {
  let count = 0;
  for (const _range of utf8ChunkRanges(text, maxBytes)) count++;
  return count;
}

/** 新しく保存した順。同じ時刻は tweetId で決めて、ページ送りの途中で並びが変わらないようにする */
const bySavedAtDesc = (a: Bookmark, b: Bookmark): number => b.savedAt - a.savedAt || a.tweetId.localeCompare(b.tweetId);

/** search_posts の limit: 既定の値はそのまま、範囲 (1〜上限) の外は INVALID_PARAMS (黙って丸めない) */
function normalizeLimit(v: unknown): number {
  if (v === undefined) return MCP_SEARCH_DEFAULT_LIMIT;
  if (typeof v !== 'number' || !Number.isInteger(v) || v < 1 || v > MCP_SEARCH_MAX_LIMIT) throw invalid();
  return v;
}

/** カーソルは、次のページの先頭の位置 (数字だけの文字列)。不正な値は INVALID_PARAMS */
function parseCursor(v: unknown): number {
  if (v === undefined) return 0;
  if (typeof v !== 'string' || !/^\d+$/.test(v)) throw invalid();
  const n = Number(v);
  if (!Number.isSafeInteger(n)) throw invalid();
  return n;
}

// ISO 8601 の日付 (時刻と時差は省略してよい)。Date.parse は他の書式も通すので、先に形を確かめる
const ISO_DATE_PATTERN = /^\d{4}-\d{2}-\d{2}(T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:\d{2})?)?$/;

/** since / until は ISO 8601 の日時。解釈できなければ INVALID_PARAMS。日付のみの until はその日 (UTC 23:59:59.999) まで含める */
function parseDate(v: unknown, inclusiveDayEnd = false): number | undefined {
  if (v === undefined) return undefined;
  if (typeof v !== 'string' || !ISO_DATE_PATTERN.test(v)) throw invalid();
  // Date.parse は 2026-02-31 を 3 月 3 日へ繰り上げるので、年月日が実在する暦日かを先に確かめる。
  // Date.UTC は 0〜99 年を 1900 年代に補正するため、setUTCFullYear で年を直接入れて比べる
  const [year, month, day] = v.slice(0, 10).split('-').map(Number);
  const calendar = new Date(0);
  calendar.setUTCFullYear(year, month - 1, day);
  if (calendar.getUTCFullYear() !== year || calendar.getUTCMonth() !== month - 1 || calendar.getUTCDate() !== day) {
    throw invalid();
  }
  const t = Date.parse(v);
  if (Number.isNaN(t)) throw invalid();
  return inclusiveDayEnd && v.length === 10 ? t + 86_400_000 - 1 : t;
}

/** 投稿者の絞り込み: 表示名かハンドルに、検索語 (小文字・@ なし) を含むか */
const matchesAuthor = (b: Bookmark, author: string): boolean =>
  b.snapshot.author.toLowerCase().includes(author) || b.snapshot.handle.toLowerCase().includes(author);

/** 投稿の日時 (since / until の比べ方)。投稿日時が無い・解釈できないポストは保存日時で比べる */
const postTime = (b: Bookmark): number => {
  if (!b.snapshot.createdAt) return b.savedAt;
  const parsed = Date.parse(b.snapshot.createdAt);
  return Number.isNaN(parsed) ? b.savedAt : parsed;
};

/** 画像か動画があるか。動画だけのポストも「メディアあり」として数える */
const hasAnyMedia = (s: Snapshot): boolean => s.media.length > 0 || s.hasVideo === true;

function toPostSummary(b: Bookmark): McpPostSummary {
  const s = b.snapshot;
  return {
    accountId: b.accountId,
    tweetId: b.tweetId,
    folderIds: b.folderIds,
    savedAt: b.savedAt,
    archived: b.archived === true,
    archivedAt: b.archivedAt,
    text: s.text,
    author: s.author,
    handle: s.handle,
    createdAt: s.createdAt,
    url: s.url,
    mediaCount: s.media.length,
    hasVideo: s.hasVideo,
    hasLink: s.hasLink,
    hasQuote: !!s.quote,
    truncated: s.truncated,
    translated: s.translated,
  };
}

/** 本文の部品を、プロトコルの形 (type / text / url) にする。保存の形 (t / v / href) はそのまま変えない */
function toMcpSegments(segments: Segment[] | undefined): McpSegment[] | undefined {
  return segments?.map((s): McpSegment => (
    s.t === 'link' ? { type: 'link', text: s.v, url: s.href } : { type: 'text', text: s.v }
  ));
}

/** get_post の snapshot。引用元の部品も同じ形にする */
function toPostSnapshot(s: Snapshot): McpPostDetail['snapshot'] {
  const { segments, quote, ...rest } = s;
  return {
    ...rest,
    segments: toMcpSegments(segments),
    quote: quote ? { ...quote, segments: toMcpSegments(quote.segments) } : undefined,
  };
}

function toFolderSummary(f: Folder, postCount: number): McpFolderSummary {
  return { id: f.id, accountId: f.accountId ?? '', name: f.name, parentId: f.parentId, order: f.order, postCount };
}

/** 失敗をエージェントに返す形にする。コードごとの定型文だけを載せ、想定外の例外は内容を出さず INTERNAL_ERROR にする */
function toRpcError(e: unknown): { code: McpRpcErrorCode; message: string } {
  if (e instanceof RpcFailure) return { code: e.code, message: e.message };
  if (e instanceof FolderOpError) return { code: e.code, message: RPC_MESSAGES[e.code] };
  if (e instanceof StorageError) return { code: 'INVALID_PARAMS', message: RPC_MESSAGES.INVALID_PARAMS };
  return { code: 'INTERNAL_ERROR', message: RPC_MESSAGES.INTERNAL_ERROR };
}

export class McpBridge {
  private readonly deps: McpBridgeDeps;
  private session: Session | null = null;
  private status: McpBridgeStatus = { state: 'disabled', port: MCP_DEFAULT_PORT, urls: [] };
  /** 再接続の回数。待ち受けが一定の時間続いたとき (stableTimer) と、利用者の操作 (つなぎ直す・設定の変更) で 0 に戻す */
  private retries = 0;
  /** 再接続の予定。接続は 1 つなので、予定も 1 つだけ持つ */
  private retryTimer: unknown = null;
  /** 接続の世代。新しいポートを作るたびに進める (await を挟んだ古い要求を止めるため) */
  private generation = 0;
  /** 要求 ID の連番 (config と rotate_token の応答を、取り違えないため) */
  private requestSeq = 0;
  /** 保留中の config の要求 ID。対応する host_status が届くまで残す */
  private pendingConfigId: string | null = null;
  /** トークンの作り直しの途中。ホストが新しいトークンを返すまで続く (要求 ID は id に持つ) */
  private rotation: { id: string; previousToken?: string; timer: unknown } | null = null;
  /** 直近のトークン作り直しの失敗理由 (接続状態・構成切替と独立して保持し、失敗を画面へ確実に伝える) */
  private lastRotateError: string | undefined;
  private unsubscribe: (() => void) | null = null;
  private unsubscribePermission: (() => void) | null = null;
  /** 直前に送った設定 (ポートとトンネルの組)。同じ値を続けて送らないための記録 */
  private lastSentConfig = '';
  /** 最後に反映した設定の組。設定の変更通知のうち、接続に関係ない項目 (書き込み許可など) では動かないために使う */
  private appliedKey = '';
  private chain: Promise<unknown> = Promise.resolve();
  /** run に積んだまま終わっていない処理の数。0 のときだけ、設定の通知を読み直しなしで見送れる */
  private queued = 0;

  constructor(deps: Partial<McpBridgeDeps> = {}) {
    this.deps = { ...defaultDeps, ...deps };
  }

  /** 起動時・インストール時・ブラウザの起動時に呼ぶ。何回呼んでも、購読は 1 回だけ */
  start(): Promise<void> {
    if (!this.unsubscribe) {
      this.unsubscribe = this.deps.onSettingsChanged((s) => {
        // 通知の引数は古いスナップショットかもしれない。接続の組が反映済みと同じで、
        // 実行中・待ち中の処理も無いときだけ、ロックと読み直しを省く (それ以外は onSettings が最新の設定を読み直す)
        if (s && settingsKey(s) === this.appliedKey && this.queued === 0) return;
        void this.onSettings().catch(() => {});
      });
    }
    if (!this.unsubscribePermission) {
      // 権限を外されたら、待たずに切る (権限がないのに、ホストとのやり取りを続けないため)
      this.unsubscribePermission = this.deps.onPermissionRemoved((removed) => {
        if (removed.includes('nativeMessaging')) this.close('permission_missing');
      });
    }
    return this.run(async () => {
      // 同じ service worker で起動のイベントが重なっても、再接続の予定と上限を飛ばさない (connect の強制でない接続と同じ)。
      // 予定のタイマー自身は start を通らず open を呼ぶので、最後の試行はここで止まらない
      if (this.waitsForRetry()) return;
      await this.open();
    });
  }

  /** 接続が無く、再接続の予定があるか、上限で止まっているか。このときは、利用者の明示の操作か予定の試行だけでつなぐ */
  private waitsForRetry(): boolean {
    return !this.session && (this.retryTimer !== null || this.retries >= MCP_MAX_RECONNECTS);
  }

  /** 管理画面の「接続」「つなぎ直す」。古いポートを閉じてから、新しいポートでつなぐ (止まった接続を残さない) */
  connect(force = false): Promise<void> {
    return this.run(() => withSettingsLock(async () => {
      // 接続中・接続待ちのときだけ、既存ポートを残せる。ポート競合・エラーの状態は、使えないので作り直す (そのままでは回復しないため)
      const usable = this.status.state === 'connected' || this.status.state === 'connecting';
      // 強制でないときは、つながっていて現行の設定と同じなら、既存ポートを切らずに何もしない (開いたときの自動接続の冪等性)
      if (!force && this.session && usable) {
        const s = await this.deps.getSettings();
        if (s.mcpBridge && settingsKey(s) === this.appliedKey) return;
      }
      // 強制でない接続 (管理画面・サイドパネルを開いたときの自動接続) は、自動の再接続を妨げず、上限も解除しない。
      // 予定があればそれに任せ、上限で止まったあとは「つなぎ直す」(強制) か設定の変更を待つ。
      // 開くたびにホストを起動し直すと、待ち受け直後に終わるホストの起動に上限が無くなるため
      if (!force && this.waitsForRetry()) return;
      // 強制のとき (つなぎ直すの明示クリック) と、使えない状態のときは、古いポートを閉じてから作り直す
      if (force || (this.session && !usable)) this.close('disabled');
      // 「つなぎ直す」の明示操作では、上限に達したあとでも、もう一度つなげるようにする
      if (force) this.retries = 0;
      await this.openLocked();
    }));
  }

  /**
   * 管理画面の「オフ」。最新の設定を読み、連携がオフか権限が無いときだけ切る。
   * 別の画面がそのあいだに連携を再び有効にしていれば、古い切断の指示は無視する。
   */
  disconnect(): Promise<void> {
    return this.run(() => withSettingsLock(async () => {
      const s = await this.deps.getSettings();
      if (s.mcpBridge && (await this.deps.hasPermission())) return;
      this.close('disabled');
    }));
  }

  /**
   * 管理画面の「作り直す」。ホストに新しいトークンを作らせる。つながっていなければ false。
   * 古いトークンは、ホストが新しいものを返すまで持たない。作り直し中は、もう一度は頼まない。
   */
  rotateToken(): Promise<boolean> {
    // 実行可能 (接続・準備完了・作り直し中でない) な場合だけ同期的に世代を進め、ロック待ちの旧トークン書き込みを止める。
    // 準備未完や作り直し中で拒否される呼び出しでは世代を進めず、実行中の RPC を巻き添えにしない
    if (this.session && this.session.ready && !this.rotation) this.session.tokenEpoch += 1;
    // 確認から送出までを設定のロックの中で行う。オフや構成変更が確定したあとに rotate_token が送られる窓を作らない
    return this.run(() => withSettingsLock(async () => {
      const session = this.session;
      if (!session || this.rotation) return false;
      // 送る直前に権限を確かめる (無ければ、つないだままにせず閉じる)
      if (!(await this.deps.hasPermission())) {
        if (this.isCurrent(session)) this.close('permission_missing');
        return false;
      }
      // 構成の反映待ち (新しい config の listening が未着) の間は、作り直しを送らず、失敗を示す
      if (!session.ready) {
        this.status = { ...this.status, errorMessage: ROTATE_NOT_READY_MESSAGE };
        this.publish();
        return false;
      }
      const epoch = session.configEpoch;
      // 旧構成のセッションでは、作り直しも送らない
      if (!(await this.gate(session, 'read'))) return false;
      // 確認のあいだに構成が変わっていれば、送らない
      if (!session.ready || session.configEpoch !== epoch || !this.isCurrent(session)) return false;
      const id = this.nextRequestId('rot');
      this.lastRotateError = undefined;
      this.rotation = { id, previousToken: this.status.token, timer: null };
      this.status = { ...this.status, token: undefined };
      this.rotation.timer = this.deps.setTimer(() => {
        this.lastRotateError = 'rotate_token timeout';
        this.finishRotation();
        // 応答が来なければ、古い接続のまま放置せず閉じる。再接続で最新のトークンを同期する
        if (this.session === session) {
          this.failSession(session, 'rotate_token timeout');
          this.scheduleReconnect();
        }
        this.publish();
      }, this.deps.connectTimeoutMs ?? MCP_CONNECT_TIMEOUT_MS);
      session.tokenEpoch += 1;
      const ok = this.send(session, { type: 'rotate_token', id });
      if (!ok) this.finishRotation();
      this.publish();
      return ok;
    }));
  }

  /** 管理画面に出す状態 (トークンを含む。メモリの値だけで、保存はしない。ブロードキャストには載せない) */
  getStatus(): McpBridgeStatus {
    const ips = this.status.tailscaleIps;
    const status: McpBridgeStatus = {
      ...this.status,
      urls: [...this.status.urls],
      ...(ips ? { tailscaleIps: [...ips] } : {}),
      ...(this.lastRotateError ? { rotateError: this.lastRotateError } : {}),
    };
    // トークンは、待ち受けが確定し (接続中・構成の反映済み)、作り直しの途中でないときだけ返す。
    // 構成の反映待ちの間は、古い構成のトークンを画面に出さない
    const tokenUsable = status.state === 'connected' && this.session !== null && this.session.ready && this.rotation === null;
    if (!tokenUsable) delete status.token;
    return status;
  }

  private nextRequestId(prefix: string): string {
    this.requestSeq++;
    return `${prefix}_${this.requestSeq}_${Date.now().toString(36)}`;
  }

  /** トークンの作り直しを終える (完了・タイムアウト・切断のとき)。画面への通知は呼び出し側が行う */
  private finishRotation(): void {
    if (!this.rotation) return;
    if (this.rotation.timer !== null) this.deps.clearTimer(this.rotation.timer);
    this.rotation = null;
  }

  /** 管理画面・サイドパネルに、状態が変わったことだけを知らせる */
  private publish(): void {
    this.deps.publish();
  }

  /**
   * 直列化: 接続・切断・設定の送信を 1 つずつ行う (接続の途中で別の操作が割り込まないように)。
   * 想定外の例外は、接続を閉じて error 状態にし、画面へ知らせる (未処理の拒否を残さない)。
   */
  private run<T>(fn: () => Promise<T>): Promise<T> {
    this.queued++;
    const next = this.chain.then(fn, fn).finally(() => {
      this.queued--;
    });
    this.chain = next.catch((error: unknown) => {
      this.close('error');
      this.status = { ...this.status, errorMessage: 'unexpected error' };
      this.publish();
      return error;
    });
    return next;
  }

  /**
   * 設定の変更を反映する。古いスナップショットでは判断せず、設定のロックの中で最新の設定を読み直してから決める。
   * open は同じロックを取るので、ここでは openLocked を使う (入れ子のロックで止まらないため)。
   */
  private onSettings(): Promise<void> {
    return this.run(() => withSettingsLock(async () => {
      const s = await this.deps.getSettings();
      const key = settingsKey(s);
      // 接続に関係ない設定 (書き込み許可など) の変更では、何もしない
      if (key === this.appliedKey) return;
      this.appliedKey = key;
      if (!s.mcpBridge) {
        this.close('disabled');
        return;
      }
      // 有効化・ポートや Tailscale の変更は利用者の操作なので、再接続の回数を戻す
      this.retries = 0;
      if (this.session) {
        await this.sendConfig();
        return;
      }
      await this.openLocked();
    }));
  }

  /** 接続の開始。設定の確認から、ホストの起動 (connectNative) までを、設定のロックの中で行う (設定オフと並行して古い起動をしないため) */
  private open(): Promise<void> {
    return withSettingsLock(() => this.openLocked());
  }

  private async openLocked(): Promise<void> {
    this.clearRetryTimer();
    const s = await this.deps.getSettings();
    this.appliedKey = settingsKey(s);
    if (!s.mcpBridge) {
      // 連携オフのまま起動したときなど、既に切れていて何も変わらないなら、画面へ知らせない (無駄なブロードキャストを省く)。
      // 利用者の操作 (オフへの切り替え・切断) は onSettings・disconnect の close で、これまでどおり知らせる
      if (!this.isIdleDisabled()) this.close('disabled');
      return;
    }
    if (!(await this.deps.hasPermission())) {
      this.close('permission_missing');
      return;
    }
    if (this.session) {
      await this.sendConfig();
      return;
    }
    this.status = { state: 'connecting', port: s.mcpPort, urls: [] };
    let port: NativePort | undefined;
    try {
      port = this.deps.connectNative(MCP_HOST_NAME);
    } catch {
      // 同期の例外は、ホストの未登録ではない (未登録は切断の理由で分かる)。登録の案内は出さない
      this.status = { state: 'error', port: s.mcpPort, urls: [], errorMessage: MCP_CONNECT_FAILED_MESSAGE };
      this.publish();
      return;
    }
    if (!port) {
      // API が無い。再接続の予定も回数も動かさず、API が戻ったあとの手動の接続で開けるようにする
      this.status = { state: 'error', port: s.mcpPort, urls: [], errorMessage: MCP_API_UNAVAILABLE_MESSAGE };
      this.publish();
      return;
    }
    this.generation++;
    const session: Session = {
      port,
      stopping: false,
      helloTimer: null,
      stableTimer: null,
      generation: this.generation,
      config: null,
      ready: false,
      configEpoch: 0,
      tokenEpoch: 0,
    };
    this.session = session;
    this.lastSentConfig = '';
    port.onMessage.addListener((msg) => {
      if (this.session === session) this.onHostMessage(session, msg);
    });
    port.onDisconnect.addListener(() => {
      if (this.session === session) this.onDisconnect(session);
    });
    await this.sendConfig();
  }

  /** この Chrome プロファイル専用の非秘密 ID (Bearer トークンファイルをプロファイル間で分離するためにホストへ渡す) */
  private profileId: string | undefined;

  private async ensureProfileId(): Promise<string | undefined> {
    if (this.profileId) return this.profileId;
    const id = await getOrCreateMcpProfileId();
    if (id) this.profileId = id;
    return id;
  }

  /** 送る直前の最新の設定で config を送る。同じ構成は送らない。権限が無ければ閉じる */
  private async sendConfig(): Promise<void> {
    const session = this.session;
    if (!session) return;
    if (!(await this.deps.hasPermission())) {
      if (this.isCurrent(session)) this.close('permission_missing');
      return;
    }
    // 引数で受けた設定は古いかもしれないので、await のあとに読み直したものを送る
    const latest = await this.deps.getSettings();
    if (!this.isCurrent(session)) return;
    if (!latest.mcpBridge) {
      this.close('disabled');
      return;
    }
    const profileId = await this.ensureProfileId();
    if (!this.isCurrent(session)) return;
    // プロファイル ID を読取・保存できないまま共通 config.json へフォールバックしない (別プロファイルとトークンを共有させない)
    if (!profileId) {
      this.failSession(session, 'profileId unavailable');
      return;
    }
    const key = `${latest.mcpPort}:${latest.mcpTailscale}`;
    if (key === this.lastSentConfig) return;
    this.lastSentConfig = key;
    session.config = { port: latest.mcpPort, tailscale: latest.mcpTailscale };
    // 新しい構成を送る直前に、RPC を止める (対応する listening を受けるまで、旧構成のホストへの RPC を通さない)。
    // 反映待ちの間は、画面の状態も接続中にして、作り直しなどを止める
    session.ready = false;
    session.configEpoch += 1;
    this.status = { state: 'connecting', port: latest.mcpPort, urls: [], token: this.status.token };
    this.publish();
    const requestId = this.nextRequestId('cfg');
    this.pendingConfigId = requestId;
    // config を送ったら、その要求 ID の host_status が時間内に届くかを確かめる (届かなければ閉じて、有界のリトライを予約する)
    if (this.send(session, configMessage(latest, requestId, profileId))) this.armHelloTimer(session);
  }

  /** config の host_status を待つ上限を、この接続に付け直す。時間内に届かなければ、つなぎを閉じて再接続を予約する */
  private armHelloTimer(session: Session): void {
    this.clearHelloTimer(session);
    session.helloTimer = this.deps.setTimer(() => {
      session.helloTimer = null;
      if (this.session !== session) return;
      this.failSession(session, 'host_status timeout');
      this.scheduleReconnect();
      this.publish();
    }, this.deps.connectTimeoutMs ?? MCP_CONNECT_TIMEOUT_MS);
  }

  /** 自分で切る。再接続の予定も、host_status を待つタイマーも消す */
  private close(state: McpBridgeStatus['state']): void {
    this.clearRetryTimer();
    this.finishRotation();
    this.lastRotateError = undefined;
    const session = this.session;
    this.session = null;
    this.lastSentConfig = '';
    this.pendingConfigId = null;
    if (session) {
      session.stopping = true;
      this.clearHelloTimer(session);
      this.clearStableTimer(session);
      try {
        session.port.disconnect();
      } catch {
        // 既に切れているポートは、切るだけで足りる
      }
    }
    this.status = { state, port: this.status.port, urls: [] };
    this.publish();
  }

  /**
   * 接続も予定も無く、状態が既に「オフ」そのものか。close('disabled') が変えるものが何も無いときだけ true。
   * status は close('disabled') が作る形 ({ state, port, urls: [] }) と同じかまで見る
   */
  private isIdleDisabled(): boolean {
    const s = this.status;
    return this.session === null
      && this.retryTimer === null
      && this.rotation === null
      && this.lastRotateError === undefined
      && this.pendingConfigId === null
      && this.lastSentConfig === ''
      && s.state === 'disabled'
      && s.urls.length === 0
      && Object.keys(s).every((k) => k === 'state' || k === 'port' || k === 'urls');
  }

  /** 接続を、こちらから失敗として閉じる (Chrome は、自分で disconnect したときに切断のイベントを出さない) */
  private failSession(session: Session, errorMessage: string): void {
    if (this.session !== session) return;
    this.clearHelloTimer(session);
    this.clearStableTimer(session);
    this.finishRotation();
    this.session = null;
    this.lastSentConfig = '';
    this.pendingConfigId = null;
    session.stopping = true;
    try {
      session.port.disconnect();
    } catch {
      // 既に切れているポートは、切るだけで足りる
    }
    this.status = { state: 'error', port: this.status.port, urls: [], errorMessage };
    this.publish();
  }

  /** ポートへの送信。例外になったら、その接続を失敗として閉じる (例外を外に出さない) */
  private send(session: Session, message: ExtensionToHostMessage): boolean {
    try {
      session.port.postMessage(message);
      return true;
    } catch {
      this.failSession(session, 'postMessage failed');
      // 予期せぬ切断と同じく、設定がオンで権限があれば、有界バックオフで再接続する
      this.scheduleReconnectIfWanted();
      return false;
    }
  }

  /** 送信の失敗のあと、設定がオンで権限があるときだけ、再接続を 1 回予約する (上限は scheduleReconnect と同じ) */
  private scheduleReconnectIfWanted(): void {
    void this.run(async () => {
      const s = await this.deps.getSettings();
      if (!s.mcpBridge || !(await this.deps.hasPermission())) return;
      if (!this.scheduleReconnect()) return;
      this.status = { state: 'connecting', port: this.status.port, urls: [] };
      this.publish();
    }).catch(() => undefined);
  }

  private clearRetryTimer(): void {
    if (this.retryTimer === null) return;
    this.deps.clearTimer(this.retryTimer);
    this.retryTimer = null;
  }

  private clearHelloTimer(session: Session): void {
    if (session.helloTimer === null) return;
    this.deps.clearTimer(session.helloTimer);
    session.helloTimer = null;
  }

  /** 待ち受けが続いたら再接続の回数を戻す予定を、この接続に入れる。既に入っていれば、最初の待ち受けから数える */
  private armStableTimer(session: Session): void {
    if (session.stableTimer !== null) return;
    session.stableTimer = this.deps.setTimer(() => {
      session.stableTimer = null;
      if (this.isCurrent(session)) this.retries = 0;
    }, MCP_RETRY_RESET_MS);
  }

  private clearStableTimer(session: Session): void {
    if (session.stableTimer === null) return;
    this.deps.clearTimer(session.stableTimer);
    session.stableTimer = null;
  }

  private onHostMessage(session: Session, raw: unknown): void {
    const msg = parseHostMessage(raw);
    if (!msg) return;
    if (msg.type === 'host_status') {
      this.onHostStatus(session, msg);
      return;
    }
    void this.handleRpc(session, msg).catch(() => undefined);
  }

  /**
   * host_status を反映する。要求 ID で、今の config・rotate_token に対する応答かを照合する。
   * 古い要求への遅延応答は無視し、タイマーや作り直しの状態を触らせない。
   * 保留の要求があるのに要求 ID が無い応答は、タイマーにも作り直しの完了にも使わない (古い config の通知などで最新の待ちを消さないため)。
   */
  private onHostStatus(session: Session, msg: Extract<HostToExtensionMessage, { type: 'host_status' }>): void {
    const requestId = msg.requestId;
    const rotation = this.rotation;
    const forConfig = requestId !== undefined && requestId === this.pendingConfigId;
    const forRotate = requestId !== undefined && rotation !== null && requestId === rotation.id;
    // 要求 ID が付いているのに、今の保留のどれにも当たらない応答は、古い応答として捨てる
    if (requestId !== undefined && !forConfig && !forRotate) return;
    // 作り直し (rotate_token) の応答は、新しいトークンが届いたとき・またはエラー応答のときに待ちを解除する。
    // 構成切替中でも必ず処理し、タイマー残存によるタイムアウト切断を防ぐ。
    // listening で旧トークンのままの応答はまだ完了とみなさず、トークンを表示しない
    if (forRotate) {
      const rotatedToken = msg.token !== undefined && msg.token !== rotation.previousToken ? msg.token : undefined;
      if (rotatedToken !== undefined) {
        if (rotatedToken !== this.status.token) session.tokenEpoch += 1;
        this.status = { ...this.status, token: rotatedToken };
        this.lastRotateError = undefined;
        this.finishRotation();
      } else if (msg.state !== 'listening') {
        // 作り直し失敗は稼働中の接続状態や URL を消さず、rotateError のみ更新して既存トークンを戻す
        this.lastRotateError = msg.message || 'rotate_token failed';
        if (this.pendingConfigId === null && session.ready && rotation.previousToken !== undefined) {
          this.status = { ...this.status, token: rotation.previousToken };
        }
        this.finishRotation();
        this.publish();
        return;
      }
      // 構成切替の待ち中 (pendingConfigId あり) なら、接続中表示と URL は新構成の応答まで上書きしない
      if (this.pendingConfigId !== null) {
        this.publish();
        return;
      }
    }
    // 構成の切替中 (pendingConfigId あり) に届いた旧構成の自発通知などは、接続済みや旧 URL で上書きせず捨てる
    if (this.pendingConfigId !== null && !forConfig) return;
    // 旧ホストなど、こちらが送った profileId をエコーしない・一致しない待ち受け応答は、共通トークン共有を防ぐため拒否して停止する
    if (forConfig && msg.state === 'listening' && msg.profileId !== this.profileId) {
      this.pendingConfigId = null;
      this.clearHelloTimer(session);
      this.failSession(session, MCP_INCOMPATIBLE_HOST_MESSAGE);
      return;
    }
    // 再接続の回数を戻すのは、ホストが待ち受けを始め (こちらの要求への応答か、要求の無い状態変化)、
    // その接続が MCP_RETRY_RESET_MS 続いたときだけ。待ち受け直後に切れるホストを、上限なしに起動し直さないため
    const unsolicited = requestId === undefined && this.pendingConfigId === null;
    if (msg.state === 'listening' && (forConfig || unsolicited)) this.armStableTimer(session);
    if (forConfig) {
      this.pendingConfigId = null;
      this.clearHelloTimer(session);
      // 現行の構成で待ち受けたと言われたときだけ、RPC を再開する
      if (msg.state === 'listening') session.ready = true;
    }
    const state = msg.state === 'listening' ? 'connected' : msg.state === 'port_in_use' ? 'port_in_use' : 'error';
    // 作り直しがまだ継続中なら旧トークンを表示しない。forRotate で完了済み (this.rotation === null) なら通常通り反映する
    let token: string | undefined;
    if (this.rotation === null) {
      token = msg.token ?? this.status.token;
    } else if (forConfig && msg.token !== undefined && msg.token !== this.rotation.previousToken) {
      // 構成切替応答がすでに新しいトークンを運んできた場合も作り直しを完了させる
      token = msg.token;
      this.lastRotateError = undefined;
      this.finishRotation();
    }
    // トークンが変わったら、旧トークンのもとで受けた RPC を通さない
    if (token !== undefined && token !== this.status.token) session.tokenEpoch += 1;
    this.status = {
      state,
      port: msg.port,
      urls: msg.urls,
      token,
      tailscaleIps: msg.tailscaleIps,
      tailscaleDnsName: msg.tailscaleDnsName,
      errorMessage: msg.message,
    };
    this.publish();
  }

  private onDisconnect(session: Session): void {
    if (this.session !== session) return;
    this.clearHelloTimer(session);
    this.clearStableTimer(session);
    this.finishRotation();
    this.session = null;
    this.lastSentConfig = '';
    this.pendingConfigId = null;
    this.status = { ...this.status, token: undefined, urls: [], tailscaleIps: undefined, tailscaleDnsName: undefined };
    if (session.stopping) return;
    const reason = this.deps.lastErrorMessage() ?? '';
    // ホストが未登録 (Chrome の文言が "not found")。何度つないでも同じなので、試さない
    if (/not found/i.test(reason)) {
      this.status = { state: 'host_not_installed', port: this.status.port, urls: [] };
      this.publish();
      return;
    }
    // ポート使用中は、再接続しても同じになるので試さない
    if (this.status.state === 'port_in_use') {
      this.publish();
      return;
    }
    if (!this.scheduleReconnect()) {
      this.status = { state: 'error', port: this.status.port, urls: [], errorMessage: reason || undefined };
      this.publish();
      return;
    }
    this.status = { state: 'connecting', port: this.status.port, urls: [] };
    this.publish();
  }

  /** 有界バックオフで、再接続を 1 回予約する (予定は 1 つだけ)。上限に達していれば false */
  private scheduleReconnect(): boolean {
    if (this.retries >= MCP_MAX_RECONNECTS) return false;
    this.retries++;
    const delay = MCP_RECONNECT_BASE_MS * 2 ** (this.retries - 1);
    this.clearRetryTimer();
    const scheduledGeneration = this.generation;
    this.retryTimer = this.deps.setTimer(() => {
      this.retryTimer = null;
      void this.run(async () => {
        // 予約のあとに新しい接続が始まっていれば (手動の接続など)、古い予約では開かない
        if (this.session !== null || this.generation !== scheduledGeneration) return;
        await this.open();
      }).catch(() => {});
    }, delay);
    return true;
  }

  /** 接続が今も同じもので、停止されていないか (await のあとで、毎回見る) */
  private isCurrent(session: Session): boolean {
    return this.session === session && !session.stopping && session.generation === this.generation;
  }

  /**
   * 送る・保存する直前の確認。権限を読み、そのあとに設定を読む (最後に読んだ設定で決める)。
   * 読むたびに接続の世代を見て、切断や再接続があれば通さない。
   * この接続に送った構成 (ポートと Tailscale) と今の設定が違えば、旧構成のセッションとして通さない。
   * 書き込みは操作に対応する許可だけを確かめる。
   */
  private async gate(
    session: Session,
    permission: 'read' | 'mcpAllowWrite' | 'mcpAllowArchive',
    ctx?: RpcContext,
  ): Promise<boolean> {
    if (!this.live(session, ctx)) return false;
    const permitted = await this.deps.hasPermission();
    if (!permitted || !this.live(session, ctx)) return false;
    const s = await this.deps.getSettings();
    if (!this.live(session, ctx)) return false;
    const applied = session.config;
    const sameConfig = applied !== null && applied.port === s.mcpPort && applied.tailscale === s.mcpTailscale;
    return s.mcpBridge && sameConfig && (permission === 'read' || s[permission] === true);
  }

  /**
   * 接続が今も使えるか。構成の反映済みか (ready)、受付時と同じ構成の世代か、期限を過ぎていないかを見る。
   * ctx が無いとき (作り直しなど、RPC でない送信) は、接続と反映の状態だけを見る。
   */
  private live(session: Session, ctx?: RpcContext): boolean {
    if (!this.isCurrent(session) || !session.ready) return false;
    if (!ctx) return true;
    return session.configEpoch === ctx.configEpoch && session.tokenEpoch === ctx.tokenEpoch && this.now() < ctx.deadline;
  }

  private now(): number {
    return this.deps.now?.() ?? Date.now();
  }

  /** 書き込みの直前の確認。通らなければ、何も保存しない */
  private writeGuard(
    session: Session,
    ctx: RpcContext,
    permission: 'mcpAllowWrite' | 'mcpAllowArchive',
  ): () => Promise<void> {
    return async () => {
      if (!(await this.gate(session, permission, ctx))) throw new RpcFailure('WRITE_DISABLED');
    };
  }

  /**
   * 保存の直前に、await を挟まず同期で確かめる。世代 (構成・トークン) が受付時と違えば、期限を過ぎていれば例外にする。
   * 例外のとき、呼び出し側は保存しない (chrome.storage.local.set の前に投げる)。
   */
  private assertWritable(session: Session, ctx: RpcContext): void {
    if (!this.isCurrent(session) || !session.ready) throw new RpcFailure('WRITE_DISABLED');
    if (session.configEpoch !== ctx.configEpoch || session.tokenEpoch !== ctx.tokenEpoch) throw new RpcFailure('WRITE_DISABLED');
    if (this.now() >= ctx.deadline) throw new RpcFailure('INTERNAL_ERROR');
  }

  /**
   * 応答を送る直前の確認 (読み取り・書き出し・書き込みの応答のすべてに通す)。
   * 確認と送出は、設定のロックの中で行う。確認のあとに設定がオフになっても、古い構成の応答は送られない。
   */
  private sendGuarded(session: Session, message: ExtensionToHostMessage, ctx: RpcContext): Promise<boolean> {
    return withSettingsLock(async () => {
      if (!(await this.gate(session, 'read', ctx))) return false;
      // 送る直前に同期的に期限を確かめる (確認から送信のあいだに期限を過ぎた要求を送らない)
      if (this.now() >= ctx.deadline) return false;
      return this.send(session, message);
    });
  }

  /** 応答を、上限のバイト数の中で組み立てて送る。大きすぎるものは内容を載せず、エラーに置き換える */
  private async reply(session: Session, id: string, body: RpcOutcome, ctx: RpcContext): Promise<void> {
    let message: ExtensionToHostMessage;
    try {
      message = { type: 'rpc_response', id, ...body } as ExtensionToHostMessage;
      if (exceedsUtf8Bytes(JSON.stringify(message), MCP_RESPONSE_MAX_BYTES)) {
        message = {
          type: 'rpc_response',
          id,
          ok: false,
          error: { code: 'INTERNAL_ERROR', message: RESPONSE_TOO_LARGE_MESSAGE },
        } as ExtensionToHostMessage;
      }
    } catch {
      message = {
        type: 'rpc_response',
        id,
        ok: false,
        error: { code: 'INTERNAL_ERROR', message: 'internal error' },
      } as ExtensionToHostMessage;
    }
    await this.sendGuarded(session, message, ctx);
  }

  private async handleRpc(session: Session, req: McpRpcRequestMessage): Promise<void> {
    // 受け取った瞬間に、構成が反映済みでなければ、処理を始めずに捨てる (旧構成のホストとのやり取りを続けない)
    if (!session.ready || !this.isCurrent(session)) return;
    const now = this.now();
    const localDeadline = now + (this.deps.rpcTimeoutMs ?? MCP_RPC_TIMEOUT_MS);
    // ホストが付けた期限 (Epoch ms) があれば、拡張側の期限と短い方を採る。ホストが待つのをやめた要求を保存しないため
    const deadline = typeof req.deadlineMs === 'number' && Number.isFinite(req.deadlineMs)
      ? Math.min(req.deadlineMs, localDeadline)
      : localDeadline;
    // 受け取った時点で期限を過ぎていれば、保存も応答もせず捨てる
    if (now >= deadline) return;
    const ctx: RpcContext = { configEpoch: session.configEpoch, tokenEpoch: session.tokenEpoch, deadline };
    const raw: unknown = req.params === undefined ? {} : req.params;
    if (!isPlainObject(raw)) {
      await this.reply(session, req.id, { ok: false, error: { code: 'INVALID_PARAMS', message: invalid().message } }, ctx);
      return;
    }
    try {
      const result = await this.dispatch(session, req, raw, ctx);
      await this.reply(session, req.id, { ok: true, result }, ctx);
    } catch (e) {
      await this.reply(session, req.id, { ok: false, error: toRpcError(e) }, ctx);
    }
  }

  private async dispatch(session: Session, req: McpRpcRequestMessage, p: Record<string, unknown>, ctx: RpcContext): Promise<unknown> {
    switch (req.method) {
      case 'list_accounts':
        return { accounts: await this.listAccountSummaries() };
      case 'list_folders':
        return { folders: await this.listFolderSummaries(optionalId(p.accountId)) };
      case 'search_posts':
        return this.searchPosts(p);
      case 'get_post': {
        const accountId = requireId(p.accountId);
        const tweetId = requireId(p.tweetId);
        return { post: await this.getPost(accountId, tweetId) };
      }
      case 'export_data':
        return this.sendExport(session, req.id, ctx);
      case 'create_folder':
        return { folder: await this.createFolder(session, p, ctx) };
      case 'archive_posts':
      case 'unarchive_posts': {
        const guard = this.writeGuard(session, ctx, 'mcpAllowArchive');
        await guard();
        return changeArchiveOf(
          requireId(p.accountId),
          requireTweetIds(p.tweetIds),
          req.method === 'archive_posts',
          guard,
          () => this.assertWritable(session, ctx),
        );
      }
      case 'add_to_folders':
        return this.changeFolders(session, p, 'add', ctx);
      case 'remove_from_folders':
        return this.changeFolders(session, p, 'remove', ctx);
      default:
        throw new RpcFailure('INVALID_PARAMS');
    }
  }

  private async listAccountSummaries(): Promise<McpAccountSummary[]> {
    // フォルダ作成の先と同じアカウントの集合 (storage の listMcpAccounts) を返す
    const accounts = await listMcpAccounts();
    const folders = await listFoldersOf();
    // キーだけではアーカイブ済みか判別できない。
    const counts = new Map<string, number>();
    for (const b of await listAllBookmarks()) {
      if (!b.archived) counts.set(b.accountId, (counts.get(b.accountId) ?? 0) + 1);
    }
    return accounts.map(({ account }) => ({
      id: account.id,
      handle: account.handle,
      displayName: account.displayName,
      postCount: counts.get(account.id) ?? 0,
      folderCount: folders.filter((f) => f.accountId === account.id && f.id !== INBOX_ID).length,
    }));
  }

  private async listFolderSummaries(accountId?: string): Promise<McpFolderSummary[]> {
    const folders = (await listFoldersOf(accountId)).filter((f) => f.id !== INBOX_ID);
    // 数えるフォルダが無ければ、ブックマークは読まない
    if (folders.length === 0) return [];
    const counts = new Map<string, number>();
    for (const b of await listAllBookmarks()) {
      if (b.archived) continue;
      // 指定のアカウントのフォルダしか返さないので、他のアカウントのポストは数えない
      if (accountId !== undefined && b.accountId !== accountId) continue;
      for (const id of b.folderIds) {
        const k = bookmarkKey(b.accountId, id);
        counts.set(k, (counts.get(k) ?? 0) + 1);
      }
    }
    return folders.map((f) => toFolderSummary(f, counts.get(bookmarkKey(f.accountId ?? '', f.id)) ?? 0));
  }

  private async searchPosts(p: Record<string, unknown>): Promise<McpSearchPostsResult> {
    const accountId = optionalId(p.accountId);
    const archiveStatus = p.archiveStatus === undefined ? 'active' : p.archiveStatus;
    if (archiveStatus !== 'active' && archiveStatus !== 'archived' && archiveStatus !== 'all') throw invalid();
    const folderId = optionalString(p.folderId);
    const query = optionalText(p.query)?.toLowerCase();
    const author = optionalText(p.author)?.replace(/^@/, '').toLowerCase();
    const since = parseDate(p.since);
    const until = parseDate(p.until, true);
    if (since !== undefined && until !== undefined && since > until) throw invalid();
    const hasMedia = optionalBoolean(p.hasMedia);
    const limit = normalizeLimit(p.limit);
    const offset = parseCursor(p.cursor);

    const hasDateRange = since !== undefined || until !== undefined;

    // 要求ごとに保存から読み直す (要求をまたいでキャッシュすると、別の画面での削除などの変更通知より先に古いポストを返しうるため)。
    // 条件は 1 回の走査でまとめて見て、中間の配列は一致したものの 1 つだけにする
    const matched: Bookmark[] = [];
    for (const b of await listAllBookmarks()) {
      if (accountId !== undefined && b.accountId !== accountId) continue;
      if (archiveStatus !== 'all' && (b.archived === true) !== (archiveStatus === 'archived')) continue;
      if (folderId !== undefined && !b.folderIds.includes(folderId)) continue;
      if (query !== undefined && !b.snapshot.text.toLowerCase().includes(query)) continue;
      if (author !== undefined && !matchesAuthor(b, author)) continue;
      if (hasDateRange) {
        // 投稿日時の解釈 (Date.parse) は、期間の条件があるときだけ、1 件につき 1 回
        const time = postTime(b);
        if (since !== undefined && !(time >= since)) continue;
        if (until !== undefined && !(time <= until)) continue;
      }
      if (hasMedia !== undefined && hasAnyMedia(b.snapshot) !== hasMedia) continue;
      matched.push(b);
    }
    matched.sort(bySavedAtDesc);
    const total = matched.length;
    // 件数より後ろのカーソルは、ページ送りの途中の古い値として拒否する
    if (offset > total) throw invalid();
    const page = matched.slice(offset, offset + limit);
    const nextCursor = offset + limit < total ? String(offset + limit) : undefined;
    return { posts: page.map(toPostSummary), total, ...(nextCursor ? { nextCursor } : {}) };
  }

  private async getPost(accountId: string, tweetId: string): Promise<McpPostDetail | null> {
    const b = await getBookmarkOf(accountId, tweetId);
    if (!b) return null;
    return {
      accountId: b.accountId,
      tweetId: b.tweetId,
      folderIds: b.folderIds,
      savedAt: b.savedAt,
      archived: b.archived === true,
      archivedAt: b.archivedAt,
      snapshot: toPostSnapshot(b.snapshot),
    };
  }

  /** 書き出しの JSON を分けて送り、最後に件数を返す。ホストの上限 (MCP_EXPORT_MAX_BYTES) を超えるときは分割前に拒否する */
  private async sendExport(session: Session, id: string, ctx: RpcContext): Promise<{ chunked: true; total: number }> {
    const json = JSON.stringify(await exportData());
    const maxBytes = this.deps.exportMaxBytes ?? MCP_EXPORT_MAX_BYTES;
    if (exceedsUtf8Bytes(json, maxBytes)) {
      throw new RpcFailure('INTERNAL_ERROR', EXPORT_TOO_LARGE_MESSAGE);
    }
    // 全チャンクの配列は作らず、1 つずつ切り出して送る (送ったチャンクは次の await の間に手放せる)。
    // total はどのチャンクにも載るので、同じ分け方 (utf8ChunkRanges) で先に数えておく
    const total = countUtf8Chunks(json, MCP_EXPORT_CHUNK_BYTES);
    let index = 0;
    for (const [start, end] of utf8ChunkRanges(json, MCP_EXPORT_CHUNK_BYTES)) {
      const message: ExtensionToHostMessage = { type: 'rpc_chunk', id, index, total, data: json.slice(start, end) };
      if (!(await this.sendGuarded(session, message, ctx))) break;
      index++;
    }
    return { chunked: true, total };
  }

  private async createFolder(session: Session, p: Record<string, unknown>, ctx: RpcContext): Promise<McpFolderSummary> {
    const guard = this.writeGuard(session, ctx, 'mcpAllowWrite');
    await guard();
    const accountId = requireId(p.accountId);
    const name = optionalString(p.name);
    if (name === undefined) throw invalid();
    const parentId = optionalString(p.parentId);
    const icon = optionalString(p.icon);
    const color = optionalString(p.color);
    if (parentId) {
      const folders = await listFoldersOf(accountId);
      if (!folders.some((f) => f.id === parentId && f.id !== INBOX_ID)) {
        throw new RpcFailure('FORBIDDEN_FOLDER');
      }
      if (!canParent(folders, undefined, parentId, accountId)) {
        throw new RpcFailure('DEPTH_EXCEEDED');
      }
    }
    // 保存の直前にもアカウントの存在を確かめる (削除との競合で、消えたアカウントの下に作らないため)
    const folder = await createFolderOf(accountId, { name, icon, color, parentId }, guard, true, () => this.assertWritable(session, ctx));
    return toFolderSummary(folder, 0);
  }

  private async changeFolders(
    session: Session,
    p: Record<string, unknown>,
    mode: 'add' | 'remove',
    ctx: RpcContext,
  ): Promise<McpChangePostsResult> {
    const guard = this.writeGuard(session, ctx, 'mcpAllowWrite');
    await guard();
    const accountId = requireId(p.accountId);
    const tweetIds = requireTweetIds(p.tweetIds);
    const folderIds = requireStringArray(p.folderIds);
    return changeFoldersOf(
      accountId,
      tweetIds,
      mode === 'add' ? { add: folderIds } : { remove: folderIds },
      guard,
      () => this.assertWritable(session, ctx),
    );
  }
}
