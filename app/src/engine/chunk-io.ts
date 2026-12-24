// Decision 0314 (PROVISIONAL): how the engine threads get a chunk of the lazy install tree while a guest ReadFile is waiting for it.
//
// The engine is one Worker that answers libc calls SYNCHRONOUSLY (hostfiles.ts: ByteSource.readInto), and a fetch is asynchronous. So the fetch is done by a second Worker (the I/O Worker) and the engine thread
// waits for it with Atomics.wait: no JSPI, no change of the engine wasm. The engine threads (the engine Worker and its pthread Workers) and the I/O Worker share one small control block and one data buffer
// (SharedArrayBuffers). The engine side takes the lock word (CTL_LOCK) before it uses the channel, so ONE request is in flight at a time for all the engine threads (the lock is held while the thread waits for the reply).
//
//   ctrl[LOCK]    0 free, 1 held by one engine thread (taken with a compare-exchange, released with a notify)
//   ctrl[REQ]     (sequence << 2) | state: IDLE -> REQUEST (engine writes stream and chunk, notifies) -> REPLY or ERROR (I/O Worker writes length or code, notifies) -> IDLE (engine has copied the bytes out)
//   ctrl[SEQ]     the sequence number of the last request (a reply names the request it answers, so a late reply is never taken for the next request's)
//   ctrl[STREAM] ctrl[CHUNK]  the request            ctrl[LENGTH]  bytes in `data` (REPLY)            ctrl[CODE]  an error number (ERROR)
//   ctrl[CLOSE]   the engine side sets it when the engine goes away; the I/O Worker's loop returns.
//
// A request that gets no reply in time is abandoned on its own: REQ goes back to IDLE for that sequence number, the engine thread gets an error (EIO at the caller), and the next request works.
// The I/O Worker answers a request only while REQ still holds it (a compare-exchange), so an abandoned request is never answered into the next one.
// The I/O Worker also stops the fetch of an abandoned request (the store's AbortSignal, polled while the fetch runs), so the next request is not queued behind a fetch that nobody waits for.
//
// The I/O Worker's loop blocks in Atomics.wait while it is idle (nothing else runs in that Worker) and is free for the promises of the fetch while it works. Atomics.waitAsync is not used: Firefox did not have it.

import { CHUNK_WAIT_MS, type ChunkStore } from './chunk-store.ts';
import type { VfsStream } from './vfs-index.ts';

export const LOCK = 0,
  REQ = 1,
  SEQ = 2,
  STREAM = 3,
  CHUNK = 4,
  LENGTH = 5,
  CODE = 6,
  CLOSE = 7;
export const CTRL_WORDS = 8;
export const IDLE = 0,
  REQUEST = 1,
  REPLY = 2,
  ERROR = 3;
// REQ holds the sequence number above its 2-bit state; the sequence stays below 2^29 (the word is a non-negative int32)
const REQ_STATE_MASK = 3,
  SEQ_MASK = (1 << 29) - 1;
const reqWord = (seq: number, state: number): number => (seq << 2) | state;
const stateOf = (word: number): number => word & REQ_STATE_MASK;

export const ERR_STORE = 1,
  ERR_LENGTH = 2,
  ERR_REQUEST = 3,
  ERR_BUSY = 4;

export class ChunkIoError extends Error {
  readonly code: number;
  constructor(code: number, what: string) {
    super(`The lazy install tree could not fetch a chunk: ${what}.`);
    this.name = 'ChunkIoError';
    this.code = code;
  }
}

export interface ChunkIoShared {
  ctrl: SharedArrayBuffer;
  data: SharedArrayBuffer;
}

export function makeChunkIoShared(maxChunk: number): ChunkIoShared {
  return { ctrl: new SharedArrayBuffer(CTRL_WORDS * 4), data: new SharedArrayBuffer(maxChunk) };
}

/** what an engine thread holds: ask for a chunk and get its decoded bytes (a copy: the caller may keep it) */
export interface ChunkClient {
  fetchChunk(stream: number, chunk: number): Uint8Array;
}

