/**
 * ブックマークの自動取り込み (v15-B-1)。「自動スクロールで大量取得しない」の例外 (CLAUDE.md の「守ること」を参照)。
 *
 * 守る条件 (この条件を満たさない自動化は入れない):
 *  - ユーザーが、確認ダイアログ (x.com の上、または管理画面) で同意して「始める」を押したときだけ動く (コマンドに consent: true が要る)。
 *    インストール直後・アカウント切替直後・ページを開いただけでは始まらない。
 *  - x.com の非公開 API / GraphQL は呼ばない。fetch / XMLHttpRequest も使わない。
 *    ユーザーが見ているページを、ユーザーの代わりにスクロールして、画面に出たポストの DOM を読むだけ。
 *  - 速度を抑える (待ち時間を入れる)。いつでも一時停止・停止できる。X が制限やエラーを出したら自動で止める。
 *  - 再開は、ユーザーが押したときだけ (「15 分後に再開する」も、押したときだけ予約される)。
 *
 * 実機未確認 (docs/MANUAL_TEST.md): X の一覧の仮想化への追従、終わりの判定、制限・エラー表示のセレクタ。
 * 判定の条件は定数にして、調整しやすくしてある。
 */
import {
  bookmarkListIndex, hasTweetStatusLink, isBookmarksPath, isProfileImageUrl, queryAllFirst, queryFirst,
  timelineLoading, TWEET_ID_ATTRIBUTES,
} from '../shared/selectors';
import {
  clearCollectCommand, clearCollectRun, getCollectRun, getSettings, onCollectCommand, onCollectRunChanged, peekCollectCommand, saveCollectRun, setCollectOffer,
  type CollectCap, type CollectCommand, type CollectReason, type CollectRun, type CollectSpeed,
} from '../shared/settings';
import {
  addCollected, fillMissing, getSavedIds, missingFields, onDataChanged, repairCollected, type BookmarkAddition,
} from '../shared/storage';
import { requestFullTextBatch } from '../shared/cacheRequest';
import { COLLECT_BATCH_SIZE } from '../shared/ordering';
import { getCurrentAccount, subscribeAccount } from './account';
import { pathListeners } from './collect';
import { ensureContextValid, onContextInvalidated } from './context';
import { extractTweet, fillSource, hasPending, tweetIdentity, tweetIdOf, type Extracted } from './snapshot';
import { SettleDiagnosis } from './settleDiagnosis';

/** スクロールごとの待ち時間 (ミリ秒) の範囲 */
export const SPEED_RANGES: Record<CollectSpeed, [number, number]> = { slow: [2000, 4000], normal: [1000, 2500] };
/** スクロール後の待ちの下限 (v32)。実際の下限は、この値から 1.5 倍までの乱数 (上限 = 速度ごとの待ちの範囲を超えない) */
export const WAIT_FLOORS: Record<CollectSpeed, number> = { slow: 800, normal: 400 };
/** 下限を過ぎたあと、新しいポストを調べる間隔。この刻みで一時停止・停止にも反応する */
export const WAIT_STEP_MS = 100;
/** 画面の高さのこの割合ずつスクロールする */
export const SCROLL_RATIO = 0.8;
/** 新しいポスト (取り込み済みを含む) が、この回数続けて出なかったら、終わりとみなす (読み込み中の表示が無いとき)。実機未確認 */
export const END_STREAK = 5;
/** 新しいポストが、この件数たまるごとに保存する (一時停止・終了のときにも保存する) */
export const FLUSH_EVERY = COLLECT_BATCH_SIZE;
export const COUNTDOWN_SECONDS = 3;
/** スクロールのあと、読み込み中の表示が消えるのを待つ上限と確認の間隔 */
export const LOAD_WAIT_MS = 8000;
export const LOAD_POLL_MS = 500;
/**
 * 読み込み中 (メディア・アイコン) のポストを待つ上限 (1 ポストあたりの合計) と、読み直しの間隔 (最小 + 乱数)。
 * 待つのは、読み込み中のポストがあるときだけ。スクロールの間隔や量は変えない
 */
export const SETTLE_MAX_MS = 8000;
// 新しい X では遅延読み込みの画像や動画の poster がスクロールまで現れないことがある (推測)。
// 画面全体を止めず、次画面での読み直しに回す。通常のスクロール間隔と下端の読み込み待ちは別に保つ。
const INLINE_TIME_SETTLE_MS = 1200;
export const SETTLE_POLL_MS = 300;
export const SETTLE_POLL_JITTER_MS = 200;
/** 「15 分後に再開する」の待ち時間 */
export const LIMIT_RESUME_MS = 15 * 60 * 1000;
/** 動かない (scrollY が増えない) うえに新しいポストも出ない状態がこの回数続いたら、読み込み中の表示があっても終わりとみなす */
export const STALL_END = 3;
/** 「止めない」を選んだときの、一度の取り込みの時間の上限 */
export const MAX_RUN_MS = 2 * 60 * 60 * 1000;
/** 開始のコマンドが有効な時間 (これより古いコマンドは捨てる) */
export const COMMAND_TTL_MS = 2 * 60 * 1000;
export const ACCOUNT_WAIT_MS = 15_000;

export interface CollectState extends CollectRun {
  /** countdown の残り秒 */
  countdown?: number;
  /** 「15 分後に再開する」を予約したときの再開時刻 */
  resumeAt?: number;
}

/** 保存へ渡す、画面に出た順の 1 件。snapshot が無いものは、保存済みの基準 (並び順を決めるためだけに使う) */
export type SeqEntry = Pick<Extracted, 'tweetId' | 'listIndex'> & { snapshot?: Extracted['snapshot'] };

