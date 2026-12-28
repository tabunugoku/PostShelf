// RC の負荷試験専用。日常の保存先や X を使わず、異なる実体を持つ ZIP64 を作る。
import { createHash } from 'node:crypto';
import { open } from 'node:fs/promises';
import { crc32, deflateSync } from 'node:zlib';
import { PortableZip } from '../src/shared/portableZip.ts';

const mode = process.argv[2];
if (process.argv.length !== 3 || !['--small', '--zip64', '--full'].includes(mode)) {
  throw new Error('--small | --zip64 | --full');
}
// CI では少数の大きな画像で 4 GiB の前後に項目を置く。
const count = { '--small': 54, '--zip64': 270, '--full': 27000 }[mode];
const [width, height] = mode === '--zip64' ? [4000, 2800] : [800, 320];
const now = Date.UTC(2026, 0, 1);
const hash = data => createHash('sha256').update(data).digest('hex');
const json = value => Buffer.from(JSON.stringify(value));

function integer(value) {
  const bytes = Buffer.alloc(4);
  bytes.writeUInt32BE(value);
  return bytes;
}

function chunk(type, data) {
  const body = Buffer.concat([Buffer.from(type), data]);
  return Buffer.concat([integer(data.length), body, integer(crc32(body))]);
}

// 各行の先頭はフィルターなし。先頭画素の色を変え、重複排除で負荷が減るのを防ぐ。
const pixels = Buffer.alloc((width + 1) * height);
const header = chunk('IHDR', Buffer.concat([integer(width), integer(height), Buffer.from([8, 0, 0, 0, 0])]));
function picture(index) {
  pixels.writeUInt32BE(index, 1);
  return Buffer.concat([
    Buffer.from('89504e470d0a1a0a', 'hex'), header,
    chunk('IDAT', deflateSync(pixels, { level: 0 })), chunk('IEND', Buffer.alloc(0)),
  ]);
}

const accounts = ['sample_a', 'sample_b'].map(id => ({ id, handle: id, lastSeenAt: now }));
const folders = ['root', 'child', 'leaf'].map((id, order, ids) => ({
  id, accountId: 'sample_a', name: '観測' + order, icon: 'ti-folder', order, parentId: ids[order - 1],
}));
for (const accountId of ['sample_b', 'unknown']) {
  folders.push({ accountId, id: 'inbox', name: '', icon: 'ti-folder', order: 0 });
}
const images = [];
const bookmarks = [];
const file = await open('input.postshelf', 'wx');
try {
  const zip = new PortableZip(async blob => file.writeFile(new Uint8Array(await blob.arrayBuffer())));
  for (let i = 0; i < count; i++) {
    const accountId = i === count - 1 ? 'unknown' : accounts[i % 2].id;
    const tweetId = String(100000 + Math.floor(i / 2));
    const media = [];
    for (let j = 0; j < (i < count * 4 / 9 ? 2 : 1); j++) {
      const bytes = picture(images.length);
      const key = 'https://pbs.twimg.com/media/sample_' + images.length + '.png';
      const digest = hash(bytes);
      await zip.add('images/' + digest, new Blob([bytes]));
      media.push(key);
      images.push([key, digest]);
    }
    const snapshot = {
      handle: '@sample_star', author: '観測係', text: '星図 ' + tweetId,
      url: 'https://x.com/sample_star/status/' + tweetId, media,
    };
    if (i === 0) snapshot.quote = { ...snapshot, text: '引用', media: [] };
    const folderIds = accountId === 'sample_a' ? ['root', 'child', 'leaf'] : ['inbox'];
    const post = { accountId, tweetId, folderIds, snapshot, savedAt: now - i };
    if (i === 1) Object.assign(post, { folderIds: [], archived: true, archivedAt: now });
    bookmarks.push(post);
  }
  const posts = json({ app: 'PostShelf', version: 2, exportedAt: now, accounts, folders, bookmarks });
  const manifest = { app: 'PostShelf', version: 1, images, failed: 0, bookmarks: hash(posts), settings: null };
  await zip.add('bookmarks.json', new Blob([posts]));
  await zip.add('manifest.json', new Blob([json(manifest)]));
  await zip.finish();
  console.log({ count, images: images.length, bytes: (await file.stat()).size });
} finally {
  await file.close();
}
