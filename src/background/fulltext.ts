/**
 * 長いポストの全文の取得 (v24)。CLAUDE.md の「守ること」の例外: 保存した時点で、たたまれたポストのページを裏のタブで開いて読む。
 *
 * 動かすのは「ポストのページを、裏のタブ (active: false) で開いて読んで閉じる」ことだけ。
 * タイムラインの「さらに表示」は押さない。いま見ているタブは移動も操作もしない。自動のスクロールもしない。
 *  - 既定は 4〜8 秒・1 タブ。「標準」は 2〜5 秒・1〜5 タブ。各ワーカーは自分のタブを閉じてから次まで間隔をあける
 *  - 全ワーカーでタブを開く間隔は 1 秒以上 (最初の起動もずらす)。1 件の待ちは 15 秒まで (4 タブ時は 20 秒、5 タブ時は 25 秒)
 *  - 自動取り込みの実行中は、開く直前に 5 秒おきに最大 360 回 (30 分) 待つ
 *  - X が制限や警告 (selectors の xError) を出したら全タブを閉じて止める。連続 3 件の失敗は全タブで合算し、成功で 0 に戻す。上限と止める条件は、速さの設定にかかわらず同じ。止めた理由は、設定の画面に出す
 *  - 同じポストの再試行は 1 時間に 1 回まで (自動のとき。設定の「いま取得する」は、ユーザーが押したので間隔を無視する)。飛ばした分は done に数えず skipped に数える
 * キューはメモリだけ (service worker が止まれば消える)。続きは、保存してある truncated のポストから作り直せる (設定の「いま取得する」)。
 * tabs の権限は使わない (chrome.tabs.create / remove / sendMessage は、権限なしで使える)。
 */
import type { Bookmark } from '../shared/models';
import type { Segment } from '../shared/segments';
import {
  clearLegacyFullTextTab,
  fullTextPlan,
  getLegacyFullTextTab,
  getCollectRun,
  getFullTextTab,
  getFullTextTries,
  getFullTextRun,
  getSettings,
  recordFullTextTry,
  saveFullTextRun,
  setFullTextTab,
  type FullTextKind, type FullTextRun, type FullTextStop, type FullTextPlan,
} from '../shared/settings';
import { fillMissing, getBookmarkOf, listTruncatedOf, refreshFullText, type FillView } from '../shared/storage';

export const GAP_MIN_MS = 4000;
export const GAP_MAX_MS = 8000;
export const TAB_TIMEOUT_MS = 15000;
export const POLL_MS = 1000;
/** content script 注入前の接続待ちのリトライ間隔 (X への通信は増やさない) */
export const CONNECT_POLL_MS = 200;
export const MAX_FAILURES = 3;
export const RETRY_MS = 60 * 60 * 1000;
export const AUTO_CAP = 30;
export const MANUAL_CAP = 50;

export interface FullTextItem {
  accountId: string;
  tweetId: string;
}
/** fill: 読んだ snapshot の、補える項目 (アイコンなど)。本文の更新とは別に、保存済みの空の項目へ入れる */
export type AskResult =
  | { ok: true; text: string; segments?: Segment[]; translated?: true; fill?: FillView }
  | { ok: false; reason: 'wait' | 'limit' };

export interface FullTextDeps {
  now(): number;
  sleep(ms: number): Promise<void>;
  random(): number;
  openTab(url: string): Promise<number>;
  /** 既存のスロット用裏タブを次の URL へ遷移して再利用する (未提供・利用不可なら false) */
  navigateTab?(id: number, url: string): Promise<boolean>;
  closeTab(id: number): Promise<void>;
  /** 開いたタブの content script に、全文を読ませる。まだ受け取れない (読み込み中) ときは例外 */
  ask(tabId: number, tweetId: string, item?: FullTextItem): Promise<AskResult>;
  /** タブの現在状態を読む。未実装なら undefined、タブが既に無ければ null */
  getTab?(id: number): Promise<{ active?: boolean; status?: string; url?: string; pendingUrl?: string } | null | undefined>;
  enabled(): Promise<boolean>;
  plan(): Promise<FullTextPlan>;
  collectActive(): Promise<boolean>;
  lookup(item: FullTextItem): Promise<Bookmark | undefined>;
  /** 取得中に登録が切り替わった場合は、古い要求を連続失敗に数えない。 */
  isCurrent?(item: FullTextItem): Promise<boolean>;
  /** 既に全文へ更新済みか (裏タブの content script 側が先に更新した場合を skip ではなく成功として扱う) */
  isFull?(item: FullTextItem): Promise<boolean>;
  /** サーバーでは本文と同時に読んだ補完項目を一つの未送信操作にまとめる。 */
  refreshWithFill?(item: FullTextItem, result: Extract<AskResult, { ok: true }>): Promise<boolean>;
  refresh(item: FullTextItem, full: { text: string; segments?: Segment[]; translated?: true }): Promise<boolean>;
  /** 読んだ snapshot の、補える項目を保存済みの空の項目へ入れる。本文の更新が失敗しても行う */
  fill(item: FullTextItem, view: FillView): Promise<number>;
  tries(): Promise<Record<string, number>>;
  recordTry(key: string, now: number): Promise<void>;
  saveRun(r: FullTextRun): Promise<void>;
  setTab(id: number, present?: boolean): Promise<void>;
}

