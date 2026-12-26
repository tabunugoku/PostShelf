import { detectAccount } from '../../src/content/account';
import { extractTweet, tweetIdOf } from '../../src/content/snapshot';
import { queryAllFirst } from '../../src/shared/selectors';

declare const __SERVER_ENDPOINT__: string;
const manager = typeof __SERVER_ENDPOINT__ === 'undefined' ? 'manager.html' : 'server.html';

// 拡張の表示画面から指示されたときだけ、現在の詳細ページを読む。保存先や認証情報を受け取らない。
chrome.runtime.onMessage.addListener((message, sender, reply) => {
  if (sender.id !== chrome.runtime.id || sender.url !== chrome.runtime.getURL(manager) ||
      message !== 'currentPost') return;
  const id = /^\/(?:[^/]+|i\/web)\/status\/(\d+)(?:\/|$)/.exec(location.pathname)?.[1];
  const handle = detectAccount()?.handle.toLowerCase();
  const article = id && queryAllFirst(document, 'tweet').els.find(el => tweetIdOf(el) === id);
  const post = article && extractTweet(article);
  if (!post || !handle) {
    reply(null);
    return;
  }
  const snapshot = post.snapshot;
  const quote = snapshot.quote;
  reply({
    handle, tweetId: post.tweetId,
    snapshot: {
      author: snapshot.author, handle: snapshot.handle, text: snapshot.text,
      ...(snapshot.translated && { translated: true }),
      ...(snapshot.truncated && { truncated: true }),
      ...(quote && { quote: { author: quote.author, handle: quote.handle, text: quote.text } }),
      media: snapshot.media.filter(url => url.startsWith('https://pbs.twimg.com/media/')).slice(0, 4),
    },
  });
});
