/**
 * x.com / twitter.com の content script からの保存書き込みを、background service worker の
 * 同じキュー (storage.ts の serial + chrome-extension: オリジンの postshelf:storage ロック) で代理実行する。
 * MCP からの書き込みと content script からの保存・削除・フォルダ作成が並行しても、読み出しと書き込みが重ならない。
 */
import type { Bookmark } from '../shared/models';
import { browserLibrary } from '../shared/browserLibrary';
import { isValidMcpId } from '../shared/mcpprotocol';
import {
  addCollected,
  repairCollected,
  cleanQuote,
  cleanSnapshot,
  fillMissing,
  noteAccount,
  patchBookmarkFoldersOf,
  refreshFullText,
  removeBookmarkOf,
  StorageError,
  updateFolderOf,
  type FillItem,
  type FillView,
  type StorageOpName,
  type StorageOpReply,
} from '../shared/storage';
import { isXImageUrl } from '../shared/media';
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

/** segments の全要素が既存サニタイザを通る有効な部品かを検証し、正規化済み配列を返す (不正なら undefined) */
function parseValidSegments(v: unknown): Segment[] | undefined {
  if (!Array.isArray(v)) return undefined;
  if (v.length === 0) return [];
  const cleaned = sanitizeSegments(v);
  return cleaned !== undefined && cleaned.length === v.length ? cleaned : undefined;
}

/** Bookmark['snapshot'] の必須項目と入れ子を検証し、サニタイズ済みの正規化オブジェクトを返す (不正なら undefined) */
function parseValidSnapshot(v: unknown): Bookmark['snapshot'] | undefined {
  if (!isRecord(v)) return undefined;
  if (
    !isStr(v.text)
    || !isStr(v.author)
    || !isStr(v.handle)
    || !isStr(v.url) || !X_STATUS_URL.test(v.url)
    || !isStrArray(v.media)
    || !isOptStr(v.avatar)
    || !isOptStr(v.createdAt)
    || !isOptStr(v.videoPoster)
    || (v.hasVideo !== undefined && typeof v.hasVideo !== 'boolean')
    || (v.hasLink !== undefined && typeof v.hasLink !== 'boolean')
    || (v.truncated !== undefined && typeof v.truncated !== 'boolean')
    || (v.translated !== undefined && v.translated !== true)
  ) {
    return undefined;
  }
  // segments / quote は任意項目。cleanSnapshot と同じく、上限超えや不正形ならその項目だけを落として本文の保存を続ける。
  // ここで 1 回だけ検証し、cleanSnapshot には渡さない (同じ検証を 2 回走らせない)
  const segments = v.segments === undefined ? undefined : parseValidSegments(v.segments);
  const quote = v.quote === undefined ? undefined : cleanQuote(v.quote);
  // 余分な未知プロパティや不正 URL を落とすため、ホワイトリストの項目だけを cleanSnapshot へ通す
  const { truncated, translated, ...head } = cleanSnapshot({
    text: v.text,
    author: v.author,
    handle: v.handle,
    url: v.url,
    media: v.media,
    ...(v.avatar !== undefined ? { avatar: v.avatar } : {}),
    ...(v.createdAt !== undefined ? { createdAt: v.createdAt } : {}),
    ...(v.videoPoster !== undefined ? { videoPoster: v.videoPoster } : {}),
    ...(v.hasVideo !== undefined ? { hasVideo: v.hasVideo } : {}),
    ...(v.hasLink !== undefined ? { hasLink: v.hasLink } : {}),
    ...(v.truncated !== undefined ? { truncated: v.truncated } : {}),
    ...(v.translated === true ? { translated: true } : {}),
  });
  // 項目の並びは cleanSnapshot と同じにする。空の segments は cleanSnapshot と同じく保存しない
  return {
    ...head,
    ...(segments !== undefined && segments.length > 0 ? { segments } : {}),
    ...(truncated !== undefined ? { truncated } : {}),
    ...(quote !== undefined ? { quote } : {}),
    ...(translated === true ? { translated: true } : {}),
  };
}

