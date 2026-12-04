/**
 * x.com / twitter.com の content script からの保存書き込みを、background service worker の
 * 同じキュー (storage.ts の serial + chrome-extension: オリジンの postshelf:storage ロック) で代理実行する。
 * MCP からの書き込みと content script からの保存・削除・フォルダ作成が並行しても、読み出しと書き込みが重ならない。
 */
import type { Bookmark } from '../shared/models';
import { isValidMcpId } from '../shared/mcpprotocol';
import {
  addCollected,
  cleanQuote,
  createFolderOf,
  fillMissing,
  noteAccount,
  patchBookmarkFoldersOf,
  refreshFullText,
  removeBookmarkOf,
  setBookmarkFoldersOf,
  StorageError,
  updateFolderOf,
  type FillItem,
  type StorageOpName,
  type StorageOpReply,
} from '../shared/storage';
import { sanitizeSegments, type Segment } from '../shared/segments';

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

const isStr = (v: unknown): v is string => typeof v === 'string';
const isOptStr = (v: unknown): v is string | undefined => v === undefined || isStr(v);
const isOptNullableStr = (v: unknown): v is string | null | undefined => v === undefined || v === null || isStr(v);
const isStrArray = (v: unknown): v is string[] => Array.isArray(v) && v.every(isStr);
const X_STATUS_URL = /^https:\/\/(x|twitter)\.com\//i;

/** manifest の content_scripts (https://x.com/*・https://twitter.com/*) のタブから来た自拡張の依頼だけを許可する */
export function isTrustedStorageSender(sender: chrome.runtime.MessageSender, selfId: string): boolean {
  if (!selfId || sender.id !== selfId) return false;
  if (sender.tab === undefined || typeof sender.url !== 'string') return false;
  try {
    const u = new URL(sender.url);
    return u.protocol === 'https:' && (u.hostname === 'x.com' || u.hostname === 'twitter.com');
  } catch {
    return false;
  }
}

/** segments の全要素が既存サニタイザを通る有効な部品かを検証する */
function isValidSegments(v: unknown): boolean {
  if (!Array.isArray(v)) return false;
  if (v.length === 0) return true;
  const cleaned = sanitizeSegments(v);
  return cleaned !== undefined && cleaned.length === v.length;
}

/** Bookmark['snapshot'] の必須項目と入れ子 (segments / quote) を検証する */
function isValidSnapshot(v: unknown): v is Bookmark['snapshot'] {
  if (!isRecord(v)) return false;
  return (
    isStr(v.text)
    && isStr(v.author)
    && isStr(v.handle)
    && isStr(v.url) && X_STATUS_URL.test(v.url)
    && isStrArray(v.media)
    && isOptStr(v.avatar)
    && isOptStr(v.createdAt)
    && isOptStr(v.videoPoster)
    && (v.hasVideo === undefined || typeof v.hasVideo === 'boolean')
    && (v.hasLink === undefined || typeof v.hasLink === 'boolean')
    && (v.truncated === undefined || typeof v.truncated === 'boolean')
    && (v.translated === undefined || v.translated === true)
    && (v.segments === undefined || isValidSegments(v.segments))
    && (v.quote === undefined || cleanQuote(v.quote) !== undefined)
  );
}

/** fillMissing の 1 要素の snapshot (FillView) の必須項目 (author / handle / media) と入れ子を検証する */
function isValidFillView(v: unknown): boolean {
  if (!isRecord(v)) return false;
  return (
    isStr(v.author)
    && isStr(v.handle)
    && isStrArray(v.media)
    && isOptStr(v.avatar)
    && (v.hasVideo === undefined || typeof v.hasVideo === 'boolean')
    && (v.hasLink === undefined || typeof v.hasLink === 'boolean')
    && isOptStr(v.videoPoster)
    && isOptStr(v.createdAt)
    && (v.quote === undefined || cleanQuote(v.quote) !== undefined)
  );
}

/** 代理実行する操作の本体。service worker 内で実行することで、MCP・管理画面と同じロックに入る */
export async function handleStorageOp(op: unknown, payload: unknown): Promise<StorageOpReply> {
  if (!isStr(op) || !isRecord(payload)) {
    return { ok: false, message: 'invalid storage operation' };
  }
  try {
    const value = await dispatchStorageOp(op as StorageOpName, payload);
    return { ok: true, value };
  } catch (error) {
    if (error instanceof StorageError) {
      return { ok: false, message: error.message, storageError: true };
    }
    return { ok: false, message: error instanceof Error ? error.message : String(error) };
  }
}

