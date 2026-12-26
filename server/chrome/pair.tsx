import { render } from 'preact';
import { useEffect, useState } from 'preact/hooks';
import { t } from '../../src/shared/strings';
import { current, disconnect, endpoint, pair } from './session';

function Pair() {
  const [active, setActive] = useState(false);
  const [busy, setBusy] = useState(true);
  const [status, setStatus] = useState('');
  useEffect(() => {
    void current().then(session => {
      setActive(!!session);
      setBusy(false);
    });
  }, []);
  return <main class="pair">
    <h1>PostShelf Server</h1>
    <code>{location.origin}</code>
    <code>{endpoint}</code>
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
        <button class="primary">{active ? '⏏' : t('save')}</button>
      </fieldset>
    </form>
    <output>{status}</output>
    {active && <a href="manager.html">{t('openManager')}</a>}
  </main>;
}

render(<Pair />, document.body);
