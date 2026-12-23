import { useEffect, useRef, useState } from 'preact/hooks';
import {
  type BackupOptions, BackupPreviewError, inspectBackup, planBackup, restoreBackup, type Transfer, writeBackup,
} from '../shared/backup';
import { hasImagePermission, requestImagePermission } from '../shared/permissions';
import { importData } from '../shared/storage';
import { t } from '../shared/strings';
import { notifyCacheChanged, refreshCacheView } from './cacheView';
import { formatBytes } from './ImageCache';
import { Confirm } from './ui';

type Plan = Awaited<ReturnType<typeof planBackup>>;
type Backup = Awaited<ReturnType<typeof inspectBackup>>;
type JsonBackup = { bookmarks: unknown[]; folders: unknown[] };
declare global {
  interface Window {
    showSaveFilePicker?: (options: { suggestedName: string }) => Promise<FileSystemFileHandle>;
  }
}
const defaults: BackupOptions = { media: true, avatars: true, settings: true, download: true };

// 大きいファイルはブラウザ側で一時ファイルに書き、成功したときだけ確定する。
async function save(plan: Plan, job: Transfer) {
  const suggestedName = 'PostShelf-' + new Date().toISOString().slice(0, 10) + '.postshelf';
  const handle = await window.showSaveFilePicker?.({ suggestedName });
  const stream = await handle?.createWritable();
  const parts: Blob[] = [];
  let size = 0;
  try {
    const result = await writeBackup(plan, async (chunk) => {
      if (stream) return stream.write(chunk);
      // ファイル選択に非対応の環境では、巨大な Blob をメモリに蓄積しない。
      size += chunk.size;
      if (size > 512 * 1024 * 1024) throw new Error('File size');
      parts.push(chunk);
    }, job);
    if (stream) await stream.close();
    else {
      const a = document.createElement('a');
      a.href = URL.createObjectURL(new Blob(parts, { type: 'application/zip' }));
      a.download = suggestedName;
      a.click();
      setTimeout(() => URL.revokeObjectURL(a.href), 60_000);
    }
    return result;
  } catch (error) {
    await stream?.abort().catch(() => {});
    throw error;
  }
}