export function defaultDeps(): FullTextDeps {
  return {
    now: () => Date.now(),
    sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
    random: () => Math.random(),
    openTab: async (url) => {
      // 現在のウィンドウの末尾に開くことで、作業中タブの隣が詰まって動くのを避ける (tabs 権限不要)
      const existing = await chrome.tabs.query?.({ currentWindow: true }).catch(() => undefined);
      const opts: chrome.tabs.CreateProperties = { url, active: false };
      if (Array.isArray(existing)) opts.index = existing.length;
      const tab = await chrome.tabs.create(opts);
      if (tab.id === undefined) throw new Error('no tab id');
      return tab.id;
    },
    navigateTab: typeof chrome.tabs?.update === 'function'
      ? async (id, url) => {
        if (typeof chrome.tabs?.update !== 'function') return false;
        await chrome.tabs.update(id, { url });
        return true;
      }
      : undefined,
    closeTab: async (id) => void (await chrome.tabs.remove(id).catch(() => {})),
    ask: async (tabId, tweetId) =>
      (await chrome.tabs.sendMessage(tabId, { type: 'readFullText', tweetId, waitMs: 3000 })) as AskResult,
    getTab: async (id) => {
      if (typeof chrome.tabs?.get !== 'function') return undefined;
      try {
        return await chrome.tabs.get(id);
      } catch {
        return null;
      }
    },
    enabled: async () => (await getSettings()).fullText,
    plan: async () => fullTextPlan(await getSettings()),
    collectActive: async () => {
      const s = (await getCollectRun())?.status;
      return s === 'running' || s === 'countdown';
    },
    lookup: async (it) => {
      const bookmark = await getBookmarkOf(it.accountId, it.tweetId);
      return bookmark?.snapshot.truncated === true && !bookmark.archived ? bookmark : undefined;
    },
    isFull: async (it) => {
      const bookmark = await getBookmarkOf(it.accountId, it.tweetId);
      return !!bookmark && bookmark.snapshot.truncated !== true;
    },
    refresh: (it, full) => refreshFullText(it.accountId, it.tweetId, full),
    fill: (it, view) => fillMissing([{ tweetId: it.tweetId, snapshot: view }], it.accountId),
    tries: () => getFullTextTries(),
    recordTry: (key, now) => recordFullTextTry(key, now, RETRY_MS),
    saveRun: (r) => saveFullTextRun(r),
    setTab: (id, present) => setFullTextTab(id, present),
  };
}

const keyOf = (it: FullTextItem) => `${it.accountId}:${it.tweetId}`;

interface WorkerSlot { readyAt: number; task: Promise<void> | null; tabId: number | null }

export class FullTextQueue {
  private pending: FullTextItem[] = [];
  // 実行中の項目も含め、その取得の間は重複して取り出さない。
  private known = new Set<string>();
  private looping = false;
  private aborted = false;
  private userStopped = false;
  private finishing = false;
  private manual = new Set<string>();
  private run: FullTextRun = { running: false, kind: 'save', total: 0, done: 0, failed: 0, skipped: 0, updatedAt: 0 };
  private failures = 0;
  private plan: FullTextPlan | null = null;
  private slots: WorkerSlot[] = [];
  private workers = new Set<Promise<void>>();
  private admissions = new Set<Promise<void>>();
  private finished: Promise<void> = Promise.resolve();
  private publications: Promise<void> = Promise.resolve();
  private opening: Promise<unknown> = Promise.resolve();
  private lastOpen = -Infinity;
  private tabs = new Set<number>();
  /** 所有タブごとに許可する tweetId の集合 (遷移中は旧 ID と新 ID の両方を許し、別ポストへの手動遷移を検知する) */
  private tabTweets = new Map<number, ReadonlySet<string>>();
  private closing = new Map<number, Promise<void>>();
  /** navigateTab が利用可能か (tabs.update が無い環境では false にして毎回閉じる) */
  private canReuse = true;
  private cancelled: Promise<void> = Promise.resolve();
  private readCancelled: Promise<null> = Promise.resolve(null);
  private cancel = () => {};

