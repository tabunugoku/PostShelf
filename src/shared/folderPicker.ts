/**
 * チェックボックス式のフォルダ選択 (フォルダ行 = アイコン(色つき) + 名前 + チェックボックス、一覧の下に「フォルダを追加」ボタン)。
 * ボタンを押すと、同じ場所に「フォルダを作成」のメニューが開く (一覧は隠れる。名前・アイコン・色を決めて「作成」)。
 * x.com のポップオーバーと manager の「フォルダを変更」で共通に使う。
 * 配色は theme で受け取る (x.com では X のテーマ、manager では CSS 変数の文字列を渡す)。
 */
import { ALL_FOLDER_ID, INBOX_ID, safeColor, displayName, type Folder } from './models';
import { t } from './strings';
import { createFolderMenu } from './folderCreateMenu';
import { foldText } from './fold';
import { ancestors, flattenFolders, leafMemberFolders, withAncestors, withoutDescendants } from './folderTree';
import { getCollapsedFolders, setCollapsedFolders } from './storage';
import { ACCENT_FILL, CHECK_MASK, CONTROL_HEIGHT, FONT_STACK, ICON, ICON_SMALL, MINUS_MASK, RADIUS_CONTROL, SPACE } from './tokens';

export interface PickerTheme {
  fg: string;
  border: string;
  hover: string;
  accent: string;
}

/** 絞り込み欄を出すフォルダ数 (「未分類」を除く) の下限 */
export const FILTER_MIN_FOLDERS = 8;
/** 「最近使った」を出すフォルダ数 (「未分類」を除く) の下限 */
export const RECENT_MIN_FOLDERS = 6;

export interface FolderPicker {
  el: HTMLElement;
  /** 高さ制限ありのとき、呼び出し元の下部に置く追加ボタン */
  addButton?: HTMLButtonElement;
  /** selected を外から書き換えたあと、チェックの表示を合わせる */
  sync: () => void;
  /** 絞り込み欄があればフォーカスを当てる (あれば true) */
  focusFilter: () => boolean;
  setFolders: (folders: Folder[]) => void;
}

/** 「未分類」の行 (保存されていなくても、一覧の先頭に出す仮想の行) */
export const inboxOf = (list: Folder[]): Folder => {
  const stored = list.find((f) => f.id === INBOX_ID);
  return { id: INBOX_ID, name: stored?.name ?? '', icon: 'ti-inbox', order: -1, color: stored?.color };
};

/**
 * 下部の操作に使う、アイコン + 文の同じ形のボタン (「フォルダを追加」「サイドパネルで開く」「PostShelf から外す」)。
 * x.com の CSS に引きずられないよう、余白とフォントを明示する。tone: 'sub' は控えめな色、'danger' は赤い文字。
 */
export function flatButton(th: PickerTheme, text: string, icon: string, tone: 'normal' | 'sub' | 'danger' = 'normal'): HTMLButtonElement {
  const b = document.createElement('button');
  b.type = 'button';
  const color = tone === 'danger' ? '#f4212e' : th.fg;
  b.style.cssText = `
    box-sizing:border-box;
    margin:0;
    display:flex;
    gap:${SPACE[2]}px;
    align-items:center;
    width:100%;
    min-height:${CONTROL_HEIGHT}px;
    padding:${SPACE[1]}px ${SPACE[2]}px;
    background:transparent;
    color:${color};
    border:0;
    border-radius:${RADIUS_CONTROL}px;
    cursor:pointer;
    font:14px/1.5 ${FONT_STACK};
    font-weight:500;
    line-height:1.5;
    text-align:left;
    opacity:${tone === 'sub' ? '.8' : '1'};
    transition:background-color 120ms cubic-bezier(.2,0,0,1)
  `;
  const ic = document.createElement('i');
  ic.className = `ti ${icon}`;
  ic.style.cssText = `
    display:block;
    position:static;
    margin:0;
    padding:0;
    width:${ICON_SMALL}px;
    height:${ICON_SMALL}px;
    font-size:${ICON_SMALL}px;
    line-height:1;
    font-style:normal;
    opacity:.85;
    flex:none
  `;
  b.append(ic, document.createTextNode(text));
  b.addEventListener('mouseenter', () => (b.style.background = th.hover));
  b.addEventListener('mouseleave', () => (b.style.background = 'transparent'));
  return b;
}

