/**
 * content script の実行コンテキストがまだ有効か (拡張機能の無効化・再読み込み後は
 * chrome.runtime.id が消え、残った content script が chrome.* を呼ぶと Extension context invalidated を投げる)。
 */
export function isContextValid(): boolean {
  try {
    if (typeof chrome === 'undefined') return true;
    const id = chrome.runtime?.id;
    if (typeof id === 'string') return id.length > 0;
    // テストのモックでは runtime.id が省略されることがあるため、getManifest の呼び出しで確かめる。
    // 実ブラウザで無効化されると runtime.id は undefined になり、getManifest() も例外を投げる。
    if (typeof chrome.runtime?.getManifest === 'function') {
      chrome.runtime.getManifest();
      return true;
    }
    return false;
  } catch {
    return false;
  }
}

const cleanups = new Set<() => void>();

/** コンテキスト無効化時に実行する後始末を登録する。登録の解除関数を返す */
export function onContextInvalidated(cleanup: () => void): () => void {
  cleanups.add(cleanup);
  return () => cleanups.delete(cleanup);
}

/** コンテキストが無効なら、登録済みの後始末をすべて 1 度だけ実行して false を返す */
export function ensureContextValid(): boolean {
  if (isContextValid()) return true;
  const list = [...cleanups];
  cleanups.clear();
  for (const cleanup of list) {
    try {
      cleanup();
    } catch {
      // 無効化後の removeListener 等が例外を投げても、残りの後始末は最後まで進める
    }
  }
  return false;
}
