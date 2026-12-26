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
  if (!result?.ok) throw new Error('409');
  return result;
}

async function store(items: SeqEntry[], handle: string, repair: boolean) {
  const posts = items.flatMap(it => it.snapshot ? [capturePost(handle, it.tweetId, it.snapshot)] : []);
  if (posts.length) await send(handle, { posts, repair });
  return posts.length;
}

function install() {
  const collector = installAutoCollect(state => panel.update(state), {
    ...defaultDeps(),
    accountId: account,
    onDataChanged: undefined,
    savedIds: async handle => new Set<string>((await send(handle, { ids: true })).ids),
    addCollected: (items, _, handle) => store(items, handle, false),
    repair: async (items, handle) => {
      await store(items, handle, true);
      return items.filter(it => it.snapshot.truncated).map(it => it.tweetId);
    },
    fillMissing: (items, handle) => store(items.flatMap(({ tweetId, snapshot }) => snapshot
      ? [{ tweetId, snapshot: { ...snapshot, text: '', url: '', truncated: true } }] : []), handle, true),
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
