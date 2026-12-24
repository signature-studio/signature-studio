// Issue #1314 (PROVISIONAL): a file of the bundle that the page downloads AFTER the engine has started (manifest.lazy: the plugins' data and the assets that the start-up does not need).
// The bytes are not held in memory: the page verifies them and writes them into the stored copy (OPFS, assetstore.ts) and only then sets the file's state word to READY.
// The engine reads a range of a READY file through the byte server (LazyByteServer, run by the Worker worker-lazy-bytes.ts): the reader writes the request into one shared control block and
// waits (Atomics.wait); the server reads the range from OPFS through a sync access handle (lazy-byte-store.ts) and copies it into one shared scratch buffer; the reader copies it out into its own
// destination. No read runs on the page's main thread. A read of a file that is not READY yet waits for the state word.
// A download that fails sets FAILED (with its reason, LazyFail): the read then throws naming the reason, and hostfiles.ts answers the call with EIO, which the engine reports by name.
// A read that finds a FAILED file asks for its download once more (a bounded number of times, Issue #2160), so a download that a background pass lost is not final.
// A file whose stored copy cannot be written (the storage quota is full) is answered from its verified bytes in memory instead (the byte server holds them, Issue #2160).
// A read waits at most `timeoutMs`; after that it fails the same way. Nothing here starts a download: the downloads start when the engine starts (main.ts), not when a file is read.

import type { ByteSource } from './hostfiles.ts';

export const LAZY_WAITING = 0,
  LAZY_READY = 1,
  LAZY_FAILED = 2;
// a state word holds the state in its low 2 bits; a failure keeps its reason above them: the code (3 bits, FAIL_CODES) and the HTTP status (10 bits), so the engine can say why
const STATE_MASK = 3,
  FAIL_CODE_SHIFT = 2,
  FAIL_STATUS_SHIFT = 5,
  FAIL_STATUS_MASK = 0x3ff;
export type LazyFailCode = 'quota' | 'http' | 'verify' | 'network' | 'store' | 'busy' | 'other';
const FAIL_CODES: readonly LazyFailCode[] = ['other', 'quota', 'http', 'verify', 'network', 'store', 'busy'];
/** why a lazy download failed: the code, and for an HTTP error its status (0 otherwise) */
export interface LazyFail {
  code: LazyFailCode;
  status?: number;
}
/** the state (LAZY_WAITING, LAZY_READY or LAZY_FAILED) of a state word */
export const lazyStateOf = (word: number): number => word & STATE_MASK;
/** the reason as the engine's error says it */
export function lazyFailText(f: LazyFail): string {
  switch (f.code) {
    case 'quota':
      return 'the browser storage quota is full';
    case 'http':
      return f.status ? `HTTP ${f.status}` : 'an HTTP error';
    case 'verify':
      return 'the bytes do not match the manifest (size or SHA-256)';
    case 'network':
      return 'the transfer broke or the server did not answer';
    case 'store':
      return 'the stored copy could not be written';
    case 'busy':
      return 'another page is still writing the stored copy';
    default:
      return 'unknown error';
  }
}

/** what the engine Worker and its threads learn about one lazy file: its name, its path, its size and its slot in the shared state table */
export interface LazyFileMeta {
  name: string;
  path: string;
  size: number;
  slot: number;
}

/** the memory the page and every engine thread share: one state word per lazy file (`states`), and the control block of the byte server, which also holds the last read of any thread (`ctl`), and its scratch buffer (`scratch`) */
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
// the last read of a lazy file on any thread (LazyByteClient.noteRead): one 64-bit word after the control words, so the slot and the wait are always written and read together
const CTL_LAST = CTL_WORDS * 4,
  CTL_BYTES = CTL_LAST + 8;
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

/** a FAILED slot is set WAITING again, so its download is asked for once more (Issue #2160); a slot in any other state is kept */
export function rearmLazySlot(states: Int32Array, slot: number): void {
  const w = Atomics.load(states, slot);
  if (lazyStateOf(w) === LAZY_FAILED) Atomics.compareExchange(states, slot, w, LAZY_WAITING);
}

export function makeLazyShared(count: number): LazyShared {
  return {
    states: new SharedArrayBuffer(Math.max(1, count) * 4),
    ctl: new SharedArrayBuffer(CTL_BYTES),
    scratch: new SharedArrayBuffer(LAZY_SCRATCH_BYTES),
  };
}

export class LazyFileError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'LazyFileError';
  }
}

