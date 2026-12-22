// The stand-in consumer of the audio ring for the time the AudioWorklet does not run (decision 0211).
// With the audio output on by default the engine always has an external consumer: its DirectSound play cursor is the worklet's read position RD (decision 0139). A browser keeps an AudioContext suspended until the page has had
// a gesture (and for ever when it blocks audio, or has no output device); then RD stands still, the guest's play cursor stands still, and the song does not advance (measured, decision 0211: transport started, song position
// frozen, "the virtual clock fell behind" warnings). This moves RD with the page's clock instead, at the ring's rate, while the engine says the device is PLAYING and the worklet is not processing; nothing is heard then
// (the engine's frames are overwritten in the ring) but the transport runs as it did before the audio output was on by default. As soon as the worklet processes quanta again it owns RD and this does nothing.
// It writes RD (the worklet's own word) and, for the quanta it moves past, the worklet's quantum and underrun counters (StandInCounters): without a gesture the browser keeps the context suspended, the worklet never runs, and these counters would stay 0 whatever the engine supplies.
// It reads the worklet's quantum counter (less the quanta it counted itself) and the device state; it never touches the data, only the hole flags of the frames it moves past.
import { DATA_OFFSET, QUANTUM, W } from './ring-layout.ts';

const STATE_PLAYING = 2;
/** how long the worklet's quantum counter must stand still before this sink moves RD (S-aud3-grace): the audio thread can hiccup for tens of ms under load without being gone, and two writers moving RD would skip audio */
export const GRACE_MS = 100;

/** the quantum and underrun counters of ss-out.worklet.js, written for the quanta the stand-in moves past: a quantum starts on a multiple of QUANTUM and is an underrun when fewer than QUANTUM frames had been published at its start, or when one of the frames it plays is a hole (decision 0175, S-ur-hole). The same words and the same counting, so the page reads one set of numbers whichever consumer ran. */
export class StandInCounters {
  private readonly h: Int32Array;
  /** the quanta counted here; they are in Q_TOTAL too, so the worklet's own count is Q_TOTAL less these */
  private counted = 0;

  constructor(h: Int32Array) {
    this.h = h;
  }

  /** the quanta the worklet has taken (Q_TOTAL without the quanta counted here) */
  worklet(): number {
    return (Atomics.load(this.h, W.Q_TOTAL) - this.counted) | 0;
  }

  /** the quanta whose start lies in the frames [from, from + n) (from: the read cursor, modulo 2^32). A step that passes many quanta at once (a stalled page) is counted against the ring as it is at this tick: the stand-in cannot tell a stall from an engine that did not supply. */
  span(from: number, n: number): void {
    const h = this.h;
    const wr = Atomics.load(h, W.WR) >>> 0;
    const cap = Atomics.load(h, W.CAP);
    const hole = cap > 0 ? new Uint8Array(h.buffer, h.byteOffset + DATA_OFFSET + cap * 2 * 4, cap) : null;
    for (let b = Math.ceil(from / QUANTUM) * QUANTUM; b < from + n; b += QUANTUM) {
      const have = Math.min(QUANTUM, Math.max(0, (wr - b) | 0));
      let holes = 0;
      for (let k = 0; k < have && hole !== null; k++) if (hole[(b + k) & (cap - 1)] !== 0) holes++;
      this.quantum(QUANTUM - have + holes);
    }
  }

  /** one quantum of the playing state, with the `missing` frames it lacked (0: complete) */
  quantum(missing: number): void {
    const h = this.h;
    this.counted++;
    Atomics.add(h, W.Q_TOTAL, 1);
    const qp = Atomics.add(h, W.Q_PLAYING, 1) + 1;
    if (missing === 0) {
      Atomics.store(h, W.UR_CURRUN, 0);
      Atomics.store(h, W.WARM, 1);
      return;
    }
    Atomics.add(h, W.UR_QUANTA, 1);
    Atomics.add(h, W.UR_FRAMES, missing);
    const run = Atomics.add(h, W.UR_CURRUN, 1) + 1;
    if (run === 1) Atomics.add(h, W.UR_RUNS, 1);
    if (run > Atomics.load(h, W.UR_MAXRUN)) Atomics.store(h, W.UR_MAXRUN, run);
    if (Atomics.load(h, W.WARM) !== 1) {
      Atomics.add(h, W.UR_STARTUP, 1);
      return;
    }
    Atomics.add(h, W.UR_STEADY, 1);
    if (run === 1) Atomics.add(h, W.UR_STEADY_RUNS, 1);
    if (run > Atomics.load(h, W.UR_STEADY_MAXRUN)) Atomics.store(h, W.UR_STEADY_MAXRUN, run);
    if (Atomics.load(h, W.UR_FIRST_AFTER_WARM) === 0) Atomics.store(h, W.UR_FIRST_AFTER_WARM, qp);
  }
}

export class SoftSink {
  /** frames RD was moved by this sink, and how many ticks moved it (for the beacon: 0 when the worklet did all the work) */
  frames = 0;
  ticksMoved = 0;
  private lastQ = -1;
  private baseAt = 0;
  private carry = 0;
  private engaged = false;
  private readonly header: Int32Array;
  private readonly rate: () => number;
  private readonly isWorkletRunning: () => boolean;
  private readonly counters: StandInCounters;

  constructor(header: Int32Array, rate: () => number, isWorkletRunning: () => boolean = () => false) {
    this.header = header;
    this.rate = rate;
    this.isWorkletRunning = isWorkletRunning;
    this.counters = new StandInCounters(header);
  }

  /** one tick at page time `now` (ms); returns the frames RD was moved by */
  tick(now: number): number {
    const h = this.header;
    const q = this.counters.worklet();
    if (this.isWorkletRunning() || q !== this.lastQ) {
      this.lastQ = q;
      this.baseAt = now;
      this.carry = 0;
      this.engaged = false;
      Atomics.compareExchange(h, W.RD_OWNER, 2, 0);
      return 0;
    }
    if (Atomics.load(h, W.STATE) !== STATE_PLAYING) {
      this.baseAt = now;
      this.carry = 0;
      this.engaged = false;
      Atomics.compareExchange(h, W.RD_OWNER, 2, 0);
      return 0;
    }
    if (!this.engaged && now - this.baseAt < GRACE_MS) return 0;
    // Atomically claim RD ownership and re-verify the worklet's quanta did not advance concurrently so SoftSink never races FleOut on W.RD.
    Atomics.store(h, W.RD_OWNER, 2);
    if (this.counters.worklet() !== q || Atomics.load(h, W.RD_OWNER) !== 2) {
      this.lastQ = this.counters.worklet();
      this.baseAt = now;
      this.carry = 0;
      this.engaged = false;
      return 0;
    }
    this.engaged = true;
    const dt = now - this.baseAt;
    this.baseAt = now;
    if (!(dt > 0)) return 0;
    const exact = (dt * this.rate()) / 1000 + this.carry;
    const n = Math.floor(exact);
    this.carry = exact - n;
    if (n > 0) {
      this.counters.span(Atomics.load(h, W.RD) >>> 0, n);
      Atomics.add(h, W.RD, n);
      this.frames += n;
      this.ticksMoved++;
    }
    return n;
  }
}
