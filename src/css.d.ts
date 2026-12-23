/** esbuild の text 読み込み (build.mjs) と vitest の変換 (vitest.config.ts) で、CSS を文字列として取り込む */
declare module '*.css' {
  const text: string;
  export default text;
}

/** X 側に画像ファイルを公開せず、同梱のアイコンを使う。 */
declare module '*.png' {
  const url: string;
  export default url;
}
