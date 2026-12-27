import { render } from 'preact';
import { useEffect, useMemo, useState } from 'preact/hooks';
import { ListContents } from '../../src/manager/Cards';
import { smartFolders } from '../../src/manager/smartViews';
import { descendantsMap, flattenFolders, leafMemberResolver } from '../../src/shared/folderTree';
import { Icon } from '../../src/shared/Icon';
import { ALL_FOLDER_ID, INBOX_ID, displayName, userFoldersOf, type Folder } from '../../src/shared/models';
import { ARCHIVE_ID, RECENT_ID, countFolder, countFolders, queryBookmarks } from '../../src/shared/query';
import { getSettings } from '../../src/shared/settings';
import { applyLanguage, setDocumentLang, t } from '../../src/shared/strings';
import { connection, current, observeLibrary, registrationBinding, serverName, type Page } from './session';
import { Images } from './Images';

type Snapshot = { page: Page & { binding: string }; offline: boolean; ancestors: boolean };

function Library({ page, offline, ancestors }: Snapshot) {
  const { posts, folders, handle } = page;
  const [selected, select] = useState(ALL_FOLDER_ID);
  const [search, setSearch] = useState('');
  const [limit, setLimit] = useState(60);
  const smart = smartFolders(folders.find(f => f.id === INBOX_ID));
  const tree = useMemo(() => flattenFolders(userFoldersOf(folders)), [folders]);
  const leaves = useMemo(() => leafMemberResolver(folders), [folders]);
  const descendantsOf = useMemo(() => ancestors ? undefined : descendantsMap(folders), [folders, ancestors]);
  const active = smart.find(f => f.id === selected) ?? tree.find(row => row.folder.id === selected)?.folder ?? smart[0];
  const counts = useMemo(() => countFolders(posts, descendantsOf), [posts, descendantsOf]);
  const now = Date.now();
  const recent = countFolder(posts, RECENT_ID, now);
  const count = (id: string) => id === RECENT_ID ? recent : counts.get(id) ?? 0;
  const shown = queryBookmarks(posts, {
    folderId: active.id, search, descendantsOf, now,
    sort: active.id === ARCHIVE_ID ? 'archivedDesc' : 'savedDesc',
  });

  function row(f: Folder, depth = 1) {
    const n = count(f.id);
    return <button
      key={f.id}
      class={'fr' + (active.id === f.id ? ' on' : '')}
      data-folder-id={f.id}
      aria-current={active.id === f.id ? 'true' : undefined}
      style={{ paddingLeft: 8 + (depth - 1) * 18 }}
      onClick={() => {
        select(f.id);
        setLimit(60);
        window.scrollTo(0, 0);
      }}
    >
      <Icon name={f.icon} color={f.color} />
      <span class="fr-name">{displayName(f)}</span>
      <span class={f.id === INBOX_ID && n ? 'badge' : 'n'}>{n}</span>
    </button>;
  }

  return <div class="app layout-wide surface-tab">
    <aside class="side">
      <strong class="fr"><Images page={page} offline={offline} />@{handle}</strong>
      <div class="sec">{t('smartViews')}</div>
      {smart.map(f => row(f))}
      <div class="sec">{t('foldersSection')}</div>
      {tree.map(entry => row(entry.folder, entry.depth))}
      <div class="grow" />
      <a class="fr add" href="server.html"><Icon name="ti-bookmarks" />{serverName}</a>
      <a class="fr add" href="pair.html"><Icon name="ti-settings" />{t('settings')}</a>
    </aside>
    <main class="main">
      <div class="bookmark-toolbar">
        <div class="top">
          <Icon name={active.icon} color={active.color} />
          <span class="bar-name">{displayName(active)}</span>
          <span class="muted bar-count">
            {search.trim() ? t('itemCountOf', count(active.id), shown.length) : t('itemCount', count(active.id))}
          </span>
          <label class="search">
            <Icon name="ti-search" />
            <input
              type="search"
              aria-label={t('search')}
              placeholder={t('searchPlaceholder')}
              value={search}
              onInput={e => {
                setSearch(e.currentTarget.value);
                setLimit(60);
              }}
            />
          </label>
        </div>
        {offline && <p role="status">{t('serverOffline')}</p>}
      </div>
      <div class="rows view-list" role="list">
        {shown.slice(0, limit).map(b =>
          <div key={b.tweetId} class="mini" role="listitem" data-row={b.tweetId} title={b.snapshot.text}>
            <Images
              page={page}
              post={b as Page['posts'][number]}
              offline={offline}
            />
            <ListContents
              b={b}
              folders={folders}
              leafMembers={leaves}
              folderOf={id => folders.find(f => f.id === id)}
            />
          </div>)}
      </div>
      {!shown.length && <p class="empty">{t(search.trim() ? 'notFoundTitle' : 'empty')}</p>}
      {shown.length > limit && <button onClick={() => setLimit(limit + 60)}>{t('showMore')}</button>}
    </main>
  </div>;
}

function Overview() {
  const [data, setData] = useState<Snapshot>();
  const [error, setError] = useState('');
  useEffect(() => {
    let stopped = false;
    let busy = false;
    let again = false;
    let previous: Page | undefined;
    let unsubscribe: (() => void) | undefined;
    async function refresh() {
      if (stopped || document.hidden) return;
      if (busy) {
        again = true;
        return;
      }
      busy = true;
      try {
        const session = await current();
        if (stopped) return;
        if (!session) throw new Error('401');
        unsubscribe ??= observeLibrary(session, refresh);
        const settings = await getSettings();
        await applyLanguage(settings.language);
        if (stopped) return;
        setDocumentLang();
        const { page, offline } = await connection(session).sync({
          query: '', folder: '', offset: 0, overview: previous ?? true,
        });
        if (stopped) return;
        previous = page;
        setData({ page: { ...page, binding: registrationBinding(session) }, offline, ancestors: settings.showInAncestors });
        setError('');
      } catch (err) {
        if (stopped) return;
        previous = undefined;
        setData(undefined);
        setError(t('mcpStatusError', String(err)));
      } finally {
        busy = false;
        if (again && !stopped) {
          again = false;
          void refresh();
        }
      }
    }
    // 登録の切替中に届いた旧応答を表示せず、入口で保存先を再判定する。
    const changed = (changes: Record<string, chrome.storage.StorageChange>) => {
      if (!changes.registrationChanged && !changes.serverMode) return;
      stopped = true;
      setData(undefined);
      location.reload();
    };
    chrome.storage.session.onChanged.addListener(changed);
    chrome.storage.local.onChanged.addListener(changed);
    document.addEventListener('visibilitychange', refresh);
    window.addEventListener('online', refresh);
    const timer = window.setInterval(refresh, 30000);
    void refresh();
    return () => {
      stopped = true;
      unsubscribe?.();
      clearInterval(timer);
      chrome.storage.session.onChanged.removeListener(changed);
      chrome.storage.local.onChanged.removeListener(changed);
      document.removeEventListener('visibilitychange', refresh);
      window.removeEventListener('online', refresh);
    };
  }, []);
  if (data) return <Library {...data} />;
  return <main class="main">
    <p role="status">{error || '…'}</p>
    {error && <a href="pair.html">{t('settings')}</a>}
  </main>;
}

/** Server 選択時の管理タブだけを起動する。通常版の初期化・書き込みは行わない。 */
export function mount() {
  render(<Overview />, document.getElementById('app')!);
}
