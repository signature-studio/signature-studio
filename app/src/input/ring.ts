// Decision 0223 (desk1): the raw input events from the page to the engine Worker through a SharedArrayBuffer ring, instead of a postMessage per event. One producer (the page's main thread), one consumer
// (the Worker). The Worker reads the ring at every idle of the engine: while it is idle it waits on `head` (Atomics.waitAsync, no message), and the page's write of a record is one Atomics.notify on `head`
// (no message either, so a record costs the page no postMessage and the Worker no message task). The wait compares `head` with the value it read when it found the ring empty, so a record written in between is
// never missed (waitAsync returns at once when the value differs), and the producer's store of `head` comes before its notify (Atomics are sequentially consistent).
import {
  IN,
  type DetachedRaw,
  type DisplayRaw,
  type KeyRaw,
  type MouseRaw,
  type RawInput,
  type SyscmdRaw,
  type TextOp,
  type TextRaw,
} from './events.ts';

export const RING_CAPACITY = 1024;
const HEAD = 0,
  TAIL = 1,
  MSG_DONE = 2, // the inputs the page sent by message that the Worker has handled (RingWriter.push)
  FULL = 3;
const HEADER_WORDS = 16; // 64 bytes: the records start 8-byte aligned
const REC_WORDS = 8; // seq, type, kind, a, b, c (word 5), tPage as a Float64 (words 6 and 7)
export const RING_BYTES = (HEADER_WORDS + RING_CAPACITY * REC_WORDS) * 4;

const T_MOUSE = 1,
  T_KEY = 2,
  T_DISPLAY = 3,
  T_SYSCMD = 4,
  T_DETACHED = 5,
  T_TEXT = 6;

export const newRingBuffer = (): SharedArrayBuffer => new SharedArrayBuffer(RING_BYTES);

type WaitAsync = (
  ia: Int32Array,
  i: number,
  v: number,
  t?: number,
) => { async: false; value: 'not-equal' | 'timed-out' } | { async: true; value: Promise<'ok' | 'timed-out'> };

export interface RingRecord {
  seq: number;
  tPage: number;
  ev: RawInput;
}

export class RingWriter {
  private readonly i32: Int32Array;
  private readonly f64: Float64Array;
  /** the inputs the page sent by message because push refused them (noteMessage) */
  private messagesSent = 0;
  constructor(sab: SharedArrayBuffer) {
    this.i32 = new Int32Array(sab);
    this.f64 = new Float64Array(sab);
  }

  /**
   * false: the ring does not take the event now (the caller sends it by message, then calls noteMessage). That is when the ring is full, and also while an input sent by message is not
   * handled yet: a record written then would overtake that message in the Worker (#2040), so the page's order is kept by sending the events by message until the Worker has handled them all.
   */
  push(seq: number, tPage: number, ev: RawInput): boolean {
    if (Atomics.load(this.i32, MSG_DONE) !== this.messagesSent) return false;
    const head = Atomics.load(this.i32, HEAD),
      tail = Atomics.load(this.i32, TAIL);
    if (head - tail >= RING_CAPACITY) {
      Atomics.add(this.i32, FULL, 1);
      return false;
    }
    const r = HEADER_WORDS + (head % RING_CAPACITY) * REC_WORDS;
    this.i32[r] = seq;
    if (ev.k === 'mouse') {
      this.i32[r + 1] = T_MOUSE;
      this.i32[r + 2] = ev.kind;
      this.i32[r + 3] = ev.x;
      this.i32[r + 4] = ev.y;
      this.i32[r + 5] = ev.data;
    } else if (ev.k === 'display') {
      this.i32[r + 1] = T_DISPLAY;
      this.i32[r + 2] = ev.kind;
      this.i32[r + 3] = ev.width;
      this.i32[r + 4] = ev.height;
      this.i32[r + 5] = 0;
    } else if (ev.k === 'syscmd') {
      this.i32[r + 1] = T_SYSCMD;
      this.i32[r + 2] = ev.kind;
      this.i32[r + 3] = ev.lid;
      this.i32[r + 4] = ev.cmd;
      this.i32[r + 5] = 0;
    } else if (ev.k === 'text') {
      this.i32[r + 1] = T_TEXT;
      this.i32[r + 2] = ev.op;
      this.i32[r + 3] = ev.unit;
      this.i32[r + 4] = ev.first ? 1 : 0;
      this.i32[r + 5] = 0;
    } else {
      this.i32[r + 1] = ev.k === 'detached' ? T_DETACHED | (ev.kind << 8) : T_KEY;
      this.i32[r + 2] = ev.k === 'detached' ? ev.hwnd : ev.kind;
      this.i32[r + 3] = ev.k === 'detached' ? ev.a : ev.vk;
      this.i32[r + 4] = ev.k === 'detached' ? ev.b : ev.scan;
      this.i32[r + 5] = ev.k === 'detached' ? ev.c : ev.ext;
    }
    this.f64[(r + 6) >> 1] = tPage;
    Atomics.store(this.i32, HEAD, head + 1);
    return true;
  }

