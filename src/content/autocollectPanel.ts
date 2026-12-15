/**
 * 自動取り込みの進捗パネル (x.com の /i/history 右下)。
 * 閉じた Shadow DOM 内に描き、x.com の CSS 継承を all:initial で断つ。
 * 配色は X のテーマ (xTheme: ライト / ダーク / ダーク青) から決める。role="status" aria-live="polite"。
 */
import { isBookmarksPath } from '../shared/selectors';
import { formatDate, jaWrapRule, t, uiLang } from '../shared/strings';
import {
  ACCENT,
  ACCENT_FILL,
  CONTROL_HEIGHT,
  DURATION_MS,
  EASE,
  FONT_STACK,
  POPOVER_SHADOW,
  RADIUS_CARD,
  RADIUS_CONTROL,
  RADIUS_PILL,
  ROW_HEIGHT,
  SPACE,
} from '../shared/tokens';
import { xTheme } from './theme';
import type { AutoCollector, CollectState } from './autocollect';

const PANEL_CLASS = 'postshelf-autocollect-panel';
const HOST_STYLE_ID = 'postshelf-autocollect-host-style';

interface Palette {
  bg: string;
  fg: string;
  muted: string;
  border: string;
  hairline: string;
  surface: string;
  hover: string;
  warnBg: string;
  warnFg: string;
  ok: string;
  ng: string;
  scheme: 'light' | 'dark';
}

function palette(): Palette {
  const th = xTheme();
  const dark = th.scheme === 'dark';
  return {
    bg: th.bg,
    fg: th.fg,
    muted: dark ? '#9aa4ad' : '#536471',
    border: th.border,
    hairline: dark ? 'rgba(231,233,234,.14)' : 'rgba(15,20,25,.12)',
    surface: dark ? 'rgba(231,233,234,.06)' : '#f7f9f9',
    hover: th.hover,
    warnBg: dark ? '#3a2d0a' : '#fff4d6',
    warnFg: dark ? '#ffd277' : '#8a5a00',
    ok: dark ? '#4cd8a6' : '#00805a',
    ng: dark ? '#f06a68' : '#c0302f',
    scheme: th.scheme,
  };
}

/** 進捗パネル表示中、x.com 上の開始ボタンを隠すホスト側ルール */
function ensureHostStyle(): void {
  if (document.getElementById(HOST_STYLE_ID)) return;
  const s = document.createElement('style');
  s.id = HOST_STYLE_ID;
  s.textContent = 'html[data-postshelf-panel] .postshelf-collect,html[data-postshelf-panel] .postshelf-autocollect{display:none!important}';
  document.head.append(s);
}

