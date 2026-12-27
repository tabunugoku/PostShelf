import { openStore } from './cacheops';
import type { ImageStore } from './imagecache';
import { isTwimgUrl, isXImageUrl, withImageSize } from './media';
import { hasImagePermission } from './permissions';
import { PortableZip, readPortableZip } from './portableZip';
import {
  imageKey, pruneImages, readRestored, restoredIndex, stageImage, stageIndex, withRestoreLock,
} from './restoredImages';
import { getSettings, portableSettings } from './settings';
import { exportData, restoredImageVersion, restorePortableData, validatePortableData, type ExportData } from './storage';

/** 書き出す項目。保存済みポスト・フォルダは常に含める。 */
export type BackupOptions = { media: boolean; avatars: boolean; settings: boolean; download: boolean };

/** 一時停止・キャンセルは保存データの確定前まで受け付ける。 */
export interface Transfer {
  signal: AbortSignal;
  checkpoint: (workerSignal?: AbortSignal) => Promise<void>;
  progress: (done: number, total: number, failed: number) => void;
  committing: () => void;
}

type Source = {
  url: string;
  avatar: boolean;
  cached?: { store: ImageStore; tweetId: string; name: string; size: number };
  local?: () => Promise<Blob | null | undefined>;
};
const MAX_IMAGE = 32 * 1024 * 1024;
const MAX_MANIFEST = 64 * 1024 * 1024;
const json = (value: unknown) => new Blob([JSON.stringify(value)], { type: 'application/json' });

function check(ok: unknown): asserts ok {
  if (!ok) throw new Error('Invalid backup');
}

/** バックアップ内の各ファイルを照合する。 */
export async function sha256(blob: Blob): Promise<string> {
  const bytes = await crypto.subtle.digest('SHA-256', await blob.arrayBuffer());
  return Array.from(new Uint8Array(bytes), (b) => b.toString(16).padStart(2, '0')).join('');
}

// 入力のファイル名や MIME 型を信用しない。HTML と SVG は受け付けない。
/** 復元とサーバー移行で同じ画像形式だけを許可する。 */
export async function raster(blob: Blob) {
  check(blob.size > 0 && blob.size <= MAX_IMAGE);
  const header = new Uint8Array(await blob.slice(0, 16).arrayBuffer());
  const signature = String.fromCharCode(...header);
  let type = '';
  if (header[0] === 255 && header[1] === 216 && header[2] === 255) type = 'image/jpeg';
  if (signature.startsWith('\x89PNG\r\n\x1a\n')) type = 'image/png';
  if (/^GIF8[79]a/.test(signature)) type = 'image/gif';
  if (signature.startsWith('RIFF') && signature.slice(8, 12) === 'WEBP') type = 'image/webp';
  if (signature.slice(4, 12) === 'ftypavif') type = 'image/avif';
  check(type);
  return blob.slice(0, blob.size, type);
}

// 保存時に空文字や一時 URL が入った旧データもある。書き出し用のコピーだけを整え、
// ファイルからの復元では従来どおり厳密に検証する。
/** ブラウザの旧データを移行時の照合にも同じ形で使う。 */
export function prepareImages(data: ExportData) {
  const originals = new Map<string[], string[]>();
  for (const account of data.accounts) {
    if (!isXImageUrl(account.avatar)) delete account.avatar;
  }
  for (const { snapshot } of data.bookmarks) {
    for (const s of [snapshot, snapshot?.quote]) {
      if (!s) continue;
      if (!isXImageUrl(s.avatar)) delete s.avatar;
      if (!isXImageUrl(s.videoPoster)) delete s.videoPoster;
      if (Array.isArray(s.media) && s.media.some((url) => !isXImageUrl(url))) {
        const original = s.media;
        s.media = original.filter(isXImageUrl);
        // キャッシュのファイル名は除外前の画像の位置に対応する。
        originals.set(s.media, original);
      }
    }
  }
  return originals;
}

