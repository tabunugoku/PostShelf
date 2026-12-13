import { initAccount } from './account';
import { initButtons } from './buttons';
import { initHealth } from './health';
import { ensureCollectButton, isAutoPanelShown, pathListeners, scheduleCollectRefresh, watchCollectData, watchPath } from './collect';
import { handleCollectCommand, installAutoCollect } from './autocollect';
import { AutoCollectPanel } from './autocollectPanel';
import { installMessageHandler } from './messages';
import { installGlobalHandlers } from './popover';
import { installFullTextWatcher } from './fulltext';
import { installMediaBackfill, scheduleMediaBackfill } from './media';
import { watchBody } from './domwatch';

installGlobalHandlers();
installMessageHandler();
initAccount();
initHealth();
initButtons();
installFullTextWatcher(); // 個別ページで全文が出ているとき、保存済みの「たたまれた」ポストを全文に更新する (v24)
installMediaBackfill(); // いまの DOM から、保存済みポストの欠けたメディアだけを補う (v45)
ensureCollectButton();
// ブックマーク一覧 (/i/history) への SPA 遷移を拾って収集ボタンを出し入れする
watchCollectData();
watchPath();
watchBody(() => {
  scheduleCollectRefresh();
  scheduleMediaBackfill();
}, true);

// ブックマークの自動取り込み (v15)。確認ダイアログで同意して始めたときだけ動く (src/content/autocollect.ts)
const autoCollector = installAutoCollect((s) => {
  const wasShown = isAutoPanelShown();
  panel.update(s);
  // パネルの間は取り込みボタンの件数を数えていないので、閉じたら数え直す
  if (wasShown && !isAutoPanelShown()) scheduleCollectRefresh();
});
const panel = new AutoCollectPanel(autoCollector, (hash) => void chrome.runtime?.sendMessage?.({ type: 'openManager', ...(hash ? { hash } : {}) }));
pathListeners.add(() => {
  panel.update(autoCollector.state);
  void handleCollectCommand(autoCollector).catch(() => {});
});
