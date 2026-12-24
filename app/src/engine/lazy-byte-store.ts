// Issue #1815: the stored copies of the lazy files, as the byte server reads them (lazy-file.ts LazyByteServer). A READY copy is opened through an OPFS sync access handle
// (createSyncAccessHandle, which only a Worker has) and kept open for the life of the byte-server Worker (worker-lazy-bytes.ts): nothing is read on the page's main thread, and no file is held
// in memory in decoded form. A handle belongs to a stored copy, not to a slot: two lazy files with the same bytes share one copy.

import { LAZY_READY, LAZY_SCRATCH_BYTES, type LazyStoredFile } from './lazy-file.ts';
import { LAZY_CACHE_BLOCK, LazyCacheIndex, lazyCacheIndexStart } from '../bundle/lazy-cache-format.ts';

/** the part of OPFS's directory of stored copies that the byte server uses */
export interface LazyEntryDir {
  getFileHandle(name: string): Promise<{ createSyncAccessHandle(): Promise<LazySyncHandle> }>;
}
export interface LazySyncHandle {
  getSize(): number;
  read(buf: Uint8Array, o: { at: number }): number;
  close(): void;
}
/** one lazy file's stored copy: its name in the directory and its size (from the manifest) */
export interface LazyEntry {
  entry: string;
  size: number;
}

/** the byte server's opener: the stored copy of a READY slot (its handle opened on first use, then kept), or null while the slot is not READY */
export function lazyStoredOpener(
  dir: () => Promise<LazyEntryDir>,
  entries: readonly LazyEntry[],
  states: Int32Array,
): (slot: number) => Promise<LazyStoredFile | null> {
  const opened = new Map<string, Promise<LazyStoredFile>>();
  const blocks = new DecodedBlockCache();
  return (slot) => {
    if (Atomics.load(states, slot) !== LAZY_READY) return Promise.resolve(null);
    const e = entries[slot];
    if (!e) return Promise.resolve(null);
    let p = opened.get(e.entry);
    if (!p) {
      p = openEntry(dir, e, blocks).catch((err: unknown) => {
        opened.delete(e.entry);
        throw err;
      });
      opened.set(e.entry, p);
    }
    return p;
  };
}

/** a lazy file's verified bytes held in memory, for a file whose stored copy could not be written (the browser's storage quota is full): the byte server answers reads from them */
export function memoryStoredFile(bytes: Uint8Array): LazyStoredFile {
  return {
    size: bytes.length,
    read(dst, at) {
      const n = Math.max(0, Math.min(dst.length, bytes.length - at));
      dst.set(bytes.subarray(at, at + n));
      return n;
    },
  };
}

function readExact(h: LazySyncHandle, buf: Uint8Array, at: number): void {
  for (let done = 0; done < buf.length;) {
    const n = h.read(buf.subarray(done), { at: at + done });
    if (n <= 0) throw new Error('short lazy cache read');
    done += n;
  }
}

/** decoded blocks kept at once (512 KiB). The engine reads a file in pieces smaller than a block and may read several lazy files in turn, so each file's block stays until other blocks push it out */
const DECODED_BLOCKS = 4;
// A byte-channel request covers up to three blocks when unaligned. Fetch adjoining misses in one sync OPFS read.
const READ_BLOCKS = Math.ceil((LAZY_SCRATCH_BYTES + LAZY_CACHE_BLOCK - 1) / LAZY_CACHE_BLOCK);

interface DecodedBlock {
  owner: LazySyncHandle | null;
  block: number;
  length: number;
  readonly bytes: Uint8Array;
}

/** the decoded blocks that were read last, from any entry, most recent first: one read and one inflate serve every read of a block that is kept */
class DecodedBlockCache {
  private readonly encoded = new Uint8Array(READ_BLOCKS * LAZY_CACHE_BLOCK);
  private readonly decoded = new Uint8Array(LAZY_CACHE_BLOCK + 1);
  private readonly blocks: DecodedBlock[] = Array.from({ length: DECODED_BLOCKS }, () => ({
    owner: null,
    block: -1,
    length: 0,
    bytes: new Uint8Array(LAZY_CACHE_BLOCK),
  }));

  private find(h: LazySyncHandle, block: number): number {
    return this.blocks.findIndex((b) => b.owner === h && b.block === block);
  }

  /** the decoded bytes of one block, coalescing only adjacent misses within this read */
  get(h: LazySyncHandle, index: LazyCacheIndex, block: number, last: number): Uint8Array {
    let at = this.find(h, block);
    if (at < 0) {
      let end = block + 1;
      while (end <= last && end - block < READ_BLOCKS && this.find(h, end) < 0) end++;
      const start = index.offset(block);
      readExact(h, this.encoded.subarray(0, index.offset(end) - start), start);
      // Insert backwards so the requested block is first, then touched in read order by the caller.
      for (let i = end - 1; i >= block; i--) {
        const part = this.encoded.subarray(index.offset(i) - start, index.offset(i + 1) - start);
        const raw = index.decode(i, part, this.decoded);
        const slot = this.blocks.pop()!;
        slot.bytes.set(raw);
        slot.owner = h;
        slot.block = i;
        slot.length = raw.length;
        this.blocks.unshift(slot);
      }
      at = 0;
    }
    const hit = this.blocks.splice(at, 1)[0]!;
    this.blocks.unshift(hit);
    return hit.bytes.subarray(0, hit.length);
  }
}

async function openEntry(
  dir: () => Promise<LazyEntryDir>,
  { entry, size }: LazyEntry,
  blocks: DecodedBlockCache,
): Promise<LazyStoredFile> {
  const h = await (await (await dir()).getFileHandle(entry)).createSyncAccessHandle();
  let index: LazyCacheIndex;
  try {
    const stored = h.getSize();
    const end = lazyCacheIndexStart(size, stored);
    const table = new Uint8Array(stored - end);
    readExact(h, table, end);
    index = new LazyCacheIndex(size, new DataView(table.buffer), end);
  } catch (e) {
    h.close();
    throw e;
  }
  return {
    size,
    read(dst, at) {
      let done = 0;
      const want = Math.min(dst.length, size - at);
      const last = Math.floor((at + want - 1) / LAZY_CACHE_BLOCK);
      while (done < want) {
        const pos = at + done;
        const raw = blocks.get(h, index, Math.floor(pos / LAZY_CACHE_BLOCK), last);
        const within = pos % LAZY_CACHE_BLOCK;
        const n = Math.min(want - done, raw.length - within);
        dst.set(raw.subarray(within, within + n), done);
        done += n;
      }
      return done;
    },
  };
}
