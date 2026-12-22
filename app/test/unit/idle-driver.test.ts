import { describe, expect, it } from 'vitest';
import { IN, type RawInput } from '../../src/input/events.ts';
import { IdleDriver, TICKS_PER_MS, type Injected } from '../../src/engine/idle-driver.ts';

// a fake engine (records the calls), a fake host (a clock the test moves, timers it fires by hand)
function rig(opts: { maxQueue?: number; rate?: number; mouseResult?: number } = {}) {
  const calls: string[] = [];
  const delivered: number[] = [];
  const timers: { fn: () => void; ms: number; id: number; live: boolean }[] = [];
  let t = 1000;
  let nextId = 1;
  let waiting = true;
  const injected: Injected[][] = [];
  const processed: { n: number; at: number }[] = [];
  const dropped: [number, string][] = [];
  const idles: (number | null)[] = [];
  const d = new IdleDriver(
    {
      mouse: (k, x, y, data) => {
        calls.push(`mouse ${k} ${x} ${y} ${data}`);
        return opts.mouseResult ?? 1;
      },
      key: (k, vk, sc, e) => {
        calls.push(`key ${k} ${vk.toString(16)} ${sc.toString(16)} ${e}`);
        return 1;
      },
      clockTo: (ticks) => {
        calls.push(`clock ${ticks}`);
      },
      text: (ev) => {
        calls.push(`text ${ev.op} ${ev.unit} ${ev.first}`);
        return 1;
      },
      hz: (hz) => {
        calls.push(`hz ${hz}`);
        return 1;
      },
    },
    {
      deliver: (code) => {
        delivered.push(code);
        const w = waiting;
        waiting = false;
        return w;
      },
      now: () => t,
      setTimer: (fn, ms) => {
        const o = { fn, ms, id: nextId++, live: true };
        timers.push(o);
        return o;
      },
      clearTimer: (h) => {
        (h as { live: boolean }).live = false;
      },
    },
    {
      injected: (l) => injected.push(l),
      processed: (l, at) => processed.push({ n: l.length, at }),
      dropped: (s, r) => dropped.push([s, r]),
      idle: (_n, _a, _b, busy) => idles.push(busy),
    },
    { ...opts },
  );
  const idle = (n: number, now: number, next: number): void => {
    waiting = true;
    d.onIdle(n, now, next);
  };
  const live = () => timers.filter((x) => x.live);
  return {
    d,
    calls,
    delivered,
    timers,
    live,
    idle,
    advance: (ms: number) => {
      t += ms;
    },
    injected,
    processed,
    dropped,
    idles,
    setNow: (v: number) => {
      t = v;
    },
  };
}
const move = (x: number, y: number): RawInput => ({ k: 'mouse', kind: IN.MOVE, x, y, data: 0 });
const down = (x: number, y: number): RawInput => ({ k: 'mouse', kind: IN.BDOWN, x, y, data: 0 });
const kd: RawInput = { k: 'key', kind: IN.KDOWN, vk: 0xd, scan: 0x1c, ext: 0 };

