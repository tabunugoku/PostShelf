import {
  bookmarkButtonGeometry,
  closestFirst,
  isEngagementButton,
  queryAllFirst,
  queryFirst,
  X_SECONDARY_CLASS,
} from '../shared/selectors';
import { isBroken, subscribeHealth } from './health';
import { t } from '../shared/strings';
import { listBookmarks, onDataChanged, listFolders } from '../shared/storage';
import { getSettings, onSettingsChanged, type ButtonMode } from '../shared/settings';
import { tweetIdOf } from './snapshot';
import { ensureIconCss, openPopover, setPopoverMode } from './popover';
import { isOwnNativeClick } from './native';
import { getCurrentAccount, subscribeAccount } from './account';
import { safeColor, type Folder } from '../shared/models';
import { ACCENT, ACCENT_FILL } from '../shared/tokens';
import { watchBody } from './domwatch';
import { ensureContextValid } from './context';
import { leafMemberResolver } from '../shared/folderTree';

const BTN_ATTR = 'data-postshelf-btn';
const BADGE_ATTR = 'data-postshelf-badge';
const TWEET_ATTR = 'data-postshelf-tweet';
const STYLE_ID = 'postshelf-style';
/** X の操作アイコンに合わせたクリック判定 (34px 以上) と、標準ボタンとの余白 (4px 以上) */
const HIT = 34;
const GAP = 4;
const MAX_HIT = 64;
const ICON_MIN = 19;
const ARCHIVE_COLOR = '#9061dc';

let mode: ButtonMode = 'separate';

function ensureStyle(): void {
  if (document.getElementById(STYLE_ID)) return;
  const s = document.createElement('style');
  s.id = STYLE_ID;
  // hover / キーボードフォーカスは X の操作アイコンと同様、アクセント色の薄い透過の丸背景
  s.textContent = `
[${BADGE_ATTR}].ti{height:18px!important;padding:2px!important;font-size:14px!important;border-radius:50%!important}
[${BTN_ATTR}]:hover,[${BTN_ATTR}]:focus-visible{background:rgba(29,155,240,.1)!important;color:${ACCENT}!important}
[${BTN_ATTR}]:focus-visible{outline:2px solid ${ACCENT};outline-offset:0}`;
  document.head.append(s);
}

/** 保存済みポストの表示色: 最初のフォルダ (いちばん下のフォルダ) に色があればその色、なければアクセント色 */
function savedColor(folders: Folder[]): string {
  return safeColor(folders[0]?.color) ?? ACCENT;
}

function makeBadge(): HTMLElement {
  const b = document.createElement('span');
  b.setAttribute(BADGE_ATTR, '');
  b.style.cssText = `position:absolute;right:-2px;top:-2px;min-width:14px;height:14px;padding:0 3px;box-sizing:border-box;border-radius:7px;background:${ACCENT_FILL};color:#fff;font:700 10px/14px system-ui,sans-serif;text-align:center;pointer-events:none;display:none`;
  return b;
}

/**
 * 別ボタンの縦位置と間隔 (v33)。ポストの詳細ページ (x.com/<user>/status/<id>) の操作の行は、タイムラインと構造が違うことが
 * 実機で報告された (ボタンが他のアイコンより上にあり、ブックマークの数字に詰まる)。実機の DOM は未確認の推測:
 * 親が display:flex; align-items:flex-start で、ブックマークの右に数字の span が続く。
 * align-self:center で親の align-items によらず中心をそろえ、右に要素が続くときは右にも同じ間隔を空ける。
 * 親が flex でないときは align-self は効かないので、縦位置は変わらない。タイムラインと詳細ページで同じ規則。
 */
export function placeSeparateButton(bm: HTMLElement, btn: HTMLElement): void {
  btn.style.alignSelf = 'center';
  if (bm.nextElementSibling) btn.style.marginRight = `${GAP}px`;
  bm.insertAdjacentElement('afterend', btn);
}

/** アイコンの周りに広がる hover の丸の、片側の余白 (X の操作アイコンの丸は、アイコンの周りに約 8px ずつ広がる) */
const RING = 8;

