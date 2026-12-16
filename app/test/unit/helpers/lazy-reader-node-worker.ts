// Test helper for Issue #2160: a node worker_thread that reads one lazy file the way the engine does (LazyFileSource.readInto blocks its thread while the bytes come, so the page's download runs on another thread).
// Each ask of the page is reported (`need`), and the read's outcome is reported once (`read` with the bytes, or `error`).
import { parentPort, workerData } from 'node:worker_threads';
import { LazyByteClient, LazyFileSource, type LazyFileMeta, type LazyShared } from '../../../src/engine/lazy-file.ts';

const d = workerData as { shared: LazyShared; meta: LazyFileMeta };
const src = new LazyFileSource(d.meta, new LazyByteClient(d.shared), {
  timeoutMs: 20000,
  onNeed: (path) => parentPort?.postMessage({ type: 'need', path }),
});
try {
  const out = new Uint8Array(d.meta.size);
  const n = src.readInto(out, 0);
  parentPort?.postMessage({ type: 'read', bytes: out.subarray(0, n).slice().buffer }, []);
} catch (e) {
  parentPort?.postMessage({ type: 'error', message: String((e as Error)?.message ?? e) });
}