/** fillMissing の 1 要素の snapshot (FillView) を検証し、サニタイズ済みの正規化オブジェクトを返す (不正なら undefined) */
function parseValidFillView(v: unknown): FillView | undefined {
  if (!isRecord(v)) return undefined;
  if (
    !isStr(v.author)
    || !isStr(v.handle)
    || !isStrArray(v.media)
    || !isOptStr(v.avatar)
    || (v.hasVideo !== undefined && typeof v.hasVideo !== 'boolean')
    || (v.hasLink !== undefined && typeof v.hasLink !== 'boolean')
    || !isOptStr(v.videoPoster)
    || !isOptStr(v.createdAt)
  ) {
    return undefined;
  }
  const quote = v.quote === undefined ? undefined : cleanQuote(v.quote);
  return {
    author: v.author,
    handle: v.handle,
    media: v.media.filter(isXImageUrl),
    ...(isXImageUrl(v.avatar) ? { avatar: v.avatar } : {}),
    ...(v.hasVideo !== undefined ? { hasVideo: v.hasVideo } : {}),
    ...(v.hasLink !== undefined ? { hasLink: v.hasLink } : {}),
    ...(isXImageUrl(v.videoPoster) ? { videoPoster: v.videoPoster } : {}),
    ...(v.createdAt !== undefined ? { createdAt: v.createdAt } : {}),
    ...(quote !== undefined ? { quote } : {}),
  };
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
      return browserLibrary(p.accountId).createFolder({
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
      const snapshot = parseValidSnapshot(p.snapshot);
      if (!isValidMcpId(p.accountId) || !isValidMcpId(p.tweetId) || !isStrArray(p.folderIds) || !snapshot) {
        throw new Error('invalid setBookmarkFolders');
      }
      return browserLibrary(p.accountId).save({ tweetId: p.tweetId, folderIds: p.folderIds, snapshot });
    }
    case 'patchBookmarkFolders': {
      const snapshot = parseValidSnapshot(p.snapshot);
      const validGen = p.expectedGen === undefined
        || (typeof p.expectedGen === 'string' && p.expectedGen.length > 0 && p.expectedGen.length <= 128);
      if (
        !isValidMcpId(p.accountId)
        || !isValidMcpId(p.tweetId)
        || !isRecord(p.change)
        || (p.change.add !== undefined && !isStrArray(p.change.add))
        || (p.change.remove !== undefined && !isStrArray(p.change.remove))
        || !validGen
        || !snapshot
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
        snapshot,
        p.expectedGen as string | undefined,
      );
    }
    case 'removeBookmark': {
      const validGen = p.expectedGen === undefined
        || (typeof p.expectedGen === 'string' && p.expectedGen.length > 0 && p.expectedGen.length <= 128);
      if (!isValidMcpId(p.accountId) || !isValidMcpId(p.tweetId) || !validGen) {
        throw new Error('invalid removeBookmark');
      }
      return removeBookmarkOf(p.accountId, p.tweetId, p.expectedGen as string | undefined);
    }
    case 'repairCollected': {
      if (!isValidMcpId(p.accountId) || !Array.isArray(p.items)) throw new Error('invalid repairCollected');
      const items = p.items.map((item) => {
        if (!isRecord(item) || !isValidMcpId(item.tweetId) || !isOptStr(item.legacyText)) {
          throw new Error('invalid repairCollected item');
        }
        const snapshot = parseValidSnapshot(item.snapshot);
        if (!snapshot) throw new Error('invalid repairCollected snapshot');
        return {
          tweetId: item.tweetId,
          snapshot,
          legacyText: item.legacyText as string | undefined,
          ...(item.quoteAuthorBadge === true ? { quoteAuthorBadge: true as const } : {}),
          ...(item.originalPreview === true ? { originalPreview: true as const } : {}),
        };
      });
      return repairCollected(items, p.accountId);
    }
    case 'addCollected': {
      if (!isValidMcpId(p.accountId) || !Array.isArray(p.items)) throw new Error('invalid addCollected');
      const cleanedItems: Parameters<typeof addCollected>[0] = [];
      for (const item of p.items) {
        if (!isRecord(item) || !isValidMcpId(item.tweetId)) throw new Error('invalid addCollected item');
        const snap = item.snapshot === undefined ? undefined : parseValidSnapshot(item.snapshot);
        if (item.snapshot !== undefined && !snap) throw new Error('invalid addCollected item');
        const entry: typeof cleanedItems[number] = { tweetId: item.tweetId };
        if (snap) entry.snapshot = snap;
        if (item.listIndex === cleanedItems.length) entry.listIndex = cleanedItems.length;
        cleanedItems.push(entry);
      }
      const startedAt = typeof p.startedAt === 'number' && Number.isFinite(p.startedAt) ? p.startedAt : Date.now();
      return addCollected(cleanedItems, startedAt, p.accountId);
    }
    case 'fillMissing': {
      if (!isValidMcpId(p.accountId) || !Array.isArray(p.items)) throw new Error('invalid fillMissing');
      const cleanedItems: FillItem[] = [];
      for (const item of p.items) {
        if (!isRecord(item) || !isValidMcpId(item.tweetId)) throw new Error('invalid fillMissing item');
        const snap = item.snapshot === undefined ? undefined : parseValidFillView(item.snapshot);
        if (item.snapshot !== undefined && !snap) throw new Error('invalid fillMissing item');
        cleanedItems.push(snap ? { tweetId: item.tweetId, snapshot: snap } : { tweetId: item.tweetId });
      }
      return fillMissing(cleanedItems, p.accountId);
    }
    case 'refreshFullText': {
      if (
        !isValidMcpId(p.accountId)
        || !isValidMcpId(p.tweetId)
        || !isRecord(p.full)
        || !isStr(p.full.text)
        || (p.full.translated !== undefined && p.full.translated !== true)
      ) {
        throw new Error('invalid refreshFullText');
      }
      // segments が上限超え等で不正な場合も、全文 text の保存自体は通す
      const segments = p.full.segments === undefined ? undefined : parseValidSegments(p.full.segments);
      return refreshFullText(p.accountId, p.tweetId, {
        text: p.full.text,
        ...(segments !== undefined && segments.length > 0 ? { segments } : {}),
        ...(p.full.translated === true ? { translated: true } : {}),
      });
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
