import type { EncodeReply, EncodeRequest } from './lazy-cache-encode-worker.ts';

let worker: Worker | null = null;
let nextId = 0;
const pending = new Map<number, { resolve: (bytes: Uint8Array) => void; reject: (err: Error) => void }>();

function startWorker(): Worker {
  // Compression runs here, so the page thread only copies a block (the hash of the stored copies has its own Worker).
  const w = new Worker(new URL('./lazy-cache-encode-worker.ts', import.meta.url), {
    type: 'module',
    name: 'ss-lazy-cache-encode',
  });
  w.onmessage = ({ data: { id, bytes } }: MessageEvent<EncodeReply>) => {
    const request = pending.get(id);
    pending.delete(id);
    request?.resolve(new Uint8Array(bytes));
  };
  const stop = (): void => {
    if (worker !== w) return;
    w.terminate();
    worker = null;
    for (const { reject } of pending.values()) reject(new Error('the lazy cache encode worker stopped'));
    pending.clear();
  };
  w.onerror = stop;
  w.onmessageerror = stop;
  return w;
}

/** the stored form of one block of a lazy cache entry, encoded on a Worker (the same bytes as encodeLazyBlock) */
export function encodeLazyBlockOnWorker(raw: Uint8Array): Promise<Uint8Array> {
  const w = (worker ??= startWorker());
  const id = nextId++;
  return new Promise((resolve, reject) => {
    const block = raw.slice().buffer;
    w.postMessage({ id, block } satisfies EncodeRequest, [block]);
    pending.set(id, { resolve, reject });
  });
}