/** アイコンだけのボタン (32px 角)。名前は aria-label と title に入れる */
export function iconButton(th: PickerTheme, label: string, icon: string, tone: 'normal' | 'danger' = 'normal'): HTMLButtonElement {
  const b = document.createElement('button');
  b.type = 'button';
  b.setAttribute('aria-label', label);
  b.title = label;
  const color = tone === 'danger' ? '#f4212e' : th.fg;
  b.style.cssText = `
    box-sizing:border-box;
    margin:0;
    display:flex;
    align-items:center;
    justify-content:center;
    flex:none;
    width:${CONTROL_HEIGHT}px;
    height:${CONTROL_HEIGHT}px;
    padding:0;
    background:transparent;
    color:${color};
    border:0;
    border-radius:${RADIUS_CONTROL}px;
    cursor:pointer;
    font:14px/1.5 ${FONT_STACK};
    opacity:.82;
    transition:background-color 120ms cubic-bezier(.2,0,0,1),opacity 120ms cubic-bezier(.2,0,0,1)
  `;
  const ic = document.createElement('i');
  ic.className = `ti ${icon}`;
  ic.setAttribute('aria-hidden', 'true');
  ic.style.cssText = `
    display:block;
    position:static;
    margin:0;
    padding:0;
    width:${ICON}px;
    height:${ICON}px;
    font-size:${ICON}px;
    line-height:1;
    font-style:normal;
    flex:none
  `;
  b.append(ic);
  b.addEventListener('mouseenter', () => {
    b.style.background = th.hover;
    b.style.opacity = '1';
  });
  b.addEventListener('mouseleave', () => {
    b.style.background = 'transparent';
    b.style.opacity = '.82';
  });
  return b;
}

/** 区切り線 */
export function divider(th: PickerTheme): HTMLElement {
  const d = document.createElement('div');
  d.style.cssText = `box-sizing:border-box;height:0;margin:6px 0;border:0;border-top:1px solid ${th.border};opacity:.5`;
  return d;
}

