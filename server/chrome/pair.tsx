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
  const [busy, setBusy] = useState(true);
  const [status, setStatus] = useState('');
  useEffect(() => {
    void Promise.all([registrationForOptions(), beta ? mode() : undefined]).then(([session, selected]) => {
      setTarget(selected);
      setSession(session);
      setAddress(session?.endpoint ?? (selected && selected !== 'pending' ? selected.endpoint : defaultEndpoint));
      setBusy(false);
    }).catch(error => setStatus(t('mcpStatusError', String(error))));
  }, []);
  return <main class="pair">
    <h1>PostShelf Server</h1>
    <code>{location.origin}</code>
    <output>{status}</output>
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
          await disconnect();
          setSession(undefined);
        } else {
          const endpoint = normalizeEndpoint(address);
          await pair(String(data.get('device')), String(data.get('account')), String(data.get('code')), endpoint);
          setAddress(endpoint);
          setSession(await current());
        }
        setStatus('');
      } catch (error) {
        setStatus(t('mcpStatusError', String(error)));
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
    {target === 'pending' ? <Compare key={String(active)} active={active} /> :
      active && <a href={beta ? 'server.html' : 'manager.html'}>{t('openManager')}</a>}
    </>}
  </main>;
}

render(<Pair />, document.body);
