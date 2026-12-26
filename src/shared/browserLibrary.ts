import type { AccountLibrary } from './library';
import * as storage from './storage';

/** 呼び出し後に表示アカウントが切り替わっても、読み書きするアカウントは変えない。 */
export function browserLibrary(accountId: string): AccountLibrary {
  return {
    folders: () => storage.listFoldersOf(accountId),
    createFolder: (input) => storage.createFolderOf(accountId, input),
    posts: () => storage.listBookmarksOf(accountId),
    savedIds: () => storage.getSavedIds(accountId),
    get: (tweetId) => storage.getBookmarkOf(accountId, tweetId),
    save: ({ tweetId, folderIds, snapshot, baseFolderIds }) =>
      storage.setBookmarkFoldersOf(accountId, tweetId, folderIds, snapshot, baseFolderIds),
  };
}
