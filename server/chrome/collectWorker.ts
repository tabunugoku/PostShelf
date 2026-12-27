import { type FullTextItem, AUTO_CAP, defaultDeps, FullTextQueue } from '../../src/background/fulltext';
import { getSettings } from '../../src/shared/settings';
import { isBookmarksPath } from '../../src/shared/selectors';
import { connection, current, registrationBinding } from './session';
import { capturePost } from './snapshot';
import { serverFill } from '../../src/shared/libraryFill';
import { supportsSnapshot, supportsWrite } from '../../src/shared/libraryAccess';

const filters = { query: '', folder: '', offset: 0, metadataOnly: true };

async function clientFor(binding: string) {
  const session = await current();
  if (!session || binding !== registrationBinding(session)) throw new Error('409');
  return connection(session);
}

const expected = new WeakMap<FullTextItem, { handle: string; generation?: string }>();
const full = new FullTextQueue({
  ...defaultDeps(),
  ask: async (id, tweetId, item) => chrome.tabs.sendMessage(id, {
    type: 'readFullText', tweetId, waitMs: 3000, handle: expected.get(item!)?.handle,
  }),
  lookup: async item => {
    const { accountId, tweetId } = item;
    const source = expected.get(item);
    if (!source || !/^[1-9]\d{0,19}$/.test(tweetId)) return;
    const post = await (await clientFor(accountId)).saved(tweetId);
    if (!post?.snapshot.truncated || post.archived) return;
    source.generation ??= post.version.generation;
    if (source.generation !== post.version.generation) return;
    return { ...post, snapshot: { ...post.snapshot, url: 'https://x.com/i/web/status/' + tweetId } };
  },
  isFull: async ({ accountId, tweetId }) => {
    const post = await (await clientFor(accountId)).saved(tweetId);
    return !!post && !post.snapshot.truncated;
  },
  fill: async (item, view) => {
    const client = await clientFor(item.accountId);
    const source = expected.get(item);
    const post = await client.saved(item.tweetId);
    if (!post || post.archived || source?.generation !== post.version.generation ||
        post.snapshot.handle !== view.handle || !Object.keys(serverFill(post.snapshot, view)).length) return 0;
    // 本文の更新と独立して、同じ世代の欠けた情報だけを補う。
    const input = capturePost(source.handle, item.tweetId, {
      ...view, url: '', text: '', truncated: true, translated: post.snapshot.translated,
    });
    const result = await client.sync(filters, { add: {
      operation: crypto.randomUUID(), kind: 'enrich', input, base: post.version, automatic: true,
    } });
    return result.offline ? 0 : 1;
  },
  refresh: async (item, text) => {
    const { accountId, tweetId } = item;
    const client = await clientFor(accountId);
    const post = await client.saved(tweetId);
    if (!post?.snapshot.truncated || post.archived || !!post.snapshot.translated !== !!text.translated) return false;
    const { page } = await client.sync(filters);
    const source = expected.get(item);
    if (source?.generation !== post.version.generation || source.handle !== page.handle) return false;
    const input = capturePost(page.handle, tweetId, {
      ...post.snapshot, text: text.text, segments: text.segments, truncated: undefined,
    });
    const result = await client.sync(filters, { add: {
      operation: crypto.randomUUID(), kind: 'enrich', input, base: post.version, automatic: true,
    } });
    return !result.offline && (await client.saved(tweetId))?.snapshot.text === text.text;
  },
});

type Request = {
  binding: string;
  handle: string;
  ids?: boolean;
  full?: string[];
  posts?: ReturnType<typeof capturePost>[];
  repair?: boolean;
};

// コンテンツ側には認証情報、検索結果、汎用の変更 API を渡さない。
async function collect(message: Request) {
  const { binding, handle, posts } = message;
  if (!(await getSettings()).autoCollect.enabled) return;
  const client = await clientFor(binding);
  const { page } = await client.sync(filters);
  if (handle !== page.handle || !page.scopes.includes('save')) return;
  if (message.ids) return { ok: true, ids: await client.savedIds() };
  if (Array.isArray(message.full)) {
    if (!supportsSnapshot(page.writes) || !supportsWrite(page.writes, 'enrich')) return { ok: false };
    const items = message.full.slice(0, AUTO_CAP).map(tweetId => ({ accountId: binding, tweetId }));
    for (const item of items) expected.set(item, { handle });
    void full.enqueue(items, 'auto').catch(() => {});
    return { ok: true };
  }
  if (!Array.isArray(posts) || posts.some(p => p.handle !== handle || !/^[1-9]\d{0,19}$/.test(p.tweetId))) return;
  const result = await client.sync(filters, { collect: { posts, handle, repair: !!message.repair } });
  return { ok: !result.pending.some(item => item.conflict && posts.some(p => p.tweetId === item.input.tweetId)) };
}

/** 登録を確定済みの試用版で、ブックマーク一覧からの要求だけを受ける。 */
export const handleCollect: Parameters<typeof chrome.runtime.onMessage.addListener>[0] = (message, sender, reply) => {
  if (sender.id !== chrome.runtime.id || sender.frameId !== 0 || !sender.url || !sender.tab) return;
  const url = new URL(sender.url);
  if (!['https://x.com', 'https://twitter.com'].includes(url.origin)) return;
  if (message?.type === 'serverManager') {
    void chrome.tabs.create({ url: chrome.runtime.getURL('server.html') });
    return;
  }
  if (message?.type !== 'serverCollect' || !isBookmarksPath(url.pathname)) return;
  void collect(message).then(reply, () => reply({ ok: false }));
  return true;
};
