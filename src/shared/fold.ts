/**
 * 検索用の正規化 (v31)。一覧の絞り込み・設定の検索・フォルダの絞り込み・本文の強調が、同じ判定を使う。
 * 他のモジュールに依存しない (content script からも読まれる)。
 *
 * 書記素 (見た目の 1 文字) の単位で、NFKC → 小文字にする。「ｶﾞ」(カ + 半角濁点) や「か」+「゛」(結合文字) は 1 つの書記素なので、
 * 全角の「ガ」「が」と同じ文字になる。Intl.Segmenter が無い環境では、コードポイント単位にする。
 */
const ASCII = /^[\x00-\x7f]*$/;
type Segmenter = { segment(s: string): Iterable<{ segment: string }> };
let segmenter: Segmenter | null | undefined;

function graphemes(s: string): string[] {
  if (segmenter === undefined) {
    try {
      const Seg = (Intl as unknown as { Segmenter?: new (l: string, o: { granularity: string }) => Segmenter }).Segmenter;
      segmenter = Seg ? new Seg('ja', { granularity: 'grapheme' }) : null;
    } catch {
      segmenter = null;
    }
  }
  return segmenter ? [...segmenter.segment(s)].map((x) => x.segment) : [...s];
}

const foldOne = (g: string): string => g.normalize('NFKC').toLowerCase();

/**
 * 全体の NFKC と書記素ごとの NFKC で結果が変わり得る文字。ハングル字母・互換字母・丸付き/括弧付きハングルは、
 * NFKC で字母 (U+1100 台) に変わり、隣の書記素と別々に処理したときだけ合成されない。
 */
const JAMO_SENSITIVE = /[\u1100-\u11FF\u3130-\u318F\u3200-\u32FF\uA960-\uA97F\uD7B0-\uD7FF\uFFA0-\uFFDF]/;

/** 書記素ごとに正規化する (従来の処理)。全体で処理すると結果が変わり得る文字を含むときの正本 */
const foldByGrapheme = (s: string): string => graphemes(s).map(foldOne).join('');

/**
 * 正規化した文字列。ASCII だけの文字列は、小文字にするだけ (normalize を呼ばない)。
 * それ以外は、全体を 1 回 NFKC にして小文字にする。書記素ごとの処理と結果が変わり得る場合
 * (ハングルの字母・互換字母、NFKC のあとに残るギリシャ文字の大文字シグマ = 語末形の判定が文脈で変わる) だけ、書記素ごとに処理する。
 */
export function foldText(s: string): string {
  if (ASCII.test(s)) return s.toLowerCase();
  if (JAMO_SENSITIVE.test(s)) return foldByGrapheme(s);
  const nfkc = s.normalize('NFKC');
  if (nfkc.includes('\u03A3')) return foldByGrapheme(s);
  return nfkc.toLowerCase();
}

/**
 * 正規化した文字列と、その各文字 (UTF-16) に対応する元の範囲 (start / end は元の文字列の添字)。
 * 一致した範囲を、元の本文の位置に戻すために使う (強調)。
 */
export function foldWithMap(text: string): { folded: string; start: number[]; end: number[] } {
  if (ASCII.test(text)) {
    const n = text.length;
    return { folded: text.toLowerCase(), start: Array.from({ length: n }, (_, i) => i), end: Array.from({ length: n }, (_, i) => i + 1) };
  }
  let folded = '';
  const start: number[] = [];
  const end: number[] = [];
  let pos = 0;
  for (const g of graphemes(text)) {
    const f = foldOne(g);
    for (let i = 0; i < f.length; i++) {
      start.push(pos);
      end.push(pos + g.length);
    }
    folded += f;
    pos += g.length;
  }
  return { folded, start, end };
}
