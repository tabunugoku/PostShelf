import { render } from 'preact';
import { Popup } from './Popup';
import { getSettings } from '../shared/settings';
import { applyLanguage, setDocumentLang } from '../shared/strings';

void getSettings().then((s) => applyLanguage(s.language)).catch(() => {}).then(() => {
  setDocumentLang();
  render(<Popup />, document.getElementById('app')!);
});
