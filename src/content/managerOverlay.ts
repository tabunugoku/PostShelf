import logo from '../../static/brand/icon-48.png';
import styles from './managerOverlay.css';
import { applyLanguage, t } from '../shared/strings';
import { getSettings, onSettingsChanged, type Settings } from '../shared/settings';
import { isBookmarksPath, managerNavAnchor, managerNavLayout } from '../shared/selectors';
import { ensureContextValid } from './context';
import { subscribeAccount } from './account';
import { watchBody } from './domwatch';

function brand(): HTMLImageElement {
  const img = document.createElement('img');
  img.alt = '';
  img.src = logo;
  return img;
}

// X のメニューの文字色に合わせ、吹き出しの内側のしおりだけを塗りつぶす。
function outlineLogo(): SVGSVGElement {
  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns, 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('aria-hidden', 'true');
  const bubble = document.createElementNS(ns, 'path');
  bubble.setAttribute('d', 'M7 3h10a5 5 0 0 1 5 5v5a5 5 0 0 1-5 5h-6l-5 4v-4.1A5 5 0 0 1 2 13V8a5 5 0 0 1 5-5Z');
  const bookmark = document.createElementNS(ns, 'path');
  bookmark.setAttribute('d', 'M9 3v11l3-2.5 3 2.5V3Z');
  bookmark.setAttribute('fill', 'currentColor');
  svg.append(bubble, bookmark);
  return svg;
}

function followLayout(link: HTMLAnchorElement, button: HTMLButtonElement): () => void {
  const update = () => {
    const layout = managerNavLayout(link);
    if (!layout) return;
    const { style } = button;
    style.setProperty('--icon', layout.size + 'px');
    style.setProperty('--diameter', layout.diameter + 'px');
    style.setProperty('--end-padding', layout.endPadding + 'px');
    style.setProperty('--hover-strength', layout.diameter < layout.height ? '10%' : '8%');
    style.height = layout.height + 'px';
    style.gap = layout.gap + 'px';
    style.fontSize = layout.fontSize;
    style.fontFamily = layout.family;
    style.color = layout.color;
    button.classList.toggle('icon-only', !layout.showText);
    // 中央寄せの列ではラベルを切り替えるとボタン自体も移動する。切り替え後の差だけ補正する。
    style.translate = '';
    const iconLeft = button.querySelector('svg')!.getBoundingClientRect().left;
    style.translate = (layout.left - iconLeft) + 'px';
  };
  update();
  const resize = typeof ResizeObserver === 'function' ? new ResizeObserver(update) : null;
  resize?.observe(link);
  if (link.parentElement) resize?.observe(link.parentElement);
  const theme = new MutationObserver(update);
  theme.observe(link, {
    subtree: true, childList: true, attributes: true,
    attributeFilter: ['style', 'class', 'hidden', 'fill', 'color'],
  });
  for (let element = link.parentElement; element; element = element.parentElement) {
    theme.observe(element, { attributes: true, attributeFilter: ['style', 'class', 'data-theme'] });
  }
  return () => {
    resize?.disconnect();
    theme.disconnect();
  };
}

function mount(host: HTMLElement): ShadowRoot {
  const root = host.attachShadow({ mode: 'closed' });
  const style = document.createElement('style');
  style.textContent = styles;
  root.append(style);
  return root;
}

