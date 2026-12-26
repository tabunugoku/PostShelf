import { render } from 'preact';
import { useEffect, useRef, useState } from 'preact/hooks';
import { ancestors, folderDepth, leafMemberFolders } from '../../src/shared/folderRules';
import { INBOX_ID, type Folder } from '../../src/shared/libraryModels';
import { t } from '../../src/shared/strings';
import { beta, connection, current, type Page } from './session';

type Client = ReturnType<typeof connection>;
type Post = Page['posts'][number];

function path(folders: Folder[], folder: Folder) {
  if (folder.id === INBOX_ID) return t('inboxName');
  return [...ancestors(folders, folder.id), folder].map(f => f.name).join(' / ');
}

function Card({ post, page, update }: {
  post: Post;
  page: Page;
  update: (ids: string[]) => void;
}) {
  const [edit, setEdit] = useState(false);
  const members = leafMemberFolders(page.folders, post.folderIds).filter(f => f.id !== INBOX_ID);
  const snapshot = post.snapshot;
  return <article>
    <strong>{snapshot.author}</strong> <small>{snapshot.handle}</small>
    <p>{snapshot.text}</p>
    {snapshot.quote && <blockquote>{snapshot.quote.text}</blockquote>}
    <div class="row">
      <small>{members.map(f => path(page.folders, f)).join(' · ') || t('inboxName')}</small>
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

function Manager() {
  const [page, setPage] = useState<Page>();
  const [error, setError] = useState('');
  const loading = useRef(false);
  const [busy, setBusy] = useState(false);
  const [filters, setFilters] = useState({ query: '', folder: '', offset: 0 });
  const [notice, setNotice] = useState('');
  const [revision, setRevision] = useState(0);
  const { query, folder, offset } = filters;

  async function load(
    next = filters,
    write?: (client: Client) => Promise<void | false>,
    success = '',
    refreshOnly = false,
  ) {
    if (loading.current) return;
    loading.current = true;
    setBusy(true);
    if (!refreshOnly) setNotice('');
    setError('');
    try {
      const session = await current();
      if (!session) throw new Error('401');
      if (write && (session.account !== page?.account || session.serverId !== page.serverId ||
          session.epoch !== page.epoch)) throw new Error('409');
      const client = connection(session);
      let conflict = false;
      try {
        if (await write?.(client) === false) return;
      } catch (err) {
        if (!(err instanceof Error) || err.message !== '409') throw err;
        conflict = true;
      }
      let result = await client.list(next.query, next.folder, next.offset);
      if (next.offset && !result.posts.length) {
        next = { ...next, offset: 0 };
        result = await client.list(next.query, next.folder, 0);
      }
      if (refreshOnly && document.querySelector('article form, details[open]')) return;
      setFilters(next);
      setPage(result);
      setRevision(value => value + 1);
      if (!refreshOnly) setNotice(conflict ? t('mcpStatusError', '409') : success);
    } catch (err) {
      setPage(undefined);
      setError(t('mcpStatusError', String(err)));
    } finally {
      loading.current = false;
      setBusy(false);
    }
  }

  useEffect(() => {
    void load();
    // 別画面で登録先を変えた場合、以前の一覧から書き込ませない。
    const changed = () => location.reload();
    chrome.storage.session.onChanged.addListener(changed);
    return () => chrome.storage.session.onChanged.removeListener(changed);
  }, []);

  useEffect(() => {
    // 編集中のチェックを消さない。保存時の版が古ければ競合として再取得する。
    const refresh = () => {
      if (document.visibilityState !== 'visible' || document.querySelector('article form, details[open]')) return;
      void load(filters, undefined, '', true);
    };
    document.addEventListener('visibilitychange', refresh);
    window.addEventListener('online', refresh);
    window.addEventListener('pageshow', refresh);
    window.addEventListener('focus', refresh);
    return () => {
      document.removeEventListener('visibilitychange', refresh);
      window.removeEventListener('online', refresh);
      window.removeEventListener('pageshow', refresh);
      window.removeEventListener('focus', refresh);
    };
  }, [filters]);

  function capture() {
    // タブの応答を待つ間も操作をロックして、連打で別の操作 ID を発行しない。
    return load({ query: '', folder: '', offset: 0 }, async client => {
      const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
      const post = tab?.id && await chrome.tabs.sendMessage(tab.id, 'currentPost').catch(() => null);
      if (!post || post.handle !== page?.handle) {
        setNotice(post ? t('saveCurrentWrongAccount', post.handle) : t('saveCurrentFail'));
        return false;
      }
      await client.write('save', post);
    }, t('savedInInbox'));
  }

  return <main>
    <header>
      <div class="row">
        <h1>PostShelf Server</h1>
        <button onClick={() => chrome.runtime.openOptionsPage()}>{t('settings')}</button>
        <button onClick={() => void load()} disabled={busy}>↻</button>
      </div>
      <div class="row">
        {page && <strong>@{page.handle}</strong>}
        <a href={beta ? 'server.html' : 'manager.html'} target="_blank" rel="noopener">{t('openManager')}</a>
      </div>
    </header>
    <output aria-live="polite">{busy ? '…' : error || notice}</output>
    {page && <fieldset disabled={busy}>
      {page.scopes.includes('save') &&
        <button class="primary capture" onClick={() => void capture()}>{t('saveCurrentPost')}</button>}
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
          const input = { name: values.get('name'), parentId: values.get('parent') || null };
          void load(filters, client => client.write('create', input));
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
        page={page}
        post={post}
        update={folderIds => void load({ query, folder, offset: 0 }, client =>
          client.write('classify', { tweetId: post.tweetId, folderIds }, post.version))}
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
