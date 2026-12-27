import { CONTROL_HEIGHT, FONT_STACK, POPOVER_SHADOW, RADIUS_CARD, RADIUS_CONTROL, SPACE } from '../shared/tokens';
import { queryFirst } from '../shared/selectors';
import { jaWrapRule, t, uiLang } from '../shared/strings';
import { extractTweet, tweetIdOf } from './snapshot';
import {
  StorageError,
  getBookmarkState,
  listFolders,
  patchBookmarkFolders,
  removeBookmarkChecked,
  type PatchBookmarkResult,
  type RemoveBookmarkResult,
} from '../shared/storage';
import { isBuiltinFolder } from '../shared/models';
import { xTheme } from './theme';
import { createFolderPicker, divider, iconButton } from '../shared/folderPicker';
import { setNativeBookmark } from './native';
import { getSettings, updateRecentFolders, type ButtonMode } from '../shared/settings';
import { getCurrentAccount, subscribeAccount } from './account';
import { requestCache, requestFullText, requestPrune } from '../shared/cacheRequest';

const POP_CLASS = 'postshelf-popover';

type Editor = Awaited<ReturnType<typeof import('../../server/chrome/editor').editor>>;
let openEditor: ((id: string, snapshot: import('../shared/models').Snapshot) => Promise<Editor>) | undefined;

/** 通常版では未設定。保存先は起動時に固定する。 */
export function setPopoverSource(source: typeof openEditor) {
  openEditor = source;
}

interface PopoverView {
  owner: symbol;
  isConnected: () => boolean;
  onPatchDone: (saved: { bookmark: import('../shared/models').Bookmark; gen: string } | null) => void;
  onRemoveDone: () => void;
  onError: (error: unknown) => void;
}

type PostQueueOp =
  | {
    kind: 'patch';
    owner: symbol;
    added: string[];
    removed: string[];
    /** 操作を積んだ時点で画面が認識していた保存世代。別オーナーの他タブ削除検出で消えないよう操作ごとに持つ */
    expectedGen: string | undefined;
    run: (expectedGen: string | undefined) => Promise<PatchBookmarkResult>;
    afterSuccess: (saved: import('../shared/models').Bookmark) => Promise<void>;
  }
  | {
    kind: 'remove';
    owner: symbol;
    expectedGen: string | undefined;
    run: (expectedGen: string | undefined) => Promise<RemoveBookmarkResult>;
    afterSuccess: () => Promise<void>;
  };

interface PostQueue {
  ops: PostQueueOp[];
  draining: boolean;
  removing: boolean;
  hasCommitted: boolean;
  committedFolders: string[];
  committedGen: string | undefined;
  view?: PopoverView;
}

/** アカウントとポスト単位でポップオーバーをまたいで共有する保存・削除キュー (ポップオーバー A→B 切替時の復活・滞留を防ぐ) */
const postQueues = new Map<string, PostQueue>();

function getPostQueue(key: string): PostQueue {
  let q = postQueues.get(key);
  if (!q) {
    q = { ops: [], draining: false, removing: false, hasCommitted: false, committedFolders: [], committedGen: undefined };
    postQueues.set(key, q);
  }
  return q;
}