/**
 * 隣のブックマークのボタンの大きさに合わせる (v35、v36 で高さ基準、v37 で丸の探し方を変更)。詳細ページでは、ブックマークのボタン (bm) の中に
 * 数字 (「6,837」など) が入り、幅が桁数で変わる。幅は使わない。bm の高さも、余白を含んで丸より大きいので使わない (v36 の実機で約 2 割大きかった)。
 * 丸の直径 = (1) bm の子孫 (svg の祖先だけでなく、svg の兄弟も) で、svg より大きく、幅と高さの差が 2px 以内で、border-radius が大きい
 * (50% か 999px 以上) 要素の直径。複数あれば、svg と同じ親の中にあるもの、svg の祖先、その他の順に、最初のもの。
 * (2) 無ければ svg の高さ + 16px。svg の高さが測れない (0) ときは HIT。下限 HIT = 34px、上限 64px。
 * アイコンは bm の svg の高さに合わせる (下限 19px)。
 * 実機未確認 (推測): X の hover の丸は、svg の祖先ではなく、svg の兄弟 (絶対配置で、負の余白で svg より大きく広がる、border-radius: 9999px の空の要素)
 * であることが多い、という X の操作アイコンの一般的な構造からの想定。違っていたら、selectors.ts の bookmarkButtonGeometry を直す。
 * margin-left は GAP のまま (丸が大きくなっても、詳細ページの数字に重ならないよう、差の半分を減らさない)。
 */
export function sizeSeparateButton(bm: HTMLElement, btn: HTMLElement): void {
  applySeparateButtonSize(btn, bookmarkButtonGeometry(bm));
}

/** 測定済みの寸法を反映する。挿入時も ResizeObserver の通知時も、全件の測定後にまとめて呼ぶ。 */
function applySeparateButtonSize(btn: HTMLElement, geometry: ReturnType<typeof bookmarkButtonGeometry>): void {
  const { iconHeight: sh, circleDiameter, buttonHeight } = geometry;
  const clamp = (v: number) => Math.min(MAX_HIT, Math.max(HIT, Math.round(v)));
  const d = circleDiameter > 0 ? circleDiameter : sh > 0 ? sh + RING * 2 : 0;
  const size = d > 0 ? clamp(d) : HIT;
  const fontSize = sh > 0 ? Math.max(ICON_MIN, Math.round(sh)) : ICON_MIN;
  // 標準ブックマークボタンより背が高いと操作行の flex 容器が縦に広がり、上揃えのアイコン (Grok 等) が上にずれる。
  // 上下に負の余白を当て、クリック判定と丸背景 (size) を保ったまま、行に占める高さを標準ボタンにそろえる。
  const trim = buttonHeight > 0 && size > buttonHeight ? (size - buttonHeight) / 2 : 0;
  // 前回と同じ寸法なら style を書かない (書くたびに再計算を起こさないため)
  const key = `${size}:${fontSize}:${trim}`;
  if (appliedSize.get(btn) === key) return;
  appliedSize.set(btn, key);
  btn.style.width = `${size}px`;
  btn.style.height = `${size}px`;
  btn.style.fontSize = `${fontSize}px`;
  const marginY = trim > 0 ? `${-trim}px` : '0px';
  btn.style.marginTop = marginY;
  btn.style.marginBottom = marginY;
}

/** ボタンごとに最後に反映した寸法 (`幅:文字サイズ`) */
const appliedSize = new WeakMap<HTMLElement, string>();

const sizeButtons = new WeakMap<Element, HTMLElement>();
const sizeBookmarks = new WeakMap<Element, HTMLElement>();
let sizeObserver: ResizeObserver | undefined;

function unwatchSize(bm: Element): void {
  const btn = sizeButtons.get(bm);
  sizeObserver?.unobserve(bm);
  sizeButtons.delete(bm);
  if (btn) sizeBookmarks.delete(btn);
}