/** Shadow DOM 内のスタイル */
function shadowCss(p: Palette): string {
  return `
*{box-sizing:border-box}
.ac-panel-root{all:initial;display:block;color:${p.fg};color-scheme:${p.scheme};font:14px/1.5 ${FONT_STACK}}
${jaWrapRule('.ac-panel-root')}
.ac-card{width:340px;max-width:calc(100vw - ${SPACE[8]}px);background:${p.bg};color:${p.fg};border:1px solid ${p.hairline};border-radius:16px;box-shadow:${POPOVER_SHADOW[p.scheme]};padding:${SPACE[4]}px}
.ac-pill{max-width:calc(100vw - ${SPACE[8]}px);display:flex;align-items:center;gap:${SPACE[2]}px;background:${p.bg};color:${p.fg};border:1px solid ${p.hairline};border-radius:${RADIUS_PILL}px;box-shadow:${POPOVER_SHADOW[p.scheme]};padding:0 ${SPACE[1]}px 0 ${SPACE[4]}px;min-height:${ROW_HEIGHT}px;font-size:13px;white-space:nowrap}
.ac-head{display:flex;align-items:center;gap:${SPACE[2]}px;font-size:14px;font-weight:500}
.ac-dot{width:8px;height:8px;border-radius:50%;flex:none}
.ac-sub{color:${p.muted};font-size:13px;margin-top:2px}
.ac-bar{height:4px;border-radius:${RADIUS_PILL}px;background:${p.hairline};overflow:hidden;margin:${SPACE[3]}px 0 ${SPACE[2]}px;border:0}
.ac-bar i{display:block;height:100%;background:${ACCENT_FILL}}
.ac-bar.ind i{width:35%;animation:postshelf-slide 1.8s ${EASE} infinite}
.ac-bar.fix i{width:100%;opacity:.32}
.ac-bar.full i{width:100%;background:${p.ok}}
@keyframes postshelf-slide{0%{transform:translateX(-100%)}100%{transform:translateX(286%)}}
.ac-stats{display:flex;align-items:baseline;gap:${SPACE[2]}px;margin:${SPACE[2]}px 0}
.ac-big{font-size:28px;line-height:1.1;font-weight:500;letter-spacing:-.025em;font-variant-numeric:tabular-nums}
.ac-big-label{font-size:13px;color:${p.muted}}
.ac-rest{margin-left:auto;font-size:12px;color:${p.muted};font-variant-numeric:tabular-nums}
.ac-oldest{color:${p.muted};font-size:12px}
.ac-alert{background:${p.warnBg};color:${p.warnFg};border-radius:${RADIUS_CARD}px;padding:${SPACE[2]}px ${SPACE[3]}px;font-size:13px;margin-top:${SPACE[2]}px}
.ac-note{color:${p.muted};font-size:12px;margin-top:${SPACE[2]}px}
.ac-acts{display:flex;gap:${SPACE[2]}px;flex-wrap:wrap;margin-top:${SPACE[3]}px}
button{font:14px/1.5 ${FONT_STACK};min-height:${CONTROL_HEIGHT}px;padding:${SPACE[1]}px ${SPACE[3]}px;border-radius:${RADIUS_CONTROL}px;cursor:pointer;border:1px solid ${p.hairline};background:transparent;color:${p.fg};transition:transform ${DURATION_MS}ms ${EASE},background ${DURATION_MS}ms ${EASE}}
button:hover{background:${p.hover}}
button:active{transform:scale(.97);transition:none}
button:focus-visible{outline:2px solid ${ACCENT};outline-offset:2px}
button.primary{background:${ACCENT_FILL};border-color:${ACCENT_FILL};color:#fff;font-weight:500}
button.primary:hover{background:${ACCENT_FILL};opacity:.92}
button.expand{border:0;border-radius:${RADIUS_PILL}px;font-weight:500;white-space:nowrap}
.ac-pill-text{overflow:hidden;text-overflow:ellipsis}
@media (prefers-reduced-motion:reduce){.ac-bar.ind i{animation:none;width:100%;opacity:.45}button:active{transform:none}}
`;
}

const el = <K extends keyof HTMLElementTagNameMap>(tag: K, cls = '', text?: string): HTMLElementTagNameMap[K] => {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text !== undefined) e.textContent = text;
  return e;
};

const speedName = (s: CollectState) => t(s.speed === 'normal' ? 'acSpeedNormal' : 'acSpeedSlow');
const dateOf = (iso?: string) => (iso ? formatDate(iso) : '');
const timeOf = (ms: number) => new Intl.DateTimeFormat(uiLang() || undefined, { hour: '2-digit', minute: '2-digit' }).format(new Date(ms));

export interface PanelView {
  title: string;
  sub: string;
  dot: 'run' | 'pause' | 'done' | 'ng';
  bar: 'ind' | 'fix' | 'full' | 'none';
  note: string;
  alert: string;
  buttons: { label: string; action: string; primary?: boolean; danger?: boolean }[];
}