function sources(
  data: Pick<ExportData, 'accounts' | 'bookmarks'>,
  options: Pick<BackupOptions, 'avatars' | 'media'>,
  stores?: Map<string, { store: ImageStore; size: number }>,
  originals?: Map<string[], string[]>,
) {
  const all = new Map<string, Source>();
  const add = (url: string | undefined, avatar: boolean, tweetId?: string, name?: string) => {
    if (!url || !isTwimgUrl(url)) return;
    const key = imageKey(url);
    const entry = all.get(key) ?? { url, avatar };
    if (!entry.cached && tweetId && name) {
      const cache = stores?.get(tweetId + '/' + name);
      if (cache) entry.cached = { ...cache, tweetId, name };
    }
    all.set(key, entry);
  };
  if (options.avatars) for (const account of data.accounts) add(account.avatar, true);
  for (const b of data.bookmarks) {
    for (const s of [b.snapshot, b.snapshot.quote]) {
      if (!s) continue;
      if (options.avatars) add(s.avatar, true);
      if (!options.media) continue;
      const id = s === b.snapshot ? b.tweetId : undefined;
      const media = originals?.get(s.media) ?? s.media;
      media.forEach((url, i) => {
        if (isXImageUrl(url)) add(url, false, id, String(i + 1));
      });
      add(s.videoPoster, false, id, 'video-thumb');
    }
  }
  return all;
}

/** バックアップと同じ規則でプロフィールと投稿の画像キーを列挙する。 */
export function imageKeys(data: Pick<ExportData, 'accounts' | 'bookmarks'>) {
  return sources(data, { media: true, avatars: true }).keys();
}

/** 復元検査と同じ画像キーで、現在も参照されている収録済み画像を選ぶ。 */
export function referencedImages(data: ExportData, refs: ReadonlyMap<string, string>) {
  const allowed = sources(data, { media: true, avatars: true });
  const retained = new Map<string, string>();
  for (const [key, hash] of refs) {
    if (allowed.has(key)) retained.set(key, hash);
  }
  return retained;
}

/** 本文や URL を含めず、確認が止まった処理を識別する。 */
export class BackupPreviewError extends Error {}

async function step<T>(code: string, read: () => T): Promise<Awaited<T>> {
  try {
    return await read();
  } catch (cause) {
    throw new BackupPreviewError(code, { cause });
  }
}

/** 両方のキャッシュと復元済みの画像を調べる。未取得分のサイズは概算。 */
export async function planBackup(options: BackupOptions) {
  const [data, settings, restored] = await Promise.all([
    step('B01', exportData), step('B02', getSettings), step('B03', restoredIndex),
  ]);
  const originals = await step('B04', () => prepareImages(data));
  await step('B05', () => validatePortableData(data));
  const posts = json(data);
  const prefs = options.settings ? json(portableSettings(settings)) : undefined;
  if (posts.size > 256 * 1024 * 1024 || (prefs && prefs.size > 4 * 1024 * 1024)) {
    throw new BackupPreviewError('B06');
  }
  const stores = new Map<string, { store: ImageStore; size: number }>();
  if (options.media) {
    const backends = settings.imageCache.backend === 'dir' ? ['dir', 'idb'] as const : ['idb', 'dir'] as const;
    for (const backend of backends) {
      const opened = await openStore(backend).catch(() => null);
      if (!opened?.store) continue;
      const store = opened.store;
      for (const meta of await store.list().catch(() => [])) {
        const key = meta.tweetId + '/' + meta.name;
        if (!stores.has(key)) stores.set(key, { store, size: meta.size });
      }
    }
  }
  const entries = sources(data, options, stores, originals);
  let bytes = posts.size + (prefs?.size ?? 0);
  let saved = 0;
  for (const [key, entry] of entries) {
    const hash = restored.get(key);
    const local = entry.cached;
    const estimate = entry.avatar ? 16 * 1024 : 350 * 1024;
    if (hash) {
      entry.local = () => readRestored(hash);
      bytes += estimate;
    } else if (local) {
      entry.local = () => local.store.get(local.tweetId, local.name);
      bytes += local.size;
    } else {
      if (options.download) bytes += estimate;
      continue;
    }
    saved++;
  }
  return {
    posts, prefs, entries, saved, bytes, count: data.bookmarks.length,
    quality: settings.imageCache.quality, download: options.download,
  };
}

