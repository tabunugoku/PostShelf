import { mode } from './session';

void mode().then(selected => {
  if (selected !== undefined) {
    location.replace(selected === 'pending' ? 'pair.html' : 'server.html');
  } else if (location.pathname === '/popup.html') {
    void import('../../src/popup/index');
  } else {
    void import('../../src/manager/index');
  }
});