/** 一括バックアップの準備、内容の確認、保存と復元を同じ欄で行う。 */
export function BackupSection({ onApplied, onChanged, onExportJson }: {
  onApplied: () => void;
  onChanged: () => void;
  onExportJson: () => Promise<void>;
}) {
  const [format, setFormat] = useState<'postshelf' | 'json'>('postshelf');
  const [json, setJson] = useState<JsonBackup>();
  const [options, setOptions] = useState(defaults);
  const [plan, setPlan] = useState<Plan>();
  const [backup, setBackup] = useState<Backup>();
  const [replace, setReplace] = useState(false);
  const [confirm, setConfirm] = useState(false);
  const [prefs, setPrefs] = useState(true);
  const [busy, setBusy] = useState(false);
  const [paused, setPaused] = useState(false);
  const [committing, setCommitting] = useState(false);
  const [message, setMessage] = useState('');
  const [progress, setProgress] = useState<{ done: number; total: number; failed: number }>();
  const [permission, setPermission] = useState(false);
  const current = useRef<AbortController>();
  const pause = useRef(false);
  const input = useRef<HTMLInputElement>(null);
  useEffect(() => () => current.current?.abort(), []);

  const run = async (task: (job: Transfer) => Promise<void>) => {
    if (current.current) return;
    const controller = new AbortController();
    current.current = controller;
    const signal = controller.signal;
    setBusy(true);
    pause.current = false;
    setPaused(false);
    setCommitting(false);
    setProgress(undefined);
    setMessage('');
    try {
      await task({
        signal,
        checkpoint: async (active = signal) => {
          while (pause.current && !active.aborted) await new Promise((resolve) => setTimeout(resolve, 100));
          active.throwIfAborted();
        },
        progress: (done, total, failed) => setProgress({ done, total, failed }),
        committing: () => setCommitting(true),
      });
    } catch (error) {
      if (!signal.aborted && (error as Error)?.name !== 'AbortError') {
        setMessage(t('backupError') + (error instanceof BackupPreviewError ? ' [' + error.message + ']' : ''));
      }
    } finally {
      pause.current = false;
      current.current = undefined;
      setBusy(false);
    }
  };

  const preview = () => run(async (job) => {
    const result = await planBackup(options);
    const need = result.download && result.entries.size > result.saved;
    setPermission(need && !await hasImagePermission());
    await job.checkpoint();
    setPlan(result);
  });
  const create = () => run(async (job) => {
    if (!plan) return;
    if (permission) {
      if (!await requestImagePermission()) setMessage(t('cachePermMissing'));
      else setPermission(false);
      return;
    }
    const { saved, failed } = await save(plan, job);
    setPlan(undefined);
    setMessage([t('backupDone'), t('backupLocal') + ' ' + saved, t('acStatFailed') + ' ' + failed].join(' · '));
  });
  const inspect = (file: File) => run(async (job) => {
    setPlan(undefined);
    setReplace(false);
    setPrefs(true);
    // 書き出しの選択や拡張子にかかわらず判別する。大きな ZIP を文字列に展開しない。
    const prefix = await file.slice(0, 512).text();
    if (!prefix.startsWith('PK')) {
      try {
        if (!/^\s*(?:\{|$)/.test(prefix)) throw new Error();
        const data = JSON.parse(await file.text());
        if (data?.app !== 'PostShelf' || !Array.isArray(data.bookmarks)
          || !Array.isArray(data.folders) || data.version > 2) throw new Error();
        await job.checkpoint();
        setJson(data);
      } catch {
        if (!job.signal.aborted) setMessage(t('importFail'));
      }
      return;
    }
    const result = await inspectBackup(file, job.checkpoint);
    await job.checkpoint();
    setBackup(result);
  });
  const restore = () => run(async (job) => {
    if (json) {
      job.committing();
      try {
        const count = await importData(json);
        setJson(undefined);
        onChanged();
        setMessage(t('importDone', count));
      } catch {
        setMessage(t('importFail'));
      }
      return;
    }
    if (!backup) return;
    const count = await restoreBackup(backup, replace, prefs, job);
    setBackup(undefined);
    await refreshCacheView();
    notifyCacheChanged();
    onApplied();
    setMessage(t('importDone', count));
  });
  const cancel = () => {
    setJson(undefined);
    setPlan(undefined);
    setBackup(undefined);
    setMessage('');
  };
  const labels = {
    media: 'backupMedia', avatars: 'backupAvatars', settings: 'backupPrefs', download: 'backupFetch',
  };
  const summary = plan ? [
    [t('popupPosts'), plan.count],
    [t('backupLocal'), plan.saved],
    [t('backupMissing'), plan.entries.size - plan.saved],
    [t('backupEstimate'), formatBytes(plan.bytes)],
  ] : backup ? [
    [t('popupPosts'), backup.data.bookmarks.length],
    [t('popupFolders'), backup.data.folders.length],
    [t('backupLocal'), backup.refs.size],
    [t('backupMissing'), backup.missing],
  ] : json ? [
    [t('popupPosts'), json.bookmarks.length],
    [t('popupFolders'), json.folders.length],
  ] : [];
  const portable = format === 'postshelf';
  const restoring = !!(backup || json);
  return (
    <fieldset class="setting-group portable">
      <legend>{t('backupTitle')}</legend>
      <p class="muted setting-desc">{t('backupInfo')}</p>
      {/* 形式の切り替え後も旧項目名や操作名で設定を検索できるようにする。 */}
      <span hidden>{[t('dataMoveSection'), t('exportBtn'), t('importBtn')].join(' ')}</span>
      {!busy && !restoring && !plan && (
        <>
          <strong class="portable-title">{t('backupFormat')}</strong>
          <div
            class="portable-formats"
            role="radiogroup"
            aria-label={t('backupFormat')}
          >
            {(['postshelf', 'json'] as const).map((value) => (
              <label class="portable-option" key={value}>
                <input
                  type="radio"
                  name="backupFormat"
                  value={value}
                  checked={format === value}
                  onChange={() => {
                    setFormat(value);
                    setMessage('');
                  }}
                />
                {value === 'postshelf' ? t('backupPortable') : 'JSON'}
              </label>
            ))}
          </div>
          {portable
            ? <strong class="portable-title">{t('backupInclude')}</strong>
            : <p class="muted setting-desc">{t('backupJsonInfo')}</p>}
          {portable && (Object.keys(labels) as (keyof BackupOptions)[]).map((key) => (
            <label key={key} class="portable-option">
              <input
                type="checkbox"
                name={labels[key]}
                checked={options[key]}
                disabled={key === 'download' && !options.media && !options.avatars}
                onChange={(e) => setOptions({ ...options, [key]: e.currentTarget.checked })}
              />
              {t(labels[key])}
            </label>
          ))}
          <div class="io">
            <button
              class="portable-main"
              onClick={portable ? preview : () => run(async (job) => {
                job.committing();
                await onExportJson();
              })}
            >
              {t(portable ? 'backupCheck' : 'exportBtn')}
            </button>
            <button onClick={() => input.current?.click()}>{t('backupRestore')}</button>
            <input
              hidden
              ref={input}
              type="file"
              accept=".postshelf,.json,application/json"
              onChange={(e) => {
                const file = e.currentTarget.files?.[0];
                e.currentTarget.value = '';
                if (file) void inspect(file);
              }}
            />
          </div>
        </>
      )}
      {!busy && (plan || restoring) && (
        <>
          {restoring && <strong class="portable-title">{json ? 'JSON' : 'PostShelf'}</strong>}
          <dl class="portable-summary">
            {summary.map(([name, value]) => <div><dt>{name}</dt><dd>{value.toLocaleString()}</dd></div>)}
          </dl>
          {json && <p class="muted setting-desc">{t('backupJsonInfo')}</p>}
          {backup && (
            <>
              <p class="muted setting-desc">{t('backupWarning')}</p>
              {backup.prefs && (
                <label class="portable-option">
                  <input
                    type="checkbox"
                    checked={prefs}
                    onChange={(e) => setPrefs(e.currentTarget.checked)}
                  />
                  {t('backupPrefs')}
                </label>
              )}
              {[false, true].map((mode) => (
                <label class="portable-option">
                  <input
                    type="radio"
                    name="restoreMode"
                    checked={replace === mode}
                    onChange={() => setReplace(mode)}
                  />
                  {t(mode ? 'backupReplace' : 'backupMerge')}
                </label>
              ))}
            </>
          )}
          {plan && permission && <p class="muted setting-desc">{t('cachePermMissing')}</p>}
          <div class="io">
            {plan && (
              <button class="portable-main" onClick={create}>
                {t(permission ? 'backupFetch' : 'backupCreate')}
              </button>
            )}
            {restoring && (
              <button
                class={replace ? 'danger-solid' : 'portable-main'}
                onClick={() => {
                  if (replace) setConfirm(true);
                  else void restore();
                }}
              >
                {t('backupRestore')}
              </button>
            )}
            <button onClick={cancel}>{t('cancel')}</button>
          </div>
        </>
      )}
      {busy && (
        <div>
          <p role="status">{t(paused ? 'acPanelPaused' : 'backupBusy')}</p>
          {progress && progress.total > 0 && (
            <>
              <progress value={progress.done} max={progress.total} />
              <span>{progress.done} / {progress.total} · {t('acStatFailed')} {progress.failed}</span>
            </>
          )}
          {!committing && (
            <div class="io">
              {progress && (
                <button onClick={() => {
                  pause.current = !pause.current;
                  setPaused(pause.current);
                }}>
                  {t(paused ? 'acBtnResume' : 'acBtnPause')}
                </button>
              )}
              <button onClick={() => current.current?.abort()}>{t('cancel')}</button>
            </div>
          )}
        </div>
      )}
      {message && <p role="status">{message}</p>}
      {confirm && (
        <Confirm
          message={t('backupConfirm')}
          confirmLabel={t('backupRestore')}
          onCancel={() => setConfirm(false)}
          onConfirm={() => {
            setConfirm(false);
            void restore();
          }}
        />
      )}
    </fieldset>
  );
}