describe("IdleDriver: the engine's idle in wall-clock mode", () => {
  it('input that arrives before the first idle waits in the queue; the first idle gives it to the engine, in order', () => {
    const r = rig();
    expect(r.d.submit(move(1, 1), 1, 0)).toBe('queued');
    expect(r.d.submit(kd, 2, 0)).toBe('queued');
    expect(r.calls).toEqual([]);
    expect(r.d.ready).toBe(false);
    r.idle(1, 36_000_000_000, 0);
    expect(r.calls.filter((c) => !c.startsWith('clock'))).toEqual(['mouse 1 1 1 0', 'key 5 d 1c 0']);
    expect(r.dropped).toEqual([]);
    expect(r.d.ready).toBe(true);
  });

  it('input around the first idle reaches the engine: before it at that idle, after it at the next one', () => {
    const r = rig();
    r.d.submit(move(1, 1), 1, 0);
    r.idle(1, 36_000_000_000, 0);
    expect(r.d.submit(move(2, 2), 2, 0)).toBe('queued');
    r.idle(2, 36_000_001_000, 0);
    expect(r.calls.filter((c) => !c.startsWith('clock'))).toEqual(['mouse 1 1 1 0', 'mouse 1 2 2 0']);
  });

  it('at an idle with a deadline it waits (real time = virtual time at rate 1) and resumes the engine at the deadline, in ticks', () => {
    const r = rig();
    r.idle(1, 36_000_000_000, 36_000_160_000); // 16 ms away
    expect(r.live()).toHaveLength(1);
    expect(r.live()[0]?.ms).toBeCloseTo(16, 6);
    r.live()[0]?.fn();
    expect(r.delivered).toEqual([36_000_160_000]); // > 0: move the virtual clock to that many ticks
    expect(r.d.stats.deadlineWakes).toBe(1);
  });

  it('no deadline (next = 0): no timer, the engine waits for input', () => {
    const r = rig();
    r.idle(1, 100, 0);
    expect(r.timers).toHaveLength(0);
  });

  it('a rate other than 1 scales the wait', () => {
    const r = rig({ rate: 2 });
    r.idle(1, 0, 20 * TICKS_PER_MS);
    expect(r.live()[0]?.ms).toBeCloseTo(10, 6);
  });

  it('input at an idle is given at once: the clock moves by the wall time since the idle began, the event is queued in the engine, the engine resumes with 0, the timer is cancelled', () => {
    const r = rig();
    r.idle(1, 1_000_000, 1_000_000 + 100 * TICKS_PER_MS);
    r.advance(30); // 30 ms of wall time in the idle
    expect(r.d.submit(down(958, 599), 7, 5)).toBe('applied');
    expect(r.calls).toEqual([`clock ${1_000_000 + 30 * TICKS_PER_MS}`, 'mouse 2 958 599 0']);
    expect(r.delivered).toEqual([0]);
    expect(r.live()).toHaveLength(0);
    expect(r.d.stats.injected).toBe(1);
    expect(r.injected[0]?.[0]).toMatchObject({ seq: 7, tPage: 5 });
  });

  it('a text unit (issue #1947) is given to the engine as a text record, in order with the keys', () => {
    const r = rig();
    r.idle(1, 1_000_000, 0);
    const unit: RawInput = { k: 'text', kind: IN.TEXT, op: 1, unit: 0x306b, first: true };
    expect(r.d.submit(unit, 3, 0)).toBe('applied');
    r.idle(2, 1_000_000, 0);
    expect(r.d.submit(kd, 4, 0)).toBe('applied');
    expect(r.calls).toEqual(['text 1 12395 true', 'key 5 d 1c 0']);
    expect(r.delivered).toEqual([0, 0]);
  });

  it("the clock never passes the engine's next deadline (it would skip it)", () => {
    const r = rig();
    r.idle(1, 0, 10 * TICKS_PER_MS);
    r.advance(500);
    r.d.submit(move(1, 2), 1, 0);
    expect(r.calls[0]).toBe(`clock ${10 * TICKS_PER_MS}`);
  });

  it('no clock move when no time has passed or the engine has no deadline and no time passed', () => {
    const r = rig();
    r.idle(1, 5, 0);
    r.d.submit(kd, 1, 0);
    expect(r.calls).toEqual(['key 5 d 1c 0']);
  });

  it('input while the engine is busy is queued in order, consecutive moves merged into the last (S-move-merge), and given at the next idle', () => {
    const r = rig();
    r.idle(1, 0, 0);
    r.d.submit(move(0, 0), 1, 0); // applied (idle) ...
    expect(r.d.isIdle).toBe(false); // ... so the engine is busy now
    expect(r.d.submit(move(1, 1), 2, 0)).toBe('queued');
    expect(r.d.submit(move(2, 2), 3, 0)).toBe('queued'); // merged: replaces seq 2
    expect(r.d.submit(down(2, 2), 4, 0)).toBe('queued');
    expect(r.d.submit(move(3, 3), 5, 0)).toBe('queued');
    expect(r.d.queued).toBe(3);
    expect(r.d.stats.merged).toBe(1);
    expect(r.dropped).toContainEqual([2, 'merged into a later move']);
    r.calls.length = 0;
    r.idle(2, 10, 0);
    expect(r.calls).toEqual(['mouse 1 2 2 0', 'mouse 2 2 2 0', 'mouse 1 3 3 0']);
    expect(r.d.queued).toBe(0);
  });

  it('a move after a button is not merged into the button', () => {
    const r = rig();
    r.idle(1, 0, 0);
    r.d.submit(kd, 1, 0);
    r.d.submit(down(1, 1), 2, 0);
    r.d.submit(move(2, 2), 3, 0);
    expect(r.d.queued).toBe(2);
    expect(r.d.stats.merged).toBe(0);
  });

  it('detached window moves merge per window (S-move-merge): a move of another window or of the desktop is not merged into them', () => {
    const r = rig();
    r.idle(1, 0, 0);
    r.d.submit(kd, 1, 0);
    const detachedMove = (hwnd: number, x: number, y: number): RawInput => ({
      k: 'detached',
      hwnd,
      kind: IN.MOVE,
      a: x,
      b: y,
      c: 0,
    });
    expect(r.d.submit(detachedMove(7, 1, 1), 2, 0)).toBe('queued');
    expect(r.d.submit(detachedMove(7, 2, 2), 3, 0)).toBe('queued'); // merged: replaces seq 2
    expect(r.d.submit(detachedMove(8, 3, 3), 4, 0)).toBe('queued'); // another window
    expect(r.d.submit(move(4, 4), 5, 0)).toBe('queued'); // the desktop
    expect(r.d.submit(detachedMove(8, 5, 5), 6, 0)).toBe('queued'); // not merged into the desktop's move
    expect(r.d.queued).toBe(4);
    expect(r.d.stats.merged).toBe(1);
    expect(r.dropped).toEqual([[2, 'merged into a later move']]);
  });

  it('the queue is bounded: an event beyond it is dropped and counted', () => {
    const r = rig({ maxQueue: 2 });
    r.idle(1, 0, 0);
    r.d.submit(kd, 1, 0);
    r.d.submit(down(1, 1), 2, 0);
    r.d.submit(kd, 3, 0);
    expect(r.d.submit(kd, 4, 0)).toBe('dropped');
    expect(r.d.stats.overflow).toBe(1);
    expect(r.dropped.at(-1)?.[0]).toBe(4);
  });

  it('events given at one idle are reported as processed at the next idle, with that instant', () => {
    const r = rig();
    r.idle(1, 0, 0);
    r.d.submit(kd, 1, 0);
    expect(r.processed).toHaveLength(0);
    r.advance(370);
    r.idle(2, 0, 0);
    expect(r.processed).toEqual([{ n: 1, at: 1370 }]);
    r.idle(3, 0, 0);
    expect(r.processed).toHaveLength(1); // reported once
  });

  it('how long the engine ran between a resume and the next idle is reported (the frame time)', () => {
    const r = rig();
    r.idle(1, 0, 16 * TICKS_PER_MS);
    r.advance(16);
    r.live()[0]?.fn(); // resumes at t = 1016
    r.advance(370);
    r.idle(2, 0, 16 * TICKS_PER_MS);
    expect(r.idles).toEqual([null, 370]);
  });

  it('busyTotalMs sums the busy stretch of every idle after the first (resumed by a deadline or by input), whatever the Worker reports', () => {
    const r = rig();
    r.idle(1, 0, 10 * TICKS_PER_MS); // the first idle: no stretch before it
    expect(r.d.stats.busyTotalMs).toBe(0);
    r.advance(10);
    r.live()[0]?.fn(); // resumed by its deadline
    r.advance(4);
    r.idle(2, 10 * TICKS_PER_MS, 0); // busy 4 ms
    expect(r.d.stats.busyTotalMs).toBe(4);
    r.d.submit(kd, 1, 0); // resumed by input
    r.advance(7);
    r.idle(3, 10 * TICKS_PER_MS, 0); // busy 7 ms
    expect(r.idles).toEqual([null, 4, 7]);
    expect(r.d.stats.busyTotalMs).toBe(11);
    expect(r.d.stats.busyTotalMs).toBe(r.idles.reduce<number>((s, b) => s + (b ?? 0), 0));
  });

  it('events the engine refuses (its queue is full) are counted as rejected and not reported as processed; the engine is not resumed for them', () => {
    const r = rig({ mouseResult: 0 });
    r.idle(1, 0, 50 * TICKS_PER_MS);
    r.d.submit(move(1, 1), 1, 0);
    expect(r.d.stats.rejected).toBe(1);
    expect(r.delivered).toEqual([]);
    expect(r.live()).toHaveLength(1); // the deadline timer is still armed
    expect(r.dropped.at(-1)?.[0]).toBe(1);
  });

  it('end() resumes with a negative code (the session ends)', () => {
    const r = rig();
    r.idle(1, 0, 10);
    expect(r.d.end()).toBe(true);
    expect(r.delivered).toEqual([-1]);
    expect(r.live()).toHaveLength(0);
  });

  it('a timer of an earlier idle that fires late does nothing', () => {
    const r = rig();
    r.idle(1, 0, 10 * TICKS_PER_MS);
    const t1 = r.timers[0];
    r.d.submit(kd, 1, 0); // cancels it and resumes
    r.idle(2, 0, 0);
    t1?.fn();
    expect(r.delivered).toEqual([0]);
  });

  it('decision 0280: inputs the runtime took inline are kept as awaiting; the idle that follows answers (processed) the ones not taken away; the clock is not moved', () => {
    const r = rig();
    r.idle(1, 0, 0);
    r.d.injectedInline([
      { seq: 5, tPage: 1000, tInject: 1003, ev: down(1, 2) },
      { seq: 6, tPage: 1001, tInject: 1003, ev: kd },
    ]);
    expect(r.d.awaitingCount).toBe(2);
    expect(r.calls.filter((c) => c.startsWith('clock'))).toEqual([]);
    expect(r.d.stats.injected).toBe(2);
    expect(r.injected.length).toBe(1);
    const taken = r.d.takeAwaiting();
    expect(taken.map((x) => x.seq)).toEqual([5, 6]);
    expect(r.d.awaitingCount).toBe(0);
    r.d.injectedInline([{ seq: 7, tPage: 1010, tInject: 1012, ev: move(3, 4) }]);
    r.idle(2, 100, 0);
    expect(r.processed).toEqual([{ n: 1, at: 1000 }]);
    expect(r.d.awaitingCount).toBe(0);
  });

  it('takeAwaiting(count) consumes only the oldest count items and leaves newer inline inputs awaiting', () => {
    const r = rig();
    r.idle(1, 0, 0);
    r.d.injectedInline([
      { seq: 1, tPage: 1000, tInject: 1001, ev: move(1, 1) },
      { seq: 2, tPage: 1001, tInject: 1001, ev: move(2, 2) },
    ]);
    r.d.injectedInline([{ seq: 3, tPage: 1005, tInject: 1006, ev: move(3, 3) }]);
    expect(r.d.awaitingCount).toBe(3);
    expect(r.d.takeAwaiting(0)).toEqual([]);
    expect(r.d.awaitingCount).toBe(3);
    expect(r.d.takeAwaiting(2).map((x) => x.seq)).toEqual([1, 2]);
    expect(r.d.awaitingCount).toBe(1);
    expect(r.d.takeAwaiting().map((x) => x.seq)).toEqual([3]);
    expect(r.d.awaitingCount).toBe(0);
  });

  it('with maxLeadMs: 1, a +50 ms virtual-clock lead ahead of wall time is capped to 1 ms instead of stretching the wait', () => {
    const timers: { fn: () => void; ms: number; id: number; live: boolean }[] = [];
    let t = 1000;
    let nextId = 1;
    const d = new IdleDriver(
      { mouse: () => 1, key: () => 1, clockTo: () => {}, text: () => 1 },
      {
        deliver: () => true,
        now: () => t,
        setTimer: (fn, ms) => {
          const o = {
            fn: () => {
              o.live = false;
              fn();
            },
            ms,
            id: nextId++,
            live: true,
          };
          timers.push(o);
          return o;
        },
        clearTimer: (h) => {
          (h as { live: boolean }).live = false;
        },
      },
      {},
      { maxLeadMs: 1 },
    );
    d.onIdle(1, 0, 10 * TICKS_PER_MS);
    t += 10;
    timers[0]?.fn();
    t += 5;
    // Virtual clock jumped +50 ms ahead of wall target while engine ran for 5 ms wall time
    d.onIdle(2, 60 * TICKS_PER_MS, 70 * TICKS_PER_MS);
    const live = timers.filter((x) => x.live);
    expect(d.stats.leadCuts).toBe(1);
    expect(d.stats.maxLeadTicks).toBeLessThanOrEqual(TICKS_PER_MS);
    expect(live).toHaveLength(1);
    expect(live[0]?.ms).toBeCloseTo(11, 6);
  });
});

