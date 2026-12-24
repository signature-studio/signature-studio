import { deflateSync, inflateSync } from 'fflate';
import { Sha256 } from './sha256.ts';

// A lazy cache entry is a sequence of independent blocks followed by their offsets (u32 LE, including the end offset).
// The manifest supplies the decoded length. A block stored at its decoded length is literal; shorter blocks are DEFLATE.
// The table goes last so writes can stream, and a single block can be read without materializing the whole asset.
export const LAZY_CACHE_BLOCK = 128 * 1024;
const WRITE_BATCH = 512 * 1024;
const indexBytes = (size: number): number => (Math.ceil(size / LAZY_CACHE_BLOCK) + 1) * 4;

/** the largest stored size of an entry of `size` bytes: every block stored at its decoded length, plus the table */
export const lazyCacheStoredLimit = (size: number): number => size + indexBytes(size);

export function validLazyCacheSize(size: number, stored: number): boolean {
  return stored >= indexBytes(size) + Math.ceil(size / LAZY_CACHE_BLOCK) && stored <= lazyCacheStoredLimit(size);
}

export type LazyBlockEncoder = (raw: Uint8Array) => Promise<Uint8Array>;

/** the stored form of one block: DEFLATE when that is smaller, otherwise the block itself */
export function encodeLazyBlock(raw: Uint8Array): Uint8Array {
  const compressed = deflateSync(raw, { level: 1, mem: 2 });
  return compressed.length < raw.length ? compressed : raw;
}

export class LazyCacheEncoder {
  private readonly block: Uint8Array<ArrayBuffer>;
  private readonly output: Uint8Array<ArrayBuffer>;
  private readonly index: DataView<ArrayBuffer>;
  private readonly size: number;
  private readonly writeBytes: (bytes: Uint8Array) => Promise<void>;
  private readonly encodeBlock: LazyBlockEncoder;
  private buffered = 0;
  private pending = 0;
  private decoded = 0;
  private stored = 0;
  private entry = 0;
  constructor(
    size: number,
    writeBytes: (bytes: Uint8Array) => Promise<void>,
    encodeBlock: LazyBlockEncoder = async (raw) => encodeLazyBlock(raw),
  ) {
    this.size = size;
    this.writeBytes = writeBytes;
    this.encodeBlock = encodeBlock;
    this.block = new Uint8Array(Math.min(size, LAZY_CACHE_BLOCK));
    this.output = new Uint8Array(Math.min(size, WRITE_BATCH));
    this.index = new DataView(new ArrayBuffer(indexBytes(size)));
  }

  async write(bytes: Uint8Array): Promise<void> {
    if (this.decoded + bytes.length > this.size) throw new RangeError('lazy cache entry exceeds manifest size');
    this.decoded += bytes.length;
    for (let at = 0; at < bytes.length;) {
      const n = Math.min(bytes.length - at, this.block.length - this.buffered);
      this.block.set(bytes.subarray(at, at + n), this.buffered);
      at += n;
      this.buffered += n;
      if (this.buffered === this.block.length) await this.flush();
    }
  }

  private async flush(): Promise<void> {
    const bytes = await this.encodeBlock(this.block.subarray(0, this.buffered));
    if (bytes.length > this.output.length - this.pending) await this.flushOutput();
    this.output.set(bytes, this.pending);
    this.pending += bytes.length;
    this.stored += bytes.length;
    this.index.setUint32(++this.entry * 4, this.stored, true);
    this.buffered = 0;
  }

  private async flushOutput(): Promise<void> {
    if (this.pending) await this.writeBytes(this.output.subarray(0, this.pending));
    this.pending = 0;
  }

  async finish(): Promise<number> {
    if (this.decoded !== this.size) throw new RangeError('lazy cache entry is shorter than the manifest size');
    if (this.buffered) await this.flush();
    await this.flushOutput();
    await this.writeBytes(new Uint8Array(this.index.buffer));
    return this.stored + this.index.byteLength;
  }
}

export function lazyCacheIndexStart(size: number, stored: number): number {
  if (!validLazyCacheSize(size, stored)) throw new Error('invalid lazy cache entry size');
  return stored - indexBytes(size);
}

export class LazyCacheIndex {
  readonly blocks: number;
  readonly size: number;
  private readonly offsets: DataView;
  constructor(size: number, offsets: DataView, dataEnd: number) {
    this.size = size;
    this.offsets = offsets;
    this.blocks = Math.ceil(size / LAZY_CACHE_BLOCK);
    if (offsets.byteLength !== indexBytes(size) || this.offset(0) !== 0 || this.offset(this.blocks) !== dataEnd)
      throw new Error('invalid lazy cache index');
    for (let i = 0; i < this.blocks; i++) {
      const n = this.offset(i + 1) - this.offset(i);
      if (n <= 0 || n > this.decodedLength(i)) throw new Error('invalid lazy cache block size');
    }
  }

  offset(block: number): number {
    return this.offsets.getUint32(block * 4, true);
  }

  decodedLength(block: number): number {
    return Math.min(LAZY_CACHE_BLOCK, this.size - block * LAZY_CACHE_BLOCK);
  }

  decode(block: number, bytes: Uint8Array, scratch: Uint8Array): Uint8Array {
    const size = this.decodedLength(block);
    if (bytes.length === size) return bytes;
    // An extra byte lets us reject oversized output while bounding the inflater's allocation.
    const raw = inflateSync(bytes, { out: scratch.subarray(0, size + 1) });
    if (raw.length !== size) throw new Error('invalid lazy cache block contents');
    return raw;
  }
}

/** Revalidate a cache hit against the manifest without reading the whole file into memory. */
export async function hashLazyCacheBlob(file: Blob, size: number): Promise<string | null> {
  try {
    const end = lazyCacheIndexStart(size, file.size);
    const index = new LazyCacheIndex(size, new DataView(await file.slice(end).arrayBuffer()), end);
    const scratch = new Uint8Array(LAZY_CACHE_BLOCK + 1);
    const sha = new Sha256();
    for (let i = 0; i < index.blocks; i++) {
      const bytes = new Uint8Array(await file.slice(index.offset(i), index.offset(i + 1)).arrayBuffer());
      sha.update(index.decode(i, bytes, scratch));
    }
    return sha.hex();
  } catch {
    return null;
  }
}
