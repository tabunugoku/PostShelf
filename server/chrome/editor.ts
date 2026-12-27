import { ancestors, leafMemberFolders } from '../../src/shared/folderRules';
import { INBOX_ID, type Folder, type Snapshot } from '../../src/shared/models';
import { StorageError } from '../../src/shared/storage';
import { t } from '../../src/shared/strings';

type Version = { generation: string; revision: number };
type Badge = { tweetId: string; folderIds: string[]; archived?: boolean; version: Version };

export type ButtonState = {
  binding: string;
  cursor?: number;
  blocked: boolean;
  canSave?: boolean;
  offline?: boolean;
  pending?: boolean;
  conflict?: boolean;
  folders: Folder[];
  posts: Badge[];
  createdId?: string;
};

export type ButtonRequest = {
  handle: string;
  ids: string[];
  binding?: string;
  base?: Version;
  cursor?: number;
  action?: 'set' | 'remove' | 'create';
  folderIds?: string[];
  parents?: string[][];
  snapshot?: Snapshot;
  folder?: { name: string; color?: string | null; icon?: string };
};

/** 同じ表示からの連続操作だけ、確定した版を引き継ぐ。 */
export async function editor(handle: string, tweetId: string, snapshot: Snapshot,
  send: (request: ButtonRequest) => Promise<ButtonState>, binding?: string) {
  const read = async (options: Partial<ButtonRequest> = {}) => {
    try {
      return await send({ handle, ids: [tweetId], binding, ...options });
    } catch (err) {
      if (err instanceof StorageError) throw err;
      if (err instanceof Error && err.message === 'ACCOUNT') {
        throw new StorageError(handle ? t('saveCurrentWrongAccount', '@' + handle) : t('accountUnknown'));
      }
      const messages: Record<string, string> = {
        '401': 'serverNeedGrant', '403': 'serverNeedGrant', '409': 'serverConflict',
        UPDATE: 'serverNeedUpdate', PENDING: 'serverPending', BLOCKED: 'serverFolderBlocked', OFFLINE: 'serverOffline',
      };
      throw new StorageError(t(messages[err instanceof Error ? err.message : ''] ?? 'errorStorage'));
    }
  };
  const initial = await read();
  binding = initial.binding;
  let cursor = initial.cursor;
  const folders = [...initial.folders];
  let post: Badge | undefined = initial.posts[0];
  const bookmark = (p: Badge) => ({
    accountId: handle, tweetId, folderIds: p.folderIds, archived: p.archived, savedAt: 0, snapshot,
  });
  return {
    binding, folders, snapshot, blocked: initial.blocked,
    state: post && { bookmark: bookmark(post), gen: post.version.generation },
    async saved() { return !!(await read()).posts.length; },
    async set(ids: string[]) {
      const leaves = new Set(leafMemberFolders(folders, ids).map(f => f.id));
      const folderIds = [...new Set(ids)].filter(id => id !== INBOX_ID &&
        (leaves.has(id) || !folders.some(f => f.id === id)));
      const parents = folderIds.map(id => ancestors(folders, id).map(f => f.id));
      const result = await read({
        action: 'set', folderIds, parents, base: post?.version, snapshot: post ? undefined : snapshot,
      });
      const saved = result.posts[0];
      if (!saved || saved.archived) throw new StorageError(t('serverConflict'));
      post = saved;
      cursor = result.cursor === (cursor ?? 0) + 1 ? result.cursor : cursor;
      return { status: 'ok' as const, bookmark: bookmark(saved), gen: saved.version.generation };
    },
    async remove() {
      if (!post) throw new StorageError(t('serverConflict'));
      const result = await read({ action: 'remove', base: post.version });
      if (result.posts.length) throw new StorageError(t('serverConflict'));
      post = undefined;
      return { status: 'removed' as const };
    },
    async createFolder(folder: NonNullable<ButtonRequest['folder']>) {
      const result = await read({ action: 'create', cursor, folder });
      const created = result.folders.find(f => f.id === result.createdId);
      if (!created) throw new StorageError(t('serverPending'));
      if (result.cursor === (cursor ?? 0) + 1) cursor = result.cursor;
      folders.push(created);
      return created;
    },
    async updateFolder(): Promise<never> { throw new StorageError(t('serverNeedGrant')); },
  };
}
