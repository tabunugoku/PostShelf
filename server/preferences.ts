import { getSettings, portableSettings } from '../src/shared/settings';

export const preferencesFormat = 'postshelf-preferences-1';

/** 切り戻しに使う端末で明示的に取得する。登録やアカウントの識別子は付けない。 */
export async function capturePreferences() {
  const settings = portableSettings(await getSettings());
  const snapshot = { format: preferencesFormat, capturedAt: Date.now(), settings };
  if (new Blob([JSON.stringify(snapshot, null, 2)]).size > 4 * 1024 * 1024) throw new Error('INVALID_SETTINGS_FILE');
  return snapshot;
}
