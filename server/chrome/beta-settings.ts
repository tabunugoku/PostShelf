// 設定と登録はトップレベルの拡張ページでだけ開く。
if (parent === window) {
  if (location.search === '?registration') {
    // 登録フォームは旧試験用拡張とも共用する。管理画面のスタイルと重ねない。
    document.querySelector('link[rel="stylesheet"]')?.setAttribute('href', 'library.css');
    void import('./pair');
  } else {
    void import('./settings').then(view => view.mount());
  }
}
