import { useEffect, useState } from 'preact/hooks';

/** 幅がこの値以下ならサイドパネル向けの狭いレイアウト。超えたらタブ版のレイアウト (同じ部品を共用) */
export const COMPACT_MAX = 520;

/** 表示先ごとの幅に合わせて狭いレイアウトへ切り替える。 */
export function useCompact(maxWidth = COMPACT_MAX): boolean {
  const [compact, setCompact] = useState(() => window.innerWidth <= maxWidth);
  useEffect(() => {
    const on = () => setCompact(window.innerWidth <= maxWidth);
    // matchMedia があれば、しきい値をまたいだときだけ通知させる (resize は連続で発火する)。無い環境 (jsdom) は resize
    if (typeof window.matchMedia === 'function') {
      const query = window.matchMedia(`(max-width: ${maxWidth}px)`);
      query.addEventListener('change', on);
      return () => query.removeEventListener('change', on);
    }
    window.addEventListener('resize', on);
    return () => window.removeEventListener('resize', on);
  }, [maxWidth]);
  return compact;
}
