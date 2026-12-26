/**
 * X (x.com) の DOM セレクタ。X の仕様変更時はこのファイルだけ直す。
 *
 * 各要素は「優先順の候補リスト」。1 番目は今の `data-testid`、2 番目以降は言語に依存しない構造的な候補。
 * `aria-label` の文言には依存しない (X の表示言語で変わるため)。
 * 取得は queryFirst / queryAllFirst / closestFirst を使い、「何番目の候補で見つかったか」を返す
 * (health.ts では新しい操作列に対応する候補も正常とみなす)。
 *
 * 前提 (test/fixtures/*.html に固定。実機未確認の推測を含む):
 *  - ポストは article[data-testid="tweet"]
 *  - ブックマークボタンは未保存で [data-testid="bookmark"]、保存済みで [data-testid="removeBookmark"]
 *  - 投稿者表示は [data-testid="User-Name"]、本文は [data-testid="tweetText"]
 *  - 投稿日時はリンク内の <time datetime>、または新しい X の時刻リンク
 */
import { isEmojiImageUrl } from './avatar';

const PROFILE_IMAGES = 'https://pbs.twimg.com/profile_images/';
const DEFAULT_PROFILE_IMAGES = 'https://abs.twimg.com/sticky/default_profile_images/';

/** 読み込み前でもプロフィール画像と判別できる URL に限る。 */
export function isProfileImageUrl(url: string | undefined): boolean {
  return !!url && (url.startsWith(PROFILE_IMAGES) || url.startsWith(DEFAULT_PROFILE_IMAGES));
}

