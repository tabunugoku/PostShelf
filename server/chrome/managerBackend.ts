import type { ManagerBackend } from '../../src/manager/backend';
import { descendants, leafMemberFolders } from '../../src/shared/folderRules';
import type { BulkEdit, FolderEdit } from '../../src/shared/libraryAccess';
import { INBOX_ID } from '../../src/shared/libraryModels';
import { t } from '../../src/shared/strings';
import { StorageError, type BookmarkUndo } from '../../src/shared/storage';
import type { Page } from './session';
import { bulkChanges, type Pending, type Replica } from './sync';

// 操作 ID は確認された結果だけに結び付ける。投稿本文を取消要求に入れない。
const cancellations = new WeakMap<BookmarkUndo, Pending>();

/** 画面で見た木と同期位置から要求を作る。通信時の最新位置で上書きしない。 */
export function managerBackend(
  page: Page,
  submit: (add: Pending) => Promise<Replica>,
): Omit<ManagerBackend, 'badge' | 'status' | 'image'> & { postById: Map<string, Page['posts'][number]> } {
  const { account, folders, posts } = page;
  let basis = page;
  const postById = new Map(posts.map(post => [post.tweetId, post]));
  async function bulk(ids: string[], edit: BulkEdit) {
    if (ids.length > 500) throw new StorageError(t('serverBatchLimit'));
    const { add, undo } = bulkChanges(basis, ids, edit);
    const result = await submit(add);
    const before: BookmarkUndo = {};
    const after = new Map(result.page.posts.map(post => [post.tweetId, post]));
    for (const id of ids) {
      const post = postById.get(id);
      const current = after.get(id);
      if (!post || post.version.revision === current?.version.revision) continue;
      before[id] = post;
      // 仕分けで同じ投稿に戻れるよう、単独で確定した自分の変更だけを反映する。
      if (ids.length === 1 && current && current.version.generation === post.version.generation &&
          current.version.revision === post.version.revision + 1 && result.page.cursor === basis.cursor! + 1) {
        postById.set(id, current);
        basis = result.page;
      }
    }
    cancellations.set(before, undo);
    return before;
  }

  function classify(ids: string[], add: string[], remove: string[]) {
    // ピッカーで作成したばかりの ID はこの木にまだない。存在はサーバーが検査する。
    const leaves = new Set(leafMemberFolders(basis.folders, add).map(f => f.id));
    const known = new Set(basis.folders.map(f => f.id));
    return bulk(ids, {
      kind: 'bulkClassify',
      add: add.includes(INBOX_ID) ? [INBOX_ID] : add.filter(id => leaves.has(id) || !known.has(id)),
      remove: remove.filter(id => id !== INBOX_ID && !add.includes(id)),
    });
  }

  async function folder(edit: FolderEdit) {
    if (basis.cursor === undefined) throw new Error('409');
    return submit({ kind: 'folder', operation: crypto.randomUUID(), base: basis.cursor, input: { edit } });
  }

  return {
    account, posts, postById,
    get folders() { return basis.folders; },
    listBookmarks: async () => posts,
    getBookmark: async id => postById.get(id),
    addToFolders: (ids, add) => classify(ids, add, []),
    removeFromFolders: (ids, remove) => classify(ids, [], remove),
    changeBookmarkFolders: classify,
    moveToFolder: (ids, from, to) => classify(ids, [to], from ? [from] : []),
    setArchived: (ids, archived) => bulk(ids, { kind: 'bulkArchive', archived }),
    deleteBookmarks: (ids, archived = false) => bulk(ids, { kind: 'bulkDelete', archived }),
    async setBookmarkFolders(id, ids, _snapshot, base) {
      const post = postById.get(id);
      if (!post) throw new Error('409');
      const remove = (base ?? post.folderIds).filter(key => !ids.includes(key));
      await classify([id], ids.length ? ids : [INBOX_ID], remove);
      return { ...post, folderIds: ids };
    },
    async restoreBookmarks(before) {
      const undo = cancellations.get(before);
      if (!undo) throw new Error('409');
      await submit(undo);
      cancellations.delete(before);
    },
    async createFolder({ name, icon = 'ti-folder', color, parentId }) {
      const result = await folder({ action: 'create', name, icon, color: color ?? null, parentId: parentId ?? null });
      const created = result.page.folders.find(f => f.id === result.createdId);
      if (!created) throw new Error('409');
      // 作成直後のピッカーで分類を続ける。別の変更が挟まったときは元の位置のまま競合させる。
      if (result.page.cursor === basis.cursor! + 1) basis = result.page;
      return created;
    },
    async updateFolder(id, patch) {
      const old = basis.folders.find(f => f.id === id);
      const result = await folder({
        action: 'edit', id, name: patch.name ?? old?.name ?? '', icon: patch.icon ?? old?.icon ?? 'ti-star',
        color: patch.color === undefined ? old?.color ?? null : patch.color,
      });
      const saved = result.page.folders.find(f => f.id === id);
      if (!saved) throw new Error('409');
      return saved;
    },
    async reorderFolders(orderedIds, move) {
      if (!move) throw new Error('400');
      await folder({ action: 'move', orderedIds, ...move });
    },
    async folderDeletionImpact(id) {
      const ids = new Set([id, ...descendants(folders, id).map(f => f.id)]);
      return { folders: ids.size, posts: posts.filter(post => post.folderIds.some(key => ids.has(key))).length };
    },
    async deleteFolder(id) {
      await folder({ action: 'delete', id });
    },
  };
}
