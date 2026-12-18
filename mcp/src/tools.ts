import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { array, boolean, enum as zEnum, number, object, string } from 'zod/v4';
import {
  isValidMcpFolderId,
  isValidMcpId,
  MCP_SEARCH_MAX_LIMIT,
  MCP_WRITE_MAX_POSTS,
  type McpRpcMap,
  type McpRpcMethod,
} from '../../src/shared/mcpprotocol.js';
import { RawJsonText, type RpcSendOptions, RpcFailure } from './native.js';

/** 拡張へ RPC を送る関数。戻り値は拡張の応答 (分割応答は組み立て済み) */
export type RpcCall = <M extends McpRpcMethod>(
  method: M,
  params: McpRpcMap[M]['params'],
  options?: RpcSendOptions,
) => Promise<unknown>;

/**
 * 1 回の要求の資格情報と応答の状態 (http.ts が作って渡す)。
 * assertAuthorized は RPC を開始する直前に呼ぶ。トークンが作り直された・接続が切れたなら例外にする。
 * releaseOnResponseDone は HTTP 応答の完了 (finish / close) で release を 1 回だけ呼ぶ。
 */
export interface RequestContext {
  assertAuthorized(): void;
  releaseOnResponseDone(release: () => void): void;
  /** クライアントの接続が既に切れているか (待機中に切れた要求の RPC を省くため) */
  isClientGone(): boolean;
  /** クライアントの接続が切れた瞬間に 1 回呼ぶ listener を登録する (待機の列から即座に外すため) */
  onClientGone(listener: () => void): void;
}

/** テストや直接の呼び出しで使う文脈。認証は常に通し、応答完了は即時とみなし、接続は切れていないとみなす */
export const NO_CONTEXT: RequestContext = {
  assertAuthorized: () => undefined,
  releaseOnResponseDone: (release) => release(),
  isClientGone: () => false,
  onClientGone: () => undefined,
};

/** 書き出しの待ち行列の最大長 (待っている要求の数)。超えたら即エラーにし、待ちが積み上がらないようにする */
export const MAX_EXPORT_QUEUE = 8;

/** アカウント・ポストの ID の形式 (空でなく ':' を含まない。拡張の保存キー bm:<accountId>:<tweetId> を壊さない) を検査する */
const mcpId = string().refine(isValidMcpId, 'ID の形式が正しくありません (空や「:」を含む値は使えません)');
const accountId = mcpId;
/** フォルダ ID の形式 (空でない文字列。JSON インポートで入った ':' を含む ID も list_folders の結果をそのまま渡せるようにする) */
const folderId = string().refine(isValidMcpFolderId, 'フォルダ ID の形式が正しくありません (空の値は使えません)');
/** ポストの tweetId。数字に限らず、保存キーを壊さない形式であればよい */
const tweetId = mcpId;

// ツールの入力スキーマ。HTTP の要求ごとに registerTools が呼ばれるので、作り直さずモジュールで 1 回だけ作る
const listAccountsSchema = object({}).strict();
const listFoldersSchema = object({ accountId: accountId.optional() }).strict();
const searchPostsSchema = object({
  accountId: accountId.optional(),
  folderId: folderId.optional(),
  archiveStatus: zEnum(['active', 'archived', 'all']).optional(),
  query: string().max(200).optional(),
  author: string().max(100).optional(),
  since: string().max(64).optional(),
  until: string().max(64).optional(),
  hasMedia: boolean().optional(),
  limit: number().int().min(1).max(MCP_SEARCH_MAX_LIMIT).optional(),
  cursor: string().max(500).optional(),
}).strict();
const getPostSchema = object({ accountId, tweetId }).strict();
const createFolderSchema = object({
  accountId,
  name: string().trim().min(1).max(100),
  parentId: folderId.optional(),
  icon: string().min(1).max(50).optional(),
  color: string().min(1).max(20).optional(),
}).strict();
const archiveSchema = object({
  accountId,
  tweetIds: array(tweetId).min(1).max(MCP_WRITE_MAX_POSTS),
}).strict();
const changeFoldersSchema = archiveSchema.extend({
  folderIds: array(folderId).min(1).max(100),
}).strict();

/** 拡張が返した値を、ツールの結果 (JSON テキスト) にする */
function asText(value: unknown): CallToolResult {
  return { content: [{ type: 'text', text: JSON.stringify(value, null, 2) }] };
}

/** 拡張の RPC エラー・通信の失敗を、エージェントが読める isError の応答にする (RPC のコードは JSON に残す) */
function asError(error: unknown): CallToolResult {
  return { content: [{ type: 'text', text: errorText(error) }], isError: true };
}

