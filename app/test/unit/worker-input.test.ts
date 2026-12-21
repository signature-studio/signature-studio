import { describe, expect, it } from 'vitest';
import { IN, type RawInput } from '../../src/input/events.ts';
import { newRingBuffer, RingReader, RingWriter } from '../../src/input/ring.ts';
import { IdleDriver, type EngineInput } from '../../src/engine/idle-driver.ts';
import {
  EarlyInputs,
  giveToDriver,
  InlineAnswers,
  injectionsOf,
  MergedMoves,
  MoveMerger,
  mayTakeAtPoll,
  submitAfterRing,
  takeAtPoll,
  type Taken,
} from '../../src/engine/input-order.ts';

// The engine Worker's input path with the real ring, the real IdleDriver and the real functions of input-order.ts, called in the order the Worker calls them:
//   - the engine goes idle: giveToDriver (drainRing), then the driver is told (onIdle);
//   - the ring wait wakes the Worker: giveToDriver while the engine waits, nothing while it runs (the wait is armed at the idle only);
//   - an input the Worker queues itself (onInput's message, the exit request): submitAfterRing;
//   - a scheduler point of the engine: the gate of inputPoll (mayTakeAtPoll), takeAtPoll, and the inline books (injectionsOf, InlineAnswers) for what the engine accepted.
// The engine's injections are logged in the order it sees them; the label of an event is its page sequence number (the move's x, the key's vk, the syscmd's cmd).
function sim(opts: { maxQueue?: number } = {}) {
  const sab = newRingBuffer();
  const writer = new RingWriter(sab);
  const ring = new RingReader(sab);
  const merger = new MoveMerger();
  const merged = new MergedMoves();
  const inline = new InlineAnswers();
  const log: string[] = [];
  const processed: number[][] = [];
  const engine: EngineInput = {
    mouse: (_k, x) => {
      log.push(`mouse:${x}`);
      return 1;
    },
    key: (_k, vk) => {
      log.push(`key:${vk}`);
      return 1;
    },
    syscommand: (_lid, cmd) => {
      log.push(`syscmd:${cmd}`);
      return 1;
    },
    text: () => 1,
    clockTo: () => {},
  };
  const d = new IdleDriver(
    engine,
    { deliver: () => true, now: () => 0, setTimer: () => null, clearTimer: () => {} },
    { processed: (list) => processed.push(merged.expand(list, (s) => s.seq)) },
    { maxQueue: opts.maxQueue ?? 256 },
  );
  let n = 0;
  const label = (ev: RawInput): string =>
    ev.k === 'mouse' ? `mouse:${ev.x}` : ev.k === 'key' ? `key:${ev.vk}` : `syscmd:${(ev as { cmd: number }).cmd}`;
  const give = (): void => {
    giveToDriver(ring, merger, merged, d);
  };
  return {
    d,
    log,
    processed,
    inline,
    write: (seq: number, ev: RawInput): boolean => writer.push(seq, seq, ev),
    /** the engine goes idle: the ring's records are given to the driver, then it is told */
    idle: (): void => {
      give();
      d.onIdle(++n, 0, 0);
    },
    /** the ring wait resolves: the records are given at once while the engine waits, else left for the scheduler points */
    wake: (): void => {
      if (d.isIdle) give();
    },
    /** the Worker queues an input itself: a message numbered `seq` takes the ring records below it (onInput); the exit request takes all (Infinity) */
    submit: (ev: RawInput, seq: number, below = seq): void => {
      submitAfterRing(ring, merger, merged, d, ev, seq, seq, below);
    },
    /** inputPoll at a scheduler point of the engine: what it takes is injected in order, and the engine accepts it (the inline books) at time `at` */
    poll: (max = 16, at = 0): boolean => {
      if (!mayTakeAtPoll(d.queued, ring.pending, merger)) return false;
      const got: Taken[] = [];
      const taken = takeAtPoll(
        ring,
        merger,
        max,
        () => got.length,
        (t) => {
          got.push(t);
          log.push(label(t.ev));
        },
      );
      const done = got.flatMap((t) => injectionsOf(t, at));
      if (done.length > 0) inline.inject(d, done, at);
      return taken;
    },
  };
}
const down = (seq: number): RawInput => ({ k: 'mouse', kind: IN.BDOWN, x: seq, y: 0, data: 1 });
const up = (seq: number): RawInput => ({ k: 'mouse', kind: IN.BUP, x: seq, y: 0, data: 1 });
const move = (seq: number): RawInput => ({ k: 'mouse', kind: IN.MOVE, x: seq, y: 0, data: 0 });
const key = (seq: number): RawInput => ({ k: 'key', kind: IN.KDOWN, vk: seq, scan: 0, ext: 0 });
const syscmd = (seq: number): RawInput => ({ k: 'syscmd', kind: IN.SYSCMD, lid: 1, cmd: seq });

