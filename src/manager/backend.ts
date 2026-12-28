import { createContext, type ComponentChildren } from 'preact';
import { useContext } from 'preact/hooks';
import type { Bookmark, Folder } from '../shared/models';

type Operations = Pick<typeof import('../shared/storage'),
  'createFolder' | 'updateFolder' | 'deleteFolder' | 'folderDeletionImpact' | 'reorderFolders' |
  'addToFolders' | 'removeFromFolders' | 'changeBookmarkFolders' | 'moveToFolder' | 'setBookmarkFolders' |
  'setArchived' | 'deleteBookmarks' | 'restoreBookmarks' | 'getBookmark' | 'listBookmarks'>;

/** 一覧と操作を同じ登録・同じ同期位置に結び付ける。 */
export type ManagerBackend = Operations & {
  account: string;
  folders: Folder[];
  posts: Bookmark[];
  diagnose?: () => void;
  activePost?: (tab: number, id: string) => ReturnType<typeof import('../../server/chrome/editor').editor>;
  badge: ComponentChildren;
  scopes?: string[];
  collection?: { handle: string; binding: string };
  status: ComponentChildren;
  image: (src: string, tweetId?: string, className?: string, alt?: string) => ComponentChildren;
};

export const ManagerContext = createContext<ManagerBackend | null>(null);

/** 通常版では保存先を差し替えない。 */
export function useBackend() {
  return useContext(ManagerContext);
}