/** how long the I/O Worker's fetch of an abandoned request is polled for its abandonment (a request is abandoned at its deadline, so the fetch stops at most this late) */
const ABANDON_POLL_MS = 25;

export interface ChunkClientOptions {
  /** how long one chunk may take before the engine gives up (the I/O Worker is gone or the network is); the wait for the channel's lock counts too. The default is the store's worst case (chunk-store.ts CHUNK_WAIT_MS): a chunk that the store can still answer is not given up on */
  timeoutMs?: number;
  /** counts, for the performance panel */
  onFetch?: (stream: number, chunk: number, bytes: number, ms: number) => void;
  /** called before the thread blocks for a chunk it does not hold (the engine Worker sends what it has not sent yet, so the page does not wait behind the block). Not called for a chunk that is held */
  beforeWait?: () => void;
}

/** the engine thread's end. Several engine threads may share one block: the lock serializes their requests */
export class SabChunkClient implements ChunkClient {
  private readonly ctrl: Int32Array;
  private readonly data: Uint8Array;
  private readonly timeoutMs: number;
  private readonly onFetch: ChunkClientOptions['onFetch'];
  private readonly beforeWait: ChunkClientOptions['beforeWait'];
  fetches = 0;
  waitedMs = 0;

  constructor(shared: ChunkIoShared, opts: ChunkClientOptions = {}) {
    this.ctrl = new Int32Array(shared.ctrl);
    this.data = new Uint8Array(shared.data);
    this.timeoutMs = opts.timeoutMs ?? CHUNK_WAIT_MS;
    this.onFetch = opts.onFetch;
    this.beforeWait = opts.beforeWait;
  }

  fetchChunk(stream: number, chunk: number): Uint8Array {
    this.beforeWait?.();
    const c = this.ctrl;
    const t0 = performance.now();
    const deadline = t0 + this.timeoutMs;
    this.lock(deadline, stream, chunk);
    try {
      if (Atomics.load(c, CLOSE) !== 0) throw new ChunkIoError(ERR_REQUEST, 'the I/O channel is closed');
      const seq = (Atomics.load(c, SEQ) + 1) & SEQ_MASK;
      Atomics.store(c, SEQ, seq);
      Atomics.store(c, STREAM, stream);
      Atomics.store(c, CHUNK, chunk);
      const asked = reqWord(seq, REQUEST);
      Atomics.store(c, REQ, asked);
      Atomics.notify(c, REQ);
      let w: number;
      for (;;) {
        w = Atomics.load(c, REQ);
        if (w !== asked) break;
        const left = deadline - performance.now();
        if (left <= 0) {
          // only this request is given up: the I/O Worker's late answer is refused (its compare-exchange fails) and the channel is idle again
          if (Atomics.compareExchange(c, REQ, asked, reqWord(seq, IDLE)) === asked)
            throw new ChunkIoError(ERR_STORE, `no reply for stream ${stream} chunk ${chunk} in ${this.timeoutMs} ms`);
          continue;
        }
        Atomics.wait(c, REQ, asked, Math.min(left, 1000));
      }
      if (w !== reqWord(seq, REPLY) && w !== reqWord(seq, ERROR))
        throw new ChunkIoError(
          ERR_REQUEST,
          `the reply to stream ${stream} chunk ${chunk} is not for this request (word ${w})`,
        );
      if (stateOf(w) === ERROR) {
        const code = Atomics.load(c, CODE);
        Atomics.store(c, REQ, reqWord(seq, IDLE));
        throw new ChunkIoError(code, `the store answered an error (code ${code}) for stream ${stream} chunk ${chunk}`);
      }
      const n = Atomics.load(c, LENGTH);
      if (n < 0 || n > this.data.length) {
        Atomics.store(c, REQ, reqWord(seq, IDLE));
        throw new ChunkIoError(ERR_LENGTH, `the reply for stream ${stream} chunk ${chunk} is ${n} bytes`);
      }
      const out = new Uint8Array(n);
      out.set(this.data.subarray(0, n));
      Atomics.store(c, REQ, reqWord(seq, IDLE));
      const ms = performance.now() - t0;
      this.fetches++;
      this.waitedMs += ms;
      this.onFetch?.(stream, chunk, n, ms);
      return out;
    } finally {
      Atomics.store(c, LOCK, 0);
      Atomics.notify(c, LOCK, 1);
    }
  }