async function drainPostQueue(key: string, queue: PostQueue): Promise<void> {
  if (queue.draining) return;
  queue.draining = true;
  try {
    while (queue.ops.length > 0) {
      const op = queue.ops[0];
      if (op.kind === 'remove') {
        let result: RemoveBookmarkResult;
        try {
          const expected = op.expectedGen !== undefined ? op.expectedGen : queue.committedGen;
          result = await op.run(expected);
        } catch (error) {
          queue.ops.shift();
          queue.removing = queue.ops.some((item) => item.kind === 'remove');
          if (queue.view?.isConnected()) queue.view.onError(error);
          continue;
        }
        queue.ops.shift();
        queue.hasCommitted = true;
        if (result.status === 'conflict') {
          // 別タブで新しい世代が保存・復元済み: 削除せず X 側ブックマークも触らず、最新の保存状態を表示へ反映する
          queue.committedFolders = [...result.current.folderIds];
          queue.committedGen = result.gen;
          const remaining = queue.ops.filter((item) => item.owner !== op.owner);
          queue.ops.length = 0;
          queue.ops.push(...remaining);
          queue.removing = queue.ops.some((item) => item.kind === 'remove');
          if (queue.view?.isConnected()) queue.view.onPatchDone({ bookmark: result.current, gen: result.gen });
          continue;
        }
        queue.committedFolders = [];
        queue.committedGen = undefined;
        // 連動モードの X 側解除などの副作用は、実際に削除した ('removed') 場合だけ行う
        if (result.status === 'removed') await op.afterSuccess();
        if (queue.view?.isConnected()) queue.view.onRemoveDone();
        // 削除の副作用完了後に removing を解除し、開き直した画面からの後続操作があれば同じループで排出を続ける
        queue.removing = queue.ops.some((item) => item.kind === 'remove');
        continue;
      }
      let result: PatchBookmarkResult;
      try {
        const expected = op.expectedGen !== undefined ? op.expectedGen : queue.committedGen;
        result = await op.run(expected);
      } catch (error) {
        queue.ops.shift();
        // 同じポップオーバー由来の未着手 patch だけを取り除き、remove や別ポップオーバーの操作は残す
        const remaining = queue.ops.filter((item) => item.kind === 'remove' || item.owner !== op.owner);
        queue.ops.length = 0;
        queue.ops.push(...remaining);
        if (queue.view?.isConnected()) queue.view.onError(error);
        continue;
      }
      queue.ops.shift();
      queue.hasCommitted = true;
      if (result.status === 'missing') {
        // 別タブで削除されたポストは復活させず、未保存状態へ揃えて同一オーナーの残り patch を取り消す
        queue.committedFolders = [];
        queue.committedGen = undefined;
        const remaining = queue.ops.filter((item) => item.kind === 'remove' || item.owner !== op.owner);
        queue.ops.length = 0;
        queue.ops.push(...remaining);
        if (queue.view?.isConnected()) queue.view.onPatchDone(null);
        continue;
      }
      if (result.status === 'conflict') {
        // 別タブで再保存・復元された新世代と競合: 未保存扱いにはせず現在の保存状態を表示へ反映し、同一オーナーの古い残操作を取り消す
        queue.committedFolders = [...result.current.folderIds];
        queue.committedGen = result.gen;
        const remaining = queue.ops.filter((item) => item.kind === 'remove' || item.owner !== op.owner);
        queue.ops.length = 0;
        queue.ops.push(...remaining);
        if (queue.view?.isConnected()) queue.view.onPatchDone({ bookmark: result.current, gen: result.gen });
        continue;
      }
      queue.committedFolders = [...result.bookmark.folderIds];
      queue.committedGen = result.gen;
      if (queue.view?.isConnected()) queue.view.onPatchDone({ bookmark: result.bookmark, gen: result.gen });
      await op.afterSuccess(result.bookmark);
    }
  } finally {
    queue.draining = false;
    queue.removing = false;
    if (queue.ops.length === 0) postQueues.delete(key);
  }
}

let mode: ButtonMode = 'separate';
export const setPopoverMode = (m: ButtonMode): void => {
  mode = m;
};

/** ポップオーバーの日本語の折り返し規則と、開く動き・押下感・スクロールバーを 1 度だけ <style> として入れる */
function ensureWrapStyle(): void {
  if (document.getElementById('postshelf-popover-style')) return;
  const s = document.createElement('style');
  s.id = 'postshelf-popover-style';
  s.textContent = [
    jaWrapRule(`.${POP_CLASS}`),
    `@keyframes postshelf-pop-in{from{opacity:0;transform:translateY(4px) scale(.98)}to{opacity:1;transform:none}}`,
    `.${POP_CLASS}{animation:postshelf-pop-in 160ms cubic-bezier(.2,0,0,1)}`,
    `.${POP_CLASS} button:active{transform:scale(.97)}`,
    `.${POP_CLASS} label:active{transform:scale(.99)}`,
    `.${POP_CLASS} button:focus-visible{outline:2px solid #1d9bf0;outline-offset:-2px}`,
    `.${POP_CLASS} [data-picker-list]{scrollbar-width:thin}`,
    `@media (prefers-reduced-motion:reduce){.${POP_CLASS}{animation:none}.${POP_CLASS} button:active,.${POP_CLASS} label:active{transform:none}}`,
  ].join('\n');
  document.head.append(s);
}