async function dispatchStorageOp(op: StorageOpName, p: Record<string, unknown>): Promise<unknown> {
  switch (op) {
    case 'createFolder': {
      if (
        !isValidMcpId(p.accountId)
        || !isRecord(p.input)
        || !isStr(p.input.name)
        || !isOptStr(p.input.icon)
        || !isOptStr(p.input.color)
        || !isOptStr(p.input.parentId)
      ) {
        throw new Error('invalid createFolder');
      }
      return createFolderOf(p.accountId, {
        name: p.input.name,
        ...(p.input.icon !== undefined ? { icon: p.input.icon } : {}),
        ...(p.input.color !== undefined ? { color: p.input.color } : {}),
        ...(p.input.parentId !== undefined ? { parentId: p.input.parentId } : {}),
      });
    }
    case 'updateFolder': {
      if (
        !isValidMcpId(p.accountId)
        || !isStr(p.id) || p.id === ''
        || !isRecord(p.patch)
        || !isOptStr(p.patch.name)
        || !isOptStr(p.patch.icon)
        || !isOptNullableStr(p.patch.color)
        || !isOptNullableStr(p.patch.parentId)
      ) {
        throw new Error('invalid updateFolder');
      }
      return updateFolderOf(
        p.accountId,
        p.id,
        p.patch as { name?: string; icon?: string; color?: string | null; parentId?: string | null },
      );
    }
    case 'setBookmarkFolders': {
      if (
        !isValidMcpId(p.accountId)
        || !isValidMcpId(p.tweetId)
        || !isStrArray(p.folderIds)
        || !isValidSnapshot(p.snapshot)
      ) {
        throw new Error('invalid setBookmarkFolders');
      }
      return setBookmarkFoldersOf(p.accountId, p.tweetId, p.folderIds, p.snapshot);
    }
    case 'patchBookmarkFolders': {
      if (
        !isValidMcpId(p.accountId)
        || !isValidMcpId(p.tweetId)
        || !isRecord(p.change)
        || (p.change.add !== undefined && !isStrArray(p.change.add))
        || (p.change.remove !== undefined && !isStrArray(p.change.remove))
        || !isValidSnapshot(p.snapshot)
      ) {
        throw new Error('invalid patchBookmarkFolders');
      }
      return patchBookmarkFoldersOf(
        p.accountId,
        p.tweetId,
        {
          ...(p.change.add ? { add: p.change.add as string[] } : {}),
          ...(p.change.remove ? { remove: p.change.remove as string[] } : {}),
        },
        p.snapshot,
      );
    }
    case 'removeBookmark': {
      if (!isValidMcpId(p.accountId) || !isValidMcpId(p.tweetId)) throw new Error('invalid removeBookmark');
      await removeBookmarkOf(p.accountId, p.tweetId);
      return undefined;
    }
    case 'addCollected': {
      if (!isValidMcpId(p.accountId) || !Array.isArray(p.items)) throw new Error('invalid addCollected');
      for (const item of p.items) {
        if (!isRecord(item) || !isValidMcpId(item.tweetId) || (item.snapshot !== undefined && !isValidSnapshot(item.snapshot))) {
          throw new Error('invalid addCollected item');
        }
      }
      const startedAt = typeof p.startedAt === 'number' && Number.isFinite(p.startedAt) ? p.startedAt : Date.now();
      return addCollected(
        p.items as { tweetId: string; snapshot?: Bookmark['snapshot'] }[],
        startedAt,
        p.accountId,
      );
    }
    case 'fillMissing': {
      if (!isValidMcpId(p.accountId) || !Array.isArray(p.items)) throw new Error('invalid fillMissing');
      for (const item of p.items) {
        if (!isRecord(item) || !isValidMcpId(item.tweetId) || (item.snapshot !== undefined && !isValidFillView(item.snapshot))) {
          throw new Error('invalid fillMissing item');
        }
      }
      return fillMissing(p.items as FillItem[], p.accountId);
    }
    case 'refreshFullText': {
      if (
        !isValidMcpId(p.accountId)
        || !isValidMcpId(p.tweetId)
        || !isRecord(p.full)
        || !isStr(p.full.text)
        || (p.full.segments !== undefined && !isValidSegments(p.full.segments))
        || (p.full.translated !== undefined && p.full.translated !== true)
      ) {
        throw new Error('invalid refreshFullText');
      }
      return refreshFullText(
        p.accountId,
        p.tweetId,
        p.full as { text: string; segments?: Segment[]; translated?: true },
      );
    }
    case 'noteAccount': {
      if (
        !isRecord(p.input)
        || !isStr(p.input.handle)
        || !isOptStr(p.input.displayName)
        || !isOptStr(p.input.avatar)
      ) {
        throw new Error('invalid noteAccount');
      }
      const now = typeof p.now === 'number' && Number.isFinite(p.now) ? p.now : Date.now();
      return noteAccount(
        {
          handle: p.input.handle,
          ...(p.input.displayName !== undefined ? { displayName: p.input.displayName } : {}),
          ...(p.input.avatar !== undefined ? { avatar: p.input.avatar } : {}),
        },
        now,
      );
    }
    default:
      throw new Error('unknown storage operation');
  }
}
