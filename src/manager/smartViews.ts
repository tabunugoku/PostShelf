import { ALL_FOLDER, INBOX_ID, type Folder } from '../shared/models';
import { ARCHIVE_ID, RECENT_ID } from '../shared/query';
import { t } from '../shared/strings';

/** 受け皿がまだ保存されていなくても未分類を表示する。 */
export function inboxView(stored?: Folder): Folder {
  return { id: INBOX_ID, name: stored?.name ?? '', icon: 'ti-inbox', order: -1, color: stored?.color };
}

/** 仮想ビューは保存先によらず同じ順序で、表示言語に合わせて組み立てる。 */
export function smartFolders(storedInbox?: Folder): Folder[] {
  return [
    ALL_FOLDER,
    inboxView(storedInbox),
    { id: RECENT_ID, name: t('recent7'), icon: 'ti-clock', order: -1 },
    { id: ARCHIVE_ID, name: t('archiveName'), icon: 'ti-archive', order: -1 },
  ];
}
