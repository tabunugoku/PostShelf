/**
 * 現在ログイン中の X アカウントの判定 (ユーザーが見ている画面の DOM だけを読む。非公開 API は呼ばない)。
 * セレクタは selectors.ts (accountSwitcher)。読めなければ null を返し、例外にしない。
 * 判定できないときは保存・取り込みをしない (popover / collect が current === null を見て無効にする)。
 */
import { UNKNOWN_ACCOUNT_ID, accountIdOf, type Account } from '../shared/models';
import {
  closestFirst,
  handleFromAvatarTestId,
  queryAllFirst,
  queryEveryCandidate,
  queryFirst,
  selfOrDescendant,
} from '../shared/selectors';
import { noteAccount, setAccountScope } from '../shared/storage';
import { watchBody } from './domwatch';
import { ensureContextValid } from './context';

export interface DetectedAccount {
  handle: string;
  displayName?: string;
  avatar?: string;
}

const HANDLE = /^[A-Za-z0-9_]{1,15}$/;
const validHandle = (h: string | undefined | null): h is string => !!h && HANDLE.test(h) && accountIdOf(h) !== UNKNOWN_ACCOUNT_ID;

/** 1 つの要素からハンドルを読む: 文字の @ハンドル → data-testid=UserAvatar-Container-ハンドル → リンクの href (/ハンドル) */
function handleFrom(el: Element): string | null {
  const text = el.textContent?.match(/@([A-Za-z0-9_]{1,15})(?![A-Za-z0-9_])/)?.[1];
  if (validHandle(text)) return text;
  const avatar = selfOrDescendant(el, 'accountAvatarHandle');
  const fromTestId = avatar ? handleFromAvatarTestId(avatar) : undefined;
  if (validHandle(fromTestId)) return fromTestId;
  const link = closestFirst(el, 'anyLink')?.el ?? queryFirst(el, 'anyLink')?.el ?? el;
  const href = link.getAttribute('href')?.match(/^\/([A-Za-z0-9_]{1,15})\/?$/)?.[1];
  return validHandle(href) ? href : null;
}

function readAccount(el: Element, handle: string): DetectedAccount {
  const displayName = queryAllFirst(el, 'accountLabel').els
    .filter((n) => n.children.length === 0)
    .map((n) => n.textContent?.trim() ?? '')
    .find((x) => x !== '' && !x.startsWith('@'));
  const avatar = queryFirst<HTMLImageElement>(el, 'accountAvatar')?.el.src || undefined;
  return { handle, displayName, avatar };
}

/** 左メニューのアカウント表示から、ハンドル・表示名・アバターを読む。読めなければ null */
export function detectAccount(root: ParentNode = document): DetectedAccount | null {
  for (const { el } of queryEveryCandidate(root, 'accountSwitcher')) {
    const handle = handleFrom(el);
    if (handle) return readAccount(el, handle);
  }
  const menus = queryAllFirst(root, 'accountMenu').els;
  if (menus.length !== 1) return null;
  const menu = menus[0];
  const avatar = queryFirst<HTMLImageElement>(menu, 'menuAvatar')?.el;
  const handle = avatar?.alt.match(/^@(.+)$/)?.[1];
  if (!validHandle(handle)) return null;
  // @ と名前の間にコメントが入るため、テキストノード単位で読まない。
  const labels = queryAllFirst(menu, 'menuHandle').els;
  if (!labels.length) {
    // 狭幅で文字列が省略される場合（実機未確認）も、画像だけで保存先を決めない。
    const nav = closestFirst(menu, 'accountNav')?.el;
    const links = nav && queryAllFirst(nav, 'profileLink').els;
    if (links?.length !== 1 || links[0].getAttribute('href')?.toLowerCase() !== '/' + accountIdOf(handle)) return null;
  } else if (labels.length !== 1 || labels[0].textContent?.trim().toLowerCase() !== '@' + accountIdOf(handle)) {
    return null;
  }
  return readAccount(menu, handle);
}

// ---- 現在のアカウント (content script 内のメモリ) ----

let current: Account | null = null;
const listeners = new Set<(a: Account | null) => void>();

export const getCurrentAccount = (): Account | null => current;

/** アカウントが変わった (判定できた / 切り替わった) ときに呼ばれる。解除関数を返す */
export function subscribeAccount(cb: (a: Account | null) => void): () => void {
  listeners.add(cb);
  return () => listeners.delete(cb);
}

