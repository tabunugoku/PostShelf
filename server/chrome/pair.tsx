import { render } from 'preact';
import { useEffect, useState } from 'preact/hooks';
import { t } from '../../src/shared/strings';
import { Compare, Prepare } from './switch';
import { beta, mode, current, disconnect, defaultEndpoint, normalizeEndpoint, pair, registrationForOptions } from './session';

function Pair() {
  const [target, setTarget] = useState<Awaited<ReturnType<typeof mode>>>();
  const [session, setSession] = useState<Awaited<ReturnType<typeof current>>>();
  const active = !!session;
  const [address, setAddress] = useState(defaultEndpoint);
  const [busy, setBusy] = useState(false);
  const [loading, setLoading] = useState(true);
  const [failed, setFailed] = useState(false);
  const [revision, setRevision] = useState(0);
  const [status, setStatus] = useState('');
  const [submitError, setSubmitError] = useState('');
  useEffect(() => {
    if (!beta) return;
    const changed = (changes: Record<string, chrome.storage.StorageChange>) => {
      if (changes.registrationChanged || changes.serverMode) setRevision(value => value + 1);
    };
    chrome.storage.session.onChanged.addListener(changed);
    chrome.storage.local.onChanged.addListener(changed);
    return () => {
      chrome.storage.session.onChanged.removeListener(changed);
      chrome.storage.local.onChanged.removeListener(changed);
    };
  }, []);
  useEffect(() => {
    if (!beta || !active) return;
    const removed = (permissions: chrome.permissions.Permissions) => {
      if (permissions.origins?.length) setRevision(value => value + 1);
    };
    chrome.permissions.onRemoved.addListener(removed);
    return () => chrome.permissions.onRemoved.removeListener(removed);
  }, [active]);
  useEffect(() => {
    let disposed = false;
    setLoading(true);
    setFailed(false);
    void Promise.all([registrationForOptions(), beta ? mode() : undefined]).then(([session, selected]) => {
      if (disposed) return;
      setTarget(selected);
      setSession(session);
      if (session?.endpoint) setAddress(session.endpoint);
      else if (selected && selected !== 'pending') setAddress(selected.endpoint);
      if (session) setSubmitError('');
      setStatus('');
    }).catch(error => {
      if (disposed) return;
      setFailed(true);
      setStatus(t('mcpStatusError', String(error)));
    }).finally(() => {
      if (!disposed) setLoading(false);
    });
    return () => {
      disposed = true;
    };
  }, [revision]);
  if (loading) return null;
  if (failed) return <main class="pair">
    <output>{status}</output>
    <button onClick={() => setRevision(value => value + 1)}>↻</button>
  </main>;
  return <main class="pair">
    <h1>PostShelf Server</h1>
    <code>{location.origin}</code>
    <output>{submitError}</output>
    {beta && !active && target === 'pending' ? <label>
      {t('serverEndpoint')}
      <input
        name="endpoint"
        type="url"
        disabled={busy}
        value={address}
        placeholder="https://mac-mini.example.ts.net"
        onInput={event => setAddress(event.currentTarget.value)}
      />
    </label> : <label>{t('serverEndpoint')}<code>{address}</code></label>}
    {beta && !target ? (!busy && <Prepare />) : <>
    <form onSubmit={async event => {
      event.preventDefault();
      if (busy) return;
      const form = event.currentTarget;
      const data = new FormData(form);
      setBusy(true);
      try {
        if (active) {
          await disconnect(session);
          setSession(undefined);
        } else {
          const endpoint = normalizeEndpoint(address);
          await pair(String(data.get('device')), String(data.get('account')), String(data.get('code')), endpoint,
            (before, after, count) => confirm([
              t('serverJoin'), t('serverSwitchInfo'), before + ' → ' + after, t('serverPending') + ' (' + count + ')',
            ].join('\n')),
          );
          setAddress(endpoint);
          setSession(await current());
        }
        setSubmitError('');
      } catch (error) {
        setSubmitError(t('mcpStatusError', String(error)));
      } finally {
        form.reset();
        setBusy(false);
      }
    }}>
      <fieldset disabled={busy}>
        {active ? <p>{session?.expires
          ? t('serverValidUntil', new Date(session.expires).toLocaleString())
          : t('mcpStatusConnected')}</p> : <>
          {beta && <p>{t('serverRememberInfo')}</p>}
          <label>{t('name')}<input name="device" required maxlength={64} /></label>
          <label>{t('accountSwitchLabel')}<input name="account" required /></label>
          <label>{t('iconCode')}<input
            type="password"
            autocomplete="new-password"
            name="code"
            required
            minlength={43}
            maxlength={43}
          /></label>
        </>}
        {active ? <button>{beta ? t('serverForget') : '⏏'}</button> : <button class="primary">{t('save')}</button>}
      </fieldset>
    </form>
    {target === 'pending' ? <Compare key={revision + String(active)} active={active} /> :
      active && <a href={beta ? 'server.html' : 'manager.html'}>{t('openManager')}</a>}
    </>}
  </main>;
}

render(<Pair />, document.body);