describe("IdleDriver: the page's rate of requestAnimationFrame (Issue #1402)", () => {
  it('a rate set between two idles is put into the engine at the next idle, once, before the engine is resumed', () => {
    const r = rig();
    r.idle(1, 100, 0);
    expect(r.calls).toEqual([]);
    r.d.setHz(30);
    expect(r.calls).toEqual([]);
    r.idle(2, 200, 0);
    expect(r.calls).toEqual(['hz 30']);
    r.idle(3, 300, 0);
    expect(r.calls).toEqual(['hz 30']);
  });

  it('the last rate set before an idle is the one put; a later change is put at the next idle', () => {
    const r = rig();
    r.idle(1, 100, 0);
    r.d.setHz(30);
    r.d.setHz(60);
    r.idle(2, 200, 0);
    r.d.setHz(120);
    r.idle(3, 300, 0);
    expect(r.calls).toEqual(['hz 60', 'hz 120']);
  });
});

describe('IdleDriver: relative motion while the engine runs (Issue #2252)', () => {
  const rel = (x: number, y: number): RawInput => ({ k: 'mouse', kind: IN.MOVE_REL, x, y, data: 0 });
  const mouseCalls = (calls: string[]) => calls.filter((c) => c.startsWith('mouse '));

  it('a relative motion is queued past maxQueue, where a button or key is dropped', () => {
    const r = rig({ maxQueue: 2 });
    r.idle(1, 0, 0);
    r.d.submit(kd, 1, 0);
    expect(r.d.submit(kd, 2, 0)).toBe('queued');
    expect(r.d.submit(kd, 3, 0)).toBe('queued');
    expect(r.d.submit(kd, 4, 0)).toBe('dropped');
    expect(r.d.submit(rel(5, 6), 5, 0)).toBe('queued');
    expect(r.d.queued).toBe(3);
    expect(r.d.stats.overflow).toBe(1);
  });

  it('consecutive relative motions merge into their sum, and the merged one keeps the last number', () => {
    const r = rig();
    r.idle(1, 0, 0);
    r.d.submit(kd, 1, 0);
    expect(r.d.submit(rel(1, 2), 2, 0)).toBe('queued');
    expect(r.d.submit(rel(3, -1), 3, 0)).toBe('queued');
    expect(r.d.queued).toBe(1);
    expect(r.d.stats.merged).toBe(1);
    r.idle(2, 10, 0);
    expect(mouseCalls(r.calls)).toEqual(['mouse 14 4 1 0']);
  });

  it('a relative motion keeps its order against pointer moves of the same desktop', () => {
    const r = rig();
    r.idle(1, 0, 0);
    r.d.submit(kd, 1, 0);
    r.d.submit(move(1, 1), 2, 0);
    r.d.submit(rel(5, 5), 3, 0);
    r.d.submit(move(9, 9), 4, 0);
    r.idle(2, 10, 0);
    expect(mouseCalls(r.calls)).toEqual(['mouse 1 1 1 0', 'mouse 14 5 5 0', 'mouse 1 9 9 0']);
  });

  it('a pointer move after a relative motion is not merged into it', () => {
    const r = rig();
    r.idle(1, 0, 0);
    r.d.submit(kd, 1, 0);
    r.d.submit(rel(5, 5), 2, 0);
    r.d.submit(move(9, 9), 3, 0);
    expect(r.d.queued).toBe(2);
    expect(r.d.stats.merged).toBe(0);
  });
});

describe('IdleDriver: an end asked while the engine runs (A-03)', () => {
  it('end() while the engine runs is kept (true) and given at its next idle; nothing is resumed before that', () => {
    const r = rig();
    r.idle(1, 0, 0);
    expect(r.d.submit(move(1, 2), 1, 0)).toBe('applied');
    expect(r.delivered).toEqual([0]);
    expect(r.d.isIdle).toBe(false);
    expect(r.d.end()).toBe(true);
    expect(r.delivered).toEqual([0]);
    r.idle(2, 10, 0);
    expect(r.delivered).toEqual([0, -1]);
    expect(r.d.isIdle).toBe(false);
  });

  it('the kept end is given once: the next idle waits for input as before', () => {
    const r = rig();
    r.idle(1, 0, 0);
    r.d.submit(move(1, 2), 1, 0);
    r.d.end();
    r.idle(2, 10, 0);
    r.idle(3, 20, 0);
    expect(r.delivered).toEqual([0, -1]);
    expect(r.d.isIdle).toBe(true);
  });
});
