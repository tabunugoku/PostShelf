/** いまの DOM に出ている保存済みポストの、欠けた項目 (画像・動画・アイコンなど) だけを補う。スクロール・クリック・ページ移動はしない。 */
import { fillMissing, getFillViews, missingFields, onDataChanged, type FillView } from '../shared/storage';
import { getCurrentAccount, subscribeAccount } from './account';
import { collectVisible, pathListeners } from './collect';
import { extractTweet, fillSource, hasPending, tweetIdOf, type Extracted } from './snapshot';
import { queryAllFirst } from '../shared/selectors';

/** 保存内容は 30 秒まで再利用し、変更通知では期限前でも破棄する。 */
export const MEDIA_VIEWS_MAX_AGE_MS = 30_000;

interface MediaDeps {
  now(): number;
  accountId(): string | null;
  path(): string;
  visible(): Extracted[];
  visibleIds?(): string[];
  visibleForIds?(ids: ReadonlySet<string>): Extracted[];
  fillViews(accountId: string): Promise<Map<string, FillView>>;
  backfill(items: { tweetId: string; snapshot: FillView }[], accountId: string): Promise<number>;
}

/** 対象 ID の最後の記事だけを読む。重複の順番と採用する記事は collectVisible と同じ。 */
function readVisibleForIds(ids: ReadonlySet<string>): Extracted[] {
  if (!ids.size) return [];
  const articles = new Map<string, Element>();
  for (const article of queryAllFirst(document, 'tweet').els) {
    const id = tweetIdOf(article);
    if (id && ids.has(id)) articles.set(id, article);
  }
  const visible: Extracted[] = [];
  for (const article of articles.values()) {
    const extracted = extractTweet(article);
    if (extracted) visible.push(extracted);
  }
  return visible;
}

export class VisibleMediaBackfill {
  private checked = new Set<string>();
  /** 保存データに無く、いまのキャッシュ世代で確認済みのポスト。データの変更で空にする */
  private unsavedChecked = new Set<string>();
  private context = '';
  private cache: { account: string; at: number; views: Map<string, FillView> } | null = null;
  private running: Promise<number> | null = null;
  private generation = 0;

  constructor(private d: MediaDeps = {
    now: () => Date.now(), accountId: () => getCurrentAccount()?.id ?? null,
    path: () => location.pathname, visible: () => collectVisible(),
    visibleIds: () => queryAllFirst(document, 'tweet').els.map(tweetIdOf).filter((id): id is string => !!id),
    visibleForIds: readVisibleForIds,
    fillViews: getFillViews, backfill: fillMissing,
  }) {}

  invalidate(): void {
    this.generation++;
    this.cache = null;
    this.unsavedChecked.clear(); // 保存データが変わると、未保存だったポストが保存済みになっていることがある
  }

  /** 一覧を読み込み中なら従来の再読込に任せ、確定したキャッシュには変更分だけを反映する。 */
  updateViews(updates: readonly { accountId: string; tweetId: string; view: FillView }[]): void {
    if (!this.cache || this.cache.account !== this.d.accountId()
      || this.d.now() - this.cache.at >= MEDIA_VIEWS_MAX_AGE_MS) return this.invalidate();
    // 書き込み待ちの間に通知用タイマーが発火しても、処理の終了時に変更分を再確認する。
    if (this.running && updates.some((update) => update.accountId === this.cache?.account)) this.generation++;
    for (const { accountId, tweetId, view } of updates) {
      if (accountId !== this.cache.account) continue;
      this.cache.views.set(tweetId, view);
      this.checked.delete(tweetId);
      this.unsavedChecked.delete(tweetId);
    }
  }

  /** 画面から消えた ID は確認済みの記録から外す (仮想化で戻ってきたときに読み直せるように) */
  private dropAbsent(present: ReadonlySet<string>): void {
    for (const id of this.checked) if (!present.has(id)) this.checked.delete(id);
    for (const id of this.unsavedChecked) if (!present.has(id)) this.unsavedChecked.delete(id);
  }

  update(): Promise<number> {
    if (this.running) return this.running;
    this.running = this.readUntilCurrent().finally(() => { this.running = null; });
    return this.running;
  }

  private async readUntilCurrent(): Promise<number> {
    let count = 0;
    let generation: number;
    do {
      generation = this.generation;
      count += await this.read();
      // 同じ読み込み中の通知はまとめ、再読み込み中に変わった場合だけさらに読み直す。
    } while (generation !== this.generation);
    return count;
  }

