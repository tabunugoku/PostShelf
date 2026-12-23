import { setDocumentLang } from '../shared/strings';
import { trackManagerWindow } from '../shared/panel';
import { render } from 'preact';
import { App } from './App';
import { installErrorHandlers } from './errorBus';

function start(onOverlayClose?: () => void, onOverlayReady?: () => void) {
  const surface = location.pathname.endsWith('sidepanel.html') ? 'sidepanel' : 'tab';
  if (surface === 'tab' && !onOverlayClose) void trackManagerWindow();
  setDocumentLang();
  installErrorHandlers();
  render(
    <App
      surface={surface}
      onOverlayClose={onOverlayClose}
      onOverlayReady={onOverlayReady}
    />,
    document.getElementById('app')!,
  );
}

// 公開した HTML は直接開かれてもデータを読まない。親ページのメッセージだけでは許可しない。
if (location.pathname === '/overlay.html') {
  let started = false;
  window.addEventListener('message', function receive(event) {
    if (parent === window || event.source !== parent || event.data?.type !== 'overlayGrant') return;
    if (!['https://x.com', 'https://twitter.com'].includes(event.origin)) return;
    const port = event.ports[0];
    if (!port || typeof event.data.key !== 'string') return;
    void chrome.runtime.sendMessage({ type: 'overlayGrant', key: event.data.key }).then((ok) => {
      if (ok !== true || started) return port.postMessage('denied');
      started = true;
      window.removeEventListener('message', receive);
      const close = () => port.postMessage('close');
      start(close, () => port.postMessage('ready'));
      // 子メニューが同じイベント中に消えることがあるので、押した時点での表示を記録する。
      const nested = new WeakSet<KeyboardEvent>();
      window.addEventListener('keydown', (e) => {
        if (e.key !== 'Escape') return;
        const inner = '[role="dialog"], [role="alertdialog"], [role="menu"], [role="listbox"], .has-selection, .dragging';
        if (document.querySelector(inner)) nested.add(e);
      }, true);
      window.addEventListener('keydown', (e) => {
        if (e.key !== 'Escape' || e.isComposing || e.repeat || e.defaultPrevented || nested.has(e)) return;
        if (e.target instanceof Element && e.target.closest('input, textarea, select')) return;
        e.preventDefault();
        close();
      });
    }).catch(() => port.postMessage('denied'));
  });
} else if (parent === window && ['/manager.html', '/sidepanel.html'].includes(location.pathname)) {
  start();
}
