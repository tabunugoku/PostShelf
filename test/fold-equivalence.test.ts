// 版: v87
import { expect, it } from 'vitest';
import { foldText, foldWithMap } from '../src/shared/fold';

const segmenter = new Intl.Segmenter('ja', { granularity: 'grapheme' });

/** 変更前の foldText。書記素ごとに NFKC → 小文字にする */
const referenceFold = (s: string): string => {
  if (/^[\x00-\x7f]*$/.test(s)) return s.toLowerCase();
  return [...segmenter.segment(s)].map((x) => x.segment.normalize('NFKC').toLowerCase()).join('');
};

const samples: Record<string, string[]> = {
  半角濁点: ['ｶﾞｰﾃﾞﾝ', 'ﾊﾟｿｺﾝ', 'ｳﾞｧｲｵﾘﾝ'],
  結合文字: ['が', 'ぱ', 'é', 'Å'],
  全角英数: ['ＡＢＣ１２３', 'Ｈｅｌｌｏ　Ｗｏｒｌｄ'],
  互換文字: ['㈱①㎞ﬁﬂ', '㌔㍿'],
  絵文字: ['🇺🇸👨‍👩‍👧‍👦👍🏽', 'a🙂b'],
  ギリシャ語のシグマ: ['ΑΣ', 'ΟΣ', 'ΑΣ Β', 'Ϲ', '\u{1D6BA}', 'Α\u{1D6BA}', 'ΣΑΣ'],
  ハングル: ['ㄱᅡ', 'ﾡᅡ', '가', '각', '가ㄹ', '㉠ᅡ', '한글テスト', 'ㅋㅋㅋ'],
  不正なサロゲート: ['\uD800abc', 'abc\uDC00', 'あ\uD800', '\uDC00あ'],
  混在: ['Needle ＡＢＣ のテキスト', 'İstanbul ΣΑΣ ｶﾞ'],
};

for (const [label, list] of Object.entries(samples)) {
  it(`${label}は変更前の書記素ごとの結果と同じ`, () => {
    for (const s of list) {
      expect(foldText(s), JSON.stringify(s)).toBe(referenceFold(s));
    }
  });
}

it('ASCII は小文字にするだけ', () => {
  expect(foldText('Hello WORLD 123')).toBe('hello world 123');
  expect(foldText('')).toBe('');
});

it('BMP の各文字と、隣り合う字母や結合文字との組み合わせも一致する', () => {
  const neighbors = ['a', 'Α', 'ᄀ', 'ᅡ', 'ᆨ', '가', 'ㄱ', 'か', '゙', 'Σ', '́'];
  for (let code = 0x20; code < 0x10000; code += 1) {
    if (code >= 0xd800 && code < 0xe000) continue;
    const c = String.fromCharCode(code);
    for (const n of neighbors) {
      const s = c + n;
      if (foldText(s) !== referenceFold(s)) expect(foldText(s), `U+${code.toString(16)} + ${n}`).toBe(referenceFold(s));
      const t = n + c;
      if (foldText(t) !== referenceFold(t)) expect(foldText(t), `${n} + U+${code.toString(16)}`).toBe(referenceFold(t));
    }
  }
}, 120000);

it('foldWithMap の添字は、折りたたんだ文字ごとの元の範囲になる', () => {
  const text = 'ｶﾞA㈱\u{1F600}é';
  const { folded, start, end } = foldWithMap(text);
  expect(folded).toBe(referenceFold(text));
  expect(start).toHaveLength(folded.length);
  expect(end).toHaveLength(folded.length);
  // 「ｶﾞ」(2 文字) は「が」1 文字になり、元の 0〜2 に対応する
  expect([start[0], end[0]]).toEqual([0, 2]);
  expect(foldWithMap('AbC')).toEqual({ folded: 'abc', start: [0, 1, 2], end: [1, 2, 3] });
});
