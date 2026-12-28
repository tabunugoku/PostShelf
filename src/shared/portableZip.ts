// PostShelf 専用の非圧縮 ZIP。分割、暗号化、コメント、任意の拡張フィールドは受け付けない。
const MAX_ENTRIES = 250_003;
const MAX_SIZE = 256 * 1024 * 1024;
const MAX_NAME = 71;
const UINT16_MAX = 0xffff;
const UINT32_MAX = 0xffffffff;
const encoder = new TextEncoder();

function check(valid: boolean): void {
  if (!valid) throw new Error('Invalid portable ZIP');
}

function checkEntry(name: string, size: number): void {
  check(size <= MAX_SIZE);
  check(/^(?:manifest\.json|bookmarks\.json|settings\.json|images\/[0-9a-f]{64})$/.test(name));
}

const crcTable = Uint32Array.from({ length: 256 }, (_, index) => {
  let value = index;
  for (let bit = 0; bit < 8; bit++) value = (value >>> 1) ^ (value & 1 ? 0xedb88320 : 0);
  return value;
});

/** ブラウザの Blob とサーバーの ZIP64 読み出しで共通のバイト範囲。 */
export interface ZipPart {
  readonly size: number;
  slice(start?: number, end?: number): ZipPart;
  arrayBuffer(): Promise<ArrayBuffer>;
  text(): Promise<string>;
}

async function crc32(data: ZipPart): Promise<number> {
  let crc = UINT32_MAX;
  const block = 1024 * 1024;
  for (let start = 0; start < data.size; start += block) {
    const bytes = new Uint8Array(await data.slice(start, start + block).arrayBuffer());
    for (let i = 0; i < bytes.length; i++) crc = crcTable[(crc ^ bytes[i]) & 255] ^ (crc >>> 8);
  }
  return (crc ^ UINT32_MAX) >>> 0;
}

// 1 件のサイズは常に 32 ビットに収まる。ZIP64 の追加情報は開始位置だけでよい。
function headers(name: string, size: number, crc: number, offset: number) {
  const wide = offset >= UINT32_MAX;
  const version = wide ? 45 : 20;
  const local = new Uint8Array(30 + name.length);
  const entry = new DataView(local.buffer);
  entry.setUint32(0, 0x04034b50, true);
  entry.setUint16(4, version, true);
  entry.setUint16(12, 0x21, true); // 1980-01-01 固定
  entry.setUint32(14, crc, true);
  entry.setUint32(18, size, true);
  entry.setUint32(22, size, true);
  entry.setUint16(26, name.length, true);
  local.set(encoder.encode(name), 30);

  const extra = 46 + name.length;
  const central = new Uint8Array(extra + (wide ? 12 : 0));
  const record = new DataView(central.buffer);
  record.setUint32(0, 0x02014b50, true);
  record.setUint16(4, version, true);
  central.set(local.subarray(4, 28), 6);
  record.setUint32(42, Math.min(offset, UINT32_MAX), true);
  central.set(local.subarray(30), 46);
  if (wide) {
    record.setUint16(30, 12, true);
    record.setUint16(extra, 1, true);
    record.setUint16(extra + 2, 8, true);
    record.setBigUint64(extra + 4, BigInt(offset), true);
  }
  return { local, central };
}

// 中央ディレクトリ自体は最大でも 250003 × 129 バイト。
function footer(count: number, size: number, offset: number) {
  const wide = count >= UINT16_MAX || offset >= UINT32_MAX;
  const end = wide ? 76 : 0;
  const bytes = new Uint8Array(end + 22);
  const view = new DataView(bytes.buffer);
  if (wide) {
    view.setUint32(0, 0x06064b50, true);
    view.setBigUint64(4, 44n, true);
    view.setUint16(12, 45, true);
    view.setUint16(14, 45, true);
    view.setBigUint64(24, BigInt(count), true);
    view.setBigUint64(32, BigInt(count), true);
    view.setBigUint64(40, BigInt(size), true);
    view.setBigUint64(48, BigInt(offset), true);
    view.setUint32(56, 0x07064b50, true);
    view.setBigUint64(64, BigInt(offset + size), true);
    view.setUint32(72, 1, true);
  }
  view.setUint32(end, 0x06054b50, true);
  view.setUint16(end + 8, Math.min(count, UINT16_MAX), true);
  view.setUint16(end + 10, Math.min(count, UINT16_MAX), true);
  view.setUint32(end + 12, size, true);
  view.setUint32(end + 16, Math.min(offset, UINT32_MAX), true);
  return bytes;
}

