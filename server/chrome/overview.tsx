import { render } from 'preact';
import { useEffect, useMemo, useState } from 'preact/hooks';
import { DiagnosticsDialog } from '../../src/manager/Diagnostics';
import { HealthNotice } from '../../src/manager/HealthNotice';
import { editor } from './editor';
import { buttonRequest } from './buttonWorker';
import { Popup } from '../../src/popup/Popup';
import { trackManagerWindow } from '../../src/shared/panel';
import { App } from '../../src/manager/App';
import { ManagerContext } from '../../src/manager/backend';
import { withImageSize } from '../../src/shared/media';
import { StorageError } from '../../src/shared/storage';
import { getSettings } from '../../src/shared/settings';
import { applyLanguage, setDocumentLang, t } from '../../src/shared/strings';
import { FullTextSection } from '../../src/manager/FullText';
import { connection, current, observeLibrary, registrationBinding, serverName, type Page } from './session';
import { Images, Picture } from './Images';
import { managerBackend } from './managerBackend';
import { Queue } from './Queue';
import { holdReason, type Change, type Pending, type Replica } from './sync';

type Surface = Parameters<typeof App>[0];
type Snapshot = {
  replica: Replica;
  binding: string;
  update: (change?: Change) => Promise<Replica>;
};

function Library({ replica, binding, update, surface }: Snapshot & { surface: Surface }) {
  useEffect(() => {
    if (location.hash === '#settings' && !surface.onOverlayClose) {
      history.replaceState(null, '', location.pathname);
      void chrome.runtime.openOptionsPage();
    }
  }, []);
  const [diagnose, setDiagnose] = useState(location.hash === '#diagnostics');
  const { page, offline, notice } = replica;
  const bound = { ...page, binding };
  const backend = useMemo(() => {
    async function submit(add: Pending) {
      if (holdReason(page, add) === 403) throw new StorageError(t('serverNeedGrant'));
      const result = await update({ add });
      const waiting = result.pending.find(item => item.operation === add.operation);
      if (waiting) throw new StorageError(t(waiting.conflict ? 'serverConflict' : 'serverPending'));
      return result;
    }
    return managerBackend(page, submit);
  }, [page, update]);
  const avatars = useMemo(() => {
    const index = new Map<string, Page['posts'][number]>();
    for (const post of page.posts) {
      const avatar = post.snapshot.avatar;
      if (avatar) index.set(withImageSize(avatar, 'large'), post);
    }
    return index;
  }, [page.posts]);
  const resolve = (change?: Change) => void update(change).catch(() => {});
  const badge = <div class="fr">
    <Images page={bound} offline={offline} />
    <a
      class="fr-name"
      style={{ color: 'inherit', textDecoration: 'none' }}
      href="server.html"
      target={surface.onOverlayClose ? '_blank' : undefined}
      rel="noopener"
      title={serverName}
    >@{page.handle}</a>
    <button class="icon-btn" title={serverName} onClick={() => resolve()}>↻</button>
  </div>;
  const status = <>
    <HealthNotice onDiagnose={() => setDiagnose(true)} />
    {diagnose && <DiagnosticsDialog onClose={() => {
      setDiagnose(false);
      if (location.hash === '#diagnostics') history.replaceState(null, '', location.pathname);
    }} />}
    {page.scopes?.includes('save') && <details>
      <summary>{t('fullTextTitle')}</summary>
      <FullTextSection server={{
        binding, handle: page.handle,
        ids: page.posts.filter(post => !post.archived && post.snapshot.truncated).map(post => post.tweetId),
      }} />
    </details>}
    {page.scopes && ['save', 'classify', 'folders', 'archive', 'delete'].some(s => !page.scopes.includes(s)) &&
      <div class="banner" role="status"><a href="settings.html" target="_blank" rel="noopener">
        {t('serverNeedGrant')}
      </a></div>}
    {page.backupWarning && <div class="banner" role="alert">{t('serverBackupWarning')}</div>}
    {offline && <div class="banner" role="status">{t('serverOffline')}</div>}
    {notice && <div class="banner">
      {t('acStatSkipped')} ({t('save')} {notice.count} · {t('edit')} {notice.edits})
      <button onClick={() => resolve({ dismiss: notice.id })}>{t('dismiss')}</button>
    </div>}
    {!!replica.resumed?.length && <div style={{ maxHeight: '22vh', overflow: 'auto' }}>
      {replica.resumed.map(item => {
        const reason = holdReason(page, item);
        const label = { bulkDelete: 'deletePost', bulkArchive: 'archiveName', bulkClassify: 'openFolders' };
        return <div class="banner" key={item.operation}>
          <span>
            {t(label[item.kind as keyof typeof label])}
            {' · '}{item.input.tweetIds?.length} ({item.input.tweetIds?.slice(0, 3).join(', ')})
          </span>
          {reason
            ? t(reason === 403 ? 'serverNeedGrant' : 'serverNeedUpdate')
            : <button onClick={() => resolve({ add: item })}>{t('undo')}</button>}
          <button onClick={() => resolve({ dismissUndo: item.operation })}>{t('dismiss')}</button>
        </div>;
      })}
    </div>}
    {!!replica.pending?.length && <div style={{ maxHeight: '34vh', overflow: 'auto', padding: 12 }}>
      <Queue replica={replica} resolve={resolve} />
    </div>}
  </>;
  return <ManagerContext.Provider value={{
    collection: page.scopes?.includes('save') ? { binding, handle: page.handle } : undefined,
    ...backend, badge, status, scopes: page.scopes,
    diagnose: () => setDiagnose(true),
    async activePost(tab, id) {
      const capture = async () => {
        const post = await chrome.tabs.sendMessage(tab, { type: 'serverPanelPost' });
        if (!post || post.tweetId !== id) throw new StorageError(t('saveCurrentFail'));
        if (post.handle !== page.handle) throw new StorageError(t('saveCurrentWrongAccount', post.handle));
        return post.snapshot;
      };
      return editor(page.handle, id, await capture(), async request => {
        await capture();
        return buttonRequest(request);
      }, binding);
    },
    get folders() { return backend.folders; },
    image(src, tweetId, className, alt) {
      const post = tweetId ? backend.postById.get(tweetId) : avatars.get(withImageSize(src, 'large'));
      if (!post) return <img class={className} alt={alt ?? ''} />;
      return <Picture
        page={bound}
        post={post}
        offline={offline}
        image={withImageSize(src, 'large')}
        avatar={!tweetId}
        inline={{ className, alt }}
      />;
    },
  }}>
    <App {...surface} />
  </ManagerContext.Provider>;
}

