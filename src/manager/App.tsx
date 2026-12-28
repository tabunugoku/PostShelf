import { ManagerContext, useBackend } from './backend';
import * as local from '../shared/storage';
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'preact/hooks';
import type { JSX } from 'preact';
import { inboxView, smartFolders } from './smartViews';
import {
  ancestors,
  canParent,
  descendants,
  descendantsMap,
  flattenFolders,
  folderPath,
  leafMemberResolver,
} from '../shared/folderTree';
import { Icon } from '../shared/Icon';
import { ALL_FOLDER_ID, INBOX_ID, UNKNOWN_ACCOUNT_ID, accountLabel, displayName, userFoldersOf, type Account, type Bookmark, type Folder } from '../shared/models';
import {
  ARCHIVE_ID,
  RECENT_ID,
  authorHandles,
  countFolder,
  countFolders,
  hasActiveFilters,
  queryBookmarks,
  type Filters,
  type SortKey,
} from '../shared/query';
import { applyLanguage, setDocumentLang, t, type DisplayLanguage } from '../shared/strings';
import {
  dismissImportHint,
  getImportHint,
  getSettings,
  noteRunVersion,
  onSettingsChanged,
  setCollectOffer,
  clearCollectRun,
  staleResult,
  DEFAULT_AUTO_COLLECT,
  type AutoCollectSettings,
  onImportHintChanged,
  shouldShowImportHint,
  updateSettings,
  type ViewMode,
} from '../shared/settings';
import { hasSidePanel, openManagerTab, openSidePanel } from '../shared/panel';
import {
  StorageError,
  assignAccount,
  getLastSeenAccount,
  listAccounts,
  loadManagerData,
  onAccountsTouched,
  onLastSeenAccountChanged,
  setAccountScope,
  type AccountSummary,
  setCollapsedFolders,
  listBookmarksWithAccounts,
  listFolders,
  onDataChanged,
  type BookmarkUndo,
} from '../shared/storage';
import { MIME_FOLDER, MIME_POSTS, moveBefore, pruneSelection, rangeIds } from './selection';
import { Confirm, Dropdown, FolderPickerHost, InfoDialog, SortMenu, Toast } from './ui';
import { Card, type RowHandlers } from './Cards';
import { BulkMenu, bulkFolderToast } from './BulkMenu';
import { refreshCacheView, watchRestoredImages } from './cacheView';
import { afterPostsRemoved, deleteAccountDataAndCache } from '../shared/cacheops';
import { ImageViewer, VideoGuide } from './Viewer';
import { AccountSwitcher, AssignDialog, resolveViewAccount } from './Accounts';
import { FolderEdit } from './FolderEdit';
import { inboxOf } from '../shared/folderPicker';
import { SaveCurrent } from './SaveCurrent';
import { Triage } from './Triage';
import { SearchContext } from './PostText';
import { AvatarContext, buildAvatarFallback, type AvatarFallback } from './avatars';
import { SettingsPage } from './Settings';
import { ensureMcpConnected } from './mcpControl';
import { clearStorageError, reportStorageError, useStorageError } from './errorBus';
import { AutoCollectDialog } from '../shared/AutoCollectDialog';
import { OfferBanner, ProgressBanner, startAutoCollect, useCollectRun, watchStart } from './AutoCollect';
import { currentVersion } from '../shared/version';
import { UpdateAvailable } from './UpdateAvailable';
import { REPO_URL } from '../shared/links';
import { SidebarResize } from './SidebarResize';
import { useCompact } from './useCompact';
import { reuseBookmarks, reuseFolders } from './reuse';

const sorts = (): [SortKey, string][] => [
  ['savedDesc', t('sortSavedDesc')],
  ['savedAsc', t('sortSavedAsc')],
  ['postedDesc', t('sortPostedDesc')],
  ['postedAsc', t('sortPostedAsc')],
];

type ConfirmState =
  | { kind: 'posts'; ids: string[]; archived: boolean }
  | { kind: 'folder'; id: string; remove: typeof local.deleteFolder; impact?: { folders: number; posts: number } }
  | { kind: 'account'; id: string }
  | null;
/** undo の無いトースト (アカウントの切替・割り当ての通知) もある */
type ToastState = { key: number; message: string; undo?: BookmarkUndo; /** 設定の初期化の取り消しなど、ポスト以外の「元に戻す」 */ action?: () => Promise<void> } | null;

/** ポップアップからの入口: #inbox (未分類で開く) と #q=<検索語> (検索語を入れて開く)。読み取ったらハッシュを消す。ほかのハッシュは触らない */
export function takeEntryHash(): { inbox?: boolean; triage?: boolean; q?: string } | null {
  const h = location.hash;
  let out: { inbox?: boolean; triage?: boolean; q?: string } | null = null;
  if (h === '#inbox') out = { inbox: true };
  else if (h === '#triage') out = { inbox: true, triage: true };
  else if (h.startsWith('#q=')) {
    try {
      out = { q: decodeURIComponent(h.slice(3)) };
    } catch {
      out = { q: '' };
    }
  }
  if (out) history.replaceState(null, '', location.pathname + location.search);
  return out;
}

/** 一覧に最初に描くポストの数と、末尾に近づいたときに増やす数 (ビューごと。サイドパネルは 30)。調整しやすいように定数にしてある */
export const PAGE_SIZE: Record<ViewMode, number> = { post: 30, list: 60, grid: 60 };
export const PAGE_SIZE_SIDEPANEL = 30;
/** 「投稿者」メニューに並べる人数の上限。数万人いても、メニューを開いて固まらないようにする */
const AUTHOR_MENU_LIMIT = 500;
/** 末尾のこの件数手前まで来たら、↓ キーで先に増やす */
const KEY_LOOKAHEAD = 5;
/** 「すべて表示」で、描画 1 回ごとに増やす件数 */
const SHOW_ALL_STEP = 100;

/** ドラッグ元から渡された値を、ポスト ID の配列として読む。文字列の配列でなければ null */
function parsePostIds(raw: string): string[] | null {
  try {
    const value: unknown = JSON.parse(raw);
    return Array.isArray(value) && value.every((v) => typeof v === 'string') ? value : null;
  } catch {
    return null;
  }
}

