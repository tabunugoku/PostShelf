/** ブラウザ内は未設定、切替の照合中は pending。Server の復元世代は投稿の版とは別に扱う。 */
export type LibraryMode = undefined | 'pending' | Readonly<{ endpoint: string; serverId: string; epoch: string }>;

/** 資格情報を含まない保存先。端末登録の一致は登録を読める拡張側で別に照合する。 */
export type LibraryTarget = Readonly<{ mode: LibraryMode; account: string }>;

/** 旧画面の結果を別の保存先へ適用しない。照合中は通常操作を受け付けない。 */
export function assertLibraryTarget(expected: LibraryTarget, current: LibraryTarget) {
  if (expected.account !== current.account) throw new Error('409');
  assertLibraryMode(expected.mode, current.mode);
}

/** アカウントをまたぐ端末内の保存処理も切替開始後は凍結する。 */
export function assertLibraryMode(before: LibraryMode, after: LibraryMode) {
  if (before === 'pending' || after === 'pending') throw new Error('409');
  if (before === undefined && after === undefined) return;
  if (!before || !after || before.endpoint !== after.endpoint ||
      before.serverId !== after.serverId || before.epoch !== after.epoch) throw new Error('409');
}

/** フォルダ管理で受け付ける操作。作成と編集の色なしは null で指定する。 */
export type FolderEdit =
  | { action: 'create'; name: string; icon: string; color: string | null; parentId: string | null }
  | { action: 'edit'; id: string; name: string; icon: string; color: string | null }
  | { action: 'move'; id: string; parentId: string | null; orderedIds: string[] }
  | { action: 'delete'; id: string };

/** 一括分類は解除と追加を一度に行う。未分類への移動は inbox 単独の追加。 */
export type BulkEdit =
  | { kind: 'bulkClassify'; add: string[]; remove: string[] }
  | { kind: 'bulkArchive' | 'bulkDelete'; archived: boolean };

/** 一覧の位置と選択を固定する。取消は元の操作 ID を参照する。 */
export type BulkCommand = {
  kind: 'bulk';
  tweetIds: string[];
  edit: BulkEdit | { kind: BulkEdit['kind']; undo: string };
  base: number | null;
};

// ブラウザ API と MCP は同じ権限名でも公開する操作が異なる。
const browserScopes = {
  folder: 'folders', bulkClassify: 'classify', bulkArchive: 'archive', bulkDelete: 'delete',
  list: 'read', save: 'save', enrich: 'save', restore: 'save', order: 'save',
  classify: 'classify', create: 'classify', delete: 'delete',
} as const;

/** ブラウザが未送信一覧に保持できる操作。 */
export type BrowserChange = Exclude<keyof typeof browserScopes, 'list'>;

// 版指定のない beta.3 の操作は固定する。将来の権限表の追加で暗黙に広げない。
const legacyOperations: readonly BrowserChange[] = ['save', 'enrich', 'restore', 'classify', 'create', 'delete'];

/** ブラウザ API の書込形式。端末ごとの許可は別に検査する。 */
export const browserWrites = {
  version: 1, snapshot: 2, collection: 1, saveFolders: 1,
  operations: [...legacyOperations, 'order', 'folder', 'bulkClassify', 'bulkArchive', 'bulkDelete'],
} as const;

/** 旧端末からの版なし要求と、現行形式で明示した要求だけを受ける。 */
export function acceptsWrite(version: unknown, action: string) {
  if (version === undefined) return legacyOperations.some(kind => kind === action);
  return version === browserWrites.version && browserWrites.operations.some(kind => kind === action);
}

/** 詳細ページを開く前にも、追加項目を欠かさず送れるか確かめる。 */
export function supportsSnapshot(writes: unknown): boolean {
  return !!writes && typeof writes === 'object' && 'snapshot' in writes && writes.snapshot === browserWrites.snapshot;
}

/** 宣言の欠落だけを旧版とみなし、壊れた宣言や未対応の版では読み取りに限る。 */
export function supportsWrite(writes: unknown, kind: BrowserChange, input?: unknown) {
  if (input && typeof input === 'object' && 'collectedAt' in input && kind !== 'save' && kind !== 'order') return false;
  if (input && typeof input === 'object' && ('parents' in input ||
      ((kind === 'save' || kind === 'restore') && 'folderIds' in input))) {
    if (!writes || typeof writes !== 'object' || !('saveFolders' in writes) || writes.saveFolders !== 1) return false;
  }
  if (kind === 'order' || (input && typeof input === 'object' && 'collectedAt' in input)) {
    if (!writes || typeof writes !== 'object' || !('collection' in writes) ||
        writes.collection !== browserWrites.collection) return false;
  }
  const post = input && typeof input === 'object' && 'snapshot' in input && input.snapshot;
  if (post && typeof post === 'object' && !supportsSnapshot(writes)) {
    const extended = Object.keys(post).some(key =>
      !['author', 'handle', 'text', 'media', 'translated', 'truncated', 'quote'].includes(key)) ||
      ('quote' in post && post.quote && typeof post.quote === 'object' &&
        Object.keys(post.quote).some(key => !['author', 'handle', 'text'].includes(key)));
    if (extended) return false;
  }
  if (writes === undefined) return acceptsWrite(undefined, kind);
  if (!writes || typeof writes !== 'object' || !('version' in writes) || !('operations' in writes)) return false;
  const { version, operations } = writes;
  return version === browserWrites.version && acceptsWrite(version, kind) && Array.isArray(operations) &&
    operations.every(name => typeof name === 'string' && name.length > 0) && operations.includes(kind);
}

/** 未知の操作とプロトタイプのプロパティはどの権限でも許可しない。 */
export function browserScope(action: string) {
  return Object.hasOwn(browserScopes, action) ? browserScopes[action as keyof typeof browserScopes] : undefined;
}

/** 常駐 MCP のツール別権限。保存、削除、端末管理は公開しない。 */
export const agentScopes = Object.freeze({
  list_accounts: 'read', list_folders: 'read', search_posts: 'read', get_post: 'read',
  create_folder: 'classify', add_to_folders: 'classify', remove_from_folders: 'classify',
  archive_posts: 'archive', unarchive_posts: 'archive',
} as const);