  constructor(private d: FullTextDeps = defaultDeps()) {}
  get state(): FullTextRun { return { ...this.run }; }
  get busy(): boolean { return this.looping; }

  private publish(patch: Partial<FullTextRun> = {}): Promise<void> {
    // 状態の更新は await より前に行う。保存も同じ順番にし、古い進捗が後から上書きしない。
    this.run = { ...this.run, ...patch, updatedAt: this.d.now() };
    const snapshot = { ...this.run };
    this.publications = this.publications.then(() => this.d.saveRun(snapshot)).catch(() => {});
    return this.publications;
  }

  async enqueue(items: FullTextItem[], kind: FullTextKind): Promise<void> {
    if (items.length === 0) return;
    let admitted = () => {};
    if (this.looping && !this.aborted && !this.finishing) {
      let release!: () => void;
      const admission = new Promise<void>(resolve => { release = resolve; });
      this.admissions.add(admission);
      admitted = () => { this.admissions.delete(admission); release(); };
    }
    try {
      if (!(await this.d.enabled())) return;
      // 停止 / 終了済みの取得は待たせない。依頼は後始末のあとに受け付ける。
      if (this.userStopped || this.finishing || (this.looping && this.aborted)) admitted();
      while (this.userStopped || this.finishing || (this.looping && this.aborted)) await this.finished.catch(() => {});
      if (kind === 'manual') for (const it of items) this.manual.add(keyOf(it));
      const fresh = items.filter(it => {
        const key = keyOf(it);
        if (this.known.has(key)) return false;
        this.known.add(key);
        return true;
      });
      if (fresh.length === 0) return this.finished;
      this.pending.push(...fresh);
      if (!this.looping) {
        this.looping = true;
        this.aborted = false;
        this.failures = 0;
        this.cancelled = new Promise(r => { this.cancel = r; });
        this.readCancelled = this.cancelled.then(() => null);
        const published = this.publish({ running: true, kind, total: fresh.length, done: 0, failed: 0, skipped: 0, stopReason: undefined });
        // stop() が初期設定の読み込み中でも、この実行の終了を待てるよう先に登録する。
        this.finished = this.loop(published);
      } else {
        const published = this.publish({ total: this.run.total + fresh.length });
        this.startWorkers();
        await published;
      }
      return this.finished;
    } finally { admitted(); }
  }

  async stop(reason: FullTextStop = 'user'): Promise<void> {
    if (this.looping) {
      this.userStopped = true;
      await this.stopWith(reason);
      await this.finished.catch(() => {});
    } else await this.publish({ running: false, stopReason: reason });
  }

  private async wait(ms: number): Promise<void> {
    if (ms > 0 && !this.aborted) await Promise.race([this.d.sleep(ms), this.cancelled]);
  }
  private async waitForCollect(): Promise<void> {
    for (let n = 0; n < 360 && !this.aborted && await this.d.collectActive(); n++) await this.wait(5000);
  }

  /** 同じ計画の空きスロットだけ再開する。スロットの待ち時刻は再開後も保つ。 */
  private startWorkers(): void {
    const plan = this.plan;
    if (!plan || this.aborted || this.finishing) return;
    for (const slot of this.slots) {
      if (slot.task || !this.pending.length) continue;
      const task = this.worker(plan, slot).finally(() => { slot.task = null; });
      slot.task = task;
      this.workers.add(task);
      // 途中で追加されたワーカーも、loop の次の待ちで結果を拾う。
      void task.catch(() => {});
    }
  }

