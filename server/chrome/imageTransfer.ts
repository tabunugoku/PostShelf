import { rasterType } from '../../src/shared/media';
import { sha256 } from '../../src/shared/backup';

type Target = { tweet: string; key: string; generation: string; revision: number };
type Request = (body: object) => Promise<Record<string, unknown>>;

function valid(value: unknown): asserts value {
  if (!value) throw new Error('INVALID_IMAGE_TRANSFER');
}

function encode(data: Uint8Array) {
  let text = '';
  for (let i = 0; i < data.length; i += 8192) text += String.fromCharCode(...data.subarray(i, i + 8192));
  return btoa(text);
}

/** 同じ関数を再実行すると、検査済みの区間を再利用し、完成した画像だけを返す。 */
export function imageTransfer(send: Request, target: Target, source?: Blob, signal?: AbortSignal) {
  const binding = { ...target, upload: !!source, imageApi: 1 };
  const received = new Map<number, Blob>();
  let previous: unknown;
  let cancel: (() => Promise<unknown>) | undefined;
  async function run() {
    signal?.throwIfAborted();
    if (source) {
      valid(source.size > 0 && source.size <= 32 * 1024 * 1024);
      valid(rasterType(new Uint8Array(await source.slice(0, 16).arrayBuffer())));
    }
    const input = source ? { hash: await sha256(source), bytes: source.size } : undefined;
    const start = await send({ ...binding, ...input, action: 'start' });
    const { id, bytes, chunk, hash } = start;
    valid(typeof id === 'string' && id.length === 36 && typeof hash === 'string' && /^[a-f0-9]{64}$/.test(hash));
    valid(typeof bytes === 'number' && Number.isSafeInteger(bytes) && bytes > 0 && bytes <= 32 * 1024 * 1024);
    valid(chunk === 128 * 1024 && (!input || (input.hash === hash && input.bytes === bytes)));
    if (previous !== id) received.clear();
    previous = id;
    const request = (action: string, data?: object) => send({ ...binding, ...input, id, action, ...data });
    cancel = () => request('cancel');
    signal?.throwIfAborted();
    const status = await request('status');
    valid(Array.isArray(status.parts) && typeof status.done === 'boolean');
    if (source && status.done) return source;
    const parts: Blob[] = [];
    for (let part = 0; part * chunk < bytes; part++) {
      signal?.throwIfAborted();
      const offset = part * chunk;
      if (source) {
        if (status.parts.includes(part)) continue;
        const block = source.slice(offset, offset + chunk);
        const data = encode(new Uint8Array(await block.arrayBuffer()));
        const result = await request('part', { part, data, digest: await sha256(block) });
        valid(result.part === part);
      } else {
        let block = received.get(part);
        if (!block) {
          const reply = await request('part', { part });
          valid(typeof reply.data === 'string' && reply.data.length <= 175000);
          block = new Blob([Uint8Array.from(atob(reply.data), c => c.charCodeAt(0))]);
          valid(block.size === Math.min(chunk, bytes - offset) && await sha256(block) === reply.digest);
          received.set(part, block);
        }
        parts.push(block);
      }
    }
    const blob = source ?? new Blob(parts);
    const type = rasterType(new Uint8Array(await blob.slice(0, 16).arrayBuffer()));
    if (!type || await sha256(blob) !== hash) {
      received.clear();
      throw new Error('INVALID_IMAGE_TRANSFER');
    }
    signal?.throwIfAborted();
    valid((await request('finish')).done === true);
    received.clear();
    return blob.slice(0, bytes, type);
  }
  return async () => {
    cancel = undefined;
    try {
      return await run();
    } catch (error) {
      // 表示用の転送は再試行する関数を画面に保持しない。明示的に再開する呼び出しは予約を残す。
      if (signal) await release();
      throw error;
    }
  };

  async function release() {
    await cancel?.().catch(() => {});
  }
}
