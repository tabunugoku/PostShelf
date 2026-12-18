import { ALL_FOLDER_ID, INBOX_ID, type Bookmark } from './models';
import { foldText } from './fold';

export type SortKey = 'savedDesc' | 'savedAsc' | 'postedDesc' | 'postedAsc' | 'archivedDesc';

/** スマートビュー「直近 7 日」。保存データには無い仮想の絞り込み */
export const RECENT_ID = '@recent';
/** 所属先に指定できないアーカイブ専用の仮想ビュー */
export const ARCHIVE_ID = '@archive';
export const RECENT_MS = 7 * 24 * 60 * 60 * 1000;

export interface Filters {
  image?: boolean;
  video?: boolean;
  link?: boolean;
  /** 投稿者のハンドル (@ 付き)。ほかの条件とは AND */
  handle?: string;
}

/** 投稿日時 (ms) の解析結果。createdAt が同じなら、同じオブジェクトに対して再び解析しない */
const postedCache = new WeakMap<Bookmark, { raw: string | undefined; ms: number }>();
const posted = (b: Bookmark): number => {
  const raw = b.snapshot.createdAt;
  const hit = postedCache.get(b);
  if (hit && hit.raw === raw) return hit.ms;
  const ms = (raw ? Date.parse(raw) : 0) || 0;
  postedCache.set(b, { raw, ms });
  return ms;
};

/**
 * 画像のポストか。動画のポストは、X が動画のサムネイルを画像として表示するので、保存時に media にそのサムネイルが入る。
 * そのため、hasVideo が真のポストは (media があっても) 画像ではない。動画の本数には依存しない。
 * hasVideo を持たない (v7 より前に保存した) ポストは、動画かどうか分からないので、media があれば画像として扱う。
 */
export const hasImage = (b: Bookmark): boolean => b.snapshot.hasVideo !== true && b.snapshot.media.length > 0;

/** 保存データに hasVideo / hasLink が無い (v6 以前に保存した) ポストは未判定として false 扱い = 絞り込みに出ない */
export function matchesFilters(b: Bookmark, f: Filters): boolean {
  return matchesFiltersWith(b, f, f.handle?.toLowerCase());
}

/** matchesFilters の本体。件数の多い走査で、ハンドルの小文字化を 1 回にするため、小文字にした値を受け取る */
function matchesFiltersWith(b: Bookmark, f: Filters, lowerHandle: string | undefined): boolean {
  if (f.image && !hasImage(b)) return false;
  if (f.video && b.snapshot.hasVideo !== true) return false;
  if (f.link && b.snapshot.hasLink !== true) return false;
  if (f.handle && b.snapshot.handle.toLowerCase() !== lowerHandle) return false;
  return true;
}

export const hasActiveFilters = (f: Filters): boolean => !!(f.image || f.video || f.link || f.handle);

/** フォルダごとの子孫 ID。表示用に事前計算し、ポストの所属を Set で照合する */
export type DescendantsOf = ReadonlyMap<string, ReadonlySet<string>>;

/** ビューの所属判定。子孫表の省略時は祖先にも表示し、指定時は最下位の所属だけにする */
export function inView(
  b: Bookmark,
  folderId: string,
  now = Date.now(),
  descendantsOf?: DescendantsOf,
): boolean {
  if (folderId === ARCHIVE_ID) return b.archived === true;
  if (b.archived) return false;
  if (folderId === ALL_FOLDER_ID) return true;
  if (folderId === RECENT_ID) return b.savedAt >= now - RECENT_MS;
  if (!b.folderIds.includes(folderId)) return false;
  if (folderId === INBOX_ID) return true;
  const descendants = descendantsOf?.get(folderId);
  // 保存済みの所属は祖先を含むため、親と子の両方を直接選んだ場合も「子だけ」と区別できず、子にだけ表示する。
  return !descendants || !b.folderIds.some((id) => descendants.has(id));
}

export { foldText };

/**
 * 投稿者名の正規化結果。同じ投稿者のポストが多いので、重複した正規化を省く。
 * メモリが増えすぎないよう、上限に達したら全体を捨てて作り直す。
 */
const AUTHOR_CACHE_MAX = 4096;
const foldedAuthors = new Map<string, string>();
const foldAuthor = (author: string): string => {
  const hit = foldedAuthors.get(author);
  if (hit !== undefined) return hit;
  const folded = foldText(author);
  if (foldedAuthors.size >= AUTHOR_CACHE_MAX) foldedAuthors.clear();
  foldedAuthors.set(author, folded);
  return folded;
};

/**
 * ポストごとの、正規化済みの検索対象 (本文・投稿者・ハンドル)。キーは Bookmark のオブジェクト。
 * 本文・投稿者・ハンドルを個別に照合し、同じなら再計算しない。変わったポストだけ作り直す。
 * WeakMap なので、読み込み直して使われなくなったオブジェクトの分は自動で解放され、件数の上限は要らない。
 */
const foldedPost = new WeakMap<Bookmark, { text: string; author: string; handle: string; folded: string }>();
const foldedOf = (b: Bookmark): string => {
  const s = b.snapshot;
  const hit = foldedPost.get(b);
  if (hit && hit.text === s.text && hit.author === s.author && hit.handle === s.handle) return hit.folded;
  // 欄をまたぐ一致を避ける区切りを入れる
  const folded = `${foldText(s.text)}\u0000${foldAuthor(s.author)}\u0000${foldText(s.handle)}`;
  foldedPost.set(b, { text: s.text, author: s.author, handle: s.handle, folded });
  return folded;
};

const savedAtOf = (b: Bookmark): number => b.savedAt;

