import { IDBFactory } from 'fake-indexeddb';
import { vi } from 'vitest';
import { inspectBackup, planBackup, restoreBackup, type Transfer, writeBackup } from '../src/shared/backup';
import { IdbStore } from '../src/shared/imagecache';
import type { Bookmark } from '../src/shared/models';
import { queryBookmarks, type SortKey } from '../src/shared/query';
import { getSettings, updateSettings } from '../src/shared/settings';
import { exportData, type ExportData, importData, refreshFullText, removeBookmarkOf } from '../src/shared/storage';
import { installChromeMock } from './chrome-mock';

const now = Date.UTC(2025, 0, 10);
const day = 86_400_000;
const shared = 'https://pbs.twimg.com/media/sample_shared.png';
const poster = 'https://pbs.twimg.com/ext_tw_video_thumb/103/sample.gif';
const short = '観測メモの冒頭';
const body = short + '。' + '架空の星を記録しました。'.repeat(30) + '観測終了';

function post(accountId: string, tweetId: string, days: number, folderIds: string[] = []): Bookmark {
  return {
    accountId, tweetId, folderIds, savedAt: now - days * day,
    snapshot: {
      author: '星の観測係', handle: '@sample_star', text: '記録 ' + tweetId, media: [],
      url: 'https://x.com/sample_star/status/' + tweetId,
    },
  };
}

/** 同じ投稿の別アカウント保存と、別投稿による同一画像の参照を区別する。 */
export function parityInput(): ExportData {
  const primary = post('sample_a', '101', 1, ['leaf', 'other']);
  primary.snapshot = {
    ...primary.snapshot, text: 'ＡＢＣ 星図', media: [shared], hasLink: true,
    createdAt: '2024-12-01T00:00:00Z', avatar: 'https://pbs.twimg.com/profile_images/1/sample.png',
    segments: [{ t: 'text', v: 'ＡＢＣ ' }, { t: 'link', v: '星図', href: 'https://example.invalid/map' }],
    quote: {
      author: '月の観測係', handle: '@sample_moon', text: '引用だけの語', translated: true,
      media: [shared], createdAt: '2024-11-30T00:00:00Z', url: 'https://x.com/sample_moon/status/200',
    },
  };
  const pending = post('sample_a', '102', 7);
  pending.snapshot = {
    ...pending.snapshot, text: short, truncated: true, segments: [{ t: 'text', v: short }],
    media: [shared], createdAt: '2025-01-02T00:00:00Z',
  };
  const video = post('sample_a', '103', 8, ['root']);
  video.snapshot = { ...video.snapshot, hasVideo: true, videoPoster: poster };
  const archived = post('sample_a', '104', 2);
  const unassigned = post('unknown', '105', 4);
  unassigned.snapshot.text = body;
  return {
    app: 'PostShelf', version: 2, exportedAt: now,
    accounts: ['sample_a', 'sample_b'].map(id => ({ id, handle: id, lastSeenAt: now })),
    folders: [
      { id: 'root', name: '観測', icon: 'ti-star', color: '#E24B4A', order: 0, accountId: 'sample_a' },
      { id: 'child', name: '冬', icon: 'ti-folder', order: 0, parentId: 'root', accountId: 'sample_a' },
      { id: 'leaf', name: '夜', icon: 'ti-book', order: 0, parentId: 'child', accountId: 'sample_a' },
      { id: 'other', name: '資料', icon: 'ti-code', order: 1, accountId: 'sample_a' },
      { id: 'b', name: '資料', icon: 'ti-heart', order: 0, accountId: 'sample_b' },
    ],
    bookmarks: [
      primary, pending, video, { ...archived, archived: true, archivedAt: now },
      post('sample_b', '102', 3, ['b']), unassigned,
    ],
  };
}

const job: Transfer = {
  signal: new AbortController().signal,
  checkpoint: async () => {},
  progress: () => {},
  committing: () => {},
};

async function backup() {
  const plan = await planBackup({ media: true, avatars: true, settings: true, download: false });
  const chunks: Blob[] = [];
  await writeBackup(plan, async chunk => { chunks.push(chunk); }, job);
  return new Blob(chunks);
}

/** Node 版 Vitest 専用。呼び出し元で時刻とグローバルのモックを解除する。 */
export async function makeParityBackup() {
  installChromeMock();
  vi.setSystemTime(now);
  vi.stubGlobal('indexedDB', new IDBFactory());
  vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('NETWORK_FORBIDDEN')));
  await importData(parityInput());
  await updateSettings({ language: 'ja', showXSidebar: true, syncNative: true, mcpBridge: true });
  const store = new IdbStore();
  const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
  await store.put('101', '1', new Blob([Buffer.from(png, 'base64')], { type: 'image/png' }));
  const gif = 'R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==';
  await store.put('103', 'video-thumb', new Blob([Buffer.from(gif, 'base64')], { type: 'image/gif' }));
  return backup();
}

/** 更新と復元で共通の検索・並び順・所属を照合する。 */
export function parityViews(data: ExportData) {
  const posts = data.bookmarks.filter(b => b.accountId === 'sample_a');
  const ids = (folderId = 'all', search = '', sort: SortKey = 'savedDesc') =>
    queryBookmarks(posts, { folderId, search, sort, now }).map(b => b.tweetId);
  return {
    saved: ids(), posted: ids('all', '', 'postedDesc'), recent: ids('@recent'), archive: ids('@archive'),
    inbox: ids('inbox'), ancestor: ids('root'), leaf: ids('leaf'), width: ids('all', 'abc'),
    quoteOnly: ids('all', '引用だけの語'), ending: ids('all', '観測終了'),
  };
}

/** タグ版と開発版で同じ操作を行い、ZIP の格納順に依存しない結果を返す。 */
export async function observeParity(file: Blob) {
  const initial = await inspectBackup(file);
  installChromeMock();
  vi.stubGlobal('indexedDB', new IDBFactory());
  await restoreBackup(initial, true, true, job);
  const restored = await exportData();
  const { language, showXSidebar, syncNative, mcpBridge } = await getSettings();
  await refreshFullText('sample_a', '102', { text: body, segments: [{ t: 'text', v: body }] });
  const enriched = await exportData();
  const refs = async () => [...(await inspectBackup(await backup())).refs];
  const before = await refs();
  await removeBookmarkOf('sample_a', '101');
  const sharedRemaining = await refs();
  await removeBookmarkOf('sample_a', '102');
  const final = await exportData();
  return {
    restored, settings: { language, showXSidebar, syncNative, mcpBridge }, views: parityViews(restored),
    afterEnrichment: parityViews(enriched),
    sameId: enriched.bookmarks.filter(b => b.tweetId === '102'),
    remaining: final.bookmarks.map(b => [b.accountId, b.tweetId]),
    images: { missing: initial.missing, before, sharedRemaining, lastRemoved: await refs() },
  };
}