/** ポップオーバーのアイコン用に、同梱の Keyline Icons CSS を 1 度だけ読み込む (拡張内ファイル。外部通信なし) */
export function ensureIconCss(): void {
  ensureWrapStyle();
  if (document.getElementById('postshelf-icons')) return;
  const link = document.createElement('link');
  link.id = 'postshelf-icons';
  link.rel = 'stylesheet';
  let href = '';
  try {
    href = chrome.runtime?.getURL?.('icons/keyline.css') ?? '';
  } catch {
    return;
  }
  link.href = href;
  if (link.href) document.head.append(link);
}

let stopTracking: (() => void) | undefined;
/** 開いているポップオーバーの画面とキューの鍵。閉じるときにキューから画面への参照を切る */
let activeView: { key: string; view: PopoverView } | undefined;

export function closePopovers(): void {
  stopTracking?.();
  stopTracking = undefined;
  if (activeView) {
    const queue = postQueues.get(activeView.key);
    if (queue?.view === activeView.view) queue.view = undefined;
    activeView = undefined;
  }
  document.querySelectorAll(`.${POP_CLASS}`).forEach((p) => p.remove());
}

let opening = false;

/** ポップオーバーを開く。保存データを読む間 (await) に、続けて呼ばれても、開くのは同時に 1 つだけ */
export async function openPopover(article: Element, anchor: HTMLElement): Promise<HTMLElement | null> {
  if (opening) return null;
  opening = true;
  const tweetId = tweetIdOf(article);
  try {
    return await buildPopover(article, anchor);
  } catch (error) {
    const message = openEditor && error instanceof StorageError ? error.message : t('errorStorage');
    return openMessagePopover(article, anchor, tweetId, message);
  } finally {
    opening = false;
  }
}

/** フォルダを選択できない理由を通常のポップオーバーと同じ位置に表示する */
function openMessagePopover(article: Element, anchor: HTMLElement, tweetId: string | null, message: string): HTMLElement {
  closePopovers();
  const th = xTheme();
  const pop = document.createElement('div');
  pop.className = POP_CLASS;
  pop.setAttribute('role', 'alert');
  pop.lang = uiLang();
  pop.style.cssText = `
    position:fixed;
    z-index:2147483647;
    top:0;
    left:0;
    color-scheme:${th.scheme};
    min-width:240px;
    max-width:300px;
    background:${th.bg};
    color:#f4212e;
    border:1px solid ${th.border};
    border-radius:${RADIUS_CARD}px;
    padding:${SPACE[3]}px;
    box-shadow:${POPOVER_SHADOW[th.scheme]};
    font:14px/1.5 ${FONT_STACK};
    overflow-wrap:anywhere
  `;
  pop.textContent = message;
  pop.addEventListener('click', (e) => e.stopPropagation());
  document.body.append(pop);
  trackPopover(pop, article, anchor, tweetId);
  return pop;
}

