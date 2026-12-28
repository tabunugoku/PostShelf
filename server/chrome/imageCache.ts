import { raster, sha256 } from '../../src/shared/backup';
import { ensureRoom, fetchImageBlob } from '../../src/shared/cacheops';
import {
  DirStore, IdbIndex, IdbStore, dirPermission, hasMarker, loadDirHandle, prepareDirectory, usageOf,
  type CacheMeta, type ImageStore,
} from '../../src/shared/imagecache';
import { isTwimgUrl, visitPostImages, withImageSize } from '../../src/shared/media';
import { hasImagePermission } from '../../src/shared/permissions';
import { getSettings, type ImageCacheSettings } from '../../src/shared/settings';
import { t } from '../../src/shared/strings';
import type { connection, Page } from './session';

type Client = Pick<ReturnType<typeof connection>, 'image' | 'missing' | 'check' | 'profile'>;
type Target = Parameters<Client['image']>[0];
const hash = (values: unknown[]) => sha256(new Blob([JSON.stringify(values)]));
const factory: Pick<IDBFactory, 'open'> = {
  open: (_, version) => indexedDB.open('postshelf-server-images', version),
};

/** 端末側の上限・削除はこの保存先の中だけで適用する。通常版の索引や画像は使わない。 */
export async function serverStore(scope: string, backend: ImageCacheSettings['backend']) {
  if (backend === 'idb') return Object.assign(new IdbStore(factory), { scope });
  const root = await loadDirHandle();
  if (!root || await dirPermission(root) !== 'granted' || !await hasMarker(root)) return null;
  const dir = await root.getDirectoryHandle('postshelf-server', { create: true });
  await prepareDirectory(dir, t('cacheDirReadme'), async () => false);
  return Object.assign(new DirStore(dir, new IdbIndex(factory)), { scope });
}

/** 接続先をファイル名に露出させず、復元・別アカウント・別サーバーの同じ投稿を区別する。 */
export function imageScope(endpoint: string, page: Pick<Page, 'account' | 'epoch' | 'serverId'>) {
  return hash([endpoint, page.serverId, page.epoch, page.account]);
}

/** 保存先ごとの使用量を調べる。上限を指定した場合だけ古い投稿から整理し、0 で全件を消去する。 */
export async function maintainCache(
  client: Pick<ReturnType<typeof connection>, 'check' | 'cacheIdentity'>,
  backend: ImageCacheSettings['backend'], limit?: number,
) {
  const identity = client.cacheIdentity();
  const scope = await imageScope(identity.endpoint, identity);
  if (limit !== undefined && (!Number.isSafeInteger(limit) || limit < 0)) {
    throw new Error('INVALID_CACHE_TARGET');
  }
  return navigator.locks.request('server-images-' + scope, () => navigator.locks.request('device', async () => {
    await client.check();
    return trimScope(scope, backend, limit, client.check);
  }));
}

// 呼び出し側で画像と登録のロックを保持する。未使用のフォルダには触れない。
async function trimScope(
  scope: string, backend: ImageCacheSettings['backend'], limit?: number, check?: () => Promise<void>,
) {
  const owned = (all: CacheMeta[]) => {
    // 所属を確認できない旧形式のファイルは投稿単位の削除にも巻き込まない。
    const other = new Set(all.filter(row => row.serverScope !== scope).map(row => row.tweetId));
    return all.filter(row => !other.has(row.tweetId));
  };
  if (backend === 'dir') {
    const rows = owned(await new IdbIndex(factory).all());
    if (!rows.length || limit === undefined) return usageOf(rows);
  }
  const store = await serverStore(scope, backend);
  if (!store) throw new Error('CACHE_UNAVAILABLE');
  const entries = async () => owned(await store.list());
  const own = await entries();
  const before = usageOf(own);
  if (limit === undefined) return before;
  let remaining = before.bytes;
  const sizes = new Map<string, number>();
  for (const row of own.sort((a, b) => a.postSavedAt - b.postSavedAt)) {
    sizes.set(row.tweetId, (sizes.get(row.tweetId) ?? 0) + row.size);
  }
  const ids = [];
  for (const [id, bytes] of sizes) {
    if (limit && remaining <= limit) break;
    ids.push(id);
    remaining -= bytes;
  }
  if (backend === 'dir') {
    // 保存先を選び直した後、元のフォルダに画像を残して索引だけ消すことを防ぐ。
    const deleting = new Set(ids);
    for (const row of own) {
      if (deleting.has(row.tweetId) && !await store.get(row.tweetId, row.name)) {
        throw new Error('CACHE_UNAVAILABLE');
      }
    }
  }
  await check?.();
  if ('removePosts' in store) await store.removePosts(ids);
  else for (const id of ids) await store.removePost(id);
  return usageOf(await entries());
}

/** 端末コピーの確認・削除時は両方の保存先を調べ、未登録の世代も同じ規則で扱う。 */
export async function copyImages(scope: string, clear = false) {
  const limit = clear ? 0 : undefined;
  const dir = await trimScope(scope, 'dir', limit);
  const idb = await trimScope(scope, 'idb', limit);
  if (clear) {
    // 通常は世代を含むハッシュで投稿 ID を分ける。旧索引などで混在したら複製を残す。
    const remaining = [...await new IdbIndex(factory).all(), ...await new IdbStore(factory).list()];
    if (remaining.some(row => row.serverScope === scope)) throw new Error('409');
  }
  return { dir, idb };
}

