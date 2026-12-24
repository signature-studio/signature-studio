import type { StoredFile } from './loader.ts';
import type { AssetRef } from './manifest.ts';
import type { HashReply, HashRequest } from './lazy-cache-hash-worker.ts';

let worker: Worker | null = null;
let nextId = 0;
const pending = new Map<number, { resolve: (hash: string | null) => void; reject: (err: Error) => void }>();

function startWorker(): Worker {
  // Keep hashing separate from the byte server, which must answer synchronous engine reads promptly.
  const w = new Worker(new URL('./lazy-cache-hash-worker.ts', import.meta.url), {
    type: 'module',
    name: 'ss-lazy-cache-hash',
  });
  w.onmessage = ({ data: { id, hash } }: MessageEvent<HashReply>) => {
    const request = pending.get(id);
    pending.delete(id);
    request?.resolve(hash);
  };
  const stop = (): void => {
    if (worker !== w) return;
    w.terminate();
    worker = null;
    for (const { reject } of pending.values()) reject(new Error('the lazy cache hash worker stopped'));
    pending.clear();
  };
  w.onerror = stop;
  w.onmessageerror = stop;
  return w;
}

export const hashLazyStoredCopy = (file: StoredFile): Promise<string | null> => hashOnWorker(file);
export const hashPackedLazyStoredCopy = (file: StoredFile, ref: AssetRef): Promise<string | null> =>
  hashOnWorker(file, ref.size);

async function hashOnWorker(file: StoredFile, decodedSize?: number): Promise<string | null> {
  const w = (worker ??= startWorker());
  const id = nextId++;
  return new Promise((resolve, reject) => {
    // Structured clone sends the disk-backed File, not a materialized ArrayBuffer.
    w.postMessage({ id, file, decodedSize } satisfies HashRequest);
    pending.set(id, { resolve, reject });
  });
}