function showManager(onClose: () => void) {
  const host = document.createElement('div');
  const root = mount(host);
  const dialog = document.createElement('dialog');
  dialog.setAttribute('aria-busy', 'true');
  dialog.onkeydown = (event) => event.stopPropagation();
  dialog.setAttribute('aria-label', t('appTitle'));
  const header = document.createElement('header');
  const close = document.createElement('button');
  close.type = 'button';
  close.title = t('viewerClose');
  close.setAttribute('aria-label', t('dismiss'));
  const fallback = document.createElement('button');
  fallback.type = 'button';
  fallback.textContent = t('openManager');
  fallback.hidden = true;
  const frame = document.createElement('iframe');
  frame.title = t('openManager');
  frame.referrerPolicy = 'no-referrer';
  const channel = new MessageChannel();
  const page = document.documentElement.style;
  const { overflowX, overflowY } = page;
  let finished = false;
  function finish() {
    if (finished) return;
    finished = true;
    clearTimeout(timer);
    channel.port1.close();
    dialog.close();
    host.remove();
    if (page.overflowX === 'hidden') page.overflowX = overflowX;
    if (page.overflowY === 'hidden') page.overflowY = overflowY;
    onClose();
  }
  function failed() {
    if (finished) return;
    clearTimeout(timer);
    channel.port1.close();
    frame.remove();
    dialog.removeAttribute('aria-busy');
    fallback.hidden = false;
  }
  const timer = setTimeout(failed, 15_000);
  close.onclick = finish;
  dialog.oncancel = finish;
  dialog.onclick = (e) => {
    if (e.target !== dialog) return;
    const rect = dialog.getBoundingClientRect();
    if (e.clientX < rect.left || e.clientX > rect.right || e.clientY < rect.top || e.clientY > rect.bottom) finish();
  };
  fallback.onclick = () => {
    finish();
    if (ensureContextValid()) void chrome.runtime.sendMessage({ type: 'openManager' }).catch(() => {});
  };
  header.append(brand(), t('appTitle'), close);
  dialog.append(header, fallback);
  root.append(dialog);
  document.body.append(host);
  page.overflow = 'hidden';
  dialog.showModal();
  channel.port1.onmessage = ({ data }) => {
    if (data === 'close') return finish();
    if (data !== 'ready') return failed();
    clearTimeout(timer);
    dialog.removeAttribute('aria-busy');
    frame.focus();
  };
  // 許可を URL や X が読める DOM に載せず、拡張のフレームだけに渡す。
  // フレームの読み込みと許可の取得は並行する。許可の確認前は管理画面を起動しない。
  const loaded = new Promise<void>((resolve) => {
    frame.onload = () => resolve();
    frame.src = chrome.runtime.getURL('overlay.html');
    dialog.append(frame);
  });
  void Promise.all([chrome.runtime.sendMessage({ type: 'overlayGrant' }), loaded]).then(([key]) => {
    if (finished || !fallback.hidden) return;
    if (typeof key !== 'string') return failed();
    frame.contentWindow?.postMessage({ type: 'overlayGrant', key }, 'chrome-extension://' + chrome.runtime.id, [
      channel.port2,
    ]);
  }).catch(failed);
  return { host, finish };
}

/** 無効時にはサイドバーの監視も止める。最初の設定の読み込み中に変更があれば通知を優先する。 */
export function watchDisplaySettings(onLanguageChange: () => void): () => void {
  let stopped = false;
  let revision = 0;
  let stopOverlay: (() => void) | undefined;
  const apply = async (settings: Settings) => {
    const current = ++revision;
    const changed = await applyLanguage(settings.language, true);
    if (stopped || current !== revision) return;
    if (changed) onLanguageChange();
    if (settings.showXSidebar) stopOverlay ??= installManagerOverlay();
    else {
      stopOverlay?.();
      stopOverlay = undefined;
    }
  };
  const unsubscribe = onSettingsChanged(apply);
  void getSettings().then((s) => {
    if (!revision && !stopped) return apply(s);
  }).catch(() => {});
  return () => {
    stopped = true;
    unsubscribe();
    stopOverlay?.();
  };
}

/** X の SPA がサイドバーを作り直したときだけボタンを付け直す。 */
export function installManagerOverlay(): () => void {
  let launcher: HTMLElement | undefined;
  let anchor: HTMLAnchorElement | null = null;
  let currentButton: HTMLButtonElement | undefined;
  let stopLayout: (() => void) | undefined;
  let active: ReturnType<typeof showManager> | undefined;
  function refresh() {
    if (active && !active.host.isConnected) active.finish();
    if (launcher?.isConnected && anchor?.isConnected && anchor.origin === location.origin
      && isBookmarksPath(anchor.pathname)) return;
    const next = managerNavAnchor(document);
    stopLayout?.();
    currentButton = undefined;
    launcher?.remove();
    launcher = undefined;
    anchor = next;
    if (!anchor) return;
    const listItem = anchor.parentElement?.tagName === 'LI' ? anchor.parentElement : null;
    launcher = document.createElement(listItem ? 'li' : 'div');
    launcher.className = 'postshelf-launcher';
    const button = document.createElement('button');
    currentButton = button;
    button.type = 'button';
    button.title = t('openManager');
    button.onpointerenter = button.onfocus = () => {
      button.title = t('openManager');
    };
    button.className = 'launch icon-only';
    button.setAttribute('aria-haspopup', 'dialog');
    button.setAttribute('aria-label', t('appTitle'));
    const text = document.createElement('span');
    text.textContent = t('appTitle');
    button.append(outlineLogo(), text);
    button.onkeydown = (event) => event.stopPropagation();
    button.onclick = (event) => {
      event.stopPropagation();
      if (!event.isTrusted || active || !ensureContextValid()) return;
      active = showManager(() => {
        active = undefined;
        currentButton?.focus({ preventScroll: true });
      });
    };
    // li には ShadowRoot を付けられないため、リストの場合は内側にホストを作る。
    const host = listItem ? launcher.appendChild(document.createElement('div')) : launcher;
    mount(host).append(button);
    (listItem ?? anchor).after(launcher);
    stopLayout = followLayout(anchor, button);
  }
  refresh();
  const stop = watchBody(refresh, ['href']);
  const unsubscribe = subscribeAccount(() => active?.finish());
  return () => {
    stop();
    unsubscribe();
    stopLayout?.();
    active?.finish();
    launcher?.remove();
  };
}
