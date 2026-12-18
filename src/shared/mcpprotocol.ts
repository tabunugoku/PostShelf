/**
 * PostShelf AI エージェント連携 (MCP、v86) の共有プロトコル定義。
 * Chrome 拡張 (`src/`) と Native Messaging ホスト (`mcp/`) の両方から参照するため、
 * DOM・Chrome API・i18n には一切依存しない純粋な型と定数だけを置く。
 */

/** Chrome Native Messaging のホスト名 (変更禁止。checks.mjs でも検証する) */
export const MCP_HOST_NAME = 'com.tabunugoku.postshelf';

/** 固定の Chrome 拡張 ID (`static/manifest.json` の `key` から決まる) */
export const MCP_EXTENSION_ID = 'aglgbnegdnodlmbmlfmaagjkneokagnc';

/** Native Messaging プロトコルのバージョン */
export const MCP_PROTOCOL_VERSION = 1;

/** MCP HTTP サーバーの既定ポートと許容範囲 (非特権ポートのみ) */
export const MCP_DEFAULT_PORT = 17322;
export const MCP_MIN_PORT = 1024;
export const MCP_MAX_PORT = 65535;

/** `search_posts` の件数上限と既定値 */
export const MCP_SEARCH_DEFAULT_LIMIT = 50;
export const MCP_SEARCH_MAX_LIMIT = 200;

/** 書き込みツールで 1 回に扱えるポスト数の上限 */
export const MCP_WRITE_MAX_POSTS = 500;

/** ホスト → 拡張の 1 RPC 要求のタイムアウト (ms) */
export const MCP_RPC_TIMEOUT_MS = 10_000;

/** ホスト → 拡張の 1 メッセージの上限 (Chrome 仕様の 1 MB) */
export const MCP_HOST_TO_EXT_MAX_BYTES = 1024 * 1024;

/**
 * 全件書き出し (`postshelf://export`) の JSON の UTF-8 バイト数の上限 (100 MiB)。
 * JSON-RPC 応答でエスケープされても stdio 中継の 256 MiB 上限に収まるよう、拡張側とホスト側で同じ上限を共有する。
 */
export const MCP_EXPORT_MAX_BYTES = 100 * 1024 * 1024;

// ---- 共有データ型 (JSON シリアライズ可能) ----

/** `list_accounts` が返すアカウントの要約 */
export interface McpAccountSummary {
  id: string;
  handle: string;
  displayName?: string;
  postCount: number;
  folderCount: number;
}

/** `list_folders`・`create_folder` が返すフォルダの情報 */
export interface McpFolderSummary {
  id: string;
  accountId: string;
  name: string;
  parentId?: string;
  order: number;
  postCount: number;
}

/** `search_posts` の入力パラメータ */
export interface McpSearchPostsParams {
  accountId?: string;
  folderId?: string;
  archiveStatus?: 'active' | 'archived' | 'all';
  query?: string;
  author?: string;
  since?: string;
  until?: string;
  hasMedia?: boolean;
  limit?: number;
  cursor?: string;
}

/** `search_posts` が返す 1 ポストの要約 */
export interface McpPostSummary {
  accountId: string;
  tweetId: string;
  folderIds: string[];
  savedAt: number;
  archived: boolean;
  archivedAt?: number;
  text: string;
  author: string;
  handle: string;
  createdAt?: string;
  url: string;
  mediaCount: number;
  hasVideo?: boolean;
  hasLink?: boolean;
  hasQuote: boolean;
  truncated?: boolean;
  translated?: true;
}

/** `search_posts` の戻り値 */
export interface McpSearchPostsResult {
  posts: McpPostSummary[];
  total: number;
  nextCursor?: string;
}

/** 本文の装飾・リンク断片 (`src/shared/segments.ts` と互換) */
export type McpSegment =
  | { type: 'text'; text: string }
  | { type: 'link'; text: string; url: string };

/** 引用元ポストの項目 (`src/shared/models.ts` の QuoteSnapshot と互換) */
export interface McpQuoteDetail {
  author: string;
  handle: string;
  avatar?: string;
  text: string;
  segments?: McpSegment[];
  media: string[];
  createdAt?: string;
  url?: string;
  translated?: true;
  hasVideo?: true;
  videoPoster?: string;
}

