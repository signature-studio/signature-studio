// Test helper for Issue #1314: the byte server runs on a worker thread of its own (the reader blocks its own thread while it waits for the answer, as the engine does).
import { Worker } from 'node:worker_threads';
import type { LazyShared } from '../../../src/engine/lazy-file.ts';

/** slowMs: per slot, how long the server takes to open that file before it answers (a read may time out meanwhile) */
export function startLazyServer(
  shared: LazyShared,
  files: (Uint8Array | null)[],
  delayMs = -1,
  slowMs: Record<number, number> = {},
): Promise<Worker> {
  return new Promise((resolve, reject) => {
    const w = new Worker(new URL('./lazy-server-node-worker.ts', import.meta.url), {
      workerData: { shared, files, delayMs, slowMs },
    });
    w.on('message', (m: { type: string }) => {
      if (m.type === 'ready') resolve(w);
    });
    w.on('error', reject);
  });
}
