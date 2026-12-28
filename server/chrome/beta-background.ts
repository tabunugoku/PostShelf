import { applyActionMode } from '../../src/shared/panel';
import { getSettings, onSettingsChanged } from '../../src/shared/settings';
import { handleButtons } from './buttonWorker';
import { cleanupAtStartup } from '../../src/background/fulltext';
import { handleCollect, stopFullText } from './collectWorker';
import { mode } from './session';

// 起動時の受信登録は同期で行い、保存先の判定中に届いた要求だけを引き継ぐ。
const handleServer: typeof handleCollect = (message, sender, reply) =>
  ['serverCollect', 'serverManager', 'serverSupplement', 'serverFullText'].includes(message?.type)
    ? handleCollect(message, sender, reply) : handleButtons(message, sender, reply);
let server = false;
const ready = mode().then(async selected => {
  if (selected === undefined) return import('../../src/background/index');
  server = selected !== 'pending';
  if (server) {
    await cleanupAtStartup().catch(() => {});
    chrome.runtime.onMessage.addListener(handleServer);
    chrome.storage.session.onChanged.addListener(changes => {
      if (!changes.registrationChanged) return;
      void stopFullText();
      void chrome.tabs.query({ url: ['https://x.com/*', 'https://twitter.com/*'] }).then(tabs => {
        for (const tab of tabs) {
          if (tab.id) void chrome.tabs.sendMessage(tab.id, { type: 'serverChanged' }).catch(() => {});
        }
      });
    });
    const apply = (s: Awaited<ReturnType<typeof getSettings>>) => void applyActionMode(s.actionMode).catch(() => {});
    onSettingsChanged(settings => {
      apply(settings);
      if (!settings.fullText) void stopFullText();
    });
    void getSettings().then(apply);
    return;
  }
  void chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: false });
  void chrome.action.setPopup({ popup: 'popup.html' });
});

const pending: Parameters<typeof chrome.runtime.onMessage.addListener>[0] = (message, sender, reply) => {
  void ready.then(local => {
    const handled = local ? local.handleMessage(message, sender, reply) : server && handleServer(message, sender, reply);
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
