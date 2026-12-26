import { prepareImages, sha256 } from '../src/shared/backup';
import type { ExportData } from '../src/shared/storage';

// オブジェクトのプロパティ順は Chrome と SQLite の往復で変わり得る。配列内の所属順は保持する。
function canonical(_key: string, value: unknown) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return value;
  return Object.fromEntries(Object.entries(value).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0));
}

/** 端末の全アカウントの内容を、本文やハンドルを送信せず移行元と比較する。 */
export async function libraryProof(data: ExportData) {
  prepareImages(data);
  const accounts = data.accounts.map(a => a.id).sort();
  const folders = data.folders.map(f => JSON.stringify(f, canonical)).sort();
  const posts = data.bookmarks.map(b => JSON.stringify(b, canonical)).sort();
  return sha256(new Blob([JSON.stringify([accounts, folders, posts])]));
}
