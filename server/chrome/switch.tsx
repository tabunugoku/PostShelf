import { useEffect, useState } from 'preact/hooks';
import { freezeLibrary } from '../../src/shared/storage';
import { t } from '../../src/shared/strings';
import { choose, comparison, totals, verifyReceipt } from './session';

type Totals = Awaited<ReturnType<typeof totals>>;
type Counts = Awaited<ReturnType<typeof comparison>>;

function Summary({ posts, folders, archived }: Pick<Counts, 'posts' | 'folders' | 'archived'>) {
  return <p>{t('popupPosts')} {posts} · {t('popupFolders')} {folders} · {t('archiveName')} {archived}</p>;
}

/** 登録に先立って旧コピーへの書き込みを停止する。 */
export function Prepare() {
  const [error, setError] = useState('');
  return <>
    <p>{t('serverSwitchInfo')}</p>
    <button onClick={async () => {
      try {
        await freezeLibrary();
        chrome.runtime.reload();
      } catch {
        setError(t('backupError'));
      }
    }}>{t('serverFreeze')}</button>
    <output>{error}</output>
  </>;
}

/** 従来の保存先に同じアカウントがある場合、件数が異なる状態での切り替えを防ぐ。 */
export function Compare({ active }: { active: boolean }) {
  const [proof, setProof] = useState('');
  const [pair, setPair] = useState<{ server: Totals; local: Counts }>();
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    let closed = false;
    if (active) {
      void totals().then(async server => {
        const local = await comparison(server);
        if (!closed) setPair({ server, local });
      }).catch(() => {
        if (!closed) setError(t('backupError'));
      });
    }
    return () => { closed = true; };
  }, [active]);

  async function select(expected?: Totals, join = false) {
    setBusy(true);
    try {
      await choose(expected, proof, join);
      if (expected) location.replace('server.html');
      else chrome.runtime.reload();
    } catch {
      setError(t('backupError'));
      setBusy(false);
    }
  }

  const match = pair?.local.matches && pair.local.proof === proof;
  async function verify(file: File | undefined, server: Totals) {
    setProof('');
    if (!file) return;
    setBusy(true);
    try {
      const hash = await verifyReceipt(file, server);
      if (hash !== pair?.local.proof) throw new Error('409');
      setProof(hash);
      setError('');
    } catch {
      setError(t('serverMismatch'));
    } finally {
      setBusy(false);
    }
  }
  return <>
    {active && pair && <>
      <h2>@{pair.server.handle}</h2>
      <strong>Chrome</strong>
      <Summary {...pair.local} />
      <strong>PostShelf Server</strong>
      <Summary {...pair.server} />
      <code>{pair.server.serverId}</code>
      <code>{pair.server.epoch}</code>
      {!pair.local.matches && <output>{t('serverMismatch')}</output>}
      {pair.local.proof && pair.local.matches && <label>{t('serverReceipt')}
        <input
          type="file"
          accept=".json"
          disabled={busy}
          onChange={event => void verify(event.currentTarget.files?.[0], pair.server)}
        />
      </label>}
      <p>{t('serverSwitchInfo')}</p>
      <button
        class="primary"
        disabled={!match || busy}
        onClick={() => void select(pair.server)}
      >{t('serverSwitch')}</button>
      {pair.local.proof && <button
        disabled={busy}
        onClick={() => {
          const counts = [t('popupPosts'), pair.local.posts, t('popupFolders'), pair.local.folders].join(' ');
          if (confirm([t('serverJoin'), 'Chrome · @' + pair.server.handle + ' · ' + counts,
            t('serverSwitchInfo')].join('\n'))) void select(pair.server, true);
        }}
      >{t('serverJoin')}</button>}
    </>}
    <button disabled={busy} onClick={() => void select()}>{t('cancel')}</button>
    <output>{error}</output>
  </>;
}
