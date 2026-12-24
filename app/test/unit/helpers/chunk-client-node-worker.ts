// Test helper for decision 0314: an engine thread of the tests, a node worker_thread that shares the channel of chunk-io.ts with the test's I/O Worker and the other engine threads. It fetches every chunk of
// every stream `rounds` times and checks each one against its name (the SHA-256 of the decoded bytes); the answer is the number of chunks it asked for and the number that did not match.
import { createHash } from 'node:crypto';
import { parentPort, workerData } from 'node:worker_threads';
import { SabChunkClient, type ChunkIoShared } from '../../../src/engine/chunk-io.ts';
import type { VfsStream } from '../../../src/engine/vfs-index.ts';

const d = workerData as { shared: ChunkIoShared; streams: VfsStream[]; rounds: number };
const client = new SabChunkClient(d.shared, { timeoutMs: 20000 });
let n = 0,
  bad = 0;
for (let r = 0; r < d.rounds; r++) {
  for (const [si, s] of d.streams.entries()) {
    for (const c of s.chunks.keys()) {
      const b = client.fetchChunk(si, c);
      n++;
      if (createHash('sha256').update(b).digest('hex') !== s.chunks[c]) bad++;
    }
  }
}
parentPort?.postMessage({ n, bad });
