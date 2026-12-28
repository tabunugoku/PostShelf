/**
 * 「フォルダを作成」メニュー (素の DOM)。x.com のポップオーバー / manager の「フォルダを変更」/ サイドパネルの保存で、
 * フォルダ選択 (folderPicker.ts) の中に、一覧と切り替えて開く。名前・アイコン・色を決めて「作成」を押すとフォルダを作る。
 * 編集では同じ下書きを「保存」で確定する。アイコンと色の選択肢は models.ts のもの。
 */
import {
  COLORS,
  FOLDER_ICON,
  MAIN_ICONS,
  MORE_ICONS,
  colorLabel,
  displayName,
  iconLabel,
  safeColor,
  type Folder,
} from './models';
import { createFolder, StorageError, updateFolder } from './storage';
import { t } from './strings';
import { ACCENT_FILL, CONTROL_HEIGHT, FONT_STACK, ICON, RADIUS_CONTROL, ROW_HEIGHT, SPACE } from './tokens';
import type { PickerTheme } from './folderPicker';

export interface FolderCreateMenu {
  el: HTMLElement;
  /** 開く前の下書き (作成の初期値 / 編集対象の値) に戻す */
  reset: () => void;
  focus: () => void;
}

/** 同名 (前後の空白と大文字小文字を無視) のフォルダがあるか */
export const hasSameName = (folders: Folder[], name: string): boolean => {
  const n = name.trim().toLocaleLowerCase();
  return n !== '' && folders.some((f) => displayName(f).trim().toLocaleLowerCase() === n);
};

