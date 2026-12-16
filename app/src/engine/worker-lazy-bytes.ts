// Issue #1815: the byte server of the lazy files, on a Worker of its own (not on the page's main thread). The page starts it once (main.ts) with one message: the shared state and byte block
// (lazy-file.ts) and the entries of the stored copies. It holds the READY copies open through sync access handles (lazy-byte-store.ts) and answers the engine threads' reads from them, for the life of the page.
// Issue #2160: a file whose stored copy could not be written (the storage quota is full) is handed over as its verified bytes (`memory`); the server answers from them, and acknowledges
// the hand-over before the page sets the file READY. `read` returns a file's bytes to the page (the WebView2 document of a file that has no stored copy).

import { LazyByteServer, type LazyShared, type LazyStoredFile } from './lazy-file.ts';
import { lazyStoredOpener, memoryStoredFile, type LazyEntry, type LazyEntryDir } from './lazy-byte-store.ts';
import { STORE_PATH } from '../bundle/assetstore.ts';

export type LazyByteRequest =
  | { type: 'start'; shared: LazyShared; entries: LazyEntry[] }
  | { type: 'memory'; id: number; slot: number; bytes: ArrayBuffer }
  | { type: 'read'; id: number; slot: number };
export type LazyByteReply =
  | { type: 'memory-ok'; id: number }
  | { type: 'read-ok'; id: number; bytes: ArrayBuffer }
  | { type: 'read-failed'; id: number };

const scope = self as unknown as {
  onmessage: ((e: MessageEvent<LazyByteRequest>) => void) | null;
  postMessage(m: LazyByteReply, transfer?: Transferable[]): void;
};
const memory = new Map<number, LazyStoredFile>();
let open: ((slot: number) => Promise<LazyStoredFile | null>) | null = null;
scope.onmessage = (e) => {
  const m = e.data;
  if (m.type === 'start') {
    const stored = lazyStoredOpener(assetsDir, m.entries, new Int32Array(m.shared.states));
    open = (slot) => {
      const f = memory.get(slot);
      return f ? Promise.resolve(f) : stored(slot);
    };
    new LazyByteServer(m.shared, (slot) => open?.(slot) ?? Promise.resolve(null)).start();
  } else if (m.type === 'memory') {
    memory.set(m.slot, memoryStoredFile(new Uint8Array(m.bytes)));
    scope.postMessage({ type: 'memory-ok', id: m.id });
  } else {
    void readWhole(m.id, m.slot);
  }
};

async function readWhole(id: number, slot: number): Promise<void> {
  try {
    const f = await open?.(slot);
    if (!f) throw new Error(`slot ${slot} has no bytes`);
    const bytes = new Uint8Array(f.size);
    if (f.read(bytes, 0) !== f.size) throw new Error(`slot ${slot} gave fewer bytes than its size`);
    scope.postMessage({ type: 'read-ok', id, bytes: bytes.buffer }, [bytes.buffer]);
  } catch {
    scope.postMessage({ type: 'read-failed', id });
  }
}

// resolved at each open, not once at start: the page makes the directory with its first write, which may come after this server has started. A failure is not kept.
async function assetsDir(): Promise<LazyEntryDir> {
  let d = (await navigator.storage.getDirectory()) as unknown as { getDirectoryHandle(name: string): Promise<unknown> };
  for (const s of STORE_PATH) d = (await d.getDirectoryHandle(s)) as typeof d;
  return d as unknown as LazyEntryDir;
}