class RateLimit extends Error {}
const IMAGE_WORKERS = 3;
const START_INTERVAL_MS = 100;

async function download(source: Source, quality: string, signal: AbortSignal) {
  const url = source.avatar ? source.url : withImageSize(source.url, quality);
  check(isTwimgUrl(url) && new URL(url).origin === 'https://pbs.twimg.com');
  const response = await fetch(url, {
    credentials: 'omit',
    redirect: 'error',
    referrerPolicy: 'no-referrer',
    signal: AbortSignal.any([signal, AbortSignal.timeout(30_000)]),
  });
  if (response.status === 429) throw new RateLimit();
  check(response.ok && response.body && response.headers.get('content-type')?.startsWith('image/'));
  const reader = response.body.getReader();
  const chunks: Uint8Array<ArrayBuffer>[] = [];
  let bytes = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) return raster(new Blob(chunks));
    bytes += value.byteLength;
    if (bytes > MAX_IMAGE) {
      await reader.cancel();
      throw new Error('Image size');
    }
    chunks.push(value);
  }
}

/** 画像は 1 枚ずつ書き込み、同じ内容は URL が違っても 1 回しか収録しない。 */
export async function writeBackup(
  plan: Awaited<ReturnType<typeof planBackup>>,
  write: (chunk: Blob) => Promise<void>,
  job: Transfer,
) {
  const zip = new PortableZip(write);
  const images: [string, string][] = [];
  const seen = new Set<string>();
  let done = 0;
  let failed = 0;
  let nextRequest = 0;
  let permitted = plan.download && await hasImagePermission();
  const total = plan.entries.size;
  job.progress(0, total, 0);
  await job.checkpoint();
  await zip.add('bookmarks.json', plan.posts);
  if (plan.prefs) await zip.add('settings.json', plan.prefs);
  const stop = new AbortController();
  const signal = AbortSignal.any([job.signal, stop.signal]);
  const pending = plan.entries.entries();
  let writing = Promise.resolve();

  const fetchMissing = async (source: Source) => {
    while (permitted) {
      await job.checkpoint(signal);
      signal.throwIfAborted();
      if (!permitted) break;
      // 起床した別の処理が先に開始した場合や、一時停止からの復帰時も間隔を保つ。
      const delay = nextRequest - performance.now();
      if (delay > 0) {
        await new Promise((resolve) => setTimeout(resolve, Math.ceil(delay)));
        continue;
      }
      nextRequest = performance.now() + START_INTERVAL_MS;
      return download(source, plan.quality, signal).catch((error) => {
        if (error instanceof RateLimit) permitted = false;
        return null;
      });
    }
    return null;
  };

  const worker = async () => {
    for (const [key, source] of pending) {
      await job.checkpoint(signal);
      signal.throwIfAborted();
      const local = await source.local?.().then((value) => value && raster(value)).catch(() => null);
      const blob = local || await fetchMissing(source);
      signal.throwIfAborted();
      if (blob) {
        const hash = await sha256(blob);
        // ZIP の書き込みと重複判定は直列。書き終えるまで次の画像を取りに行かない。
        writing = writing.then(async () => {
          await job.checkpoint(signal);
          signal.throwIfAborted();
          if (!seen.has(hash)) {
            await zip.add('images/' + hash, blob);
            seen.add(hash);
          }
          images.push([key, hash]);
        });
        await writing;
      } else if (plan.download || source.local) {
        failed++;
      }
      signal.throwIfAborted();
      job.progress(++done, total, failed);
    }
  };
  const workers = Array.from({ length: Math.min(total, IMAGE_WORKERS) }, worker);
  try {
    await Promise.all(workers);
  } catch (error) {
    stop.abort();
    // 実行中の ZIP 書き込みを終えるまで保存先を閉じない。
    await Promise.allSettled(workers);
    throw error;
  }
  await job.checkpoint();
  const manifest = json({
    app: 'PostShelf', version: 1, images, failed,
    bookmarks: await sha256(plan.posts),
    settings: plan.prefs ? await sha256(plan.prefs) : null,
  });
  check(manifest.size <= MAX_MANIFEST);
  await job.checkpoint();
  await zip.add('manifest.json', manifest);
  await job.checkpoint();
  job.committing();
  await zip.finish();
  return { saved: images.length, failed };
}

