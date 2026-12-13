import type { Bookmark, Folder } from '../shared/models';

/**
 * JSON に書き出せる値の構造比較。JSON.stringify の比較と同じく、値が undefined の項目は「無い」ものとして扱う。
 * 項目名を列挙しないので、Bookmark / Folder に項目が増えても比較の漏れが出ない。
 * 項目の並び順は見ない (JSON.stringify の比較は並び順の違いも「違う」としていたが、中身が同じなら使い回して問題ない)。
 */
function jsonEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (typeof a !== 'object' || typeof b !== 'object' || a === null || b === null) {
    return typeof a === 'number' && typeof b === 'number' && Number.isNaN(a) && Number.isNaN(b);
  }
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) {
      if (!jsonEqual(a[i], b[i])) return false;
    }
    return true;
  }
  const left = a as Record<string, unknown>;
  const right = b as Record<string, unknown>;
  let leftCount = 0;
  for (const key in left) {
    if (left[key] === undefined) continue;
    leftCount++;
    if (!jsonEqual(left[key], right[key])) return false;
  }
  let rightCount = 0;
  for (const key in right) {
    if (right[key] !== undefined) rightCount++;
  }
  return leftCount === rightCount;
}

/** 全項目 (snapshot の media・segments・quote を含む) が同じか */
export const bookmarkEquals = (a: Bookmark, b: Bookmark): boolean => jsonEqual(a, b);

/** 全項目が同じか */
export const folderEquals = (a: Folder, b: Folder): boolean => jsonEqual(a, b);

function reuseItems<T>(
  previous: T[],
  incoming: T[],
  keyOf: (item: T) => string,
  equals: (a: T, b: T) => boolean,
): T[] {
  const byKey = new Map(previous.map((item) => [keyOf(item), item]));
  const reused = incoming.map((item) => {
    const old = byKey.get(keyOf(item));
    return old && equals(old, item) ? old : item;
  });
  return previous.length === reused.length && reused.every((item, index) => item === previous[index])
    ? previous
    : reused;
}

/** 同じアカウント・ポスト ID の中身が同じ要素と、順序も同じ配列を使い回す。 */
export function reuseBookmarks(previous: Bookmark[], incoming: Bookmark[]): Bookmark[] {
  return reuseItems(previous, incoming, (b) => `${b.accountId}\u0000${b.tweetId}`, bookmarkEquals);
}

/** 同じアカウント・フォルダ ID の中身が同じ要素と、順序も同じ配列を使い回す。 */
export function reuseFolders(previous: Folder[], incoming: Folder[]): Folder[] {
  return reuseItems(previous, incoming, (f) => `${f.accountId}\u0000${f.id}`, folderEquals);
}