  private async loop(published: Promise<void>): Promise<void> {
    try {
      const plan = await this.d.plan(); // enqueue で開始した取得ごとに 1 回。途中の設定変更は次回用。
      this.plan = plan;
      this.canReuse = typeof this.d.navigateTab === 'function';
      this.slots = Array.from({ length: plan.tabs }, () => ({ readyAt: 0, task: null, tabId: null }));
      await published;
      for (;;) {
        this.startWorkers();
        if (this.workers.size) {
          const workers = [...this.workers];
          await Promise.all(workers);
          workers.forEach(worker => this.workers.delete(worker));
          continue; // 待ちの途中の追加ワーカー・pending をもう一度確認する。
        }
        if (this.admissions.size && !this.aborted) {
          await Promise.all([...this.admissions]);
          continue; // enabled() を待っている、実行中に届いた依頼も受け付け終えてから判定する。
        }
        if (this.pending.length && !this.aborted) continue;
        // 残りがない判定と finishing の設定の間には await を置かない。
        this.finishing = true;
        break;
      }
    } catch (error) {
      this.aborted = true;
      this.cancel();
      await this.closeAll();
      await Promise.allSettled(this.workers);
      throw error;
    } finally {
      this.finishing = true;
      await this.closeAll();
      this.plan = null;
      this.slots = [];
      this.workers.clear();
      this.manual.clear();
      this.known.clear();
      this.pending = [];
      await this.publish({ running: false });
      this.looping = false;
      this.userStopped = false;
      this.finishing = false;
    }
  }

  private async worker(plan: FullTextPlan, slot: WorkerSlot): Promise<void> {
    try {
      while (this.pending.length && !this.aborted) {
        const item = this.pending.shift(); // 取り出しは同期的に行う。他のワーカーと二重にならない。
        if (!item) break;
        const b = await this.d.lookup(item);
        // 飛ばすことが決まっている項目と、間隔を無視する手動の項目では、試した記録を読まない
        const recent = b && !this.manual.has(keyOf(item)) ? (await this.d.tries())[keyOf(item)] : undefined;
        // 記録を読む間に「いま取得する」で手動になったかもしれないので、読んだあとで確かめ直す
        const tooSoon = !this.manual.has(keyOf(item)) && recent !== undefined && this.d.now() - recent < RETRY_MS;
        if (this.aborted) break;
        if (!b || tooSoon) {
          await this.publish({ skipped: (this.run.skipped ?? 0) + 1 });
          continue; // タブを開かないものには待ちを入れない。
        }
        await this.wait(slot.readyAt - this.d.now());
        if (this.aborted) break;
        const r = await this.fetchOne(item, b.snapshot.url, slot, plan.tabs);
        // 完了時刻を起点に間隔を計る (CLAUDE.md / PLAN.md の「各ワーカーは完了後に間隔をあける」仕様を維持)
        slot.readyAt = this.d.now() + plan.gapMinMs + Math.round(this.d.random() * (plan.gapMaxMs - plan.gapMinMs));
        if (this.aborted || r === 'abort' || r === 'limit') break;
        if (r === 'ok') {
          this.failures = 0;
          await this.publish({ done: this.run.done + 1 });
        } else if (r === 'skip' || (this.d.isCurrent && !await this.d.isCurrent(item))) {
          await this.publish({ skipped: (this.run.skipped ?? 0) + 1 });
        } else {
          this.failures++;
          const published = this.publish({ failed: this.run.failed + 1 });
          // 判定と中断は保存を await する前。他の成功で回数が変わっても判定を失わない。
          if (this.failures >= MAX_FAILURES) await this.stopWith('failures');
          await published;
        }
      }
    } finally {
      if (slot.tabId !== null) {
        const id = slot.tabId;
        slot.tabId = null;
        await this.close(id);
      }
    }
  }

  private async stopWith(reason: FullTextStop): Promise<void> {
    if (!this.aborted) {
      this.aborted = true;
      this.pending = [];
      this.cancel(); // 全ワーカーの間隔・読取待ちを解く。
      const published = this.publish({ stopReason: reason });
      await this.closeAll();
      await published;
    } else await this.closeAll();
  }

  private close(id: number): Promise<void> {
    const pending = this.closing.get(id);
    if (pending) return pending;
    if (!this.tabs.delete(id)) return Promise.resolve();
    const expectedTweetId = this.tabTweets.get(id);
    this.tabTweets.delete(id);
    const closing = (async () => {
      try {
        if (await canCloseOwnedTab(id, this.d.getTab, expectedTweetId)) await this.d.closeTab(id);
      } finally {
        await this.d.setTab(id, false).catch(() => {});
      }
    })();
    this.closing.set(id, closing);
    void closing.finally(() => this.closing.delete(id)).catch(() => {});
    return closing;
  }
  private async closeAll(): Promise<void> {
    await Promise.all([...this.tabs].map(id => this.close(id)));
    await Promise.all([...this.closing.values()]);
  }