export interface CollectDeps {
  now(): number;
  sleep(ms: number): Promise<void>;
  random(): number;
  scrollBy(px: number): void;
  scrollToTop(): void;
  /** いまのスクロール位置 (動かなくなったことの判定用) */
  scrollY(): number;
  viewportHeight(): number;
  visible(excluded?: ReadonlySet<string>, only?: ReadonlySet<string>, reread?: ReadonlySet<string>): Extracted[];
  /** 解析を省いた既読も含め、直前の visible での位置を返す (診断用)。 */
  visiblePosition?(tweetId: string): number | undefined;
  /** 画面に、seen にまだ無いポストがあるか (ID だけを軽く読む。スナップショットは作らない)。無ければ、待ちは上限まで */
  hasUnseen(seen: ReadonlySet<string>): boolean;
  isLoading(): boolean;
  hasLimit(): boolean;
  /** /i/history のブックマークのタブか (/i/history/likes などは false) */
  pageOk(): boolean;
  isHidden(): boolean;
  accountId(): string | null;
  /** アカウントの判定を待つための通知。ポーリングはしない。 */
  subscribeAccount?(cb: () => void): () => void;
  /** 保存先は取り込みを始めたアカウント (state.accountId)。画面の現在のアカウントではない */
  repair?: typeof repairCollected;
  savedIds(accountId: string): Promise<Set<string>>;
  /** 保存データが (他の場所で) 変わったら呼ばれる。解除関数を返す */
  onDataChanged?(cb: () => void, added: (items: readonly BookmarkAddition[]) => void): () => void;
  /** 保存してある取り込みの記録 (owner / commandId の確認用) */
  loadRun?(): Promise<CollectRun | null>;
  /** seq = 前回の保存以降に画面に出た順のポスト (先頭は、保存済みの印のことがある)。保存の savedAt は一覧での位置から決める (ordering.ts) */
  addCollected(seq: SeqEntry[], startedAt: number, accountId: string): Promise<number | { skipped: string[] }>;
  /** 時間切れで保存したポストの欠けだけを補う。省略時は保存層の fillMissing を使う */
  fillMissing?(items: Parameters<typeof fillMissing>[0], accountId: string): Promise<number>;
  saveRun(run: CollectRun): Promise<void>;
  clearRun(): Promise<void>;
}

/** hasUnseen の走査を省く間、DOM の変化を見張る時間。この間 probe が無ければ見張りをやめる */
const PROBE_WATCH_IDLE_MS = 1000;

/**
 * 画面に seen に無いポストがあるか。待ちの間 (100ms ごと) に同じ DOM を何度も走査しないよう、
 * 「無かった」結果は、DOM に変化が無く seen も増えていなければ使い回す (変化の検知は MutationObserver。
 * 通知前の変更も takeRecords で回収する)。見張りは使われなくなると外す。
 */
export function createUnseenProbe(
  getRoot: () => Document,
  scan: (seen: ReadonlySet<string>) => boolean,
  idleMs = PROBE_WATCH_IDLE_MS,
): (seen: ReadonlySet<string>) => boolean {
  let observer: MutationObserver | null = null;
  let idleTimer: ReturnType<typeof setTimeout> | undefined;
  let cleanSeen: ReadonlySet<string> | null = null;
  let cleanSize = -1;
  const stopWatching = () => {
    observer?.disconnect();
    observer = null;
    cleanSeen = null;
  };
  return (seen) => {
    clearTimeout(idleTimer);
    idleTimer = setTimeout(stopWatching, idleMs);
    const changed = observer ? observer.takeRecords().length > 0 : true;
    if (!changed && cleanSeen === seen && cleanSize === seen.size) return false;
    const root = typeof MutationObserver === 'function' ? getRoot() : null;
    if (!observer && root) {
      observer = new MutationObserver(() => {
        cleanSeen = null;
      });
      observer.observe(root, {
        childList: true,
        subtree: true,
        attributes: true,
        attributeFilter: TWEET_ID_ATTRIBUTES,
      });
    }
    const found = scan(seen);
    cleanSeen = found || !observer ? null : seen;
    cleanSize = seen.size;
    return found;
  };
}

export function defaultDeps(): CollectDeps {
  const positions = new Map<string, number>();
  const probeUnseen = createUnseenProbe(() => document, (seen) => queryAllFirst(document, 'tweet').els.some((a) => {
    const id = tweetIdOf(a);
    return !!id && !seen.has(id);
  }));
  return {
    now: () => Date.now(),
    sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
    random: () => Math.random(),
    scrollBy: (px) => window.scrollBy({ top: px, left: 0, behavior: 'instant' as ScrollBehavior }),
    scrollToTop: () => window.scrollTo({ top: 0, left: 0, behavior: 'instant' as ScrollBehavior }),
    scrollY: () => window.scrollY,
    viewportHeight: () => window.innerHeight,
    visible: (excluded, only, reread) => {
      positions.clear();
      const items = new Map<string, Extracted>();
      for (const article of queryAllFirst(document, 'tweet').els) {
        const identity = tweetIdentity(article);
        if (!identity) continue;
        const id = identity.tweetId;
        if (!positions.has(id)) positions.set(id, positions.size + 1);
        if (excluded?.has(id) && !reread?.has(id)) continue;
        if (only && !only.has(id)) continue;
        const item = extractTweet(article, identity);
        if (!item) continue;
        const index = bookmarkListIndex(article, item.tweetId);
        if (index !== undefined) item.listIndex = index;
        items.set(item.tweetId, item);
      }
      return [...items.values()];
    },
    visiblePosition: (id) => positions.get(id),
    hasUnseen: probeUnseen,
    isLoading: () => timelineLoading(document),
    hasLimit: () => !!queryFirst(document, 'xError'),
    pageOk: () => isBookmarksPath(location.pathname),
    isHidden: () => document.visibilityState === 'hidden',
    accountId: () => getCurrentAccount()?.id ?? null,
    subscribeAccount: (cb) => subscribeAccount(cb),
    savedIds: (accountId) => getSavedIds(accountId),
    onDataChanged: (cb, added) => onDataChanged(cb, 'ignore', added),
    loadRun: async () => {
      const run = await getCollectRun();
      return run?.serverBinding ? null : run;
    },
    addCollected: (seq, startedAt, accountId) => addCollected(seq, startedAt, accountId),
    fillMissing,
    saveRun: (run) => saveCollectRun(run),
    clearRun: () => clearCollectRun(),
  };
}

/** 実行中の「いま ○○ ごろ」に使う、直近の投稿日時の件数 */
const RECENT_POSTS = 10;

// 新しい X の遅延読み込みでは、画面外のアイコンがスクロールまで描画されないことがある (実機未確認)。
// 新規保存には URL だけで足りる。既存データの補完では従来どおり読み込み完了を求める。
function needsSettle(item: Extracted): boolean {
  if (!item.inlineTimeLink) return hasPending(item);
  return !!(item.mediaPending
    || (item.avatarPending && !isProfileImageUrl(item.snapshot.avatar))
    || (item.quoteAvatarPending && !isProfileImageUrl(item.snapshot.quote?.avatar)));
}
type StartCommand = Pick<CollectCommand, 'consent' | 'speed' | 'cap' | 'countdown' | 'accountId'> & { id?: string };

