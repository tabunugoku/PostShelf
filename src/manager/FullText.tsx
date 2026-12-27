/**
 * 設定「長いポストの全文」(v24)。スイッチ、全文を取得していないポストの件数、「いま取得する」(確認を 1 回出す)、進み具合と「止める」、止めた理由。
 * 取得そのものは background (src/background/fulltext.ts) が行う。ここからは、メッセージで依頼するだけ。
 */
import { useContext, useEffect, useRef, useState } from 'preact/hooks';
import { Icon } from '../shared/Icon';
import { t } from '../shared/strings';
import { SavedContext } from './settingsSaved';
import { reportStorageError } from './errorBus';
import {
  getFullTextRun,
  getSettings,
  onFullTextRunChanged,
  onSettingsChanged,
  updateSettings,
  type FullTextRun,
  type Settings,
} from '../shared/settings';
import { getAccountScope, listTruncated, onDataChanged } from '../shared/storage';
import { Confirm, Sentences } from './ui';

export function FullTextSection({ reloadKey = 0, server }: {
  reloadKey?: number;
  server?: { handle: string; binding: string; ids: string[] };
}) {
  const saved = useContext(SavedContext);
  const [on, setOn] = useState(true);
  const [speed, setSpeed] = useState<Settings['fullTextSpeed']>('slow');
  const [tabs, setTabs] = useState<Settings['fullTextTabs']>(1);
  const [changing, setChanging] = useState(false);
  const changingRef = useRef(false);
  const [radioKey, setRadioKey] = useState(0);
  const [switchKey, setSwitchKey] = useState(0);
  const change = async (patch: Partial<Settings>) => {
    if (changingRef.current) return;
    changingRef.current = true;
    setChanging(true);
    try {
      const s = await updateSettings(patch);
      setSpeed(s.fullTextSpeed);
      setTabs(s.fullTextTabs);
      saved();
    } catch {
      reportStorageError();
      // 保存値からラジオを作り直し、ブラウザが先に変えた選択を戻す。
      setRadioKey(key => key + 1);
    } finally {
      changingRef.current = false;
      setChanging(false);
    }
  };
  const [pending, setPending] = useState(0);
  const [run, setRun] = useState<FullTextRun | null>(null);
  const [ask, setAsk] = useState(false);
  /** load の世代。新しい読み込みが始まった / 画面が消えたあとに返ってきた古い結果は捨てる */
  const loadGeneration = useRef(0);
  const load = async () => {
    const mine = ++loadGeneration.current;
    try {
      const settings = await getSettings();
      const truncated = server?.ids ?? await listTruncated();
      const nextRun = await getFullTextRun();
      if (mine !== loadGeneration.current) return;
      setOn(settings.fullText);
      setSpeed(settings.fullTextSpeed);
      setTabs(settings.fullTextTabs);
      setPending(truncated.length);
      setRun(nextRun);
    } catch {
      if (mine === loadGeneration.current) reportStorageError();
    }
  };
  useEffect(() => {
    void load();
    const offs = [
      onFullTextRunChanged(() => void load()),
      server ? () => {} : onDataChanged(() => void load()),
      onSettingsChanged((settings) => {
        // 設定だけの変更では、未取得のポストを全件読み直さない。
        setOn(settings.fullText);
        setSpeed(settings.fullTextSpeed);
        setTabs(settings.fullTextTabs);
      }),
    ];
    return () => {
      loadGeneration.current++;
      offs.forEach((o) => o());
    };
  }, [reloadKey, server?.binding, server?.ids.length]);

  const send = (msg: object) => void chrome.runtime?.sendMessage?.(msg)?.catch?.(() => {});
  const running = !!run?.running;
  const reason = !running && run?.stopReason ? { limit: 'fullTextStopLimit', failures: 'fullTextStopFailures', user: 'fullTextStopUser' }[run.stopReason] : null;
  return (
    <fieldset class="setting-group full-text">
      <legend>{t('fullTextTitle')}</legend>
      <label class="setting">
        <input
          key={switchKey}
          type="checkbox"
          role="switch"
          checked={on}
          onChange={async (e) => {
            try {
              setOn((await updateSettings({ fullText: (e.target as HTMLInputElement).checked })).fullText);
              saved(); // 保存に成功したときだけ
            } catch {
              reportStorageError();
              // 保存値からスイッチを作り直し、ブラウザが先に変えたチェックを戻す (速さのラジオと同じ)
              setSwitchKey(key => key + 1);
            }
          }}
        />
        <span>
          <strong>{t('fullTextSwitch')}</strong>
          <span class="muted setting-desc"><Sentences text={t('fullTextSwitchDesc')} /></span>
        </span>
      </label>
      {on && <div class="ft-speed-setting">
        <strong>{t('fullTextSpeed')}</strong>
        <div key={radioKey} class="ft-speed-options" role="radiogroup" aria-label={t('fullTextSpeed')}>
          {(['slow', 'standard'] as const).map(value => <label class="setting ft-choice">
            <input type="radio" name="ft-speed" value={value} checked={speed === value} disabled={changing}
              onChange={() => void change({ fullTextSpeed: value })} />
            <span>{t(value === 'slow' ? 'fullTextSpeedSlow' : 'fullTextSpeedStd')}</span>
          </label>)}
        </div>
        <p class="muted setting-desc ft-speed-desc">{t('fullTextSpeedDesc')}</p>
        {speed === 'standard' && <div class="ft-tab-setting">
          <strong>{t('fullTextTabs')}</strong>
          <div key={radioKey} class="ft-speed-options" role="radiogroup" aria-label={t('fullTextTabs')}>
            {([1, 2, 3, 4, 5] as const).map(value => <label class="setting ft-choice">
              <input type="radio" name="ft-tabs" value={value} checked={tabs === value} disabled={changing}
                onChange={() => void change({ fullTextTabs: value })} />
              <span>{t('fullTextTabsN', value)}</span>
            </label>)}
          </div>
        </div>}
      </div>}
      {on && (
        <>
          <div class="io ft-row">
            <span class="ft-pending">{t('fullTextPending', pending)}</span>
            {!running && (
              <button disabled={pending === 0} onClick={() => setAsk(true)}>
                <Icon name="ti-download" /> {t('fullTextRunNow')}
              </button>
            )}
            {running && (
              <>
                <span role="status" class="ft-progress">{run!.skipped ? t('fullTextProgressSkipped', run!.done, run!.total, run!.skipped) : t('fullTextProgress', run!.done, run!.total)}</span>
                <button onClick={() => send(server
                  ? { type: 'serverFullText', binding: server.binding, stop: true }
                  : { type: 'stopFullText' })}>
                  {t('fullTextStop')}
                </button>
              </>
            )}
          </div>
          {reason && (
            <p class={`setting-desc ${run?.stopReason === 'user' ? 'muted' : 'error'}`} role="status">
              {t(reason)}
            </p>
          )}
        </>
      )}
      {ask && (
        <Confirm
          message={t('fullTextConfirm', Math.min(pending, 50))}
          confirmLabel={t('fullTextStart')}
          onCancel={() => setAsk(false)}
          onConfirm={() => {
            setAsk(false);
            send(server ? {
              type: 'serverFullText', binding: server.binding, handle: server.handle, full: server.ids,
            } : { type: 'fetchFullText', kind: 'manual', accountId: getAccountScope() });
          }}
        />
      )}
    </fieldset>
  );
}
