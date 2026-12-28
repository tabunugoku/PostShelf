import { ancestors, leafMemberFolders } from '../../src/shared/folderRules';
import { INBOX_ID, type Folder } from '../../src/shared/libraryModels';
import { t } from '../../src/shared/strings';
import { holdReason, type Change, type Pending, type Replica } from './sync';

/** 未分類には表示言語の名前を使う。 */
export function path(folders: Folder[], folder: Folder) {
  if (folder.id === INBOX_ID) return t('inboxName');
  return [...ancestors(folders, folder.id), folder].map(f => f.name).join(' / ');
}

/** 未送信と競合の解決は両方の入口で共通にする。 */
export function Queue({ replica, resolve }: { replica: Replica; resolve: (change: Change) => void }) {
  const { page, remote, pending } = replica;
  if (!pending.length) return null;
  function labels(ids: string[]) {
    const names = leafMemberFolders(page.folders, ids).map(f => path(page.folders, f));
    const unknown = ids.filter(id => id !== INBOX_ID && !page.folders.some(f => f.id === id));
    return [...names, ...unknown].join(' · ') || t('inboxName');
  }
  return <section>
    <h2>{t('serverPending')} ({pending.length})</h2>
    {pending.some(item => item.kind.startsWith('bulk') && !item.conflict && !item.input.undo) &&
      <p>{t('serverWaitUndo')}</p>}
    {pending.map(item => {
      const post = remote[item.operation];
      const reason = !item.conflict && holdReason(page, item);
      const { tweetId, folderIds, name, snapshot } = item.input;
      const edit = item.input.edit;
      const label = edit && ('name' in edit ? edit.name || t('inboxName') :
        page.folders.find(f => f.id === edit.id)?.name || edit.id);
      const ids = item.input.tweetIds;
      const summary = ids && '(' + ids.length + ') ' + ids.slice(0, 3).join(' · ') + (ids.length > 3 ? ' …' : '');
      const target = tweetId || name || label || summary;
      const known = !folderIds || folderIds.every(id => page.folders.some(f => f.id === id));
      const retry = known && post && !post.archived && typeof item.base === 'object' &&
        item.base?.generation === post.version.generation && (item.kind === 'classify' || item.kind === 'delete');
      const restore = known && (item.kind === 'save' || item.kind === 'restore') && !post && !!item.deletion;
      const undoDelete = t('undo') + ' (' + t('deletePost') + ')';
      return <article key={item.operation}>
        <strong>{item.conflict && t('serverConflict')} {target}</strong>
        {item.input.tweetIds && <p>
          {item.input.undo && t('undo') + ' · '}
          {item.kind === 'bulkClassify' && t('openFolders')}
          {item.input.add?.length ? ' + ' + labels(item.input.add) : ''}
          {item.input.remove?.length ? ' − ' + labels(item.input.remove) : ''}
          {item.kind === 'bulkDelete' && t('deletePost')}
          {item.kind === 'bulkArchive' && item.input.undo && t('archiveName')}
          {item.kind === 'bulkArchive' && !item.input.undo && t(item.input.archived ? 'archivePost' : 'unarchivePost')}
        </p>}
        {edit && <p>
          {t(({ create: 'newFolder', edit: 'edit', move: 'edit', delete: 'delete' })[edit.action])}
          {edit.action === 'move' && ' → ' + (edit.parentId ? labels([edit.parentId]) : '/')}
        </p>}
        {(restore || item.kind === 'restore') && <p>{undoDelete}</p>}
        <p>{snapshot?.text || post?.snapshot.text}</p>
        {folderIds && <p>{post && (post.archived ? t('archiveName') : labels(post.folderIds))} → {labels(folderIds)}</p>}
        {item.kind === 'delete' && <p>{t('deletePost')}</p>}
        {reason && <div class="row">
          <span>⏸ {reason} · {t(reason === 403 ? 'serverNeedGrant' : 'serverNeedUpdate')}</span>
          <button onClick={() => {
            if (confirm([t('serverKeep'), target].join('\n'))) resolve({ remove: item.operation });
          }}>{t('serverKeep')}</button>
        </div>}
        {item.conflict && <div class="row">
          <button onClick={() => resolve({ remove: item.operation })}>{t('serverKeep')}</button>
          {(retry || restore) && <button onClick={() => {
            if (item.kind === 'delete' && !confirm(t('serverDelete'))) return;
            if (restore && !confirm([
              t('serverConflict'), tweetId, snapshot?.text, undoDelete, t('serverApply'),
            ].join('\n'))) return;
            let input = item.input;
            if (folderIds && input.parents) {
              const parents = folderIds.map(id => ancestors(page.folders, id).map(f => f.id));
              if (JSON.stringify(parents) !== JSON.stringify(input.parents)) {
                const paths = folderIds.map(id => path(page.folders, page.folders.find(f => f.id === id)!));
                if (!confirm([t('serverConflict'), tweetId, ...paths, t('serverApply')].join('\n'))) return;
                input = { ...input, parents };
              }
            }
            const add: Pending = {
              operation: crypto.randomUUID(), input,
              kind: restore ? 'restore' : item.kind,
              base: restore ? item.deletion! : post!.version,
            };
            resolve({ remove: item.operation, add });
          }}>{t('serverApply')}</button>}
        </div>}
      </article>;
    })}
  </section>;
}
