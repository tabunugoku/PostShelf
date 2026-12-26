import { strict as assert } from 'node:assert';
import { fileURLToPath } from 'node:url';
import { SqliteLibrary } from './sqlite';
import { withCleanup } from '../cleanup.mjs';

// check.mjs が生成した一時ディレクトリ内でのみ実行する。
const db = new SqliteLibrary(fileURLToPath(new URL('./check.sqlite', import.meta.url)));
await withCleanup(async () => {
  const account = db.account('sample_a');
  if (process.argv[2] === 'save') {
    const folder = await account.createFolder({ name: '旅行' });
    await account.save({
      tweetId: '101',
      folderIds: [folder.id],
      snapshot: {
        author: '見本',
        handle: 'sample_trip',
        url: 'https://x.com/sample_trip/status/101',
        text: '港から島へ渡った。',
        media: [],
      },
    });
  } else {
    const [folder] = await account.folders();
    const post = await account.get('101');
    assert.equal(folder.name, '旅行');
    assert.equal(post?.snapshot.text, '港から島へ渡った。');
    assert.deepEqual(post?.folderIds, [folder.id]);
    assert.equal(await db.account('sample_b').get('101'), undefined);
    assert.equal(db.changes('sample_a', 0).length, 2);
  }
}, () => db.close());
