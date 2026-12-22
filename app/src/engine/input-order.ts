// The order of the page's input between the input ring and the engine (decisions 0141, 0223, 0280). The ring holds the records in the order the page wrote them, and the IdleDriver's queue (what the Worker
// took from the ring and has not given the engine) is always older than the ring. While the engine runs, its scheduler points take the records (takeAtPoll: the runtime queues them itself, but not while
// the driver's queue holds input); at the engine's idle the Worker takes the rest (giveToDriver, takeAtIdle) and hands it to the IdleDriver as one batch. Each function keeps the order of the records it takes, and a pointer move
// that waits for the next input of its target is held in a MoveMerger, which is the oldest thing taken and goes first. An input the page sends before the driver exists waits in EarlyInputs, in the same order.
// No DOM, no wasm: the functions take the ring and a sink (test/unit/worker-input.test.ts).
import {
  isPointerMove,
  isRelativeMove,
  sameMoveTarget,
  sumRelativeMoves,
  type DetachedRaw,
  type MouseRaw,
  type RawInput,
} from '../input/events.ts';
import { takenAtSchedulerPoint, type RingRecord } from '../input/ring.ts';
import type { IdleDriver, Injected } from './idle-driver.ts';

/** one page sequence number and the event time the page gave it */
export type StagedSeq = { seq: number; tPage: number };
/** an input as the engine takes it: `seqs` are the page's sequence numbers it answers (more than one when moves were merged); the last one is the input's own */
export interface Taken {
  ev: RawInput;
  seqs: StagedSeq[];
}
/** the part of RingReader that the takes need */
export interface RingSource {
  readonly pending: number;
  drain(fn: (r: RingRecord) => void): number;
  drainN(max: number, fn: (r: RingRecord) => unknown): number;
}

/** S-move-merge: the page's pointer moves of one target are merged while they come one after another; the merged move waits here until an input of another kind or target comes, or it is due */
export class MoveMerger {
  private held: { ev: MouseRaw | DetachedRaw; seqs: StagedSeq[] } | null = null;

  /** a move is held (not yet handed on) */
  get waiting(): boolean {
    return this.held !== null;
  }

  /** how many inputs `offer(r)` hands on at most (for the room the caller needs before it takes the record) */
  slotsFor(ev: RawInput): number {
    if (isRelativeMove(ev)) return this.held !== null && !isRelativeMove(this.held.ev) ? 1 : 0;
    if (isPointerMove(ev)) return this.held !== null && !sameMoveTarget(this.held.ev, ev) ? 1 : 0;
    return this.held !== null ? 2 : 1;
  }

  /** takes the next record of the ring: a move of the held target merges into it; any other input first hands the held move on, then goes itself */
  offer(r: RingRecord, emit: (t: Taken) => void): void {
    const ev = r.ev,
      s = { seq: r.seq, tPage: r.tPage };
    if (isRelativeMove(ev)) {
      if (this.held !== null && isRelativeMove(this.held.ev)) {
        this.held.ev = sumRelativeMoves(this.held.ev, ev);
        this.held.seqs.push(s);
        return;
      }
      this.flush(emit);
      this.held = { ev, seqs: [s] };
      return;
    }
    if (isPointerMove(ev)) {
      if (this.held !== null && !sameMoveTarget(this.held.ev, ev)) this.flush(emit);
      if (this.held === null) this.held = { ev, seqs: [s] };
      else {
        this.held.ev = ev;
        this.held.seqs.push(s);
      }
      return;
    }
    this.flush(emit);
    emit({ ev, seqs: [s] });
  }

  /** hands the held move on, if there is one */
  flush(emit: (t: Taken) => void): void {
    const h = this.held;
    if (h === null) return;
    this.held = null;
    emit({ ev: h.ev, seqs: h.seqs });
  }
}

/** whether a scheduler point takes anything at all: not while the driver has queued input (it is older than the ring's records, so the engine gets it first, at its idle) */
export const mayTakeAtPoll = (queued: number, ringPending: number, merger: MoveMerger): boolean =>
  queued === 0 && (ringPending > 0 || merger.waiting);

