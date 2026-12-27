import { render } from 'preact';
import { Images } from './Images';
import { imageScope, supplementPage } from './imageCache';
import { useEffect, useRef, useState } from 'preact/hooks';
import { ancestors, folderDepth, leafMemberFolders } from '../../src/shared/folderRules';
import { INBOX_ID, type Folder } from '../../src/shared/libraryModels';
import { getSettings } from '../../src/shared/settings';
import { t } from '../../src/shared/strings';
import { beta, connection, current, registrationBinding, serverName, type Page } from './session';

import { holdReason, type Change, type Pending, type Replica } from './sync';
type Post = Page['posts'][number];

function path(folders: Folder[], folder: Folder) {
  if (folder.id === INBOX_ID) return t('inboxName');
  return [...ancestors(folders, folder.id), folder].map(f => f.name).join(' / ');
}

function Card({ post, page, update, remove, offline }: {
  remove: () => void;
  post: Post;
  page: Page & { binding: string };
  offline: boolean;
  update: (ids: string[]) => void;
}) {
  const [edit, setEdit] = useState(false);
  const members = leafMemberFolders(page.folders, post.folderIds).filter(f => f.id !== INBOX_ID);
  const snapshot = post.snapshot;
  return <article>
    <strong>{snapshot.author}</strong> <small>{snapshot.handle}</small>
    <p>{snapshot.text}</p>
    {snapshot.quote && <blockquote>{snapshot.quote.text}</blockquote>}
    {beta && <Images
      page={page}
      post={post}
      offline={offline}
    />}
    <div class="row">
      <small>{members.map(f => path(page.folders, f)).join(' · ') || t('inboxName')}</small>
      {page.scopes.includes('delete') && <button onClick={() => {
        if (confirm(t('serverDelete'))) remove();
      }}>{t('deletePost')}</button>}
      {page.scopes.includes('classify') &&
        <button onClick={() => setEdit(!edit)}>{t(edit ? 'cancel' : 'openFolders')}</button>}
    </div>
    {edit && <form onSubmit={event => {
      event.preventDefault();
      const ids = new FormData(event.currentTarget).getAll('folder').map(String);
      update(ids);
    }}>
      {page.folders.filter(f => f.id !== INBOX_ID).map(folder => <label key={folder.id}>
        <input
          type="checkbox"
          name="folder"
          value={folder.id}
          defaultChecked={members.some(f => f.id === folder.id)}
        />
        {path(page.folders, folder)}
      </label>)}
      <button class="primary">{t('save')}</button>
    </form>}
  </article>;
}

