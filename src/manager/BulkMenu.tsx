import { useBackend } from './backend';
import { useMemo, useRef, useState } from 'preact/hooks';
import type { JSX } from 'preact';
import { Icon } from '../shared/Icon';
import { INBOX_ID, type Bookmark, type Folder } from '../shared/models';
import { ancestors, descendants } from '../shared/folderTree';
import type { BookmarkUndo } from '../shared/storage';
import { t } from '../shared/strings';
import { Dropdown, FolderPickerHost } from './ui';

type FolderStates = { selected: string[]; partial: Set<string> };

/** 要求された差分のうち、実際に所属が変わった分だけで通知の種類を決める。 */
export function bulkFolderToast(undo: BookmarkUndo, addIds: string[], removeIds: string[]): string {
  if (addIds.includes(INBOX_ID)) return 'toastMoved';
  const before = Object.values(undo).filter((b): b is Bookmark => b !== null);
  const added = before.some(b => addIds.some(id => id !== INBOX_ID && !b.folderIds.includes(id)));
  const removed = before.some(b => removeIds.some(id => id !== INBOX_ID && b.folderIds.includes(id) && !addIds.includes(id)));
  return added && removed ? 'toastMoved' : added ? 'toastAdded' : 'toastRemoved';
}

/** 管理画面とサイドパネル共通の一括操作。フォルダの下書きは確定するまで保存しない。 */
export function BulkMenu(props: {
  count: number;
  folders: Folder[];
  bookmarks: Bookmark[];
  onConfirm: (addIds: string[], removeIds: string[]) => Promise<boolean>;
  archived?: boolean;
  onArchive?: () => void;
  onDelete: () => void;
  onSelectAll: () => void;
  allSelected: boolean;
  onClear: () => void;
}) {
  const scopes = useBackend()?.scopes;
  const denied = (scope: string) => scopes && !scopes.includes(scope);
  const [open, setOpen] = useState(false);
  const [view, setView] = useState<'main' | 'folders'>('main');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const [draft, setDraft] = useState<FolderStates>({ selected: [], partial: new Set() });
  const draftRef = useRef(draft);
  const original = useRef(draft);
  const originalBookmarks = useRef(props.bookmarks);
  const busy = useRef(false);
  const addButtonHost = useRef<HTMLDivElement>(null);
  const states = useMemo(() => {
    const counts = new Map<string, number>();
    for (const b of props.bookmarks) for (const id of new Set(b.folderIds)) counts.set(id, (counts.get(id) ?? 0) + 1);
    return {
      selected: [...counts].filter(([, n]) => n === props.bookmarks.length).map(([id]) => id),
      partial: new Set([...counts].filter(([, n]) => n < props.bookmarks.length).map(([id]) => id)),
    };
  }, [props.bookmarks]);
  const discard = () => { setView('main'); setError(''); };
  const close = () => { if (!busy.current) { setOpen(false); discard(); } };
  const folders = () => {
    original.current = states;
    originalBookmarks.current = props.bookmarks;
    draftRef.current = { selected: [...states.selected], partial: new Set(states.partial) };
    setDraft(draftRef.current); setError(''); setView('folders');
  };
  const toggle = (id: string, on: boolean) => {
    if (busy.current) return;
    const selected = new Set(draftRef.current.selected);
    const partial = new Set(draftRef.current.partial);
    partial.delete(id);
    if (on) {
      for(const fid of [id,...ancestors(props.folders,id).map(f=>f.id)]){selected.add(fid);partial.delete(fid);}
    } else {
      for(const fid of [id,...descendants(props.folders,id).map(f=>f.id)]){selected.delete(fid);partial.delete(fid);}
    }
    if (on && id === INBOX_ID) {
      selected.clear(); selected.add(INBOX_ID); partial.clear();
    } else {
      selected.delete(INBOX_ID); partial.delete(INBOX_ID);
      // 触らなかった中間状態は各ポストの元の所属を保ち、未分類の見た目だけを再計算する。
      const originalSelected = new Set(original.current.selected);
      const addIds = [...selected].filter(fid => !originalSelected.has(fid));
      // 追加があれば、どのポストも未分類にはならない。ポストごとの照合は、追加が無いときだけ行う
      if (addIds.length === 0) {
        const removeIds = new Set([...original.current.selected, ...original.current.partial].filter(fid => !selected.has(fid) && !partial.has(fid)));
        const inboxCount = originalBookmarks.current.filter(b =>
          !b.folderIds.some(fid => fid !== INBOX_ID && !removeIds.has(fid))).length;
        if (inboxCount === originalBookmarks.current.length) selected.add(INBOX_ID);
        else if (inboxCount > 0) partial.add(INBOX_ID);
      }
    }
    draftRef.current = { selected: [...selected], partial };
    setDraft(draftRef.current);
  };
  const confirm = async () => {
    if (busy.current) return;
    const current = draftRef.current;
    const before = original.current;
    const beforeSelected = new Set(before.selected);
    const currentSelected = new Set(current.selected);
    const addIds = current.selected.filter(id => !beforeSelected.has(id));
    const removeIds = [...before.selected, ...before.partial].filter(id => !currentSelected.has(id) && !current.partial.has(id));
    if (!addIds.length && !removeIds.length) return close();
    busy.current = true; setSaving(true); setError('');
    try {
      if (await props.onConfirm(addIds, removeIds)) {
        busy.current = false; close();
      } else setError(t('errorStorage'));
    } catch { setError(t('errorStorage')); }
    finally { busy.current = false; setSaving(false); }
  };
  const onKey = (e: JSX.TargetedKeyboardEvent<HTMLDivElement>) => {
    const target = e.target as HTMLElement;
    const checkbox = target instanceof HTMLInputElement && target.type === 'checkbox';
    if (e.key !== 'Enter' || e.ctrlKey || e.metaKey || e.altKey || target.closest('button,a[href],form')
      || (!checkbox && target.closest('input,textarea,select,[contenteditable=true]'))) return;
    e.preventDefault();
    if (!e.repeat) void confirm();
  };
  return (
    <span class="menu-anchor bulk-anchor">
      <button class="bulk-btn" aria-haspopup="menu" aria-expanded={open} onClick={() => (open ? close() : setOpen(true))}>
        <strong>{t('selectedCount', props.count)}</strong><Icon name="ti-chevron-down" />
      </button>
      {open && <Dropdown
        onClose={close}
        label={t('bulkMenuLabel')}
        class={view === 'folders' ? 'menu-bulk menu-wide' : 'menu-bulk'}
        fitHeight={view === 'folders'}
      >
        {view === 'main' ? <>
          {!props.archived && (
            <button class="menu-item" disabled={denied('classify')} onClick={folders}><Icon name="ti-folder-plus" /> {t('changeFolder')}</button>
          )}
          {props.onArchive && (
            <button
              class="menu-item"
              disabled={denied('archive')}
              onClick={() => {
                close();
                props.onArchive?.();
              }}
            >
              <Icon name={props.archived ? 'ti-archive-off' : 'ti-archive'} />
              {t(props.archived ? 'unarchivePost' : 'archivePost')}
            </button>
          )}
          <button
            class="menu-item danger-text"
            disabled={denied('delete')}
            onClick={() => {
              close();
              props.onDelete();
            }}
          ><Icon name="ti-trash" /> {t('delete')}</button>
          <button class="menu-item" disabled={props.allSelected} onClick={() => { close(); props.onSelectAll(); }}><Icon name="ti-checks" /> {t('selectAll')}</button>
          <button class="menu-item" onClick={() => { close(); props.onClear(); }}><Icon name="ti-x" /> {t('clearSelection')}</button>
        </> : <div class="bulk-folder-view" onKeyDown={onKey}>
          <button class="menu-item" disabled={saving} onClick={discard}><Icon name="ti-arrow-left" /> {t('back')}</button>
          <fieldset class="bulk-picker" disabled={saving}>
            <FolderPickerHost
              folders={props.folders}
              selected={draft.selected}
              partial={draft.partial}
              bounded
              addButtonHost={addButtonHost}
              onToggle={toggle}
              onChange={() => {}}
            />
            {error && <div class="error" role="alert">{error}</div>}
            <div class="bulk-actions" key="bulk-actions">
              <div ref={addButtonHost} class="bulk-add-folder" />
              <button
                class="primary triage-confirm"
                aria-keyshortcuts="Enter"
                disabled={saving}
                onClick={() => void confirm()}
              >
                {t('triageConfirm')}
              </button>
            </div>
          </fieldset>
        </div>}
      </Dropdown>}
    </span>
  );
}