export function createFolderPicker(opts: {
  disableCreate?: boolean;
  writer?: Parameters<typeof createFolderMenu>[0]['writer'];
  folders: Folder[];
  selected: Set<string>;
  /** 一括選択用。一部のポストだけが入っている行 (省略時は従来の二状態) */
  partial?: Set<string>;
  /** 一括選択用。集合の置換ではなく、押した行だけを変更する */
  onToggle?: (folderId: string, on: boolean) => void | Promise<void>;
  theme: PickerTheme;
  /** チェックの変化 (新規作成フォルダの自動選択を含む) のたびに呼ばれる */
  /** source は新規作成からの選択だけ 'created'。チェック操作では省略する。 */
  /** delta は画面で直接操作された追加・解除 ID (親フォルダの自動補完は含めない)。保存側で最新ツリーの祖先を補う。 */
  /** 作成時に false を返すと、作成済みフォルダへの割り当てだけを再試行できる。 */
  onChange: (
    selected: Set<string>,
    source?: 'created',
    delta?: { added: string[]; removed: string[] },
  ) => void | boolean | Promise<void | boolean>;
  /**
   * x.com のポップオーバー用の追加機能 (v28): 保存状態の見出し、絞り込み欄 (8 つ以上)、「最近使った」(6 つ以上)。
   * 渡さなければ有効にしない (manager の「フォルダを変更」は見た目を変えない)。recentIds は新しい順。存在しないフォルダは飛ばす
   */
  extras?: { recentIds: string[] };
  /** 一括操作用。保存状態と最近使った段を出さず、絞り込みと一覧の高さ制限だけを使う */
  bounded?: boolean;
}): FolderPicker {
  const { selected, theme: th, onChange } = opts;
  const el = document.createElement('div');

  // 先頭に常に「未分類」の行を出す (フォルダが 1 つもなくても、チェックを入れるだけで保存できる)。
  // 「未分類」は他のフォルダと同時には選べない。最後のチェックを外したときは「未分類」に戻る (保存の解除ではない)。
  const boxes = new Map<string, HTMLInputElement>();
  /** 行ごとの見た目の更新 (チェックの塗り / 選択中の行の薄い背景 / 印の data-checked) */
  const paints = new Map<string, () => void>();
  const sync = () => {
    if (selected.size) {
      const ids = withAncestors([...selected], folders);
      selected.clear();
      ids.forEach((id) => selected.add(id));
    }
    if (opts.partial) {
      for (const id of [...opts.partial]) {
        for (const f of ancestors(folders, id)) {
          if (!selected.has(f.id)) opts.partial.add(f.id);
        }
      }
      selected.forEach((id) => opts.partial?.delete(id));
    }
    boxes.forEach((cb, id) => {
      cb.checked = selected.has(id);
      cb.indeterminate = opts.partial?.has(id) ?? false;
      if (opts.partial) cb.setAttribute('aria-checked', cb.indeterminate ? 'mixed' : String(cb.checked));
    });
    paints.forEach((p) => p());
    paintStatus();
  };
  const normalize = (changed: string, on: boolean) => {
    if (on && changed === INBOX_ID) selected.clear();
    if (on) {
      withAncestors([changed], folders).forEach((id) => selected.add(id));
    } else {
      const ids = withoutDescendants([...selected], [changed], folders);
      selected.clear();
      ids.forEach((id) => selected.add(id));
    }
    if (on && changed !== INBOX_ID) selected.delete(INBOX_ID);
    if (selected.size === 0) selected.add(INBOX_ID);
    sync();
  };

  const folders = [...opts.folders];
  const extras = opts.extras;
  const bounded = !!extras || !!opts.bounded;
  if (bounded) el.style.cssText = 'display:flex;flex-direction:column;flex:1 1 auto;min-height:0';
  el.style.font = `14px/1.5 ${FONT_STACK}`;
  const userFolderCount = () => folders.filter((f) => f.id !== INBOX_ID).length;
  let query = '';
  let collapsed = new Set<string>();
  void getCollapsedFolders()
    .then((ids) => {
      collapsed = new Set(ids);
      render();
    })
    .catch(() => {});

  // 見出し (保存状態) と絞り込み欄。一覧の再描画で消えないよう、一覧とは別の要素に置く
  const headEl = document.createElement('div');
  if (bounded) {
    headEl.dataset.pickerHeader = '';
    headEl.style.flexShrink = '0';
  }
  const statusColor = th.fg === '#0f1419' || th.fg === '#000' ? ACCENT_FILL : th.accent;
  const statusEl = document.createElement('div');
  statusEl.style.cssText = `
    box-sizing:border-box;
    padding:0 ${SPACE[2]}px ${SPACE[2]}px;
    font-size:12px;
    font-weight:500;
    white-space:nowrap;
    color:${statusColor}
  `;
  const filterEl = document.createElement('input');
  const paintStatus = () => {
    if (!extras) return;
    const ids = [...selected];
    // 件数は、祖先を除いたいちばん下のフォルダだけ (チェックの印は祖先にも付く)
    const n = leafMemberFolders(folders, ids.filter((id) => id !== INBOX_ID)).length;
    statusEl.textContent = ids.length === 0 ? '' : n === 0 ? `✓ ${t('savedInInbox')}` : `✓ ${t('savedInFolders', n)}`;
    statusEl.style.display = ids.length === 0 ? 'none' : 'block';
  };
  if (bounded) {
    filterEl.type = 'text';
    filterEl.placeholder = t('folderFilter');
    filterEl.setAttribute('aria-label', t('folderFilter'));
    const restShadow = 'inset 0 0 0 1px rgba(128,128,128,.22)';
    const focusShadow = `inset 0 0 0 1.5px ${th.accent}, 0 0 0 3px rgba(29,155,240,.18)`;
    filterEl.style.cssText = `
      box-sizing:border-box;
      display:block;
      width:100%;
      margin:0 0 ${SPACE[2]}px;
      padding:0 14px;
      font:14px/1.5 ${FONT_STACK};
      color:${th.fg};
      background:${th.hover};
      border:0;
      border-radius:999px;
      min-height:36px;
      box-shadow:${restShadow};
      outline:none;
      transition:box-shadow 120ms cubic-bezier(.2,0,0,1),background-color 120ms cubic-bezier(.2,0,0,1)
    `;
    filterEl.addEventListener('focus', () => {
      filterEl.style.boxShadow = focusShadow;
      filterEl.style.background = 'transparent';
    });
    filterEl.addEventListener('blur', () => {
      filterEl.style.boxShadow = restShadow;
      filterEl.style.background = th.hover;
    });
    filterEl.addEventListener('input', () => {
      query = foldText(filterEl.value.trim());
      render();
    });
    if (extras) headEl.append(statusEl);
    headEl.append(filterEl);
  }
  const showFilter = () => bounded && userFolderCount() >= FILTER_MIN_FOLDERS;
  const listEl = document.createElement('div');
  if (bounded) {
    listEl.dataset.pickerList = '';
    listEl.style.cssText = 'display:flex;flex-direction:column;gap:2px;min-height:0;overflow-y:auto;overscroll-behavior:contain;padding-right:2px';
    if (opts.bounded) listEl.style.minHeight = '32px';
  }
  el.append(headEl, listEl);

  // ↑↓ で行を移動 (絞り込み欄から ↓ で最初の行へ)。Space の切り替えはチェックボックスの既存の動作
  el.addEventListener('keydown', (e) => {
    if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return;
    const target = e.target as HTMLElement;
    const rows = [...listEl.querySelectorAll<HTMLInputElement>('input[type=checkbox]')];
    const i = rows.indexOf(target as HTMLInputElement);
    if (target !== filterEl && i < 0) return;
    e.preventDefault();
    if (target === filterEl) return void (e.key === 'ArrowDown' && rows[0]?.focus());
    if (e.key === 'ArrowDown') rows[Math.min(i + 1, rows.length - 1)].focus();
    else if (i > 0) rows[i - 1].focus();
    else if (showFilter()) filterEl.focus();
  });

  const menu = createFolderMenu({
    writer: opts.writer,
    theme: th,
    bounded,
    existing: () => [inboxOf(folders), ...folders], // 「未分類」(まだ保存されていないときの仮想の行) も同名の判定に含める
    onCreated: async (f) => {
      // 作ったフォルダを、このポストの保存先として選んで一覧に戻る (「未分類」との排他は normalize)
      if (!folders.some(folder => folder.id === f.id)) folders.push(f);
      if (opts.onToggle) await opts.onToggle(f.id, true);
      else {
        normalize(f.id, true);
        // 作ったフォルダを最後に入れ直す (呼び出し側が、最後の項目を新しく作ったものとして扱うため)
        selected.delete(f.id);
        selected.add(f.id);
        if (await onChange(selected, 'created', { added: [f.id], removed: [] }) === false) return false;
      }
      closeMenu();
    },
    onClose: () => closeMenu(),
  });
  menu.el.hidden = true;
  menu.el.style.display = 'none';
  // Escape: メニューが開いているときは、メニューだけを閉じる (ポップオーバーや呼び出し元のダイアログは閉じない)
  el.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && !menu.el.hidden) {
      e.stopPropagation();
      closeMenu();
    }
  });
  const openMenu = () => {
    menu.reset();
    headEl.style.display = 'none';
    listEl.style.display = 'none';
    menu.el.hidden = false;
    menu.el.style.display = bounded ? 'flex' : 'grid';
    if (bounded) addBtn.style.display = 'none';
    menu.focus();
  };
  const closeMenu = () => {
    menu.el.hidden = true;
    menu.el.style.display = 'none';
    headEl.style.display = '';
    listEl.style.display = '';
    if (bounded) addBtn.style.display = 'flex';
    render();
    addBtn.focus();
  };

  // 「フォルダを追加」: 一覧の下の区切り線のあと、他の下部の操作と同じ形のボタン
  const addBtn = flatButton(th, t('addFolder'), 'ti-folder-plus');
  addBtn.disabled = !!opts.disableCreate;
  addBtn.addEventListener('click', openMenu);

  const render = () => {
    listEl.replaceChildren();
    boxes.clear();
    paints.clear();
    filterEl.style.display = showFilter() ? 'block' : 'none';
    const inbox = inboxOf(folders);
    const users = folders.filter((f) => f.id !== INBOX_ID && f.id !== ALL_FOLDER_ID);
    const heading = (text: string) => {
      const h = document.createElement('div');
      h.textContent = text;
      h.style.cssText = `
        box-sizing:border-box;
        padding:${SPACE[2]}px ${SPACE[2]}px 4px;
        font-size:12px;
        font-weight:500;
        opacity:.62;
        white-space:nowrap;
        color:${th.fg}
      `;
      listEl.append(h);
    };
    if (query) {
      // 絞り込み中は、「未分類」も対象にする (見出しは出さない)
      const hits=[inbox,...users].filter(f=>foldText(displayName(f)).includes(query));
      const ids=new Set(hits.flatMap(f=>[f.id,...ancestors(users,f.id).map(p=>p.id)]));
      if(ids.has(INBOX_ID))addRow(inbox);
      for(const r of flattenFolders(users.filter(f=>ids.has(f.id))))addRow(r.folder,r.depth,r.hasChildren);
    } else {
      addRow(inbox); // 「未分類」は、見出しの上の先頭に固定する (見出しと件数の対象にしない)
      const recent =
        extras && userFolderCount() >= RECENT_MIN_FOLDERS
          ? extras.recentIds
              .map((id) => users.find((f) => f.id === id))
              .filter((f): f is Folder => !!f)
              .slice(0, 3)
          : [];
      if (recent.length) {
        heading(t('folderRecent'));
        for (const f of recent) addRow(f,1,false,true);
        heading(t('folderAll', userFolderCount()));
        // 「最近使った」にある 1 段目の子なしフォルダは、上で出したので、ここでは省く
        for (const r of flattenFolders(users, collapsed)) {
          if (!recent.includes(r.folder) || r.hasChildren || r.folder.parentId) addRow(r.folder, r.depth, r.hasChildren);
        }
      } else {
        for (const r of flattenFolders(users, collapsed)) addRow(r.folder, r.depth, r.hasChildren);
      }
    }
    if (!bounded) listEl.append(divider(th), addBtn);
  };
  const addRow = (f: Folder, depth = 1, hasChildren = false, recent = false) => {
    const row = document.createElement('div');
    row.dataset.pickerFolder = f.id;
    row.dataset.depth = String(depth);
    row.style.cssText = 'display:flex;align-items:center;min-width:0;padding-left:' + (depth - 1) * 16 + 'px';
    const label = document.createElement('label');
    label.style.cssText = `
      box-sizing:border-box;
      margin:0;
      display:flex;
      gap:${SPACE[2]}px;
      align-items:center;
      min-height:${CONTROL_HEIGHT}px;
      padding:${SPACE[1]}px ${SPACE[2]}px;
      border-radius:${RADIUS_CONTROL}px;
      cursor:pointer;
      font:14px/1.5 ${FONT_STACK};
      transition:background-color 120ms cubic-bezier(.2,0,0,1)
    `;
    let hovered = false;
    let focused = false;
    const ico = document.createElement('i');
    ico.className = `ti ${f.icon}`;
    ico.style.cssText = `display:block;position:static;margin:0;padding:0;font-size:${ICON}px;line-height:1;font-style:normal`;
    ico.style.color = safeColor(f.color) ?? th.fg;
    // 自前のチェック (角の丸い四角。選択中はアクセント色で塗り、白いチェック)。実際の入力は input type=checkbox のまま
    // (キーボードとスクリーンリーダーの操作はそのまま)。appearance:none で見た目だけを変える
    const box = document.createElement('span');
    box.style.cssText = `
      box-sizing:border-box;
      position:relative;
      display:block;
      width:${ICON}px;
      height:${ICON}px;
      flex:none;
      margin:0;
      padding:0
    `;
    const cb = document.createElement('input');
    cb.type = 'checkbox';
    cb.checked = selected.has(f.id);
    cb.style.cssText = `
      box-sizing:border-box;
      -webkit-appearance:none;
      appearance:none;
      position:absolute;
      inset:0;
      width:100%;
      height:100%;
      margin:0;
      padding:0;
      border-radius:6px;
      cursor:pointer;
      color:${th.fg};
      transition:background-color 120ms cubic-bezier(.2,0,0,1),border-color 120ms cubic-bezier(.2,0,0,1),opacity 120ms cubic-bezier(.2,0,0,1)
    `;
    const tick = document.createElement('i');
    tick.className = 'ti ti-check';
    tick.setAttribute('aria-hidden', 'true');
    tick.style.cssText = `
      position:absolute;
      inset:1px;
      display:none;
      margin:0;
      padding:0;
      font-size:0;
      line-height:1;
      background:#fff;
      mask:${CHECK_MASK};
      pointer-events:none
    `;
    box.append(cb, tick);
    const name = document.createElement('span');
    name.textContent = displayName(f);
    name.style.cssText = 'flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap';
    const paintRow = () => {
      const on = selected.has(f.id);
      const mixed = opts.partial?.has(f.id) ?? false;
      cb.checked = on;
      cb.indeterminate = mixed;
      if (opts.partial) cb.setAttribute('aria-checked', mixed ? 'mixed' : String(on));
      label.setAttribute('data-checked', mixed ? 'mixed' : String(on));
      cb.style.border = `1.5px solid ${on || mixed ? th.accent : th.fg}`;
      cb.style.opacity = on || mixed || focused ? '1' : hovered ? '.55' : '.32';
      cb.style.background = on || mixed ? th.accent : 'transparent';
      cb.style.outline = focused ? `2px solid ${th.accent}` : 'none';
      cb.style.outlineOffset = '2px';
      tick.className = mixed ? 'ti ti-minus' : 'ti ti-check';
      tick.style.mask = mixed ? MINUS_MASK : CHECK_MASK;
      tick.style.display = on || mixed ? 'flex' : 'none';
      label.style.background = on || mixed
        ? (hovered ? 'rgba(29,155,240,.2)' : 'rgba(29,155,240,.14)')
        : hovered
          ? th.hover
          : '';
      name.style.fontWeight = on || mixed ? '500' : '';
    };
    label.addEventListener('mouseenter', () => {
      hovered = true;
      paintRow();
    });
    label.addEventListener('mouseleave', () => {
      hovered = false;
      paintRow();
    });
    boxes.set(f.id, cb);
    const previousPaint = paints.get(f.id);
    paints.set(f.id, () => {
      previousPaint?.();
      paintRow();
    });
    cb.addEventListener('change', () => {
      if (opts.onToggle) return void opts.onToggle(f.id, cb.checked);
      const before = new Set(selected);
      normalize(f.id, cb.checked);
      // 追加時は直接チェックした ID だけを渡す (開いたあとに親が変わっていても旧親を明示追加しないため)。
      // 解除時は画面で外した ID 群をそのまま渡す
      const delta = cb.checked
        ? (f.id === INBOX_ID
          ? { added: [INBOX_ID], removed: [...before].filter((id) => id !== INBOX_ID) }
          : { added: [f.id], removed: [] })
        : { added: [], removed: [...before].filter((id) => !selected.has(id)) };
      void onChange(selected, undefined, delta);
    });
    cb.addEventListener('focus', () => {
      focused = true;
      paintRow();
    });
    cb.addEventListener('blur', () => {
      focused = false;
      paintRow();
    });
    label.append(ico, name, box);
    label.style.flex = '1';
    label.style.minWidth = '0';
    if (hasChildren) {
      // 開閉の矢印。選択とは別のボタン。押したあとも、同じ行の矢印にフォーカスを戻す
      const closed = collapsed.has(f.id);
      const arrow = document.createElement('button');
      arrow.type = 'button';
      arrow.dataset.treeToggle = '';
      arrow.setAttribute('aria-label', t(closed ? 'treeExpand' : 'treeCollapse'));
      arrow.setAttribute('aria-expanded', String(!closed));
      arrow.style.cssText = `
        box-sizing:border-box;
        display:grid;
        place-items:center;
        flex:none;
        width:20px;
        height:24px;
        padding:0;
        margin:0;
        border:0;
        border-radius:6px;
        background:transparent;
        color:${th.fg};
        opacity:.65;
        cursor:pointer;
        transition:background-color 120ms cubic-bezier(.2,0,0,1),opacity 120ms cubic-bezier(.2,0,0,1)
      `;
      arrow.addEventListener('mouseenter', () => {
        arrow.style.background = th.hover;
        arrow.style.opacity = '1';
      });
      arrow.addEventListener('mouseleave', () => {
        arrow.style.background = 'transparent';
        arrow.style.opacity = '.65';
      });
      const chevron = document.createElement('i');
      chevron.className = 'ti ' + (closed ? 'ti-chevron-right' : 'ti-chevron-down');
      chevron.style.cssText = 'font-size:14px;line-height:1;margin:0;padding:0';
      arrow.append(chevron);
      arrow.addEventListener('click', () => {
        if (collapsed.has(f.id)) collapsed.delete(f.id);
        else collapsed.add(f.id);
        void setCollapsedFolders([...collapsed]).catch(() => {});
        render();
        // id をセレクタに埋め込まない (引用符などを含む id でも壊れない。jsdom には CSS.escape も無い)
        const rows = [...listEl.querySelectorAll<HTMLElement>('[data-picker-folder]')];
        rows.find((r) => r.dataset.pickerFolder === f.id)?.querySelector<HTMLElement>('[data-tree-toggle]')?.focus();
      });
      row.append(arrow);
    } else if (!recent) {
      // 矢印の無い行も、名前の位置をそろえるために同じ幅を空ける
      const spacer = document.createElement('span');
      spacer.style.cssText = 'width:20px;flex:none';
      row.append(spacer);
    }
    row.append(label);
    listEl.append(row);
    paintRow();
  };
  el.append(menu.el);
  render();
  sync();
  return {
    el,
    addButton: bounded ? addBtn : undefined,
    sync,
    setFolders: next => {
      folders.splice(0, folders.length, ...next);
      render();
      sync();
    },
    focusFilter: () => (showFilter() ? (filterEl.focus(), true) : false),
  };
}
