import { setDocumentLang } from '../shared/strings';
import { trackManagerWindow } from '../shared/panel';
import { render } from 'preact';
import { App } from './App';
import { installErrorHandlers } from './errorBus';

/** 通常版の管理画面を起動する。 */
export function start(onOverlayClose?: () => void, onOverlayReady?: () => void) {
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