describe('the input path: the page order holds between the ring, the scheduler points and the idle (decision 0280)', () => {
  it('a double click written while the engine runs is injected in the order written (down1 -> up1 -> down2 -> up2)', () => {
    const s = sim();
    s.idle();
    s.write(1, down(1));
    s.wake(); // the engine waits: the press is given at once, the engine runs
    expect(s.d.isIdle).toBe(false);
    s.write(2, up(2));
    s.write(3, down(3));
    s.write(4, up(4));
    expect(s.poll()).toBe(true);
    s.idle();
    expect(s.log).toEqual(['mouse:1', 'mouse:2', 'mouse:3', 'mouse:4']);
  });

  it('a wake while the engine runs takes nothing: the records stay in the ring for the next scheduler point, behind what it already holds', () => {
    const s = sim();
    s.idle();
    s.write(1, down(1));
    s.wake();
    s.write(2, up(2));
    s.wake(); // the ring wait fires while the engine runs: nothing is taken out of the ring
    s.write(3, down(3));
    s.poll();
    s.idle();
    expect(s.log).toEqual(['mouse:1', 'mouse:2', 'mouse:3']);
  });

  it('the records the engine is given at an idle come in one batch, in order (a later record taken at a scheduler point cannot overtake them)', () => {
    const s = sim();
    s.idle();
    s.write(1, down(1));
    s.write(2, up(2));
    s.write(3, down(3));
    s.wake();
    expect(s.d.isIdle).toBe(false);
    s.write(4, up(4));
    s.poll();
    s.idle();
    expect(s.log).toEqual(['mouse:1', 'mouse:2', 'mouse:3', 'mouse:4']);
  });

  it('a syscmd in the ring stops the scheduler points: it and the records behind it wait for the idle, in order', () => {
    const s = sim();
    s.idle();
    s.write(1, down(1));
    s.wake();
    s.write(2, syscmd(2));
    s.write(3, up(3));
    expect(s.poll()).toBe(false);
    expect(s.log).toEqual(['mouse:1']);
    s.idle();
    expect(s.log).toEqual(['mouse:1', 'syscmd:2', 'mouse:3']);
  });

  it('an overflow message handled while the engine runs goes after the records the page wrote before it, and before the records written after it', () => {
    const s = sim();
    s.idle();
    s.write(1, down(1));
    s.wake();
    s.write(2, up(2));
    s.submit(syscmd(3), 3); // the page's message 3 (the ring was full): record 2 was written before it
    s.write(4, down(4)); // written after the message: it stays in the ring behind it
    expect(s.d.queued).toBe(2);
    expect(s.poll()).toBe(false); // the queue is older than the ring: the ring waits for it
    expect(s.log).toEqual(['mouse:1']);
    s.idle();
    expect(s.log).toEqual(['mouse:1', 'mouse:2', 'syscmd:3', 'mouse:4']);
  });

  it('a message handled late, after the page wrote a later record, does not let that record overtake it (2, message 3, 4 handled as 2, 3, 4)', () => {
    const s = sim();
    s.idle();
    s.write(2, down(2));
    s.write(4, up(4)); // the page wrote 4 while the message 3 was in the port queue
    s.submit(syscmd(3), 3); // the Worker handles message 3 now: record 4 is still in the ring
    expect(s.log).toEqual(['mouse:2']);
    expect(s.d.queued).toBe(1);
    expect(s.poll()).toBe(false);
    s.idle();
    expect(s.log).toEqual(['mouse:2', 'syscmd:3', 'mouse:4']);
  });

  it("the exit request (the page's last event) takes every record the ring holds, before itself", () => {
    const s = sim();
    s.idle();
    s.write(1, down(1));
    s.wake();
    s.write(2, up(2));
    s.submit(syscmd(-1), -1, Infinity);
    expect(s.d.queued).toBe(2);
    expect(s.log).toEqual(['mouse:1']);
    s.idle();
    expect(s.log).toEqual(['mouse:1', 'mouse:2', 'syscmd:-1']);
  });

  it('an input the Worker queues while the engine waits goes after the ring records it gives the engine first (one batch, in order)', () => {
    const s = sim();
    s.idle();
    s.write(1, down(1));
    s.submit(syscmd(9), 9);
    expect(s.log).toEqual(['mouse:1']);
    expect(s.d.isIdle).toBe(false);
    s.idle();
    expect(s.log).toEqual(['mouse:1', 'syscmd:9']);
  });

  it('the room of a scheduler point bounds what it takes: the rest stays in the ring and is taken at the next look, in order', () => {
    const s = sim();
    s.idle();
    s.write(1, down(1));
    s.wake();
    s.write(2, up(2));
    s.write(3, down(3));
    s.write(4, up(4));
    expect(s.d.isIdle).toBe(false);
    expect(s.poll(1)).toBe(true);
    expect(s.log).toEqual(['mouse:1', 'mouse:2']);
    expect(s.poll(16)).toBe(true);
    s.idle();
    expect(s.log).toEqual(['mouse:1', 'mouse:2', 'mouse:3', 'mouse:4']);
  });

  it('moves of one target are merged while they come one after another; the merged move carries every number and is answered with them in order', () => {
    const s = sim();
    s.idle();
    s.write(1, move(1));
    s.write(2, move(2));
    s.write(3, move(3));
    s.write(4, down(4));
    s.wake();
    s.idle();
    expect(s.log).toEqual(['mouse:3', 'mouse:4']);
    expect(s.processed).toEqual([[1, 2, 3, 4]]);
  });

  it('an inline move is handed on with every number merged into it, before the input that ends it', () => {
    const s = sim();
    s.idle();
    s.write(0, down(0));
    s.wake();
    s.write(1, move(1));
    s.write(2, move(2));
    s.write(3, down(3));
    s.poll();
    expect(s.log).toEqual(['mouse:0', 'mouse:2', 'mouse:3']);
  });

  it('a held move is the oldest input: a move that stays held at the idle goes first in the batch, then the records taken after it', () => {
    const s = sim();
    s.idle();
    s.write(0, down(0));
    s.wake();
    s.write(1, move(1));
    s.poll(); // held: no other input came yet
    expect(s.log).toEqual(['mouse:0']);
    s.write(2, key(2));
    s.idle();
    expect(s.log).toEqual(['mouse:0', 'mouse:1', 'key:2']);
  });
});

