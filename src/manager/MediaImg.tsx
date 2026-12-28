import { useBackend } from './backend';
import { useEffect, useRef, useState } from 'preact/hooks';
import { useRestoredHash, useCacheView } from './cacheView';
import { readRestored } from '../shared/restoredImages';

/**
 * 画像 1 枚の表示。キャッシュがあればキャッシュ (Blob から作った object URL。使い終わったら解放) を使い、
 * 無いときだけ X の URL を読む。キャッシュがオフなら、いつもどおり URL をそのまま読む。
 * name: キャッシュ上の名前 ('1', '2', … / 'video-thumb')。cacheable: false のときは (ビューアが別の URL を試すとき) キャッシュを見ない
 */
export interface MediaImgProps {
  tweetId: string;
  name: string;
  src: string;
  cacheable?: boolean;
  alt?: string;
  loading?: 'lazy' | 'eager';
  onError?: () => void;
}

export function MediaImg(props: MediaImgProps) {
  const server = useBackend();
  if (server) return <>{server.image(props.src, props.tweetId, undefined, props.alt)}</>;
  return <LocalMedia {...props} />;
}

function LocalMedia(props: MediaImgProps) {
  const hash = useRestoredHash(props.src);
  if (hash === null) return <img alt="" />;
  if (hash) return <LocalImage {...props} hash={hash} key={hash} />;
  // キャッシュを見ない画像は、キャッシュの状態の変化 (version の更新) で再描画しないよう、購読する部品に入らない
  if (props.cacheable === false) return <PlainImg {...props} />;
  return <CachedImg {...props} />;
}

type AvatarProps = { src: string; class: string; size?: number };

/** 復元済みのプロフィール画像は X に問い合わせない。 */
export function ProfileImage(props: AvatarProps) {
  const server = useBackend();
  if (server) return <>{server.image(props.src, undefined, props.class)}</>;
  return <LocalProfile {...props} />;
}

function LocalProfile(props: AvatarProps) {
  const hash = useRestoredHash(props.src);
  if (hash === null) return <img class={props.class} alt="" />;
  if (hash) return <LocalImage {...props} hash={hash} key={hash} alt="" loading="lazy" />;
  return (
    <img
      class={props.class}
      src={props.src}
      width={props.size}
      height={props.size}
      loading="lazy"
      decoding="async"
      alt=""
    />
  );
}

function LocalImage(props: Omit<MediaImgProps, 'tweetId' | 'name'> & Partial<AvatarProps> & { hash: string }) {
  const ref = useRef<HTMLImageElement>(null);
  const near = useNearViewport(ref, true);
  const [url, setUrl] = useState<string>();
  useEffect(() => {
    if (!near) return;
    let active = true;
    let object: string | undefined;
    void readRestored(props.hash).then((blob) => {
      if (!active) return;
      if (blob) object = URL.createObjectURL(blob);
      setUrl(object ?? props.src);
    }).catch(() => active && setUrl(props.src));
    return () => {
      active = false;
      if (object) URL.revokeObjectURL(object);
    };
  }, [near, props.hash, props.src]);
  return (
    <img
      ref={ref}
      src={url}
      class={props.class}
      width={props.size}
      height={props.size}
      alt={props.alt}
      decoding="async"
      loading={props.loading}
      onError={props.onError}
    />
  );
}

/** キャッシュを見ずに、X の URL をそのまま読む */
function PlainImg(props: MediaImgProps) {
  return <img src={props.src} alt={props.alt ?? ''} decoding="async" loading={props.loading} onError={props.onError} />;
}

/** 画面の近くに来たら true。IntersectionObserver が無い環境 (jsdom など) では、すぐ true */
function useNearViewport(target: { current: Element | null }, active: boolean): boolean {
  const [near, setNear] = useState(typeof IntersectionObserver === 'undefined');
  useEffect(() => {
    const el = target.current;
    if (near || !active || !el) return;
    // 画面の外の画像まで、IndexedDB の読み込みと object URL の確保を先行させない
    const io = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) setNear(true);
      },
      { rootMargin: '400px' },
    );
    io.observe(el);
    return () => io.disconnect();
  }, [near, active]);
  return near;
}

function CachedImg(props: MediaImgProps) {
  const view = useCacheView();
  const useCache = view.enabled && !!view.store;
  const [cached, setCached] = useState<{ key: string; url: string | null } | null>(null);
  const placeholder = useRef<HTMLImageElement>(null);
  const near = useNearViewport(placeholder, useCache);
  const key = `${props.tweetId}/${props.name}/${view.version}/${props.src}`;
  useEffect(() => {
    if (!useCache || !near || !view.store) return;
    let alive = true;
    let obj: string | null = null;
    view.store
      .get(props.tweetId, props.name)
      .then((blob) => {
        if (!alive) return;
        obj = blob ? URL.createObjectURL(blob) : null;
        setCached({ key, url: obj });
      })
      .catch(() => alive && setCached({ key, url: null })); // 読めなければ X の URL へ
    return () => {
      alive = false;
      if (obj) URL.revokeObjectURL(obj);
    };
  }, [useCache, near, view.store, key]);

  // 設定を読み終えるまで / キャッシュを確かめ終えるまでは、X の URL を読みに行かない
  const waiting = !view.ready || (useCache && cached?.key !== key);
  if (waiting) return <img ref={placeholder} alt={props.alt ?? ''} decoding="async" style="visibility:hidden" />;
  const url = useCache && cached?.key === key && cached.url ? cached.url : props.src;
  return <img src={url} alt={props.alt ?? ''} decoding="async" loading={props.loading} onError={props.onError} />;
}
