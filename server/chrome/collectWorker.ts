import { type FullTextItem, AUTO_CAP, MANUAL_CAP, RETRY_MS, defaultDeps, FullTextQueue } from '../../src/background/fulltext';
import { parsePostUrl } from '../../src/shared/activeTab';
import { getFullTextTries, getSettings } from '../../src/shared/settings';
import { isBookmarksPath } from '../../src/shared/selectors';
import { connection, current, registrationBinding } from './session';
import { capturePost } from './snapshot';
import { supportsSnapshot, supportsWrite } from '../../src/shared/libraryAccess';

const filters = { query: '', folder: '', offset: 0, metadataOnly: true };

async function clientFor(binding: string) {
  const session = await current();
  if (!session || binding !== registrationBinding(session)) throw new Error('409');
  return connection(session);
}

// 切り替え前の要求はその一件だけを飛ばし、新しい登録の待ち行列を止めない。
async function savedFor({ accountId, tweetId }: FullTextItem) {
  try {
    return await (await clientFor(accountId)).saved(tweetId);
  } catch (error) {
    if (error instanceof Error && ['401', '409'].includes(error.message)) return;
    throw error;
  }
}

const expected = new WeakMap<FullTextItem, { handle: string; generation?: string }>();
const full = new FullTextQueue({
  ...defaultDeps(),
  isCurrent: async item => {
    const session = await current();
    return !!session && registrationBinding(session) === item.accountId;
  },
  ask: async (id, tweetId, item) => chrome.tabs.sendMessage(id, {
    type: 'readFullText', tweetId, waitMs: 3000, handle: expected.get(item!)?.handle,
  }),
  lookup: async item => {
    const { tweetId } = item;
    const source = expected.get(item);
    if (!source || !/^[1-9]\d{0,19}$/.test(tweetId)) return;
    const post = await savedFor(item);
    if (!post?.snapshot.truncated || post.archived) return;
    source.generation ??= post.version.generation;
    if (source.generation !== post.version.generation) return;
    return { ...post, snapshot: { ...post.snapshot, url: 'https://x.com/i/web/status/' + tweetId } };
  },
  isFull: async item => {
    const post = await savedFor(item);
    return !!post && !post.snapshot.truncated;
  },
  refreshWithFill: async (item, text) => {
    const { accountId, tweetId } = item;
    const client = await clientFor(accountId);
    const post = await client.saved(tweetId);
    if (!post?.snapshot.truncated || post.archived) return false;
    if (post.snapshot.translated && !text.translated) return false;
    if (text.fill && text.fill.handle !== post.snapshot.handle) return false;
    const { page } = await client.sync(filters);
    const source = expected.get(item);
    if (source?.generation !== post.version.generation || source.handle !== page.handle) return false;
    const input = capturePost(page.handle, tweetId, {
      author: post.snapshot.author, handle: post.snapshot.handle, media: [],
      ...text.fill, url: '', text: text.text, segments: text.segments, translated: text.translated,
    });
    const result = await client.sync(filters, { add: {
      operation: crypto.randomUUID(), kind: 'enrich', input, base: post.version, automatic: true,
    } });
    return !result.offline && (await client.saved(tweetId))?.snapshot.text === text.text;
  },
});

/** 単発保存も自動取り込みと同じ取得間隔・停止条件に従う。 */
export async function fetchSaved(binding: string, handle: string, tweetId: string) {
  const item = { accountId: binding, tweetId };
  expected.set(item, { handle });
  await full.enqueue([item], 'save');
}

/** 設定をオフにしたら開いた裏タブも片付ける。 */
export async function stopFullText() {
  if (full.busy) await full.stop();
}

type Request = {
  manual?: boolean;
  saved?: string;
  binding: string;
  handle: string;
  ids?: boolean;
  full?: string[];
  startedAt?: number;
  posts?: {
    tweetId: string;
    handle: string;
    snapshot?: ReturnType<typeof capturePost>['snapshot'];
    listIndex?: number;
    version?: { generation: string; revision: number };
  }[];
  repair?: boolean;
};

