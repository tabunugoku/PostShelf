/**
 * 長いポストの全文の更新 (v24)。ユーザーが自分でポストの個別ページ (/ユーザー/status/ID) を開いているとき、
 * 主役のポストが全文で表示されていて、そのポストが保存済みで truncated が真なら、静かに全文へ更新する (キューを待たない)。
 * あわせて、保存済みの主役のポストの欠けた項目 (アイコンなど) も補う (全文かどうかに関係なく)。
 * 読むのは、いま見ている画面の DOM だけ。保存されていないポストは保存しない。
 */
import { bookmarkKey } from '../shared/models';
import { queryOwn } from '../shared/selectors';
import { fillMissing, refreshFullText, repairCollected } from '../shared/storage';
import { getCurrentAccount } from './account';
import { findArticle } from './messages';
import { extractTweet, fillSource, hasPending, type Extracted } from './snapshot';
import { watchBody } from './domwatch';
import { ensureContextValid } from './context';

const STATUS_PATH = /^\/[^/]+\/status\/(\d+)/;
const checked = new Set<string>();
const filled = new Set<string>();
/** 確認済みの記録の上限。長く開いたタブで、見たポストの数だけ増え続けないようにする */
export const MAX_REMEMBERED = 2000;

/** 上限を超えるときは、いちばん古い記録から捨てて追加する (Set は挿入順) */
function remember(set: Set<string>, key: string): void {
  if (set.size >= MAX_REMEMBERED && !set.has(key)) {
    const oldest = set.values().next().value;
    if (oldest !== undefined) set.delete(oldest);
  }
  set.add(key);
}

/** 保存済みと確かめたポスト。確かめ直しで storage を読み続けないための記録 (保存の削除には追従しない) */
const stored = new Set<string>();
// 旧版で空欄になったポストでは、最初の描画より遅れて翻訳が届く場合も補完する。
const emptyText = new Set<string>();

/** ローカルの保存データにそのポストがあるか。読めなかったときは、従来どおり service worker に任せるため true */
async function isStored(accountId: string, tweetId: string): Promise<boolean> {
  const key = bookmarkKey(accountId, tweetId);
  if (stored.has(key)) return true;
  try {
    const storageKey = 'bm:' + key;
    const data = await chrome.storage.local.get(storageKey);
    if (!data?.[storageKey]) return false;
    const saved = data[storageKey] as { snapshot?: { text?: string } };
    if (typeof saved.snapshot?.text === 'string' && !saved.snapshot.text.trim()) remember(emptyText, key);
    remember(stored, key);
    return true;
  } catch {
    return true;
  }
}
// 個別ページで補完する主役は 1 件。アカウント付き ID と保留の種類を記憶する。
let pendingKey: string | null = null;

/** 主役のポストが保存済みなら、欠けた項目 (アイコンなど) を補う。全文の更新とは別に行う。読み込み途中の項目があるうちは、確認済みにしない */
async function fillFromPage(accountId: string, ex: Extracted): Promise<void> {
  const key = `${accountId}:${ex.tweetId}`;
  if (filled.has(key)) return;
  if (!(await isStored(accountId, ex.tweetId))) return; // 保存していないポストは、service worker へ頼まない
  await fillMissing([{ tweetId: ex.tweetId, snapshot: fillSource(ex) }], accountId).catch(() => 0);
  if (!hasPending(ex)) remember(filled, key);
}

/** いまのページが個別ページで、主役のポストが全文なら、保存済みの分を更新する。更新したら true */
export async function updateFromStatusPage(): Promise<boolean> {
  if (!ensureContextValid()) return false;
  const id = location.pathname.match(STATUS_PATH)?.[1];
  const account = getCurrentAccount();
  if (!id || !account) {
    pendingKey = null;
    return false;
  }
  const key = `${account.id}:${id}`;
  if (checked.has(key) && filled.has(key) && !emptyText.has(key)) {
    pendingKey = null;
    return false;
  }
  const article = findArticle(id);
  // 画像だけの保存分では遅れて表示される本文だけを待ち、描画のたびの画像・引用の再解析を省く。
  if (article && filled.has(key) && emptyText.has(key) && !queryOwn(article, 'tweetText')?.el.textContent?.trim()) {
    return false;
  }
  const ex = article ? extractTweet(article) : null;
  const nextPendingKey = ex && hasPending(ex)
    ? `${key}:${!!ex.avatarPending}:${!!ex.mediaPending}:${!!ex.quoteAvatarPending}`
    : null;
  const unchangedPending = nextPendingKey !== null && nextPendingKey === pendingKey;
  pendingKey = nextPendingKey;
  if (ex && !unchangedPending) await fillFromPage(account.id, ex);
  if (emptyText.has(key) && ex?.snapshot.translated && ex.snapshot.text && !ex.snapshot.truncated) {
    // 個別ページでは翻訳文だけを補う。引用の追加は一覧の再取り込みに限る。
    const { quote: _quote, ...snapshot } = ex.snapshot;
    try {
      await repairCollected([{ tweetId: id, snapshot }], account.id);
      emptyText.delete(key);
    } catch {
      // 次の描画で再試行する。
    }
  }
  if (checked.has(key)) return false;
  if (!ex || ex.snapshot.truncated || !ex.snapshot.text) return false; // まだ読み込み中、または、このページでもたたまれている
  if (!(await isStored(account.id, id))) return false; // 保存していないポストは、service worker へ頼まない
  remember(checked, key);
  return refreshFullText(account.id, id, { text: ex.snapshot.text, segments: ex.snapshot.segments, ...(ex.snapshot.translated ? { translated: true } : {}) }).catch(() => false);
}

let timer: ReturnType<typeof setTimeout> | undefined;
/** ページの変化後に少し待って確かめる。購読と予約済みの確認を解除する関数を返す */
export function installFullTextWatcher(): () => void {
  const schedule = () => {
    clearTimeout(timer);
    // 個別ページ以外では、タイマーを張らない (タイムラインの変化のたびに起こさないため)
    if (!STATUS_PATH.test(location.pathname)) {
      timer = undefined;
      return;
    }
    timer = setTimeout(() => void updateFromStatusPage().catch(() => {}), 1200);
  };
  const unwatch = watchBody(schedule);
  schedule();
  return () => {
    unwatch();
    clearTimeout(timer);
    timer = undefined;
  };
}