/** 本文を順に書き出し、末尾に置く中央ディレクトリだけを保持する。 */
export class PortableZip {
  private readonly names = new Set<string>();
  private readonly directory: Uint8Array<ArrayBuffer>[] = [];
  private offset = 0;
  private ready = true;
  private readonly write: (chunk: Blob) => Promise<void>;

  constructor(write: (chunk: Blob) => Promise<void>) {
    this.write = write;
  }

  /** 書き込みに失敗した場合は、途中の ZIP に追記できないようにする。 */
  async add(name: string, data: Blob): Promise<void> {
    check(this.ready && this.names.size < MAX_ENTRIES && !this.names.has(name));
    checkEntry(name, data.size);
    this.ready = false;
    const { local, central } = headers(name, data.size, await crc32(data), this.offset);
    await this.write(new Blob([local, data]));
    this.offset += local.length + data.size;
    this.names.add(name);
    this.directory.push(central);
    this.ready = true;
  }

  /** 中央ディレクトリと終端レコードを書き出す。 */
  async finish(): Promise<void> {
    check(this.ready);
    this.ready = false;
    const directory = new Blob(this.directory);
    await this.write(new Blob([directory, footer(this.names.size, directory.size, this.offset)]));
  }
}

function match(actual: Uint8Array, expected: Uint8Array): void {
  check(actual.length === expected.length && expected.every((byte, i) => actual[i] === byte));
}

async function readDirectory(file: ZipPart) {
  check(Number.isSafeInteger(file.size) && file.size >= 22);
  let tail = await file.slice(-22).arrayBuffer();
  const end = new DataView(tail);
  let count = end.getUint16(10, true);
  const size = end.getUint32(12, true);
  if (count === UINT16_MAX || end.getUint32(16, true) === UINT32_MAX) {
    check(file.size >= 98);
    tail = await file.slice(-98).arrayBuffer();
    count = Number(new DataView(tail).getBigUint64(32, true));
  }
  const offset = file.size - tail.byteLength - size;
  check(count <= MAX_ENTRIES && size <= count * (46 + MAX_NAME + 12) && offset >= 0);
  match(new Uint8Array(tail), footer(count, size, offset));
  const bytes = new Uint8Array(await file.slice(offset, offset + size).arrayBuffer());
  return { count, offset, bytes };
}

/** ヘッダーだけを検査して本文の範囲を返す。本文の SHA-256 は呼び出し側で照合する。 */
export async function readPortableZip(file: ZipPart, checkpoint?: () => Promise<void>, strict = false) {
  const directory = await readDirectory(file);
  const view = new DataView(directory.bytes.buffer);
  const files = new Map<string, ZipPart>();
  let position = 0;
  let offset = 0;
  for (let i = 0; i < directory.count; i++) {
    if (i % 64 === 0) await checkpoint?.();
    check(position + 46 <= view.byteLength);
    const length = view.getUint16(position + 28, true);
    const start = position + 46;
    check(length <= MAX_NAME && start + length <= view.byteLength);
    const name = String.fromCharCode(...directory.bytes.subarray(start, start + length));
    const size = view.getUint32(position + 24, true);
    checkEntry(name, size);
    check(!files.has(name));

    // 先頭から隙間なく並ぶ前提でヘッダーを再構成し、オフセットや予約領域も含めて照合する。
    const { local, central } = headers(name, size, view.getUint32(position + 16, true), offset);
    match(directory.bytes.subarray(position, position + central.length), central);
    position += central.length;
    const body = offset + local.length;
    check(body + size <= directory.offset);
    match(new Uint8Array(await file.slice(offset, body).arrayBuffer()), local);
    offset = body + size;
    const payload = file.slice(body, offset);
    if (name === 'manifest.json') check(size <= 64 * 1024 * 1024);
    if (strict || name === 'manifest.json') {
      check(await crc32(payload) === view.getUint32(position - central.length + 16, true));
    }
    files.set(name, payload);
  }
  check(position === view.byteLength && offset === directory.offset);
  return files;
}