export function createFolderMenu(opts: {
  writer?: { createFolder: typeof createFolder; updateFolder: typeof updateFolder } | null;
  theme: PickerTheme;
  /** 同名の判定に使う、いまあるフォルダ */
  existing: () => Folder[];
  /** false なら作成済みのフォルダを保持し、次の送信でこの処理だけを再試行する */
  onCreated?: (folder: Folder) => void | boolean | Promise<void | boolean>;
  /** 渡すと編集。existing はこのフォルダ自身を除く */
  folder?: Folder;
  head?: boolean;
  preview?: boolean;
  onSaved?: () => void | Promise<void>;
  onDelete?: () => void;
  /** 管理画面の作成も保存中は全操作を無効にする。既存の作成呼び出しは従来どおり */
  lockWhileSaving?: boolean;
  /** x.com の高さ制限内で、入力部分だけをスクロールする */
  bounded?: boolean;
  /** 「キャンセル」と「← 戻る」 */
  onClose: () => void;
}): FolderCreateMenu {
  const th = opts.theme;
  const editing = opts.folder;
  const lockWhileSaving = !!editing || !!opts.lockWhileSaving;
  const el = document.createElement('form');
  el.setAttribute('aria-label', t(editing ? 'folderMore' : 'createFolder'));
  el.noValidate = true;
  el.style.cssText = `box-sizing:border-box;margin:0;display:grid;gap:${SPACE[3]}px;min-width:0;font:14px/1.5 ${FONT_STACK}`;

  let icon: string = FOLDER_ICON;
  let color: string | undefined;

  // x.com 側の CSS (button / i の余白・基準線・フォントなど) に引きずられないよう、部品ごとに明示する (v19)
  const RESET = `
    box-sizing:border-box;
    margin:0;
    line-height:1.5;
    font:14px/1.5 ${FONT_STACK};
    -webkit-appearance:none;
    appearance:none
  `;
  const btnCss = `
    ${RESET};
    min-height:${CONTROL_HEIGHT}px;
    padding:${SPACE[1]}px ${SPACE[3]}px;
    border-radius:${RADIUS_CONTROL}px;
    cursor:pointer;
    border:1px solid ${th.border};
    background:transparent;
    color:${th.fg}
  `;
  const mk = (text: string, type: 'button' | 'submit' = 'button') => {
    const b = document.createElement('button');
    b.type = type;
    b.textContent = text;
    b.style.cssText = btnCss;
    return b;
  };

  const head = document.createElement('div');
  head.style.cssText = `${RESET};display:flex;gap:${SPACE[2]}px;align-items:center`;
  const back = mk(`← ${t('back')}`);
  back.style.cssText = btnCss + `;border:0;padding:${SPACE[1]}px ${SPACE[2]}px`;
  const title = document.createElement('strong');
  title.textContent = t(editing ? 'folderMore' : 'createFolder');
  title.style.cssText = `${RESET};flex:1;min-width:0;font-weight:500`;
  head.append(back, title);

  const input = document.createElement('input');
  input.placeholder = t('newFolderPlaceholder');
  input.setAttribute('aria-label', t('name'));
  input.autocomplete = 'off';
  input.style.cssText = `
    ${RESET};
    min-width:0;
    width:100%;
    background:${th.hover};
    color:${th.fg};
    border:1px solid ${th.border};
    border-radius:${RADIUS_CONTROL}px;
    padding:${SPACE[1]}px ${SPACE[3]}px;
    min-height:${ROW_HEIGHT}px
  `;

  /** ラベルは、並べる列の上に置く (列の左に置くと、幅が足りずに折り返す) */
  const group = (label: string) => {
    const g = document.createElement('div');
    g.style.cssText = `${RESET};display:grid;gap:${SPACE[2]}px;min-width:0`;
    const l = document.createElement('div');
    l.textContent = label;
    l.style.cssText = `${RESET};font-size:12px;font-weight:500;opacity:.75`;
    g.append(l);
    return g;
  };
  const mark = (b: HTMLElement, on: boolean) => {
    b.setAttribute('aria-pressed', String(on));
  };

  // 先頭 8 個 + その他を 9 等分した 1 行。追加 36 個も同じ幅の 9 列。
  const iconGroup = group(t('icon'));
  const iconGrid = document.createElement('div');
  iconGrid.dataset.mainIcons = '';
  const gridCss = `${RESET};display:grid;grid-template-columns:repeat(9,1fr);gap:${SPACE[1]}px;width:100%;min-width:0`;
  iconGrid.style.cssText = gridCss;
  const moreGrid = document.createElement('div');
  moreGrid.dataset.moreIcons = '';
  moreGrid.style.cssText = gridCss;
  let expanded = false;
  const iconBtns = new Map<string, HTMLButtonElement>();
  const iconButton = () => {
    const b = document.createElement('button');
    b.type = 'button';
    b.style.cssText = `
      ${RESET};
      display:grid;
      place-items:center;
      aspect-ratio:1;
      width:100%;
      min-width:0;
      min-height:0;
      padding:0;
      border-radius:${RADIUS_CONTROL}px;
      cursor:pointer;
      border:1px solid transparent;
      background:transparent;
      color:${th.fg}
    `;
    const ic = document.createElement('i');
    ic.style.cssText = `
      display:block;
      box-sizing:border-box;
      margin:0;
      padding:0;
      width:${ICON}px;
      height:${ICON}px;
      font-size:${ICON}px;
      line-height:1;
      font-style:normal;
      position:static;
      vertical-align:baseline
    `;
    b.append(ic);
    return b;
  };
  const more = iconButton();
  more.dataset.iconMore = '';
  more.style.borderStyle = 'dashed';
  more.addEventListener('click', () => { expanded = !expanded; paint(); });
  for (const i of [...MAIN_ICONS, ...MORE_ICONS]) {
    const b = iconButton();
    b.setAttribute('aria-label', iconLabel(i));
    b.dataset.icon = i;
    b.firstElementChild!.className = `ti ${i}`;
    const extra = !(MAIN_ICONS as readonly string[]).includes(i);
    b.addEventListener('click', () => {
      icon = i;
      if (extra) { expanded = false; more.focus(); }
      paint();
    });
    iconBtns.set(i, b);
    (extra ? moreGrid : iconGrid).append(b);
  }
  iconGrid.append(more);
  iconGroup.append(iconGrid, moreGrid);

  // 色 (色なし + 8 色の 9 個): 幅を 9 等分した 1 行。丸の大きさは、幅に合わせて 20〜24px
  const colorGroup = group(t('color'));
  const colorGrid = document.createElement('div');
  colorGrid.style.cssText = `
    ${RESET};
    display:grid;
    grid-template-columns:repeat(9,1fr);
    gap:${SPACE[2]}px;
    width:100%;
    align-items:center;
    justify-items:center
  `;
  const swatches = new Map<string | undefined, HTMLButtonElement>();
  for (const c of [undefined, ...COLORS]) {
    const b = document.createElement('button');
    b.type = 'button';
    b.setAttribute('aria-label', c ? colorLabel(c) : t('colorNone'));
    b.dataset.color = c ?? '';
    if (c === undefined) b.title = t('colorNone');
    // 色なし: 斜線の入った枠 (manager の編集パネルの「色なし」と同じ見た目)
    b.style.cssText = `
      ${RESET};
      display:block;
      width:clamp(20px,100%,24px);
      aspect-ratio:1;
      min-height:0;
      padding:0;
      border-radius:50%;
      cursor:pointer;
      border:1px solid ${th.border};
      background:${c ?? `linear-gradient(135deg,transparent 45%,${th.fg} 46%,${th.fg} 54%,transparent 55%)`}
    `;
    b.addEventListener('click', () => {
      color = c;
      paint();
    });
    swatches.set(c, b);
    colorGrid.append(b);
  }
  colorGroup.append(colorGrid);

  // 名前・アイコン・色を決めたあとの見え方 (1 行)。名前が空のときは薄くして「フォルダ名」を出す
  const preview = document.createElement('div');
  preview.setAttribute('aria-hidden', 'true');
  preview.style.cssText = `
    ${RESET};
    display:flex;
    gap:${SPACE[2]}px;
    align-items:center;
    min-height:${CONTROL_HEIGHT}px;
    padding:${SPACE[1]}px ${SPACE[2]}px;
    border-radius:${RADIUS_CONTROL}px;
    background:${th.hover}
  `;
  const prevIcon = document.createElement('i');
  const prevName = document.createElement('span');
  prevName.style.cssText = `${RESET};flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap`;
  preview.append(prevIcon, prevName);

  const error = document.createElement('div');
  error.setAttribute('role', 'alert');
  error.style.cssText = `${RESET};display:none;color:#f4212e;font-size:13px;overflow-wrap:anywhere`;

  const actions = document.createElement('div');
  actions.dataset.folderActions = '';
  actions.style.cssText = `${RESET};display:flex;gap:${SPACE[2]}px;justify-content:flex-end;flex-wrap:nowrap`;
  const del = opts.onDelete ? mk(t('delete')) : undefined;
  if (del) {
    del.style.marginRight = 'auto';
    del.style.color = '#f4212e';
    const trash = document.createElement('i');
    trash.className = 'ti ti-trash';
    trash.setAttribute('aria-hidden', 'true');
    trash.style.cssText = 'display:inline-block;margin:0;padding:0;line-height:1;font-style:normal';
    del.prepend(trash, ' ');
    actions.append(del);
  }
  const cancel = mk(t('cancel'));
  const create = mk(t(editing ? 'save' : 'create'), 'submit');
  create.style.cssText = `
    ${RESET};
    min-height:${CONTROL_HEIGHT}px;
    padding:${SPACE[1]}px ${SPACE[3]}px;
    border-radius:${RADIUS_CONTROL}px;
    cursor:pointer;
    border:0;
    background:${ACCENT_FILL};
    color:#fff
  `;
  actions.append(cancel, create);

  const paint = () => {
    const extra = !(MAIN_ICONS as readonly string[]).includes(icon);
    const label = extra ? `${t('iconMore')}: ${iconLabel(icon)}` : t('iconMore');
    more.setAttribute('aria-label', label);
    more.title = label;
    mark(more, extra);
    more.setAttribute('aria-expanded', String(expanded));
    more.firstElementChild!.className = `ti ${extra ? icon : 'ti-dots'}`;
    more.style.borderColor = extra ? th.accent : th.border;
    more.style.background = extra ? th.hover : 'transparent';
    more.style.boxShadow = extra ? `0 0 0 1px ${th.accent} inset` : 'none';
    moreGrid.hidden = !expanded;
    moreGrid.style.display = expanded ? 'grid' : 'none';
    iconBtns.forEach((b, i) => {
      const on = i === icon;
      mark(b, on);
      // 選択中: アクセント色の枠 + 薄い背景
      b.style.borderColor = on ? th.accent : 'transparent';
      b.style.background = on ? th.hover : 'transparent';
      b.style.boxShadow = on ? `0 0 0 1px ${th.accent} inset` : 'none';
    });
    swatches.forEach((b, c) => {
      const on = c === color;
      mark(b, on);
      // 選択中は box-shadow で輪を描き、outline はキーボードのフォーカス表示に残す
      b.style.boxShadow = on ? `0 0 0 2px ${th.accent}` : 'none';
    });
    const name = input.value.trim();
    prevIcon.className = `ti ${icon}`;
    prevIcon.style.cssText = `
      display:block;
      position:static;
      margin:0;
      padding:0;
      width:${ICON}px;
      height:${ICON}px;
      font-size:${ICON}px;
      line-height:1;
      font-style:normal
    `;
    prevIcon.style.color = safeColor(color) ?? th.fg;
    prevName.textContent = name || t('newFolderPlaceholder');
    prevName.style.opacity = name ? '1' : '.5';
    const empty = input.value.trim() === '';
    create.disabled = empty || (lockWhileSaving && busy);
    create.style.opacity = empty ? '.5' : '1';
    create.style.cursor = empty ? 'not-allowed' : 'pointer';
  };
  const showError = (msg: string) => {
    error.textContent = msg;
    error.style.display = msg ? 'block' : 'none';
  };
  input.addEventListener('input', () => {
    showError('');
    paint();
  });

  let busy = false;
  let pending: Folder | undefined;
  const lock = (on: boolean) => {
    if (!lockWhileSaving) return;
    el.querySelectorAll<HTMLInputElement | HTMLButtonElement>('input,button').forEach(control => { control.disabled = on; });
    if (!on) {
      keepCreated(pending);
      paint();
    }
  };
  const keepCreated = (folder?: Folder) => {
    pending = folder;
    // 作成後の再試行で、表示中の下書きと作成済みフォルダの値がずれないようにする。
    input.readOnly = !!folder;
    more.disabled = !!folder;
    iconBtns.forEach(b => { b.disabled = !!folder; });
    swatches.forEach(b => { b.disabled = !!folder; });
  };
  el.addEventListener('submit', async (e) => {
    e.preventDefault();
    if (busy) return;
    if (input.value.trim() === '') {
      if (lockWhileSaving) showError(t('errEmptyName'));
      return;
    }
    if (!pending && hasSameName(opts.existing(), input.value)) return showError(t('errDuplicateFolder'));
    busy = true;
    lock(true);
    showError('');
    try {
      if (editing) {
        const patch: Parameters<typeof updateFolder>[1] = {};
        const name = input.value.trim();
        if (name !== editing.name) patch.name = name;
        if (icon !== editing.icon) patch.icon = icon;
        if (color !== editing.color) patch.color = color ?? null;
        if (Object.keys(patch).length) await (opts.writer?.updateFolder ?? updateFolder)(editing.id, patch);
        await opts.onSaved?.();
      } else {
        const folder = pending ?? await (opts.writer?.createFolder ?? createFolder)({ name: input.value, icon, color });
        keepCreated(await opts.onCreated?.(folder) === false ? folder : undefined);
      }
    } catch (err) {
      showError(err instanceof StorageError ? err.message : t('errorStorage'));
    } finally {
      busy = false;
      lock(false);
    }
  });
  if (lockWhileSaving) input.addEventListener('keydown', e => {
    if (e.key === 'Enter') { e.preventDefault(); if (!busy) el.dispatchEvent(new Event('submit', { cancelable: true })); }
  });
  const close = () => { if (!lockWhileSaving || !busy) opts.onClose(); };
  back.addEventListener('click', close);
  cancel.addEventListener('click', close);
  del?.addEventListener('click', () => { if (!busy) opts.onDelete?.(); });

  if (opts.head !== false) el.append(head);
  el.append(input);
  el.append(iconGroup, colorGroup);
  if (opts.preview !== false) el.append(preview);
  el.append(error, actions);
  if (opts.bounded) {
    const fields = document.createElement('div');
    fields.dataset.folderFields = '';
    fields.style.cssText = `display:grid;gap:${SPACE[3]}px;min-height:0;overflow-y:auto;overscroll-behavior:contain`;
    fields.append(...Array.from(el.children).filter(child => child !== actions));
    actions.style.flexShrink = '0';
    el.prepend(fields);
    el.style.cssText += ';display:flex;flex-direction:column;flex:1 1 auto;min-height:0';
  }
  const reset = () => {
    keepCreated();
    expanded = false;
    input.value = editing ? displayName(editing) : '';
    icon = editing?.icon ?? FOLDER_ICON;
    color = editing?.color;
    showError('');
    paint();
  };
  reset();
  return { el, reset, focus: () => input.focus() };
}
