import { startManager } from '../../src/manager/overlay';
import { t } from '../../src/shared/strings';
import { mode } from './session';

// load 直後に届く一回限りの許可を、保存先の読み込み待ちで失わない。
if (location.pathname === '/overlay.html') {
  startManager(async (onOverlayClose, onOverlayReady) => {
    const selected = await mode();
    if (selected === 'pending') return onOverlayClose?.();
    if (selected) (await import('./overview')).mount({ onOverlayClose, onOverlayReady });
    else (await import('../../src/manager/start')).start(onOverlayClose, onOverlayReady);
  });
} else if (parent === window) {
  void mode().then(selected => {
    if (selected === 'pending') {
      const registration = 'settings.html?registration';
      if (location.pathname === '/manager.html') return location.replace(registration);
      // 権限の確認で popup が閉じても登録を続けられるよう、フォームはタブで開く。
      const link = document.createElement('a');
      link.href = registration;
      link.target = '_blank';
      link.rel = 'noopener';
      link.textContent = t('serverEndpoint');
      document.getElementById('app')!.append(link);
    } else if (selected) {
      void import('./overview').then(view => view.mount());
    } else if (location.pathname === '/popup.html') {
      void import('../../src/popup/index');
    } else {
      void import('../../src/manager/index');
    }
  });
}