export class AutoCollector {
  state: CollectState | null = null;
  private token = 0;
  private resumeToken = 0;
  private seen = new Set<string>();
  /** 前回の保存以降に画面に出た順のポスト。先頭は、保存済みの印 (ID だけ。並び順の基準) のことがある */
  private seq: SeqEntry[] = [];
  private pending: Extracted[] = [];
  /** 未保存の、読み込み中の項目があるポスト。settle で読み込みを待ち、最後に読めた値を持つ。一時停止・停止のときは、その値で保存する */
  private mediaRetry = new Map<string, Extracted>();
  /** DOM から消えたポストの最後の値。次画面で再取得し、終了時には必ず保存へ戻す */
  private vanishedRetry = new Map<string, Extracted>();
  /** 初回を含め 2 回消えたら保存する。再開をまたいでも回数をリセットしない */
  private vanishAttempts = new Set<string>();
  /** 読み直し待ちを seq から外しても一覧の位置を保持する。保存データには足さない */
  private positions = new Map<string, number>();
  private nextPosition = 0;
  /** 8 秒待っても pending だった ID。次の画面で 1 回だけ確認し、保存はしない */
  private timedOut = new Set<string>();
  // 保存済みで一覧の本文がまだ空のものだけ、画面に残っている間は再確認する。スクロールは待たせない。
  private pendingText = new Set<string>();
  private diagnosis = new SettleDiagnosis(() => this.d.now());
  private streak = 0;
  /** 上限の数え始め (再開のたびに、その時点の imported から数え直す) */
  private base = 0;
  /** ページの再読み込みのあとなので、再開は一覧の先頭からやり直す */
  private rewind = false;
  /** この取り込みで取り込んだ、たたまれた (truncated) ポストの ID。終わってから、全文の取得を依頼する (v24) */
  private truncatedIds: string[] = [];
  /** ページの再読み込みなどで、保存してある取り込みを引き継いだ。それまでの分のたたまれたポストの ID は、このタブには残っていない */
  private adopted = false;
  /** 直近に読んだ投稿日時 (最大 RECENT_POSTS 件。保存しない) */
  private recent: string[] = [];
  private flushing: Promise<void> = Promise.resolve();
  private listeners = new Set<(s: CollectState | null) => void>();
  /** このタブの ID。保存データの取り込みの記録 (collectRun) に owner として残し、複数のタブで同じ取り込みを動かさない (v18) */
  readonly owner = `t_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 10)}`;
  /** 保存済みのポストの ID。開始のときに 1 回だけ読み、あとは自分が保存した分を足す。他の場所で変更があったら読み直す (null = 未読み込み) */
  private saved: Set<string> | null = null;
  /** 読み出し中の変更通知で、古い保存済み ID をキャッシュへ戻さないための世代 */
  private dataGeneration = 0;
  /** 自分の保存の最中か (その間の変更の通知は、保存が終わってから回収する) */
  private writing = false;
  /** 書き込み中の通知には別画面の変更も含まれるため、終了後に保存済み ID を捨てる */
  private dataChangedWhileWriting = false;
  /** 動かない (scrollY が増えない) うえに新しいポストも出ない回数 */
  private stalled = 0;
  private moved = true;
  /** この区間 (開始 / 再開) の始まり。「止めない」のときの時間の上限の基準 */
  private segmentStart = 0;
  private starting = false;
  private cancelAccountWait: (() => void) | null = null;

  get waitingForAccount(): boolean {
    return this.cancelAccountWait !== null;
  }

