/**
 * 画像キャッシュ用の「任意の」ホスト権限 (manifest の optional_host_permissions)。
 * 必須の permissions / host_permissions は増やさない。キャッシュをオンにするユーザーのクリックの中で request する。
 */
export const IMAGE_ORIGINS = ['https://pbs.twimg.com/*'];

export async function hasImagePermission(): Promise<boolean> {
  try {
    return !!(await chrome.permissions?.contains({ origins: IMAGE_ORIGINS }));
  } catch {
    return false;
  }
}

/** ユーザーのクリックのイベントハンドラの中で、最初の await として呼ぶ (確認画面にはユーザー操作が必要) */
export async function requestImagePermission(): Promise<boolean> {
  try {
    return !!(await chrome.permissions?.request({ origins: IMAGE_ORIGINS }));
  } catch {
    return false;
  }
}

/**
 * AI エージェント連携 (MCP、v86) の任意の権限。nativeMessaging は、設定「AI エージェント連携」をオンにしたときだけ求める。
 * 必須の permissions には入れない (manifest の optional_permissions に置く)。
 */
export const NATIVE_MESSAGING_PERMISSIONS = ['nativeMessaging'] as const;

export async function hasNativeMessagingPermission(): Promise<boolean> {
  try {
    return !!(await chrome.permissions?.contains({ permissions: [...NATIVE_MESSAGING_PERMISSIONS] }));
  } catch {
    return false;
  }
}

/** ユーザーのクリックのイベントハンドラの中で、最初の await として呼ぶ (確認画面にはユーザー操作が必要) */
export async function requestNativeMessagingPermission(): Promise<boolean> {
  try {
    return !!(await chrome.permissions?.request({ permissions: [...NATIVE_MESSAGING_PERMISSIONS] }));
  } catch {
    return false;
  }
}

/** オフにしたときに権限を返す。返せなかった (false) ときも、設定はオフのまま使う */
export async function removeNativeMessagingPermission(): Promise<boolean> {
  try {
    return !!(await chrome.permissions?.remove({ permissions: [...NATIVE_MESSAGING_PERMISSIONS] }));
  } catch {
    return false;
  }
}