async function buildPopover(article: Element, anchor: HTMLElement): Promise<HTMLElement | null> {
  closePopovers();
  ensureIconCss();
  const ex = extractTweet(article);
  if (!ex) return null;
  const { tweetId, snapshot } = ex;
  const account = getCurrentAccount(); // 保存先は、判定できた現在のアカウントだけ
  const editor = openEditor ? await openEditor(tweetId, snapshot) : undefined;
  if (editor?.blocked) return openMessagePopover(article, anchor, tweetId, t('serverFolderBlocked'));
  const [allFolders, resolvedState, settings] = await Promise.all([
    editor ? editor.folders : listFolders(),
    editor ? editor.state : getBookmarkState(tweetId),
    getSettings(),
  ]);
  const existing = resolvedState?.bookmark;
  if (existing?.archived) return openMessagePopover(article, anchor, tweetId, t('archivedHint'));
  const folders = allFolders.filter((f) => !isBuiltinFolder(f.id));
  const owner = Symbol('popover');
  const queueKey = `${editor?.binding ?? account?.id ?? ''}:${tweetId}`;
  const existingQueue = postQueues.get(queueKey);
  // 未完了の操作がキューに残っているときだけキューの確定値を引き継ぎ、空 (副作用待ち等) なら実ストレージの最新読み出しを基準にする
  const useQueueBase = !!(existingQueue?.hasCommitted && existingQueue.ops.length > 0);
  let committedFolders: string[] = useQueueBase ? [...existingQueue!.committedFolders] : [...(existing?.folderIds ?? [])];
  /** この画面が認識している最新の確定世代。初回保存後にキューが空になり再生成されても引き継ぐ */
  let committedGen: string | undefined = useQueueBase
    ? existingQueue!.committedGen
    : resolvedState?.gen;
  const selected = new Set(committedFolders);
  if (existingQueue) {
    for (const op of existingQueue.ops) {
      if (op.kind === 'remove') selected.clear();
      else {
        for (const id of op.removed) selected.delete(id);
        for (const id of op.added) selected.add(id);
      }
    }
  }
  let chosen = new Set(selected); // 直前のクリック時点の選択 (delta が無い場合のフォールバック用)
  const recentIds = settings.recentFolderIds ?? [];
  let isSaved = useQueueBase ? existingQueue!.committedGen !== undefined : !!existing; // 「PostShelf から外す」を出すかどうか

  const pop = document.createElement('div');
  pop.className = POP_CLASS;
  pop.setAttribute('role', 'dialog');
  const th = xTheme();
  const hairline = th.scheme === 'dark' ? 'rgba(255,255,255,.1)' : 'rgba(15,20,25,.1)';
  pop.style.cssText = `
    position:fixed;
    z-index:2147483647;
    top:0;
    left:0;
    color-scheme:${th.scheme};
    min-width:260px;
    max-width:300px;
    background:${th.bg};
    color:${th.fg};
    border:1px solid ${th.border};
    border-radius:16px;
    padding:${SPACE[3]}px;
    box-shadow:${POPOVER_SHADOW[th.scheme]};
    font:14px/1.5 ${FONT_STACK};
    text-wrap:pretty
  `;
  pop.lang = uiLang(); // X のページの lang ではなく UI の言語で折り返す
  pop.style.cssText += ';box-sizing:border-box;display:flex;flex-direction:column';
  pop.addEventListener('click', (e) => e.stopPropagation());

  // 保存先の表示 (アバター小 + @ハンドル)。判定できないときは警告だけを出して保存させない
  const head = document.createElement('div');
  head.className = 'postshelf-account';
  head.style.cssText = `
    display:flex;
    gap:${SPACE[2]}px;
    align-items:center;
    padding:2px 6px 10px;
    margin-bottom:${SPACE[2]}px;
    border-bottom:1px solid ${hairline};
    font-size:13px;
    font-weight:500;
    overflow-wrap:anywhere
  `;
  if (account) {
    if (account.avatar) {
      const img = document.createElement('img');
      img.src = account.avatar;
      img.alt = '';
      img.style.cssText = 'width:22px;height:22px;border-radius:50%;flex:none;object-fit:cover;box-shadow:0 0 0 1px rgba(128,128,128,.22)';
      head.append(img);
    }
    const label = document.createElement('span');
    label.textContent = t('saveTo', `@${account.handle}`);
    label.style.opacity = '.92';
    head.append(label);
  } else {
    head.setAttribute('role', 'alert');
    head.textContent = t('accountUnknown');
  }
  head.style.flexShrink = '0';
  pop.append(head);

  // 保存に失敗したときは、ポップオーバーの中に理由を出す (console だけで終わらせない)
  const errorEl = document.createElement('div');
  errorEl.className = 'postshelf-save-error';
  errorEl.setAttribute('role', 'alert');
  errorEl.style.cssText = `
    display:none;
    padding:${SPACE[2]}px ${SPACE[2]}px;
    margin-top:${SPACE[2]}px;
    color:#f4212e;
    font-size:13px;
    overflow-wrap:anywhere
  `;
  /** 確定済みの所属に未確定のクリック差分を順に重ね、画面のチェック表示を組み立てる */
  const rebuildSelection = () => {
    if (!pop.isConnected) return;
    const queue = postQueues.get(queueKey);
    const base = queue?.hasCommitted ? queue.committedFolders : committedFolders;
    const next = new Set(base);
    for (const op of queue?.ops ?? []) {
      if (op.kind === 'remove') {
        next.clear();
      } else {
        for (const id of op.removed) next.delete(id);
        for (const id of op.added) next.add(id);
      }
    }
    selected.clear();
    for (const id of next) selected.add(id);
    chosen = new Set(selected);
    picker.sync();
  };

  const view: PopoverView = {
    owner,
    isConnected: () => pop.isConnected,
    onPatchDone: (saved) => {
      if (saved === null) {
        committedFolders = [];
        committedGen = undefined;
        isSaved = false;
        showUnsave(false);
        rebuildSelection();
        return;
      }
      if (saved.bookmark.archived) {
        openMessagePopover(article, anchor, tweetId, t('archivedHint'));
        return;
      }
      committedFolders = [...saved.bookmark.folderIds];
      committedGen = saved.gen;
      isSaved = true;
      showUnsave(true);
      rebuildSelection();
      errorEl.style.display = 'none';
    },
    onRemoveDone: () => {
      committedFolders = [];
      committedGen = undefined;
      isSaved = false;
      selected.clear();
      chosen = new Set();
      picker.sync();
      showUnsave(false);
      closePopovers();
    },
    onError: (error) => {
      if (getCurrentAccount()?.id !== account?.id) {
        closePopovers();
        return;
      }
      rebuildSelection();
      errorEl.textContent = editor && error instanceof StorageError ? error.message : t('errorStorage');
      errorEl.style.display = 'block';
    },
  };
  if (existingQueue) existingQueue.view = view;
  activeView = { key: queueKey, view };

  const initQueueState = (queue: PostQueue) => {
    queue.view = view;
    if (!queue.hasCommitted && !queue.draining && queue.ops.length === 0) {
      queue.committedFolders = [...committedFolders];
      queue.committedGen = committedGen;
    }
  };

  const save = (delta?: { added: string[]; removed: string[] }) => {
    // キューを作る前に確かめる。閉じたあとに残る postQueues の項目 (デタッチ済みの画面への参照) を作らないため
    if (getCurrentAccount()?.id !== account?.id) return closePopovers(); // 開いている間にアカウントが切り替わった
    const queue = getPostQueue(queueKey);
    initQueueState(queue);
    // 削除が進行中・待機中の間は後続のチェック入力を受け付けない (削除後にポストを再作成させない)
    if (queue.removing) {
      rebuildSelection();
      return;
    }
    const added = delta ? delta.added : [...selected].filter((id) => !chosen.has(id));
    const removed = delta ? delta.removed : [...chosen].filter((id) => !selected.has(id));
    const target = [...selected];
    chosen = new Set(selected);
    const opExpectedGen = committedGen;
    queue.ops.push({
      kind: 'patch',
      owner,
      added,
      removed,
      expectedGen: opExpectedGen,
      run: async (expectedGen) => {
        if (getCurrentAccount()?.id !== account?.id) throw new Error('account switched');
        if (editor) return editor.set(target);
        return patchBookmarkFolders(tweetId, { add: added, remove: removed }, snapshot, expectedGen);
      },
      afterSuccess: async () => {
        if (!editor && account) requestCache(tweetId, account.id); // キャッシュがオンなら、background が画像を取得して保存する
        if (!editor && account && snapshot.truncated) requestFullText(tweetId, account.id); // たたまれた状態で保存したとき: 設定がオンなら、background が全文を取る (v24)
        // 連動モード (設定オンのときだけ): 設定を先に確認し、最後に保存状態とアカウントを再確認してから X 側へ反映する
        try {
          if ((await getSettings()).syncNative) {
            const curState = editor ? await editor.saved() : await getBookmarkState(tweetId);
            if (getCurrentAccount()?.id === account?.id && curState) {
              setNativeBookmark(article, true);
            }
          }
        } catch {
          /* 設定を読めなくても、保存は成功している。X 側の同期だけ飛ばす */
        }
        // 「最近使った」は最後に。失敗しても、保存の流れは止めない (保存はもう成功している)
        if (added.length) void updateRecentFolders(added).catch(() => {});
      },
    });
    void drainPostQueue(queueKey, queue);
  };
  // 保存の削除は、明示的な操作だけ (保存済みのときだけ表示。確認は出さない)。アイコンだけのボタンで、下部の 1 行の右端に置く
  const unsave = iconButton(th, t('removeFromPostShelf'), 'ti-trash', 'danger');
  const showUnsave = (on: boolean) => {
    unsave.style.display = on ? 'flex' : 'none';
  };
  showUnsave(isSaved);
  unsave.addEventListener('click', () => {
    if (getCurrentAccount()?.id !== account?.id) return closePopovers(); // 開いたあとにアカウントが切り替わった: 新しいアカウントの保存を消さない
    const queue = getPostQueue(queueKey);
    initQueueState(queue);
    if (queue.removing) return;
    queue.removing = true;
    const removeOp: PostQueueOp = {
      kind: 'remove',
      owner,
      expectedGen: committedGen,
      run: async (expectedGen) => {
        if (getCurrentAccount()?.id !== account?.id) throw new Error('account switched');
        if (editor) return editor.remove();
        return removeBookmarkChecked(tweetId, expectedGen);
      },
      afterSuccess: async () => {
        if (!editor) requestPrune();
        try {
          // 設定を先に確認し、クリック直前に保存状態とアカウントを再確認する (削除後に別タブで再保存されたら X 側を解除しない)
          if ((await getSettings()).syncNative) {
            const curState = editor ? await editor.saved() : await getBookmarkState(tweetId);
            if (getCurrentAccount()?.id === account?.id && !curState) {
              setNativeBookmark(article, false);
            }
          }
        } catch {
          /* 設定を読めなくても、削除は成功している */
        }
      },
    };
    // 未着手の保留保存はすべて無効化し、実行中の先頭操作 (あれば) の直後に remove を積んで確実に削除で終わらせる
    if (queue.draining && queue.ops.length > 0) {
      queue.ops.splice(1, queue.ops.length - 1, removeOp);
    } else {
      queue.ops.length = 0;
      queue.ops.push(removeOp);
    }
    void drainPostQueue(queueKey, queue);
  });

  const picker = createFolderPicker({
    writer: editor,
    folders,
    selected,
    theme: th,
    onChange: (_sel, _src, delta) => save(delta),
    extras: { recentIds },
  });
  if (account) pop.append(picker.el);
  const footer = document.createElement('div');
  footer.dataset.popoverFooter = '';
  footer.style.flexShrink = '0';
  // 区切り、追加、失敗表示、置き換えモードの解除、区切り、操作行の順で固定する。
  footer.append(divider(th));
  if (account && picker.addButton) footer.append(picker.addButton);
  footer.append(errorEl);
  // 置き換えモードで X 側がブックマーク済みのとき: X のブックマークだけを解除する手段 (Shift+クリックでも可)
  if (account && mode === 'replace' && queryFirst(article, 'removeBookmark')) {
    const rel = document.createElement('button');
    rel.type = 'button';
    rel.textContent = t('releaseNative');
    rel.style.cssText = `
      display:block;
      width:100%;
      text-align:left;
      margin-top:${SPACE[2]}px;
      min-height:${CONTROL_HEIGHT}px;
      font:14px/1.5 ${FONT_STACK};
      padding:${SPACE[1]}px ${SPACE[2]}px;
      background:transparent;
      color:${th.fg};
      border:1px solid ${th.border};
      border-radius:${RADIUS_CONTROL}px;
      cursor:pointer
    `;
    rel.addEventListener('click', () => {
      setNativeBookmark(article, false);
      rel.remove();
    });
    footer.append(rel);
  }
  // 下部の 1 行: 左端にサイドパネル、右端に削除 (どちらもアイコンだけ)。content script からは直接開けないので、background へ依頼する
  const side = iconButton(th, t('openSidePanel'), 'ti-layout-sidebar-right');
  side.addEventListener('click', () => {
    try {
      void Promise.resolve(chrome.runtime?.sendMessage?.({ type: 'openSidePanel' })).catch(() => {});
    } catch {
      // 拡張が無効化された直後は無視する
    }
    closePopovers();
  });
  const bottom = document.createElement('div');
  bottom.style.cssText = 'box-sizing:border-box;display:flex;align-items:center;justify-content:space-between;gap:4px;padding-top:2px';
  bottom.append(side);
  if (account) bottom.append(unsave);
  footer.append(divider(th), bottom);
  pop.append(footer);
  document.body.append(pop);
  trackPopover(pop, article, anchor, tweetId);
  picker.focusFilter();
  return pop;
}