  private async read(): Promise<number> {
    const account = this.d.accountId();
    const context = account + ':' + this.d.path();
    if (context !== this.context) {
      // 保存内容のキャッシュは account 付きで持つので、画面の移動だけでは捨てない。
      this.context = context;
      this.checked.clear();
      this.unsavedChecked.clear();
    }
    if (!account) return 0;
    // 先に ID だけ確認する。確認済みの画面では、保存データの全件も本文・画像も読み直さない。
    const fallbackFirst = this.d.visibleIds ? undefined : this.d.visible();
    let present = new Set(this.d.visibleIds?.() ?? fallbackFirst!.map((it) => it.tweetId));
    this.dropAbsent(present);
    if (![...present].some((id) => !this.checked.has(id) && !this.unsavedChecked.has(id))) return 0;
    let fallbackVisible = fallbackFirst;
    if (!this.cache || this.cache.account !== account || this.d.now() - this.cache.at >= MEDIA_VIEWS_MAX_AGE_MS) {
      const generation = this.generation;
      const views = await this.d.fillViews(account);
      if (account !== this.d.accountId() || context !== account + ':' + this.d.path()) return 0;
      if (generation !== this.generation) return 0;
      this.cache = { account, at: this.d.now(), views };
      // 読み込みを待つ間に仮想化・移動されていても、いまの DOM だけを対象にする。
      fallbackVisible = this.d.visibleIds ? undefined : this.d.visible();
      present = new Set(this.d.visibleIds?.() ?? fallbackVisible!.map((it) => it.tweetId));
      this.dropAbsent(present);
    }
    const views = this.cache.views;
    // 未保存のポストは、保存データが変わるまで再確認しない (毎回の変更通知で全件を読み直さないため)。
    for (const id of present) if (!views.has(id)) this.unsavedChecked.add(id);
    const targetIds = new Set([...present].filter((id) => views.has(id) && !this.checked.has(id)));
    const visible = this.d.visibleForIds?.(targetIds) ?? fallbackVisible ?? this.d.visible();
    // 補える項目があるものだけ送る。読み込み途中 (アイコン・メディア) のものは、読み込まれてから補えるよう、確認済みにしない
    const sources: { tweetId: string; snapshot: FillView }[] = [];
    for (const it of visible) {
      const view = this.cache.views.get(it.tweetId);
      if (!view || this.checked.has(it.tweetId)) continue;
      const snapshot = fillSource(it);
      const patch = missingFields(view, snapshot);
      if (!hasPending(it)) this.checked.add(it.tweetId);
      if (!patch) continue;
      sources.push({ tweetId: it.tweetId, snapshot });
    }
    return sources.length ? this.d.backfill(sources, account) : 0;
  }
}

const media = new VisibleMediaBackfill();
let timer: ReturnType<typeof setTimeout> | undefined;
/** 裏のタブで見送った読み取りがあるか (見えるようになったときに 1 回だけ実行する) */
let deferredWhileHidden = false;
/** 既存の DOM の見張りから呼ぶ。変化を 300ms にまとめ、未読の src/poster は後の通知で読む。裏のタブでは見えるまで待つ。 */
export function scheduleMediaBackfill(): void {
  clearTimeout(timer);
  if (document.visibilityState === 'hidden') {
    timer = undefined;
    deferredWhileHidden = true;
    return;
  }
  timer = setTimeout(() => void media.update().catch(() => {}), 300);
}

export function installMediaBackfill(): () => void {
  const changed = () => { media.invalidate(); scheduleMediaBackfill(); };
  // 画面の移動ではアカウントも保存内容も変わらないので、キャッシュは捨てずに読み直しだけ予約する。
  const pathChanged = () => scheduleMediaBackfill();
  const onVisibility = () => {
    if (document.visibilityState === 'hidden' || !deferredWhileHidden) return;
    deferredWhileHidden = false;
    scheduleMediaBackfill();
  };
  const update = (updates: Parameters<VisibleMediaBackfill['updateViews']>[0]) => {
    media.updateViews(updates);
    scheduleMediaBackfill();
  };
  const offs = [
    onDataChanged(changed, update, update),
    subscribeAccount(changed),
  ];
  pathListeners.add(pathChanged);
  document.addEventListener('visibilitychange', onVisibility);
  scheduleMediaBackfill();
  return () => {
    offs.forEach(off => off());
    pathListeners.delete(pathChanged);
    document.removeEventListener('visibilitychange', onVisibility);
    clearTimeout(timer);
    deferredWhileHidden = false;
  };
}
