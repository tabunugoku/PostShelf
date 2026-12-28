import { render } from 'preact';
import { OperationsGuide } from './OperationsGuide';
import { useEffect, useState } from 'preact/hooks';
import { applyLanguage, setDocumentLang, t } from '../../src/shared/strings';
import { getSettings } from '../../src/shared/settings';
import { Compare, Prepare } from './switch';
import {
  beta, mode, current, disconnect, defaultEndpoint, normalizeEndpoint, pair, registrationOptions,
  selectRegistration, forgetInactive,
} from './session';

function Pair() {
  const [target, setTarget] = useState<Awaited<ReturnType<typeof mode>>>();
  const [session, setSession] = useState<Awaited<ReturnType<typeof current>>>();
  const active = !!session;
  const [choices, setChoices] = useState<Awaited<ReturnType<typeof registrationOptions>>['choices']>([]);
  const [adding, setAdding] = useState(false);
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
    if (!beta || !choices.length) return;
    const removed = (permissions: chrome.permissions.Permissions) => {
      if (permissions.origins?.length) setRevision(value => value + 1);
    };
    chrome.permissions.onRemoved.addListener(removed);
    return () => chrome.permissions.onRemoved.removeListener(removed);
  }, [choices.length]);
  useEffect(() => {
    let disposed = false;
    setLoading(true);
    setFailed(false);
    void Promise.all([registrationOptions(), beta ? mode() : undefined]).then(([options, selected]) => {
      if (disposed) return;
      const session = options.active;
      setChoices(options.choices);
      setAdding(false);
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
  async function changeRegistration(change: () => Promise<void>) {
    if (busy) return;
    setBusy(true);
    try {
      await change();
      setSubmitError('');
      setRevision(value => value + 1);
    } catch (error) {
      setSubmitError(t('mcpStatusError', String(error)));
    } finally {
      setBusy(false);
    }
  }
  if (loading) return null;
  if (failed) return <main class="pair">
    <output>{status}</output>
    <button onClick={() => setRevision(value => value + 1)}>↻</button>
  </main>;
  return <main class="pair">
    <h1>PostShelf Server</h1>
    <code>{location.origin}</code>
    {beta && <OperationsGuide />}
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
    {beta && target && target !== 'pending' && choices.length > 0 && <>
      <h2>{t('accountSwitchLabel')}</h2>
      {choices.map(choice => {
        const selected = session?.account === choice.account;
        const label = (choice.handle ? '@' + choice.handle + ' · ' : '') + choice.account;
        return <div class="registration" key={choice.account}>
          <button
            type="button"
            aria-pressed={selected}
            disabled={busy || adding || selected}
            onClick={() => void changeRegistration(() => selectRegistration(choice.binding, session))}
          >{label}</button>
          {!selected && <button
            type="button"
            disabled={busy || adding}
            onClick={() => {
              if (confirm(t('serverForgetHint') + '\n' + t('serverForget') + '\n' + label)) {
                void changeRegistration(() => forgetInactive(choice.binding));
              }
            }}
          >{t('serverForget')}</button>}
        </div>;
      })}
      <p>{t('accountSwitchNote')}</p>
      {active && <button
        type="button"
        disabled={busy}
        onClick={() => setAdding(!adding)}
      >{adding ? t('cancel') : t('add')}</button>}
    </>}
    {(active || !choices.length) &&
    <form onSubmit={async event => {
      event.preventDefault();
      if (busy) return;
      const form = event.currentTarget;
      const data = new FormData(form);
      setBusy(true);
      try {
        if (active && !adding) {
          if (beta && !confirm(t('serverForgetHint') + '\n' + t('serverForget') + '\n' + session.account)) return;
          await disconnect(session);
          setSession(undefined);
        } else {
          const endpoint = normalizeEndpoint(address);
          await pair(String(data.get('device')), String(data.get('account')), String(data.get('code')), endpoint,
            (before, after, count, rows) => confirm([
              t('serverJoin'), t('serverSwitchInfo'), before + ' → ' + after, t('serverPending') + ' (' + count + ')',
              ...rows.map(row => row.account + ' (' + row.count + ')'),
            ].join('\n')),
            adding ? session : undefined,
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
        {active && !adding ? <p>{session?.expires
          ? t('serverValidUntil', new Date(session.expires).toLocaleString())
          : t('mcpStatusConnected')}</p> : <>
          {beta && <p>{t('serverRememberInfo')}</p>}
          {beta && <p>{t('serverForgetHint')}</p>}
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
        {active && !adding ? <button>{beta ? t('serverForget') : '⏏'}</button> :
          <button class="primary">{t('save')}</button>}
      </fieldset>
    </form>}
    {target === 'pending' ? <Compare key={revision + String(active)} active={active} /> :
      active && <a href="manager.html">{t('openManager')}</a>}
    </>}
  </main>;
}

async function mount() {
  if (beta) {
    // 端末設定が読めなくても登録の再開とキャンセルは表示する。
    const language = await getSettings().then(settings => settings.language, () => 'auto' as const);
    await applyLanguage(language);
    setDocumentLang();
  }
  render(<Pair />, document.body);
}

void mount();