/** a read of a lazy file whose download failed (its state is FAILED once its asks are used up): the file is missing for the engine */
export class LazyDownloadError extends LazyFileError {}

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
  fail(f: LazyFail = { code: 'other' }): void {
    const word =
      LAZY_FAILED |
      (FAIL_CODES.indexOf(f.code) << FAIL_CODE_SHIFT) |
      (((f.status ?? 0) & FAIL_STATUS_MASK) << FAIL_STATUS_SHIFT);
    Atomics.store(this.states, this.slot, word);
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
  private readonly last: BigUint64Array;
  private readonly scratch: Uint8Array;
  constructor(shared: LazyShared) {
    this.shared = shared;
    this.states = new Int32Array(shared.states);
    this.ctl = new Int32Array(shared.ctl);
    this.last = new BigUint64Array(shared.ctl, CTL_LAST, 1);
    this.scratch = new Uint8Array(shared.scratch);
  }
  /** notes the read of `slot` that has waited `waitMs` for its bytes as the last read of any thread that shares the block (the stop note reads it, lastRead); the wait is in whole ms */
  noteRead(slot: number, waitMs: number): void {
    const ms = BigInt(Math.min(0xffffffff, Math.max(0, Math.round(waitMs))));
    Atomics.store(this.last, 0, (ms << 32n) | BigInt(slot + 1));
  }
  /** the last read of a lazy file by any thread that shares the block: its slot and how long it waited (ms), or null when there was none */
  lastRead(): LazyLastRead | null {
    const v = Atomics.load(this.last, 0);
    const slot1 = Number(v & 0xffffffffn);
    return slot1 === 0 ? null : { slot: slot1 - 1, waitMs: Number(v >> 32n) };
  }
  state(slot: number): number {
    return lazyStateOf(Atomics.load(this.states, slot));
  }
  /** why the download of a FAILED slot failed */
  failure(slot: number): LazyFail {
    const w = Atomics.load(this.states, slot);
    return {
      code: FAIL_CODES[(w >> FAIL_CODE_SHIFT) & 7] ?? 'other',
      status: (w >> FAIL_STATUS_SHIFT) & FAIL_STATUS_MASK,
    };
  }
  rearm(slot: number): void {
    rearmLazySlot(this.states, slot);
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

/** the most times one file's source asks the page for the file: the first ask, and the asks again for a download that failed (Issue #2160) */
export const LAZY_ASKS = 3;

export interface LazyFileSourceOptions {
  /** how long one read may wait for the bytes before it fails (the download is slow, or it has stopped) */
  timeoutMs?: number;
  /** called once when a read encounters an unready slot (before Atomics.wait) so the page can fetch this file immediately on demand */
  onNeed?: (path: string) => void;
  /** called once per read that had to wait: the path and how long it waited (ms) */
  onWait?: (path: string, ms: number) => void;
}

/** the last read of a lazy file (LazyByteClient.lastRead, the stop note reads it: stop-note.ts): its slot, and how long it waited for its bytes (ms) */
export interface LazyLastRead {
  slot: number;
  waitMs: number;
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
  private asks = 0;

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
    // the read is the last one of every thread that shares the block (noteRead), from its start, and its wait is kept as it grows, also when the read fails
    const noteWait = (): number => {
      const ms = performance.now() - t0;
      this.client.noteRead(slot, ms);
      return ms;
    };
    noteWait();
    let waited = false;
    // a download that failed (in the background, or on demand) is asked for again, while the page can be asked and the asks are not used up (Issue #2160)
    if (this.client.state(slot) === LAZY_FAILED && this.onNeed && this.asks < LAZY_ASKS) {
      this.client.rearm(slot);
      this.needSent = false;
    }
    if (this.client.state(slot) === LAZY_WAITING && !this.needSent) {
      this.needSent = true;
      this.asks++;
      this.onNeed?.(this.path);
    }
    while (this.client.state(slot) === LAZY_WAITING) {
      waited = true;
      const elapsed = noteWait();
      const left = this.timeoutMs - elapsed;
      if (left <= 0) throw new LazyFileError(`${this.path}: its bytes did not arrive within ${this.timeoutMs} ms`);
      try {
        this.client.waitState(slot, Math.min(left, 1000));
      } catch (e) {
        noteWait();
        throw new LazyFileError(`${this.path}: wait failed (${String((e as Error)?.message ?? e)})`);
      }
    }
    if (waited) {
      // noted whether or not there is an onWait: the arguments of an optional call are not evaluated without one
      const elapsed = noteWait();
      this.onWait?.(this.path, elapsed);
    }
    if (this.client.state(slot) !== LAZY_READY)
      throw new LazyDownloadError(`${this.path}: the download failed (${lazyFailText(this.client.failure(slot))})`);
    if (at < 0 || at >= this.length || dst.length === 0) return 0;
    const total = Math.min(dst.length, this.length - at);
    let done = 0;
    while (done < total) {
      const piece = dst.subarray(done, done + Math.min(total - done, LAZY_SCRATCH_BYTES));
      let n: number;
      try {
        n = this.client.copy(slot, at + done, piece, this.timeoutMs);
      } catch (e) {
        // a byte channel that does not answer is a wait too: the stop note must not say 0 ms for it
        noteWait();
        throw e;
      }
      // the size was checked when the copy was stored, so a short answer is an I/O error (hostfiles answers it with EIO), not the end of the file
      if (n <= 0) throw new LazyFileError(`${this.path}: the stored copy gave no bytes at ${at + done}`);
      done += n;
    }
    return done;
  }
}