/** 共有の ResizeObserver で寸法の変化を監視する。監視対象を強参照する一覧は持たない。 */
function watchSize(bm: HTMLElement, btn: HTMLElement): void {
  if (typeof ResizeObserver === 'undefined') return;
  if (!sizeObserver) {
    sizeObserver = new ResizeObserver((entries) => {
      const measurements: { button: HTMLElement; geometry: ReturnType<typeof bookmarkButtonGeometry> }[] = [];
      for (const { target } of entries) {
        const button = sizeButtons.get(target);
        if (!button) continue;
        if (!target.isConnected || !button.isConnected) unwatchSize(target);
        else measurements.push({ button, geometry: bookmarkButtonGeometry(target as HTMLElement) });
      }
      for (const { button, geometry } of measurements) applySeparateButtonSize(button, geometry);
    });
  }
  if (sizeButtons.has(bm)) unwatchSize(bm);
  sizeButtons.set(bm, btn);
  sizeBookmarks.set(btn, bm);
  sizeObserver.observe(bm);
}

function createSeparateButton(article: Element): HTMLButtonElement {
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.setAttribute(BTN_ATTR, '');
  btn.title = t('openFolders');
  btn.setAttribute('aria-label', t('openFolders'));
  btn.style.cssText = `position:relative;flex:none;display:inline-flex;align-items:center;justify-content:center;width:${HIT}px;height:${HIT}px;margin:0 0 0 ${GAP}px;padding:0;border:0;border-radius:50%;background:transparent;color:#71767b;cursor:pointer;font-size:19px;line-height:1`;
  const icon = document.createElement('i');
  icon.className = 'ti ti-folder-plus';
  icon.setAttribute('aria-hidden', 'true');
  btn.append(icon, makeBadge());
  btn.addEventListener('click', (e) => {
    e.preventDefault();
    e.stopPropagation();
    void openPopover(article, btn);
  });
  return btn;
}

/** 要素ごとに最後に反映した style の値。ブラウザが値を正規化するため、style の読み戻しでは比べられない */
const appliedStyle = new WeakMap<HTMLElement, { color?: string; display?: string; background?: string }>();

/** style の 1 項目を、前回と違うときだけ書く */
function setStyleOnce(el: HTMLElement, prop: 'color' | 'display' | 'background', value: string): void {
  const applied = appliedStyle.get(el) ?? {};
  if (applied[prop] === value) return;
  applied[prop] = value;
  appliedStyle.set(el, applied);
  el.style[prop] = value;
}

type ButtonBookmark = { folderIds: string[]; archived?: boolean };

function setSaved(host: HTMLElement, bookmark: ButtonBookmark | undefined, folders: Folder[]): void {
  const badge = host.querySelector<HTMLElement>(`[${BADGE_ATTR}]`);
  const separate = host.hasAttribute(BTN_ATTR);
  const archived = !!bookmark?.archived;
  const saved = !!bookmark && !archived;
  const n = folders.length;
  host.toggleAttribute('data-saved', saved);
  if (separate) {
    let color = host.classList.contains(X_SECONDARY_CLASS) ? '' : '#71767b';
    let label = t('openFolders');
    let iconClass = 'ti ti-folder-plus';
    if (archived) {
      color = ARCHIVE_COLOR;
      label = t('archivedHint');
      iconClass = 'ti ti-archive';
    } else if (saved) {
      color = savedColor(folders);
      label = n ? t('savedBadgeTitle', n) : t('savedInInbox');
      iconClass = 'ti ti-folder-check';
    }
    setStyleOnce(host, 'color', color);
    if (host.title !== label) host.title = label;
    if (host.getAttribute('aria-label') !== label) host.setAttribute('aria-label', label);
    const icon = host.querySelector('i');
    if (icon && icon.className !== iconClass) icon.className = iconClass;
  }
  if (badge) {
    // 同じ値の textContent の代入でも childList の通知が出て、自分の変更で見張りが回り続けるため、変わるときだけ書く
    const text = saved && n ? String(n) : '';
    if (badge.textContent !== text) badge.textContent = text;
    // 標準ボタンのアイコンや読み上げは変えず、件数の位置に状態を示す。
    let badgeClass = '';
    if (!separate && bookmark && !text) badgeClass = archived ? 'ti ti-archive' : 'ti ti-folder-check';
    if (badge.className !== badgeClass) badge.className = badgeClass;
    setStyleOnce(badge, 'display', text || badgeClass ? 'block' : 'none');
    setStyleOnce(badge, 'background', archived ? '#7041ba' : ACCENT_FILL);
  }
}