/** 開いたときに決めた表示側と高さの上限 */
interface Placement {
  side: 'below' | 'above' | 'center';
  maxHeight: number;
  naturalHeight: number;
}

/** ボタンと画面の余白の間で、その表示側に使える高さ */
function availableHeight(side: Placement['side'], r: DOMRect, viewportHeight: number): number {
  if (side === 'below') return viewportHeight - r.bottom - 4 - 8;
  if (side === 'above') return r.top - 4 - 8;
  return viewportHeight - 16;
}

/** 上部・下部の実寸と余白を測り、一覧 4 行を含む最低限の高さを求める */
function minimumHeight(pop: HTMLElement): number {
  const style = getComputedStyle(pop);
  const frame = ['paddingTop', 'paddingBottom', 'borderTopWidth', 'borderBottomWidth'] as const;
  let height = frame.reduce((sum, key) => sum + (Number.parseFloat(style[key]) || 0), 0);
  for (const element of pop.querySelectorAll<HTMLElement>(
    '.postshelf-account, [data-picker-header], [data-popover-footer]',
  )) {
    const style = getComputedStyle(element);
    height += element.offsetHeight + (Number.parseFloat(style.marginTop) || 0)
      + (Number.parseFloat(style.marginBottom) || 0);
  }
  return height + 4 * CONTROL_HEIGHT;
}