/** 診断用の status リンクの存在確認。リンクが残るのに読めない DOM という原因は実機未確認の推測。 */
export function hasTweetStatusLink(root: ParentNode, tweetId: string): boolean {
  for (const selector of CANDIDATES.statusLink) {
    for (const link of root.querySelectorAll(selector)) {
      if (link.getAttribute('href')?.match(/\/status\/([^/?#]+)(?:[/?#]|$)/)?.[1] === tweetId) return true;
    }
  }
  return false;
}

const engagementButton = 'button.x-engagement-button';
const engagementArticle = 'article:has(' + engagementButton + ')';
/** 記事、時刻リンク、引用の境界の判定に影響する属性。自動取り込みの待機中だけ監視する。 */
export const TWEET_ID_ATTRIBUTES = [
  'href', 'id', 'class', 'role', 'data-testid', 'aria-current', 'data-base-ui-tooltip-trigger',
];
const engagementAuthor = 'a[href^="/"]:not([href*="/status/"]):has(span)';
/** 新しい操作列で未選択のアイコンに使われるテーマ色。 */
export const X_SECONDARY_CLASS = 'text-secondary';

/** 新しい操作列かどうかを、保存状態や表示言語によらず判定する。 */
export function isEngagementButton(button: Element): boolean {
  return button.matches(engagementButton);
}

// ホームの未保存は use、履歴の保存済みは svg 自身にアイコン名がある。逆の組み合わせは実機未確認。
// 「いいね」も aria-pressed を持つので、アイコン名まで照合する。
const bookmarkToggle = engagementButton + ':has('
  + 'svg use[href="#icon-bookmark"], svg use[href="#icon-bookmark-fill"], '
  + 'svg[data-icon="icon-bookmark"], svg[data-icon="icon-bookmark-fill"])';
// 新しい X では時刻リンク自体に相対時刻が入る。動的な ID の末尾と投稿先を照合し、本文のリンクと区別する。
const postTimeLink = 'a[id$="-time"][href^="/"][href*="/status/"]';
// 新しい個別ページの時刻には time も ID 末尾の -time もない。本文や動画のリンクより優先する。
const detailTimeLink = 'a[aria-current="page"][data-base-ui-tooltip-trigger][href^="/"][href*="/status/"]';
// 新しい X では本文と「さらに表示」が同じ div に入る。ボタンの文字を本文やリンクの並びに含めない。
// 翻訳文とリンクだけの返信には lang がない場合がある。返信入力欄の重ね表示は除く。
const postBody = 'div[dir="auto"].whitespace-pre-wrap.letterforms-chirp.wrap-anywhere'
  + ':not(form *, [data-composer] *, [aria-hidden="true"], [hidden])';
const postTextSpans = ['div[lang]', postBody].map((body) => body + ' > span[id$="-text"]');
const engagementText = postTextSpans.join(', ');
const accountTrigger = 'button[data-slot="xds-menu-trigger"][aria-haspopup="menu"]'
  + ':not(article *, main *, [data-slot="xds-dock"] *, [role="dialog"] *):has(.x-avatar img[alt^="@"])';
const videoThumbs = [
  'img[src^="https://pbs.twimg.com/amplify_video_thumb/"]',
  'img[src^="https://pbs.twimg.com/ext_tw_video_thumb/"]',
] as const;
const videoLink = 'a[data-engagement-action="media"][href^="/"][href*="/status/"][href*="/video/"]';

export const CANDIDATES = {
  // 広告の article や本文の前にある別の言語表示より、新しい X の目印を優先する。
  tweet: ['article[data-testid="tweet"]', engagementArticle, 'article[role="article"]'],
  tweetText: ['[data-testid="tweetText"]', engagementText, postBody, 'div[lang]'],
  // 2 番目: 投稿者名のリンクは「/status/ を含まない、先頭が / のリンク」(推測)
  userName: [
    '[data-testid="User-Name"]',
    'a[role="link"][href^="/"]:not([href*="/status/"])',
    engagementAuthor,
  ],
  // アイコンの描画方法にかかわらず、連動操作の前に保存状態を確認する。
  bookmark: ['[data-testid="bookmark"]', bookmarkToggle + '[aria-pressed="false"]'],
  removeBookmark: ['[data-testid="removeBookmark"]', bookmarkToggle + '[aria-pressed="true"]'],
  bookmarkButton: ['[data-testid="bookmark"], [data-testid="removeBookmark"]', bookmarkToggle],
  actionGroup: ['[role="group"]', engagementButton],
  time: ['time', postTimeLink, detailTimeLink],
  // 候補が 1 つだけ: ポストへのリンクは href の形で判定する
  statusLink: ['a[href*="/status/"]'],
  // 詳細ページの実機観測: 引用の time はこの入れ物の中。本体の time より先に現れる。
  quoteContainer: ['div[role="link"]'],
  nestedQuote: [
    '[data-testid="nestedQuotePreview"], [data-slot="embedded-tweet-frame"] [data-slot="embedded-tweet-frame"]',
  ],
  embeddedAuthor: ['.x-middot-group div[dir="auto"]'],
  embeddedAvatar: ['.x-avatar img[alt^="@"]'],
  embeddedPoster: videoThumbs,
  // 引用内の写真リンクからだけ、引用元の ID を読む (time は a に包まれない)。
  quotePhotoLink: ['a[href*="/status/"][href*="/photo/"]'],
  // 引用内のアバターの入れ物 (data-testid にハンドルが入る)。ハンドルは handleFromAvatarTestId で読む
  quoteAvatarHandle: ['[data-testid^="UserAvatar-Container-"]'],
  // アカウント判定 (account.ts) 用。引用用と値は同じだが、X の変更で別々に直せるよう、キーを分けている
  accountAvatarHandle: ['[data-testid^="UserAvatar-Container-"]'],
  // data-testid=tweet が見つからないときの代わり (診断情報の骨格を取るため)
  articleFallback: ['article'],
  quoteMedia: ['[data-testid="tweetPhoto"] img', '[data-slot="embedded-tweet-frame"] img[src^="https://pbs.twimg.com/media/"]'],
  quoteVideo: ['[data-testid="videoPlayer"], [data-testid="videoComponent"]', 'video'],
  quoteVideoPoster: ['video[poster]'],
  translationVote: [
    '[data-testid="thumbsUpVoteButton"], [data-testid="thumbsDownVoteButton"]',
    // 新しい個別ページでは本文直後の評価欄に出る。通常の「いいね」や Grok の操作と区別する。
    postBody + ' + div > [role="status"] ~ button[aria-pressed] '
      + 'svg:is([data-icon="icon-thumbs-up"], [data-icon="icon-thumbs-down"])',
  ],
  nameText: ['span'],
  // 新しい X では表示名と @ハンドルが別のリンク。返信欄は除く。
  displayName: ['a[href^="/"]:not(form *, [data-composer] *) > div.font-semibold[dir="auto"]'],
  plainDisplayName: ['a[href^="/"]:not(form *, [data-composer] *, .letterforms-chirp *) > div[dir="auto"]'],
  editedTime: ['a[href$="/history"] > time:not([datetime])'],
  pageUrl: ['meta[property="og:url"]'],
  publishedTime: ['meta[property="article:published_time"]'],
  bodyLink: ['a[href]'],
  avatar: ['[data-testid="Tweet-User-Avatar"] img', 'a[role="link"][href^="/"]:not([href*="/status/"]) img'],
  // 新しい X の投稿者画像。リンクや専用の入れ物がない場合は alt を投稿者と照合する。
  profileAvatar: [
    `img[alt^="@"][src^="${PROFILE_IMAGES}"], img[alt^="@"][src^="${DEFAULT_PROFILE_IMAGES}"]`,
  ],
  accountAvatar: ['img'],
  // アカウント判定 (account.ts) 用。リンク全般 (href の有無は問わない) と、表示名を探すための span / div
  anyLink: ['a'],
  accountLabel: ['span,div'],
  // 新しいアカウントメニュー。ポスト内の投稿者メニューを除き、アバターとハンドルを照合する。
  accountMenu: [
    '[data-app-frame-nav] ' + accountTrigger,
    'header[role="banner"] ' + accountTrigger,
    accountTrigger,
  ],
  accountNav: ['[data-app-frame-nav]'],
  profileLink: ['nav a[href^="/"]:has([data-icon="icon-person"], [data-icon="icon-person-fill"])'],
  menuAvatar: ['.x-avatar img[alt^="@"]'],
  menuHandle: ['span[dir="ltr"]'],
  // 診断 (health.ts) 用: ポストへのリンクに包まれた time。tweet の容器が読めないときに、ポストらしい DOM かを見る
  statusLinkTime: ['a[href*="/status/"] time', postTimeLink, detailTimeLink],
  media: ['[data-testid="tweetPhoto"] img', 'a[href*="/photo/"] img'],
  // 写真のリンクが先に出て img/src が後から入る場合の印 (実機未確認の推測)。
  photoLink: ['a[href*="/photo/"]'],
  // 以下は実機未確認の推測。動画は videoPlayer か video 要素
  video: ['[data-testid="videoPlayer"], [data-testid="videoComponent"]', 'video'],
  // 本体がサムネイルだけの場合は実機未確認。外部カードのプレビューと区別できる動画リンクに限る。
  videoLink: [videoLink],
  videoThumbnail: [videoLink + ' > :is(' + videoThumbs.join(', ') + ')'],
  // 動画のサムネイル (poster 属性)。実機未確認の推測
  videoPoster: ['[data-testid="videoPlayer"] video[poster]', 'video[poster]'],
  // 長いポストのたたみ (「さらに表示」)。本文の後ろのボタンで、たたまれたポストにだけある (2026-10 の実機観測)。
  showMore: [
    '[data-testid="tweet-text-show-more-link"]',
    postTextSpans.map((span) => span + ' + button.text-brand[lang][type="button"]').join(', '),
  ],
  // 通常カードとスライド式カード。アカウント種別の説明リンクは除く。
  linkCard: [
    '[data-testid="card.wrapper"]',
    'a[href^="https://t.co/"][target="_blank"] img[src^="https://pbs.twimg.com/card_img/"]',
    '[data-card-slide] a[href^="https://"][target="_blank"] img[src^="https://pbs.twimg.com/media/"]',
  ],
  // 現在ログイン中のアカウント (v9)。いずれも実機未確認 (2026-10 時点):
  // 1 番目: 左メニュー下部のアカウント切替ボタン。実機では表示名と @ハンドルが出ている
  // 2 番目: 左メニューの「プロフィール」リンク (href が /ハンドル)
  // 3 番目: 左メニュー内のアバター (data-testid が UserAvatar-Container-ハンドル)
  // 自動取り込み (v15) で使う。いずれも実機未確認の推測 (docs/MANUAL_TEST.md に未確認として書く):
  // 読み込み中の表示 (スクロールの下端に出るスピナー)。role="progressbar" を持つ (推測)。
  // ポストの中の読み込み表示 (動画など) は終わりの判定に関係ないので、メインの列の中に絞り、timelineLoading で article の内側を除く
  loadingIndicator: ['[data-testid="primaryColumn"] [role="progressbar"]'],
  // X が出すエラーや制限の表示 (「問題が発生しました」「Rate limit exceeded」と再試行ボタン)。data-testid は推測。
  // 誤検知で止めすぎないよう、文言 (表示言語で変わる) には頼らず、エラー専用らしい data-testid だけを候補にする
  xError: ['[data-testid="error-detail"]', '[data-testid="retry"]'],
  accountSwitcher: [
    '[data-testid="SideNav_AccountSwitcher_Button"]',
    '[data-testid="AppTabBar_Profile_Link"]',
    'header [data-testid^="UserAvatar-Container-"]',
  ],
} as const;

export type SelKey = keyof typeof CANDIDATES;

/** 新しい操作列のポストを検出したときだけ、確認済みの候補を診断で正常扱いする。 */
export function usesEngagementLayout(tweetIndex: number): boolean {
  return CANDIDATES.tweet[tweetIndex] === engagementArticle;
}

/** 新しい X で確認した候補と汎用の代替候補を区別する。 */
export function isEngagementMatch(key: SelKey, found: Found): boolean {
  const selector = CANDIDATES[key][found.index];
  switch (key) {
    case 'userName': return selector === engagementAuthor;
    case 'bookmarkButton': return selector === bookmarkToggle;
    case 'actionGroup': return selector === engagementButton;
    case 'time': return selector === postTimeLink || selector === detailTimeLink;
    case 'tweetText': return selector === engagementText || selector === postBody;
    default: return false;
  }
}

export interface Found<T extends Element = Element> {
  el: T;
  /** 何番目の候補で見つかったか (0 = 1 番目 = 通常) */
  index: number;
}
export interface FoundAll<T extends Element = Element> {
  els: T[];
  index: number;
}

/** 最初に見つかった候補の要素 */
export function queryFirst<T extends Element = Element>(root: ParentNode, key: SelKey): Found<T> | null {
  if (key === 'avatar' || key === 'accountAvatar') {
    return queryFirstMatching<T>(root, key, (el) => avatarCandidate(el, key));
  }
  const list = CANDIDATES[key];
  for (let i = 0; i < list.length; i++) {
    const el = root.querySelector<T>(list[i]);
    if (el) return { el, index: i };
  }
  return null;
}

/** 候補ごとの最初の要素 (見つかった候補だけ、優先順)。1 番目が読めなくても 2 番目以降を試したいとき用 */
export function queryEveryCandidate<T extends Element = Element>(root: ParentNode, key: SelKey): Found<T>[] {
  const out: Found<T>[] = [];
  CANDIDATES[key].forEach((sel, index) => {
    const el = root.querySelector<T>(sel);
    if (el) out.push({ el, index });
  });
  return out;
}

/** el 自身、またはその子孫で、最初に見つかった候補の要素 (自身が一致すれば自身) */
export function selfOrDescendant<T extends Element = Element>(el: Element, key: SelKey): T | null {
  for (const selector of CANDIDATES[key]) {
    if (el.matches(selector)) return el as unknown as T;
    const hit = el.querySelector<T>(selector);
    if (hit) return hit;
  }
  return null;
}

/** アバターの入れ物の data-testid (UserAvatar-Container-<ハンドル>) から、ハンドルを取り出す。読めなければ undefined */
export function handleFromAvatarTestId(el: Element): string | undefined {
  return el.getAttribute('data-testid')?.match(/^UserAvatar-Container-([A-Za-z0-9_]+)$/)?.[1];
}

/** 新しい X のブックマーク一覧の位置。行の使い回し中は投稿 ID が一致するまで採用しない。 */
export function bookmarkListIndex(article: Element, tweetId: string): number | undefined {
  const row = article.closest('li[data-index][data-key]');
  if (row?.getAttribute('data-key') !== 'tweet-' + tweetId) return;
  const value = row.getAttribute('data-index') ?? '';
  if (!/^\d+$/.test(value)) return;
  const index = Number(value);
  return Number.isSafeInteger(index) ? index : undefined;
}

/** 1 件以上見つかった最初の候補の全要素 */
export function queryAllFirst<T extends Element = Element>(root: ParentNode, key: SelKey): FoundAll<T> {
  const list = CANDIDATES[key];
  for (let i = 0; i < list.length; i++) {
    const els = [...root.querySelectorAll<T>(list[i])].filter((el) => avatarCandidate(el, key));
    if (els.length) return { els, index: i };
  }
  return { els: [], index: -1 };
}

/** 表示名の画像をアイコンと誤認する DOM は実機未確認の推測。URL と User-Name の位置で除く。 */
function avatarCandidate(el: Element, key: SelKey): boolean {
  if (key !== 'avatar' && key !== 'accountAvatar') return true;
  return !el.closest(CANDIDATES.userName[0]) && !isEmojiImageUrl((el as HTMLImageElement).src);
}

/** 候補の優先順に調べ、条件を満たした最初の要素で探索を止める。 */
function queryFirstMatching<T extends Element>(
  root: ParentNode,
  key: SelKey,
  accepts: (el: T) => boolean,
): Found<T> | null {
  const list = CANDIDATES[key];
  for (let index = 0; index < list.length; index++) {
    const selector = list[index];
    const first = root.querySelector<T>(selector);
    if (!first) continue;
    if (accepts(first)) return { el: first, index };
    // 先頭が引用内などで対象外のときだけ、同じ候補の残りを調べる。
    for (const el of root.querySelectorAll<T>(selector)) {
      if (el !== first && accepts(el)) return { el, index };
    }
  }
  return null;
}

/** 引用の引用を除く条件を、全件取得と最初の 1 件の取得で共有する。 */
function quoteCandidate(el: Element, key: SelKey): boolean {
  return !closestFirst(el, 'nestedQuote') && avatarCandidate(el, key);
}

/** 本体に属する条件を、全件取得と最初の 1 件の取得で共有する。 */
function ownCandidate(article: Element, el: Element, key: SelKey): boolean {
  if (!avatarCandidate(el, key)) return false;
  const quote = closestFirst(el, 'quoteContainer')?.el;
  return !quote || !article.contains(quote);
}

function isTranslationBand(band: Element | null | undefined): boolean {
  // 原文では Grok アイコンの直後が翻訳ボタン。翻訳後だけ、その間に翻訳元の言語が入る。
  const source = band?.querySelector(
    ':scope > div > span:has(> svg[data-icon="icon-logo-grok"]) + span:has(+ button[type="button"])',
  );
  return !!source?.textContent?.trim()
    && !!band?.querySelector(':scope > button[aria-haspopup="dialog"] svg[data-icon="icon-settings"]');
}

/** 新しい X の一覧で本文自体に言語が付く原文候補。翻訳文ではこの属性が省略される。 */
export function hasBodyLanguage(text: Element): boolean {
  return !!text.closest(postBody)?.getAttribute('lang')?.trim();
}

/** 新しい X の翻訳元と原文切り替えの帯。評価欄がまだない場合も表示言語に依存せず判定する。 */
export function hasTranslationBand(text: Element): boolean {
  return isTranslationBand(text.closest(postBody)?.previousElementSibling);
}

/** 引用本文直前の翻訳表示と、旧版が翻訳表示と誤認した投稿者の認証バッジを区別する。 */
export function quoteTranslationState(text: Element): 'translated' | 'authorBadge' | undefined {
  const body = text.closest(postBody);
  const band = (body ?? text).previousElementSibling;
  if (!band) return;
  if (body && isTranslationBand(band)) return 'translated';
  if (band.querySelector('button')) return;
  if (band.querySelector('svg use[href^="#icon-verified-"], svg[data-icon^="icon-verified-"]')) return 'authorBadge';
  if (band.matches('.x-middot-group') || band.querySelector('.x-middot-group')) return;
  // 従来の引用では翻訳アイコンの直後に翻訳元の表示がある。任意の SVG だけでは判定しない。
  if (band.querySelector(':scope > svg[viewBox="0 0 33 32"] + span')
    || band.querySelector(':scope > span:has(> svg[data-icon="icon-logo-grok"]) + span')) {
    return 'translated';
  }
}

/** 新しい引用カードの投稿先。外部リンクや通常のリンクカードは対象にしない。 */
export function embeddedPost(el: Element): { handle: string; url: string } | undefined {
  if (el.getAttribute('data-slot') !== 'embedded-tweet-frame') return undefined;
  const match = el.getAttribute('data-href')?.match(/^\/([A-Za-z0-9_]{1,15})\/status\/(\d+)(?:[?#].*)?$/);
  if (!match) return undefined;
  return { handle: match[1], url: 'https://x.com/' + match[1] + '/status/' + match[2] };
}

/** 新 X の汎用リンク候補は所属バッジ等の非引用にも一致するため、引用枠の判定では使わない。 */
function hasQuoteUserName(el: Element): boolean {
  const found = queryFirstInQuote(el, 'userName');
  return !!found && CANDIDATES.userName[found.index] !== engagementAuthor;
}

/** 外側の引用カードだけを選び、所属バッジの role=link を除く。 */
export function findQuote(article: Element): Element | null {
  const containers = queryAllFirst(article, 'quoteContainer').els.filter(el => !closestFirst(el, 'nestedQuote'));
  return containers.find((el) =>
    !containers.some((parent) => parent !== el && parent.contains(el))
    && (embeddedPost(el) || hasQuoteUserName(el) || queryFirstInQuote(el, 'quoteVideo'))
  ) ?? null;
}

/** 引用の引用を除いてから候補の優先順を判定する。入れ子自身も対象にしない。 */
export function queryAllInQuote<T extends Element = Element>(root: Element, key: SelKey): FoundAll<T> {
  const list = CANDIDATES[key];
  for (let i = 0; i < list.length; i++) {
    const els = [...root.querySelectorAll<T>(list[i])]
      .filter((el) => quoteCandidate(el, key));
    if (els.length) return { els, index: i };
  }
  return { els: [], index: -1 };
}

/** 外側の引用に属する最初の要素。 */
export function queryFirstInQuote<T extends Element = Element>(root: Element, key: SelKey): Found<T> | null {
  return queryFirstMatching<T>(root, key, (el) => quoteCandidate(el, key));
}

/** 引用の中の候補を除いてから優先順を判定する。本体の候補が無ければ次の構造的な候補を試す。 */
export function queryAllOwn<T extends Element = Element>(article: Element, key: SelKey): FoundAll<T> {
  const list = CANDIDATES[key];
  for (let i = 0; i < list.length; i++) {
    const els = [...article.querySelectorAll<T>(list[i])].filter((el) => ownCandidate(article, el, key));
    if (els.length) return { els, index: i };
  }
  return { els: [], index: -1 };
}

/** 本体の最初の要素。article の外側の role=link は引用扱いにしない。 */
export function queryOwn<T extends Element = Element>(article: Element, key: SelKey): Found<T> | null {
  return queryFirstMatching<T>(article, key, (el) => ownCandidate(article, el, key));
}

/** 本体の time を囲むポストへのリンク。無ければ本体の最初の statusLink を使う。 */
export function ownPostLink(article: Element): { time: Element | null; link: HTMLAnchorElement | null } {
  const time = queryOwn(article, 'time')?.el ?? null;
  const timedLink = time ? closestFirst<HTMLAnchorElement>(time, 'statusLink')?.el : null;
  const link = timedLink && article.contains(timedLink) ? timedLink : queryOwn<HTMLAnchorElement>(article, 'statusLink')?.el ?? null;
  return { time, link };
}

/** タイムラインの読み込み表示が出ているか (ポスト = article の内側のものは数えない) */
export function timelineLoading(root: ParentNode): boolean {
  return queryAllFirst(root, 'loadingIndicator').els.some((el) => !el.closest('article'));
}

/** el から見て最も近い祖先 (自身を含む) で、いずれかの候補に一致するもの */
export function closestFirst<T extends Element = Element>(el: Element, key: SelKey): Found<T> | null {
  const list = CANDIDATES[key];
  for (let i = 0; i < list.length; i++) {
    const hit = el.closest<T>(list[i]);
    if (hit) return { el: hit, index: i };
  }
  return null;
}

/**
 * ブックマーク一覧のパス (取り込みボタンを出すページ)。X の URL 変更時はここだけ直す。
 * 実機確認 (2026-10): 左メニュー「履歴」→「ブックマーク」タブ = /i/history。/i/bookmarks はそこへリダイレクトされる。
 * いいね (/i/history/likes) はブックマークではないので含めない。
 */
export const BOOKMARK_PATHS: readonly string[] = ['/i/history', '/i/bookmarks'];

// 新旧のサイドバーで履歴またはブックマークがリンクとして並ぶ想定 (実機未確認)。
const bookmarkNavLinks = BOOKMARK_PATHS.map((path) => `a[href*="${path}"]`).join(',');

/** 投稿、ダイアログ、下部ドックを避け、X のナビゲーションで管理ボタンを置く基準を返す。 */
export function managerNavAnchor(root: Document): HTMLAnchorElement | null {
  for (const nav of root.querySelectorAll('nav, [role="navigation"], [data-app-frame-nav]')) {
    for (const link of nav.querySelectorAll<HTMLAnchorElement>(bookmarkNavLinks)) {
      if (link.closest('article, main, [role="dialog"], [data-slot="xds-dock"], [hidden], [aria-hidden="true"]')) continue;
      if (link.origin === root.location.origin && isBookmarksPath(link.pathname)) return link;
    }
  }
  return null;
}

/** X の履歴リンクの絵と文字の位置。狭い表示で文字が隠れる場合も、実際の描画に合わせる。 */
export function managerNavLayout(link: HTMLAnchorElement) {
  const icon = link.querySelector('svg');
  const rect = link.getBoundingClientRect();
  const image = icon?.getBoundingClientRect();
  if (!icon || !image?.width || !rect.height) return null;
  const nodes = link.ownerDocument.createTreeWalker(link, NodeFilter.SHOW_TEXT);
  const range = link.ownerDocument.createRange();
  let label: Element | null = null;
  let gap = 0;
  let labelRight = 0;
  for (let node = nodes.nextNode(); node; node = nodes.nextNode()) {
    if (!node.textContent?.trim() || icon?.contains(node)) continue;
    range.selectNodeContents(node);
    const text = range.getBoundingClientRect();
    // チャットでは読み上げ用の文字が残る場合がある。Range はクリップ前の幅を返す。
    if (text.width < 2 || text.left < image.right || text.left + image.width > rect.right) continue;
    if (text.bottom <= rect.top || text.top >= rect.bottom) continue;
    const parent = node.parentElement;
    if (!parent || (parent !== link && parent.getBoundingClientRect().width < 2)) continue;
    if (parent.checkVisibility && !parent.checkVisibility({ opacityProperty: true, visibilityProperty: true })) continue;
    label = parent;
    gap = text.left - image.right;
    labelRight = text.right;
    break;
  }
  const style = getComputedStyle(label ?? icon);
  // 旧 UI のリンク色はアイコンの塗り色と異なることがある。
  const iconStyle = getComputedStyle(icon);
  const paint = iconStyle.fill === 'none' ? iconStyle.stroke : iconStyle.fill;
  // 旧 UI では履歴の行の内側に丸い背景がある想定 (実機未確認)。見つからなければ左右各 12px を上限にする。
  let diameter = Math.min(rect.height, image.width + 24);
  let right = rect.right;
  for (let box = icon.parentElement; box && box !== link; box = box.parentElement) {
    if (label && !box.contains(label)) continue;
    const bounds = box.getBoundingClientRect();
    if (bounds.height <= image.width || bounds.height > rect.height) continue;
    if (!(parseFloat(getComputedStyle(box).borderTopLeftRadius) >= bounds.height / 2)) continue;
    diameter = bounds.height;
    right = bounds.right;
    break;
  }
  const trailing = right - labelRight;
  const fallbackPadding = diameter < rect.height ? 28 : 22;
  const endPadding = trailing > 0 && trailing <= image.width * 1.5 ? trailing : fallbackPadding;
  return {
    size: image.width, height: rect.height, left: image.left, gap,
    diameter, endPadding,
    color: !label && paint?.startsWith('rgb') ? paint : style.color,
    family: style.fontFamily, fontSize: style.fontSize, showText: !!label,
  };
}

/** 末尾のスラッシュは無視して完全一致で判定する (クエリ・ハッシュは pathname に含まれない) */
export const isBookmarksPath = (path: string): boolean => BOOKMARK_PATHS.includes(path.replace(/\/+$/, '') || '/');

/**
 * ブックマークボタンの svg の高さと hover の丸の直径 (v35〜v37)。
 * 丸は svg の兄弟・祖先・その他の子孫の順で探す。X の構造の想定は buttons.ts と v37 の fixture に記載。
 * 計算したスタイルで丸を判定し、余白を含むボタン自身の寸法は使わない。
 */
export function bookmarkButtonGeometry(bm: HTMLElement): {
  iconHeight: number;
  circleDiameter: number;
  buttonHeight: number;
} {
  const buttonHeight = bm.getBoundingClientRect().height;
  const svg = bm.querySelector('svg');
  const sh = svg?.getBoundingClientRect().height ?? 0;
  const round = (el: Element) => {
    const cs = getComputedStyle(el);
    const br = cs.borderTopLeftRadius || cs.borderRadius;
    return br.endsWith('%') ? parseFloat(br) >= 50 : parseFloat(br) >= 999;
  };
  const circle = (el: Element) => {
    const r = el.getBoundingClientRect();
    return r.height > sh && Math.abs(r.width - r.height) <= 2 && round(el) ? r.height : 0;
  };
  let d = 0;
  if (svg && sh > 0) {
    const rank = (el: Element) => (el.parentElement === svg.parentElement ? 0 : el.contains(svg) ? 1 : 2);
    const cands = [...bm.querySelectorAll('*')].filter((el) => el !== svg && !svg.contains(el));
    // 同じ順位の中では、svg に近い祖先が先 (内側から外側)。
    cands.sort((x, y) => rank(x) - rank(y) || (x.contains(y) ? 1 : y.contains(x) ? -1 : 0));
    for (const el of cands) {
      d = circle(el);
      if (d > 0) break;
    }
  }
  return { iconHeight: sh, circleDiameter: d, buttonHeight };
}
