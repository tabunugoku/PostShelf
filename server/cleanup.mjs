import { rmSync } from 'node:fs';

/** 試験用の接続を閉じた後、一時 DB と同名の SQLite 付随ファイルだけを片付ける。 */
export function temporaryDatabaseCleanup(path) {
  return ['', '-journal', '-wal', '-shm'].map((suffix) => () => rmSync(path + suffix, { force: true }));
}

/** 一つの後始末が失敗しても残りを試し、元の例外を先頭に残す。 */
export async function withCleanup(run, ...steps) {
  const errors = [];
  for (const step of [run, ...steps]) {
    try {
      await step();
    } catch (error) {
      errors.push(error);
    }
  }
  if (errors.length === 1) throw errors[0];
  if (errors.length > 1) throw new AggregateError(errors, String(errors[0]), { cause: errors[0] });
}
