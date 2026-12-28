import { withAncestors } from './folderRules.ts';
import { INBOX_ID, type Bookmark, type Folder, type Snapshot } from './libraryModels.ts';

/** 所属先を選んで保存するポスト。編集開始時の所属が分かる場合は差分だけを反映する。 */
export interface SavePost {
  tweetId: string;
  folderIds: string[];
  snapshot: Snapshot;
  baseFolderIds?: string[];
}

/** フォルダを作るときに利用者が指定できる項目。 */
export type NewFolder = Pick<Folder, 'name'> & Partial<Pick<Folder, 'icon' | 'color' | 'parentId'>>;

/** 一つのアカウントに固定した読み書き。表示専用の「すべて」は含めない。 */
export interface AccountLibrary {
  folders(): Promise<Folder[]>;
  createFolder(input: NewFolder): Promise<Folder>;
  posts(): Promise<Bookmark[]>;
  savedIds(): Promise<Set<string>>;
  get(tweetId: string): Promise<Bookmark | undefined>;
  save(input: SavePost): Promise<Bookmark>;
}

/** 保存先ごとのトランザクション内で、同じアカウントの最新状態から保存内容を決める。 */
export function preparePost(accountId: string, all: Folder[], prev: Bookmark | undefined, input: SavePost): Bookmark {
  // 別アカウントの本文や引用を引き継いだり、アーカイブ済みの内容を返したりしない。
  if (prev && prev.accountId !== accountId) throw new Error('ACCOUNT_MISMATCH');
  const folders = all.filter((folder) => folder.accountId === accountId);
  const { tweetId, folderIds, snapshot, baseFolderIds } = input;
  const known = new Set(folders.map((folder) => folder.id));
  for (const id of folderIds) {
    if (id !== INBOX_ID && !known.has(id)) throw new Error('UNKNOWN_FOLDER');
  }
  // アーカイブ済みでも無効な保存先は拒否し、有効な要求のときだけ保存を見送る。
  if (prev?.archived) return prev;
  let targetIds = folderIds;
  // 編集開始後に別の端末や MCP が追加した所属を残す。
  if (baseFolderIds !== undefined && prev) {
    const baseSet = new Set(baseFolderIds.filter((id) => id !== INBOX_ID));
    const nextSet = new Set(folderIds.filter((id) => id !== INBOX_ID));
    const added = [...nextSet].filter((id) => !baseSet.has(id));
    const removed = new Set([...baseSet].filter((id) => !nextSet.has(id)));
    const kept = prev.folderIds.filter((id) => id !== INBOX_ID && !removed.has(id));
    targetIds = [...kept, ...added];
  }
  return {
    accountId,
    tweetId,
    folderIds: withAncestors(targetIds, folders),
    savedAt: prev?.savedAt ?? Date.now(),
    snapshot: keepFullText(prev?.snapshot, snapshot),
  };
}

/** 受け皿の作成を同期で計画し、ポストと同じ set にもまとめられるようにする。 */
export function withInboxFolder(all: Folder[], accountId: string): Folder[] {
  const folders = all.filter((f) => f.accountId === accountId);
  if (folders.some((f) => f.id === INBOX_ID)) return all;
  const others = all.filter((f) => f.accountId !== accountId);
  return [...others, ...folders, {
    id: INBOX_ID, name: '', icon: 'ti-star',
    order: folders.reduce((m, f) => Math.max(m, f.order), -1) + 1, accountId,
  }];
}

/**
 * たたまれた状態の snapshot で保存し直すとき、すでに全文を取れている (truncated が偽で、本文が長い) 保存分の本文を、
 * たたまれた短い本文で上書きしない (v24)。引用は新しい snapshot に無ければ保存分を残す。翻訳の印は採用した本文に合わせる。
 */
export function keepFullText(prev: Bookmark['snapshot'] | undefined, next: Bookmark['snapshot']): Bookmark['snapshot'] {
  const merged = next.quote || !prev?.quote ? next : { ...next, quote: prev.quote };
  if (!prev || next.truncated !== true || prev.truncated === true || prev.text.length < next.text.length) return merged;
  const { truncated: _t, segments: _s, translated: _tr, ...rest } = merged;
  return { ...rest, text: prev.text, ...(prev.segments ? { segments: prev.segments } : {}), ...(prev.translated ? { translated: true } : {}), truncated: false };
}

/** 同一投稿の移動では保存先の内容を優先し、所属と全文を保つ。 */
export function mergeAssignedPost(destination: Bookmark, source: Bookmark, additions: string[]): Bookmark {
  const merged = {
    ...destination,
    savedAt: Math.min(destination.savedAt, source.savedAt),
    snapshot: keepFullText(source.snapshot, destination.snapshot),
  };
  if (destination.archived && source.archived) {
    const archivedAt = Math.max(destination.archivedAt ?? destination.savedAt, source.archivedAt ?? source.savedAt);
    return { ...merged, folderIds: [], archivedAt };
  }
  const { archived: _flag, archivedAt: _time, ...active } = merged;
  return { ...active, folderIds: [...new Set([...destination.folderIds, ...additions])] };
}
