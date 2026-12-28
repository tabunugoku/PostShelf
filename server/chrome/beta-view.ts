import { startManager } from '../../src/manager/overlay';
import { mode } from './session';

// load 直後に届く一回限りの許可を、保存先の読み込み待ちで失わない。
if (location.pathname === '/overlay.html') {
  startManager(async (onOverlayClose, onOverlayReady) => {
    const selected = await mode();
    if (selected === 'pending') return onOverlayClose?.();
    if (selected) (await import('./overview')).mount({ onOverlayClose, onOverlayReady });
    else (await import('../../src/manager/start')).start(onOverlayClose, onOverlayReady);
  });
} else if (location.pathname === '/settings.html' && parent === window) {
  void import('./settings').then(view => view.mount());
} else void mode().then(selected => {
  if (selected && selected !== 'pending' && parent === window &&
      ['/manager.html', '/sidepanel.html', '/popup.html'].includes(location.pathname)) {
    void import('./overview').then(view => view.mount());
  } else if (selected !== undefined) {
    location.replace(selected === 'pending' ? 'pair.html' : 'server.html');
  } else if (location.pathname === '/popup.html') {
    void import('../../src/popup/index');
  } else {
    void import('../../src/manager/index');
  }
});
