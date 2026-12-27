import type { QuoteSnapshot, Snapshot } from '../../src/shared/libraryModels';
import { isXImageUrl } from '../../src/shared/media';

function visibleFields(post: QuoteSnapshot | Snapshot) {
  const { avatar, createdAt, segments, videoPoster } = post;
  return {
    author: post.author, handle: post.handle, text: post.text,
    ...(isXImageUrl(avatar) && { avatar }),
    ...(createdAt && { createdAt }),
    ...(segments?.length && segments.map(part => part.v).join('') === post.text && { segments }),
    ...(post.translated && { translated: true as const }),
    ...(post.hasVideo !== undefined && { hasVideo: post.hasVideo }),
    ...(isXImageUrl(videoPoster) && { videoPoster }),
    media: post.media.filter(url => url.startsWith('https://pbs.twimg.com/media/')).slice(0, 4),
  };
}

/** 保存と補完で同じサーバー用の項目だけを渡す。 */
export function capturePost(handle: string, tweetId: string, snapshot: Snapshot) {
  const quote = snapshot.quote;
  return {
    handle, tweetId,
    snapshot: {
      ...visibleFields(snapshot),
      ...(snapshot.hasLink !== undefined && { hasLink: snapshot.hasLink }),
      ...(snapshot.truncated && { truncated: true as const }),
      ...(quote && { quote: { ...visibleFields(quote), ...(quote.url && { url: quote.url }) } }),
    },
  };
}
