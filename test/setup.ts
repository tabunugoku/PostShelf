// jsdom が未実装の window.scrollTo を補い、テスト中の未実装エラー出力を抑える
Object.defineProperty(window, 'scrollTo', {
  value: () => {},
  writable: true,
  configurable: true,
});
