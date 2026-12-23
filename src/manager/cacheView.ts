import { useLayoutEffect, useState } from 'preact/hooks';
import { openStore } from '../shared/cacheops';
import type { ImageStore } from '../shared/imagecache';
import { getSettings, type Settings } from '../shared/settings';
import { restoredIndex, imageKey } from '../shared/restoredImages';
import { onImagesRestored } from '../shared/storage';

let restored: Map<string, string> | null = new Map();
let revision = 0;
const imageListeners = new Set<() => void>();

function updateImages(refs: Map<string, string> | null) {
  restored = refs;
  imageListeners.forEach((listener) => listener());
}

/** 参照表が届くまで URL の読み込みを止める。別タブの復元にも追従する。 */
export function watchRestoredImages() {
  return onImagesRestored(() => {
    updateImages(null);
    void refreshCacheView();
  });
}

/** 通常の画像キャッシュを使わない引用やプロフィール画像も復元対象になる。 */
export function useRestoredHash(url: string) {
  const [, redraw] = useState(0);
  useLayoutEffect(() => {
    const listener = () => redraw((n) => n + 1);
    imageListeners.add(listener);
    return () => void imageListeners.delete(listener);
  }, []);
  if (!restored) return null;
  return restored.size ? restored.get(imageKey(url)) : undefined;
}

/**
 * 表示用のキャッシュの状態 (manager の中で共有)。キャッシュがオンで保存先に届くときだけ store が入る。
 * 届かない (フォルダの許可が無い、など) ときは store が null で、画像は X の URL から読む。
 */
interface View {
  ready: boolean;
  enabled: boolean;
  store: ImageStore | null;
  /** キャッシュの中身が変わったら増える (表示を読み直すため) */
  version: number;
}

let view: View = { ready: false, enabled: false, store: null, version: 0 };
const listeners = new Set<() => void>();
const set = (v: Partial<View>) => {
  view = { ...view, ...v };
  listeners.forEach((l) => l());
};

/** 設定を読み直して、使う保存先を開き直す */
export async function refreshCacheView(initial?: Promise<Settings>): Promise<void> {
  const current = ++revision;
  // 初回の参照表を待つのは画像だけ。一覧は先に描画できる。
  if (initial) updateImages(null);
  try {
    const [settings, refs] = await Promise.all([initial ?? getSettings(), restoredIndex().catch(() => new Map())]);
    if (current !== revision) return;
    if (!restored || restored.size || refs.size) updateImages(refs);
    const s = settings.imageCache;
    if (!s.enabled) return set({ ready: true, enabled: false, store: null });
    const opened = await openStore(s.backend);
    if (current !== revision) return;
    set({ ready: true, enabled: true, store: opened.store });
  } catch {
    if (current !== revision) return;
    if (!restored) updateImages(new Map());
    set({ ready: true, enabled: false, store: null });
  }
}

/** 画像がキャッシュに入った / 消えた */
export const notifyCacheChanged = (): void => set({ version: view.version + 1 });

export function useCacheView(): View {
  const [, force] = useState(0);
  const rendered = view;
  useLayoutEffect(() => {
    const l = () => force((n) => n + 1);
    listeners.add(l);
    if (view !== rendered) l();
    return () => void listeners.delete(l);
  }, []);
  return rendered;
}
