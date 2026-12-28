import { readFileSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { Devices } from './devices';
import { imageReady } from './imageApi.ts';
import { sanitizeSegments } from '../../src/shared/segments.ts';
import { isXImageUrl } from '../../src/shared/media.ts';
import {
  acceptsWrite, browserScope, browserWrites, type BulkCommand, type FolderEdit,
} from '../../src/shared/libraryAccess.ts';
import type { SqliteLibrary } from './sqlite';

type Fields = Record<string, unknown>;

function valid(condition: unknown): asserts condition {
  if (!condition) throw new Error('INVALID_REQUEST');
}

function shape(value: unknown, keys: string): asserts value is Fields {
  valid(value && typeof value === 'object' && !Array.isArray(value));
  const names = keys.split(' ');
  valid(Object.keys(value).length === names.length && names.every(key => Object.hasOwn(value, key)));
}

function text(value: unknown, limit: number, empty = false): string {
  valid(typeof value === 'string' && value.length <= limit && (empty || value.trim()) &&
    !value.includes('\0') && Buffer.from(value).toString() === value);
  return value;
}

function image(value: unknown) {
  const url = text(value, 2048);
  valid(isXImageUrl(url) && !/[\s\\]/.test(url));
  return url;
}

function mediaUrls(value: unknown) {
  valid(Array.isArray(value) && value.length <= 4);
  return value.map(entry => {
    const url = image(entry);
    valid(/^https:\/\/pbs\.twimg\.com\/media\/[A-Za-z0-9_.?&=%:-]+$/.test(url));
    return url;
  });
}

function details(value: Fields, body: string) {
  const { avatar, videoPoster, createdAt, segments, translated } = value;
  valid(translated === undefined || translated === true);
  const parts = sanitizeSegments(segments);
  if (segments !== undefined) {
    valid(parts && Array.isArray(segments) && parts.map(part => part.v).join('') === body);
    for (const [index, part] of parts.entries()) {
      const raw = segments[index];
      shape(raw, part.t === 'link' ? 't v href' : 't v');
      valid(raw.t === part.t);
      if (part.t === 'link') valid(/^https?:\/\//i.test(text(raw.href, 2048)));
    }
  }
  const timestamp = createdAt === undefined ? undefined : text(createdAt, 64);
  if (timestamp) valid(/^\d{4}-\d\d-\d\dT/.test(timestamp) && Number.isFinite(Date.parse(timestamp)));
  return {
    ...(translated && { translated: true as const }),
    ...(avatar !== undefined && { avatar: image(avatar) }),
    ...(videoPoster !== undefined && { videoPoster: image(videoPoster) }),
    ...(timestamp && { createdAt: timestamp }),
    ...(parts && { segments: parts }),
  };
}

function snapshot(value: unknown, extended: boolean) {
  valid(value && typeof value === 'object');
  const extra = extended ? ['avatar', 'createdAt', 'segments', 'hasVideo', 'videoPoster'] : [];
  const optional = ['quote', 'translated', 'truncated', ...extra, ...(extended ? ['hasLink'] : [])];
  shape(value, ['author', 'handle', 'text', 'media', ...optional.filter(key => Object.hasOwn(value, key))].join(' '));
  valid(value.truncated === undefined || value.truncated === true);
  valid(value.hasLink === undefined || typeof value.hasLink === 'boolean');
  valid(value.hasVideo === undefined || typeof value.hasVideo === 'boolean');
  let quote;
  const q = value.quote;
  if (q !== undefined) {
    valid(q && typeof q === 'object');
    const keys = extended ? [...extra, 'media', 'url', 'translated'] : [];
    shape(q, ['author', 'handle', 'text', ...keys.filter(key => Object.hasOwn(q, key))].join(' '));
    const handle = text(q.handle, 16, true);
    valid(!handle || /^@[a-zA-Z0-9_]{1,15}$/.test(handle));
    valid(q.hasVideo === undefined || q.hasVideo === true);
    const url = q.url === undefined ? undefined : text(q.url, 2048);
    if (url) valid(/^https:\/\/(?:x|twitter)\.com\/(?:[a-zA-Z0-9_]{1,15}|i\/web)\/status\/[1-9]\d{0,19}\/?$/.test(url));
    const body = text(q.text, 50000, true);
    quote = {
      author: text(q.author, 256, true), handle, text: body, media: q.media === undefined ? [] : mediaUrls(q.media),
      ...details(q, body),
      ...(url && { url }),
      ...(q.hasVideo && { hasVideo: true as const }),
    };
  }
  const handle = text(value.handle, 16);
  valid(/^@[a-zA-Z0-9_]{1,15}$/.test(handle));
  const body = text(value.text, 50000, true);
  return {
    handle, author: text(value.author, 256, true), text: body, media: mediaUrls(value.media),
    ...(quote && { quote }),
    ...details(value, body),
    ...(value.hasVideo !== undefined && { hasVideo: value.hasVideo }),
    ...(value.hasLink !== undefined && { hasLink: value.hasLink }),
    ...(value.truncated && { truncated: true as const }),
  };
}

function folderEdit(value: unknown): FolderEdit {
  valid(value && typeof value === 'object' && 'action' in value);
  const edit = value as Fields;
  const action = edit.action;
  if (action === 'delete') {
    shape(edit, 'action id');
    return { action, id: text(edit.id, 128) };
  }
  if (action === 'move') {
    shape(edit, 'action id parentId orderedIds');
    valid(Array.isArray(edit.orderedIds));
    return {
      action, id: text(edit.id, 128), parentId: edit.parentId === null ? null : text(edit.parentId, 128),
      orderedIds: edit.orderedIds.map(id => text(id, 128)),
    };
  }
  valid(action === 'create' || action === 'edit');
  shape(edit, action === 'create' ? 'action name icon color parentId' : 'action id name icon color');
  const name = text(edit.name, 100, action === 'edit' && edit.id === 'inbox').trim();
  const icon = text(edit.icon, 128);
  const color = edit.color === null ? null : text(edit.color, 32);
  if (action === 'edit') return { action, name, icon, color, id: text(edit.id, 128) };
  return { action, name, icon, color, parentId: edit.parentId === null ? null : text(edit.parentId, 128) };
}

function ids(value: unknown, max: number) {
  valid(Array.isArray(value) && value.length <= max);
  const result = value.map(id => text(id, 128));
  valid(result.length === new Set(result).size);
  return result;
}

function bulk(kind: BulkCommand['edit']['kind'], input: unknown, base: unknown): BulkCommand {
  valid(input && typeof input === 'object');
  if ('undo' in input) {
    shape(input, 'tweetIds undo');
    valid(base === null && typeof input.undo === 'string' && /^[0-9a-f-]{36}$/.test(input.undo));
  } else {
    shape(input, kind === 'bulkClassify' ? 'tweetIds add remove' : 'tweetIds archived');
    valid(typeof base === 'number' && Number.isSafeInteger(base) && base >= 0);
  }
  valid('tweetIds' in input);
  const tweetIds = ids(input.tweetIds, 500);
  valid(tweetIds.length > 0 && tweetIds.every(id => /^[1-9][0-9]{0,19}$/.test(id)));
  if ('undo' in input) {
    return { kind: 'bulk', tweetIds, base: null, edit: { kind, undo: text(input.undo, 36) } };
  }
  valid(typeof base === 'number');
  if (kind === 'bulkClassify') {
    const add = ids(input.add, 256);
    const remove = ids(input.remove, 256);
    valid(add.length + remove.length > 0 && !remove.includes('inbox') &&
      (!add.includes('inbox') || add.length === 1) && !remove.some(id => add.includes(id)));
    return { kind: 'bulk', tweetIds, base, edit: { kind, add, remove } };
  }
  valid(typeof input.archived === 'boolean');
  return { kind: 'bulk', tweetIds, base, edit: { kind, archived: input.archived } };
}

function parentPaths(value: unknown, count: number) {
  valid(Array.isArray(value) && value.length === count);
  return value.map(path => {
    valid(Array.isArray(path) && path.length <= 2);
    return path.map(id => text(id, 128));
  });
}

function operation(fields: Fields, extended: boolean) {
  shape(fields, 'account serverId epoch operation kind input base');
  const { kind, input, base } = fields;
  valid(typeof fields.operation === 'string' && /^[0-9a-f-]{36}$/.test(fields.operation));
  if (kind === 'bulkClassify' || kind === 'bulkArchive' || kind === 'bulkDelete') {
    valid(extended);
    return bulk(kind, input, base);
  }
  if (kind === 'folder') {
    shape(input, 'edit');
    valid(extended && typeof base === 'number' && Number.isSafeInteger(base) && base >= 0);
    return { kind, input: { edit: folderEdit(input.edit) }, base } as const;
  }
  if (kind === 'create') {
    shape(input, 'name parentId');
    valid(base === null);
    const name = text(input.name, 100).trim();
    const parentId = input.parentId === null ? undefined : text(input.parentId, 128);
    return { kind, input: { name, parentId } } as const;
  }
  if (kind === 'order') {
    shape(input, 'tweetId handle below belowGeneration collectedAt');
    const tweetId = text(input.tweetId, 20);
    const below = text(input.below, 20);
    valid(extended && /^[1-9][0-9]*$/.test(tweetId) && /^[1-9][0-9]*$/.test(below) && tweetId !== below);
    const belowGeneration = text(input.belowGeneration, 128);
    const collectedAt = collectionTime(input.collectedAt);
    return { kind, input: { tweetId, below, belowGeneration, collectedAt }, base: version(base) } as const;
  }
  valid(kind === 'save' || kind === 'restore' || kind === 'classify' || kind === 'enrich' || kind === 'delete');
  const timed = extended && kind === 'save' && !!input && Object.hasOwn(input, 'collectedAt');
  const classified = extended && !timed && (kind === 'save' || kind === 'restore') &&
    !!input && Object.hasOwn(input, 'folderIds');
  const pinned = extended && kind === 'classify' && !!input && Object.hasOwn(input, 'parents');
  if (classified) shape(input, 'tweetId snapshot handle folderIds parents');
  else if (pinned) shape(input, 'tweetId folderIds parents');
  else if (kind === 'delete') shape(input, 'tweetId');
  else if (kind === 'classify') shape(input, 'tweetId folderIds');
  else shape(input, timed ? 'tweetId snapshot handle collectedAt' : 'tweetId snapshot handle');
  const tweetId = text(input.tweetId, 20);
  valid(/^[1-9][0-9]*$/.test(tweetId));
  if (kind === 'save' || kind === 'restore' || kind === 'enrich') {
    const data = snapshot(input.snapshot, extended);
    const url = 'https://x.com/' + data.handle.slice(1) + '/status/' + tweetId;
    const post = { tweetId, snapshot: { ...data, url }, folderIds: [] as string[] };
    if (classified) {
      valid(Array.isArray(input.folderIds) && input.folderIds.length > 0 && input.folderIds.length <= 256);
      post.folderIds = input.folderIds.map(id => text(id, 128));
      valid(new Set(post.folderIds).size === post.folderIds.length && !post.folderIds.includes('inbox'));
    }
    const paths = classified ? { parents: parentPaths(input.parents, post.folderIds.length) } : {};
    if (kind === 'enrich') return { kind, input: post, base: version(base) } as const;
    if (kind === 'restore') {
      valid(typeof base === 'number' && Number.isSafeInteger(base) && base > 0);
      return { kind, input: post, ...paths, base: null, deletion: base } as const;
    }
    valid(base === null);
    return { kind, input: post, ...paths, base, ...(timed && { collectedAt: collectionTime(input.collectedAt) }) } as const;
  }
  if (kind === 'delete') return { kind, input: { tweetId }, base: version(base) } as const;
  valid(Array.isArray(input.folderIds) && input.folderIds.length <= 256);
  const folderIds = input.folderIds.map(id => text(id, 128));
  valid(new Set(folderIds).size === folderIds.length && !folderIds.includes('inbox'));
  const paths = pinned ? { parents: parentPaths(input.parents, folderIds.length) } : {};
  return { kind, input: { tweetId, folderIds }, ...paths, base: version(base) } as const;
}

function collectionTime(value: unknown) {
  // 隣り合う保存日時の間には小数ミリ秒も入る。Date の範囲外は保存しない。
  valid(typeof value === 'number' && Math.abs(value) <= 8.64e15);
  return value;
}

function version(base: unknown) {
  shape(base, 'generation revision');
  const { revision } = base;
  valid(typeof revision === 'number' && Number.isSafeInteger(revision) && revision > 0);
  return { generation: text(base.generation, 128), revision };
}

/** HTTP の操作種別ごとに必要な権限を決め、登録済みブラウザの 1 アカウントに限る。 */
export function libraryRequest(
  library: SqliteLibrary, devices: Devices, credential: string, endpoint: string, origin: string,
  read: boolean, fields: Fields, sync = false,
) {
  const action = read || sync ? 'list' : fields.kind;
  if (typeof action !== 'string' || (!read && !sync && action === 'list')) return { status: 400 };
  const scope = browserScope(action);
  if (!scope) return { status: 400 };
  return devices.browser(credential, endpoint, origin, fields.account, action, scope, grant => {
    const { account, handle, scopes } = grant;
    try {
      if (sync) {
        shape(fields, 'account serverId epoch after key');
        const { after, key } = fields;
        valid(after === null || (typeof after === 'number' && Number.isSafeInteger(after) && after >= 0));
        valid(key === null || (after !== null && typeof key === 'string' && /^[0-9]{1,20}$/.test(key)));
        const page = library.sync(account, handle, after, key);
        if (page.serverId !== fields.serverId || page.epoch !== fields.epoch) return { status: 409 };
        return { status: 200, body: { ...page, scopes: scopes.split(','), writes: browserWrites,
          backupWarning: backupWarning(library.path) } };
      }
      if (read) {
        if (fields.totals === true) {
          shape(fields, 'account totals');
          const counts = library.totals(account, handle);
          const imageApi = imageReady(library.path, counts.serverId, counts.epoch) ? 1 : undefined;
          return { status: 200, body: { ...counts, handle, writes: browserWrites, imageApi } };
        }
        shape(fields, 'account query folder offset');
        const { offset } = fields;
        valid(typeof offset === 'number' && Number.isSafeInteger(offset) && offset >= 0);
        const page = library.page(account, handle, text(fields.query, 200, true), text(fields.folder, 128, true), offset);
        return { status: 200, body: { ...page, handle, scopes: scopes.split(','), writes: browserWrites } };
      }
      // 同じ操作の再送が片側更新をまたいでも照合できるようにする。
      valid(acceptsWrite(fields.writeApi, action));
      const extended = fields.writeApi === browserWrites.version;
      delete fields.writeApi;
      const durable = fields.durable === true;
      if (durable) {
        valid(typeof fields.operation === 'string' &&
          /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(fields.operation));
        delete fields.durable;
      }
      const command = operation(fields, extended);
      if ((command.kind === 'save' || command.kind === 'restore') &&
          command.input.folderIds.length && !scopes.split(',').includes('classify')) return { status: 403 };
      if (command.kind === 'bulk') {
        valid(durable);
        if (action === 'bulkDelete' && 'undo' in command.edit && !scopes.split(',').includes('save')) {
          return { status: 403 };
        }
      }
      if (scope === 'save' && (fields.input as Fields).handle !== handle) return { status: 403 };
      const binding = { handle, serverId: text(fields.serverId, 128), epoch: text(fields.epoch, 128) };
      // 再登録後も同じ UUID の再送は一度だけ確定する。旧形式の再送は従来の名前空間で扱う。
      const id = String(fields.operation);
      const result = library.apply(account, (durable ? 'sync' : grant.id) + ':' + id, command, binding);
      return { status: 200, body: { id: 'tweetId' in result ? result.tweetId : result.id } };
    } catch (error) {
      const code = error instanceof Error ? error.message : '';
      if (code === 'STALE_POST' && (action === 'save' || action === 'restore')) {
        const tweet = String((fields.input as Fields).tweetId);
        if (!library.version(account, tweet)) return { status: 409, body: { deletion: library.deletion(account, tweet) } };
      }
      // 409 では端末が別の操作 ID で再統合する場合がある。確定済みの操作には使わない。
      if (code === 'INVALID_CURSOR' || code === 'OPERATION_RESULT_EXPIRED') return { status: 410 };
      if (['STALE_FOLDER', 'STALE_POST', 'OPERATION_CONFLICT', 'ACCOUNT_MISMATCH'].includes(code)) {
        return { status: 409 };
      }
      if (['INVALID_REQUEST', 'INVALID_PARENT', 'UNKNOWN_FOLDER', 'INVALID_FOLDER', 'INVALID_COLOR'].includes(code)) {
        return { status: 400 };
      }
      return { status: 500 };
    }
  });
}

/** ブラウザと診断には退避先のパスや障害の詳細を渡さない。 */
export function backupWarning(file: string) {
  try {
    const path = join(dirname(file), 'backup.json');
    const status = JSON.parse(readFileSync(path, 'utf8'));
    if (!status.enabled) return false;
    if (status.cleanupFailed) return true;
    if (status.alert !== 'RUNNING') return !!status.alert;
    return Date.now() - statSync(path).mtimeMs >= 86400000;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== 'ENOENT';
  }
}