/** ボタンの表示に使う保存データ。まとめて 1 回だけ読み、記事ごとには読まない (記事ごとに全ポストを読み直さないため) */
interface Shared {
  bookmarks: Map<string, ButtonBookmark>;
  folders: Folder[];
  /** 所属先から、いちばん下のフォルダだけを返す (leafMemberFolders と同じ結果。木の順番と祖先は読み込みのときに 1 回だけ求める) */
  leafOf: (ids: readonly string[]) => Folder[];
}
let sharedCache: { account: string; promise: Promise<Shared>; ready?: Shared } | null = null;
let sharedEvents: typeof chrome.storage.onChanged | undefined;
let unwatchShared: (() => void) | undefined;
let sharedVersion = 0;
const sharedSubscribers = new Set<() => void>();
const dropShared = () => {
  sharedCache = null;
  sharedVersion++;
};
type Source = (ids: string[]) => Promise<{
  posts: (ButtonBookmark & { tweetId: string })[];
  folders: Folder[];
} | undefined>;
let remote: Source | undefined;

/** Server では表示中の記事の所属だけを問い合わせる。 */
export function setButtonSource(source: Source) {
  remote = source;
  dropShared();
}

function watchShared(): void {
  if (remote) return;
  if (sharedEvents === chrome.storage.onChanged) return;
  unwatchShared?.();
  sharedEvents = chrome.storage.onChanged;
  dropShared();
  const reload = () => {
    dropShared();
    for (const subscriber of sharedSubscribers) subscriber();
  };
  unwatchShared = onDataChanged(reload, 'ignore', (items) => {
    // 読み込み途中なら古い結果を採用せず、従来の世代チェックに任せる。
    const cache = sharedCache;
    if (!cache?.ready || cache.account !== getCurrentAccount()?.id) return reload();
    let changed = false;
    for (const { accountId, tweetId, folderIds, archived } of items) {
      if (accountId !== cache.account) continue;
      cache.ready.bookmarks.set(tweetId, { folderIds, archived });
      changed = true;
    }
    if (changed) for (const subscriber of sharedSubscribers) subscriber();
  });
}
async function loadShared(): Promise<Shared> {
  const account = getCurrentAccount()!.id;
  if (sharedCache?.account === account) return sharedCache.promise;
  // 本文・画像の参照はキャッシュに持たない。変更まで同じ Promise を使い、並行更新もまとめる。
  const entry = {
    account,
    promise: Promise.all([listBookmarks(), listFolders()]).then(([list, folders]) => ({
      bookmarks: new Map(list.map((b) => [b.tweetId, { folderIds: b.folderIds, archived: b.archived }])),
      folders,
      leafOf: leafMemberResolver(folders),
    })),
  };
  sharedCache = entry;
  entry.promise.then((data) => {
    if (sharedCache === entry) sharedCache.ready = data;
  }, () => {
    if (sharedCache === entry) dropShared();
  });
  return entry.promise;
}

function refreshArticle(article: Element, data: Shared): void {
  const marker = article.querySelector<HTMLElement>(`[${BTN_ATTR}], [${BADGE_ATTR}]`);
  const host = marker?.closest<HTMLElement>(`[${BTN_ATTR}]`) ?? (marker ? closestFirst<HTMLElement>(marker, 'bookmarkButton')?.el : undefined);
  const id = tweetIdOf(article);
  if (!marker || !host || !id) return;
  marker.setAttribute(TWEET_ATTR, id);
  const bm = getCurrentAccount() ? data.bookmarks.get(id) : undefined;
  // 件数と色は、祖先を除いたいちばん下のフォルダだけで決める (機能要件 5)
  setSaved(host, bm, bm && !bm.archived ? data.leafOf(bm.folderIds) : []);
}

