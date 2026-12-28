import { render } from 'preact';
import { OperationsGuide } from './OperationsGuide';
import { useEffect, useState } from 'preact/hooks';
import { clearStorageError, reportStorageError, useStorageError } from '../../src/manager/errorBus';
import { capturePreferences } from '../preferences';
import { downloadJson, SettingsPage } from '../../src/manager/Settings';
import { FullTextSection } from '../../src/manager/FullText';
import { formatBytes } from '../../src/manager/ImageCache';
import { getSettings, onSettingsChanged } from '../../src/shared/settings';
import { applyLanguage, setDocumentLang, t } from '../../src/shared/strings';
import { connection, current, mode, registrationBinding, serverName, type Page } from './session';
import { maintainCache } from './imageCache';
import { deviceData, eraseCopy } from './deviceData';

type Rows = Awaited<ReturnType<typeof deviceData>>;
type Device = NonNullable<Awaited<ReturnType<typeof current>>>;

function Copies({ device }: { device?: Device }) {
  const [rows, setRows] = useState<Rows>([]);
  const [limit, setLimit] = useState(0);
  const [busy, setBusy] = useState(true);
  const [error, setError] = useState('');
  const refresh = async (action?: () => Promise<unknown>) => {
    setBusy(true);
    setError('');
    try {
      await action?.();
      setLimit((await getSettings()).imageCache.maxBytes);
      const unavailable: string[] = [];
      setRows(await deviceData(target => unavailable.push(target.account + ' · ' + target.epoch)));
      if (unavailable.length) setError([t('errorStorage'), ...unavailable].join(' · '));
    } catch (err) {
      const reason = err instanceof Error ? err.message : '';
      if (reason === 'CACHE_UNAVAILABLE') setError(t('cacheDirPermNeeded'));
      else setError(t(reason === '409' ? 'serverConflict' : 'errorStorage'));
    } finally {
      setBusy(false);
    }
  };
  useEffect(() => {
    void refresh();
    return onSettingsChanged(settings => setLimit(settings.imageCache.maxBytes));
  }, []);
  return <fieldset class="setting-group">
    <legend>{t('serverLocalData')}</legend>
    <p>{t('serverForgetHint')}</p>
    <button aria-label={t('serverLocalData') + ' ↻'} disabled={busy} onClick={() => void refresh()}>↻</button>
    {error && <p role="alert">{error}</p>}
    {rows.map(row => {
      const { endpoint, serverId, account, epoch } = row.target;
      const active = device && device.endpoint === endpoint && device.serverId === serverId &&
        device.account === account && device.epoch === epoch;
      const label = [endpoint, serverId, epoch, account, row.handle && '@' + row.handle].filter(Boolean);
      const waiting = t('serverPending') + ' (' + row.pending.length + ')';
      return <div key={JSON.stringify(row.target)} style={{ overflowWrap: 'anywhere', marginBlock: '1em' }}>
        <strong>{row.handle ? '@' + row.handle : account}</strong>
        <p class="muted">{endpoint} · {serverId} · {epoch} · {account}</p>
        <p>{waiting}</p>
        {row.registered && <a href="settings.html?registration">{t('serverForget')}</a>}
        {(['idb', 'dir'] as const).map(backend => {
          const { bytes, files } = row.usage[backend];
          const total = rows.reduce((sum, item) => sum + item.usage[backend].bytes, 0);
          const budget = Math.max(0, limit - (total - bytes));
          if (!files && backend === 'dir') return null;
          return <div class="io" key={backend}>
            <span>{t(backend === 'dir' ? 'cacheDestDir' : 'cacheDestIdb')} · {
              t('cacheUsage', formatBytes(bytes), formatBytes(limit), files)
            }</span>
            {active && <button
              disabled={busy || bytes <= budget}
              onClick={() => {
                if (!budget && !confirm([t('cacheClear'), ...label].join('\n'))) return;
                void refresh(() => maintainCache(connection(device), backend, budget));
              }}
            >{t('cacheCleanupNow')}</button>}
            {active && files > 0 && <button
              class="danger"
              disabled={busy}
              onClick={() => {
                const title = t(backend === 'dir' ? 'cacheDestDir' : 'cacheDestIdb');
                if (confirm([t('cacheClear'), title, ...label].join('\n'))) {
                  void refresh(() => maintainCache(connection(device), backend, 0));
                }
              }}
            >{t('cacheClear')}</button>}
          </div>;
        })}
        {!row.registered && <button
          class="danger"
          disabled={busy}
          onClick={() => {
            if (confirm([t('serverEraseConfirm'), ...label, waiting].join('\n'))) void refresh(() => eraseCopy(row));
          }}
        >{t('serverErase')}</button>}
      </div>;
    })}
  </fieldset>;
}