  /** 判定の通知と期限だけで待つ。停止・ページ移動・非表示では待機を解いて、同じ開始を取り消す。 */
  private waitForAccount(token: number): Promise<string | null> {
    return new Promise((resolve) => {
      let done = false;
      let off = () => {};
      const finish = (id: string | null, cancelled = false) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        off();
        pathListeners.delete(cancel);
        document.removeEventListener('visibilitychange', check);
        window.removeEventListener('pagehide', cancel);
        this.cancelAccountWait = null;
        if (cancelled && token === this.token) this.token++;
        resolve(id);
      };
      const cancel = () => finish(null, true);
      const check = () => {
        if (token !== this.token || !this.d.pageOk() || this.d.isHidden()) return cancel();
        const id = this.d.accountId();
        if (id) finish(id);
      };
      const timer = setTimeout(() => {
        check();
        finish(null);
      }, ACCOUNT_WAIT_MS);
      this.cancelAccountWait = cancel;
      pathListeners.add(cancel);
      document.addEventListener('visibilitychange', check);
      window.addEventListener('pagehide', cancel);
      off = (this.d.subscribeAccount ?? subscribeAccount)(check);
      if (done) off();
      else check(); // 購読の直前に判定された場合も拾う
    });
  }

  constructor(private d: CollectDeps) {
    d.onDataChanged?.(() => {
      this.dataGeneration++;
      if (this.writing) this.dataChangedWhileWriting = true;
      else this.saved = null;
    }, (items) => {
      // 読み込み途中の一覧は世代が変わるので再取得する。確定済みなら他タブからの追加も反映する。
      this.dataGeneration++;
      if (!this.saved) return;
      for (const { accountId, tweetId } of items) {
        if (accountId === this.state?.accountId) this.saved.add(tweetId);
      }
    });
  }

  subscribe(cb: (s: CollectState | null) => void): () => void {
    this.listeners.add(cb);
    return () => this.listeners.delete(cb);
  }

  private emit(persist = true): void {
    const s = this.state;
    if (s && persist && s.status !== 'countdown') {
      const { countdown: _c, resumeAt: _r, ...run } = s;
      void this.d.saveRun({ ...run, owner: this.owner, updatedAt: this.d.now() }).catch(() => {});
    }
    this.listeners.forEach((l) => l(s ? { ...s } : null));
  }

  private refuse(reason: CollectReason, accountId: string, speed: CollectSpeed, cap: CollectCap): false {
    this.state = { status: 'stopped', accountId, startedAt: this.d.now(), imported: 0, skipped: 0, failed: 0, speed, cap, reason, updatedAt: this.d.now() };
    this.emit();
    return false;
  }

  /** 開始。同意 (consent) の無いコマンド、ブックマークのタブ以外、アカウントを判定できない / 違うときは始めない */
  async start(cmd: StartCommand): Promise<boolean> {
    if (cmd.consent !== true) return false;
    if (this.starting || (this.state && ['countdown', 'running'].includes(this.state.status))) return false;
    if (!this.d.pageOk() || this.d.isHidden()) return false;
    this.starting = true;
    try {
      return await this.startConfirmed(cmd);
    } finally {
      this.starting = false;
    }
  }

  private async startConfirmed(cmd: StartCommand): Promise<boolean> {
    const token = ++this.token;
    this.resumeToken++;
    const speed = cmd.speed ?? 'slow';
    const cap = cmd.cap ?? 300;
    const account = this.d.accountId() ?? await this.waitForAccount(token);
    if (token !== this.token || !this.d.pageOk() || this.d.isHidden()) return false;
    if (!account) return this.refuse('refused-unknown', cmd.accountId ?? '', speed, cap);
    if (cmd.accountId && cmd.accountId !== account) return this.refuse('refused-account', account, speed, cap);

    // 同じ開始コマンドを、複数のタブが同時に受け取っても、始めるのは 1 つだけ (先に印を付けたほう)
    if (cmd.id) {
      const cur = await this.d.loadRun?.().catch(() => null);
      if (cur?.commandId === cmd.id && cur.owner && cur.owner !== this.owner) return false;
    }
    if (token !== this.token || !this.d.pageOk() || this.d.isHidden()) return false;
    const waitCountdown = cmd.countdown !== false;
    this.state = {
      status: waitCountdown ? 'countdown' : 'running',
      accountId: account,
      startedAt: this.d.now(),
      imported: 0,
      skipped: 0,
      failed: 0,
      speed,
      cap,
      ...(waitCountdown ? { countdown: COUNTDOWN_SECONDS } : {}),
      updatedAt: this.d.now(),
      owner: this.owner,
      commandId: cmd.id,
    };
    if (cmd.id && !(await this.claim())) {
      this.state = null;
      this.emit(false);
      return false;
    }
    if (token !== this.token) return false;
    if (waitCountdown) {
      // 同意したあとの取り消し用に、開始の 3 秒前に表示する
      for (let sec = COUNTDOWN_SECONDS; sec > 0; sec--) {
        this.state.countdown = sec;
        this.emit(false);
        await this.d.sleep(1000);
        if (token !== this.token) return false;
        if (!this.d.pageOk() || this.d.isHidden()) {
          await this.stop();
          return false;
        }
      }
    }
    this.begin(token, true, true);
    return true;
  }

  /** 開始コマンドの ID と owner を保存データに書き、読み戻して自分のものか確かめる (同時に書いた別のタブがあれば、後から書いたほうが残る) */
  private async claim(): Promise<boolean> {
    const { countdown: _c, resumeAt: _r, ...run } = this.state!;
    try {
      await this.d.saveRun({ ...run, owner: this.owner, updatedAt: this.d.now() });
      const back = await this.d.loadRun?.();
      return !back?.owner || back.owner === this.owner;
    } catch {
      return true; // 記録できなくても、このタブでの取り込みは続ける
    }
  }

  /** rewind: 一覧の先頭から読み直す (開始と、ページの再読み込みのあとの再開)。そうでなければ、いまの位置から続ける */
  private begin(token: number, fresh: boolean, rewind: boolean): void {
    const s = this.state!;
    if (fresh) {
      this.diagnosis.reset();
      this.timedOut.clear();
      this.truncatedIds = [];
      this.adopted = false;
      s.startedAt = this.d.now();
      s.imported = 0;
      s.skipped = 0;
      s.failed = 0;
      s.oldestSeenPostDate = undefined;
      s.recentPostDate = undefined;
      this.recent = [];
    }
    s.status = 'running';
    s.reason = undefined;
    s.countdown = undefined;
    s.resumeAt = undefined;
    if (rewind) {
      this.resetPass();
      this.d.scrollToTop(); // 一覧の先頭から、同じ順にスクロールしていく (取り込み済みは読み飛ばす)
    }
    // 一時停止の最終保存後は seq の順だけで位置を復元できる。失敗して残った seq も順序を保つ。
    this.positions.clear();
    this.nextPosition = 0;
    for (const it of this.seq) this.positions.set(it.tweetId, this.nextPosition++);
    this.streak = 0;
    this.stalled = 0;
    this.moved = true;
    this.segmentStart = this.d.now();
    this.base = s.imported;
    this.emit();
    void this.loop(token);
  }

  private resetPass(): void {
    this.seen = new Set();
    this.pendingText.clear();
    this.seq = [];
    this.pending = [];
    this.mediaRetry.clear();
    this.vanishedRetry.clear();
    this.vanishAttempts.clear();
    this.positions.clear();
    this.streak = 0;
    this.rewind = false;
    this.saved = null; // 取り込みの開始のときに、保存済みの ID を 1 回読む
  }

  /**
   * 終わった・止めた・閉じたあとに、作業用の大きな集合を手放す (長く開いたタブに残さない。次の開始は resetPass で作り直す)。
   * seq は、最終保存 (flush) が末尾の 1 件だけに整理済みなので、ここでは触らない。
   */
  private releaseWork(): void {
    this.seen = new Set();
    this.pendingText.clear();
    this.vanishAttempts.clear();
    this.saved = null;
    this.recent = [];
  }

  private guard(): CollectReason | null {
    const s = this.state!;
    if (!this.d.pageOk()) return 'page';
    if (this.d.isHidden()) return 'hidden';
    const id = this.d.accountId();
    if (id && id !== s.accountId) return 'account';
    return null;
  }

  private delay(): number {
    const [min, max] = SPEED_RANGES[this.state!.speed];
    return Math.round(min + this.d.random() * (max - min));
  }

  /**
   * スクロール後の待ち (v32)。上限 (ceiling) は従来の delay()。下限 (floor〜floor×1.5 の乱数、ceiling 以内) を待ったあと、
   * 100ms ごとに新しいポストを調べ、あれば直ちに終える。出なければ ceiling まで待つ (従来と同じ)。
   * X が新しいポストをいつ DOM に出すかは実機未確認。
   */
  private async waitAfterScroll(alive: () => boolean): Promise<void> {
    const ceiling = this.delay();
    const probe = this.d.hasUnseen;
    const floor = Math.min(Math.round(WAIT_FLOORS[this.state!.speed] * (1 + 0.5 * this.d.random())), ceiling);
    const startedAt = this.d.now();
    let waited = 0;
    while (alive() && waited < ceiling) {
      const step = Math.min(WAIT_STEP_MS, waited < floor ? floor - waited : ceiling - waited);
      await this.d.sleep(step);
      // 描画などでタイマーが遅れた分を二重に待たない。時計が戻っても刻みは進める。
      waited = Math.max(waited + step, this.d.now() - startedAt);
      if (!alive() || waited >= ceiling) return;
      if (waited >= floor && probe.call(this.d, this.seen)) return;
    }
  }

  private async loop(token: number): Promise<void> {
    const alive = () => token === this.token;
    while (alive()) {
      const g = this.guard();
      if (g) return void (await this.pause(g));
      const fresh = await this.readVisible(token);
      if (!alive()) return;
      this.streak = fresh > 0 ? 0 : this.streak + 1;
      this.stalled = fresh === 0 && !this.moved ? this.stalled + 1 : 0;
      if (this.pending.length >= FLUSH_EVERY || (this.seq[0]?.listIndex === 0 && this.seq.length >= FLUSH_EVERY)) {
        await this.flush();
      }
      if (!alive()) return;
      this.emit();
      if (this.d.hasLimit()) return void (await this.pause('limit'));
      const s = this.state!;
      // 読み直し待ちも終了時には保存するため、上限の枠を空けない。
      if (s.cap > 0 && s.imported + this.vanishedRetry.size - this.base >= s.cap) {
        return void (await this.pause('cap'));
      }
      // 「止めない」でも、一度の取り込みの時間には上限を設ける
      if (s.cap === 0 && this.d.now() - this.segmentStart >= MAX_RUN_MS) return void (await this.pause('time'));
      // 読み込み中の表示が出たままでも、動かず新しいポストも出ない状態が続いたら、終わりとみなす (実機未確認)
      if ((this.streak >= END_STREAK && !this.d.isLoading()) || this.stalled >= STALL_END) return void (await this.finish());
      const y0 = this.d.scrollY();
      this.d.scrollBy(Math.round(this.d.viewportHeight() * SCROLL_RATIO));
      await this.waitAfterScroll(alive);
      if (!alive()) return;
      // X の一覧は下端で追加のポストを読み込む。読み込み中の表示が消えるまで (上限つきで) 待つ
      for (let waited = 0; alive() && waited < LOAD_WAIT_MS && this.d.isLoading(); waited += LOAD_POLL_MS) await this.d.sleep(LOAD_POLL_MS);
      this.moved = this.d.scrollY() > y0;
    }
  }

  /** 読み出し中に変更があれば最大 3 回まで読み直し、世代が揃う結果だけをキャッシュする。 */
  private async savedIdsFresh(accountId: string): Promise<Set<string>> {
    if (this.saved) return this.saved;
    for (let attempt = 1; ; attempt++) {
      const generation = this.dataGeneration;
      const saved = await this.d.savedIds(accountId);
      if (generation === this.dataGeneration) {
        this.saved = saved;
        return saved;
      }
      // 通知が続いても判定を進める。次に必要になったときは再び読み直す。
      if (attempt === 3) return saved;
    }
  }

  /** 画面に出ているポストを読む。X は画面外のポストを DOM から外す (仮想化) ので、スクロールのたびに読む。新しく見つけた件数を返す */
  private async readVisible(token: number): Promise<number> {
    const reread = this.pendingText.size ? new Set([...this.timedOut, ...this.pendingText]) : this.timedOut;
    const items = this.d.visible(this.seen, undefined, reread);
    // visible の内部位置は次の呼び出しで変わるため、await より前にこの画面の値を取る。
    const visiblePositions = new Map<string, number>();
    for (const [index, it] of items.entries()) {
      visiblePositions.set(it.tweetId, this.d.visiblePosition?.(it.tweetId) ?? index + 1);
    }
    // キャッシュがあれば待機せず、従来どおり同じ処理内で判定する。
    const saved = this.saved ?? await this.savedIdsFresh(this.state!.accountId);
    if (token !== this.token) return 0;
    const s = this.state!;
    await this.rereadTimedOut(items, saved, s.accountId);
    if (token !== this.token) return 0;
    const repairTargets: Parameters<typeof repairCollected>[0] = [];
    const nextPendingText = new Set<string>();
    for (const it of items) {
      if (!saved.has(it.tweetId)) continue;
      const wasSeen = this.seen.has(it.tweetId);
      if (wasSeen && !this.pendingText.has(it.tweetId)) continue;
      const hasText = !!it.snapshot.text.trim();
      if (!hasText) nextPendingText.add(it.tweetId);
      // 既読で本文の遅れ待ち中の投稿は、実際に本文が現れたときだけ再補完する。
      if (wasSeen && !hasText) continue;
      repairTargets.push(it);
    }
    this.pendingText = nextPendingText;
    if (repairTargets.length) {
      const repaired = await (this.d.repair ?? repairCollected)(repairTargets, s.accountId).catch(() => []);
      if (token !== this.token) return 0;
      this.truncatedIds.push(...repaired);
    }
    let fresh = 0;
    for (const it of items) {
      if (this.seen.has(it.tweetId)) continue; // 同じ取り込みの中で、同じポストを二重に数えない
      if (!this.positions.has(it.tweetId)) {
        // 仮想リストは上の行が遅れて DOM に入ることがある。行番号がなければ従来の検出順。
        const position = it.listIndex ?? this.nextPosition;
        this.positions.set(it.tweetId, position);
        this.nextPosition = Math.max(this.nextPosition, position + 1);
      }
      this.vanishedRetry.delete(it.tweetId);
      this.seen.add(it.tweetId);
      fresh++;
      const posted = it.snapshot.createdAt;
      if (posted && (!s.oldestSeenPostDate || posted < s.oldestSeenPostDate)) s.oldestSeenPostDate = posted;
      if (posted) {
        this.recent.push(posted);
        if (this.recent.length > RECENT_POSTS) this.recent.shift();
        const sorted = [...this.recent].sort(); // 偶数件のときは、真ん中の 2 件のうち古い方
        s.recentPostDate = sorted[Math.ceil(sorted.length / 2) - 1];
      }
      if (!saved.has(it.tweetId) && needsSettle(it)) {
        this.diagnosis.begin(it, visiblePositions.get(it.tweetId)!);
        this.mediaRetry.set(it.tweetId, it);
        this.insertSeq({ tweetId: it.tweetId }); // 保存前も画面に出た順序を保つ
        s.imported++; // 上限の数え方を変えず、保存だけを読み込みのあとへ回す
      } else if (saved.has(it.tweetId)) {
        this.insertSeq(it);
        s.skipped++;
      }
      else {
        this.diagnosis.checkUnflagged(it);
        this.insertSeq(it);
        this.pending.push(it);
        s.imported++;
      }
    }
    if (this.mediaRetry.size) await this.settle(token);
    return fresh;
  }

  /** 次画面へ回したポストも、最初に見えた一覧の位置へ戻す。 */
  private insertSeq(it: SeqEntry): void {
    const position = this.positions.get(it.tweetId)!;
    let low = 0;
    let high = this.seq.length;
    while (low < high) {
      const middle = Math.floor((low + high) / 2);
      if (this.positions.get(this.seq[middle].tweetId)! > position) high = middle;
      else low = middle + 1;
    }
    this.seq.splice(low, 0, it);
  }

  /** 下側の DOM が次のスクロールで戻る想定 (実機未確認の推測)。2 回目は再度外さず保存する。 */
  private deferVanished(it: Extracted): void {
    if (this.vanishAttempts.has(it.tweetId)) return this.acceptMedia(it);
    this.vanishAttempts.add(it.tweetId);
    this.vanishedRetry.set(it.tweetId, it);
    this.mediaRetry.delete(it.tweetId);
    this.seq = this.seq.filter((entry) => entry.tweetId !== it.tweetId);
    this.pending = this.pending.filter((entry) => entry.tweetId !== it.tweetId);
    this.seen.delete(it.tweetId);
    this.state!.imported--;
  }

  /** 時間切れの次の画面で、追加の待ちなしに 1 回だけ確認する。DOM に残る時期は実機未確認の推測。 */
  private async rereadTimedOut(items: Extracted[], saved: ReadonlySet<string>, accountId: string): Promise<void> {
    const sources: Parameters<typeof fillMissing>[0] = [];
    for (const it of items) {
      if (!this.timedOut.delete(it.tweetId) || needsSettle(it)) continue;
      const source = fillSource(it);
      if (saved.has(it.tweetId)) {
        sources.push({ tweetId: it.tweetId, snapshot: source });
      } else {
        // 20 件ごとの保存前にも次の画面で見える。保存間隔を保ち、seq と共有する保留内容の欠けだけを補う。
        const pending = this.pending.find((entry) => entry.tweetId === it.tweetId);
        const patch = pending ? missingFields(pending.snapshot, source) : null;
        if (pending && patch) pending.snapshot = { ...pending.snapshot, ...patch };
      }
    }
    if (sources.length) await (this.d.fillMissing ?? fillMissing)(sources, accountId).catch(() => 0);
  }

  /**
   * 保存に必要な項目が揃うか、待ち時間の上限に達するまで、短い間隔で画面を読み直す。
   * DOM に無いポストは最初の検知で次画面へ回す。リンクが残る読めない状態は最後の値で保存する。
   * 次画面への読み直し・2 回目の消失・終了時の保存は v54 の仕組みを使う。
   * 表のタブでは刻み、裏のタブではその周の実時間を予算に足す。表の固まりは予算に含めない。
   * 診断の waitedMs は従来どおり刻みの合計。
   * 一時停止・停止 (token の変化) では、待たずに戻る
   */
  private async settle(token: number): Promise<void> {
    this.diagnosis.screen();
    let waited = 0;
    let budget = 0;
    while (this.mediaRetry.size) {
      const startedAt = this.d.now();
      const step = SETTLE_POLL_MS + Math.round(this.d.random() * SETTLE_POLL_JITTER_MS);
      await this.d.sleep(step);
      waited += step;
      if (token !== this.token) return; // 残りは flush(true) が、最後に読めた値で保存する
      this.diagnosis.step(step);
      const waiting = new Set(this.mediaRetry.keys());
      const visible = new Map(this.d.visible(undefined, waiting).map((it) => [it.tweetId, it]));
      budget += this.d.isHidden() ? this.d.now() - startedAt : step;
      for (const [id, last] of [...this.mediaRetry]) {
        const current = visible.get(id);
        if (!current) {
          const reason = hasTweetStatusLink(document, id) ? 'unreadable' : 'removed';
          this.diagnosis.complete(id, 'vanished', reason, { disappearedAfterMs: waited });
          if (reason === 'removed') this.deferVanished(last);
          else this.acceptMedia(last);
        }
        else {
          const limit = current.inlineTimeLink ? INLINE_TIME_SETTLE_MS : SETTLE_MAX_MS;
          const pending = needsSettle(current);
          if (!pending || budget >= limit) {
            this.diagnosis.complete(id, pending ? 'timedOut' : 'resolved');
            if (pending) this.timedOut.add(id);
            this.acceptMedia(current);
          }
          else this.mediaRetry.set(id, current);
        }
      }
    }
  }

  private acceptMedia(it: Extracted): void {
    this.mediaRetry.delete(it.tweetId);
    const at = this.seq.findIndex((entry) => entry.tweetId === it.tweetId);
    if (at >= 0) this.seq[at] = it;
    this.pending.push(it);
  }

  /**
   * たまった新しいポストを保存する (一覧の位置から savedAt を決める)。保存は 1 つずつ順に行う。
   * 保存できなかった分は pending に戻し、次の保存で (seq ごと) もう一度保存する。
   * 「失敗」に数えるのは、final (一時停止・停止・完了の保存) でも保存できなかった分だけ。
   */
  private flush(final = false): Promise<void> {
    this.flushing = this.flushing.then(async () => {
      if (!this.state) return;
      if (final) {
        for (const it of this.vanishedRetry.values()) {
          this.insertSeq(it);
          this.pending.push(it);
          this.seen.add(it.tweetId);
          this.state.imported++;
        }
        this.vanishedRetry.clear();
      }
      // 停止時には追加の読み取りをせず、保留していた最初の内容も保存する。
      if (final) for (const it of this.mediaRetry.values()) {
        this.diagnosis.complete(it.tweetId, 'forced');
        this.acceptMedia(it);
      }
      // 読み直し待ちより後ろを先に保存すると、戻ったポストの savedAt が逆転する。
      let firstVanished = Infinity;
      for (const id of this.vanishedRetry.keys()) firstVanished = Math.min(firstVanished, this.positions.get(id)!);
      // 消失待ちが無ければ、一時停止で解放済みの位置は参照しない。
      const deferredAt = this.seq.findIndex((it) =>
        this.mediaRetry.has(it.tweetId)
          || (firstVanished !== Infinity && this.positions.get(it.tweetId)! > firstVanished),
      );
      const sent = deferredAt < 0 ? this.seq : this.seq.slice(0, deferredAt);
      const ready = new Set(sent.map((it) => it.tweetId));
      const batch = this.pending.filter((it) => ready.has(it.tweetId));
      this.pending = this.pending.filter((it) => !ready.has(it.tweetId));
      this.writing = true;
      try {
        // 新規がなくても、先頭から確認できた保存済みの並びは最初の一括保存分だけ照合する。
        let skipped: Set<string> | undefined;
        if (batch.length) {
          const result = await this.d.addCollected(sent, this.state.startedAt, this.state.accountId);
          if (typeof result === 'object') skipped = new Set(result.skipped);
        } else if (sent[0]?.listIndex === 0 && sent[1]?.listIndex === 1) {
          const head = sent.slice(0, FLUSH_EVERY).map(({ tweetId, listIndex }) => ({ tweetId, listIndex }));
          await this.d.addCollected(head, this.state.startedAt, this.state.accountId);
        }
        for (const it of batch) {
          if (skipped?.has(it.tweetId)) {
            this.state.imported--;
            this.state.skipped++;
            continue;
          }
          this.saved?.add(it.tweetId);
          if (it.snapshot.truncated) this.truncatedIds.push(it.tweetId); // 全文の要求は、保存できたものだけ
        }
        // 保存できた分は、いちばん下の 1 件の ID だけ残して捨てる (次の保存の並び順の基準。メモリを増やさず、保存も差分だけにする)
        const last = sent[sent.length - 1];
        if (last) this.seq = [{ tweetId: last.tweetId }, ...this.seq.slice(sent.length)];
        // 並び順の基準・未保存・読み直し待ち以外の位置は今後参照しない。
        const retained = new Set(this.seq.map((it) => it.tweetId));
        for (const id of this.vanishedRetry.keys()) retained.add(id);
        for (const id of this.positions.keys()) {
          if (!retained.has(id)) {
            this.positions.delete(id);
          }
        }
      } catch {
        if (final) {
          this.state.failed += batch.length;
          this.state.imported -= batch.length;
        } else this.pending = [...batch, ...this.pending];
      } finally {
        this.writing = false;
        if (this.dataChangedWhileWriting) {
          this.dataChangedWhileWriting = false;
          this.saved = null;
        }
      }
    });
    return this.flushing;
  }

  async pause(reason: CollectReason = 'user'): Promise<void> {
    const s = this.state;
    if (!s || s.status !== 'running') return;
    this.token++;
    await this.flush(true);
    this.positions.clear();
    s.status = reason === 'limit' ? 'limit' : 'paused';
    s.reason = reason;
    this.diagnosis.report();
    this.emit();
  }

  /** 再開 (ユーザーが押したときだけ)。ページの再読み込みのあとは、一覧の先頭からやり直す */
  async resume(): Promise<boolean> {
    const s = this.state;
    if (!s || !['paused', 'limit'].includes(s.status)) return false;
    if (!this.d.pageOk() || this.d.isHidden()) return false;
    const id = this.d.accountId();
    if (!id || id !== s.accountId) return false;
    const token = ++this.token;
    this.resumeToken++;
    this.begin(token, false, this.rewind);
    return true;
  }

  /** 「15 分後に再開する」: 押したときだけ予約される。待っている間も、停止できる */
  async resumeLater(ms = LIMIT_RESUME_MS): Promise<void> {
    const s = this.state;
    if (!s || !['paused', 'limit'].includes(s.status)) return;
    const my = ++this.resumeToken;
    s.resumeAt = this.d.now() + ms;
    this.emit(false);
    await this.d.sleep(ms);
    if (my !== this.resumeToken) return;
    if (!(await this.resume())) {
      // 予約の時刻に再開できなかった (タブが見えていない、など)。予約の表示を消し、止まったままにする (「再開」は押せる)
      s.resumeAt = undefined;
      this.emit(false);
    }
  }

  /** 停止 / ここで終了: そこまでの分は保存する */
  async stop(): Promise<void> {
    this.token++;
    this.resumeToken++;
    this.cancelAccountWait?.();
    const s = this.state;
    if (!s) return;
    if (s.status === 'countdown') {
      this.positions.clear();
      this.state = null;
      await this.d.clearRun().catch(() => {});
      this.emit(false);
      return;
    }
    if (['stopped', 'done'].includes(s.status)) return;
    await this.flush(true);
    this.positions.clear();
    this.releaseWork();
    s.status = 'stopped';
    this.timedOut.clear();
    s.reason = 'user';
    s.resumeAt = undefined;
    this.diagnosis.report();
    this.emit();
  }

  private async finish(): Promise<void> {
    const s = this.state!;
    this.token++;
    await this.flush(true);
    this.positions.clear();
    this.releaseWork();
    s.status = 'done';
    this.timedOut.clear();
    s.reason = undefined;
    this.diagnosis.report();
    this.emit();
  }

  /** パネルの「閉じる」。終わった状態を画面から消す (保存済みの記録は残す) */
  dismiss(): void {
    if (this.state && ['stopped', 'done'].includes(this.state.status)) {
      this.state = null;
      this.releaseWork();
      this.emit(false);
      void this.d.clearRun().catch(() => {}); // 終わった状態は、保存してある記録も消す (管理画面で開き直しても出ない)
    }
  }

  onHidden(): void {
    this.cancelAccountWait?.();
    if (this.state?.status === 'running') void this.pause('hidden');
  }

  onAccountChanged(id: string | null): void {
    const s = this.state;
    if (!s || !id || id === s.accountId) return;
    if (s.status === 'running') void this.pause('account');
  }

  /** ページを読み込み直したあと、前回の状態 (保存済み) を引き継ぐ。動いていたものは、止まっている扱いにする */
  adopt(run: CollectRun | null): void {
    if (!run || this.state) return;
    if (this.d.isHidden()) return; // 見えているタブだけが引き継ぐ (見えるようになったら onVisible)
    if (!['countdown', 'running', 'paused', 'limit'].includes(run.status)) return;
    this.state = { ...run, status: run.status === 'limit' ? 'limit' : 'paused', reason: run.status === 'limit' ? 'limit' : 'reload' };
    this.rewind = true;
    this.adopted = true;
    this.emit(); // owner を自分の ID に書き換えて保存する
  }

  /** タブが見えるようになった: まだ引き継いでいなければ、保存してある取り込みを引き継ぐ */
  onVisible(): void {
    if (this.state || !this.d.loadRun) return;
    void this.d.loadRun().then((run) => this.adopt(run)).catch(() => {});
  }

  /**
   * 保存してある取り込みの記録が変わった。別のタブが引き継いだ (owner が自分でない) なら、
   * 自分の取り込みを止めて状態を消し、パネルを閉じる。
   */
  onRunChanged(run: CollectRun | null): void {
    // 終わった状態の記録が (管理画面などで閉じられて) 消えたら、このタブのパネルも閉じる
    if (!run && this.state && ['stopped', 'done'].includes(this.state.status)) {
      this.state = null;
      return this.emit(false);
    }
    if (!this.state || !run?.owner || run.owner === this.owner) return;
    this.token++;
    this.resumeToken++;
    this.pending = [];
    this.mediaRetry.clear();
    this.state = null;
    this.timedOut.clear();
    this.vanishedRetry.clear();
    this.vanishAttempts.clear();
    this.positions.clear();
    this.emit(false);
  }

  /** 保存してある記録の owner が、このタブか (記録が無い / owner が無いときは、このタブ) */
  async ownsRun(): Promise<boolean> {
    const run = await (this.d.loadRun?.() ?? getCollectRun()).catch(() => null);
    if (!run?.owner || run.owner === this.owner) return true;
    this.onRunChanged(run);
    return false;
  }

  /**
   * 取り込みで保存できた、たたまれたポストの ID を渡して、空にする (終わった / 止めたあとに 1 回)。
   * 引き継いだあと (adopted) は、それまでの分の ID が無いので、scan: true を返す: 全文取得のキューを、保存データの truncated から作り足す。
   */
  takeTruncated(): { ids: string[]; scan: boolean } {
    const ids = this.truncatedIds;
    this.truncatedIds = [];
    const scan = this.adopted;
    this.adopted = false;
    return { ids, scan };
  }

  get needsRewind(): boolean {
    return this.rewind;
  }
}

