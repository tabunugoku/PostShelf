import type { Devices } from './devices';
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

function snapshot(value: unknown) {
  valid(value && typeof value === 'object');
  const optional = ['quote', 'translated', 'truncated'].filter(key => Object.hasOwn(value, key));
  shape(value, ['author', 'handle', 'text', 'media', ...optional].join(' '));
  valid(value.translated === undefined || value.translated === true);
  valid(value.truncated === undefined || value.truncated === true);
  let quote;
  if (value.quote !== undefined) {
    shape(value.quote, 'author handle text');
    const handle = text(value.quote.handle, 16, true);
    valid(!handle || /^@[a-zA-Z0-9_]{1,15}$/.test(handle));
    quote = {
      author: text(value.quote.author, 256, true), handle, text: text(value.quote.text, 50000, true), media: [],
    };
  }
  const { media } = value;
  valid(Array.isArray(media) && media.length <= 4);
  const urls = media.map(entry => {
    const url = text(entry, 2048);
    valid(/^https:\/\/pbs\.twimg\.com\/media\/[A-Za-z0-9_.?&=%:-]+$/.test(url));
    return url;
  });
  const handle = text(value.handle, 16);
  valid(/^@[a-zA-Z0-9_]{1,15}$/.test(handle));
  return {
    handle, author: text(value.author, 256, true), text: text(value.text, 50000, true), media: urls,
    ...(quote && { quote }),
    ...(value.translated && { translated: true as const }),
    ...(value.truncated && { truncated: true as const }),
  };
}

function operation(fields: Fields) {
  shape(fields, 'account serverId epoch operation kind input base');
  const { kind, input, base } = fields;
  valid(typeof fields.operation === 'string' && /^[0-9a-f-]{36}$/.test(fields.operation));
  if (kind === 'create') {
    shape(input, 'name parentId');
    valid(base === null);
    const name = text(input.name, 100).trim();
    const parentId = input.parentId === null ? undefined : text(input.parentId, 128);
    return { kind, input: { name, parentId } } as const;
  }
  valid(kind === 'save' || kind === 'classify');
  shape(input, kind === 'save' ? 'tweetId snapshot handle' : 'tweetId folderIds');
  const tweetId = text(input.tweetId, 20);
  valid(/^[1-9][0-9]*$/.test(tweetId));
  if (kind === 'save') {
    valid(base === null);
    const data = snapshot(input.snapshot);
    const url = 'https://x.com/' + data.handle.slice(1) + '/status/' + tweetId;
    return { kind, input: { tweetId, snapshot: { ...data, url }, folderIds: [] as string[] }, base } as const;
  }
  shape(base, 'generation revision');
  const { revision } = base;
  valid(typeof revision === 'number' && Number.isSafeInteger(revision) && revision > 0);
  const generation = text(base.generation, 128);
  valid(Array.isArray(input.folderIds) && input.folderIds.length <= 256);
  const folderIds = input.folderIds.map(id => text(id, 128));
  valid(new Set(folderIds).size === folderIds.length && !folderIds.includes('inbox'));
  return { kind, input: { tweetId, folderIds }, base: { generation, revision } } as const;
}

/** HTTP の操作種別ごとに必要な権限を決め、登録済みブラウザの 1 アカウントに限る。 */
export function libraryRequest(
  library: SqliteLibrary, devices: Devices, credential: string, endpoint: string, origin: string,
  read: boolean, fields: Fields,
) {
  const action = read ? 'list' : fields.kind;
  if (action !== 'save' && action !== 'list' && action !== 'classify' && action !== 'create') return { status: 400 };
  if (!read && action === 'list') return { status: 400 };
  const scope = read ? 'read' : action === 'save' ? 'save' : 'classify';
  return devices.browser(credential, endpoint, origin, fields.account, action, scope, grant => {
    const { account, handle, scopes } = grant;
    try {
      if (read) {
        if (fields.totals === true) {
          shape(fields, 'account totals');
          return { status: 200, body: { ...library.totals(account, handle), handle } };
        }
        shape(fields, 'account query folder offset');
        const { offset } = fields;
        valid(typeof offset === 'number' && Number.isSafeInteger(offset) && offset >= 0);
        const page = library.page(account, handle, text(fields.query, 200, true), text(fields.folder, 128, true), offset);
        return { status: 200, body: { ...page, handle, scopes: scopes.split(',') } };
      }
      const command = operation(fields);
      if (command.kind === 'save' && (fields.input as Fields).handle !== handle) return { status: 403 };
      const binding = { handle, serverId: text(fields.serverId, 128), epoch: text(fields.epoch, 128) };
      const result = library.apply(account, grant.id + ':' + fields.operation, command, binding);
      return { status: 200, body: { id: 'tweetId' in result ? result.tweetId : result.id } };
    } catch (error) {
      const code = error instanceof Error ? error.message : '';
      if (['STALE_POST', 'OPERATION_CONFLICT', 'OPERATION_RESULT_EXPIRED', 'ACCOUNT_MISMATCH'].includes(code)) {
        return { status: 409 };
      }
      if (['INVALID_REQUEST', 'INVALID_PARENT', 'UNKNOWN_FOLDER', 'INVALID_FOLDER'].includes(code)) {
        return { status: 400 };
      }
      return { status: 500 };
    }
  });
}