describe('the inline answers (decision 0280): what the runtime took inline waits for its answer, what the driver applied at an idle waits for the idle', () => {
  it('a move the runtime took inline, merged from several page records, is answered with every one of its numbers, and the clock stops with the answer', () => {
    const s = sim();
    s.idle();
    s.write(0, down(0));
    s.wake();
    s.write(1, move(1));
    s.write(2, move(2));
    s.write(3, down(3));
    s.poll(16, 100);
    expect(s.inline.since).toBe(100);
    const answered = s.inline.take(s.d, 110);
    expect(answered.map((x) => x.seq)).toEqual([1, 2, 3]);
    expect(s.inline.since).toBe(0);
    expect(s.d.awaitingCount).toBe(0);
  });

  it('an input the driver applied at an idle is not taken by an inline answer: it is answered at the idle that follows, with the numbers merged into it', () => {
    const s = sim();
    s.idle();
    s.write(1, move(1));
    s.write(2, move(2));
    s.write(3, down(3));
    s.wake(); // applied at this idle: the merged move (2, with 1 merged into it) and down3
    expect(s.d.isIdle).toBe(false);
    s.write(4, key(4));
    s.poll(16, 200);
    expect(s.inline.since).toBe(200); // not stalled by the two applied inputs
    expect(s.d.awaitingCount).toBe(1);
    const answered = s.inline.take(s.d, 205);
    expect(answered.map((x) => x.seq)).toEqual([4]);
    s.idle();
    expect(s.processed).toEqual([[1, 2, 3]]);
    expect(s.inline.since).toBe(0);
  });

  it('the settled count follows the inline inputs only, and the answer takes the oldest ones first', () => {
    const s = sim();
    s.idle();
    s.write(1, down(1));
    s.wake();
    s.write(2, key(2));
    s.poll(16, 300);
    s.inline.noteSettled(s.d, true);
    expect(s.inline.settledCount).toBe(1);
    s.write(3, key(3));
    s.poll(16, 301);
    s.inline.noteSettled(s.d, true);
    expect(s.inline.settledCount).toBe(2);
    expect(s.inline.take(s.d, 310, 1).map((x) => x.seq)).toEqual([2]);
    expect(s.inline.settledCount).toBe(1);
    expect(s.inline.since).toBe(310);
    expect(s.inline.take(s.d, 311).map((x) => x.seq)).toEqual([3]);
    expect(s.inline.settledCount).toBe(0);
    expect(s.inline.since).toBe(0);
  });

  it('a settle seen while nothing waits is not kept: the next inline input is settled only by a later look', () => {
    const s = sim();
    s.idle();
    s.inline.noteSettled(s.d, true);
    expect(s.inline.settledCount).toBe(0);
    s.write(1, key(1));
    s.wake();
    s.write(2, key(2));
    s.poll(16, 400);
    expect(s.inline.settledCount).toBe(0);
    s.inline.noteSettled(s.d, true);
    expect(s.inline.settledCount).toBe(1);
  });

  it('answers that merged moves carried at the idle are expanded once: the processed list names every number, and nothing is kept', () => {
    const s = sim();
    s.idle();
    s.write(1, move(1));
    s.write(2, move(2));
    s.write(3, key(3));
    s.wake();
    s.write(4, move(4));
    s.write(5, key(5)); // ends the held move 4 (the scheduler point hands it on)
    s.poll(16, 500);
    expect(s.inline.take(s.d, 510).map((x) => x.seq)).toEqual([4, 5]);
    s.idle();
    expect(s.processed).toEqual([[1, 2, 3]]);
    s.idle();
    expect(s.processed).toEqual([[1, 2, 3]]);
  });
});