// コンテンツ側には認証情報、検索結果、汎用の変更 API を渡さない。
async function collect(message: Request, mode: 'list' | 'manual' | 'supplement' = 'list', detail?: string | null) {
  const { binding, handle, posts } = message;
  if (mode === 'list' && message.manual !== true && !(await getSettings()).autoCollect.enabled) return;
  const client = await clientFor(binding);
  const { page } = await client.sync(filters);
  if (handle !== page.handle || !page.scopes.includes('save')) return;
  if (mode === 'supplement') {
    if (!Array.isArray(posts) || posts.length > 500 || posts.some(post => !post.version || !post.snapshot ||
        post.handle !== handle || !/^[1-9]\d{0,19}$/.test(post.tweetId))) return;
    await client.sync(filters, { collect: { posts, handle, repair: true, detail } });
    return { ok: true };
  }
  if (mode === 'manual' && message.saved) {
    if (!/^[1-9]\d{0,19}$/.test(message.saved)) return;
    void fetchSaved(binding, handle, message.saved).catch(() => {});
    return { ok: true };
  }
  if (mode === 'manual' && !Array.isArray(message.full)) return;
  if (message.ids) return { ok: true, ids: await client.savedIds() };
  if (Array.isArray(message.full)) {
    if (!supportsSnapshot(page.writes) || !supportsWrite(page.writes, 'enrich')) return { ok: false };
    let ids = message.full;
    if (mode === 'list' && message.manual) {
      const needed: string[] = [];
      for (const id of ids) {
        if (!/^[1-9]\d{0,19}$/.test(id)) continue;
        const post = await client.saved(id);
        if (post?.snapshot.truncated && !post.archived) needed.push(id);
        if (needed.length === AUTO_CAP) break;
      }
      ids = needed;
    }
    if (mode === 'manual') {
      // 前回の失敗分で先頭が埋まっても未試行分を先に処理する。
      const tries = await getFullTextTries();
      const threshold = Date.now() - RETRY_MS;
      const recent = (id: string) => Number(tries[binding + ':' + id] >= threshold);
      ids = [...ids].sort((a, b) => recent(a) - recent(b));
    }
    const items = ids.slice(0, mode === 'manual' ? MANUAL_CAP : AUTO_CAP)
      .map(tweetId => ({ accountId: binding, tweetId }));
    for (const item of items) expected.set(item, { handle });
    void full.enqueue(items, mode === 'manual' ? 'manual' : 'auto').catch(() => {});
    return { ok: true };
  }
  if (!Array.isArray(posts) || posts.some(p => p.handle !== handle || !/^[1-9]\d{0,19}$/.test(p.tweetId))) return;
  const result = await client.sync(filters, {
    collect: { posts, handle, startedAt: message.startedAt, repair: !!message.repair },
  });
  // 日時の基準にしただけの行の既存の競合で、新規分まで失敗扱いにしない。
  const targets = new Set(posts.filter(p => p.snapshot).map(p => p.tweetId));
  const skipped = result.skipped?.filter(id => targets.has(id));
  // 先に競合していた投稿は今回の書き込みから外した。成功した別の投稿まで再試行させない。
  for (const id of skipped ?? []) targets.delete(id);
  const ok = !result.pending.some(item => item.conflict && item.input.tweetId && targets.has(item.input.tweetId));
  const waiting = message.manual && result.pending.some(item => item.input.tweetId && targets.has(item.input.tweetId));
  if (waiting) return { ok, waiting: true, skipped };
  return skipped?.length ? { ok, skipped } : { ok };
}

/** 試用版の管理画面、X の一覧、詳細画面で許す取り込み・補完の操作を分ける。 */
export const handleCollect: Parameters<typeof chrome.runtime.onMessage.addListener>[0] = (message, sender, reply) => {
  if (sender.id !== chrome.runtime.id || !sender.url) return;
  if (message?.type === 'serverFullText') {
    const file = sender.url.split('#')[0];
    if (!['manager.html', 'sidepanel.html', 'overlay.html'].some(path => chrome.runtime.getURL(path) === file)) return;
    const task = message.stop ? clientFor(message.binding).then(stopFullText) : collect(message, 'manual');
    void task.then(reply, () => reply({ ok: false }));
    return true;
  }
  if (sender.frameId !== 0 || !sender.tab) return;
  const url = new URL(sender.url);
  if (!['https://x.com', 'https://twitter.com'].includes(url.origin)) return;
  if (message?.type === 'serverSupplement') {
    void collect(message, 'supplement', parsePostUrl(sender.url)).then(reply, () => reply({ ok: false }));
    return true;
  }
  if (message?.type === 'serverManager') {
    void chrome.tabs.create({ url: chrome.runtime.getURL('manager.html') });
    return;
  }
  if (message?.type !== 'serverCollect' || !isBookmarksPath(url.pathname)) return;
  void collect(message).then(reply, () => reply({ ok: false }));
  return true;
};
