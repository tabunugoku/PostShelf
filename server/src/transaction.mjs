// @ts-check
/**
 * 同期の書き込みを一括で確定し、取り消しにも失敗した場合は両方の例外を残す。
 * @template T
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {() => T} write
 * @param {boolean} [readOnly] 読み取りでは最初から書き込み予約を取らない。
 * @returns {T}
 */
export function transaction(db, write, readOnly = false) {
  db.exec(readOnly ? 'BEGIN' : 'BEGIN IMMEDIATE');
  try {
    const value = write();
    db.exec('COMMIT');
    return value;
  } catch (error) {
    try {
      if (db.isTransaction) db.exec('ROLLBACK');
    } catch (rollbackError) {
      throw new AggregateError([error, rollbackError], String(error), { cause: error });
    }
    throw error;
  }
}
