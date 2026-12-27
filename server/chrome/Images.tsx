import { useEffect, useRef, useState } from 'preact/hooks';
import { visitPostImages, withImageSize } from '../../src/shared/media';
import { getSettings } from '../../src/shared/settings';
import { connection, current, registrationBinding, type Page } from './session';
import { imageScope, readImage, serverStore } from './imageCache';

type Props = {
  page: Page & { binding: string };
  post?: Page['posts'][number];
  offline: boolean;
};

/** 管理画面でも同じ登録の画像だけを Blob として渡す。 */
export function Picture({ page, post, offline, image, avatar, inline }: Props & {
  image: string;
  avatar: boolean;
  inline?: { className?: string; alt?: string };
}) {
  const slot = useRef<HTMLElement | null>(null);
  const attach = (node: HTMLElement | null) => { slot.current = node; };
  const [src, setSrc] = useState('');
  useEffect(() => {
    const controller = new AbortController();
    const signal = controller.signal;
    let url = '';
    async function show() {
      const session = await current();
      if (!session || session.account !== page.account || session.epoch !== page.epoch ||
          session.serverId !== page.serverId || registrationBinding(session) !== page.binding) return;
      const client = connection(session);
      const scope = await imageScope(session.endpoint ?? '', page);
      const target = post ? { tweet: post.tweetId, key: image, ...post.version } : null;
      // 同じ保存先の複数タブで、同じ転送の取消や容量の確保を競合させない。
      await navigator.locks.request('server-images-' + scope, { signal }, async () => {
        const cfg = (await getSettings()).imageCache;
        await client.check();
        const store = await serverStore(scope, cfg.enabled ? cfg.backend : 'idb').catch(() => null);
        const blob = await readImage(client, store, target, cfg, offline, false, signal, post?.savedAt ?? Date.now());
        if (!blob || signal.aborted) return;
        url = URL.createObjectURL(blob);
        setSrc(url);
      });
    }
    // 画面外の画像まで一括取得しない。読み込みが失敗しても投稿の本文は残す。
    const observer = typeof IntersectionObserver === 'undefined' ? null : new IntersectionObserver(entries => {
      if (!entries.some(entry => entry.isIntersecting)) return;
      observer?.disconnect();
      void show().catch(() => {});
    });
    if (observer) observer.observe(slot.current!);
    else void show().catch(() => {});
    return () => {
      observer?.disconnect();
      controller.abort();
      if (url) URL.revokeObjectURL(url);
      setSrc('');
    };
  }, [page.binding, offline, image, post?.version?.generation, post?.version?.revision, post ? 0 : page]);
  if (inline) return <img
    ref={attach}
    class={inline.className}
    alt={inline.alt ?? ''}
    src={src || undefined}
    decoding="async"
  />;
  const size = avatar ? 28 : 56;
  return <span ref={attach} style={{ display: 'inline-flex', minWidth: 1, minHeight: 1, verticalAlign: 'middle' }}>
    {src && <img
      src={src}
      alt=""
      width={size}
      height={size}
      style={{ objectFit: 'cover', borderRadius: avatar ? '50%' : 6, marginRight: 4 }}
    />}
  </span>;
}

/** 投稿と引用の写真・動画サムネイル・アイコン、または本人のプロフィールを表示する。 */
export function Images(props: Props) {
  if (!props.post) return <Picture {...props} image="" avatar />;
  const keys = new Map<string, boolean>();
  visitPostImages(props.post, (url, avatar) => keys.set(withImageSize(url, 'large'), avatar));
  return <>{Array.from(keys, ([image, avatar]) =>
    <Picture
      {...props}
      key={image}
      image={image}
      avatar={avatar}
    />)}</>;
}
