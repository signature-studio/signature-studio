// Issue #1314 (PROVISIONAL): a file of the bundle that the page downloads AFTER the engine has started (manifest.lazy: the plugins' data and the assets that the start-up does not need).
// The bytes are not held in memory: the page verifies them and writes them into the stored copy (OPFS, assetstore.ts) and only then sets the file's state word to READY.
// The engine reads a range of a READY file through the byte server (LazyByteServer, run by the Worker worker-lazy-bytes.ts): the reader writes the request into one shared control block and
// waits (Atomics.wait); the server reads the range from OPFS through a sync access handle (lazy-byte-store.ts) and copies it into one shared scratch buffer; the reader copies it out into its own
// destination. No read runs on the page's main thread. A read of a file that is not READY yet waits for the state word.
// A download that fails sets FAILED: the read then throws, and hostfiles.ts answers the call with EIO, which the engine reports by name.
// A read waits at most `timeoutMs`; after that it fails the same way. Nothing here starts a download: the downloads start when the engine starts (main.ts), not when a file is read.

import type { ByteSource } from './hostfiles.ts';

export const LAZY_WAITING = 0,
  LAZY_READY = 1,
  LAZY_FAILED = 2;

/** what the engine Worker and its threads learn about one lazy file: its name, its path, its size and its slot in the shared state table */
export interface LazyFileMeta {
  name: string;
  path: string;
  size: number;
  slot: number;
}

/** the memory the page and every engine thread share: one state word per lazy file (`states`), and the control block and scratch buffer of the byte server (`ctl`, `scratch`) */
export interface LazyShared {
  states: SharedArrayBuffer;
  ctl: SharedArrayBuffer;
  scratch: SharedArrayBuffer;
}

const CTL_LOCK = 0,
  CTL_REQ = 1,
  CTL_SEQ = 2,
  CTL_SLOT = 3,
  CTL_AT = 4,
  CTL_LEN = 5,
  CTL_RESULT = 6,
  CTL_WORDS = 8;
const REQ_IDLE = 0,
  REQ_ASKED = 1,
  REQ_DONE = 2,
  REQ_FAILED = 3;
// CTL_REQ holds the request's sequence number above its 2-bit state, so an answer names the request it answers. The sequence stays below 2^29: the word is a non-negative int32.
const REQ_STATE_MASK = 3,
  REQ_SEQ_MASK = (1 << 29) - 1;
const reqWord = (seq: number, state: number): number => (seq << 2) | state;
/** the largest piece one request carries (a read longer than this is made of several requests) */
export const LAZY_SCRATCH_BYTES = 256 * 1024;

export function makeLazyShared(count: number): LazyShared {
  return {
    states: new SharedArrayBuffer(Math.max(1, count) * 4),
    ctl: new SharedArrayBuffer(CTL_WORDS * 4),
    scratch: new SharedArrayBuffer(LAZY_SCRATCH_BYTES),
  };
}

export class LazyFileError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'LazyFileError';
  }
}

/** the page's end: sets the state of one lazy file once its bytes are in the stored copy (or the download failed) */
export class LazyFileFeed {
  private readonly states: Int32Array;
  private readonly slot: number;
  constructor(shared: LazyShared, slot: number) {
    this.states = new Int32Array(shared.states);
    this.slot = slot;
  }
  ready(): void {
    Atomics.store(this.states, this.slot, LAZY_READY);
    Atomics.notify(this.states, this.slot);
  }
  fail(): void {
    Atomics.store(this.states, this.slot, LAZY_FAILED);
    Atomics.notify(this.states, this.slot);
  }
}

/** the part of a stored copy the byte server reads: its size and a synchronous read (an OPFS sync access handle has these, lazy-byte-store.ts) */
export interface LazyStoredFile {
  readonly size: number;
  /** copies the bytes [at, at + dst.length) of the file into dst; returns the count (0 at the end of the file) */
  read(dst: Uint8Array, at: number): number;
}

type WaitAsync = { waitAsync(ia: Int32Array, i: number, v: number): { async: boolean; value: unknown } };