/**
 * The records the engine takes at one of its scheduler points: in order, while `staged()` (the inputs handed on so far) plus what the next record needs stays within `max`.
 * A record the runtime does not queue (a task bar's syscmd) stops the take: it waits in the ring, with everything behind it, for the engine's idle. True when a record was taken.
 */
export function takeAtPoll(
  ring: RingSource,
  merger: MoveMerger,
  max: number,
  staged: () => number,
  emit: (t: Taken) => void,
): boolean {
  let taken = false;
  ring.drainN(Infinity, (r) => {
    if (!takenAtSchedulerPoint(r.ev)) return false;
    if (staged() + merger.slotsFor(r.ev) > max) return false;
    taken = true;
    merger.offer(r, emit);
    return true;
  });
  return taken;
}

/** the records the engine has not taken, at its idle: all of them below the number `below` (all when it is Infinity), in order, with the held move (the oldest) first. The count */
export function takeAtIdle(ring: RingSource, merger: MoveMerger, emit: (t: Taken) => void, below = Infinity): number {
  const n = ring.drainN(Infinity, (r) => {
    if (r.seq >= below) return false;
    merger.offer(r, emit);
    return true;
  });
  merger.flush(emit);
  return n;
}

/** the part of IdleDriver that the Worker gives the records to */
export type DriverSink = Pick<IdleDriver, 'submit' | 'submitBatch' | 'noteMerged'>;

/**
 * The records the ring holds below the number `below` (all of them when it is Infinity), given to the driver's queue in order (the Worker's drainRing: at the engine's idle, and before an input the
 * Worker queues itself). A move merged into the held one keeps its number in `merged` (answered with the move). The count.
 */
export function giveToDriver(
  ring: RingSource,
  merger: MoveMerger,
  merged: MergedMoves,
  d: DriverSink,
  below = Infinity,
): number {
  const items: { ev: RawInput; seq: number; tPage: number }[] = [];
  const n = takeAtIdle(
    ring,
    merger,
    (t) => {
      const last = t.seqs[t.seqs.length - 1]!;
      merged.set(last.seq, t.seqs.slice(0, -1));
      d.noteMerged(t.seqs.length - 1);
      items.push({ ev: t.ev, seq: last.seq, tPage: last.tPage });
    },
    below,
  );
  d.submitBatch(items);
  return n;
}

/**
 * An input the Worker queues itself: a message the page sent because the ring refused the event (its number is `seq`), or the exit request. The ring's records the page wrote before it come first, those
 * below `below` (a message: `seq`; the exit request, the page's last event: Infinity). The page writes no record after a message until it is handled (RingWriter.push), so the ring holds none newer.
 * The driver's queue is then older than the ring at every point: the scheduler points wait for it, and the idle gives it in order.
 */
export function submitAfterRing(
  ring: RingSource,
  merger: MoveMerger,
  merged: MergedMoves,
  d: DriverSink,
  ev: RawInput,
  seq: number,
  tPage: number,
  below: number,
): ReturnType<IdleDriver['submit']> {
  giveToDriver(ring, merger, merged, d, below);
  return d.submit(ev, seq, tPage);
}

/** an input held by EarlyInputs: the page's sequence number, the event time and the event */
export interface HeldInput {
  ev: RawInput;
  seq: number;
  tPage: number;
}

/**
 * The page's inputs that came before the engine's driver exists. The driver is made with the engine's input exports, which exist once the engine's wasm is instantiated (run()), so a message
 * of the start-up has nowhere to go yet. They are kept here in the order the page sent them, and the Worker gives them to the driver when it makes it (ensureDriver), ahead of the ring's records
 * behind them. As in the driver's queue, a move of the same target as the last one replaces it (reported as merged), and at most `max` are kept: the rest is reported dropped.
 */
export class EarlyInputs {
  private readonly list: HeldInput[] = [];
  private readonly dropped: (seq: number, reason: string) => void;
  private readonly max: number;

  constructor(dropped: (seq: number, reason: string) => void, max = 256) {
    this.dropped = dropped;
    this.max = max;
  }