/** 指定の記事の表示を更新する。保存データの読み込みは、全体で 1 回 */
async function refreshArticles(articles: Element[]): Promise<void> {
  if (articles.length === 0 || !ensureContextValid()) return;
  watchShared();
  const version = sharedVersion;
  const account = getCurrentAccount()?.id;
  let data: Shared = { bookmarks: new Map(), folders: [], leafOf: () => [] };
  if (account && remote) {
    const ids = articles.map(tweetIdOf).filter((id): id is string => !!id);
    const result = await remote(ids);
    if (!result) return;
    data = {
      bookmarks: new Map(result.posts.map(p => [p.tweetId, p])),
      folders: result.folders, leafOf: leafMemberResolver(result.folders),
    };
  } else if (account) data = await loadShared();
  if (!ensureContextValid()) return;
  if (version !== sharedVersion || account !== getCurrentAccount()?.id) return;
  for (const a of articles) refreshArticle(a, data);
}

export async function refreshAll(): Promise<void> {
  if (!ensureContextValid()) return;
  await refreshArticles(queryAllFirst(document, 'tweet').els);
}

/** 画面上のポストに、現在のモードに応じたボタン/バッジを付ける (何度呼んでも二重にならない) */
export function injectButtons(root: ParentNode = document): void {
  if (!ensureContextValid()) return;
  ensureIconCss();
  ensureStyle();
  if (isBroken()) return; // X の画面構造が変わっているときはボタンを挿入しない
  const fresh: Element[] = [];
  // 読み取りと書き込みを分ける: ループでは対象を集めるだけにし、測定を全件まとめてから DOM を書き換える
  const separateTargets: { article: Element; bookmark: HTMLElement }[] = [];
  const badgeTargets: HTMLElement[] = [];
  for (const article of queryAllFirst(root, 'tweet').els) {
    if (mode === 'separate') {
      const existingButton = article.querySelector(`[${BTN_ATTR}]`);
      if (existingButton) {
        if (existingButton.getAttribute(TWEET_ATTR) !== tweetIdOf(article)) fresh.push(article);
        continue;
      }
    }
    const bm = queryFirst<HTMLElement>(article, 'bookmarkButton')?.el;
    if (!bm) continue;
    if (mode === 'separate') {
      if (!bm.parentElement) continue;
      separateTargets.push({ article, bookmark: bm });
      fresh.push(article);
    } else {
      const badge = bm.querySelector(`[${BADGE_ATTR}]`);
      if (badge) {
        if (badge.getAttribute(TWEET_ATTR) !== tweetIdOf(article)) fresh.push(article);
        continue;
      }
      badgeTargets.push(bm);
      fresh.push(article);
    }
  }
  // バッジは標準ボタンの上に重ねるだけ (アイコンの形は変えず、クリックは透過)。position は全件を読んでから書く
  const wasStatic = badgeTargets.map((bm) => getComputedStyle(bm).position === 'static');
  badgeTargets.forEach((bm, i) => {
    if (wasStatic[i]) {
      bm.style.position = 'relative';
      bm.setAttribute('data-postshelf-pos', '');
    }
    bm.append(makeBadge());
  });
  // インライン要素には初回の通知が来ないため、挿入の前に全件を測り、寸法を反映してから挿入する。
  const measurements = separateTargets.map(({ article, bookmark }) => ({
    article,
    bookmark,
    geometry: bookmarkButtonGeometry(bookmark),
  }));
  for (const { article, bookmark, geometry } of measurements) {
    const button = createSeparateButton(article);
    // X 側で保存済みの青やホバー色を拾わず、テーマ変更にも追従する。
    if (isEngagementButton(bookmark)) {
      button.classList.add(X_SECONDARY_CLASS);
      button.style.color = '';
    }
    applySeparateButtonSize(button, geometry);
    placeSeparateButton(bookmark, button);
    watchSize(bookmark, button);
  }
  void refreshArticles(fresh).catch(() => {}); // 新しく付けた記事と、ポストの ID が変わった記事をまとめて更新する
}

/** 置き換えモード: 標準ブックマークボタンのクリックを capture で横取りして PostShelf のフォルダ選択を開く */
function onCaptureClick(e: MouseEvent): void {
  if (!ensureContextValid()) return;
  if (e.shiftKey) return; // Shift+クリックは X 標準の動作
  if (isBroken()) return; // 画面構造が変わっているとき (broken) は横取りせず X 標準の動作に任せる
  if (isOwnNativeClick()) return; // 連動モードによる自分自身のプログラム的クリックは素通し (無限ループ防止)
  const target = e.target;
  if (!(target instanceof Element)) return;
  const btn = closestFirst<HTMLElement>(target, 'bookmarkButton')?.el;
  if (!btn) return;
  const article = closestFirst(btn, 'tweet')?.el;
  // ポストを特定できないなど、横取りできない状況では何もせず X 標準の動作に任せる
  if (!article || !tweetIdOf(article)) return;
  e.preventDefault();
  e.stopPropagation();
  e.stopImmediatePropagation();
  void openPopover(article, btn);
}

