import { useEffect, useState } from 'preact/hooks';
import { leafMemberFolders } from '../shared/folderTree';
import { inboxOf } from '../shared/folderPicker';
import { Icon } from '../shared/Icon';
import { HealthNotice } from '../manager/HealthNotice';
import { UpdateAvailable } from '../manager/UpdateAvailable';
import { hasSidePanel, openManager, openSidePanel } from '../shared/panel';
import { INBOX_ID, UNKNOWN_ACCOUNT_ID, accountLabel, displayName, type Account, type Bookmark, type Folder } from '../shared/models';
import { t } from '../shared/strings';
import { countFolder } from '../shared/query';
import { getLastSeenAccount, listBookmarks, listFolders, onDataChanged, onLastSeenAccountChanged, setAccountScope } from '../shared/storage';

/** 「最近の保存」の色の点。所属は祖先にも保存しているので、いちばん下のフォルダだけ出す (最大 3 つ) */
function recentDots(b: Bookmark, folders: Folder[]) {
  // 「未分類」は中空の点、色のないフォルダは灰色の塗りの点、色のあるフォルダはその色の点
  if (b.folderIds.includes(INBOX_ID)) return <i class="rec-dot hollow" />;
  return leafMemberFolders(folders, b.folderIds)
    .slice(0, 3)
    .map((f) => <i class="rec-dot" title={displayName(f)} style={f.color ? { background: f.color } : undefined} />);
}

/** 選択した保存先の件数と最近の保存を表示する。 */
export function Popup({ page }: { page?: { posts: Bookmark[]; folders: Folder[]; account: string; handle: string } }) {
  const [counts, setCounts] = useState({ posts: 0, inbox: 0 });
  const [recent, setRecent] = useState<Bookmark[]>([]);
  const [account, setAccount] = useState<Account | null>(null);
  const [folders, setFolders] = useState<Folder[]>([]);
  const [query, setQuery] = useState('');
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    // 件数は現在のアカウント (x.com で最後に読み取ったアカウント。分からなければ「アカウント未設定」) のもの
    // 変更の通知が続くと読み込みが重なるので、最後に始めた読み込みの結果だけを反映する
    let generation = 0;
    const load = async () => {
      const mine = ++generation;
      try {
      const last = page ? { id: page.account, handle: page.handle, lastSeenAt: 0 } : await getLastSeenAccount();
      if (mine !== generation) return;
      setAccount(last);
      if (!page) setAccountScope(last?.id ?? UNKNOWN_ACCOUNT_ID);
      const [all, f] = page ? [page.posts, page.folders] : await Promise.all([listBookmarks(), listFolders()]);
      if (mine !== generation) return;
      let posts = 0;
      setFolders(f);
      const newest: Bookmark[] = [];
      for (const bookmark of all) {
        if (bookmark.archived) continue;
        posts++;
        // 同時刻は先に読んだものを優先し、安定な並べ替えと同じ順番にする。
        const index = newest.findIndex((item) => bookmark.savedAt > item.savedAt);
        if (index < 0) {
          if (newest.length < 3) newest.push(bookmark);
        } else {
          newest.splice(index, 0, bookmark);
          if (newest.length > 3) newest.pop();
        }
      }
      setCounts({ posts, inbox: countFolder(all, INBOX_ID) });
      setRecent(newest);
      setFailed(false);
      } catch {
        if (mine === generation) setFailed(true); // 読み込めなかったことを画面に出す
      }
    };
    void load();
    const offs = page ? [] : [onDataChanged(() => void load()), onLastSeenAccountChanged(() => void load())];
    return () => {
      generation++;
      offs.forEach((o) => o());
    };
  }, [page]);
  return (
    <div>
      <div class="hd">
        <img class="brand" src="brand/icon-32.png" width="24" height="24" alt="" />
        <span class="hd-title">{t('appTitle')}</span>
        <span class="hd-count">{counts.posts} {t('popupPosts')}</span>
        {/* 現在のアカウント。判定できていないときだけ「アカウント未設定」 */}
        <span class="acct-chip popup-account" title={accountLabel(account ?? { id: UNKNOWN_ACCOUNT_ID, handle: '' })}>
          {accountLabel(account ?? { id: UNKNOWN_ACCOUNT_ID, handle: '' })}
        </span>
        <button class="hd-settings" aria-label={t('settings')} title={t('settings')} onClick={() => page ? chrome.runtime.openOptionsPage() : openManager('#settings')}>
          <Icon name="ti-settings" />
        </button>
      </div>
      <label class="popup-search-wrap">
        <Icon name="ti-search" />
        <input
          class="popup-search"
          type="search"
          placeholder={t('popupSearch')}
          aria-label={t('popupSearch')}
          value={query}
          onInput={(e) => setQuery((e.target as HTMLInputElement).value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && query.trim()) openManager(`#q=${encodeURIComponent(query.trim())}`);
          }}
        />
      </label>
      <div class="tiles">
        {counts.inbox > 0 ? (
          <button class="tile tile-inbox" onClick={() => openManager('#inbox')}>
            <Icon name="ti-inbox" />
            <span>{t('popupInbox')}</span>
            <b>{counts.inbox}</b>
            <Icon name="ti-arrow-right" />
          </button>
        ) : (
          <div class="tile tile-quiet">
            <Icon name="ti-inbox" />
            <span>{displayName(inboxOf(folders))}</span>
            <b>0</b>
          </div>
        )}
      </div>
      {failed && (
        <div class="sub error" role="alert">
          {t('errorStorage')}
        </div>
      )}
      <HealthNotice onDiagnose={() => openManager('#diagnostics')} />
      {/* ポップアップは問い合わせない (すぐ閉じられると、途中で止まったまま 24 時間確かめなくなる)。前回の結果だけを出す */}
      <UpdateAvailable ask={false} />
      {recent.length > 0 && (
        <div class="rec">
          <div class="rec-head">{t('recent')}</div>
          {recent.map((b) => (
            <button
              class="rec-row"
              title={b.snapshot.text}
              onClick={() => openManager(`#q=${encodeURIComponent(b.snapshot.handle || [...b.snapshot.text].slice(0, 24).join(''))}`)}
            >
              <span class="rec-dots" aria-hidden="true">
                {recentDots(b, folders)}
              </span>
              <span class="rec-meta">
                <span class="rec-handle">{b.snapshot.handle}</span>
                <span class="rec-text">{b.snapshot.text}</span>
              </span>
            </button>
          ))}
        </div>
      )}
      <button class="main-btn" onClick={() => openManager()}>
        <Icon name="ti-external-link" />
        {t('openManager')}
      </button>
      {hasSidePanel() && (
        <button
          class="sub-btn"
          onClick={() => {
            void openSidePanel().then(() => window.close());
          }}
        >
          <Icon name="ti-layout-sidebar-right" />
          {t('openSidePanel')}
        </button>
      )}
    </div>
  );
}
