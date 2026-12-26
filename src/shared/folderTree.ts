import { displayName, type Folder } from './models';
import { ancestors } from './folderRules';
export * from './folderRules';

/** 祖先から自分までの名前を、separator でつないだもの。パンくずなど、経路を見せる所だけに使う */
export const folderPath = (folders: readonly Folder[], id: string, separator = ' / '): string => {
  const f = folders.find((f) => f.id === id);
  return f ? [...ancestors(folders, id), f].map(displayName).join(separator) : '';
};