/** エラーを JSON 文字列にする。拡張のエラーはコード (WRITE_DISABLED など) を必ず含める */
export function errorText(error: unknown): string {
  if (error instanceof RpcFailure) {
    return JSON.stringify({ error: { code: error.code, message: error.message } });
  }
  const message = error instanceof Error ? error.message : String(error);
  return JSON.stringify({ error: { code: 'HOST_ERROR', message } });
}

/**
 * RPC を書く直前の確認。接続が切れた、または資格情報が無効になったなら false (書かせない)。
 * 背圧で待つ間にトークンが作り直されても、旧トークンの要求を拡張へ届けないために使う。
 */
function canStillSend(context: RequestContext): boolean {
  if (context.isClientGone()) return false;
  try {
    context.assertAuthorized();
    return true;
  } catch {
    return false;
  }
}

/**
 * RPC を呼び、成功なら JSON、失敗なら isError の応答を返す。
 * RPC を開始する直前に資格情報を確かめる (待っている間にトークンが作り直されていれば送らない)。
 */
async function callTool(
  rpc: RpcCall,
  method: McpRpcMethod,
  params: unknown,
  context: RequestContext,
): Promise<CallToolResult> {
  try {
    context.assertAuthorized();
    const value = await rpc(method, params as never, { beforeSend: () => canStillSend(context) });
    // 結果を返す直前にもう一度確かめる (処理の間にトークンが作り直されていれば、データは返さない)
    context.assertAuthorized();
    return asText(value);
  } catch (error) {
    return asError(error);
  }
}

/** 書き出しの単一実行ロックの状態。RPC 関数 (ホストで 1 つ) ごとに持つ */
interface ExportLock {
  held: boolean;
  /** 待っている要求の列 (先頭から順に、ロックを渡す)。接続が切れた要求は、ここから即座に外す */
  waiters: Array<() => void>;
}

const exportLocks = new WeakMap<RpcCall, ExportLock>();

/** 解放を 1 回だけ行う関数。待っている要求がいれば、先頭へロックを渡す */
function releaserFor(lock: ExportLock): () => void {
  let released = false;
  return () => {
    if (released) return;
    released = true;
    const next = lock.waiters.shift();
    if (next) next();
    else lock.held = false;
  };
}

/**
 * 書き出しの単一実行ロックを取る。前の書き出しが解放するまで待つ。
 * 待ちが MAX_EXPORT_QUEUE に達していれば、待たずに拒否する。待っている間に接続が切れたら、列から即座に外して拒否する
 * (自分の順番を待たずに枠を空ける)。
 */
async function acquireExportLock(rpc: RpcCall, context: RequestContext): Promise<() => void> {
  let lock = exportLocks.get(rpc);
  if (!lock) {
    lock = { held: false, waiters: [] };
    exportLocks.set(rpc, lock);
  }
  if (!lock.held) {
    lock.held = true;
    return releaserFor(lock);
  }
  if (lock.waiters.length >= MAX_EXPORT_QUEUE) {
    throw new Error('書き出しが混み合っています。少し待ってから、もう一度試してください');
  }
  if (context.isClientGone()) throw new Error('接続が切れたため、書き出しを行いません');
  const current = lock;
  await new Promise<void>((resolve, reject) => {
    const waiter = (): void => resolve();
    current.waiters.push(waiter);
    context.onClientGone(() => {
      const index = current.waiters.indexOf(waiter);
      // 既にロックを渡されていれば (列に無ければ)、何もしない
      if (index === -1) return;
      current.waiters.splice(index, 1);
      reject(new Error('接続が切れたため、書き出しを行いません'));
    });
  });
  return releaserFor(current);
}

/**
 * 書き出し (export_data) の JSON 文字列を作る。
 * ロックを取得したあとに、もう一度資格情報を確かめてから RPC を始める (待機中のローテーションで旧トークンが通らないように)。
 * ロックは HTTP 応答が完了するまで保持する (応答の送信中に次の大容量 JSON を作らせないため)。
 * 例外のときはその場で解放する。
 */
export async function readExportText(rpc: RpcCall, context: RequestContext = NO_CONTEXT): Promise<string> {
  const release = await acquireExportLock(rpc, context);
  let text: string;
  try {
    // ロックを取った直後にも、接続が切れていないか確かめる (RPC を送らない)
    if (context.isClientGone()) throw new Error('接続が切れたため、書き出しを行いません');
    context.assertAuthorized();
    // 分割応答は、native.ts が JSON.parse で正しい JSON かを確かめた文字列のまま受け取る (JSON.stringify で作り直さない)
    const data = await rpc('export_data', {}, { beforeSend: () => canStillSend(context), rawJson: true });
    // 結果を返す直前にもう一度確かめる (処理の間にトークンが作り直されていれば、データは返さない)
    context.assertAuthorized();
    text = data instanceof RawJsonText ? data.text : JSON.stringify(data);
  } catch (error) {
    release();
    throw error;
  }
  context.releaseOnResponseDone(release);
  return text;
}