  /** ユーザーが前面化・別ページ遷移したタブの所有権を即座に手放し、以降の再利用もクローズも行わない */
  private relinquish(id: number, slot: WorkerSlot): Promise<void> {
    if (slot.tabId === id) slot.tabId = null;
    this.tabs.delete(id);
    this.tabTweets.delete(id);
    return this.d.setTab(id, false).catch(() => {});
  }

  /** 全ワーカー共通の起動ゲート。実際に開いた / 遷移した時刻から次まで必ず 1000ms あける。 */
  private open(
    item: FullTextItem,
    url: string,
    slot: WorkerSlot,
  ): Promise<{ tab: number; allowedIds: ReadonlySet<string> } | null> {
    const opening = this.opening.then(async () => {
      await this.wait(this.lastOpen + 1000 - this.d.now());
      await this.waitForCollect();
      if (this.aborted) return null;
      // 実行中に設定がオフになった場合は新しいタブを開かずに止める
      if (!(await this.d.enabled())) {
        await this.stopWith('user');
        return null;
      }
      if (this.aborted) return null;
      await this.d.recordTry(keyOf(item), this.d.now());
      if (this.aborted) return null;
      this.lastOpen = this.d.now();
      // 別ワーカーで再利用不可と分かったあとに残っていた所有タブは、新規作成前に必ず閉じる
      if (slot.tabId !== null && (!this.canReuse || !this.d.navigateTab)) {
        const stale = slot.tabId;
        slot.tabId = null;
        await this.close(stale);
        if (this.aborted) return null;
      }
      // スロットが所有する裏タブがあれば tabs.update で再利用する (前面化・別 URL/別ポスト遷移時は所有権を放棄して新規作成)
      if (slot.tabId !== null && this.canReuse && this.d.navigateTab && this.tabs.has(slot.tabId)) {
        const expectedTweetIds = this.tabTweets.get(slot.tabId);
        // 再利用前はポスト URL が確認できるタブだけ対象にする (URL 不明の loading タブは再利用しない)
        const reusable = await canCloseOwnedTab(slot.tabId, this.d.getTab, expectedTweetIds, true);
        if (this.aborted) return null;
        if (reusable) {
          // 遷移直後は tab.url がまだ旧ポストのまま (pendingUrl 未反映) の瞬間があるため、遷移中〜新ページ到達前は旧 ID も許可する
          const inFlightIds = new Set(expectedTweetIds ?? []);
          inFlightIds.add(item.tweetId);
          this.tabTweets.set(slot.tabId, inFlightIds);
          let navigated = false;
          try {
            navigated = await this.d.navigateTab(slot.tabId, url);
            if (!navigated) this.canReuse = false;
          } catch {
            navigated = false;
          }
          if (this.aborted) return null;
          if (navigated) {
            this.lastOpen = this.d.now();
            return { tab: slot.tabId, allowedIds: inFlightIds };
          }
          const stale = slot.tabId;
          slot.tabId = null;
          await this.close(stale);
          if (this.aborted) return null;
        } else {
          await this.relinquish(slot.tabId, slot);
          if (this.aborted) return null;
        }
      }
      if (this.aborted) return null;
      const id = await this.d.openTab(url);
      this.lastOpen = this.d.now();
      this.tabs.add(id);
      const allowedIds = new Set([item.tweetId]);
      this.tabTweets.set(id, allowedIds);
      try { await this.d.setTab(id); }
      catch (error) { await this.close(id); throw error; }
      if (this.aborted) {
        await this.close(id);
        return null;
      }
      slot.tabId = id;
      return { tab: id, allowedIds };
    });
    this.opening = opening.catch(() => {});
    return opening;
  }

