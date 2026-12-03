/**
 * x.com / twitter.com の content script からの保存書き込みを、background service worker の
 * 同じキュー (storage.ts の serial + chrome-extension: オリジンの postshelf:storage ロック) で代理実行する。
 * MCP からの書き込みと content script からの保存・削除・フォルダ作成が並行しても、読み出しと書き込みが重ならない。
 */
import type { Bookmark } from '../shared/models';
import {
  addCollected,
  createFolderOf,
  fillMissing,
  noteAccount,
  refreshFullText,
  removeBookmarkOf,
  setBookmarkFoldersOf,
  StorageError,
  updateFolderOf,
  type FillItem,
  type StorageOpName,
  type StorageOpReply,
} from '../shared/storage';
import type { Segment } from '../shared/segments';

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

const isStr = (v: unknown): v is string => typeof v === 'string';

/** 自拡張の content script (x.com / twitter.com) または自拡張のページからの依頼だけを許可する */
export function isTrustedStorageSender(sender: chrome.runtime.MessageSender, selfId: string): boolean {
  if (!selfId || sender.id !== selfId) return false;
  if (typeof sender.url !== 'string') return false;
  try {
    const u = new URL(sender.url);
    if (u.protocol === 'chrome-extension:' && u.host === selfId) return true;
    return u.protocol === 'https:' && (u.hostname === 'x.com' || u.hostname === 'twitter.com') && sender.tab !== undefined;
  } catch {
    return false;
  }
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
      if (!isStr(p.accountId) || !isRecord(p.input) || !isStr(p.input.name)) throw new Error('invalid createFolder');
      return createFolderOf(p.accountId, p.input as { name: string; icon?: string; color?: string; parentId?: string });
    }
    case 'updateFolder': {
      if (!isStr(p.accountId) || !isStr(p.id) || !isRecord(p.patch)) throw new Error('invalid updateFolder');
      return updateFolderOf(
        p.accountId,
        p.id,
        p.patch as { name?: string; icon?: string; color?: string | null; parentId?: string | null },
      );
    }
    case 'setBookmarkFolders': {
      if (
        !isStr(p.accountId) || !isStr(p.tweetId)
        || !Array.isArray(p.folderIds) || !p.folderIds.every(isStr)
        || !isRecord(p.snapshot)
      ) {
        throw new Error('invalid setBookmarkFolders');
      }
      return setBookmarkFoldersOf(
        p.accountId,
        p.tweetId,
        p.folderIds as string[],
        p.snapshot as unknown as Bookmark['snapshot'],
      );
    }
    case 'removeBookmark': {
      if (!isStr(p.accountId) || !isStr(p.tweetId)) throw new Error('invalid removeBookmark');
      await removeBookmarkOf(p.accountId, p.tweetId);
      return undefined;
    }
    case 'addCollected': {
      if (!isStr(p.accountId) || !Array.isArray(p.items)) throw new Error('invalid addCollected');
      const startedAt = typeof p.startedAt === 'number' ? p.startedAt : Date.now();
      return addCollected(
        p.items as { tweetId: string; snapshot?: Bookmark['snapshot'] }[],
        startedAt,
        p.accountId,
      );
    }
    case 'fillMissing': {
      if (!isStr(p.accountId) || !Array.isArray(p.items)) throw new Error('invalid fillMissing');
      return fillMissing(p.items as FillItem[], p.accountId);
    }
    case 'refreshFullText': {
      if (!isStr(p.accountId) || !isStr(p.tweetId) || !isRecord(p.full) || !isStr(p.full.text)) {
        throw new Error('invalid refreshFullText');
      }
      return refreshFullText(
        p.accountId,
        p.tweetId,
        p.full as { text: string; segments?: Segment[]; translated?: true },
      );
    }
    case 'noteAccount': {
      if (!isRecord(p.input) || !isStr(p.input.handle)) throw new Error('invalid noteAccount');
      const now = typeof p.now === 'number' ? p.now : Date.now();
      return noteAccount(p.input as { handle: string; displayName?: string; avatar?: string }, now);
    }
    default:
      throw new Error('unknown storage operation');
  }
}