function Options({ local }: { local: boolean }) {
  const storageError = useStorageError();
  const [revision, refresh] = useState(0);
  const [notice, setNotice] = useState<{ message: string; undo?: () => Promise<void> }>();
  useEffect(() => {
    if (!notice) return;
    const timeout = setTimeout(() => setNotice(undefined), 5000);
    return () => clearTimeout(timeout);
  }, [notice]);
  const [device, setDevice] = useState<Device>();
  const [page, setPage] = useState<Page>();
  const [error, setError] = useState('');
  useEffect(() => {
    let disposed = false;
    const reload = (changes: Record<string, chrome.storage.StorageChange>) => {
      if (changes.registrationChanged || changes.serverMode) {
        disposed = true;
        setDevice(undefined);
        setPage(undefined);
        location.reload();
      }
    };
    chrome.storage.session.onChanged.addListener(reload);
    chrome.storage.local.onChanged.addListener(reload);
    const off = onSettingsChanged(settings => {
      void applyLanguage(settings.language).then(changed => {
        if (changed && !disposed) {
          setDocumentLang();
          document.title = serverName + ' · ' + t('settings');
          refresh(n => n + 1);
        }
      });
    });
    void (async () => {
      const selected = await mode();
      if (!selected || selected === 'pending') return;
      const session = await current();
      if (!session) throw new Error('401');
      if (disposed) return;
      setDevice(session);
      // 設定を開いたことを理由に、未送信操作を再送しない。
      const result = await connection(session).sync({ query: '', folder: '', offset: 0, overview: true });
      if (disposed) return;
      setPage(result.page);
      if (result.offline) setError(t('serverOffline'));
    })().catch(() => {
      if (!disposed) setError(t('serverNeedGrant'));
    });
    return () => {
      disposed = true;
      off();
      chrome.storage.session.onChanged.removeListener(reload);
      chrome.storage.local.onChanged.removeListener(reload);
    };
  }, []);
  const fullText = page?.scopes?.includes('save') && device && <FullTextSection server={{
    binding: registrationBinding(device), handle: page.handle,
    ids: page.posts.filter(post => !post.archived && post.snapshot.truncated).map(post => post.tweetId),
  }} />;
  return <main class="app main layout-wide" style={{ maxWidth: '1000px', margin: 'auto' }}>
    <fieldset class="setting-group">
      <legend>{serverName}</legend>
      <div class="io">
        <a href="settings.html?registration">{t('serverEndpoint')} · {t('settings')}</a>
        <a href="manager.html">{t('openManager')}</a>
      </div>
      <OperationsGuide />
      {page && <p>@{page.handle} · {page.scopes?.join(', ')}</p>}
      {error && <p role="alert">{error}</p>}
      {page?.backupWarning && <p role="alert">{t('serverBackupWarning')}</p>}
      <p class="muted">{t('serverSharedSettings')}</p>
      {!local && <button onClick={() => void downloadJson(capturePreferences, 'postshelf-preferences')}>
        {t('serverExportPreferences')}
      </button>}
      {!local && <p>{t('serverOwnerData')} <code>node server/db.mjs account-data</code></p>}
    </fieldset>
    {storageError && <div role="alert">
      {t('errorStorage')} <button onClick={clearStorageError}>{t('dismiss')}</button>
    </div>}
    {notice && <div class="toast" role="status">
      {notice.message}
      {notice.undo && <button onClick={() => {
        setNotice(undefined);
        void notice.undo?.().catch(reportStorageError);
      }}>{t('undo')}</button>}
    </div>}
    {local ? <Copies /> : <SettingsPage
      key={revision}
      server={{ data: <Copies device={device} />, folders: page?.folders, fullText }}
      onApplied={() => refresh(n => n + 1)}
      onChanged={() => location.reload()}
      onNotice={(message, undo) => setNotice({ message, undo })}
    />}
  </main>;
}

/** 失効や登録途中でも端末管理と再登録に到達できるよう、一覧より先に設定を表示する。 */
export async function mount() {
  await applyLanguage((await getSettings()).language);
  setDocumentLang();
  document.title = serverName + ' · ' + t('settings');
  const local = !await mode();
  if (local && location.hash !== '#device') {
    location.replace('manager.html#settings');
    return;
  }
  render(<Options local={local} />, document.getElementById('app')!);
}