describe('MergedMoves: the numbers merged into a move are answered with it, once', () => {
  it('expand places the merged numbers before their move, and forgets them', () => {
    const m = new MergedMoves();
    m.set(5, [
      { seq: 3, tPage: 3 },
      { seq: 4, tPage: 4 },
    ]);
    expect(m.expand([{ seq: 5, tPage: 5 }], (s) => s.seq)).toEqual([3, 4, 5]);
    expect(m.expand([{ seq: 5, tPage: 5 }], (s) => s.seq)).toEqual([5]);
    expect(m.take(5)).toEqual([]);
  });

  it('set with no merged numbers keeps nothing', () => {
    const m = new MergedMoves();
    m.set(7, []);
    expect(m.take(7)).toEqual([]);
  });
});

describe('IdleDriver.submitBatch', () => {
  it('before the first idle the batch waits in the queue; the first idle gives all of it, in order', () => {
    const calls: string[] = [];
    const dropped: [number, string][] = [];
    const engine: EngineInput = {
      mouse: (k) => {
        calls.push(`mouse ${k}`);
        return 1;
      },
      key: (k) => {
        calls.push(`key ${k}`);
        return 1;
      },
      clockTo: () => {},
      text: () => 1,
    };
    const d = new IdleDriver(
      engine,
      { deliver: () => true, now: () => 0, setTimer: () => null, clearTimer: () => {} },
      { dropped: (seq, reason) => dropped.push([seq, reason]) },
    );
    d.submitBatch([
      { ev: move(1), seq: 1, tPage: 0 },
      { ev: key(2), seq: 2, tPage: 0 },
    ]);
    expect(d.queued).toBe(2);
    expect(calls).toEqual([]);
    d.onIdle(1, 0, 0);
    expect(calls).toEqual(['mouse 1', 'key 5']);
    expect(dropped).toEqual([]);
  });

  it('while the engine runs the batch is queued behind what is queued; the next idle gives all of it', () => {
    const calls: string[] = [];
    const engine: EngineInput = {
      mouse: (k, x) => {
        calls.push(`mouse ${x}`);
        return 1;
      },
      key: (_k, vk) => {
        calls.push(`key ${vk}`);
        return 1;
      },
      text: () => 1,
      clockTo: () => {},
    };
    let resumes = 0;
    const d = new IdleDriver(engine, {
      deliver: () => ((resumes += 1), true),
      now: () => 0,
      setTimer: () => null,
      clearTimer: () => {},
    });
    d.onIdle(1, 0, 0);
    d.submit(move(9), 9, 0);
    expect(d.isIdle).toBe(false);
    d.submitBatch([
      { ev: down(1), seq: 1, tPage: 0 },
      { ev: key(2), seq: 2, tPage: 0 },
    ]);
    expect(d.queued).toBe(2);
    expect(calls).toEqual(['mouse 9']);
    d.onIdle(2, 0, 0);
    expect(calls).toEqual(['mouse 9', 'mouse 1', 'key 2']);
    expect(d.queued).toBe(0);
    expect(resumes).toBe(2);
  });

  it('at an idle the batch is applied at once, in one resume, and the engine is busy after it', () => {
    const calls: string[] = [];
    const engine: EngineInput = {
      mouse: (_k, x) => {
        calls.push(`mouse ${x}`);
        return 1;
      },
      key: (_k, vk) => {
        calls.push(`key ${vk}`);
        return 1;
      },
      text: () => 1,
      clockTo: () => {},
    };
    const delivered: number[] = [];
    const d = new IdleDriver(engine, {
      deliver: (code) => (delivered.push(code), true),
      now: () => 0,
      setTimer: () => null,
      clearTimer: () => {},
    });
    d.onIdle(1, 0, 0);
    d.submitBatch([
      { ev: move(1), seq: 1, tPage: 0 },
      { ev: down(2), seq: 2, tPage: 0 },
      { ev: key(3), seq: 3, tPage: 0 },
    ]);
    expect(calls).toEqual(['mouse 1', 'mouse 2', 'key 3']);
    expect(delivered).toEqual([0]);
    expect(d.isIdle).toBe(false);
    expect(d.queued).toBe(0);
  });
});