function Queue({ replica, resolve }: { replica: Replica; resolve: (change: Change) => void }) {
  const { page, remote, pending } = replica;
  if (!pending.length) return null;
  function labels(ids: string[]) {
    return leafMemberFolders(page.folders, ids).map(f => path(page.folders, f)).join(' · ') || t('inboxName');
  }
  return <section>
    <h2>{t('serverPending')} ({pending.length})</h2>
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
      const retry = post && !post.archived && typeof item.base === 'object' &&
        item.base?.generation === post.version.generation && (item.kind === 'classify' || item.kind === 'delete');
      const restore = (item.kind === 'save' || item.kind === 'restore') && !post && !!item.deletion;
      const undoDelete = t('undo') + ' (' + t('deletePost') + ')';
      return <article key={item.operation}>
        <strong>{item.conflict && t('serverConflict')} {target}</strong>
        {item.input.tweetIds && <p>
          {item.input.undo && t('undo') + ' · '}
          {item.kind === 'bulkClassify' && t('openFolders')}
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
          <span>⏸ {reason}</span>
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
            const add: Pending = {
              operation: crypto.randomUUID(), input: item.input,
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

function Manager() {
  const [auto, setAuto] = useState(false);
  const [replica, setReplica] = useState<Replica>();
  const [page, setPage] = useState<Page & { binding: string }>();
  const [error, setError] = useState('');
  const loading = useRef(false);
  const [busy, setBusy] = useState(false);
  const [filters, setFilters] = useState({ query: '', folder: '', offset: 0 });
  const [notice, setNotice] = useState('');
  const [revision, setRevision] = useState(0);
  const [cacheEnabled, setCacheEnabled] = useState(false);
  const batch = useRef<AbortController>();
  const [progress, setProgress] = useState('');
  const { query, folder, offset } = filters;

  async function load(
    next = filters,
    write?: () => Promise<Change | false>,
    success = '',
    refreshOnly = false,
  ) {
    if (loading.current || batch.current) return;
    loading.current = true;
    setBusy(true);
    if (!refreshOnly) setNotice('');
    setError('');
    try {
      const session = await current();
      if (!session) throw new Error('401');
      const binding = registrationBinding(session);
      if (write && (binding !== page?.binding || session.account !== page.account || session.serverId !== page.serverId ||
          session.epoch !== page.epoch)) throw new Error('409');
      const client = connection(session);
      const change = await write?.();
      if (change === false) return;
      let result = await client.sync(next, change);
      if (next.offset && !result.page.posts.length) {
        next = { ...next, offset: 0 };
        result = await client.sync(next);
      }
      if (refreshOnly && document.querySelector('article form, details[open]')) return;
      setFilters(next);
      setReplica(result);
      setPage({ ...result.page, binding });
      setRevision(value => value + 1);
      if (!refreshOnly) setNotice(result.pending.length ? '' : success);
    } catch (err) {
      if (err instanceof Error && err.message === 'PENDING') {
        setNotice([t('acStatFailed'), t('serverPending')].join(' · '));
        return;
      }
      setReplica(undefined);
      setPage(undefined);
      setError(t('mcpStatusError', String(err)));
    } finally {
      loading.current = false;
      setBusy(false);
    }
  }

  useEffect(() => {
    if (beta) void getSettings().then(s => {
      setAuto(s.autoCollect.enabled);
      setCacheEnabled(s.imageCache.enabled);
    });
    void load();
    // 別画面で登録先を変えた場合、以前の一覧から書き込ませない。
    const changed = () => location.reload();
    chrome.storage.session.onChanged.addListener(changed);
    const stop = () => batch.current?.abort();
    window.addEventListener('pagehide', stop);
    return () => {
      stop();
      window.removeEventListener('pagehide', stop);
      chrome.storage.session.onChanged.removeListener(changed);
    };
  }, []);

  useEffect(() => {
    // 編集中のチェックを消さない。保存時の版が古ければ競合として再取得する。
    const refresh = () => {
      if (document.visibilityState !== 'visible' || document.querySelector('article form, details[open]')) return;
      void load(filters, undefined, '', true);
    };
    const timer = window.setInterval(refresh, 30000);
    document.addEventListener('visibilitychange', refresh);
    window.addEventListener('online', refresh);
    window.addEventListener('pageshow', refresh);
    window.addEventListener('focus', refresh);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange', refresh);
      window.removeEventListener('online', refresh);
      window.removeEventListener('pageshow', refresh);
      window.removeEventListener('focus', refresh);
    };
  }, [filters]);

  async function collect() {
    if (!page) return;
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    const opened = tab?.id && await chrome.tabs.sendMessage(tab.id, {
      type: 'serverDialog', handle: page.handle, binding: page.binding,
    }).catch(() => false);
    if (opened) window.close();
    else setNotice(t('saveCurrentFail'));
  }

  async function supplement() {
    if (!page || loading.current || batch.current) return;
    const controller = new AbortController();
    batch.current = controller;
    setProgress('…');
    setNotice('');
    try {
      const session = await current();
      if (!session || registrationBinding(session) !== page.binding || !session.scopes?.includes('save')) {
        throw new Error('403');
      }
      const scope = await imageScope(session.endpoint ?? '', page);
      setNotice(await supplementPage(connection(session), scope, page, controller.signal, setProgress));
    } catch (error) {
      if (!controller.signal.aborted) setNotice(t('mcpStatusError', String(error)));
    } finally {
      batch.current = undefined;
      setProgress('');
      setRevision(value => value + 1);
    }
  }

  function capture() {
    // タブの応答を待つ間も操作をロックして、連打で別の操作 ID を発行しない。
    return load({ query: '', folder: '', offset: 0 }, async () => {
      const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
      const post = tab?.id && await chrome.tabs.sendMessage(tab.id, 'currentPost').catch(() => null);
      if (!post || post.handle !== page?.handle) {
        setNotice(post ? t('saveCurrentWrongAccount', post.handle) : t('saveCurrentFail'));
        return false;
      }
      const { profileAvatar, ...input } = post;
      if (typeof profileAvatar === 'string' && page?.scopes.includes('save')) {
        const session = await current();
        if (!session || registrationBinding(session) !== page.binding) throw new Error('409');
        await connection(session).profile(profileAvatar).catch(() => {});
      }
      return { add: { operation: crypto.randomUUID(), kind: 'save', input, base: null } };
    });
  }

  return <main>
    <header>
      <div class="row">
        <h1>{serverName}</h1>
        <button onClick={() => chrome.runtime.openOptionsPage()}>{t('settings')}</button>
        <button onClick={() => void load()} disabled={busy}>↻</button>
      </div>
      <div class="row">
        {page && <strong>
          {beta && <Images
            page={page}
            offline={!!replica?.offline}
            key={revision}
          />}
          @{page.handle}
        </strong>}
        <a href="manager.html" target="_blank" rel="noopener">{t('openManager')}</a>
      </div>
    </header>
    <output aria-live="polite">{busy ? '…' : error || notice}</output>
    {replica?.offline && <output>{t('serverOffline')}</output>}
    {progress && <div class="row">
      <span role="status">{progress}</span>
      <button onClick={() => batch.current?.abort()}>{t('cacheBulkStop')}</button>
    </div>}
    {page && <fieldset disabled={busy || !!progress}>
      {cacheEnabled && !replica?.offline && page.scopes.includes('save') &&
        <button onClick={() => void supplement()}>{t('cacheBulk')}</button>}
      {replica?.notice && <div role="status">
        {t('acStatSkipped')} ({t('save')} {replica.notice.count} · {t('edit')} {replica.notice.edits})
        {' · '}{replica.notice.tweetId}{' · '}
        {t(replica.notice.reason === 'pending' ? 'serverPending' : 'serverConflict')}
        <button onClick={() => void load(filters, async () => ({ dismiss: replica.notice?.id }))}>
          {t('dismiss')}
        </button>
      </div>}
      {replica && <Queue replica={replica} resolve={change => void load(filters, async () => change)} />}
      {page.scopes.includes('save') &&
        <button class="primary capture" onClick={() => void capture()}>{t('saveCurrentPost')}</button>}
      {auto && page.scopes.includes('save') && <button onClick={() => void collect()}>{t('acBtnAuto')}</button>}
      <form class="row" onSubmit={event => {
        event.preventDefault();
        const value = String(new FormData(event.currentTarget).get('query'));
        void load({ query: value, folder, offset: 0 });
      }}>
        <input
          key={query}
          type="search"
          name="query"
          maxlength={200}
          defaultValue={query}
          placeholder={t('search')}
        />
        <button>{t('search')}</button>
      </form>
      <select value={folder} onChange={event => void load({ query, folder: event.currentTarget.value, offset: 0 })}>
        <option value="">{t('allFolderName')}</option>
        {page.folders.map(f => <option value={f.id} key={f.id}>{path(page.folders, f)}</option>)}
      </select>
      {page.scopes.includes('classify') && <details>
        <summary>{t('newFolder')}</summary>
        <form key={revision} onSubmit={event => {
          event.preventDefault();
          const values = new FormData(event.currentTarget);
          const input = { name: String(values.get('name')), parentId: values.get('parent') || null };
          void load(filters, async () => ({ add: { operation: crypto.randomUUID(), kind: 'create', input, base: null } }));
        }}>
          <select name="parent">
            <option value="">/</option>
            {page.folders.filter(f => f.id !== INBOX_ID && folderDepth(page.folders, f.id) < 3)
              .map(f => <option value={f.id} key={f.id}>{path(page.folders, f)}</option>)}
          </select>
          <div class="row">
            <input
              name="name"
              maxlength={100}
              placeholder={t('name')}
              required
            />
            <button>{t('addFolder')}</button>
          </div>
        </form>
      </details>}
      {page.posts.length === 0 && <p>{t('empty')}</p>}
      {page.posts.map(post => <Card
        key={revision + ':' + post.tweetId}
        offline={!!replica?.offline}
        page={page}
        post={post}
        remove={() => void load(filters, async () => ({ add: {
          operation: crypto.randomUUID(), kind: 'delete', input: { tweetId: post.tweetId }, base: post.version,
        } }))}
        update={folderIds => void load({ query, folder, offset: 0 }, async () => ({ add: {
          operation: crypto.randomUUID(), kind: 'classify', input: { tweetId: post.tweetId, folderIds },
          base: post.version,
          original: leafMemberFolders(page.folders, post.folderIds).map(f => f.id).filter(id => id !== INBOX_ID),
        } }))}
      />)}
      <nav class="row">
        <button disabled={!offset} onClick={() => void load({ ...filters, offset: offset - 25 })}>←</button>
        <span>{offset / 25 + 1}</span>
        <button disabled={!page.more} onClick={() => void load({ ...filters, offset: offset + 25 })}>→</button>
      </nav>
    </fieldset>}
  </main>;
}

render(<Manager />, document.body);
