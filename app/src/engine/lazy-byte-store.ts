// Issue #1815: the stored copies of the lazy files, as the byte server reads them (lazy-file.ts LazyByteServer). A READY copy is opened through an OPFS sync access handle
// (createSyncAccessHandle, which only a Worker has) and kept open for the life of the byte-server Worker (worker-lazy-bytes.ts): nothing is read on the page's main thread, and no file is held
// in memory. A handle belongs to a stored copy (its entry name, which is the content's hash), not to a slot: two lazy files with the same bytes share one copy, and OPFS refuses a second handle on it.
// A sync access handle reads into a private buffer, so the bytes go through one private scratch buffer before they reach the shared one.

import { LAZY_READY, LAZY_SCRATCH_BYTES, type LazyStoredFile } from './lazy-file.ts';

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
  const scratch = new Uint8Array(LAZY_SCRATCH_BYTES);
  return (slot) => {
    if (Atomics.load(states, slot) !== LAZY_READY) return Promise.resolve(null);
    const e = entries[slot];
    if (!e) return Promise.resolve(null);
    let p = opened.get(e.entry);
    if (!p) {
      p = openEntry(dir, e.entry, scratch).catch((err: unknown) => {
        opened.delete(e.entry);
        throw err;
      });
      opened.set(e.entry, p);
    }
    return p.then((f) => {
      if (f.size !== e.size) throw new Error(`${e.entry} has ${f.size} bytes, the manifest has ${e.size}`);
      return f;
    });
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

async function openEntry(
  dir: () => Promise<LazyEntryDir>,
  entry: string,
  scratch: Uint8Array,
): Promise<LazyStoredFile> {
  const h = await (await (await dir()).getFileHandle(entry)).createSyncAccessHandle();
  return {
    size: h.getSize(),
    read(dst, at) {
      let done = 0;
      while (done < dst.length) {
        const part = scratch.subarray(0, Math.min(dst.length - done, scratch.length));
        const n = h.read(part, { at: at + done });
        if (n <= 0) break;
        dst.set(part.subarray(0, n), done);
        done += n;
      }
      return done;
    },
  };
}