/** 復元前の確認用。画像の本体はその場で読み込まず、元ファイル上の範囲だけを保持する。 */
export async function inspectBackup(file: Blob, checkpoint?: () => Promise<void>, strict = false) {
  const files = await readPortableZip(file, checkpoint, strict);
  const manifest = files.get('manifest.json');
  const posts = files.get('bookmarks.json');
  const settings = files.get('settings.json');
  check(manifest && posts && posts.size);
  const meta = JSON.parse(await manifest.text());
  check(meta?.app === 'PostShelf' && meta.version === 1 && Array.isArray(meta.images));
  check(meta.bookmarks === await sha256(posts));
  const data = validatePortableData(JSON.parse(await posts.text()));
  let prefs: ReturnType<typeof portableSettings> | undefined;
  if (settings) {
    check(settings.size <= 4 * 1024 * 1024 && meta.settings === await sha256(settings));
    const raw = JSON.parse(await settings.text());
    check(raw && typeof raw === 'object' && !Array.isArray(raw));
    prefs = portableSettings(raw);
  } else check(meta.settings === null);
  const allowed = sources(data, { media: true, avatars: true });
  const refs = new Map<string, string>();
  const blobs = new Map<string, Blob>();
  for (const entry of meta.images) {
    check(Array.isArray(entry) && entry.length === 2);
    const [url, hash] = entry;
    check(allowed.has(url) && !refs.has(url) && typeof hash === 'string');
    const blob = files.get('images/' + hash);
    check(blob && blob.size <= MAX_IMAGE);
    refs.set(url, hash);
    blobs.set(hash, blob);
  }
  check(files.size === blobs.size + (prefs ? 3 : 2));
  return { data, prefs, refs, blobs, missing: allowed.size - refs.size };
}

/** 画像を先に検証・保存し、参照と保存データを確定する。中止・失敗時は準備中の画像を回収する。 */
export function restoreBackup(
  backup: Awaited<ReturnType<typeof inspectBackup>>,
  replace: boolean,
  settings: boolean,
  job: Transfer,
) {
  return withRestoreLock(async () => {
    const previous = await restoredImageVersion();
    const old = await restoredIndex(previous);
    const version = 'index:' + crypto.randomUUID();
    const next = new Map(replace ? [] : old);
    for (const [url, hash] of backup.refs) next.set(url, hash);
    let complete = false;
    let done = 0;
    job.progress(0, backup.blobs.size, 0);
    try {
      for (const [hash, file] of backup.blobs) {
        await job.checkpoint();
        const blob = await raster(new Blob([await file.arrayBuffer()]));
        check(await sha256(blob) === hash);
        await stageImage(hash, blob);
        job.progress(++done, backup.blobs.size, 0);
      }
      await job.checkpoint();
      job.committing();
      await stageIndex(version, next);
      const count = await restorePortableData(backup.data, replace, settings ? backup.prefs : undefined, version);
      complete = true;
      return count;
    } finally {
      await pruneImages(complete ? version : previous, complete ? next : old).catch(() => {});
    }
  });
}
