import type { McpBridgeStatus } from '../shared/mcpprotocol';
import {
  hasNativeMessagingPermission,
  removeNativeMessagingPermission,
  requestNativeMessagingPermission,
} from '../shared/permissions';
import { getSettings, updateSettingsIf, withSettingsLock } from '../shared/settings';

/** service worker からの応答 (src/background/index.ts の mcp* メッセージ) */
export interface ControlReply {
  ok?: boolean;
  status?: McpBridgeStatus;
}

/**
 * 接続の制御を service worker に頼む。応答が来なければ null (画面は今の表示のまま)。
 * force: 「つなぎ直す」の明示クリックだけが true にする (既存の接続を閉じて作り直す)。
 */
export async function sendControl(type: string, force = false): Promise<ControlReply | null> {
  try {
    return (await chrome.runtime.sendMessage(force ? { type, force: true } : { type })) as ControlReply;
  } catch {
    return null;
  }
}

/** 管理画面を開いたとき: 連携がオンで未接続なら、つなぎ直す (つながっていれば何もしない)。 */
export async function ensureMcpConnected(): Promise<void> {
  const s = await getSettings().catch(() => null);
  if (!s?.mcpBridge) return;
  const state = (await sendControl('mcpStatus'))?.status?.state;
  if (state === 'connected' || state === 'connecting') return;
  await sendControl('mcpConnect');
}

/**
 * 連携の権限を求める。ユーザーのクリックの中で、最初に呼ぶ (確認画面にはユーザー操作が必要)。
 * granted: 許可されたか。release: この操作で新しく得た権限だけを返す (前から持っていた権限は残す)。
 */
export function requestMcpPermission(): { granted: Promise<boolean>; release: () => Promise<void> } {
  // 求める前に、既に持っていたかを読んでおく (新しく得た権限だけを返すため)
  const had = hasNativeMessagingPermission();
  const granted = requestNativeMessagingPermission();
  return {
    granted,
    release: async () => {
      if (await had) return;
      if (await granted) await releaseMcpPermissionIfOff();
    },
  };
}

/**
 * 権限を返す。ただし、返す直前に設定を読み直し、まだオフのときだけ返す。
 * 別の画面が、そのあいだに連携をオンにしていれば返さない (先行していたオフ・初期化の処理が、その権限を奪わないため)。
 */
export function releaseMcpPermissionIfOff(): Promise<boolean> {
  // 設定の保存と同じロックの中で読み、返す。別の画面の enableMcpBridge (updateSettings) と順序を入れ替えない
  return withSettingsLock(async () => {
    const s = await getSettings().catch(() => null);
    if (!s || s.mcpBridge) return false;
    return removeNativeMessagingPermission();
  });
}

/**
 * 連携をオンにする: 権限を求め、許されたら設定を確定する。設定が保存できなければ、この操作で得た権限を返す。
 */
export async function enableMcpBridge(): Promise<'enabled' | 'denied' | 'failed'> {
  const permission = requestMcpPermission();
  if (!(await permission.granted)) return 'denied';
  try {
    // 保存の直前 (同じロックの中) に権限をもう一度確かめる。別の画面の返還で外されていれば、オンにしない
    const saved = await updateSettingsIf({ mcpBridge: true }, () => hasNativeMessagingPermission());
    return saved === null ? 'denied' : 'enabled';
  } catch {
    await permission.release();
    return 'failed';
  }
}