/** 管理タブ、サイドパネル、X 上の管理画面で共用する。 */
export function App({ surface = 'tab', onOverlayClose, onOverlayReady }: {
  surface?: 'tab' | 'sidepanel';
  onOverlayClose?: () => void;
  onOverlayReady?: () => void;
}) {
  // X の上では左右にも余白を取るため、本文が細くなる前にフォルダ一覧をメニューへ移す。
  const compact = useCompact(onOverlayClose ? 820 : undefined);
  const sidebarRef = useRef<HTMLElement>(null);
  const [ready, setReady] = useState(false);
  const [, setLanguage] = useState<DisplayLanguage>('auto');
  const changeLanguage = async (language: DisplayLanguage) => {
    if (await applyLanguage(language)) {
      setDocumentLang();
      setLanguage(language);
    }
  };
  useLayoutEffect(() => {
    if (ready) onOverlayReady?.();
  }, [ready, onOverlayReady]);
  const server = useBackend();
  const noClassify = server?.scopes && !server.scopes.includes('classify');
  const noFolders = server?.scopes && !server.scopes.includes('folders');
  const [localFolders, setFolders] = useState<Folder[]>([]);
  const [localPosts, setBookmarks] = useState<Bookmark[]>([]);
  const [dataReadVersion, setDataReadVersion] = useState(0);
  const [current, setCurrent] = useState(ALL_FOLDER_ID);
  const [showInAncestors, setShowInAncestors] = useState(true);
  const [view, setView] = useState<ViewMode>('post');
  const [normalSort, setSort] = useState<SortKey>('savedDesc');
  const [archiveSort, setArchiveSort] = useState<SortKey>('archivedDesc');
  const inArchive = current === ARCHIVE_ID;
  const sort = inArchive ? archiveSort : normalSort;
  const SORTS = sorts();
  if (inArchive) SORTS.unshift(['archivedDesc', t('sortArchivedDesc')]);
  const [search, setSearch] = useState('');
  const [searchOpen, setSearchOpen] = useState(false);
  const [filters, setFilters] = useState<Filters>({});
  const startSettings = !server && !onOverlayClose && (location.hash === '#settings' || location.hash === '#diagnostics');
  const [page, setPage] = useState<'bookmarks' | 'settings'>(startSettings ? 'settings' : 'bookmarks');
  const openSettings = () => {
    if (server) return void chrome.runtime.openOptionsPage();
    if (onOverlayClose) void openManagerTab('#settings');
    else setPage('settings');
  };
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [anchor, setAnchor] = useState<string | null>(null);
  const [focusId, setFocusId] = useState<string | null>(null);
  const [confirmState, setConfirmState] = useState<ConfirmState>(null);
  const [menu, setMenu] = useState<'author' | 'folders' | null>(null);
  /** サイドパネルの「絞り込み」(4 つの条件を畳んだもの) を開いているか */
  const [filterOpen, setFilterOpen] = useState(false);
  /** お知らせの帯が複数あるとき、いま出している帯の番号 (「他に N 件」で切り替える) */
  const [noticeIdx, setNoticeIdx] = useState(0);
  /** 自動取り込みの開始の指示が、x.com のブックマークの一覧で受け取られなかった */
  const [startMissed, setStartMissed] = useState(false);
  /** 未分類の仕分けモード (v29): 始めた時点のキュー。#triage で開かれたときは、データが読めてから始める */
  const [triage, setTriage] = useState<Bookmark[] | null>(null);
  const [triageMulti, setTriageMulti] = useState(false);
  const [triageWanted, setTriageWanted] = useState(false);
  const [picker, setPicker] = useState<string | null>(null);
  const [editing, setEditing] = useState<string | null>(null);
  const [creatingFolder, setCreatingFolder] = useState(false);
  const [collapsed, setCollapsed] = useState<Set<string>>(new Set());
  const [toast, setToast] = useState<ToastState>(null);
  const [dragOver, setDragOver] = useState<{ id: string; kind: 'folder' | 'posts'; inside?: boolean } | null>(null);
  // dragover 中は getData が保護されるため、同じ行へのドロップ判定には dragstart の ID を使う。
  // 選択・確認・ドラッグ中は、後から届いた同期位置で古い選択を確定しない。
  const [dragging, setDragging] = useState(false);
  const snapshot = useRef(server);
  if (!triage && !selected.size && !confirmState && !dragging && !picker && !editing && !creatingFolder) {
    snapshot.current = server;
  }
  const backend = snapshot.current;
  const folders = backend?.folders ?? localFolders;
  const bookmarks = backend?.posts ?? localPosts;
  const library = backend ?? local;
  const draggedFolder = useRef<string | null>(null);
  const clearDrag = () => {
    setDragging(false);
    draggedFolder.current = null;
    setDragOver(null);
  };
  useEffect(() => {
    const cancel = (e: KeyboardEvent) => { if (e.key === 'Escape') clearDrag(); };
    document.addEventListener('dragend', clearDrag);
    document.addEventListener('keydown', cancel);
    return () => {
      document.removeEventListener('dragend', clearDrag);
      document.removeEventListener('keydown', cancel);
    };
  }, []);
  // 管理画面を開いたとき: 連携がオンで切れていれば、つなぎ直す (つながっていれば何もしない。計画書の「開いたときにつなぎ直す」)
  useEffect(() => {
    if (!server) void ensureMcpConnected().catch(() => undefined);
  }, []);
  // 開始の取りこぼしを確かめるタイマー。画面が消えたら止める
  const watchTimer = useRef<ReturnType<typeof setTimeout>>();
  useEffect(() => () => clearTimeout(watchTimer.current), []);
  const [showHow, setShowHow] = useState(false);
  const [bannerOn, setBannerOn] = useState(false);
  /** 更新した直後の最初の起動だけ出すお知らせ (更新後のバージョン) */
  const [updated, setUpdated] = useState<string | null>(null);
  const storageError = useStorageError();
  /** ブックマークの自動取り込み (v15): 設定、確認ダイアログ、「あとで」(この画面を開いている間だけ案内を隠す)、取り込みの状態 */
  const [autoCfg, setAutoCfg] = useState<AutoCollectSettings>(DEFAULT_AUTO_COLLECT);
  const [autoOpen, setAutoOpen] = useState(false);
  const [offerLater, setOfferLater] = useState(false);
  const currentRun = useCollectRun(!server || !!server.collection);
  const collectRun = currentRun?.serverBinding === server?.collection?.binding &&
    (!server || currentRun?.accountId === server.collection?.handle) ? currentRun : null;
  const [runClosed, setRunClosed] = useState(0);
  const [pending, setPending] = useState(0);
  const [accounts, setAccounts] = useState<AccountSummary[]>([]);
  const [viewId, setViewId] = useState(UNKNOWN_ACCOUNT_ID);
  const [lastSeen, setLastSeen] = useState<Account | null>(null);
  const [recentVersion, setRecentVersion] = useState(0);
  const [assignFrom, setAssignFrom] = useState<string | null>(null);
  /** 画像ビューア / 動画の案内 (どのポストの何枚目か)。閉じたときのフォーカスは Viewer が元のボタンへ戻す */
  const [viewer, setViewer] = useState<{ kind: 'image'; tweetId: string; index: number } | { kind: 'video'; tweetId: string } | null>(null);
  const viewRef = useRef(UNKNOWN_ACCOUNT_ID);
  const lastRef = useRef<Account | null>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const toolbarRef = useRef<HTMLDivElement>(null);
  const topRef = useRef<HTMLDivElement>(null);
  const chipsRef = useRef<HTMLDivElement>(null);
  const [splitFilters, setSplitFilters] = useState(false);
  const [toolbarOffset, setToolbarOffset] = useState(140);
  useLayoutEffect(() => {
    if (!ready || compact || page !== 'bookmarks') return;
    const measure = () => {
      const topHeight = topRef.current?.getBoundingClientRect().height ?? 0;
      const filtersHeight = chipsRef.current?.getBoundingClientRect().height ?? 0;
      const toolbar = toolbarRef.current;
      if (!toolbar) return;
      const style = getComputedStyle(toolbar);
      const px = (value: string) => parseFloat(value) || 0;
      const inset = px(style.paddingTop) + px(style.paddingBottom) + px(style.borderTopWidth) + px(style.borderBottomWidth);
      // 折り返した行と不透明な内側余白を含める。小さい画面ではフィルタだけ固定を解く。
      const combined = topHeight + filtersHeight + inset + px(style.rowGap || style.gap);
      const split = combined > window.innerHeight / 2;
      setSplitFilters(split);
      setToolbarOffset(Math.ceil((split ? topHeight + inset : combined) + 8));
    };
    measure();
    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(measure);
    if (toolbarRef.current) observer?.observe(toolbarRef.current);
    if (topRef.current) observer?.observe(topRef.current);
    if (chipsRef.current) observer?.observe(chipsRef.current);
    window.addEventListener('resize', measure);
    return () => { observer?.disconnect(); window.removeEventListener('resize', measure); };
  }, [ready, compact, page, splitFilters]);

  /** 表示するアカウントを切り替える (保存層の対象も合わせる)。データの読み直しは呼び出し側 */
  const applyView = (id: string) => {
    viewRef.current = id;
    if (!server) setAccountScope(id);
    setViewId(id);
  };
  const ownWrites = useRef(0);
  const dataChangedDuringOwnWrite = useRef(false);
  const reloadSeq = useRef(0);
  /** 保存の変更通知による読み直しの予約。直後に自分で読み直すなら、予約は取り消して 1 回で済ませる */
  const eventReloadTimer = useRef<ReturnType<typeof setTimeout>>();
  const reload = async () => {
    if (server) return;
    clearTimeout(eventReloadTimer.current);
    eventReloadTimer.current = undefined;
    // 読み込み中に別の読み直しやアカウントの切替があったら、古い結果で画面を上書きしない
    const seq = ++reloadSeq.current;
    const startedView = viewRef.current;
    const [f, { bookmarks: b, accounts: accs }] = await Promise.all([listFolders(), listBookmarksWithAccounts()]);
    if (seq !== reloadSeq.current || startedView !== viewRef.current) return;
    setFolders((prev) => reuseFolders(prev, f));
    setBookmarks((prev) => reuseBookmarks(prev, b));
    setDataReadVersion((version) => version + 1);
    setAccounts(accs);
    const existing = new Set(b.map((x) => x.tweetId));
    setSelected((s) => pruneSelection(s, existing));
  };
  /** 操作中の読み直しで拾えなかった変更通知を、最後の操作が終わったときに回収する。 */
  const endOwnWrite = async () => {
    ownWrites.current--;
    if (ownWrites.current === 0 && dataChangedDuringOwnWrite.current) {
      dataChangedDuringOwnWrite.current = false;
      await reload().catch(() => {});
    }
  };
  const loadHint = async () => {
    const accountId = viewRef.current;
    const h = await getImportHint(accountId);
    if (accountId !== viewRef.current) return;
    setPending(h.pending);
    setBannerOn(shouldShowImportHint(h));
  };
  useLayoutEffect(() => {
    const entry = takeEntryHash(); // ポップアップからの入口 (#inbox / #q=…)。読んだらハッシュを消す。lastFolderId より優先する
    let initializing = true;
    let lastChanged = false;
    void (async () => {
      if (server) {
        const s = await getSettings();
        applyView(server.account);
        if (server.collection) {
          const { handle } = server.collection;
          setLastSeen({ handle, id: handle, lastSeenAt: 0 });
          setAutoCfg(s.autoCollect);
        }
        setShowInAncestors(s.showInAncestors);
        setCollapsed(new Set(s.folderTreeCollapsed));
        setCurrent(entry?.inbox ? INBOX_ID : ALL_FOLDER_ID);
        setSearch(entry?.q ?? '');
        setSearchOpen(entry?.q !== undefined);
        setTriageWanted(!!entry?.triage);
        setView(s.viewMode);
        setSort(s.sortKey);
        setReady(true);
        return;
      }
      const seq = reloadSeq.current;
      const ver = currentVersion();
      const initialSettings = getSettings();
      void refreshCacheView(initialSettings);
      const initialData = loadManagerData();
      const accountData = Promise.all([initialSettings, getLastSeenAccount(), initialData]).then(
        async ([settings, last, initial]) => {
          const id = resolveViewAccount(settings.viewAccount, last, initial.accounts);
          const data = await initial.forAccount(id);
          return { id, last, data, accounts: initial.accounts };
        },
      );
      const [s, { id, last, data, accounts }, previous] = await Promise.all([
        initialSettings.then(async (settings) => {
          await changeLanguage(settings.language);
          return settings;
        }),
        accountData,
        noteRunVersion(ver),
      ]);
      // 本文を待つ間の切り替えを初回の読み出し結果で巻き戻さない。
      let latest = last;
      while (lastChanged) {
        lastChanged = false;
        latest = await getLastSeenAccount();
      }
      initializing = false;
      lastRef.current = latest;
      setLastSeen(latest);
      setAutoCfg(s.autoCollect);
      setShowInAncestors(s.showInAncestors);
      setCollapsed(new Set(s.folderTreeCollapsed));
      const active = resolveViewAccount(s.viewAccount, latest, accounts);
      applyView(active);
      if (id === active && seq === reloadSeq.current) {
        setFolders((prev) => reuseFolders(prev, data.folders));
        setBookmarks((prev) => reuseBookmarks(prev, data.bookmarks));
        setDataReadVersion((version) => version + 1);
        setAccounts(accounts);
      } else {
        // 初期読み込み中に保存の変更通知があれば、古い一覧を使わず通常どおり読み直す。
        await reload();
      }
      void loadHint().catch(() => reportStorageError());
      if (previous) setUpdated(ver);
      if (entry?.triage) setTriageWanted(true);
      setCurrent(entry?.inbox ? INBOX_ID : entry?.q !== undefined ? ALL_FOLDER_ID : s.lastFolderId);
      if (entry?.q !== undefined) {
        setSearch(entry.q);
        setSearchOpen(true);
      }
      setView(s.viewMode);
      setSort(s.sortKey);
      setReady(true);
    })().catch(() => {
      initializing = false;
      reportStorageError(); // 読み込めなかったことを画面に出す (空の画面のままにしない)
      setReady(true);
    });
    const onHash = () => {
      if (onOverlayClose) return;
      if (location.hash === '#settings' || location.hash === '#diagnostics') {
        setTriage(null);
        if (server && location.hash === '#diagnostics') return server.diagnose?.();
        openSettings();
        return;
      }
      const e = takeEntryHash();
      if (e) setTriage(null);
      if (e?.inbox) {
        setSearch('');
        setSearchOpen(false);
        chooseView(INBOX_ID);
        if (e.triage) setTriageWanted(true);
      }
      else if (e?.q !== undefined) {
        chooseView(ALL_FOLDER_ID);
        setSearch(e.q);
        setSearchOpen(true);
      }
    };
    window.addEventListener('hashchange', onHash);
    // 別タブ (x.com) での保存・取り込み・アカウント切替も反映
    if (server) {
      const off = onSettingsChanged(s => {
        if (server?.collection) setAutoCfg(s.autoCollect);
        void changeLanguage(s.language);
        setShowInAncestors(s.showInAncestors);
        setCollapsed(new Set(s.folderTreeCollapsed));
      });
      return () => {
        off();
        window.removeEventListener('hashchange', onHash);
      };
    }
    const offs = [
      watchRestoredImages(),
      () => window.removeEventListener('hashchange', onHash),
      onSettingsChanged((c) => {
        void changeLanguage(c.language);
        setAutoCfg(c.autoCollect);
        setShowInAncestors(c.showInAncestors);
        setCollapsed(new Set(c.folderTreeCollapsed));
      }),
      onDataChanged(() => {
        if (ownWrites.current > 0) dataChangedDuringOwnWrite.current = true;
        else if (eventReloadTimer.current === undefined) {
          // 子の部品の保存は、通知のあとに onSaved などで読み直しが続く。次の周期まで待ち、重なったら 1 回にまとめる
          eventReloadTimer.current = setTimeout(() => {
            eventReloadTimer.current = undefined;
            void reload().catch(() => {});
          }, 0);
        }
      }),
      onImportHintChanged(() => void loadHint()),
      // 同じ投稿・フォルダの取り込みでも、accounts の時刻だけの変更で七日の境目を進める。
      onAccountsTouched(() => setRecentVersion((version) => version + 1)),
      onLastSeenAccountChanged(() => {
        // 同じアカウントの定期通知でも、従来の全件読み直しと同じく七日の境目を進める。
        setRecentVersion((version) => version + 1);
        if (initializing) lastChanged = true;
        else void onLastSeen();
      }),
    ];
    return () => {
      clearTimeout(eventReloadTimer.current);
      offs.forEach((o) => o());
    };
  }, []);

  // スクロールしているのは画面全体 (window)。一覧と設定が同じスクロールを共有するので、画面・フォルダ・並べ替え・検索・絞り込みを替えたときに位置を決める。
  // 保存データが変わっただけの再読み込み (自動取り込み中など) では、この依存が変わらないので、位置は動かさない。位置は保存データに入れない
  const pageRef = useRef(page);
  pageRef.current = page;
  const listScroll = useRef<{ folder: string; y: number } | null>(null);
  const scrollPrev = useRef({ page, mounted: false });
  useEffect(() => {
    const onScroll = () => {
      if (pageRef.current === 'bookmarks') listScroll.current = { folder: currentRef.current, y: window.scrollY };
    };
    window.addEventListener('scroll', onScroll, { passive: true });
    return () => window.removeEventListener('scroll', onScroll);
  }, []);
  const currentRef = useRef(current);
  currentRef.current = current;
  const filtersKey = JSON.stringify(filters);
  useLayoutEffect(() => {
    const prev = scrollPrev.current;
    scrollPrev.current = { page, mounted: true };
    if (!prev.mounted) return;
    const saved = listScroll.current;
    // 設定から一覧へ戻ったとき: 同じフォルダなら、移る前の位置へ。フォルダが変わっていたら先頭
    const y = page === 'bookmarks' && prev.page === 'settings' && saved && saved.folder === current ? saved.y : 0;
    window.scrollTo({ top: y, left: 0, behavior: 'instant' as ScrollBehavior });
  }, [page, current, sort, search, filtersKey]);

  // 最後に開いたフォルダ / 表示形式 / 並べ替えを chrome.storage.local に保存 (localStorage は使わない)
  const chooseView = (id: string) => {
    if (location.hash === '#settings' || location.hash === '#diagnostics') {
      history.replaceState(null, '', location.pathname + location.search);
    }
    setPicker(null);
    setCurrent(id);
    setPage('bookmarks');
    setSelected(new Set());
    setFilters({});
    setEditing(null);
    setCreatingFolder(false);
    setMenu(null);
    setFilterOpen(false);
    if (!server) void updateSettings({ lastFolderId: id }).catch(() => {});
  };
  const chooseMode = (m: ViewMode) => {
    setView(m);
    void updateSettings({ viewMode: m }).catch(() => {});
  };
  const chooseSort = (s: SortKey) => {
    if (inArchive) return setArchiveSort(s);
    setSort(s);
    void updateSettings({ sortKey: s }).catch(() => {});
  };

  /** x.com で読み取ったアカウントが変わった。別のアカウントに切り替わったら、そのアカウントの表示に切り替えて知らせる */
  const onLastSeen = async () => {
    const next = await getLastSeenAccount();
    const prev = lastRef.current;
    lastRef.current = next;
    setLastSeen(next);
    if (next?.id === prev?.id) return;
    const s = next ? await getSettings() : null;
    if (!next || (prev === null && s?.viewAccount)) {
      // 表示を替えない場合も、保存 0 件の候補の追加・削除を切替メニューに反映する。
      // 操作中の古い読み出しが後で一覧を戻す場合は、操作終了時にも回収する。
      if (ownWrites.current > 0) dataChangedDuringOwnWrite.current = true;
      setAccounts(await listAccounts());
      return;
    }
    if (prev !== null) void updateSettings({ viewAccount: '' }).catch(() => {}); // 別のアカウントに切り替えた: 手動の選択は解く
    switchTo(next.id);
    if (prev !== null) setToast({ key: Date.now(), message: t('accountSwitched', accountLabel(next)) });
  };
  /** 設定の初期化 / 取り消し / 全データ削除のあと、保存されている設定とデータから表示を作り直す (リロード不要) */
  const reapplySettings = async () => {
    const [s, accs] = await Promise.all([getSettings(), listAccounts()]);
    setView(s.viewMode);
    setSort(s.sortKey);
    lastRef.current = await getLastSeenAccount();
    setLastSeen(lastRef.current);
    applyView(resolveViewAccount(s.viewAccount, lastRef.current, accs));
    setCurrent(s.lastFolderId);
    setFilters({});
    setSelected(new Set());
    await Promise.all([reload(), loadHint()]);
  };
  /** 表示アカウントを切り替えて、データと表示状態を読み直す */
  const switchTo = (id: string) => {
    setTriage(null);
    setConfirmState(null);
    setToast(null);
    setBookmarks([]);
    applyView(id);
    chooseView(ALL_FOLDER_ID);
    setSearch('');
    void Promise.all([reload(), loadHint()]);
  };
  const pickAccount = (id: string) => {
    void updateSettings({ viewAccount: id === lastRef.current?.id ? '' : id }).catch(() => {}); // x.com でログイン中のアカウントは「選んでいない」と同じ (追従する)
    switchTo(id);
  };
  const afterAccountChange = async (removedOrMovedId: string, nextId?: string) => {
    if (viewRef.current === removedOrMovedId) {
      const accs = await listAccounts();
      const id = nextId ?? resolveViewAccount('', lastRef.current, accs.filter((a) => a.account.id !== removedOrMovedId));
      void updateSettings({ viewAccount: id === lastRef.current?.id ? '' : id }).catch(() => {});
      switchTo(id);
    } else await reload();
  };

  // 取り込み案内バナーの「閉じる」: 閉じた時点の件数を保存し、件数が増えるまで出さない
  const dismissBanner = () => {
    setBannerOn(false);
    void dismissImportHint(viewRef.current);
  };

  // 取り消しトースト: 5 秒で消える
  useEffect(() => {
    if (!toast) return;
    const id = setTimeout(() => setToast(null), 5000);
    return () => clearTimeout(id);
  }, [toast?.key]);

  const storedInbox = useMemo(() => folders.find((f) => f.id === INBOX_ID), [folders]);
  // 親の再描画のたびに参照が変わると、開いているフォルダ選択の DOM が作り直されるので、保存データが変わるまで使い回す
  const userFolders = useMemo(() => userFoldersOf(folders), [folders]);
  const smartViews = smartFolders(storedInbox);
  const treeRows = useMemo(() => flattenFolders(userFolders, collapsed), [userFolders, collapsed]);
  const toggleTree = (id:string) => {
    const next = new Set(collapsed); if(next.has(id))next.delete(id);else next.add(id);
    setCollapsed(next); void setCollapsedFolders([...next]).catch(reportStorageError);
  };
  useEffect(() => {
    const parents = ancestors(userFolders, current).map(f=>f.id);
    if (!parents.some(id=>collapsed.has(id))) return;
    const next = new Set([...collapsed].filter(id=>!parents.includes(id)));
    setCollapsed(next); void setCollapsedFolders([...next]).catch(reportStorageError);
  }, [current, folders, collapsed]);
  const allViews = [...smartViews, ...userFolders];
  const curFolder = allViews.find((f) => f.id === current) ?? smartViews[0];
  /** バッジ・チップ・ピッカー用。「未分類」の見た目を統一する */
  const folderById = useMemo(() => new Map(folders.map((f) => [f.id, f])), [folders]);
  const folderOf = useCallback((id: string) => (id === INBOX_ID ? inboxView(storedInbox) : folderById.get(id)), [folderById, storedInbox]); // 保存データが変わるまで同じ関数 (Card の memo のため)
  const pickerFolders = useMemo(() => [inboxView(storedInbox), ...userFolders], [storedInbox, userFolders]);
  const leafMembers = useMemo(() => leafMemberResolver(folders), [folders]);

  // オフのときだけ子孫表を作る。検索・並び順の変更では作り直さない。
  const viewDescendants = useMemo(
    () => showInAncestors ? undefined : descendantsMap(folders),
    [folders, showInAncestors],
  );
  const now = Date.now();
  const shown = useMemo(
    () => queryBookmarks(bookmarks, {
      folderId: curFolder.id, search, sort, filters, now, descendantsOf: viewDescendants,
    }),
    [bookmarks, curFolder.id, search, sort, filters, viewDescendants,
      curFolder.id === RECENT_ID ? recentVersion + dataReadVersion : 0],
  );
  // 一覧の ID。shown が変わるときだけ作り直す。tabbableId は一覧の側で 1 回だけ決める (カードごとに全件を走査しない)
  const shownIds = useMemo(() => shown.map((b) => b.tweetId), [shown]);
  useEffect(() => {
    // 未選択のときは、全件の Set を作らない (入力のたびに数万件を走査しないため)
    if (selected.size === 0 && !anchor) return;
    const shownSet = new Set(shownIds);
    // 削除済みポストの pruneSelection とは別に、検索・フィルタなどで隠れた選択を外す。
    setSelected(s => [...s].every(id => shownSet.has(id)) ? s : new Set([...s].filter(id => shownSet.has(id))));
    if (anchor && !shownSet.has(anchor)) setAnchor(null);
  }, [shownIds]);
  // 段階表示: 描くのは shown の先頭から renderCount 件。選択・検索・件数の表示・全選択は、全件 (shown / shownIds) のまま
  const pageSize = surface === 'sidepanel' ? PAGE_SIZE_SIDEPANEL : PAGE_SIZE[view];
  const resetKey = `${curFolder.id}|${search}|${sort}|${filtersKey}|${view}|${pageSize}`;
  const [rcState, setRcState] = useState({ key: resetKey, n: pageSize });
  // フォルダ・検索・並べ替え・絞り込み・表示を替えると初期値に戻る。保存データが変わっただけでは戻らない (スクロール位置が飛ぶため)
  const renderCount = rcState.key === resetKey ? rcState.n : pageSize;
  const growTo = (n: number) => setRcState({ key: resetKey, n: Math.min(shown.length, Math.max(renderCount, n)) });
  const visible = useMemo(() => shown.slice(0, renderCount), [shown, renderCount]);
  const remaining = shown.length - visible.length;
  // 「すべて表示」(v36): 一度に全件を描くと固まるので、描画 1 回ごとに SHOW_ALL_STEP 件ずつ増やす。
  // 始めたときの resetKey を覚え、フォルダ・検索・並べ替えなどが替わって resetKey が変わったら、続きはやめる
  const [expandKey, setExpandKey] = useState<string | null>(null);
  const expanding = expandKey === resetKey && remaining > 0;
  const tabbableId = focusId && visible.some((b) => b.tweetId === focusId) ? focusId : shownIds[0];
  const viewName = curFolder.id === RECENT_ID ? curFolder.name : displayName(curFolder);
  // 左のメニューと見出しの件数は、保存データ・表示用の子孫表が変わるまで使い回す。
  // 「直近 7 日」だけはアカウントの通知でも破棄し、次に表示する時刻で数える。
  // 配列を使い回した読み直しでも、「直近 7 日」の時刻の境界は従来どおり更新する。
  const countCache = useMemo(
    () => countFolders(bookmarks, viewDescendants),
    [bookmarks, viewDescendants],
  );
  // 読み直しの版が進んでも、一覧と子孫表が同じなら全件を数え直さず、時刻に依存する「直近 7 日」だけ捨てる
  const countRecentVersion = useRef(recentVersion);
  const countReadVersion = useRef(dataReadVersion);
  if (countRecentVersion.current !== recentVersion || countReadVersion.current !== dataReadVersion) {
    countCache.delete(RECENT_ID);
    countRecentVersion.current = recentVersion;
    countReadVersion.current = dataReadVersion;
  }
  const count = (id: string) => {
    if (id === RECENT_ID && !countCache.has(id)) countCache.set(id, countFolder(bookmarks, id, now));
    return countCache.get(id) ?? 0;
  };
  // 投稿者の一覧は、メニューを開いているときだけ作る。多すぎると描画が固まるので上限を設け、絞り込み中の投稿者は必ず残す
  const authorMenuOpen = menu === 'author';
  const authors = useMemo(() => {
    if (!authorMenuOpen) return [];
    const all = authorHandles(bookmarks.filter((b) => !!b.archived === inArchive));
    if (all.length <= AUTHOR_MENU_LIMIT) return all;
    const top = all.slice(0, AUTHOR_MENU_LIMIT);
    const picked = filters.handle ? all.find((a) => a.handle === filters.handle) : undefined;
    return picked && !top.includes(picked) ? [...top, picked] : top;
  }, [bookmarks, authorMenuOpen, filters.handle, inArchive]);
  const previousAvatars = useRef<AvatarFallback>(new Map());
  const avatarFallback = useMemo(() => {
    const next = buildAvatarFallback(bookmarks, previousAvatars.current);
    previousAvatars.current = next;
    return next;
  }, [bookmarks]);
  /** 仕分けモードが「削除されたポストを飛ばす」ために見る ID。保存データが変わらない再描画では、同じ Set を渡す */
  const triageOpen = triage !== null;
  const livePosts = server?.posts ?? bookmarks;
  const liveIds = useMemo(
    () => new Set(triageOpen ? livePosts.filter((b) => !b.archived).map((b) => b.tweetId) : []),
    [livePosts, triageOpen],
  );
  const viewerBookmark = viewer ? bookmarks.find((b) => b.tweetId === viewer.tweetId) : undefined;
  const assignSource = accounts.find((a) => a.account.id === assignFrom);
  const unknownCount = accounts.find((a) => a.account.id === UNKNOWN_ACCOUNT_ID)?.count ?? 0;
  const confirmMessage = (c: NonNullable<ConfirmState>) => {
    if (c.kind === 'posts') return t('confirmDeletePosts', c.ids.length);
    if (c.kind === 'account') {
      const a = accounts.find((x) => x.account.id === c.id);
      return t('accountDeleteConfirm', a ? accountLabel(a.account) : c.id, a?.count ?? 0);
    }
    return c.impact && c.impact.folders > 1 ? t('folderDeleteTree',c.impact.folders,c.impact.posts)+' '+t('folderAncestorsRemain') : t('confirmDelete');
  };
  /** ログイン中のアカウントを判定できていて、「アカウント未設定」にデータが残っているとき、割り当てを案内する */
  const unknownOn = unknownCount > 0 && viewId !== UNKNOWN_ACCOUNT_ID && !!lastSeen && page === 'bookmarks';
  const switcher = server ? server.badge : (
    <AccountSwitcher
      accounts={accounts}
      viewId={viewId}
      loggedInId={lastSeen?.id ?? null}
      onPick={pickAccount}
      onAssign={setAssignFrom}
      onDelete={(id) => setConfirmState({ kind: 'account', id })}
    />
  );
  /** サイドパネル下部の保存ボタンを出せない理由 (ログイン中のアカウントが分からない / 表示中と違う) */
  const saveBlocked = !lastSeen ? t('saveCurrentNoAccount') : lastSeen.id !== viewId ? t('saveCurrentWrongAccount', accountLabel(lastSeen)) : undefined;

  /** 一括操作を実行し、件数が変わったら取り消し付きトーストを出す */
  const run = async (op: Promise<BookmarkUndo>, msgKey: string | ((undo: BookmarkUndo) => string)) => {
    // 自分の書き込みの通知はまとめ、成功・失敗後の reload で外部の変更も含めて読み直す。
    ownWrites.current++;
    try {
      const undo = await op;
      // ここまでの通知は今回の読み直しで拾い、読み出し後の通知だけを回収する。
      dataChangedDuringOwnWrite.current = false;
      await reload();
      if (server) clearSelection();
      const n = Object.keys(undo).length;
      if (viewRef.current === viewId && n > 0) {
        const message = t(typeof msgKey === 'string' ? msgKey : msgKey(undo), n);
        setToast({ key: Date.now(), message, undo });
      }
      return true;
    } catch (err) {
      if (server) clearSelection();
      // 保存の失敗 (容量・保存のエラー): 通知を出し、画面は読み直して実際の状態に合わせる
      setToast({ key: Date.now(), message: server && err instanceof StorageError ? err.message : t('errorStorage') });
      dataChangedDuringOwnWrite.current = false;
      await reload().catch(() => {});
      return false;
    } finally {
      await endOwnWrite();
    }
  };
  const changeArchive = (ids: string[], archived: boolean) =>
    run(library.setArchived(ids, archived), archived ? 'archivedCount' : 'unarchivedCount');
  const doUndo = async () => {
    if (toast?.action) {
      const act = toast.action;
      setToast(null);
      await act();
      return;
    }
    if (!toast?.undo) return;
    ownWrites.current++;
    try {
      await library.restoreBookmarks(toast.undo);
      setToast(null);
      dataChangedDuringOwnWrite.current = false;
      await reload();
    } catch (err) {
      const message = server && err instanceof StorageError ? err.message : t('errorStorage');
      setToast({ key: Date.now(), message, undo: server ? undefined : toast.undo });
    } finally {
      await endOwnWrite();
    }
  };

  const clearSelection = () => {
    setSelected(new Set());
    setAnchor(null);
  };
  const toggleSelect = (id: string, shift: boolean) => {
    if (shift && anchor) {
      setSelected((s) => new Set([...s, ...rangeIds(shownIds, anchor, id)]));
    } else {
      setSelected((s) => {
        const n = new Set(s);
        if (n.has(id)) n.delete(id);
        else n.add(id);
        return n;
      });
      setAnchor(id);
    }
    setFocusId(id);
  };
  const targetIds = (): string[] => (selected.size ? [...selected] : focusId ? [focusId] : []);

  /** 描画のあとでフォーカスする行 (未描画の行へ ↓ で移るとき) */
  const pendingFocus = useRef<string | null>(null);
  const focusPending = () => {
    const id = pendingFocus.current;
    if (!id) return;
    const row = [...(listRef.current?.querySelectorAll<HTMLElement>('[data-row]') ?? [])].find((r) => r.dataset.row === id);
    if (row) {
      pendingFocus.current = null;
      row.focus();
      if (!compact) row.scrollIntoView?.({ block: 'nearest' });
    }
  };
  useLayoutEffect(focusPending); // 描画のたびに、待っている行があれば試す

  const onListKeyDown = (e: JSX.TargetedKeyboardEvent<HTMLDivElement>) => {
    const el = e.target as HTMLElement;
    if (el.closest('input,select,textarea')) return; // 入力欄の操作は邪魔しない
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'a') {
      e.preventDefault();
      setSelected(new Set(shownIds)); // 検索結果内を全選択
      return;
    }
    const curId = el.closest<HTMLElement>('[data-row]')?.dataset.row ?? focusId; // 操作中の行 (無ければ最後にフォーカスした行)
    const idx = curId ? shownIds.indexOf(curId) : -1;
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      const nextIdx = Math.min(shownIds.length - 1, Math.max(0, idx + (e.key === 'ArrowDown' ? 1 : -1)));
      const next = shownIds[nextIdx];
      if (next) {
        // 次が未描画、または末尾の手前に来たときは、先に描く件数を増やす (描画のあとでフォーカスする)
        if (nextIdx >= renderCount - KEY_LOOKAHEAD && remaining > 0) growTo(nextIdx + pageSize);
        setFocusId(next);
        pendingFocus.current = next;
        focusPending();
      }
    } else if (e.key === ' ' && el.hasAttribute('data-row') && curId) {
      e.preventDefault();
      toggleSelect(curId, false);
    } else if (e.key === 'Delete' && el.hasAttribute('data-row')) {
      if (server?.scopes && !server.scopes.includes('delete')) return;
      const ids = targetIds();
      if (ids.length) setConfirmState({ kind: 'posts', archived: inArchive, ids });
    } else if (e.key === 'Escape' && selected.size) {
      clearSelection();
    }
  };

  // ドラッグ&ドロップ: ポスト → フォルダ行 (追加 / Alt で移動)、フォルダ → フォルダ行 (並べ替え)
  const virtual = (id: string) => id === ALL_FOLDER_ID || id === RECENT_ID || id === ARCHIVE_ID;
  const onFolderDrop = async (target: Folder, e: DragEvent) => {
    e.preventDefault();
    const inside = dragOver?.id === target.id ? dragOver.inside : folderInside(target, e);
    clearDrag();
    const posts = e.dataTransfer?.getData(MIME_POSTS);
    const dragged = e.dataTransfer?.getData(MIME_FOLDER);
    if (posts ? noClassify : noFolders) return;
    if (posts && !inArchive && !virtual(target.id)) {
      const ids = parsePostIds(posts);
      if (!ids) return; // 他のアプリや壊れたデータのドロップは無視する
      if (e.altKey) await run(library.moveToFolder(ids, virtual(current) ? null : current, target.id), 'toastMoved');
      else await run(library.addToFolders(ids, [target.id]), 'toastAdded');
    } else if (dragged && !virtual(target.id) && target.id !== INBOX_ID) {
      const parentId = inside ? target.id : target.parentId ?? null;
      if (!canParent(userFolders, dragged, parentId, viewId)) return;
      const order = userFolders.map(f=>f.id);
      // 中へ入れるときは、その親の子の末尾へ。そうでなければ、対象の前へ
      const ordered = inside ? [...order.filter((id) => id !== dragged), dragged] : moveBefore(order, dragged, target.id);
      ownWrites.current++;
      try {
        await library.reorderFolders(ordered, { id: dragged, parentId });
        dataChangedDuringOwnWrite.current = false;
        await reload();
      } catch (err) {
        if (server && err instanceof StorageError) setToast({ key: Date.now(), message: err.message });
        else reportStorageError();
      } finally {
        await endOwnWrite();
      }
    }
  };
  const folderInside = (f:Folder,e:DragEvent) => {
    const r=(e.currentTarget as HTMLElement).getBoundingClientRect();
    return r.height > 0 && e.clientY >= r.top+r.height/3 && e.clientY < r.bottom-r.height/3;
  };
  const requestDeleteFolder = async (f: Folder) => {
    // 件数を調べている間に別タブで子が移動しても、同じ位置で削除を照合する。
    try {
      const impact = await library.folderDeletionImpact(f.id);
      setConfirmState({ kind: 'folder', id: f.id, impact, remove: library.deleteFolder });
    } catch {
      reportStorageError();
    } finally {
      setEditing(null);
    }
  };
  const folderDroppable = (f: Folder, types: readonly string[]) =>
    (types.includes(MIME_POSTS) && !inArchive && !virtual(f.id)) ||
    (types.includes(MIME_FOLDER) && !virtual(f.id) && f.id !== INBOX_ID);

  const bulkIds = useMemo(() => [...selected], [selected]);
  // BulkMenu の useMemo が毎回無効にならないよう、選択か一覧が変わるまで同じ配列を渡す
  const selectedBookmarks = useMemo(
    () => (selected.size ? bookmarks.filter((b) => selected.has(b.tweetId)) : []),
    [bookmarks, selected],
  );

  const editNode = (f: Folder) => {
    if (editing !== f.id) return null;
    return (
      <Dropdown fixed onClose={() => setEditing(null)} label={t('folderMore')} class="menu-wide menu-edit">
        <FolderEdit
          folder={f}
          onCancel={() => setEditing(null)}
          existing={[inboxOf(folders), ...folders]}
          onSaved={() => { setEditing(null); void reload(); }}
          onRequestDelete={() => void requestDeleteFolder(f)}
        />
      </Dropdown>
    );
  };

  const viewRow = (f: Folder, opts: { smart?: boolean; depth?:number; hasChildren?:boolean } = {}) => {
    const reorderable = !opts.smart && !noFolders;
    const n = count(f.id);
    const label = f.id === RECENT_ID ? f.name : displayName(f);
    const depth = opts.depth ?? 1;
    /** 段に合わせた字下げ (1 段ごとに 18px) */
    const indent = (d: number) => 10 + (d - 1) * 18 + 'px';
    /** ドラッグ中の、この行への落とし先の見た目 (フォルダなら、中へ入れる / 前へ入れる) */
    const dropClass =
      dragOver?.id !== f.id ? '' : dragOver.kind !== 'folder' ? ' drop' : dragOver.inside ? ' drop-child' : ' drop-before';
    return (
      <div
        key={f.id}
        class={`fr${f.id === curFolder.id && page === 'bookmarks' ? ' on' : ''}${dropClass}`}
        data-folder-id={f.id}
        data-depth={depth}
        style={reorderable ? { paddingLeft: indent(depth), '--drop-indent': indent(depth + (dragOver?.inside ? 1 : 0)) } : undefined}
        role="button"
        tabIndex={0}
        aria-current={f.id === curFolder.id && page === 'bookmarks' ? 'true' : undefined}
        title={virtual(f.id) ? undefined : t('dragHint')}
        draggable={reorderable && editing !== f.id}
        onDragStart={(e) => {
          setDragging(true);
          draggedFolder.current = f.id;
          setDragOver(null);
          e.dataTransfer?.setData(MIME_FOLDER, f.id);
          if (e.dataTransfer) e.dataTransfer.effectAllowed = 'move';
        }}
        onDragOver={(e) => {
          const types = e.dataTransfer?.types ?? [];
          const kind = types.includes(MIME_POSTS) ? 'posts' : 'folder';
          const inside = kind === 'folder' && folderInside(f,e);
          const from = draggedFolder.current;
          const badFolderDrop =
            kind === 'folder' && (!from || from === f.id || !canParent(userFolders, from, inside ? f.id : f.parentId, viewId));
          if (!folderDroppable(f, types) || badFolderDrop) {
            setDragOver(null);
            return;
          }
          e.preventDefault();
          if (e.dataTransfer) e.dataTransfer.dropEffect = kind === 'folder' || e.altKey ? 'move' : 'copy';
          // dragover は 60 Hz で来る。同じ落とし先なら同じ参照を返して、画面全体を再描画しない
          setDragOver((d) => (d && d.id === f.id && d.kind === kind && d.inside === inside ? d : { id: f.id, kind, inside }));
        }}
        onDragLeave={(e) => {
          if (e.relatedTarget instanceof Node && e.currentTarget.contains(e.relatedTarget)) return;
          setDragOver((d) => (d?.id === f.id ? null : d));
        }}
        onDrop={(e) => void onFolderDrop(f, e)}
        onClick={() => chooseView(f.id)}
        onKeyDown={(e) => {
          if (e.target !== e.currentTarget) return;
          if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault();
            chooseView(f.id);
          }
        }}
      >
        {reorderable &&
          (opts.hasChildren ? (
            <button
              data-tree-toggle
              class="tree-toggle"
              aria-label={t(collapsed.has(f.id) ? 'treeExpand' : 'treeCollapse')}
              aria-expanded={!collapsed.has(f.id)}
              onClick={(e) => {
                e.stopPropagation();
                toggleTree(f.id);
              }}
            >
              <Icon name={collapsed.has(f.id) ? 'ti-chevron-right' : 'ti-chevron-down'} />
            </button>
          ) : (
            <span class="tree-spacer" />
          ))}
        <Icon name={f.icon} color={f.color} />
        <span class="fr-name">{label}</span>
        {f.id === INBOX_ID && n > 0 ? <span class="badge">{n}</span> : <span class="n">{n}</span>}
        {reorderable && (
          <span class="menu-anchor more" onClick={(e) => e.stopPropagation()}>
            <button
              class="icon-btn more-btn"
              disabled={noFolders}
              aria-label={`${t('folderMore')}: ${label}`}
              title={t('folderMore')}
              aria-expanded={editing === f.id}
              onClick={(e) => {
                e.stopPropagation();
                setCreatingFolder(false);
                setEditing(editing === f.id ? null : f.id);
              }}
            >
              <Icon name="ti-dots" />
            </button>
            {editNode(f)}
          </span>
        )}
      </div>
    );
  };

  const newFolder = () => {
    if (noFolders) return;
    setEditing(null);
    setMenu(null);
    setCreatingFolder(true);
  };
  const createNode = creatingFolder && (
    <Dropdown fixed onClose={() => setCreatingFolder(false)} label={t('newFolder')} class="menu-wide menu-edit">
      <FolderEdit
        onCancel={() => setCreatingFolder(false)}
        existing={[inboxOf(folders), ...folders]}
        onSaved={(f) => {
          setCreatingFolder(false);
          if (f) void reload().then(() => chooseView(f.id));
        }}
      />
    </Dropdown>
  );

  // ---- 共通パーツ ----
  const searchBox = (
    <label class="search">
      <Icon name="ti-search" />
      <input
        type="search"
        placeholder={t('searchPlaceholder')}
        aria-label={t('search')}
        value={search}
        onInput={(e) => setSearch((e.target as HTMLInputElement).value)}
      />
    </label>
  );
  const viewModes = [
    ['post', 'ti-layout-list', t('postView')],
    ['list', 'ti-list', t('listView')],
    ['grid', 'ti-layout-grid', t('gridView')],
  ] as const;
  const viewIndex = Math.max(0, viewModes.findIndex(([m]) => m === view));
  const viewSeg = (
    <div class="seg" role="group" aria-label={t('viewLabel')} style={{ '--n': viewModes.length, '--i': viewIndex }}>
      <span class="seg-thumb" aria-hidden="true" />
      {viewModes.map(([m, icon, label]) => (
        <button class={view === m ? 'on' : ''} aria-pressed={view === m} aria-label={label} title={label} onClick={() => chooseMode(m)}>
          <Icon name={icon} />
        </button>
      ))}
    </div>
  );
  const sortMenu = <SortMenu label={t('sortLabel')} value={sort} options={SORTS} onChange={chooseSort} />;
  /** サイドパネルの「タブで開く」。タブ側の「サイドパネルで開く」はサイドバー下部 (広い) に置く */
  const switchIcons =
    surface === 'sidepanel' ? (
      <button class="icon-btn bordered" aria-label={t('openInTab')} title={t('openInTab')} onClick={() => void openManagerTab()}>
        <Icon name="ti-external-link" />
      </button>
    ) : null;

  const importOn = bannerOn && page === 'bookmarks' && !compact;
  /**
   * お知らせの帯は、いちばん大事な 1 本だけを出し、残りは「他に N 件」で次の帯に切り替える (v19-B)。
   * 優先順: アカウント未設定の割り当て → ブックマークの取り込みの案内。自動取り込みの進捗は状態の表示なので、この対象ではない。
   */
  const noticeKinds = [...(unknownOn ? (['unknown'] as const) : []), ...(importOn ? (['import'] as const) : [])];
  const noticeKind = noticeKinds.length ? noticeKinds[noticeIdx % noticeKinds.length] : null;
  const moreBtn =
    noticeKinds.length > 1 ? (
      <button class="banner-more" aria-label={t('noticeMore', noticeKinds.length - 1)} onClick={() => setNoticeIdx((i) => i + 1)}>
        {t('noticeMore', noticeKinds.length - 1)} <Icon name="ti-chevron-down" />
      </button>
    ) : null;
  const noticeBand =
    noticeKind === 'unknown' ? (
      <div class="banner" role="region" aria-label={t('accountUnknownName')}>
        <Icon name="ti-user-question" />
        <span class="banner-text">{t('accountUnknownBanner', unknownCount)}</span>
        <button class="banner-btn" onClick={() => setAssignFrom(UNKNOWN_ACCOUNT_ID)}>
          {t('accountAssign')}
        </button>
        {moreBtn}
      </div>
    ) : noticeKind === 'import' ? (
      <div class="banner" role="region" aria-label={t('importHow')}>
        <Icon name="ti-download" />
        <span class="banner-text">{t('importBanner', pending)}</span>
        <button class="banner-btn" onClick={() => setShowHow(true)}>
          {t('importHow')}
        </button>
        {moreBtn}
        <button class="icon-btn" aria-label={t('dismiss')} title={t('dismiss')} onClick={dismissBanner}>
          <Icon name="ti-x" />
        </button>
      </div>
    ) : null;

  /** 絞り込みの 4 つの条件 (画像あり / 動画あり / リンクあり / 投稿者)。管理画面では常に見えて、サイドパネルでは「絞り込み」に畳む */
  const filterItems = (
    <>
      {(
        [
          ['image', 'ti-photo', t('filterImage')],
          ['video', 'ti-video', t('filterVideo')],
          ['link', 'ti-link', t('filterLink')],
        ] as const
      ).map(([k, icon, label]) => (
        <button class={`chip filter${filters[k] ? ' on' : ''}`} aria-pressed={!!filters[k]} onClick={() => setFilters({ ...filters, [k]: !filters[k] })}>
          <Icon name={filters[k] ? 'ti-check' : icon} /> {label}
        </button>
      ))}
      <span class="menu-anchor">
        <button
          class={`chip filter${filters.handle ? ' on' : ''}`}
          aria-haspopup="menu"
          aria-expanded={menu === 'author'}
          onClick={() => setMenu(menu === 'author' ? null : 'author')}
        >
          <Icon name="ti-user" /> {filters.handle ?? t('filterAuthor')}
          {filters.handle && (
            <span
              role="button"
              aria-label={t('clearFilters')}
              class="x"
              onClick={(e) => {
                e.stopPropagation();
                setFilters({ ...filters, handle: undefined });
              }}
            >
              <Icon name="ti-x" />
            </span>
          )}
        </button>
        {menu === 'author' && (
          <Dropdown onClose={() => setMenu(null)} label={t('filterAuthor')} class="menu-scroll">
            {authors.map((a) => (
              <button
                class="menu-item"
                aria-pressed={filters.handle === a.handle}
                onClick={() => {
                  setFilters({ ...filters, handle: filters.handle === a.handle ? undefined : a.handle });
                  setMenu(null);
                }}
              >
                <span class="fr-name">{a.handle}</span>
                <span class="n">{a.count}</span>
              </button>
            ))}
          </Dropdown>
        )}
      </span>
    </>
  );

  const bulkMenu =
    selected.size > 0 ? (
      <BulkMenu
        archived={inArchive}
        onArchive={() => void changeArchive(bulkIds, !inArchive)}
        count={selected.size}
        folders={pickerFolders}
        bookmarks={selectedBookmarks}
        onConfirm={(addIds, removeIds) => run(
          library.changeBookmarkFolders(bulkIds, addIds, removeIds),
          undo => bulkFolderToast(undo, addIds, removeIds),
        )}
        onDelete={() => setConfirmState({ kind: 'posts', archived: inArchive, ids: bulkIds })}
        onSelectAll={() => setSelected(new Set(shownIds))}
        allSelected={selected.size === shownIds.length}
        onClear={clearSelection}
      />
    ) : null;
  /** 管理画面: 絞り込みの行。複数選択のボタンは右端に置く (行はいつもあるので、選択のたびに一覧はずれない) */
  const chips = (
    <div class="chips" ref={chipsRef} role="group" aria-label={t('filterAuthor')}>
      {filterItems}
      {bulkMenu}
    </div>
  );
  const filterCount = (['image', 'video', 'link', 'handle'] as const).filter((k) => !!filters[k]).length;
  /** サイドパネル: 「絞り込み」ボタン。押すと 4 つの条件が開く。選んでいるあいだは件数のバッジを出す */
  const filterButton = (
    <span class="menu-anchor">
      <button
        class={`chip filter fbtn${filterCount ? ' on' : ''}`}
        aria-haspopup="true"
        aria-expanded={filterOpen}
        aria-label={t('filterButton')}
        title={t('filterButton')}
        onClick={() => setFilterOpen(!filterOpen)}
      >
        <Icon name="ti-adjustments-horizontal" /> <span class="fbtn-label">{t('filterButton')}</span>
        {filterCount > 0 && <span class="count-badge">{filterCount}</span>}
      </button>
      {filterOpen && (
        <Dropdown fixed onClose={() => setFilterOpen(false)} label={t('filterButton')} class="menu-filter">
          <div class="chips" role="group" aria-label={t('filterButton')}>
            {filterItems}
          </div>
        </Dropdown>
      )}
    </span>
  );

  const searching = search.trim() !== '' || hasActiveFilters(filters);
  /** 始めた時点の未分類を、いまの並び順で固定した列にして、仕分けモードを始める。0 件なら完了のダイアログを出す */
  const startTriage = async () => {
    if (noClassify) return;
    try {
      // 取り込み完了の直後でも、最後に保存された分が入るよう、始める直前に保存データを読み直す (state が古いことがある)
      const [fresh, settings] = await Promise.all([library.listBookmarks(), getSettings()]);
      if (viewRef.current !== viewId) return;
      setBookmarks((prev) => reuseBookmarks(prev, fresh));
      setDataReadVersion((version) => version + 1);
      const queue = queryBookmarks(fresh, { folderId: INBOX_ID, search: '', sort, filters: {}, now: Date.now() });
      setTriageMulti(settings.triageMulti === true);
      setTriage(queue);
    } catch {
      reportStorageError(); // 読み込めなかったときは始めない
    }
  };
  useEffect(() => {
    if (!triageWanted || !ready) return;
    setTriageWanted(false);
    void startTriage();
  }, [triageWanted, ready]);
  const clearAll = () => {
    setSearch('');
    setFilters({});
  };
  const empty =
    shown.length === 0 &&
    (!inArchive && bookmarks.length === 0 ? (
      <div class="empty-state">
        <Icon name="ti-bookmarks" />
        <div class="empty-title">{t('onboardTitle')}</div>
        <ol class="onboard">
          <li>
            <span class="onboard-n" aria-hidden="true">1</span>
            <span class="onboard-text">{t('onboardStep1')}</span>
          </li>
          <li>
            <span class="onboard-n" aria-hidden="true">2</span>
            <span class="onboard-text">{t('onboardStep2')}</span>
            <button class="onboard-btn" onClick={() => (autoCfg.enabled && lastSeen ? setAutoOpen(true) : setShowHow(true))}>
              {t('onboardImport')}
            </button>
          </li>
        </ol>
      </div>
    ) : searching ? (
      <div class="empty-state">
        <Icon name="ti-search" />
        <div class="empty-title">{t('notFoundTitle')}</div>
        <div>{t('notFoundHint')}</div>
        <button onClick={clearAll}>
          {t('clearFilters')}
        </button>
      </div>
    ) : (
      <p class="empty">{t('empty')}</p>
    ));

  // 行の操作は、親が 1 度だけ作る安定したオブジェクト (Card の memo のため)。中身は、描画のたびに最新の関数に差し替える
  const latest = useRef<RowHandlers>(null as unknown as RowHandlers);
  latest.current = {
    select: (id, shift) => toggleSelect(id, shift),
    focus: (id) => setFocusId(id),
    removeFromFolder: (id, fid) => void run(library.removeFromFolders([id], [fid]), 'toastRemoved'),
    togglePicker: (id) => setPicker(picker === id ? null : id),
    archive: (id) => void changeArchive([id], !inArchive),
    del: (id) => setConfirmState({ kind: 'posts', archived: inArchive, ids: [id] }),
    dragStart: (id, e) => {
      setDragging(true);
      const ids = selected.has(id) ? [...selected] : [id];
      e.dataTransfer?.setData(MIME_POSTS, JSON.stringify(ids));
      if (e.dataTransfer) e.dataTransfer.effectAllowed = 'copyMove';
    },
    openImage: (id, index) => setViewer({ kind: 'image', tweetId: id, index }),
    openVideo: (id) => setViewer({ kind: 'video', tweetId: id }),
  };
  const rowHandlers = useMemo<RowHandlers>(
    () => ({
      select: (id, shift) => latest.current.select(id, shift),
      focus: (id) => latest.current.focus(id),
      removeFromFolder: (id, fid) => latest.current.removeFromFolder(id, fid),
      togglePicker: (id) => latest.current.togglePicker(id),
      archive: (id) => latest.current.archive?.(id),
      del: (id) => latest.current.del(id),
      dragStart: (id, e) => latest.current.dragStart(id, e),
      openImage: (id, index) => latest.current.openImage(id, index),
      openVideo: (id) => latest.current.openVideo(id),
    }),
    [],
  );
  // 末尾の手前 (画面の高さの 1.5 倍) に入ったら、1 回分増やす。IntersectionObserver が無い環境では、「すべて表示」のボタンで増やす
  // 末尾の要素は、コールバック ref + 状態で持つ。useRef だと、データを読んだ描画ではまだ DOM が無く (ready 前)、
  // 一覧が描かれたあとも依存の値が変わらないので、効果が再実行されず、30 件で止まった (v36)
  useEffect(() => {
    if (!expanding) return;
    const raf = requestAnimationFrame(() => growTo(renderCount + SHOW_ALL_STEP));
    return () => cancelAnimationFrame(raf);
  }, [expanding, renderCount, resetKey, shown]);
  useEffect(() => {
    if (expandKey !== null && (expandKey !== resetKey || remaining <= 0)) setExpandKey(null);
  }, [expandKey, resetKey, remaining]);
  const [sentinel, setSentinel] = useState<HTMLSpanElement | null>(null);
  useEffect(() => {
    const el = sentinel;
    // 「すべて表示」で増やしている間は付けない (1 フレームごとに作り直して測り直すのは無駄。終われば expanding が変わり、付け直す)
    if (!el || remaining <= 0 || expanding) return;
    // IntersectionObserver だけに頼らない。実機で「すべて」が 30 件で止まったのは、末尾の要素が効果より遅れて現れ、効果が再実行されなかったため (v36 で直した。
    // sentinel を状態にして依存に入れている)。念のため、scroll / resize と、描画のたびに、末尾までの距離も測る。
    // どちらで増やしても、増やす先は今の renderCount が基準 (同じ値を入れるだけなので、二重には増えない)
    const check = () => {
      const r = el.getBoundingClientRect();
      if (r.width === 0 && r.height === 0 && r.top === 0) return; // まだ配置されていない (測れない)
      if (r.top < window.innerHeight * 2) growTo(renderCount + pageSize);
    };
    let raf = 0;
    const onScroll = () => {
      if (raf) return;
      raf = requestAnimationFrame(() => {
        raf = 0;
        check();
      });
    };
    window.addEventListener('scroll', onScroll, { passive: true });
    window.addEventListener('resize', onScroll, { passive: true });
    onScroll(); // 増やしたあとも、まだ末尾が近ければ続けて増やす
    let io: IntersectionObserver | undefined;
    if (typeof IntersectionObserver !== 'undefined') {
      io = new IntersectionObserver((entries) => entries.some((e) => e.isIntersecting) && growTo(renderCount + pageSize), { rootMargin: `${Math.round(window.innerHeight * 1.5)}px 0px` });
      io.observe(el);
    }
    return () => {
      window.removeEventListener('scroll', onScroll);
      window.removeEventListener('resize', onScroll);
      if (raf) cancelAnimationFrame(raf);
      io?.disconnect();
    };
  }, [sentinel, renderCount, remaining, resetKey, expanding]);
  const rows = (
    <SearchContext.Provider value={search}>
    <AvatarContext.Provider value={avatarFallback}>
    <div class={`rows view-${view}${compact ? ' compact' : ''}${selected.size > 0 ? ' has-selection' : ''}`} ref={listRef} onKeyDown={onListKeyDown} role="list">
      {visible.map((b) => (
        <Card
          key={b.tweetId}
          b={b}
          view={view}
          compact={compact}
          selected={selected.has(b.tweetId)}
          selectionActive={selected.size > 0}
          tabbable={b.tweetId === tabbableId}
          folderOf={folderOf}
          folders={folders}
          leafMembers={leafMembers}
          pickerOpen={picker === b.tweetId}
          h={rowHandlers}
          pickerNode={
            !inArchive && picker === b.tweetId ? (
              <Dropdown fixed onClose={() => setPicker(null)} label={t('changeFolder')} class="menu-wide">
                <FolderPickerHost
                  folders={pickerFolders}
                  selected={b.folderIds}
                  onChange={async (sel) => {
                    const cur = new Set((await library.getBookmark(b.tweetId))?.folderIds ?? []);
                    const add = [...sel].filter((id) => !cur.has(id));
                    const rem = [...cur].filter((id) => !sel.has(id));
                    // 追加と解除は 1 回の書き込みにする (途中で失敗して追加だけ残ることを避ける)
                    ownWrites.current++;
                    try {
                      if (add.length || rem.length) await library.changeBookmarkFolders([b.tweetId], add, rem);
                      if (server) setPicker(null);
                    } catch (err) {
                      if (server && err instanceof StorageError) setToast({ key: Date.now(), message: err.message });
                      else reportStorageError();
                      return false;
                    } finally {
                      dataChangedDuringOwnWrite.current = false;
                      await reload().catch(() => {});
                      await endOwnWrite();
                    }
                  }}
                />
              </Dropdown>
            ) : null
          }
        />
      ))}
    </div>
    {remaining > 0 && (
      <div class="list-more">
        <span ref={setSentinel} class="list-sentinel" aria-hidden="true" />
        <span class="muted">{t('listRemaining', remaining)}</span>
        <button type="button" disabled={expanding} onClick={() => setExpandKey(resetKey)}>
          {t('listShowAll')}
        </button>
      </div>
    )}
    </AvatarContext.Provider>
    </SearchContext.Provider>
  );

  // 案内を出す条件: 自動取り込みを使う設定、判定できたアカウントを表示していて、そのアカウントのデータが 0 件、案内を閉じていない。
  // 出すだけで、自動では始まらない (「始める」を押して確認ダイアログで同意したときだけ動く)
  const runActive = !!collectRun && ['countdown', 'running', 'paused', 'limit'].includes(collectRun.status);
  const offerShown =
    page === 'bookmarks' && autoCfg.enabled && !!lastSeen && (!!server?.collection || viewId === lastSeen.id) &&
    bookmarks.length === 0 && !autoCfg.offers[lastSeen.id] && !offerLater && !runActive;
  const notices = (
    <>
      {server?.status}
      {server && selected.size > 500 && (
        <div class="banner banner-error" role="alert">{t('serverBatchLimit')} ({selected.size})</div>
      )}
      {storageError && (
        <div class="banner banner-error" role="alert">
          <Icon name="ti-alert-triangle" />
          <span>{t('errorStorage')}</span>
          <button class="icon-btn" aria-label={t('dismiss')} title={t('dismiss')} onClick={clearStorageError}>
            <Icon name="ti-x" />
          </button>
        </div>
      )}
      {server?.collection && autoCfg.enabled && !runActive && (
        <button class="btn" onClick={() => setAutoOpen(true)}>{t('acBtnAuto')}</button>
      )}
      {collectRun && collectRun.updatedAt !== runClosed && autoCfg.enabled && !staleResult(collectRun) && (
        <ProgressBanner
          run={collectRun}
          onTriage={() => {
            chooseView(INBOX_ID);
            if (!compact) setTriageWanted(true);
          }}
          onClose={() => {
            setRunClosed(collectRun.updatedAt);
            // 終わった状態 (done / stopped) は、保存してある記録も消す。進行中の状態は消さない
            if (collectRun.status === 'done' || collectRun.status === 'stopped') void clearCollectRun().catch(() => {});
          }}
        />
      )}
      {startMissed && (
        <div class="banner" role="status">
          <Icon name="ti-info-circle" />
          <span class="banner-text">{t('acStartMissed')}</span>
          <button class="icon-btn" aria-label={t('dismiss')} title={t('dismiss')} onClick={() => setStartMissed(false)}>
            <Icon name="ti-x" />
          </button>
        </div>
      )}
      {offerShown && lastSeen && (
        <OfferBanner
          accountName={accountLabel(lastSeen)}
          onStart={() => setAutoOpen(true)}
          onLater={() => setOfferLater(true)}
          onNever={() => void setCollectOffer(lastSeen.id, 'dismissed')}
        />
      )}
      {updated && (
        <div class="banner" role="status">
          <Icon name="ti-circle-check" />
          <span>{t('updateNotice', updated)}</span>
          <button class="icon-btn" aria-label={t('dismiss')} title={t('dismiss')} onClick={() => setUpdated(null)}>
            <Icon name="ti-x" />
          </button>
        </div>
      )}
      <UpdateAvailable ask />
    </>
  );

  const body = (
    <>
      {notices}
      {noticeBand}
      {empty}
      {rows}
    </>
  );

  const saveCurrent = surface === 'sidepanel' && !inArchive && (
    <SaveCurrent
      key={viewId}
      folders={pickerFolders}
      bookmarks={bookmarks}
      blockedReason={server?.scopes && !server.scopes.includes('save')
        ? t('serverNeedGrant') : server ? undefined : saveBlocked}
      onSaved={() => void reload()}
    />
  );
  const notice = toast && (
    <Toast message={toast.message} onUndo={toast.undo || toast.action ? () => void doUndo() : undefined} />
  );
  const dialogs = (
    <>
      {triage && (
        <Triage
          notice={notice}
          onArchive={server?.scopes && !server.scopes.includes('archive') ? undefined : (id) => changeArchive([id], true)}
          multi={triageMulti}
          queue={triage}
          live={liveIds}
          folders={userFolders}
          pickerFolders={pickerFolders}
          onChanged={() => reload()}
          onClose={() => setTriage(null)}
        />
      )}
      {confirmState && (
        <Confirm
          message={confirmMessage(confirmState) + (server && confirmState.kind === 'posts' ? ' ' + t('serverRetained') : '')}
          confirmLabel={t('delete')}
          onCancel={() => setConfirmState(null)}
          onConfirm={async () => {
            const c = confirmState;
            setConfirmState(null);
            if (c.kind === 'posts') {
              await run(library.deleteBookmarks(c.ids, c.archived), 'toastDeleted');
              if (!server) void afterPostsRemoved(); // 対応する画像も消す (失敗してもポストの削除は成功。設定画面に整理が必要と出る)
              const removed = new Set(c.ids);
              setSelected((s) => new Set([...s].filter((id) => !removed.has(id))));
            } else if (c.kind === 'account') {
              // 自分の書き込みの通知は、最後の読み直しにまとめる (1 操作で全件を 2 回読まない)
              ownWrites.current++;
              try {
                try {
                  await deleteAccountDataAndCache(c.id);
                } catch {
                  // 失敗したら通知を出し、画面は読み直して実際の状態に合わせる
                  reportStorageError();
                  dataChangedDuringOwnWrite.current = false;
                  await reload().catch(() => {});
                  return;
                }
                dataChangedDuringOwnWrite.current = false;
                await afterAccountChange(c.id);
              } finally {
                await endOwnWrite();
              }
            } else {
              ownWrites.current++;
              try {
                try {
                  await c.remove(c.id);
                  if (current === c.id || descendants(userFolders, c.id).some((f) => f.id === current)) {
                    chooseView(ALL_FOLDER_ID);
                  }
                } catch (err) {
                  if (server && err instanceof StorageError) setToast({ key: Date.now(), message: err.message });
                  else reportStorageError();
                }
                dataChangedDuringOwnWrite.current = false;
                await reload().catch(() => {});
              } finally {
                await endOwnWrite();
              }
            }
          }}
        />
      )}
      {assignFrom && assignSource && (
        <AssignDialog
          from={assignSource}
          targets={accounts.filter((a) => a.account.id !== assignFrom && a.account.id !== UNKNOWN_ACCOUNT_ID)}
          defaultTo={lastSeen?.id ?? null}
          onCancel={() => setAssignFrom(null)}
          onConfirm={async (to) => {
            const from = assignFrom;
            setAssignFrom(null);
            ownWrites.current++;
            try {
              try {
                const r = await assignAccount(from, to);
                setToast({ key: Date.now(), message: t('accountAssignDone', r.moved + r.merged) });
              } catch {
                reportStorageError();
                dataChangedDuringOwnWrite.current = false;
                await reload().catch(() => {});
                return;
              }
              dataChangedDuringOwnWrite.current = false;
              await afterAccountChange(from, to);
            } finally {
              await endOwnWrite();
            }
          }}
        />
      )}
      {viewerBookmark && viewer?.kind === 'image' && viewerBookmark.snapshot.media.length > 0 && (
        <ImageViewer
          tweetId={viewerBookmark.tweetId}
          snapshot={viewerBookmark.snapshot}
          urls={viewerBookmark.snapshot.media}
          index={Math.min(viewer.index, viewerBookmark.snapshot.media.length - 1)}
          postUrl={viewerBookmark.snapshot.url}
          onIndex={(index) => setViewer({ kind: 'image', tweetId: viewerBookmark.tweetId, index })}
          onClose={() => setViewer(null)}
        />
      )}
      {viewerBookmark && viewer?.kind === 'video' && (
        <VideoGuide snapshot={viewerBookmark.snapshot} tweetId={viewerBookmark.tweetId} poster={viewerBookmark.snapshot.videoPoster} postUrl={viewerBookmark.snapshot.url} onClose={() => setViewer(null)} />
      )}
      {autoOpen && autoCfg.enabled && (
        <AutoCollectDialog
          accountId={lastSeen ? lastSeen.id : null}
          accountName={lastSeen ? accountLabel(lastSeen) : null}
          speed={autoCfg.speed}
          cap={autoCfg.cap}
          onCancel={() => {
            setAutoOpen(false);
          }}
          onStart={(speed, cap, consentedAccountId) => {
            setAutoOpen(false);
            if ((!server || server.collection) && lastSeen && (!consentedAccountId || lastSeen.id === consentedAccountId)) {
              void startAutoCollect({ accountId: lastSeen.id, speed, cap, serverBinding: server?.collection?.binding })
                .then((id) => {
                  if (onOverlayClose) return onOverlayClose();
                  clearTimeout(watchTimer.current);
                  watchTimer.current = watchStart(id, () => setStartMissed(true));
                })
                .catch(() => {});
            }
          }}
        />
      )}
      {showHow && <InfoDialog title={t('importHowTitle')} body={t('importHowSteps')} onClose={() => setShowHow(false)} />}
      {!triage && notice}
    </>
  );

  // 子の編集画面も、利用者が選択したときの木と位置を使う。
  const present = (node: JSX.Element) => backend
    ? <ManagerContext.Provider value={backend}>{node}</ManagerContext.Provider>
    : node;
  if (!ready) return <div class={`app surface-${surface}`} />;

  const settingsPage = !server && !onOverlayClose && (
    <>
      {notices}
      {chrome.runtime.getManifest?.()?.options_page === 'settings.html' &&
        <div class="io">
          <button onClick={() => void chrome.tabs.create({ url: 'settings.html?registration' })}>
            {t('serverEndpoint')}
          </button>
          <button onClick={() => void chrome.tabs.create({ url: 'settings.html#device' })}>
            {t('serverLocalData')}
          </button>
        </div>}
      <SettingsPage
        surface={surface}
        onChanged={() => void reload()}
        onApplied={() => void reapplySettings()}
        onAutoCollect={() => setAutoOpen(true)}
        onNotice={(message, action) => setToast({ key: Date.now(), message, action })}
      />
    </>
  );

  // ===== 狭いレイアウト (サイドパネル向け): 1 つのフォルダボタン + 検索 + 横スクロールのチップ =====
  if (compact) {
    return present(
      <div class={`app layout-narrow surface-${surface}`}>
        <header class="phead">
          <div class="row">
            <span class="menu-anchor grow">
              <button
                class="folder-btn"
                aria-haspopup="menu"
                aria-expanded={menu === 'folders'}
                aria-label={`${t('chooseFolderMenu')}: ${viewName}`}
                onClick={() => { setCreatingFolder(false); setMenu(menu === 'folders' ? null : 'folders'); }}
              >
                <span class="fb-main">
                  <Icon name={page === 'settings' ? 'ti-settings' : curFolder.icon} color={page === 'settings' ? undefined : curFolder.color} />
                  <span class="fr-name">{page === 'settings' ? t('settings') : viewName}</span>
                  {page === 'bookmarks' && <span class="muted">{shown.length === count(curFolder.id) ? count(curFolder.id) : `${shown.length}/${count(curFolder.id)}`}</span>}
                </span>
                <Icon name="ti-chevron-down" />
              </button>
              {menu === 'folders' && (
                <Dropdown onClose={() => setMenu(null)} label={t('chooseFolderMenu')} class="menu-wide menu-left">
                  {smartViews.map((f) => (
                    <button key={f.id} class={`menu-item${f.id === curFolder.id && page === 'bookmarks' ? ' current' : ''}`} onClick={() => chooseView(f.id)}>
                      <Icon name={f.icon} color={f.color} />
                      <span class="fr-name">{f.id === RECENT_ID ? f.name : displayName(f)}</span>
                      <span class="n">{count(f.id)}</span>
                    </button>
                  ))}
                  {treeRows.length > 0 && <div class="menu-sep" role="separator" />}
                  {treeRows.map(({ folder: f, depth, hasChildren }) => {
                    const closed = collapsed.has(f.id);
                    return (
                      <div key={f.id} class="folder-tree-row menu-tree-row" data-depth={depth} style={{ paddingLeft: `${(depth - 1) * 16}px` }}>
                        {hasChildren ? (
                          <button
                            type="button"
                            class="tree-toggle"
                            data-tree-toggle
                            aria-label={t(closed ? 'treeExpand' : 'treeCollapse')}
                            aria-expanded={!closed}
                            onClick={(e) => {
                              e.stopPropagation();
                              toggleTree(f.id);
                            }}
                          >
                            <Icon name={closed ? 'ti-chevron-right' : 'ti-chevron-down'} />
                          </button>
                        ) : (
                          <span class="tree-spacer" aria-hidden="true" />
                        )}
                        <button class={`menu-item${f.id === curFolder.id && page === 'bookmarks' ? ' current' : ''}`} onClick={() => chooseView(f.id)}>
                          <Icon name={f.icon} color={f.color} />
                          <span class="fr-name">{displayName(f)}</span>
                          <span class="n">{count(f.id)}</span>
                        </button>
                      </div>
                    );
                  })}
                  <div class="menu-sep" role="separator" />
                  <button class="menu-item" disabled={noFolders} onClick={newFolder}>
                    <Icon name="ti-plus" /> {t('newFolder')}
                  </button>
                  <button class="menu-item" onClick={() => {
                    setMenu(null);
                    openSettings();
                  }}>
                    <Icon name="ti-settings" /> {t('settings')}
                  </button>
                </Dropdown>
              )}
              {createNode}
            </span>
            <button class="icon-btn bordered" aria-label={t('searchShow')} title={t('search')} aria-pressed={searchOpen} onClick={() => setSearchOpen(!searchOpen)}>
              <Icon name="ti-search" />
            </button>
            {switchIcons}
            {switcher}
          </div>
          {searchOpen && searchBox}
          {page === 'bookmarks' && (
            <div class="tools">
              {sortMenu}
              {filterButton}
              <span class="grow" />
              {/* 選んでいるあいだは、表示切り替えの場所に「N 件選択中 ⌄」を出す (幅 340px に収めるため。一覧は下にずれない) */}
              {bulkMenu ?? viewSeg}
            </div>
          )}
          {saveCurrent}
        </header>
        <main class="pbody">
          {page === 'settings' ? (
            settingsPage
          ) : (
            body
          )}
        </main>
        <AvatarContext.Provider value={avatarFallback}>{dialogs}</AvatarContext.Provider>
      </div>
    );
  }

  // ===== 広いレイアウト (タブ): サイドバー + メイン =====
  return present(
    <div class={`app layout-wide surface-${surface}`}>
      <aside class="side" ref={sidebarRef}>
        {switcher}
        <div class="sec">{t('smartViews')}</div>
        {smartViews.map((f) => viewRow(f, { smart: true }))}
        <div class="sec">{t('foldersSection')}</div>
        {treeRows.map(r => viewRow(r.folder, {depth:r.depth,hasChildren:r.hasChildren}))}
        <div class="menu-anchor folder-create-anchor">
          <div
            class="fr add"
            role="button"
            aria-disabled={noFolders}
            tabIndex={noFolders ? -1 : 0}
            onClick={newFolder}
            onKeyDown={(e) => e.key === 'Enter' && newFolder()}
          >
            <Icon name="ti-plus" />
            {t('newFolder')}
          </div>
          {createNode}
        </div>
        <div class="grow" />
        {surface === 'tab' && !onOverlayClose && hasSidePanel() && (
          <div class="fr add" role="button" tabIndex={0} onClick={() => void openSidePanel()} onKeyDown={(e) => e.key === 'Enter' && void openSidePanel()}>
            <Icon name="ti-layout-sidebar-right" />
            {t('openSidePanel')}
          </div>
        )}
        <div
          class={`fr add${page === 'settings' ? ' on' : ''}`}
          role="button"
          tabIndex={0}
          onClick={openSettings}
          onKeyDown={(e) => e.key === 'Enter' && openSettings()}
        >
          <Icon name="ti-settings" />
          {t('settings')}
        </div>
        {/* GitHub のリポジトリ (v25: 設定の中から、ここへ移した。どの画面にいても見える)。狭いときは、ロゴだけにして、名前は aria-label に残す */}
        <a class="gh-link" href={REPO_URL} target="_blank" rel="noopener noreferrer" aria-label={t('githubLinkAria')} title={t('githubLinkAria')}>
          <Icon name="ti-brand-github" />
          <span class="gh-text">GitHub</span>
          <Icon name="ti-external-link" />
        </a>
      </aside>
      {surface === 'tab' && <SidebarResize sidebar={sidebarRef}/>}
      <main class="main" style={{ '--toolbar-offset': `${toolbarOffset}px` }}>
        {saveCurrent}
        {page === 'settings' ? (
          settingsPage
        ) : (
          <>
            <div class="bookmark-toolbar" ref={toolbarRef}>
              <div class="top" ref={topRef}>
                <Icon name={curFolder.icon} color={curFolder.color} />
                <span class="bar-name">{viewName}</span>
                {curFolder.parentId && <span class="folder-breadcrumb muted">{folderPath(userFolders,curFolder.id,' › ')}</span>}
                <span class="muted bar-count">{searching ? t('itemCountOf', count(curFolder.id), shown.length) : t('itemCount', count(curFolder.id))}</span>
                {curFolder.id === INBOX_ID && count(INBOX_ID) > 0 && (
                  <button class="triage-start" disabled={noClassify} onClick={() => void startTriage()}>
                    <Icon name="ti-bolt" /> {t('triageStart')}
                  </button>
                )}
                {searching && (
                  <button class="bar-clear" onClick={clearAll}>
                    {t('clearFilters')}
                  </button>
                )}
                {searchBox}
                {sortMenu}
                {viewSeg}
                {switchIcons}
              </div>
              {!splitFilters && chips}
            </div>
            {splitFilters && chips}
            {body}
          </>
        )}
      </main>
      <AvatarContext.Provider value={avatarFallback}>{dialogs}</AvatarContext.Provider>
    </div>
  );
}
