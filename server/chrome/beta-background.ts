import { handleCollect } from './collectWorker';
import { mode } from './session';

// 起動時の受信登録は同期で行い、保存先の判定中に届いた要求だけを引き継ぐ。
let server = false;
const ready = mode().then(selected => {
  if (selected === undefined) return import('../../src/background/index');
  server = selected !== 'pending';
  if (server) chrome.runtime.onMessage.addListener(handleCollect);
  void chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: false });
  void chrome.action.setPopup({ popup: 'popup.html' });
});

const pending: Parameters<typeof chrome.runtime.onMessage.addListener>[0] = (message, sender, reply) => {
  void ready.then(local => {
    const handled = local ? local.handleMessage(message, sender, reply) : server && handleCollect(message, sender, reply);
    if (handled !== true) reply();
  }).catch(() => reply());
  return true;
};
chrome.runtime.onMessage.addListener(pending);
const startup = () => void ready.then(local => local?.startup());
const installed = (details: chrome.runtime.InstalledDetails) => void ready.then(local => local?.installed(details));
chrome.runtime.onStartup.addListener(startup);
chrome.runtime.onInstalled.addListener(installed);
void ready.then(() => {
  chrome.runtime.onMessage.removeListener(pending);
  chrome.runtime.onStartup.removeListener(startup);
  chrome.runtime.onInstalled.removeListener(installed);
});