/** the byte server's end of the byte channel: answers the reads that the engine threads make, from the stored copies (`open` gives the file of a READY slot, or null) */
export class LazyByteServer {
  private readonly ctl: Int32Array;
  private readonly scratch: Uint8Array;
  private readonly open: (slot: number) => Promise<LazyStoredFile | null>;
  constructor(shared: LazyShared, open: (slot: number) => Promise<LazyStoredFile | null>) {
    this.ctl = new Int32Array(shared.ctl);
    this.scratch = new Uint8Array(shared.scratch);
    this.open = open;
  }
  /** serves requests for the life of the page; each request is answered on its own, in the order the threads ask */
  start(): void {
    void this.loop();
  }
  private async loop(): Promise<void> {
    for (;;) {
      const cur = Atomics.load(this.ctl, CTL_REQ);
      try {
        if ((cur & REQ_STATE_MASK) !== REQ_ASKED) {
          const w = (Atomics as unknown as WaitAsync).waitAsync(this.ctl, CTL_REQ, cur);
          if (w.async) await w.value;
          continue;
        }
        await this.answer(cur);
      } catch {
        // the server failed: the request it holds is failed now (its reader would otherwise wait out the timeout), and the loop pauses before it goes on
        if ((cur & REQ_STATE_MASK) === REQ_ASKED) this.answerWord(cur, REQ_FAILED);
        await new Promise((r) => setTimeout(r, 50));
      }
    }
  }
  private async answer(asked: number): Promise<void> {
    const slot = Atomics.load(this.ctl, CTL_SLOT);
    const at = Atomics.load(this.ctl, CTL_AT);
    const want = Atomics.load(this.ctl, CTL_LEN);
    let got = -1;
    try {
      const f = await this.open(slot);
      if (f) {
        const n = Math.min(want, this.scratch.length, Math.max(0, f.size - at));
        got = n > 0 ? f.read(this.scratch.subarray(0, n), at) : 0;
      }
    } catch {
      got = -1;
    }
    if (got < 0) {
      this.answerWord(asked, REQ_FAILED);
      return;
    }
    Atomics.store(this.ctl, CTL_RESULT, got);
    this.answerWord(asked, REQ_DONE);
  }
  /** publishes the answer only while the word still holds the request `asked`: a reader that gave up (and the next request, with its own sequence number) is not answered with this one */
  private answerWord(asked: number, state: number): void {
    Atomics.compareExchange(this.ctl, CTL_REQ, asked, (asked & ~REQ_STATE_MASK) | state);
    Atomics.notify(this.ctl, CTL_REQ);
  }
}

/** an engine thread's end of the byte channel: one request at a time per process (the control block is locked) */
export class LazyByteClient {
  readonly shared: LazyShared;
  private readonly states: Int32Array;
  private readonly ctl: Int32Array;
  private readonly scratch: Uint8Array;
  constructor(shared: LazyShared) {
    this.shared = shared;
    this.states = new Int32Array(shared.states);
    this.ctl = new Int32Array(shared.ctl);
    this.scratch = new Uint8Array(shared.scratch);
  }
  state(slot: number): number {
    return Atomics.load(this.states, slot);
  }
  waitState(slot: number, ms: number): void {
    Atomics.wait(this.states, slot, LAZY_WAITING, ms);
  }
  /** copies bytes [at, at + dst.length) of the stored copy of a READY slot into dst (at most LAZY_SCRATCH_BYTES); returns the count */
  copy(slot: number, at: number, dst: Uint8Array, timeoutMs: number): number {
    const t0 = performance.now();
    while (Atomics.compareExchange(this.ctl, CTL_LOCK, 0, 1) !== 0) {
      if (performance.now() - t0 > timeoutMs) throw new LazyFileError('the byte channel is busy');
      Atomics.wait(this.ctl, CTL_LOCK, 1, 50);
    }
    try {
      const seq = (Atomics.load(this.ctl, CTL_SEQ) + 1) & REQ_SEQ_MASK;
      Atomics.store(this.ctl, CTL_SEQ, seq);
      Atomics.store(this.ctl, CTL_SLOT, slot);
      Atomics.store(this.ctl, CTL_AT, at);
      Atomics.store(this.ctl, CTL_LEN, dst.length);
      Atomics.store(this.ctl, CTL_REQ, reqWord(seq, REQ_ASKED));
      Atomics.notify(this.ctl, CTL_REQ);
      for (;;) {
        const s = Atomics.load(this.ctl, CTL_REQ);
        if (s === reqWord(seq, REQ_DONE)) break;
        if (s === reqWord(seq, REQ_FAILED)) throw new LazyFileError(`slot ${slot}: its stored copy could not be read`);
        const left = timeoutMs - (performance.now() - t0);
        if (left <= 0) throw new LazyFileError(`slot ${slot}: the read did not answer within ${timeoutMs} ms`);
        Atomics.wait(this.ctl, CTL_REQ, s, Math.min(left, 1000));
      }
      const n = Atomics.load(this.ctl, CTL_RESULT);
      dst.set(this.scratch.subarray(0, n));
      return n;
    } finally {
      Atomics.store(this.ctl, CTL_REQ, REQ_IDLE);
      Atomics.store(this.ctl, CTL_LOCK, 0);
      Atomics.notify(this.ctl, CTL_LOCK, 1);
    }
  }
}

