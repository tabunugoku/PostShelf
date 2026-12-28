import { detectAccount, getCurrentAccount, setCurrentAccount } from '../../src/content/account';
import { cleanupButtonUi, initButtons, refreshAll, setButtonSource } from '../../src/content/buttons';
import { onContextInvalidated } from '../../src/content/context';
import { watchBody } from '../../src/content/domwatch';
import { initHealth } from '../../src/content/health';
import { watchDisplaySettings } from '../../src/content/managerOverlay';
import { setNativeBookmark } from '../../src/content/native';
import { capturePost } from './snapshot';
import { extractTweet, fillSource } from '../../src/content/snapshot';
import { getSettings } from '../../src/shared/settings';
import { parsePostUrl } from '../../src/shared/activeTab';
import { findArticle, handleMessage } from '../../src/content/messages';
import { closePopovers, installGlobalHandlers, setPopoverSource } from '../../src/content/popover';
import { t } from '../../src/shared/strings';
import { editor, type ButtonRequest, type ButtonState } from './editor';

const notice = document.createElement('aside');
notice.setAttribute('role', 'alert');
notice.style.cssText = 'position:fixed;bottom:16px;left:16px;max-width:min(360px,90vw);z-index:2147483646;' +
  'padding:14px;border-radius:12px;background:#172536;color:white;font:14px/1.5 system-ui';
const handle = () => detectAccount()?.handle.toLowerCase() ?? '';
let binding: string | undefined;
let generation = 0;

let dismissed = '';
function showStatus(message = '') {
  if (message !== dismissed) dismissed = '';
  if (!message || dismissed) return notice.remove();
  if (notice.isConnected && notice.firstChild?.textContent === message) return;
  const button = document.createElement('button');
  button.textContent = t('openManager');
  button.onclick = () => void chrome.runtime.sendMessage({ type: 'openManager' });
  const close = document.createElement('button');
  close.textContent = t('dismiss');
  close.onclick = () => {
    dismissed = message;
    notice.remove();
  };
  notice.replaceChildren(message, ' ', button, close);
  document.body.append(notice);
}

async function send(request: ButtonRequest, passive = false): Promise<ButtonState> {
  const before = generation;
  if (!request.handle || request.handle !== handle()) throw new Error('ACCOUNT');
  const result = await chrome.runtime.sendMessage({ type: 'serverButton', ...request });
  if (generation !== before || request.handle !== handle()) throw new Error('401');
  if (!result || result.error) {
    const messages: Record<string, string> = {
      BLOCKED: 'serverFolderBlocked', PENDING: 'serverPending', '409': 'serverConflict', UPDATE: 'serverNeedUpdate',
      '403': 'serverNeedGrant', '401': 'serverNeedGrant',
    };
    const key = messages[result?.error];
    if (passive && result?.error === 'ACCOUNT') showStatus();
    else if (key) showStatus(t(key));
    else if (result?.error === 'ACCOUNT') showStatus(t('saveCurrentWrongAccount', '@' + request.handle));
    else showStatus(t('errorStorage'));
    throw new Error(result?.error ?? 'OFFLINE');
  }
  if (binding && binding !== result.binding) closePopovers();
  binding = result.binding;
  const status = [result.blocked && t('serverFolderBlocked'), result.offline && t('serverOffline'),
    result.conflict && t('serverConflict'), result.pending && t('serverPending')].filter(Boolean);
  showStatus(status.join(' · '));
  if (request.action) refresh();
  return result;
}

/** 開始時の登録を固定し、途中で別の保存先に切り替えない。 */
export async function collectionBinding(account: string, passive = false) {
  const state = await send({ handle: account, ids: [] }, passive);
  if (state.blocked || !state.canSave) {
    if (!passive && !state.canSave) showStatus(t('serverNeedGrant'));
    throw new Error('403');
  }
  return state.binding;
}

const seen = new Map<string, string>();
let visible: { account: string; state: ButtonState } | undefined;
async function supplement(account: string, state: ButtonState) {
  if (!state.canSave || state.blocked || state.offline || binding !== state.binding ||
      document.hidden || handle() !== account) return;
  const posts = state.posts.flatMap(({ tweetId, archived, version }) => {
    const article = !archived && findArticle(tweetId);
    const item = article && extractTweet(article);
    if (!item || item.tweetId !== tweetId) return [];
    const { text, translated, truncated, url, segments } = item.snapshot;
    const snapshot = { ...fillSource(item), text, translated, truncated, url, segments };
    const post = { ...capturePost(account, tweetId, snapshot), version };
    const key = JSON.stringify([state.binding, location.pathname, post]);
    if (seen.get(tweetId) === key) return [];
    seen.set(tweetId, key);
    if (seen.size > 2000) seen.delete(seen.keys().next().value!);
    return [post];
  });
  if (!posts.length) return;
  const result = await chrome.runtime.sendMessage({
    type: 'serverSupplement', binding: state.binding, handle: account, posts,
  }).catch(() => null);
  if (!result?.ok) for (const post of posts) seen.delete(post.tweetId);
}

