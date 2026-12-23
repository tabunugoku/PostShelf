// 版: v92
import { describe, expect, it, vi } from 'vitest';
import { PortableZip, readPortableZip } from '../src/shared/portableZip';

const imageName = `images/${'ab'.repeat(32)}`;

async function archive(...names: string[]) {
  const chunks: Blob[] = [];
  const zip = new PortableZip(async (chunk) => {
    chunks.push(chunk);
  });
  for (const name of names) await zip.add(name, new Blob(['123456789']));
  await zip.finish();
  return new Blob(chunks);
}

describe('PortableZip', () => {
  it('空の項目を含め、追加のたびに本文を書き出す', async () => {
    const chunks: Blob[] = [];
    const zip = new PortableZip(async (chunk) => {
      chunks.push(chunk);
    });
    await zip.add('manifest.json', new Blob(['123456789']));
    const first = new DataView(await chunks[0].arrayBuffer());
    expect(first.getUint32(14, true)).toBe(0xcbf43926);
    expect(await chunks[0].slice(43).text()).toBe('123456789');
    await zip.add(imageName, new Blob());
    await zip.finish();
    const files = await readPortableZip(new Blob(chunks));
    expect(files.get(imageName)?.size).toBe(0);
    await expect(zip.finish()).rejects.toThrow();
    await expect(zip.add('settings.json', new Blob())).rejects.toThrow();
  });

  it('取り込み時は目録だけを検査して残りの本文は読み込まずに返す', async () => {
    const file = await archive('manifest.json', 'bookmarks.json', 'settings.json', imageName);
    const read = vi.spyOn(Blob.prototype, 'arrayBuffer');
    try {
      const files = await readPortableZip(file);
      const bytes = read.mock.contexts.reduce<number>((sum, blob) => sum + (blob as Blob).size, 0);
      expect(bytes).toBe(file.size - 3 * 9);
      expect([...files.keys()]).toEqual(['manifest.json', 'bookmarks.json', 'settings.json', imageName]);
      expect(await files.get(imageName)?.text()).toBe('123456789');
    } finally {
      read.mockRestore();
    }
  });

  it.each(['../manifest.json', '/settings.json', 'other.json', imageName.toUpperCase(), imageName.slice(1)])(
    '許可されていない名前 %s を書き出さない',
    async (name) => {
      await expect(archive(name)).rejects.toThrow();
    },
  );

  it('重複名と 256 MiB を超える項目を書き出さない', async () => {
    await expect(archive(imageName, imageName)).rejects.toThrow();
    const zip = new PortableZip(async () => {});
    const block = new Blob([new Uint8Array(1024 * 1024)]);
    await expect(zip.add(imageName, new Blob(Array(257).fill(block)))).rejects.toThrow();
  });

  it.each(['../index.json', 'manifest.json'])('両ヘッダーが一致しても不正な名前や重複を拒否する (%s)', async (name) => {
    const file = await archive('manifest.json', 'settings.json');
    const bytes = new Uint8Array(await file.arrayBuffer());
    const replacement = new TextEncoder().encode(name);
    bytes.set(replacement, 52 + 30);
    bytes.set(replacement, 104 + 59 + 46);
    await expect(readPortableZip(new Blob([bytes]))).rejects.toThrow();
  });

  it('途中で切れた ZIP や終端の後にデータがある ZIP を拒否する', async () => {
    const file = await archive('manifest.json');
    await expect(readPortableZip(file.slice(0, -1))).rejects.toThrow();
    await expect(readPortableZip(new Blob([file, 'x']))).rejects.toThrow();
    await expect(readPortableZip(new Blob([file.slice(0, 43), file.slice(44)]))).rejects.toThrow();
  });

  it('ローカル、中央、終端の各ヘッダーの破損を拒否する', async () => {
    const file = await archive('manifest.json');
    const bytes = new Uint8Array(await file.arrayBuffer());
    // 本文以外の各バイトを 1 箇所ずつ壊す。
    for (let i = 0; i < bytes.length; i++) {
      if (i >= 43 && i < 52) continue;
      bytes[i] ^= 1;
      await expect(readPortableZip(new Blob([bytes]))).rejects.toThrow();
      bytes[i] ^= 1;
    }
  });
});
