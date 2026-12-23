/** 言語を切り替えた後も自分の言語を見つけられるように、自称を使う。 */
export const LANGUAGE_NAMES = {
  ja: '日本語',
  en: 'English',
  zh_CN: '简体中文',
  zh_TW: '繁體中文',
  ko: '한국어',
  es: 'Español',
  pt_BR: 'Português (Brasil)',
  fr: 'Français',
};

/** 自動選択または同梱辞書のディレクトリ名。 */
export type DisplayLanguage = 'auto' | keyof typeof LANGUAGE_NAMES;

/** 保存値やメッセージで指定された言語を同梱のものに限定する。 */
export function displayLanguage(value: unknown): DisplayLanguage {
  return typeof value === 'string' && Object.hasOwn(LANGUAGE_NAMES, value) ? value as DisplayLanguage : 'auto';
}

type Messages = Record<string, { message: string; placeholders?: Record<string, { content: string }> }>;
let messages: Messages | undefined;
let active: DisplayLanguage = 'auto';
let request = 0;

/** 拡張オリジンでのみ同梱の辞書を読む。X 側には辞書の URL を公開しない。 */
export async function readMessages(value: unknown): Promise<Messages | undefined> {
  const language = displayLanguage(value);
  if (language === 'auto') return;
  const response = await fetch(chrome.runtime.getURL(`_locales/${language}/messages.json`));
  if (!response.ok) return;
  return response.json();
}

/** 連続した切り替えで古い読み込みが後から完了しても、最新の選択だけを反映する。 */
export async function applyLanguage(language: DisplayLanguage, fromX = false): Promise<boolean> {
  const id = ++request;
  if (language === active) return false;
  let next: Messages | undefined;
  if (language !== 'auto') {
    try {
      next = fromX
        ? await chrome.runtime.sendMessage({ type: 'languageMessages', language })
        : await readMessages(language);
    } catch {
      // 拡張の更新中などで辞書を読めないときは Chrome の言語に戻す。
    }
  }
  if (id !== request) return false;
  messages = next;
  active = next ? language : 'auto';
  return true;
}

/** 自動では Chrome の言語解決を使い、手動では同じ辞書の名前付き置換を行う。 */
export function t(key: string, ...subs: (string | number)[]): string {
  const entry = messages?.[key];
  if (entry?.message) {
    return entry.message.replace(/\$([a-z0-9_]+)\$/gi, (_, name: string) => {
      const content = entry.placeholders?.[name.toLowerCase()]?.content;
      return content ? String(subs[Number(content.slice(1)) - 1] ?? '') : '';
    });
  }
  try {
    return chrome.i18n.getMessage(key, subs.map(String)) || key;
  } catch {
    return key;
  }
}

/** Intl.DateTimeFormat の生成は重い (1 回 1ms ほど) ので、ロケールごとに使い回す */
const dateFormatters = new Map<string, Intl.DateTimeFormat>();

/** 日付表示は UI 言語に従う。不正な日時は空文字にする (RangeError で画面を落とさない) */
export function formatDate(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  const locale = uiLang();
  let fmt = dateFormatters.get(locale);
  if (!fmt) {
    fmt = new Intl.DateTimeFormat(locale || undefined);
    dateFormatters.set(locale, fmt);
  }
  return fmt.format(d);
}

/** 画面の言語 (chrome.i18n の UI 言語。例: ja、en-US)。取れなければ空 */
export const uiLang = (): string => {
  if (active !== 'auto') return active.replace('_', '-');
  try {
    return chrome.i18n.getUILanguage?.() ?? '';
  } catch {
    return '';
  }
};

/** 画面の言語を <html lang> に入れる (:lang(ja) の折り返しの規則を効かせるため。HTML の初期値は固定しない) */
export function setDocumentLang(doc: Document = document): void {
  const l = uiLang();
  if (l) doc.documentElement.lang = l;
}

/**
 * 日本語の折り返しは文節の区切りにする (word-break: auto-phrase)。Chrome 119 未満では無効になり、通常の折り返しになる (許容)。
 * 他の言語には足さない。X のページの中 (content script) では lang が X の言語なので、ルート要素に lang を付けて、このセレクタを使う。
 */
export const jaWrapRule = (selector: string): string => `${selector}:lang(ja){word-break:auto-phrase;line-break:strict}`;