setPopoverSource((id, snapshot) => editor(handle(), id, snapshot, send));
// 同じ描画で追加された記事をまとめる。本文・画像は読まない。
type Badges = Pick<ButtonState, 'posts' | 'folders'>;
let batch: { ids: Set<string>; result: Promise<Badges | undefined> } | undefined;
setButtonSource(ids => {
  if (!batch) {
    const account = getCurrentAccount()?.id;
    const targets = new Set<string>();
    const result = new Promise<void>(resolve => setTimeout(resolve, 120)).then(async () => {
      if (batch?.ids === targets) batch = undefined;
      const data: Badges = { posts: [], folders: [] };
      if (!account || account !== getCurrentAccount()?.id) return data;
      const all = [...targets];
      for (let i = 0; i < all.length; i += 500) {
        const state = await send({ handle: account, ids: all.slice(i, i + 500) }, true);
        visible = { account, state };
        void supplement(account, state).catch(() => {});
        data.folders = state.folders;
        data.posts.push(...state.posts);
      }
      return data;
    }).catch(error => {
      // 切断・一時エラーで保存済みの印を消さない。登録が変わった場合だけ消去する。
      if (error instanceof Error && ['ACCOUNT', '401', '403'].includes(error.message)) {
        return { posts: [], folders: [] };
      }
      showStatus(t('errorStorage'));
      return undefined;
    });
    batch = { ids: targets, result };
  }
  for (const id of ids) batch.ids.add(id);
  return batch.result;
});

function checkAccount() {
  const id = handle();
  if (id === (getCurrentAccount()?.id ?? '')) return;
  generation++;
  batch = undefined;
  binding = undefined;
  dismissed = '';
  notice.remove();
  closePopovers();
  setCurrentAccount(id ? { id, handle: id, lastSeenAt: Date.now() } : null);
}

/** 取り込み停止時は、記事の追加を待たずに保留理由を照合する。 */
export function refreshButtons() {
  void send({ handle: handle(), ids: [] }).catch(() => {});
}

function refresh() {
  if (document.hidden) return;
  checkAccount();
  void refreshAll().catch(() => {});
}

chrome.runtime.onMessage.addListener((msg, sender, reply) => {
  if (sender.id !== chrome.runtime.id) return;
  if (msg?.type === 'getDiagnostics') return handleMessage(msg, reply);
  if (sender.url === chrome.runtime.getURL('sidepanel.html')) {
    const id = parsePostUrl(location.href);
    const article = id && findArticle(id);
    if (msg?.type === 'serverPanelPost') {
      const post = article && extractTweet(article);
      reply(post && { ...post, handle: handle() });
      return;
    }
    if (msg?.type === 'serverPanelNative' && article && id === msg.tweetId) {
      const account = handle();
      void getSettings().then(async settings => {
        if (!settings.syncNative || !account) return;
        const result = await send({ handle: account, ids: [id], binding: msg.binding });
        if (!!result.posts.length === msg.want && findArticle(id) === article) setNativeBookmark(article, msg.want);
      }).catch(() => {});
      refresh();
    }
  }
  if (msg?.type === 'serverChanged') {
    generation++;
    batch = undefined;
    binding = undefined;
    closePopovers();
    notice.remove();
    setCurrentAccount(null);
    refresh();
  }
});

checkAccount();
const stops = [installGlobalHandlers(), initHealth(), initButtons(), watchDisplaySettings(refresh)];
let scheduled = 0;
stops.push(watchBody(() => {
  if (!scheduled) scheduled = window.setTimeout(() => {
    scheduled = 0;
    checkAccount();
    if (visible) void supplement(visible.account, visible.state).catch(() => {});
  }, 500);
}, ['href', 'src']));
const timer = window.setInterval(refresh, 30000);
document.addEventListener('visibilitychange', refresh);
onContextInvalidated(() => {
  for (const stop of stops) stop();
  clearTimeout(scheduled);
  clearInterval(timer);
  document.removeEventListener('visibilitychange', refresh);
  notice.remove();
  cleanupButtonUi();
});