// ---- 組み込み (content script) ----

let collector: AutoCollector | null = null;
export const getCollector = (): AutoCollector | null => collector;

/** manager からのコマンドを処理する。start は、同意の印 (consent) と新しさ (COMMAND_TTL_MS) を確かめる */
type Authorize = (binding: string, account?: string) => Promise<boolean>;

export async function handleCollectCommand(
  c: AutoCollector,
  d: Pick<CollectDeps, 'pageOk' | 'isHidden' | 'now'> & Partial<Pick<CollectDeps, 'accountId'>> = defaultDeps(),
  authorize?: Authorize,
): Promise<void> {
  const cmd = await peekCollectCommand();
  if (!cmd) return;
  if (d.now() - cmd.at > COMMAND_TTL_MS) return void (await clearCollectCommand());
  if (cmd.type === 'start') {
    // 見えていないタブ・ブックマーク以外のページでは取らない (開いたあとの遷移で、見えているタブが処理する)
    if (!d.pageOk() || d.isHidden() || !!authorize !== (cmd.serverBinding !== undefined)) return;
    // X がアカウント欄を描画した時に期限と登録を再確認する。それまで開始指示を消さない。
    if (authorize && !d.accountId?.()) return;
    await clearCollectCommand();
    const autoSettings = (await getSettings()).autoCollect;
    if (cmd.consent !== true || !autoSettings.enabled) return;
    if (authorize && !(await authorize(cmd.serverBinding!, cmd.accountId))) return;
    if (!d.pageOk() || d.isHidden()) return;
    await c.start({ ...cmd, countdown: cmd.countdown ?? autoSettings.countdown });
    return;
  }
  if (cmd.type === 'stop' && c.waitingForAccount) {
    await clearCollectCommand();
    await c.stop();
    return;
  }
  if (!c.state) return;
  if (!(await c.ownsRun())) return; // 取り込みを動かしているのは別のタブ。そのタブが実行する
  await clearCollectCommand();
  if (cmd.type === 'pause') await c.pause('user');
  else if (cmd.type === 'resume') await c.resume();
  else if (cmd.type === 'stop') await c.stop();
}

