import { initAccount } from './account';
import { cleanupButtonUi, initButtons, refreshAll } from './buttons';
import { initHealth } from './health';
import {
  cleanupCollectUi,
  ensureCollectButton,
  isAutoPanelShown,
  pathListeners,
  scheduleCollectRefresh,
  watchCollectData,
  watchPath,
} from './collect';
import { handleCollectCommand, installAutoCollect } from './autocollect';
import { AutoCollectPanel } from './autocollectPanel';
import { onContextInvalidated } from './context';
import { installMessageHandler } from './messages';
import { installGlobalHandlers } from './popover';
import { installFullTextWatcher } from './fulltext';
import { installMediaBackfill, scheduleMediaBackfill } from './media';
import { watchBody } from './domwatch';
import { watchDisplaySettings } from './managerOverlay';
import { t } from '../shared/strings';

const stopGlobalHandlers = installGlobalHandlers();
installMessageHandler();
const stopAccount = initAccount();
const stopHealth = initHealth();
const stopButtons = initButtons();
const stopOverlay = watchDisplaySettings(() => {
  void refreshAll().catch(() => {});
  scheduleCollectRefresh();
  const auto = document.querySelector<HTMLButtonElement>('.postshelf-autocollect');
  if (auto) {
    auto.textContent = t('acBtnAuto');
    auto.title = t('acBtnAutoTitle');
  }
});
const stopFullText = installFullTextWatcher(); // 個別ページで全文が出ているとき、保存済みの「たたまれた」ポストを全文に更新する (v24)
const stopMedia = installMediaBackfill(); // いまの DOM から、保存済みポストの欠けたメディアだけを補う (v45)
ensureCollectButton();
// ブックマーク一覧 (/i/history) への SPA 遷移を拾って収集ボタンを出し入れする
const stopCollectData = watchCollectData();
const stopPath = watchPath();
const stopBody = watchBody(() => {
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
const panel = new AutoCollectPanel(autoCollector, (hash) => {
  try {
    void Promise.resolve(chrome.runtime?.sendMessage?.({ type: 'openManager', ...(hash ? { hash } : {}) })).catch(() => {});
  } catch {
    // 拡張が無効化された直後は無視する
  }
});
const onPathChange = () => {
  panel.update(autoCollector.state);
  void handleCollectCommand(autoCollector).catch(() => {});
};
pathListeners.add(onPathChange);

// 拡張機能が無効化・再読み込みされたとき、残った content script の監視と挿入 UI をすべて止める
onContextInvalidated(() => {
  pathListeners.delete(onPathChange);
  stopBody?.();
  stopPath?.();
  stopCollectData?.();
  stopMedia?.();
  stopFullText?.();
  stopButtons?.();
  stopOverlay();
  stopHealth?.();
  stopAccount?.();
  stopGlobalHandlers?.();
  panel.hide?.();
  cleanupCollectUi();
  cleanupButtonUi();
});
