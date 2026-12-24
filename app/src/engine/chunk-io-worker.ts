// Decision 0314 (PROVISIONAL): the I/O Worker of the lazy install tree. The engine Worker starts it (`new Worker(new URL('./chunk-io-worker.ts', import.meta.url), { type: 'module' })` as ONE expression, decision 0189) and
// posts one message: the shared buffers of chunk-io.ts, the streams of the index and where the chunks are. The loop then serves the engine threads' requests until the engine closes the channel.
// The chunks are fetched once and kept in the OPFS (chunk-store.ts OpfsChunkStore): the kept copy is the one used on a later start.

import { FetchChunkStore, OpfsChunkStore, opfsChunkDirectory } from './chunk-store.ts';
import { serveChunkIo, type ChunkIoShared } from './chunk-io.ts';
import type { VfsStream } from './vfs-index.ts';

export interface ChunkIoStart {
  type: 'start';
  shared: ChunkIoShared;
  streams: VfsStream[];
  chunkPrefix: string;
}
export type ChunkIoReply = { type: 'ready' } | { type: 'done'; served: number } | { type: 'error'; message: string };

const scope = self as unknown as {
  onmessage: ((e: MessageEvent<ChunkIoStart>) => void) | null;
  postMessage(m: ChunkIoReply): void;
};
scope.onmessage = (e) => {
  const m = e.data;
  if (m.type !== 'start') return;
  scope.postMessage({ type: 'ready' });
  const fetched = new FetchChunkStore(m.chunkPrefix);
  // without the OPFS the chunks are fetched on every read (the kept copies are only a cache): the tree still reads, it is not stopped
  opfsChunkDirectory()
    .then(
      (dir) => new OpfsChunkStore(fetched, dir),
      () => fetched,
    )
    .then((store) => serveChunkIo(m.shared, m.streams, store))
    .then(
      (served) => scope.postMessage({ type: 'done', served }),
      (err: unknown) => scope.postMessage({ type: 'error', message: String((err as Error)?.stack ?? err) }),
    );
};
