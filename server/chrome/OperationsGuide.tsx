import { t } from '../../src/shared/strings';

/** 登録前や接続できないときにも、同梱した手順の開き方を示す。 */
export function OperationsGuide() {
  return <div style={{ overflowWrap: 'anywhere' }}>
    <p>{t('serverOperationsGuide')}</p>
    <code>node server/cli.mjs help ja</code><br />
    <code>node server/cli.mjs help en</code>
  </div>;
}
