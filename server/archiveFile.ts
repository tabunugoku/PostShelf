import { closeSync, constants, fstatSync, lstatSync, openSync, readSync } from 'node:fs';
import type { ZipPart } from '../src/shared/portableZip';

// Node 24 の openAsBlob は 4 GiB 以上でサイズが折り返す。ZIP64 の位置を数値のまま渡す。
// 画像は検査が済んだ後にも読むため、各範囲の読み出し時に同じファイルか確認する。
/** 移行用の ZIP を、必要な範囲だけ遅延読み込みする。 */
export function archiveFile(path: string): ZipPart {
  const initial = lstatSync(path, { bigint: true });
  if (!initial.isFile() || initial.size > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error('INVALID_ARCHIVE');

  function range(offset: number, size: number): ZipPart {
    const bound = (n: number) => n < 0 ? Math.max(0, size + n) : Math.min(size, n);
    return {
      size,
      slice(start = 0, end = size) {
        const from = bound(start);
        return range(offset + from, Math.max(0, bound(end) - from));
      },
      async text() {
        return new TextDecoder().decode(await this.arrayBuffer());
      },
      async arrayBuffer() {
        const fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
        try {
          const verify = () => {
            const stat = fstatSync(fd, { bigint: true });
            if (stat.dev !== initial.dev || stat.ino !== initial.ino || stat.size !== initial.size ||
                stat.mtimeNs !== initial.mtimeNs || stat.ctimeNs !== initial.ctimeNs) throw new Error('ARCHIVE_CHANGED');
          };
          verify();
          const bytes = new Uint8Array(size);
          for (let done = 0; done < size;) {
            const n = readSync(fd, bytes, done, size - done, offset + done);
            if (!n) throw new Error('ARCHIVE_CHANGED');
            done += n;
          }
          verify();
          return bytes.buffer;
        } finally {
          closeSync(fd);
        }
      },
    };
  }
  return range(0, Number(initial.size));
}