/** 状態 → 表示内容 (文言と、出すボタン)。画面とテストで共有する */
export function viewOf(s: CollectState): PanelView {
  const cap = s.cap;
  switch (s.status) {
    case 'countdown':
      return { title: t('acPanelCountdown', s.countdown ?? 0), sub: t('acSubRunning', speedName(s)), dot: 'run', bar: 'none', note: '', alert: '', buttons: [{ label: t('cancel'), action: 'stop' }] };
    case 'running':
      return {
        title: t('acPanelRunning'),
        sub: s.recentPostDate ? t('acSubRunningDate', speedName(s), dateOf(s.recentPostDate)) : t('acSubRunning', speedName(s)),
        dot: 'run', bar: 'ind', note: t('acNoteRunning'), alert: '',
        buttons: [{ label: t('acBtnPause'), action: 'pause' }, { label: t('acBtnStop'), action: 'stop' }], // 停止しても、そこまでの分は保存される。赤は、データが消える操作だけに使う
      };
    case 'paused': {
      const why = { user: 'acReasonUser', hidden: 'acReasonHidden', account: 'acReasonAccount', reload: 'acReasonReload', page: 'acReasonPage', time: 'acReasonTime' }[s.reason as string];
      const sub = s.reason === 'cap' ? t('acReasonCap', cap) : why ? t(why) : t('acReasonUser');
      return {
        title: t('acPanelPaused'), sub, dot: 'pause', bar: 'fix', note: s.reason === 'reload' ? t('acNoteReload') : t('acNotePaused'), alert: '',
        buttons: [{ label: t('acBtnResume'), action: 'resume', primary: true }, { label: t('acBtnEnd'), action: 'stop' }],
      };
    }
    case 'limit':
      return {
        title: t('acPanelLimit'), sub: t('acReasonLimit'), dot: 'ng', bar: 'fix', note: s.resumeAt ? t('acResumeAt', timeOf(s.resumeAt)) : '', alert: t('acLimitAlert'),
        buttons: s.resumeAt
          ? [{ label: t('acBtnEnd'), action: 'stop' }]
          : [{ label: t('acBtnResumeLater'), action: 'resumeLater' }, { label: t('acBtnEnd'), action: 'stop' }],
      };
    case 'done':
      return { title: t('acPanelDone'), sub: t('acSubDone'), dot: 'done', bar: 'full', note: t('acNoteDone'), alert: '', buttons: [s.imported >= 1 ? { label: t('acBtnTriage'), action: 'triage', primary: true } : { label: t('acBtnOpenManager'), action: 'openManager', primary: true }, { label: t('acBtnClose'), action: 'close' }] }; // 取り込めた分があれば、仕分けへつなぐ (管理画面を #triage で開く)
    case 'stopped': {
      const refused = s.reason === 'refused-account' ? t('acReasonRefusedAccount') : s.reason === 'refused-unknown' ? t('acReasonRefusedUnknown') : '';
      return { title: t('acPanelStopped'), sub: refused || t('acSubStopped'), dot: refused ? 'ng' : 'pause', bar: 'none', note: '', alert: '', buttons: [{ label: t('acBtnClose'), action: 'close' }] };
    }
  }
}

/** 畳んだ状態。そのページを開いているあいだだけ覚える (保存しない)。running / paused 以外になったら自動で開く */
let collapsed = false;
/** テスト用: 畳んだ状態を戻す */
export const resetCollapsed = (): void => {
  collapsed = false;
};

export class AutoCollectPanel {
  private host: HTMLElement | null = null;
  private shadow: ShadowRoot | null = null;
  private styleEl: HTMLStyleElement | null = null;
  private container: HTMLElement | null = null;
  private last: CollectState | null = null;
  /** 最後に描いた内容の署名。同じなら DOM を作り直さない */
  private renderedSignature = '';

  constructor(private c: AutoCollector, private openManager: (hash?: string) => void) {}