/** 現在のアカウントを設定し、保存層の対象アカウントも合わせる (テストからも使う) */
export function setCurrentAccount(a: Account | null): void {
  const changed = (current?.id ?? null) !== (a?.id ?? null);
  current = a;
  setAccountScope(a?.id ?? UNKNOWN_ACCOUNT_ID);
  if (changed) listeners.forEach((l) => l(a));
}

/** 同じ内容の noteAccount を送り直さない間隔 (service worker の起床と IPC を減らす) */
const NOTE_REPEAT_MS = 60_000;
/** 最後に noteAccount へ送った内容。同一内容で 60 秒以内なら送らない (切替・表示名・アバターの変化は即送る) */
let lastNoted: { id: string; handle: string; displayName?: string; avatar?: string; at: number } | null = null;
/** visibilitychange と focus が続けて来たときの二重読み取りを避けるための、直近の読み取り時刻 */
let lastEventRefresh = 0;
const EVENT_DEBOUNCE_MS = 50;

/** 画面から読み直し、見えていてフォーカスのあるタブだけ記録する。 */
export function refreshAccount(root: ParentNode = document): void {
  if (!ensureContextValid()) return;
  const d = detectAccount(root);
  if (!d) {
    // メニュー自体が未描画なら直前の判定を保つ。切替中に表示が食い違う場合は前の保存先を使わない。
    if (current && queryFirst(root, 'accountMenu')) setCurrentAccount(null);
    return;
  }
  const now = Date.now();
  const id = accountIdOf(d.handle);
  setCurrentAccount({ id, handle: d.handle, displayName: d.displayName, avatar: d.avatar, lastSeenAt: now });
  // 裏のタブでも保存先の判定は進めるが、最後に見たアカウントは上書きしない。
  if (document.visibilityState === 'visible' && document.hasFocus()) {
    const last = lastNoted;
    const same = !!last
      && last.id === id
      && last.handle === d.handle
      && last.displayName === d.displayName
      && last.avatar === d.avatar;
    if (same && now - last.at < NOTE_REPEAT_MS) return;
    lastNoted = { id, handle: d.handle, displayName: d.displayName, avatar: d.avatar, at: now };
    void noteAccount(d).catch(() => {
      lastNoted = null; // 送れなかったときは、次の確認でもう一度送る
    });
  }
}

const CHECK_EVERY_MS = 2000;
let lastCheck = 0;
let timer: ReturnType<typeof setTimeout> | undefined;

/** DOM の変化から呼ぶ。2 秒に 1 回までにまとめる */
export function scheduleAccountCheck(now = Date.now()): void {
  if (!ensureContextValid() || timer || document.visibilityState === 'hidden') return; // 裏のタブは、見えるようになったときの読み取りに任せる
  timer = setTimeout(() => {
    timer = undefined;
    lastCheck = Date.now();
    refreshAccount();
  }, Math.max(0, lastCheck + CHECK_EVERY_MS - now));
}

/** テスト用 */
export function resetAccount(): void {
  clearTimeout(timer);
  timer = undefined;
  lastCheck = 0;
  current = null;
  lastNoted = null;
  lastEventRefresh = 0;
  setAccountScope(UNKNOWN_ACCOUNT_ID);
}

/** アカウントの監視を始め、DOM・表示・フォーカスの購読と予約済みの確認を解除する関数を返す */
export function initAccount(): () => void {
  scheduleAccountCheck();
  const unwatch = watchBody(() => scheduleAccountCheck());
  // 復帰時は DOM が変わらなくても即座に読む。ブラウザのイベント順は実機未確認。
  const refreshFromEvent = () => {
    const now = Date.now();
    if (now - lastEventRefresh < EVENT_DEBOUNCE_MS) return;
    lastEventRefresh = now;
    refreshAccount();
  };
  const onVisibility = () => {
    if (document.visibilityState === 'visible') refreshFromEvent();
  };
  const onFocus = () => refreshFromEvent();
  document.addEventListener('visibilitychange', onVisibility);
  window.addEventListener('focus', onFocus);
  return () => {
    unwatch();
    document.removeEventListener('visibilitychange', onVisibility);
    window.removeEventListener('focus', onFocus);
    clearTimeout(timer);
    timer = undefined;
  };
}