function removeSeparate(): void {
  document.querySelectorAll(`[${BTN_ATTR}]`).forEach((b) => {
    const bm = sizeBookmarks.get(b);
    if (bm) unwatchSize(bm);
    b.remove();
  });
}

function removeBadges(): void {
  document.querySelectorAll(`[${BADGE_ATTR}]`).forEach((b) => {
    const host = b.parentElement;
    b.remove();
    host?.removeAttribute('data-saved');
    if (host?.hasAttribute('data-postshelf-pos')) {
      host.style.position = '';
      host.removeAttribute('data-postshelf-pos');
    }
  });
}

/** モード切替。リロード不要で、古いモードのボタン/リスナー/バッジを外す */
export function applyButtonMode(next: ButtonMode): void {
  mode = next;
  setPopoverMode(next);
  if (isBroken()) {
    // X の画面構造が変わっている: PostShelf の UI を外し、X 標準の動作に一切触れない
    removeSeparate();
    removeBadges();
    document.removeEventListener('click', onCaptureClick, true);
    return;
  }
  if (next === 'replace') {
    removeSeparate();
    document.addEventListener('click', onCaptureClick, true); // 同一関数なので重複登録されない
  } else {
    document.removeEventListener('click', onCaptureClick, true);
    removeBadges();
  }
  injectButtons();
}

/** ボタンの監視を始め、購読と予約済みの描画を解除する関数を返す */
export function initButtons(): () => void {
  watchShared();
  const unhealth = subscribeHealth(() => applyButtonMode(mode)); // broken になったら UI を外し、戻ったら付け直す
  void getSettings().then((s) => applyButtonMode(s.buttonMode)).catch(() => {});
  const unsettings = onSettingsChanged((s) => {
    if (s.buttonMode !== mode) applyButtonMode(s.buttonMode);
  });
  let refreshWhenVisible = false;
  const onSharedChange = () => {
    if (document.visibilityState === 'hidden') {
      refreshWhenVisible = true;
      return;
    }
    refreshWhenVisible = false;
    void refreshAll().catch(() => {});
  };
  sharedSubscribers.add(onSharedChange);
  const onVisibilityChange = () => {
    if (document.visibilityState === 'hidden' || !refreshWhenVisible) return;
    refreshWhenVisible = false;
    void refreshAll().catch(() => {});
  };
  document.addEventListener('visibilitychange', onVisibilityChange);
  const unaccount = subscribeAccount(() => {
    dropShared();
    void refreshAll().catch(() => {});
  }); // アカウントが判定できた / 切り替わったら表示を作り直す
  const unwatch = watchBody(scheduleInject, ['href']);
  return () => {
    unwatch();
    unhealth();
    unsettings();
    sharedSubscribers.delete(onSharedChange);
    document.removeEventListener('visibilitychange', onVisibilityChange);
    unaccount();
    if (scheduledFrame !== undefined) cancelAnimationFrame(scheduledFrame);
    scheduledFrame = undefined;
    scheduled = false;
    document.removeEventListener('click', onCaptureClick, true);
  };
}

let scheduled = false;
let scheduledFrame: number | undefined;
function scheduleInject(): void {
  if (scheduled) return;
  scheduled = true;
  scheduledFrame = requestAnimationFrame(() => {
    scheduled = false;
    scheduledFrame = undefined;
    if (!ensureContextValid()) return;
    injectButtons();
  });
}

/** 拡張のコンテキスト無効化時に、挿入したボタン・バッジとサイズ監視を外す */
export function cleanupButtonUi(): void {
  removeSeparate();
  removeBadges();
  sizeObserver?.disconnect();
  sizeObserver = undefined;
}
