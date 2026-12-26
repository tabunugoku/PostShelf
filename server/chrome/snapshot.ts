import type { Snapshot } from '../../src/shared/libraryModels';

/** 保存と補完で同じサーバー用の項目だけを渡す。 */
export function capturePost(handle: string, tweetId: string, snapshot: Snapshot) {
  const quote = snapshot.quote;
  return {
    handle, tweetId,
    snapshot: {
      author: snapshot.author, handle: snapshot.handle, text: snapshot.text,
      ...(snapshot.translated && { translated: true }),
      ...(snapshot.truncated && { truncated: true }),
      ...(quote && { quote: { author: quote.author, handle: quote.handle, text: quote.text } }),
      media: snapshot.media.filter(url => url.startsWith('https://pbs.twimg.com/media/')).slice(0, 4),
    },
  };
}