/**
 * MCP のツールとリソースを登録する。入力は zod で厳密に検証し、余分なキーは拒否する。
 * 書き込みの許可 (設定) の判定は拡張側で行う。ここでは判定しない。
 */
export function registerTools(server: McpServer, rpc: RpcCall, context: RequestContext = NO_CONTEXT): void {
  server.registerTool(
    'list_accounts',
    {
      title: 'アカウントの一覧',
      description: 'PostShelf に保存されているアカウント (id・ハンドル・表示名・件数) を返します。',
      inputSchema: listAccountsSchema,
    },
    () => callTool(rpc, 'list_accounts', {}, context),
  );

  server.registerTool(
    'list_folders',
    {
      title: 'フォルダの一覧',
      description: 'フォルダのツリー (id・名前・親 id・件数) を返します。accountId を省くと全アカウント分です。',
      inputSchema: listFoldersSchema,
    },
    (args) => callTool(rpc, 'list_folders', args, context),
  );

  server.registerTool(
    'search_posts',
    {
      title: 'ポストの検索',
      description:
        '本文・投稿者・期間・フォルダ・画像の有無で絞ります。archiveStatus は active (既定)、archived (アーカイブ済み)、'
        + 'all (両方)。limit は最大 200 件。続きは nextCursor を cursor に渡します。',
      inputSchema: searchPostsSchema,
    },
    (args) => callTool(rpc, 'search_posts', args, context),
  );

  server.registerTool(
    'get_post',
    {
      title: 'ポスト 1 件の取得',
      description: 'アカウント id とポスト id (tweetId) を指定して、保存した 1 件の全項目 (アーカイブ状態・引用元を含む) を返します。',
      inputSchema: getPostSchema,
    },
    (args) => callTool(rpc, 'get_post', args, context),
  );

  server.registerResource(
    'export',
    'postshelf://export',
    {
      title: 'PostShelf の全データ (書き出し形式)',
      description: 'JSON の書き出しと同じ形の全データ。大きいので、まとめて分析するときだけ読みます。',
      mimeType: 'application/json',
    },
    async (uri) => {
      try {
        const text = await readExportText(rpc, context);
        return { contents: [{ uri: uri.href, mimeType: 'application/json', text }] };
      } catch (error) {
        // resource の読み取りは例外で失敗させる。コードはメッセージの先頭に残す
        throw new Error(errorText(error));
      }
    },
  );

  server.registerTool(
    'create_folder',
    {
      title: 'フォルダの作成',
      description: 'フォルダを 1 つ作ります。parentId を付けると子フォルダになります (3 段まで)。',
      inputSchema: createFolderSchema,
    },
    (args) => callTool(rpc, 'create_folder', args, context),
  );

  server.registerTool(
    'archive_posts',
    {
      title: 'ポストをアーカイブ',
      description: `全フォルダから外し、通常の一覧から非表示にします。アーカイブの許可が必要です (1 回 ${MCP_WRITE_MAX_POSTS} 件まで)。`,
      inputSchema: archiveSchema,
    },
    (args) => callTool(rpc, 'archive_posts', args, context),
  );

  server.registerTool(
    'unarchive_posts',
    {
      title: 'アーカイブを解除',
      description: `未分類に戻します。以前の所属は復元しません。アーカイブの許可が必要です (1 回 ${MCP_WRITE_MAX_POSTS} 件まで)。`,
      inputSchema: archiveSchema,
    },
    (args) => callTool(rpc, 'unarchive_posts', args, context),
  );

  server.registerTool(
    'add_to_folders',
    {
      title: 'フォルダへ追加',
      description: `保存済みのポストを、指定したフォルダへ入れます (1 回 ${MCP_WRITE_MAX_POSTS} 件まで)。書き込みが許可されていないと拒否されます。`,
      inputSchema: changeFoldersSchema,
    },
    (args) => callTool(rpc, 'add_to_folders', args, context),
  );

  server.registerTool(
    'remove_from_folders',
    {
      title: 'フォルダから外す',
      description: `保存済みのポストを、指定したフォルダから外します (1 回 ${MCP_WRITE_MAX_POSTS} 件まで)。書き込みが許可されていないと拒否されます。`,
      inputSchema: changeFoldersSchema,
    },
    (args) => callTool(rpc, 'remove_from_folders', args, context),
  );
}