  update(s: CollectState | null): void {
    this.last = s;
    // ブックマークのタブ以外では出さない (取り込みの状態は保存してあるので、戻ってくれば出る)
    if (!s || !isBookmarksPath(location.pathname)) return void this.hide();
    ensureHostStyle();
    const p = palette();
    const v = viewOf(s);
    if (!this.host) {
      const host = el('div', PANEL_CLASS);
      host.lang = uiLang();
      host.style.cssText = `position:fixed;right:${SPACE[4]}px;bottom:${SPACE[4]}px;z-index:2147483646`;
      const shadow = host.attachShadow({ mode: 'closed' });
      const styleEl = document.createElement('style');
      const container = el('div', 'ac-panel-root');
      container.lang = uiLang();
      container.setAttribute('role', 'status');
      container.setAttribute('aria-live', 'polite');
      container.setAttribute('aria-label', t('acPanelLabel'));
      shadow.append(styleEl, container);
      document.body.append(host);
      document.documentElement.setAttribute('data-postshelf-panel', ''); // 右下の取り込みボタンは、パネルの間は隠す
      this.host = host;
      this.shadow = shadow;
      this.styleEl = styleEl;
      this.container = container;
    }
    this.host.dataset.theme = p.scheme;
    if (s.status !== 'running' && s.status !== 'paused') collapsed = false; // 見落としたくない状態 (制限・終了・停止・カウントダウン) は、自動で開く
    // 表示に使う値が前回と同じなら作り直さない (DOM の変更・再計算と、動くバーのアニメーションの再開を避ける)
    const signature = JSON.stringify([
      collapsed,
      v,
      p,
      s.status,
      s.reason,
      s.imported,
      s.skipped,
      s.failed,
      s.oldestSeenPostDate,
    ]);
    if (signature === this.renderedSignature && this.container!.childElementCount > 0) return;
    this.renderedSignature = signature;
    this.styleEl!.textContent = shadowCss(p);
    const root = this.container!;
    const focusedAction = (this.shadow?.activeElement as HTMLElement | null)?.dataset?.action;
    const focusFallback: Record<string, string> = {
      pause: 'resume',
      resume: 'pause',
      collapse: 'expand',
      expand: 'collapse',
    };
    const restoreFocus = () => {
      if (!focusedAction) return;
      const target =
        root.querySelector<HTMLElement>(`[data-action="${focusedAction}"]`) ??
        (focusFallback[focusedAction] ? root.querySelector<HTMLElement>(`[data-action="${focusFallback[focusedAction]}"]`) : null) ??
        root.querySelector<HTMLElement>('button');
      target?.focus();
    };
    const dotColor = { run: ACCENT, pause: p.warnFg, done: p.ok, ng: p.ng }[v.dot];

    if (collapsed) {
      const pill = el('div', 'ac-pill');
      const dot = el('span', 'ac-dot');
      dot.style.background = dotColor;
      const btn = el('button', 'expand', t('acBtnExpand'));
      btn.type = 'button';
      btn.dataset.action = 'expand';
      btn.addEventListener('click', () => this.act('expand'));
      pill.append(dot, el('span', 'ac-pill-text', t('acCollapsedLine', s.imported, s.failed)), btn);
      root.replaceChildren(pill);
      restoreFocus();
      return;
    }

    const card = el('div', 'ac-card');
    const h = el('div', 'ac-head');
    const dot = el('span', 'ac-dot');
    dot.style.background = dotColor;
    h.append(dot, el('span', '', v.title));
    card.append(h, el('div', 'ac-sub', v.sub));

    if (s.status !== 'countdown' && !(s.status === 'stopped' && s.reason?.startsWith('refused'))) {
      const stats = el('div', 'ac-stats');
      stats.append(
        el('b', 'ac-big', String(s.imported)),
        el('span', 'ac-big-label', t('acStatImported')),
        el('span', 'ac-rest', `${t('acStatSkipped')} ${s.skipped} · ${t('acStatFailed')} ${s.failed}`),
      );
      card.append(stats);
    }

    if (v.bar !== 'none') {
      const bar = el('div', `ac-bar ${v.bar}`);
      bar.append(el('i'));
      card.append(bar);
    }

    if (s.status !== 'countdown' && !(s.status === 'stopped' && s.reason?.startsWith('refused')) && s.oldestSeenPostDate && s.status !== 'running') {
      card.append(el('div', 'ac-oldest', t('acOldest', dateOf(s.oldestSeenPostDate))));
    }
    if (v.alert) card.append(el('div', 'ac-alert', v.alert));
    if (v.note) card.append(el('div', 'ac-note', v.note));

    const row = el('div', 'ac-acts');
    const buttons = s.status === 'running' || s.status === 'paused' ? [...v.buttons, { label: t('acBtnCollapse'), action: 'collapse' }] : v.buttons;
    for (const b of buttons) {
      const btn = el('button', b.primary ? 'primary' : '', b.label);
      btn.type = 'button';
      btn.dataset.action = b.action;
      btn.addEventListener('click', () => this.act(b.action));
      row.append(btn);
    }
    card.append(row);
    root.replaceChildren(card);
    restoreFocus();
  }

  private act(action: string): void {
    if (action === 'collapse' || action === 'expand') {
      collapsed = action === 'collapse';
      this.update(this.last);
      return;
    }
    if (action === 'pause') void this.c.pause('user');
    else if (action === 'resume') void this.c.resume();
    else if (action === 'resumeLater') void this.c.resumeLater();
    else if (action === 'stop') void this.c.stop();
    else if (action === 'close') this.c.dismiss();
    else if (action === 'openManager') this.openManager();
    else if (action === 'triage') this.openManager('#triage');
  }

  hide(): void {
    this.host?.remove();
    this.host = null;
    this.shadow = null;
    this.styleEl = null;
    this.container = null;
    this.renderedSignature = '';
    document.documentElement.removeAttribute('data-postshelf-panel');
  }
}