/** 取り込みが終わった (完了) とき、そのアカウントの案内を「済み」にする */
export async function markOfferDone(accountId: string): Promise<void> {
  await setCollectOffer(accountId, 'done').catch(() => {});
}

export function installAutoCollect(onState: (s: CollectState | null, c: AutoCollector) => void, d: CollectDeps = defaultDeps(),
  direct?: (account: string, ids: string[]) => void,
  authorize?: Authorize,
): AutoCollector {
  const c = new AutoCollector(d);
  collector = c;
  let lastStatus: string | undefined;
  c.subscribe((s) => {
    if (s?.status === 'done' && lastStatus !== 'done') void markOfferDone(s.accountId);
    // 終わった / 止めたあとに、取り込んだ分のうち、たたまれていたものの全文を取る (動いている間は取らない。件数の上限は background が 30 件にする)
    if ((s?.status === 'done' || s?.status === 'stopped') && lastStatus !== s.status) {
      const { ids, scan } = c.takeTruncated();
      if (direct) direct(s.accountId, ids);
      else requestFullTextBatch(s.accountId, ids, scan);
    }
    lastStatus = s?.status;
    onState(s, c);
  });
  const tick = () => {
    if (!ensureContextValid()) return;
    if (direct && !authorize) return;
    void handleCollectCommand(c, d, authorize).catch(() => {});
  };
  const onVisibility = () => {
    if (!ensureContextValid()) return;
    if (document.visibilityState === 'hidden') c.onHidden();
    else {
      c.onVisible();
      tick();
    }
  };
  document.addEventListener('visibilitychange', onVisibility);
  const unrun = onCollectRunChanged(() => {
    if (!ensureContextValid()) return;
    void getCollectRun().then((run) => c.onRunChanged(run)).catch(() => {});
  });
  const unaccount = subscribeAccount(a => {
    c.onAccountChanged(a?.id ?? null);
    if (authorize && a && d.pageOk() && !d.isHidden()) {
      c.onVisible();
      tick();
    }
  });
  const uncmd = onCollectCommand(tick);
  onContextInvalidated(() => {
    document.removeEventListener('visibilitychange', onVisibility);
    unrun();
    unaccount();
    uncmd();
  });
  void (d.loadRun?.() ?? getCollectRun())
    .then((run) => {
      if (!direct || authorize) c.adopt(run);
      tick();
    })
    .catch(() => {});
  return c;
}
