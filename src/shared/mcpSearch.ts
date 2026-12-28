import type { Bookmark, Snapshot } from './libraryModels.ts';

// ISO 8601 の日付 (時刻と時差は省略してよい)。Date.parse は他の書式も通すので、先に形を確かめる
const ISO_DATE_PATTERN = /^\d{4}-\d{2}-\d{2}(T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:\d{2})?)?$/;

/** since / until は ISO 8601 の日時。解釈できなければ INVALID_PARAMS。日付のみの until はその日 (UTC 23:59:59.999) まで含める */
export function parseDate(v: unknown, invalid: () => Error, inclusiveDayEnd = false): number | undefined {
  if (v === undefined) return undefined;
  if (typeof v !== 'string' || !ISO_DATE_PATTERN.test(v)) throw invalid();
  // Date.parse は 2026-02-31 を 3 月 3 日へ繰り上げるので、年月日が実在する暦日かを先に確かめる。
  // Date.UTC は 0〜99 年を 1900 年代に補正するため、setUTCFullYear で年を直接入れて比べる
  const [year, month, day] = v.slice(0, 10).split('-').map(Number);
  const calendar = new Date(0);
  calendar.setUTCFullYear(year, month - 1, day);
  if (calendar.getUTCFullYear() !== year || calendar.getUTCMonth() !== month - 1 || calendar.getUTCDate() !== day) {
    throw invalid();
  }
  const t = Date.parse(v);
  if (Number.isNaN(t)) throw invalid();
  return inclusiveDayEnd && v.length === 10 ? t + 86_400_000 - 1 : t;
}

/** 投稿者の絞り込み: 表示名かハンドルに、検索語 (小文字・@ なし) を含むか */
const matchesAuthor = (b: Bookmark, author: string): boolean =>
  b.snapshot.author.toLowerCase().includes(author) || b.snapshot.handle.toLowerCase().includes(author);

/** 投稿の日時 (since / until の比べ方)。投稿日時が無い・解釈できないポストは保存日時で比べる */
const postTime = (b: Bookmark): number => {
  if (!b.snapshot.createdAt) return b.savedAt;
  const parsed = Date.parse(b.snapshot.createdAt);
  return Number.isNaN(parsed) ? b.savedAt : parsed;
};

/** 画像か動画があるか。動画だけのポストも「メディアあり」として数える */
const hasAnyMedia = (s: Snapshot): boolean => s.media.length > 0 || s.hasVideo === true;

/** 通常版と常駐版で検索条件をそろえる。権限による絞り込みは呼び出し側で行う。 */
export function postFilter(options: {
  accountId?: string;
  archiveStatus: string;
  folderId?: string;
  query?: string;
  author?: string;
  since?: number;
  until?: number;
  hasMedia?: boolean;
}) {
  const { accountId, archiveStatus, folderId, query, author, since, until, hasMedia } = options;
  const hasDateRange = since !== undefined || until !== undefined;
  return (b: Bookmark) => {
    if (accountId !== undefined && b.accountId !== accountId) return false;
    if (archiveStatus !== 'all' && (b.archived === true) !== (archiveStatus === 'archived')) return false;
    if (folderId !== undefined && !b.folderIds.includes(folderId)) return false;
    if (query !== undefined && !b.snapshot.text.toLowerCase().includes(query)) return false;
    if (author !== undefined && !matchesAuthor(b, author)) return false;
    if (hasDateRange) {
      // 投稿日時の解釈 (Date.parse) は、期間の条件があるときだけ、1 件につき 1 回
      const time = postTime(b);
      if (since !== undefined && !(time >= since)) return false;
      if (until !== undefined && !(time <= until)) return false;
    }
    if (hasMedia !== undefined && hasAnyMedia(b.snapshot) !== hasMedia) return false;
    return true;
  };
}