  private async fetchOne(
    item: FullTextItem,
    url: string,
    slot: WorkerSlot,
    tabsCount: number,
  ): Promise<'ok' | 'fail' | 'limit' | 'skip' | 'abort'> {
    let tab: number | null = null;
    let keepTab = false;
    try {
      const opened = await this.open(item, url, slot);
      if (!opened || this.aborted) return 'abort';
      tab = opened.tab;
      let allowedIds = opened.allowedIds;
      // 4〜5 タブ同時実行時は Chrome の裏タブ CPU 制限で読み込みが遅くなりやすいため、タイムアウトに余裕を持たせる
      const timeoutMs = TAB_TIMEOUT_MS + Math.max(0, tabsCount - 3) * 5000;
      const deadline = this.d.now() + timeoutMs;
      while (this.d.now() < deadline && !this.aborted) {
        let retryMs = POLL_MS;
        try {
          // sendMessage 自体が返らない場合も、1 件全体の期限を超えて待たない。
          let timer: ReturnType<typeof setTimeout> | undefined;
          let r: AskResult | null;
          try {
            r = await Promise.race([
              this.d.ask(tab, item.tweetId, item), this.readCancelled,
              new Promise<null>(resolve => { timer = setTimeout(() => resolve(null), Math.max(0, deadline - this.d.now())); }),
            ]);
          } finally { clearTimeout(timer); }
          if (r === null) return this.aborted ? 'abort' : 'fail';
          if (this.aborted) return 'abort';
          if (r?.ok) {
            // 新ポストの読み取りが完了したので、所有 ID を新 ID のみに絞る
            this.tabTweets.set(tab, new Set([item.tweetId]));
            let refreshed: boolean;
            if (this.d.refreshWithFill) {
              refreshed = await this.d.refreshWithFill(item, r);
            } else {
              try {
                refreshed = await this.d.refresh(item, {
                  text: r.text,
                  segments: r.segments,
                  ...(r.translated === true ? { translated: true } : {}),
                });
              } finally {
                // 本文の更新が失敗しても、補える項目は補う
                if (r.fill) await this.d.fill(item, r.fill).catch(() => 0);
              }
            }
            if (refreshed || (await this.d.isFull?.(item))) {
              keepTab = this.canReuse && this.pending.length > 0 && !this.aborted;
              return 'ok';
            }
            if (await this.d.lookup(item)) return 'fail';
            keepTab = this.canReuse && this.pending.length > 0 && !this.aborted;
            return 'skip';
          }
          if (r && !r.ok && r.reason === 'limit') {
            const published = this.publish({ failed: this.run.failed + 1 });
            await this.stopWith('limit');
            await published;
            return 'limit';
          }
        } catch (err) {
          if (this.d.isCurrent && !await this.d.isCurrent(item)) return 'skip';
          // ユーザーが裏タブを手動で閉じた場合は期限まで待たずに即終了する
          if (err instanceof Error && /no tab with id/i.test(err.message)) return 'fail';
          // content script 注入前の接続エラーは短い間隔で再試行し、1 件あたりの無駄待ちを減らす
          retryMs = CONNECT_POLL_MS;
        }
        // タブが既に閉じられた・前面化された・別 URL/別ポストへ遷移された場合は所有権を即座に手放して抜ける
        const tabInfo = await this.d.getTab?.(tab).catch(() => undefined);
        if (tabInfo === null || (tabInfo && !isOwnedBackgroundTab(tabInfo, allowedIds))) {
          const lost = tab;
          tab = null;
          await this.relinquish(lost, slot);
          return 'fail';
        }
        // 新ポストへの遷移が反映されたら、以後は旧ポスト ID を許可集合から外す
        if (tabInfo && isOwnedBackgroundTab(tabInfo, new Set([item.tweetId]))) {
          const currentOnly = new Set([item.tweetId]);
          allowedIds = currentOnly;
          this.tabTweets.set(tab, currentOnly);
        }
        const remaining = deadline - this.d.now();
        if (remaining <= 0) break;
        await this.wait(Math.min(retryMs, remaining));
      }
      return this.aborted ? 'abort' : 'fail';
    } catch { return this.aborted ? 'abort' : 'fail'; }
    finally {
      if (tab !== null && (!keepTab || this.aborted)) {
        if (slot.tabId === tab) slot.tabId = null;
        await this.close(tab);
      }
    }
  }
}

/** 起動時: 前回、閉じ忘れた裏のタブがあれば閉じる。動いていた記録 (running) が残っていれば止まった扱いにする */
export async function cleanupAtStartup(d: FullTextDeps = defaultDeps()): Promise<void> {
  // 2 つの記録は別の領域 (session と local) なので、並べて読む
  const [ids, run] = await Promise.all([
    getFullTextTab().catch(() => []),
    getFullTextRun().catch(() => null),
  ]);
  await Promise.all(ids.map(async id => {
    if (await canCloseOwnedTab(id, d.getTab, undefined, true)) await d.closeTab(id);
    await d.setTab(id, false).catch(() => {});
  }));
  if (run?.running) await d.saveRun({ ...run, running: false, updatedAt: d.now() }).catch(() => {});
}