export interface LazyFileSourceOptions {
  /** how long one read may wait for the bytes before it fails (the download is slow, or it has stopped) */
  timeoutMs?: number;
  /** called once when a read encounters an unready slot (before Atomics.wait) so the page can fetch this file immediately on demand */
  onNeed?: (path: string) => void;
  /** called once per read that had to wait: the path and how long it waited (ms) */
  onWait?: (path: string, ms: number) => void;
}

/** the engine's end: a file whose size is known and whose bytes may arrive later (hostfiles.ts addPersistent keeps it open for the whole run) */
export class LazyFileSource implements ByteSource {
  readonly name: string;
  readonly path: string;
  readonly meta: LazyFileMeta;
  private readonly length: number;
  private readonly client: LazyByteClient;
  private readonly timeoutMs: number;
  private readonly onNeed: LazyFileSourceOptions['onNeed'];
  private readonly onWait: LazyFileSourceOptions['onWait'];
  private needSent = false;

  constructor(meta: LazyFileMeta, client: LazyByteClient, opts: LazyFileSourceOptions = {}) {
    this.name = meta.name;
    this.path = meta.path;
    this.meta = meta;
    this.length = meta.size;
    this.client = client;
    this.timeoutMs = opts.timeoutMs ?? 120000;
    this.onNeed = opts.onNeed;
    this.onWait = opts.onWait;
  }

  get size(): number {
    return this.length;
  }

  /** the shared block this file's state and bytes live in (the same for every lazy file of a bundle) */
  get shared(): LazyShared {
    return this.client.shared;
  }

  readInto(dst: Uint8Array, at: number): number {
    const t0 = performance.now();
    const slot = this.meta.slot;
    let waited = false;
    if (this.client.state(slot) === LAZY_WAITING && !this.needSent) {
      this.needSent = true;
      this.onNeed?.(this.path);
    }
    while (this.client.state(slot) === LAZY_WAITING) {
      waited = true;
      const left = this.timeoutMs - (performance.now() - t0);
      if (left <= 0) throw new LazyFileError(`${this.path}: its bytes did not arrive within ${this.timeoutMs} ms`);
      try {
        this.client.waitState(slot, Math.min(left, 1000));
      } catch (e) {
        throw new LazyFileError(`${this.path}: wait failed (${String((e as Error)?.message ?? e)})`);
      }
    }
    if (waited) this.onWait?.(this.path, performance.now() - t0);
    if (this.client.state(slot) !== LAZY_READY) throw new LazyFileError(`${this.path}: the download failed`);
    if (at < 0 || at >= this.length || dst.length === 0) return 0;
    const total = Math.min(dst.length, this.length - at);
    let done = 0;
    while (done < total) {
      const piece = dst.subarray(done, done + Math.min(total - done, LAZY_SCRATCH_BYTES));
      const n = this.client.copy(slot, at + done, piece, this.timeoutMs);
      // the size was checked when the copy was stored, so a short answer is an I/O error (hostfiles answers it with EIO), not the end of the file
      if (n <= 0) throw new LazyFileError(`${this.path}: the stored copy gave no bytes at ${at + done}`);
      done += n;
    }
    return done;
  }
}
