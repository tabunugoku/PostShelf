import { detectAccount, setCurrentAccount } from '../../src/content/account';
import { defaultDeps, installAutoCollect, type SeqEntry } from '../../src/content/autocollect';
import { AutoCollectPanel } from '../../src/content/autocollectPanel';
import { openAutoCollectDialog } from '../../src/content/autocollectDialog';
import { handleMessage } from '../../src/content/messages';
import { isBookmarksPath } from '../../src/shared/selectors';
import { getSettings } from '../../src/shared/settings';
import { capturePost } from './snapshot';

let installed = false;
let binding = '';

function account() {
  const found = detectAccount();
  const id = found?.handle.toLowerCase();
  setCurrentAccount(found && id ? { ...found, id, lastSeenAt: Date.now() } : null);
  return id ?? null;
}

async function send(handle: string, fields: object) {
  if (account() !== handle || !isBookmarksPath(location.pathname)) throw new Error('409');
  const result = await chrome.runtime.sendMessage({ type: 'serverCollect', binding, handle, ...fields });
  if (!result?.ok) {
    void import('./buttons').then(view => view.refreshButtons());
    throw new Error('409');
  }
  return result;
}

async function repairSaved(items: SeqEntry[], handle: string, startedAt?: number) {
  const posts = items.flatMap(it => it.snapshot ? [capturePost(handle, it.tweetId, it.snapshot)] : []);
  if (!posts.length) return new Set<string>();
  return new Set<string>((await send(handle, { posts, repair: true, startedAt })).skipped);
}

function install() {
  const collector = installAutoCollect(state => panel.update(state), {
    ...defaultDeps(),
    accountId: account,
    onDataChanged: undefined,
    savedIds: async handle => new Set<string>((await send(handle, { ids: true })).ids),
    addCollected: async (items, startedAt, handle) => {
      // 本文のない行も、既存の投稿や前の一括保存の末尾を示す基準になる。
      const posts = items.map(({ tweetId, snapshot, listIndex }) => ({
        ...(snapshot ? capturePost(handle, tweetId, snapshot) : { handle, tweetId }), listIndex,
      }));
      const { skipped } = await send(handle, { posts, startedAt });
      if (skipped) return { skipped };
      return items.filter(item => item.snapshot).length;
    },
    repair: async (items, handle) => {
      const skipped = await repairSaved(items, handle, collector.state?.startedAt);
      return items.filter(it => !skipped.has(it.tweetId) && it.snapshot.truncated).map(it => it.tweetId);
    },
    fillMissing: async (items, handle) => {
      const rows = items.flatMap(({ tweetId, snapshot }) => snapshot
        ? [{ tweetId, snapshot: { ...snapshot, text: '', url: '', truncated: true } }] : []);
      return rows.length - (await repairSaved(rows, handle, collector.state?.startedAt)).size;
    },
  }, (handle, ids) => {
    if (ids.length) void send(handle, { full: ids.slice(0, 30) }).catch(() => {});
  });
  const panel = new AutoCollectPanel(collector, () => {
    void chrome.runtime.sendMessage({ type: 'serverManager' });
  });
  installed = true;
}

// ポップアップは確認画面だけを開く。開始には X 上の同意操作が必要。
chrome.runtime.onMessage.addListener((message, sender, reply) => {
  if (sender.id !== chrome.runtime.id) return;
  if (message?.type === 'readFullText' && sender.url === chrome.runtime.getURL('background.js')) {
    const matches = () => !!message.handle && detectAccount()?.handle.toLowerCase() === message.handle;
    const wait = { ok: false, reason: 'wait' };
    if (!matches()) return reply(wait);
    return handleMessage(message, result => reply(matches() ? result : wait));
  }
  if (message?.type !== 'serverDialog' || sender.url !== chrome.runtime.getURL('server.html')) return;
  void getSettings().then(async settings => {
    if (!settings.autoCollect.enabled || !isBookmarksPath(location.pathname) || account() !== message.handle) {
      return reply(false);
    }
    if (installed && binding !== message.binding) return reply(false);
    binding = message.binding;
    if (!installed) install();
    await openAutoCollectDialog();
    reply(true);
  }).catch(() => reply(false));
  return true;
});