  /** takes the channel for this thread: the other engine threads wait their turn, and a wait past the deadline is an error for this request only */
  private lock(deadline: number, stream: number, chunk: number): void {
    const c = this.ctrl;
    while (Atomics.compareExchange(c, LOCK, 0, 1) !== 0) {
      const left = deadline - performance.now();
      if (left <= 0)
        throw new ChunkIoError(ERR_BUSY, `the I/O channel is held by another thread (stream ${stream} chunk ${chunk})`);
      Atomics.wait(c, LOCK, 1, Math.min(left, 50));
    }
  }

  /** the engine goes away: the I/O Worker's loop returns */
  close(): void {
    Atomics.store(this.ctrl, CLOSE, 1);
    Atomics.notify(this.ctrl, REQ);
  }
}

/** the length the chunk `chunk` of the stream must have */
export function chunkLength(s: VfsStream, chunk: number): number {
  return Math.min(s.chunkSize, s.logical - chunk * s.chunkSize);
}

/**
 * The I/O Worker's loop. Serves requests until the engine side closes the channel. `store` gives the decoded bytes of a chunk; their length is checked here against the index (a chunk of the wrong size is an error, not a short read).
 * Returns the number of requests it served.
 */
export async function serveChunkIo(
  shared: ChunkIoShared,
  streams: readonly VfsStream[],
  store: ChunkStore,
): Promise<number> {
  const c = new Int32Array(shared.ctrl);
  const data = new Uint8Array(shared.data);
  let served = 0;
  for (;;) {
    let w = Atomics.load(c, REQ);
    while (stateOf(w) !== REQUEST) {
      if (Atomics.load(c, CLOSE) !== 0) return served;
      // the timeout is only a guard: the engine's notify wakes the wait, and a close is seen within a second even if its notify was missed
      Atomics.wait(c, REQ, w, 1000);
      w = Atomics.load(c, REQ);
    }
    if (Atomics.load(c, CLOSE) !== 0) return served;
    const asked = w;
    const seq = w >>> 2;
    const si = Atomics.load(c, STREAM),
      ci = Atomics.load(c, CHUNK);
    let code = 0,
      len = 0;
    const st = streams[si];
    // the fetch is stopped when the engine gives up on this request (REQ no longer holds it): nobody waits for its bytes
    const ac = new AbortController();
    const watch = setInterval(() => {
      if (Atomics.load(c, REQ) !== asked || Atomics.load(c, CLOSE) !== 0) ac.abort();
    }, ABANDON_POLL_MS);
    try {
      if (!st || ci < 0 || ci >= st.chunks.length) code = ERR_REQUEST;
      else {
        try {
          const want = chunkLength(st, ci);
          const bytes = await store.get(st.chunks[ci] as string, st.coding, want, ac.signal);
          if (bytes.length !== want || bytes.length > data.length) code = ERR_LENGTH;
          else {
            data.set(bytes);
            len = bytes.length;
          }
        } catch {
          code = ERR_STORE;
        }
      }
    } finally {
      clearInterval(watch);
    }
    served++;
    if (ac.signal.aborted) continue;
    if (code) Atomics.store(c, CODE, code);
    else Atomics.store(c, LENGTH, len);
    // the reply is published only while the engine still waits for this request: an engine that gave up (timeout) gets no reply for it
    if (Atomics.compareExchange(c, REQ, asked, reqWord(seq, code ? ERROR : REPLY)) === asked) Atomics.notify(c, REQ);
  }
}
