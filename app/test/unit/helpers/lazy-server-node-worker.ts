// Test helper for Issue #1314: a node worker_thread that runs the byte server (LazyByteServer) over the given files (indexed by slot; null: the file has no stored copy).
// After delayMs it sets every slot's state as the page's download would: READY for a file, FAILED for a null one (a negative delay sets nothing).
import { parentPort, workerData } from 'node:worker_threads';
import { LazyByteServer, LazyFileFeed, type LazyShared } from '../../../src/engine/lazy-file.ts';

const d = workerData as {
  shared: LazyShared;
  files: (Uint8Array | null)[];
  delayMs: number;
  slowMs: Record<number, number>;
};
const server = new LazyByteServer(d.shared, async (slot) => {
  const slow = d.slowMs[slot] ?? 0;
  if (slow > 0) await new Promise((r) => setTimeout(r, slow));
  const b = d.files[slot];
  if (!b) return null;
  return {
    size: b.length,
    read: (dst: Uint8Array, at: number) => {
      const n = Math.max(0, Math.min(dst.length, b.length - at));
      dst.set(b.subarray(at, at + n));
      return n;
    },
  };
});
server.start();
// Atomics.waitAsync does not keep a worker's event loop alive: the server would end with the thread's work, so a timer holds the thread until it is terminated
setInterval(() => {}, 1 << 30);
parentPort?.postMessage({ type: 'ready' });
if (d.delayMs >= 0) {
  setTimeout(() => {
    d.files.forEach((b, slot) => {
      const feed = new LazyFileFeed(d.shared, slot);
      if (b) feed.ready();
      else feed.fail();
    });
  }, d.delayMs);
}