/** `get_post` が返す 1 ポストの全項目 (`src/shared/models.ts` の Bookmark と互換) */
export interface McpPostDetail {
  accountId: string;
  tweetId: string;
  folderIds: string[];
  savedAt: number;
  archived: boolean;
  archivedAt?: number;
  snapshot: {
    text: string;
    author: string;
    handle: string;
    avatar?: string;
    media: string[];
    createdAt?: string;
    url: string;
    hasVideo?: boolean;
    hasLink?: boolean;
    videoPoster?: string;
    truncated?: boolean;
    translated?: true;
    segments?: McpSegment[];
    quote?: McpQuoteDetail;
  };
}

/** `create_folder` の入力パラメータ */
export interface McpCreateFolderParams {
  accountId: string;
  name: string;
  parentId?: string;
  icon?: string;
  color?: string;
}

/** アーカイブと解除の対象 */
export interface McpChangeArchiveParams {
  accountId: string;
  tweetIds: string[];
}

/** フォルダ分けの対象と所属先 */
export interface McpChangeFoldersParams extends McpChangeArchiveParams {
  folderIds: string[];
}

/** フォルダ分け・アーカイブ・解除の結果 */
export interface McpChangePostsResult {
  updated: number;
  missingTweetIds: string[];
}

/** 分割応答が完了したことを示す RPC 結果 */
export interface McpChunkedResult {
  chunked: true;
  total: number;
}

// ---- RPC メソッド・エラー定義 ----

/** ホスト → 拡張の RPC メソッドごとのパラメータと結果の対応表 */
export interface McpRpcMap {
  list_accounts: {
    params: Record<string, never>;
    result: { accounts: McpAccountSummary[] };
  };
  list_folders: {
    params: { accountId?: string };
    result: { folders: McpFolderSummary[] };
  };
  search_posts: {
    params: McpSearchPostsParams;
    result: McpSearchPostsResult;
  };
  get_post: {
    params: { accountId: string; tweetId: string };
    result: { post: McpPostDetail | null };
  };
  export_data: {
    params: Record<string, never>;
    result: McpChunkedResult;
  };
  create_folder: {
    params: McpCreateFolderParams;
    result: { folder: McpFolderSummary };
  };
  archive_posts: {
    params: McpChangeArchiveParams;
    result: McpChangePostsResult;
  };
  unarchive_posts: {
    params: McpChangeArchiveParams;
    result: McpChangePostsResult;
  };
  add_to_folders: {
    params: McpChangeFoldersParams;
    result: McpChangePostsResult;
  };
  remove_from_folders: {
    params: McpChangeFoldersParams;
    result: McpChangePostsResult;
  };
}

export type McpRpcMethod = keyof McpRpcMap;

/** アカウント・ポストの ID として使えるか (空でなく、':' を含まない文字列。保存キー bm:<accountId>:<tweetId> を壊さないため) */
export function isValidMcpId(id: unknown): id is string {
  return typeof id === 'string' && id !== '' && !id.includes(':');
}

/** フォルダ ID として使えるか (空でない文字列。JSON インポートで入った ':' を含む ID も検索・仕分け・親指定で使えるようにする) */
export function isValidMcpFolderId(id: unknown): id is string {
  return typeof id === 'string' && id !== '';
}

const MCP_PROFILE_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Chrome プロファイル識別子 (UUID 形式のみ。ホスト側の設定ファイル名 config-<profileId>.json に安全に使える形に限る) */
export function isValidMcpProfileId(id: unknown): id is string {
  return typeof id === 'string' && MCP_PROFILE_ID_PATTERN.test(id);
}

export type McpRpcErrorCode =
  | 'WRITE_DISABLED'
  | 'INVALID_PARAMS'
  | 'NOT_FOUND'
  | 'FORBIDDEN_FOLDER'
  | 'DEPTH_EXCEEDED'
  | 'INTERNAL_ERROR';

export interface McpRpcError {
  code: McpRpcErrorCode;
  message: string;
}

// ---- Native Messaging のメッセージ型 ----

/** ホスト側 HTTP サーバーの実行状態 */
export type McpHostRuntimeState = 'listening' | 'port_in_use' | 'error';

