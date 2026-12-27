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

// ブラウザ API と MCP は同じ権限名でも公開する操作が異なる。
const browserScopes = {
  list: 'read', save: 'save', enrich: 'save', restore: 'save',
  classify: 'classify', create: 'classify', delete: 'delete',
} as const;

/** ブラウザが未送信一覧に保持できる操作。 */
export type BrowserChange = Exclude<keyof typeof browserScopes, 'list'>;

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