function Overview(surface: Surface) {
  const [data, setData] = useState<Snapshot>();
  const [error, setError] = useState('');
  useEffect(() => {
    if (error && !data) surface.onOverlayReady?.();
  }, [error, data]);
  useEffect(() => {
    let stopped = false;
    let previous: Page | undefined;
    let unsubscribe: (() => void) | undefined;
    let binding: string | undefined;
    async function update(change?: Change): Promise<Replica> {
      try {
        const session = await current();
        if (!session || stopped) throw new Error('401');
        binding ??= registrationBinding(session);
        if (binding !== registrationBinding(session)) throw new Error('401');
        unsubscribe ??= observeLibrary(session, refresh);
        if (!previous) {
          await applyLanguage((await getSettings()).language);
          setDocumentLang();
        }
        if (stopped) throw new Error('401');
        const add = change?.add;
        if (add && previous) {
          const reason = holdReason(previous, add);
          if (reason) throw new StorageError(t(reason === 403 ? 'serverNeedGrant' : 'serverNeedUpdate'));
        }
        const replica = await connection(session).sync({
          query: '', folder: '', offset: 0, manager: previous ?? true,
        }, change);
        if (stopped) throw new Error('401');
        previous = replica.page;
        setData({ replica, binding, update });
        setError('');
        return replica;
      } catch (err) {
        if (stopped) throw err;
        const code = err instanceof Error ? err.message : String(err);
        if ((!change && code !== 'OFFLINE') || code === '401') {
          previous = undefined;
          setData(undefined);
        }
        const messages: Record<string, string> = {
          '403': 'serverNeedGrant', '409': 'serverConflict', PENDING: 'serverPending', OFFLINE: 'serverOffline',
        };
        let message = messages[code] ? t(messages[code]) : t('mcpStatusError', code);
        if (err instanceof StorageError) message = err.message;
        setError(message);
        throw new StorageError(message);
      }
    }
    function refresh() {
      if (!document.hidden && !stopped) void update().catch(() => {});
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
  if (data) return <>
    {error && <div class="banner banner-error" role="alert">
      {error} <a href="settings.html" target="_blank" rel="noopener">{t('settings')}</a>
      <button onClick={() => setError('')}>{t('dismiss')}</button>
    </div>}
    {location.pathname === '/popup.html' ? <>
      <Popup page={data.replica.page} />
      {data.replica.offline && <p>{t('serverOffline')}</p>}
      {!!data.replica.pending.length && <a href="manager.html" target="_blank">
        {t('serverPending')} ({data.replica.pending.length})
      </a>}
    </> : <Library {...data} surface={surface} />}
  </>;
  return <main class="main">
    <p role="status">{error || '…'}</p>
    {error && <a href="settings.html" target="_blank" rel="noopener">{t('settings')}</a>}
  </main>;
}

/** Server 選択時の各画面を起動する。通常版の初期化・書き込みは行わない。 */
export function mount(props: Surface = {}) {
  if (location.pathname === '/manager.html' && chrome.windows) void trackManagerWindow();
  const surface = location.pathname === '/sidepanel.html' ? 'sidepanel' : 'tab';
  render(<Overview {...props} surface={surface} />, document.getElementById('app')!);
}