/** 初回の表示側を保ち、ボタンから 4px の位置で空きに合わせて高さを変える */
function position(pop: HTMLElement, r: DOMRect, placement?: Placement): Placement {
  const vw = document.documentElement.clientWidth || window.innerWidth;
  const vh = document.documentElement.clientHeight || window.innerHeight;
  if (!placement) {
    // 制約前の高さを使う。一覧が長くても、選んだ側は開いている間に入れ替えない。
    pop.style.maxHeight = 'none';
    const naturalHeight = pop.offsetHeight;
    const below = availableHeight('below', r, vh);
    const above = availableHeight('above', r, vh);
    let side: Placement['side'];
    if (naturalHeight <= below) side = 'below';
    else if (naturalHeight <= above) side = 'above';
    else if (Math.max(below, above) < minimumHeight(pop)) side = 'center';
    else side = below >= above ? 'below' : 'above';
    let available = vh - 16;
    if (side === 'below') available = below;
    else if (side === 'above') available = above;
    placement = { side, maxHeight: Math.max(0, available), naturalHeight };
  }
  pop.style.boxSizing = 'border-box';
  const available = availableHeight(placement.side, r, vh);
  const maxHeight = placement.side === 'center' ? available : Math.min(placement.maxHeight, available);
  pop.style.maxHeight = `${Math.max(0, maxHeight)}px`;
  const w = pop.offsetWidth;
  const h = pop.offsetHeight;
  const centered = placement.side === 'center';
  const desiredLeft = centered ? (vw - w) / 2 : r.left + r.width / 2 - w / 2;
  const left = Math.min(Math.max(8, desiredLeft), Math.max(8, vw - w - 8));
  let desiredTop = r.bottom + 4;
  if (centered) desiredTop = (vh - h) / 2;
  else if (placement.side === 'above') desiredTop = r.top - 4 - h;
  pop.style.left = `${left}px`;
  pop.style.top = `${desiredTop}px`;
  return placement;
}

