import { ancestors } from '../../src/shared/folderRules';
import { overlayGrant } from '../../src/background/overlay';
import { isTrustedStorageSender } from '../../src/background/storageOps';
import { openManager } from '../../src/shared/panel';
import { capturePost } from './snapshot';
import { connection, current, registrationBinding } from './session';
import { holdReason, type Pending } from './sync';
import type { ButtonRequest, ButtonState } from './editor';

/** X 側には表示中の投稿の所属と版だけを返す。操作の種類と ID は拡張側で決める。 */
export async function buttonRequest(request: ButtonRequest, background = false): Promise<ButtonState> {
  const session = await current();
  if (!session) throw new Error('401');
  const binding = registrationBinding(session);
  const { handle, ids, action, base } = request;
  if (!handle || (session.handle && session.handle !== handle)) throw new Error('ACCOUNT');
  if ((action || request.binding !== undefined) && binding !== request.binding) throw new Error('401');
  if (!Array.isArray(ids) || ids.length > 500 || ids.some(id => !/^[1-9]\d{0,19}$/.test(id))) throw new Error('400');
  const filters = { query: '', folder: '', offset: 0, manager: true as const, visibleIds: ids };
  const client = connection(session);
  let replica = await client.sync(filters);
  const { page } = replica;
  if (page.handle !== handle) throw new Error('ACCOUNT');
  const blocked = replica.pending.some(item => !item.conflict && item.kind === 'folder' &&
    item.input.edit?.action !== 'edit' && holdReason(page, item));
  if (action) {
    if (blocked) throw new Error('BLOCKED');
    const operation = crypto.randomUUID();
    const tweetId = ids[0];
    const post = page.posts.find(p => p.tweetId === tweetId);
    let add: Pending;
    if (action === 'create' && request.folder && request.cursor === page.cursor && page.cursor !== undefined) {
      const { name, icon = 'ti-folder', color = null } = request.folder;
      add = { operation, kind: 'folder', base: page.cursor,
        input: { edit: { action: 'create', name, icon, color, parentId: null } } };
    } else {
      if (ids.length !== 1 || post?.archived || post?.version.generation !== base?.generation ||
          post?.version.revision !== base?.revision) throw new Error('409');
      const folderIds = request.folderIds ?? [];
      if (!Array.isArray(folderIds) || folderIds.some(id => !page.folders.some(f => f.id === id))) throw new Error('409');
      const parents = folderIds.map(id => ancestors(page.folders, id).map(f => f.id));
      if (folderIds.length && JSON.stringify(parents) !== JSON.stringify(request.parents)) throw new Error('409');
      if (action === 'remove' && post) {
        add = { operation, kind: 'delete', base: post.version, input: { tweetId } };
      } else if (action === 'set' && post) {
        add = { operation, kind: 'classify', base: post.version, input: { tweetId, folderIds, parents } };
      } else if (action === 'set' && request.snapshot && !post) {
        const input = capturePost(handle, tweetId, request.snapshot);
        add = { operation, kind: 'save', base: null, input: { ...input, ...(folderIds.length && { folderIds, parents }) } };
      } else throw new Error('409');
    }
    const reason = holdReason(page, add);
    if (reason) throw new Error(reason === 409 ? 'UPDATE' : '403');
    replica = await client.sync(filters, { add });
    const pending = replica.pending.find(p => p.operation === operation);
    if (pending) throw new Error(pending.conflict ? '409' : 'PENDING');
    if (add.kind === 'save' && request.snapshot?.truncated) {
      // パネルは閉じられるので、裏タブの寿命と制限は常に background が管理する。
      if (background) {
        void import('./collectWorker').then(worker => worker.fetchSaved(binding, handle, tweetId)).catch(() => {});
      } else {
        void chrome.runtime.sendMessage({ type: 'serverFullText', binding, handle, saved: tweetId }).catch(() => {});
      }
    }
  }
  const targets = new Set(ids);
  return {
    canSave: page.scopes.includes('save'),
    offline: replica.offline,
    pending: replica.pending.length > 0,
    conflict: replica.pending.some(item => item.conflict),
    binding, blocked, cursor: replica.page.cursor, createdId: replica.createdId,
    folders: replica.page.folders.map(f => ({ ...f, accountId: handle })),
    posts: replica.page.posts.filter(p => targets.has(p.tweetId))
      .map(({ tweetId, folderIds, archived, version }) => ({ tweetId, folderIds, archived, version })),
  };
}

/** 公開フレームには同一タブの許可確認だけを認める。 */
export const handleButtons: Parameters<typeof chrome.runtime.onMessage.addListener>[0] = (message, sender, reply) => {
  if (message?.type === 'overlayGrant') {
    reply(overlayGrant(sender, message.key));
    return;
  }
  if (sender.frameId !== 0 || !isTrustedStorageSender(sender, chrome.runtime.id)) return;
  if (message?.type === 'openSidePanel' && sender.tab?.id !== undefined) {
    void chrome.sidePanel?.open?.({ tabId: sender.tab.id }).catch(() => {});
  }
  if (message?.type === 'openManager') void openManager('', true);
  if (message?.type !== 'serverButton') return;
  void buttonRequest(message, true).then(reply, error => reply({ error: error.message }));
  return true;
};
