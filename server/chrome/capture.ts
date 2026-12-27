import { capturePost } from './snapshot';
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
  const account = detectAccount();
  const handle = account?.handle.toLowerCase();
  const article = id && queryAllFirst(document, 'tweet').els.find(el => tweetIdOf(el) === id);
  const post = article && extractTweet(article);
  if (!post || !handle) {
    reply(null);
    return;
  }
  reply({ ...capturePost(handle, post.tweetId, post.snapshot), profileAvatar: account?.avatar });
});