/** 開いている間だけ位置を追従し、元の投稿を追えなくなったら共通の処理で閉じる */
function trackPopover(pop: HTMLElement, article: Element, anchor: HTMLElement, tweetId: string | null): void {
  const placement = position(pop, anchor.getBoundingClientRect());
  let pendingFrame: number | null = null;
  let resizePending = false;
  // 上部・下部の高さは、開いたときと、それらの大きさが変わったときだけ測る (スクロールの毎フレームで測り直さない)。
  // ResizeObserver が無い環境では、従来どおり毎回測る。
  let cachedMinimum: number | null = null;
  const chromeObserver = typeof ResizeObserver === 'undefined'
    ? undefined
    : new ResizeObserver(() => {
      cachedMinimum = null;
    });
  if (chromeObserver) {
    for (const part of pop.querySelectorAll('.postshelf-account, [data-picker-header], [data-popover-footer]')) {
      chromeObserver.observe(part);
    }
  }
  const currentMinimum = () => {
    if (!chromeObserver) return minimumHeight(pop);
    cachedMinimum ??= minimumHeight(pop);
    return cachedMinimum;
  };
  const update = () => {
    pendingFrame = null;
    const recenter = resizePending;
    resizePending = false;
    const r = anchor.getBoundingClientRect();
    const vh = document.documentElement.clientHeight || window.innerHeight;
    // X が投稿の要素を別の投稿に再利用する可能性は、実機未確認の推測。
    if (
      !anchor.isConnected
      || !article.contains(anchor)
      || tweetIdOf(article) !== tweetId
      || r.bottom < 0
      || r.top > vh
    ) {
      closePopovers();
      return;
    }
    if (placement.side !== 'center') {
      const threshold = Math.min(currentMinimum(), placement.naturalHeight);
      if (availableHeight(placement.side, r, vh) < threshold) {
        closePopovers();
        return;
      }
    }
    if (placement.side !== 'center' || recenter) position(pop, r, placement);
  };
  const schedule = () => {
    if (pendingFrame === null) pendingFrame = window.requestAnimationFrame(update);
  };
  const onResize = () => {
    // 同じフレームに scroll も来ても、中央メニューの再配置を取りこぼさない。
    cachedMinimum = null; // 幅が変わると、上部・下部の折り返しで高さも変わる
    resizePending = true;
    schedule();
  };
  window.addEventListener('scroll', schedule, { capture: true, passive: true });
  window.addEventListener('resize', onResize);
  stopTracking = () => {
    window.removeEventListener('scroll', schedule, true);
    window.removeEventListener('resize', onResize);
    chromeObserver?.disconnect();
    if (pendingFrame !== null) window.cancelAnimationFrame(pendingFrame);
  };
}

export function installGlobalHandlers(): () => void {
  const unaccount = subscribeAccount(() => closePopovers()); // アカウントが切り替わったら閉じる (開き直すと新しいアカウントで開く)
  // 開いているポップオーバーが無いときは、クリック・キー入力のたびに DOM を探さず即座に戻る
  const onClick = (e: MouseEvent) => {
    if (!stopTracking) return;
    if (!(e.target as Element)?.closest?.(`.${POP_CLASS}`)) closePopovers();
  };
  const onKeydown = (e: KeyboardEvent) => {
    if (!stopTracking) return;
    if (e.key === 'Escape') closePopovers();
  };
  document.addEventListener('click', onClick);
  document.addEventListener('keydown', onKeydown);
  return () => {
    unaccount();
    document.removeEventListener('click', onClick);
    document.removeEventListener('keydown', onKeydown);
    closePopovers();
  };
}