  hold(ev: RawInput, seq: number, tPage: number): void {
    const last = this.list[this.list.length - 1];
    if (last && sameMoveTarget(last.ev, ev)) {
      this.dropped(last.seq, 'merged into a later move');
      this.list[this.list.length - 1] = { ev, seq, tPage };
    } else if (this.list.length >= this.max) {
      this.dropped(seq, `the input queue is full (${this.max})`);
    } else this.list.push({ ev, seq, tPage });
  }

  /** the held inputs, in the order the page sent them; the list is emptied */
  take(): HeldInput[] {
    return this.list.splice(0);
  }
}

/** the inputs the runtime took inline at a scheduler point, as the engine accepted them: a move merged from several page records answers with each of its numbers */
export const injectionsOf = (t: Taken, tInject: number): Injected[] =>
  t.seqs.map((s) => ({ seq: s.seq, tPage: s.tPage, tInject, ev: t.ev }));

/** the inline side of the driver (IdleDriver) */
export type InlineSide = Pick<IdleDriver, 'awaitingCount' | 'injectedInline' | 'takeAwaiting'>;

/**
 * The Worker's books of the inputs the runtime took inline (decision 0280). `since` is the instant (performance.now) at which the first of them started waiting for its answer, 0
 * when none waits: an answer is given within INLINE_GIVEUP_MS of it. `settledCount` is how many of those waiting the guest has taken out of its queue (ss_input_settled). The inputs the
 * driver applied at an idle are not here: the idle that follows answers them, and they do not stop or answer the inline ones.
 */
export class InlineAnswers {
  private start = 0;
  private settled = 0;

  get since(): number {
    return this.start;
  }
  get settledCount(): number {
    return this.settled;
  }

  /** inputs the runtime took inline are injected: they wait for their answer, and the clock starts with the first of them */
  inject(d: InlineSide, done: Injected[], now: number): void {
    if (d.awaitingCount === 0) this.start = now;
    d.injectedInline(done);
  }

  /** a scheduler point saw the guest's queue (`settledNow`): the inputs waiting are settled then */
  noteSettled(d: InlineSide, settledNow: boolean): void {
    if (d.awaitingCount > this.settled && this.start !== 0 && settledNow) this.settled = d.awaitingCount;
  }

  /**
   * The answer: the first `count` inputs waiting (all when undefined) are taken out and returned, in order; the clock and the settled count follow what is left.
   * Nothing is taken while none waits or the clock has not started.
   */
  take(d: InlineSide, now: number, count?: number): Injected[] {
    if (d.awaitingCount === 0 || this.start === 0) return [];
    const list = d.takeAwaiting(count);
    if (list.length === 0) return list;
    this.settled = Math.max(0, this.settled - list.length);
    this.start = d.awaitingCount > 0 ? now : 0;
    return list;
  }

  /** the engine has taken and processed what it was given at its idle: nothing waits for an answer any more */
  reset(): void {
    this.start = 0;
    this.settled = 0;
  }
}

/**
 * The page sequence numbers that were merged into a move the Worker handed on to the IdleDriver: the move carries the last one, and these are answered with it (the engine's
 * processed and dropped answers, and the answer of an inline present, name every one of them).
 */
export class MergedMoves {
  private readonly bySeq = new Map<number, StagedSeq[]>();

  set(seq: number, merged: readonly StagedSeq[]): void {
    if (merged.length > 0) this.bySeq.set(seq, merged.slice());
  }

  /** the numbers merged into `seq`, forgotten here; none when it merged none */
  take(seq: number): StagedSeq[] {
    const m = this.bySeq.get(seq);
    if (m === undefined) return [];
    this.bySeq.delete(seq);
    return m;
  }

  /** `list` with the numbers merged into each item placed before it: `to(s, x)` makes the entry for `s` (a merged number, or the item itself as `to(x, x)`) */
  expand<X extends StagedSeq, Y>(list: readonly X[], to: (s: StagedSeq, x: X) => Y): Y[] {
    const out: Y[] = [];
    for (const x of list) {
      for (const s of this.take(x.seq)) out.push(to(s, x));
      out.push(to(x, x));
    }
    return out;
  }
}
