import type { QuoteSnapshot, Snapshot } from './libraryModels.ts';
import { isEmojiImageUrl } from './avatar.ts';

/** 画面から読み取った補完候補。本文と所属は含めない。 */
export type FillView = Pick<
  Snapshot,
  'author' | 'handle' | 'avatar' | 'media' | 'hasVideo' | 'hasLink' | 'videoPoster' | 'createdAt' | 'quote'
>;

const httpsUrl = (v: unknown): v is string => typeof v === 'string' && /^https:\/\//i.test(v);

/** 保存側の引用の、空の項目だけを画面側で埋める。補えるものが無ければ undefined */
function fillQuote(saved: QuoteSnapshot, incoming: QuoteSnapshot): QuoteSnapshot | undefined {
  const patch: Partial<QuoteSnapshot> = {};
  if ((!saved.avatar || isEmojiImageUrl(saved.avatar)) && incoming.avatar && !isEmojiImageUrl(incoming.avatar)) {
    patch.avatar = incoming.avatar;
  }
  if (!saved.media.length && !saved.hasVideo && incoming.media.length) patch.media = [...incoming.media];
  if (!saved.createdAt && incoming.createdAt) patch.createdAt = incoming.createdAt;
  if (saved.hasVideo && !saved.videoPoster && incoming.videoPoster) patch.videoPoster = incoming.videoPoster;
  return Object.keys(patch).length ? { ...saved, ...patch } : undefined;
}

/** 旧版の表示名や日時、リンク判定の不足分を返す。 */
export function missingMetadata(saved: FillView, incoming: FillView): Partial<Snapshot> {
  const patch: Partial<Snapshot> = {};
  const handle = saved.handle.replace(/^@/, '');
  const lowerHandle = handle.toLowerCase();
  const sameHandle = incoming.handle.replace(/^@/, '').toLowerCase() === lowerHandle;
  const lowerSaved = saved.author.trim().toLowerCase();
  const placeholder = !lowerSaved || lowerSaved === lowerHandle || lowerSaved === '@' + lowerHandle;
  const name = incoming.author.trim();
  const lowerName = name.toLowerCase();
  const incomingPlaceholder = lowerName === lowerHandle || lowerName === '@' + lowerHandle;
  if (placeholder && sameHandle && name && name !== saved.author && (!incomingPlaceholder || !lowerSaved)) {
    patch.author = name;
  }
  if (!saved.createdAt && incoming.createdAt) patch.createdAt = incoming.createdAt;
  if (!saved.hasLink && incoming.hasLink) patch.hasLink = true;
  return patch;
}

/**
 * 保存側が空で、画面側に値がある項目だけを返す。既にある値は上書きしない。補えるものが無ければ null。
 * 保存データの更新 (fillMissing) と、画面側での「補える項目があるか」の判定の両方が、この 1 か所の規則を使う。
 */
export function fillPatch(saved: FillView, incoming: FillView, quote?: QuoteSnapshot): Partial<Snapshot> | null {
  const patch = missingMetadata(saved, incoming);
  if ((!saved.avatar || isEmojiImageUrl(saved.avatar)) &&
      httpsUrl(incoming.avatar) && !isEmojiImageUrl(incoming.avatar)) {
    patch.avatar = incoming.avatar;
  }
  const media = incoming.media.filter(httpsUrl);
  if (!saved.media.length && !saved.hasVideo && media.length) patch.media = media;
  const poster = httpsUrl(incoming.videoPoster) ? incoming.videoPoster : undefined;
  if (saved.hasVideo && !saved.videoPoster && poster) patch.videoPoster = poster;
  if (!saved.hasVideo && !saved.media.length && incoming.hasVideo) {
    patch.hasVideo = true;
    if (poster) patch.videoPoster = poster;
  }
  // quote の有無は新規保存時に決める。後から見えた引用候補の誤検出を補完で固定しない。
  if (quote && saved.quote) {
    const merged = fillQuote(saved.quote, quote);
    if (merged) patch.quote = merged;
  }
  return Object.keys(patch).length ? patch : null;
}

/** 旧サーバーが保存しなかった項目を補う。引用は同じ本文・投稿者・翻訳状態のときだけ扱う。 */
export function serverFill(saved: Snapshot, incoming: FillView): Partial<Snapshot> {
  const prev = saved.quote;
  const next = incoming.quote;
  const quote = prev && next && prev.handle && prev.handle === next.handle && prev.text === next.text &&
    !!prev.translated === !!next.translated && (!prev.url || !next.url || prev.url === next.url) ? next : undefined;
  const patch = fillPatch(saved, incoming, quote) ?? {};
  if (saved.hasLink === undefined && incoming.hasLink === false) patch.hasLink = false;
  if (saved.hasVideo === undefined && incoming.hasVideo !== undefined) {
    patch.hasVideo = incoming.hasVideo;
    if (incoming.hasVideo && !saved.videoPoster && httpsUrl(incoming.videoPoster)) {
      patch.videoPoster = incoming.videoPoster;
    }
  }
  if (prev && quote) {
    const filled = patch.quote ?? { ...prev };
    if (!filled.url && quote.url) filled.url = quote.url;
    if (!filled.segments && quote.segments) filled.segments = quote.segments;
    if (quote.hasVideo && !prev.hasVideo) {
      filled.hasVideo = true;
      if (!filled.videoPoster && quote.videoPoster) filled.videoPoster = quote.videoPoster;
    }
    if (JSON.stringify(filled) !== JSON.stringify(prev)) patch.quote = filled;
  }
  return patch;
}
