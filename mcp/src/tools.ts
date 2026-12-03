import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';
import {
  MCP_SEARCH_MAX_LIMIT,
  MCP_WRITE_MAX_POSTS,
  type McpRpcMap,
  type McpRpcMethod,
} from '../../src/shared/mcpprotocol.js';
import { RpcFailure } from './native.js';

/** 拡張へ RPC を送る関数。戻り値は拡張の応答 (分割応答は組み立て済み) */
export type RpcCall = <M extends McpRpcMethod>(method: M, params: McpRpcMap[M]['params']) => Promise<unknown>;

const accountId = z.string().min(1).max(200);
const folderId = z.string().min(1).max(200);
/** ポストの tweetId は数字だけの文字列 (Snowflake ID) */
const tweetId = z.string().regex(/^\d{1,30}$/, 'tweetId は数字だけの文字列にしてください');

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

/** RPC を呼び、成功なら JSON、失敗なら isError の応答を返す */
async function callTool(rpc: RpcCall, method: McpRpcMethod, params: unknown): Promise<CallToolResult> {
  try {
    return asText(await rpc(method, params as never));
  } catch (error) {
    return asError(error);
  }
}

/**
 * MCP のツールとリソースを登録する。入力は zod で厳密に検証し、余分なキーは拒否する。
 * 書き込みの許可 (設定) の判定は拡張側で行う。ここでは判定しない。
 */
export function registerTools(server: McpServer, rpc: RpcCall): void {
  server.registerTool(
    'list_accounts',
    {
      title: 'アカウントの一覧',
      description: 'PostShelf に保存されているアカウント (id・ハンドル・表示名・件数) を返します。',
      inputSchema: z.object({}).strict(),
    },
    () => callTool(rpc, 'list_accounts', {}),
  );

  server.registerTool(
    'list_folders',
    {
      title: 'フォルダの一覧',
      description: 'フォルダのツリー (id・名前・親 id・件数) を返します。accountId を省くと全アカウント分です。',
      inputSchema: z.object({ accountId: accountId.optional() }).strict(),
    },
    (args) => callTool(rpc, 'list_folders', args),
  );

  server.registerTool(
    'search_posts',
    {
      title: 'ポストの検索',
      description:
        '保存したポストを本文・投稿者・期間・フォルダ・画像の有無で絞って返します。1 回の件数は limit (最大 200) まで。続きは nextCursor を渡します。',
      inputSchema: z
        .object({
          accountId: accountId.optional(),
          folderId: folderId.optional(),
          query: z.string().max(200).optional(),
          author: z.string().max(100).optional(),
          since: z.string().max(64).optional(),
          until: z.string().max(64).optional(),
          hasMedia: z.boolean().optional(),
          limit: z.number().int().min(1).max(MCP_SEARCH_MAX_LIMIT).optional(),
          cursor: z.string().max(500).optional(),
        })
        .strict(),
    },
    (args) => callTool(rpc, 'search_posts', args),
  );

  server.registerTool(
    'get_post',
    {
      title: 'ポスト 1 件の取得',
      description: 'アカウント id とポスト id (tweetId) を指定して、保存した 1 件の全項目 (引用元を含む) を返します。',
      inputSchema: z.object({ accountId, tweetId }).strict(),
    },
    (args) => callTool(rpc, 'get_post', args),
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
        const data = await rpc('export_data', {});
        return { contents: [{ uri: uri.href, mimeType: 'application/json', text: JSON.stringify(data) }] };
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
      inputSchema: z
        .object({
          accountId,
          name: z.string().trim().min(1).max(100),
          parentId: folderId.optional(),
          icon: z.string().min(1).max(50).optional(),
          color: z.string().min(1).max(20).optional(),
        })
        .strict(),
    },
    (args) => callTool(rpc, 'create_folder', args),
  );

  const changeFoldersSchema = z
    .object({
      accountId,
      tweetIds: z.array(tweetId).min(1).max(MCP_WRITE_MAX_POSTS),
      folderIds: z.array(folderId).min(1).max(100),
    })
    .strict();

  server.registerTool(
    'add_to_folders',
    {
      title: 'フォルダへ追加',
      description: `保存済みのポストを、指定したフォルダへ入れます (1 回 ${MCP_WRITE_MAX_POSTS} 件まで)。書き込みが許可されていないと拒否されます。`,
      inputSchema: changeFoldersSchema,
    },
    (args) => callTool(rpc, 'add_to_folders', args),
  );

  server.registerTool(
    'remove_from_folders',
    {
      title: 'フォルダから外す',
      description: `保存済みのポストを、指定したフォルダから外します (1 回 ${MCP_WRITE_MAX_POSTS} 件まで)。書き込みが許可されていないと拒否されます。`,
      inputSchema: changeFoldersSchema,
    },
    (args) => callTool(rpc, 'remove_from_folders', args),
  );
}
