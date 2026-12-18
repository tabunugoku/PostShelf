/**
 * サイドパネル / タブで管理画面を開く操作と、ツールバーアイコンのクリック動作の反映。
 * chrome.sidePanel は Chrome 114 以降。無い環境では何もしない (popup のまま動く)。
 */
import { getSettings, updateSettings, type ActionMode, type Settings } from './settings';

export const hasSidePanel = (): boolean => typeof chrome !== 'undefined' && !!chrome.sidePanel?.open;

/** ユーザー操作 (クリック) の中で呼ぶこと。現在のウィンドウのサイドパネルを開く */
export async function openSidePanel(): Promise<void> {
  if (!hasSidePanel()) return;
  const win = await chrome.windows.getCurrent();
  if (win.id !== undefined) await chrome.sidePanel.open({ windowId: win.id });
}

/** サイドパネルから明示的にタブで開く */
export async function openManagerTab(hash = ''): Promise<void> {
  await chrome.tabs.create({ url: chrome.runtime.getURL('manager.html') + hash });
}

async function focusManager(hash: string, windowType: 'normal' | 'popup'): Promise<boolean> {
  const url = chrome.runtime.getURL('manager.html');
  const [tab] = await chrome.tabs.query({ url: url + '*', windowType });
  if (tab?.id === undefined) return false;
  try {
    // 行き先の指定がないときは表示中の検索やスクロール位置を保つ。
    if (hash || !tab.active) {
      await chrome.tabs.update(tab.id, hash ? { active: true, url: url + hash } : { active: true });
    }
    const win = await chrome.windows.get(tab.windowId);
    const restore = win.state === 'minimized' ? { state: 'normal' as const } : {};
    await chrome.windows.update(tab.windowId, { focused: true, ...restore });
    return true;
  } catch {
    // 検索直後に閉じられた場合は新しく開く。
    return false;
  }
}

async function openWindow(hash: string, bounds: Settings['managerBounds']): Promise<void> {
  if (await focusManager(hash, 'popup')) return;
  const url = chrome.runtime.getURL('manager.html') + hash;
  const options = { url, type: 'popup' as const, focused: true };
  if (bounds) {
    const { left, top, width, height } = bounds;
    try {
      await chrome.windows.create({ ...options, left, top, width, height });
      return;
    } catch {
      // モニターの取り外しなどで前回の座標を使えない場合は Chrome に配置を任せる。
    }
  }
  await chrome.windows.create({ ...options, width: 1280, height: 850 });
}

/** ポップアップと X から、設定に従って管理画面を開く */
export async function openManager(hash = '', reuseTab = false): Promise<void> {
  const settings = await getSettings().catch(() => null);
  if (settings?.managerMode === 'window') {
    // 別々の入口から同時に起動しても、検索と作成を一度ずつ行う。
    await navigator.locks.request('postshelf-manager-window', () => openWindow(hash, settings.managerBounds));
  } else if (!reuseTab || !(await focusManager(hash, 'normal'))) {
    await openManagerTab(hash);
  }
}

/** 独立ウィンドウの通常表示時だけ、移動・サイズ変更の完了時に位置と大きさを保存する */
export async function trackManagerWindow(): Promise<void> {
  const current = await chrome.windows.getCurrent();
  if (current.type !== 'popup') return;
  const save = (win: chrome.windows.Window) => {
    if (win.id !== current.id || win.state !== 'normal') return;
    const { left, top, width, height } = win;
    if (left === undefined || top === undefined || !width || !height) return;
    void updateSettings({ managerBounds: { left, top, width, height } }).catch(() => {});
  };
  chrome.windows.onBoundsChanged.addListener(save);
}

/**
 * actionMode をブラウザに反映する。background の起動時 / 設定変更時に呼ぶ。
 * - sidepanel: アイコンのクリックでサイドパネルを開き、popup は外す
 * - popup: 両方を元に戻す
 */
export async function applyActionMode(mode: ActionMode): Promise<void> {
  if (!chrome.sidePanel?.setPanelBehavior) return; // Chrome 113 以下: popup のまま
  const side = mode === 'sidepanel';
  await chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: side });
  await chrome.action.setPopup({ popup: side ? '' : 'popup.html' });
}
