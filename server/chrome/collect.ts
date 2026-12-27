import { detectAccount, setCurrentAccount } from '../../src/content/account';
import { defaultDeps, installAutoCollect, type SeqEntry } from '../../src/content/autocollect';
import { AutoCollectPanel } from '../../src/content/autocollectPanel';
import { openAutoCollectDialog } from '../../src/content/autocollectDialog';
import { handleMessage } from '../../src/content/messages';
import { isBookmarksPath } from '../../src/shared/selectors';
import { getCollectRun, getSettings, saveCollectRun } from '../../src/shared/settings';
import { capturePost } from './snapshot';

import {
  cleanupCollectUi, dropSavedCache, ensureCollectButton, scheduleCollectRefresh, setCollectSource,
  watchCollectData, watchPath,
} from '../../src/content/collect';
import { onContextInvalidated } from '../../src/content/context';
import { watchBody } from '../../src/content/domwatch';
import { closeAutoCollectDialog } from '../../src/content/autocollectDialog';
import { collectionBinding } from './buttons';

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

async function authorize(expected: string, handle?: string) {
  if (!handle || account() !== handle || !isBookmarksPath(location.pathname)) return false;
  const token = await collectionBinding(handle);
  if (token !== expected || account() !== handle || !isBookmarksPath(location.pathname)) return false;
  if (collector.state && ['countdown', 'running', 'paused', 'limit'].includes(collector.state.status)) return false;
  binding = token;
  return true;
}

function install() {
  const collector = installAutoCollect(state => {
    panel.update(state);
    if (!state || state.status === 'done' || state.status === 'stopped') {
      dropSavedCache();
      scheduleCollectRefresh();
    }
  }, {
    ...defaultDeps(),
    accountId: account,
    onDataChanged: undefined,
    saveRun: run => saveCollectRun({ ...run, serverBinding: binding }),
    loadRun: async () => {
      const run = await getCollectRun();
      if (!run?.serverBinding || !isBookmarksPath(location.pathname)) return null;
      if (binding) return binding === run.serverBinding ? run : null;
      if (document.hidden || !['running', 'paused', 'limit', 'countdown'].includes(run.status)) return null;
      return await authorize(run.serverBinding, run.accountId) ? run : null;
    },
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
  }, async (token, handle) => {
    const actual = account();
    const idle = !collector.state || ['done', 'stopped'].includes(collector.state.status);
    if (actual && handle && actual !== handle && idle) {
      const now = Date.now();
      const { speed, cap } = (await getSettings()).autoCollect;
      await saveCollectRun({
        serverBinding: token, accountId: handle, status: 'stopped', startedAt: now, updatedAt: now,
        imported: 0, skipped: 0, failed: 0, speed, cap,
        reason: 'refused-account',
      });
      return false;
    }
    return authorize(token, handle);
  });
  const panel = new AutoCollectPanel(collector, () => {
    void chrome.runtime.sendMessage({ type: 'serverManager' });
  });
  return collector;
}

const collector = install();
setCollectSource({
  async savedIds(handle) {
    const token = await collectionBinding(handle, true);
    return new Set((await send(handle, { binding: token, ids: true, manual: true })).ids);
  },
  async manual(handle, items) {
    const startedAt = Date.now();
    const token = await collectionBinding(handle);
    const request = (fields: object) => send(handle, { ...fields, manual: true, binding: token });
    const saved = new Set<string>((await request({ ids: true })).ids);
    const posts = items.map(({ tweetId, snapshot }, listIndex) => ({
      ...(saved.has(tweetId) ? { handle, tweetId } : capturePost(handle, tweetId, snapshot)), listIndex,
    }));
    const { skipped = [], waiting } = await request({ posts, startedAt });
    if (waiting) return 'pending';
    const prior = items.filter(item => saved.has(item.tweetId));
    if (prior.length) {
      await request({
        repair: true, startedAt, posts: prior.map(item => capturePost(handle, item.tweetId, item.snapshot)),
      }).catch(() => {});
    }
    const ids = items.filter(it => it.snapshot.truncated && !skipped.includes(it.tweetId))
      .sort((a, b) => Number(saved.has(a.tweetId)) - Number(saved.has(b.tweetId)))
      .map(it => it.tweetId);
    if (ids.length) void request({ full: ids }).catch(() => {});
    return items.filter(it => !saved.has(it.tweetId) && !skipped.includes(it.tweetId)).length;
  },
  async open() {
    const handle = account();
    if (!handle) return;
    const token = await collectionBinding(handle);
    if (await authorize(token, handle)) await openAutoCollectDialog(() => authorize(token, handle));
  },
});
const cleanup = [watchCollectData(), watchPath(), watchBody(scheduleCollectRefresh, true), cleanupCollectUi];
onContextInvalidated(() => cleanup.forEach(stop => stop()));
ensureCollectButton();

// ポップアップは確認画面だけを開く。開始には X 上の同意操作が必要。
chrome.runtime.onMessage.addListener((message, sender, reply) => {
  if (sender.id !== chrome.runtime.id) return;
  if (message?.type === 'ping') return reply({ ok: true });
  if (message?.type === 'serverChanged') {
    binding = '';
    closeAutoCollectDialog();
    dropSavedCache();
    void collector.stop();
    return;
  }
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
    if (!await authorize(message.binding, message.handle)) return reply(false);
    await openAutoCollectDialog(() => authorize(message.binding, message.handle));
    reply(true);
  }).catch(() => reply(false));
  return true;
});