async function profileTarget(
  client: Client, store: ImageStore | null, offline: boolean, id: string,
): Promise<Target | { name: string } | null> {
  if (offline) {
    const entry = (await store?.list())?.find(row => row.tweetId === id);
    return entry ? { name: entry.name } : null;
  }
  const profile = await client.profile();
  if (profile === null) return null;
  if (!profile || typeof profile.key !== 'string' || !isTwimgUrl(profile.key) ||
      typeof profile.generation !== 'string') throw new Error('INVALID_PROFILE');
  return { tweet: '', key: profile.key, generation: profile.generation, revision: 1 };
}

/** 認可した保存先の画像だけを返す。通信エラーや旧版の 404 は未収録の根拠にしない。 */
export async function readImage(
  client: Client, store: (ImageStore & { scope?: string }) | null, target: Target | null,
  cfg: ImageCacheSettings, offline: boolean, supplement: boolean, signal: AbortSignal, savedAt: number,
) {
  const check = async () => {
    signal.throwIfAborted();
    await client.check();
    signal.throwIfAborted();
  };
  await check();
  // DirStore は数字の投稿 ID だけを受け付ける。容量は同じ保存先の全登録で共有する。
  const id = BigInt('0x' + (await hash([store?.scope, target?.tweet ?? ''])).slice(0, 26)).toString();
  const ref = target ?? await profileTarget(client, store, offline, id);
  await check();
  if (!ref) {
    if (!offline && store) await store.removePost(id);
    return;
  }
  const name = 'name' in ref ? ref.name : (await hash([ref.key, ref.generation])).slice(0, 32);
  const cached = await store?.get(id, name).then(blob => blob && raster(blob)).catch(() => null);
  if (cached) {
    await check();
    // 前回は端末保存だけ成功した可能性がある。明示的な再試行でも X から取り直さない。
    if (supplement && !offline && !('name' in ref) && await client.missing(ref)) {
      await check();
      await client.image(ref, cached, signal)();
      await check();
    }
    return cached;
  }
  if (offline || 'name' in ref) return;
  if (!target && store) await store.removePost(id);
  await check();
  let blob: Blob;
  let uploadError: unknown;
  try {
    blob = await client.image(ref, undefined, signal)();
  } catch (error) {
    if (!supplement) return;
    if (!(error instanceof Error && error.message === '404')) throw error;
    if (!cfg.enabled || !isTwimgUrl(ref.key) || !await hasImagePermission() || !await client.missing(ref)) return;
    const live = (await getSettings()).imageCache;
    if (!live.enabled || live.backend !== cfg.backend || live.quality !== cfg.quality) return;
    await check();
    const url = withImageSize(ref.key, cfg.quality);
    blob = await raster(await fetchImageBlob(url, (input, init) =>
      fetch(input, { ...init, redirect: 'error', referrerPolicy: 'no-referrer', signal })));
    if (blob.size > live.maxBytes) throw new Error('cacheBulkFull');
    await check();
    try {
      await client.image(ref, blob, signal)();
    } catch (error) {
      uploadError = error;
    }
  }
  await check();
  if (supplement && blob.size > cfg.maxBytes) throw new Error('cacheBulkFull');
  if (store && blob.size <= cfg.maxBytes) {
    await navigator.locks.request('device', async () => {
      await check();
      if (await ensureRoom(store, cfg, blob.size, id)) {
        await store.put(id, name, blob, { postSavedAt: savedAt, serverScope: store.scope });
      }
      else if (supplement) throw new Error('cacheBulkFull');
    }).catch(error => {
      if (supplement) throw error;
    });
  }
  await check();
  if (uploadError) throw uploadError;
  return blob;
}

/** 利用者が選んだページの補完を一枚ずつ実行し、取得制限や失効で残りを停止する。 */
export async function supplementPage(
  client: Client, scope: string, page: Page, signal: AbortSignal, progress: (message: string) => void,
) {
  const cfg = (await getSettings()).imageCache;
  if (!cfg.enabled || !await hasImagePermission()) return t('cachePermMissing');
  await client.check();
  const store = await serverStore(scope, cfg.backend);
  if (!store) return t('cacheBulkBlocked');
  const entries = new Map<string, { target: Target | null; saved: number }>();
  entries.set('', { target: null, saved: Date.now() });
  for (const post of page.posts) {
    visitPostImages(post, url => {
      const key = withImageSize(url, 'large');
      const target = { tweet: post.tweetId, key, ...post.version };
      entries.set(post.tweetId + ':' + key, { target, saved: post.savedAt });
    });
  }
  let done = 0;
  let success = 0;
  let failed = 0;
  for (const { target, saved } of entries.values()) {
    signal.throwIfAborted();
    progress(t('cacheBulkProgress', done, entries.size));
    try {
      const blob = await navigator.locks.request('server-images-' + scope, { signal }, () =>
        readImage(client, store, target, cfg, false, true, signal, saved));
      if (blob) success++;
      else if (target) failed++;
    } catch (error) {
      signal.throwIfAborted();
      const code = error instanceof Error ? error.message : '';
      if (code === 'cacheBulkFull') return t('cacheBulkFull');
      if (['401', '403', '409', '429', '507', 'HTTP 403', 'HTTP 429', 'OFFLINE'].includes(code)) {
        return t('mcpStatusError', code);
      }
      failed++;
    }
    done++;
  }
  return t('cacheBulkDone', success, failed);
}