/** 並べ替えの結果。all の配列ごとに、直近の並べ替えキーの 1 件だけ持つ */
interface SortedCache {
  sort: SortKey;
  /** 作ったときの all の中身。配列やポストが書き換えられていないか照合する */
  source: Bookmark[];
  /** sorted と同じ順の並べ替えの値。savedAt / 投稿日時が書き換えられていないか照合する */
  keys: number[];
  sorted: Bookmark[];
}
const sortedCache = new WeakMap<Bookmark[], SortedCache>();

/** 並べ替えの値。投稿日時順は日時が欠けていれば 0 */
const sortKeyOf = (sort: SortKey): ((b: Bookmark) => number) =>
  sort === 'postedDesc' || sort === 'postedAsc' ? posted : savedAtOf;

const archivedAtOf = (b: Bookmark) => b.archivedAt ?? b.savedAt;

/** all を sort で並べ替えた配列。同じ all と sort なら、中身が変わっていない限り前回の結果を使い回す (安定ソート) */
function sortedAll(all: Bookmark[], sort: SortKey): Bookmark[] {
  const keyOf = sort === 'archivedDesc' ? archivedAtOf : sortKeyOf(sort);
  const hit = sortedCache.get(all);
  if (hit && hit.sort === sort && hit.source.length === all.length && hit.sorted.length === all.length) {
    let intact = true;
    for (let i = 0; i < all.length; i++) {
      if (hit.source[i] !== all[i] || keyOf(hit.sorted[i]) !== hit.keys[i]) {
        intact = false;
        break;
      }
    }
    if (intact) return hit.sorted;
  }
  const direction = sort.endsWith('Desc') ? -1 : 1;
  const entries = all.map((bookmark) => ({ bookmark, key: keyOf(bookmark) }));
  entries.sort((a, b) => direction * (a.key - b.key));
  const sorted = entries.map((e) => e.bookmark);
  sortedCache.set(all, { sort, source: all.slice(), keys: entries.map((e) => e.key), sorted });
  return sorted;
}

/** ビュー (フォルダ / すべて / 直近 7 日) で絞り込み → 検索 (本文/投稿者/ハンドル) → 絞り込みチップ (AND) → 並べ替え */
export function queryBookmarks(
  all: Bookmark[],
  opts: {
    folderId: string;
    search: string;
    sort: SortKey;
    filters?: Filters;
    now?: number;
    descendantsOf?: DescendantsOf;
  },
): Bookmark[] {
  const q = foldText(opts.search.trim());
  const lowerHandle = opts.filters?.handle?.toLowerCase();
  // 並べ替えてから絞り込む。安定ソートの部分列は、絞り込んでから並べ替えた結果と同じ順 (同値は all の順)
  const out: Bookmark[] = [];
  for (const b of sortedAll(all, opts.sort)) {
    if (!inView(b, opts.folderId, opts.now, opts.descendantsOf)) continue;
    if (opts.filters && !matchesFiltersWith(b, opts.filters, lowerHandle)) continue;
    if (q && !foldedOf(b).includes(q)) continue;
    out.push(b);
  }
  return out;
}

/** 一覧と同じ所属判定で、検索・フィルターをかける前の件数を数える */
export function countFolder(
  all: Bookmark[],
  folderId: string,
  now = Date.now(),
  descendantsOf?: DescendantsOf,
): number {
  let count = 0;
  for (let i = 0; i < all.length; i++) {
    if (inView(all[i], folderId, now, descendantsOf)) count++;
  }
  return count;
}

/** 全ポストを一度走査し、「直近 7 日」以外の各ビューの件数を一覧と同じ所属判定で数える */
export function countFolders(
  all: Bookmark[],
  descendantsOf?: DescendantsOf,
): Map<string, number> {
  const counts = new Map<string, number>([[ALL_FOLDER_ID, 0]]);
  const bump = (id: string) => counts.set(id, (counts.get(id) ?? 0) + 1);
  for (const bookmark of all) {
    if (bookmark.archived) {
      bump(ARCHIVE_ID);
      continue;
    }
    bump(ALL_FOLDER_ID);
    const ids = bookmark.folderIds;
    // 所属が 1 つなら、重複の除去も、ほかの所属先との照合も要らない
    if (ids.length === 1) {
      const id = ids[0];
      if (id === ALL_FOLDER_ID || id === RECENT_ID || id === ARCHIVE_ID) continue;
      const descendants = id === INBOX_ID ? undefined : descendantsOf?.get(id);
      if (!descendants || !descendants.has(id)) bump(id);
      continue;
    }
    for (const id of new Set(ids)) {
      if (id === ALL_FOLDER_ID || id === RECENT_ID || id === ARCHIVE_ID) continue;
      // 時刻に依存する「直近 7 日」は除外済み。所属は id に含まれるので、inView と同じく、子孫のどれかを持てば数えない
      if (id === INBOX_ID) {
        bump(id);
        continue;
      }
      const descendants = descendantsOf?.get(id);
      if (!descendants || !ids.some((other) => descendants.has(other))) bump(id);
    }
  }
  return counts;
}

/** 保存データにある投稿者のハンドル一覧 (件数の多い順、同数は名前順) */
export function authorHandles(all: Bookmark[]): { handle: string; author: string; count: number }[] {
  const m = new Map<string, { handle: string; author: string; count: number }>();
  for (const b of all) {
    const k = b.snapshot.handle.toLowerCase();
    const e = m.get(k) ?? { handle: b.snapshot.handle, author: b.snapshot.author, count: 0 };
    e.count++;
    m.set(k, e);
  }
  return [...m.values()].sort((a, b) => b.count - a.count || a.handle.localeCompare(b.handle));
}