/** ホスト → 拡張: RPC 要求 */
export type McpRpcRequestMessage<M extends McpRpcMethod = McpRpcMethod> = {
  [K in M]: {
    type: 'rpc_request';
    id: string;
    method: K;
    params: McpRpcMap[K]['params'];
    /** ホスト側の RPC タイムアウト絶対期限 (Epoch ms)。拡張側はこれを超えた保存・送信を中断する */
    deadlineMs?: number;
  };
}[M];

/** ホスト → 拡張: 状態通知 (token は拡張のメモリ表示専用。storage には保存しない) */
export interface McpHostStatusMessage {
  type: 'host_status';
  /** 対応する config / rotate_token 要求の ID (古い応答や遅延通知の区別に使う) */
  requestId?: string;
  /** このホストが認証に使っている Chrome プロファイル識別子 (旧ホストとの不整合を検出するためにエコーする) */
  profileId?: string;
  state: McpHostRuntimeState;
  port: number;
  urls: string[];
  token?: string;
  tailscaleIps?: string[];
  tailscaleDnsName?: string;
  message?: string;
}

/** ホスト → 拡張の全メッセージ */
export type HostToExtensionMessage = McpRpcRequestMessage | McpHostStatusMessage;

/** 拡張 → ホスト: 初期設定・設定変更 */
export interface McpConfigMessage {
  type: 'config';
  /** この設定反映に対応する host_status を照合するための要求 ID */
  requestId?: string;
  /** Chrome プロファイルごとに Bearer トークンを分離する識別子 (UUID 必須。共通 config.json へのフォールバックを防ぐ) */
  profileId: string;
  protocolVersion: number;
  port: number;
  tailscale: boolean;
}

/** 拡張 → ホスト: Bearer トークンの再生成要求 */
export interface McpRotateTokenMessage {
  type: 'rotate_token';
  id: string;
}

/** 拡張 → ホスト: 分割応答の 1 チャンク (export_data 等で 64 MB 上限を避けるため) */
export interface McpRpcChunkMessage {
  type: 'rpc_chunk';
  id: string;
  index: number;
  total: number;
  data: string;
}

/** 拡張 → ホスト: RPC 応答 */
export type McpRpcResponseMessage =
  | {
    type: 'rpc_response';
    id: string;
    ok: true;
    result: McpRpcMap[McpRpcMethod]['result'];
  }
  | {
    type: 'rpc_response';
    id: string;
    ok: false;
    error: McpRpcError;
  };

/** 拡張 → ホストの全メッセージ */
export type ExtensionToHostMessage =
  | McpConfigMessage
  | McpRotateTokenMessage
  | McpRpcChunkMessage
  | McpRpcResponseMessage;

// ---- 拡張内部 (service worker ↔ 管理画面) の状態・メッセージ型 ----

export type McpConnectionState =
  | 'disabled'
  | 'permission_missing'
  | 'connecting'
  | 'connected'
  | 'host_not_installed'
  | 'port_in_use'
  | 'error';

/** errorMessage の内部コード: 起動中の service worker に Native Messaging の API が無い (ホストの未登録とは別) */
export const MCP_API_UNAVAILABLE_MESSAGE = 'native messaging api unavailable';
/** errorMessage の内部コード: ホストの起動で同期の例外が出た (ホストの未登録とは別) */
export const MCP_CONNECT_FAILED_MESSAGE = 'connectNative failed';
/** errorMessage の内部コード: ホストが profileId をエコーしない (旧版などの非互換) */
export const MCP_INCOMPATIBLE_HOST_MESSAGE = 'incompatible host';

/** 管理画面に表示する接続状態 (token は service worker のメモリにのみ保持し、storage には保存しない) */
export interface McpBridgeStatus {
  state: McpConnectionState;
  port: number;
  urls: string[];
  token?: string;
  tailscaleIps?: string[];
  tailscaleDnsName?: string;
  errorMessage?: string;
  /** 直近のトークン作り直し失敗の理由 (構成切替の成功と独立して保持し、次の作り直し成功・切断で消す) */
  rotateError?: string;
}

/** 管理画面 → service worker の制御メッセージ */
export type McpControlMessage =
  | { type: 'mcpStatus' }
  | { type: 'mcpConnect'; /** true のときだけ既存ポートを閉じて強制再接続する (既定は未接続時のみ接続) */ force?: boolean }
  | { type: 'mcpDisconnect' }
  | { type: 'mcpRotateToken' };