/** 全文の取得で開くポストのページ (/<ハンドル>/status/<数字> または /i/web/status/<数字>) */
const POST_PAGE = /^https:\/\/(?:x|twitter)\.com\/(?:[^/?#]+|i\/web)\/status\/(\d+)(?:[/?#]|$)/;

/**
 * 裏タブがまだ自動取得の所有下にあるか。
 * - 前面化されたタブは所有権を手放す
 * - host_permissions の外 (x.com 以外) へ移ると url / pendingUrl とも undefined になるため、完了後や起動時は非所有とする
 * - ただし tabs 権限なしではタブ生成直後 (status === 'loading') に URL が未確定のことがあるため、実行中の loading だけ許容する
 * - 起動時クリーンアップ (requirePostUrl) ではポストページ以外を閉じない
 * - 実行中は expectedTweetIds と一致するポスト (または遷移直前の about:blank / 空) だけ所有とみなす
 */
function isOwnedBackgroundTab(
  info: { active?: boolean; status?: string; url?: string; pendingUrl?: string },
  expectedTweetIds?: ReadonlySet<string>,
  requirePostUrl = false,
): boolean {
  if (info.active === true) return false;
  const effectiveUrl = info.pendingUrl || info.url;
  if (typeof effectiveUrl !== 'string') return !requirePostUrl && info.status === 'loading';
  if (effectiveUrl === '' || effectiveUrl === 'about:blank') return !requirePostUrl;
  const matched = POST_PAGE.exec(effectiveUrl);
  if (!matched) return false;
  if (expectedTweetIds !== undefined && !expectedTweetIds.has(matched[1])) return false;
  return true;
}

/** 所有タブを閉じてよいか確認する (getTab 未提供なら従来どおり閉じる。既に無ければ閉じない) */
async function canCloseOwnedTab(
  id: number,
  getTab?: FullTextDeps['getTab'],
  expectedTweetIds?: ReadonlySet<string>,
  requirePostUrl = false,
): Promise<boolean> {
  if (!getTab) return true;
  const info = await getTab(id).catch(() => undefined);
  if (info === undefined) return true;
  if (info === null) return false;
  return isOwnedBackgroundTab(info, expectedTweetIds, requirePostUrl);
}

/** 旧版の記録のタブを読み、閉じる。テストで差し替える */
export interface LegacyTabs {
  get(id: number): Promise<{ url?: string; active?: boolean }>;
  close(id: number): Promise<void>;
}
const chromeTabs: LegacyTabs = {
  get: (id) => chrome.tabs.get(id),
  close: (id) => chrome.tabs.remove(id),
};

/**
 * 拡張の更新のとき: 旧版 (storage.local に記録を残していた版) が開いたまま残した裏のタブを閉じ、記録を消す。
 * 更新ではブラウザが再起動しないので、記録のタブ ID はまだ同じタブを指している可能性が高いが、別のタブを指している場合もある。
 * そのため、ポストのページで、いま見ていない (active でない) タブだけ閉じる。読めない・合わないタブは閉じない (tabs の権限は使わない。
 * url は host 権限の範囲で読める想定で、実機未確認。読めなければ閉じない側に倒れる)
 */
export async function cleanupLegacyTabs(tabs: LegacyTabs = chromeTabs): Promise<void> {
  const ids = await getLegacyFullTextTab().catch(() => []);
  for (const id of ids) {
    try {
      const tab = await tabs.get(id);
      if (!tab.active && typeof tab.url === 'string' && POST_PAGE.test(tab.url)) await tabs.close(id);
    } catch {
      // タブがもう無い・読めない
    }
  }
  await clearLegacyFullTextTab().catch(() => {});
}

/** 手動 (「いま取得する」): 現在のアカウントの、全文を取れていないポストを最大 50 件 */
export async function manualItems(accountId: string, cap = MANUAL_CAP): Promise<FullTextItem[]> {
  // 対象のアカウントのポストだけを読む (他のアカウントの値は読まない)
  return (await listTruncatedOf(accountId))
    .sort((a, b) => b.savedAt - a.savedAt)
    .slice(0, cap)
    .map((b) => ({ accountId: b.accountId, tweetId: b.tweetId }));
}
