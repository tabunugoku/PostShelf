import { isTrustedStorageSender } from './storageOps';

const grants = new Map<number, { key: string; expires: number }>();

/** X の最上位の content script と同じタブの管理フレームを、一度限りの許可で結ぶ。 */
export function overlayGrant(sender: chrome.runtime.MessageSender, key?: unknown): string | boolean {
  const tab = sender.tab?.id;
  if (tab === undefined || sender.id !== chrome.runtime.id) return false;
  const now = Date.now();
  for (const [id, grant] of grants) {
    if (grant.expires <= now) grants.delete(id);
  }
  if (sender.frameId === 0 && key === undefined && isTrustedStorageSender(sender, chrome.runtime.id)) {
    const token = crypto.randomUUID();
    grants.set(tab, { key: token, expires: now + 15_000 });
    return token;
  }
  if (!sender.frameId || sender.url !== chrome.runtime.getURL('overlay.html')) return false;
  const grant = grants.get(tab);
  if (!grant || grant.key !== key) return false;
  grants.delete(tab);
  return true;
}