  /** an event push refused was sent by message: the ring takes no record until the Worker has handled it */
  noteMessage(): void {
    this.messagesSent++;
  }

  /** wakes the Worker if it waits for a record (waitForWrite); the number of waiters woken */
  notify(): number {
    return Atomics.notify(this.i32, HEAD);
  }
  get fullCount(): number {
    return Atomics.load(this.i32, FULL);
  }
}

export class RingReader {
  private readonly i32: Int32Array;
  private readonly f64: Float64Array;
  constructor(sab: SharedArrayBuffer) {
    this.i32 = new Int32Array(sab);
    this.f64 = new Float64Array(sab);
  }

  get pending(): number {
    return Atomics.load(this.i32, HEAD) - Atomics.load(this.i32, TAIL);
  }

  /** an input the page sent by message has been handled: the page takes records into the ring again once all of them are (RingWriter.push) */
  messageHandled(): void {
    Atomics.add(this.i32, MSG_DONE, 1);
  }

  /** resolves 'ok' when a record is waiting or the page writes one (RingWriter.notify); 'not-equal' when the head moved before the wait began (the caller reads the ring again) */
  waitForWrite(): Promise<'ok' | 'not-equal'> {
    const head = Atomics.load(this.i32, HEAD);
    if (head !== Atomics.load(this.i32, TAIL)) return Promise.resolve('ok');
    const w = (Atomics as unknown as { waitAsync: WaitAsync }).waitAsync(this.i32, HEAD, head);
    return w.async ? w.value.then((v) => (v === 'ok' ? 'ok' : 'not-equal')) : Promise.resolve('not-equal');
  }

  /** hands every waiting record to `fn` in order; the count */
  drain(fn: (r: RingRecord) => void): number {
    return this.drainN(Infinity, fn);
  }

  /** decision 0280: hands at most `max` waiting records to `fn` in order; the count. `fn` may return false to refuse a record: it stays in the ring (with every record behind it) for the idle path, and the loop ends */
  drainN(max: number, fn: (r: RingRecord) => unknown): number {
    let n = 0;
    for (;;) {
      if (n >= max) return n;
      const head = Atomics.load(this.i32, HEAD),
        tail = Atomics.load(this.i32, TAIL);
      if (tail === head) return n;
      const r = HEADER_WORDS + (tail % RING_CAPACITY) * REC_WORDS;
      const t = this.i32[r + 1];
      const ev: RawInput =
        t === T_MOUSE
          ? {
              k: 'mouse',
              kind: this.i32[r + 2] as MouseRaw['kind'],
              x: this.i32[r + 3] as number,
              y: this.i32[r + 4] as number,
              data: this.i32[r + 5] as number,
            }
          : t === T_DISPLAY
            ? {
                k: 'display',
                kind: this.i32[r + 2] as DisplayRaw['kind'],
                width: this.i32[r + 3] as number,
                height: this.i32[r + 4] as number,
              }
            : t === T_SYSCMD
              ? {
                  k: 'syscmd',
                  kind: this.i32[r + 2] as SyscmdRaw['kind'],
                  lid: this.i32[r + 3] as number,
                  cmd: this.i32[r + 4] as number,
                }
              : t === T_TEXT
                ? {
                    k: 'text',
                    kind: IN.TEXT,
                    op: this.i32[r + 2] as TextOp,
                    unit: this.i32[r + 3] as number,
                    first: this.i32[r + 4] !== 0,
                  }
                : (t! & 255) === T_DETACHED
                  ? {
                      k: 'detached',
                      kind: t! >>> 8,
                      hwnd: this.i32[r + 2]! >>> 0,
                      a: this.i32[r + 3]!,
                      b: this.i32[r + 4]!,
                      c: this.i32[r + 5]!,
                    }
                  : {
                      k: 'key',
                      kind: this.i32[r + 2] as KeyRaw['kind'],
                      vk: this.i32[r + 3] as number,
                      scan: this.i32[r + 4] as number,
                      ext: this.i32[r + 5] as number,
                    };
      const rec: RingRecord = { seq: this.i32[r] as number, tPage: this.f64[(r + 6) >> 1] as number, ev };
      if (fn(rec) === false) return n;
      Atomics.store(this.i32, TAIL, tail + 1);
      n++;
    }
  }
}

/** decision 0280: the kinds of input that the runtime queues at a scheduler point, with the same functions the exports use (ss_g3_mouse / ss_g3_key / ss_g3_display). Any other kind (the task bar's syscmd, decision 0272, or a later one) is not taken there: it stays in the ring, with the records behind it, for the IdleDriver at the engine's next idle. */
export const takenAtSchedulerPoint = (ev: RawInput): ev is MouseRaw | KeyRaw | DisplayRaw | DetachedRaw | TextRaw =>
  ev.k !== 'syscmd';

export { IN };
