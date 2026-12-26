import { render } from 'preact';
import { useEffect, useState } from 'preact/hooks';
import { t } from '../../src/shared/strings';
import { Compare, Prepare } from './switch';
import { beta, mode, current, disconnect, endpoint, pair } from './session';

function Pair() {
  const [target, setTarget] = useState<Awaited<ReturnType<typeof mode>>>();
  const [active, setActive] = useState(false);
  const [busy, setBusy] = useState(true);
  const [status, setStatus] = useState('');
  useEffect(() => {
    void Promise.all([current(), beta ? mode() : undefined]).then(([session, selected]) => {
      setTarget(selected);
      setActive(!!session);
      setBusy(false);
    });
  }, []);
  return <main class="pair">
    <h1>PostShelf Server</h1>
    <code>{location.origin}</code>
    <label>{t('serverEndpoint')}<code>{endpoint}</code></label>
    {beta && !target ? (!busy && <Prepare />) : <>
    <form onSubmit={async event => {
      event.preventDefault();
      if (busy) return;
      const form = event.currentTarget;
      const data = new FormData(form);
      setBusy(true);
      try {
        if (active) await disconnect();
        else await pair(String(data.get('device')), String(data.get('account')), String(data.get('code')));
        setActive(!active);
        setStatus('');
      } catch (error) {
        setStatus(t('mcpStatusError', String(error)));
      } finally {
        form.reset();
        setBusy(false);
      }
    }}>
      <fieldset disabled={busy}>
        {active ? <p>{t('mcpStatusConnected')}</p> : <>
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
        <button class={active ? '' : 'primary'}>{active ? '⏏' : t('save')}</button>
      </fieldset>
    </form>
    <output>{status}</output>
    {target === 'pending' ? <Compare key={String(active)} active={active} /> :
      active && <a href={beta ? 'server.html' : 'manager.html'}>{t('openManager')}</a>}
    </>}
  </main>;
}

render(<Pair />, document.body);
