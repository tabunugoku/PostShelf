/**
 * AI エージェント連携の制御メッセージ (mcpStatus など) の送り手を確かめる。
 * 通すのは、この拡張の管理画面とサイドパネル (拡張のページ) だけ。
 * x.com の content script・iframe・他の拡張・この拡張の別のページには、トークンも接続の状態も返さない。
 */

/**
 * 送り手が、この拡張の許された拡張ページか。
 * - id と origin (あれば) が、この拡張のものか。origin は chrome-extension://<id> の形で比べる (URL の origin は Node では 'null' になるため)
 * - url は、chrome.runtime.getURL で作った許可ページの URL と、クエリ・# を除いて完全一致するか
 * - タブの中の画面 (sender.tab あり) は、最上位のフレーム (frameId 0) だけ。
 *   サイドパネルは tab も frameId も持たないことがあるので、それらが無いときは許可し、frameId が 1 以上の iframe は拒否する
 */
export function isTrustedControlSender(
  sender: chrome.runtime.MessageSender,
  selfId: string | undefined,
  pageUrls: readonly string[],
  selfOrigin: string | undefined,
): boolean {
  // selfId が無いとき (値が取れない環境) は、送り手の id と比べられないので拒否する
  if (!selfId || sender.id !== selfId) return false;
  const origin = (sender as { origin?: unknown }).origin;
  if (origin !== undefined && origin !== selfOrigin) return false;
  if (!sender.url) return false;
  const bare = sender.url.split(/[?#]/, 1)[0];
  if (!pageUrls.includes(bare)) return false;
  if (sender.tab) return sender.frameId === 0;
  return sender.frameId === undefined || sender.frameId === 0;
}