describe('the input the page sends before the engine is instantiated (EarlyInputs)', () => {
  it('a message held before the driver exists reaches the engine at its first idle, after the ring records before it and before the ones after it', () => {
    const s = sim();
    const dropped: [number, string][] = [];
    const early = new EarlyInputs((seq, reason) => dropped.push([seq, reason]));
    s.write(1, key(1)); // written to the ring while the engine is not instantiated
    early.hold(key(2), 2, 2); // the ring refused the next one (full), so it came by message
    s.write(3, key(3)); // the page writes the ring again once the message is handled
    // the Worker makes the driver: the held inputs go to it in order (ensureDriver), each with the ring's records before it
    for (const x of early.take()) s.submit(x.ev, x.seq);
    expect(s.d.queued).toBe(2);
    expect(s.log).toEqual([]);
    s.idle();
    expect(s.log).toEqual(['key:1', 'key:2', 'key:3']);
    expect(dropped).toEqual([]);
  });

  it('a click held before the driver exists is not lost behind a flood of moves: consecutive moves of one target replace each other (reported merged)', () => {
    const s = sim();
    const dropped: [number, string][] = [];
    const early = new EarlyInputs((seq, reason) => dropped.push([seq, reason]));
    early.hold(move(1), 1, 1);
    early.hold(move(2), 2, 2);
    early.hold(move(3), 3, 3);
    early.hold(down(4), 4, 4);
    for (const x of early.take()) s.submit(x.ev, x.seq);
    s.idle();
    expect(s.log).toEqual(['mouse:3', 'mouse:4']);
    expect(dropped).toEqual([
      [1, 'merged into a later move'],
      [2, 'merged into a later move'],
    ]);
  });
});

describe('EarlyInputs', () => {
  it('keeps the order the page sent, and takes them out once', () => {
    const early = new EarlyInputs(() => {});
    early.hold(key(1), 1, 0);
    early.hold(move(2), 2, 0);
    early.hold(down(3), 3, 0);
    expect(early.take().map((x) => x.seq)).toEqual([1, 2, 3]);
    expect(early.take()).toEqual([]);
  });

  it('keeps at most `max`: the input beyond it is reported dropped, and the ones kept stay', () => {
    const dropped: [number, string][] = [];
    const early = new EarlyInputs((seq, reason) => dropped.push([seq, reason]), 2);
    early.hold(key(1), 1, 0);
    early.hold(key(2), 2, 0);
    early.hold(down(3), 3, 0);
    expect(dropped).toEqual([[3, 'the input queue is full (2)']]);
    expect(early.take().map((x) => x.seq)).toEqual([1, 2]);
  });
});
