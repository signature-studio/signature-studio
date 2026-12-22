import { describe, expect, it } from 'vitest';
import { IN, SC, type RawInput } from '../../src/input/events.ts';
import {
  newRingBuffer,
  RING_CAPACITY,
  RingReader,
  RingWriter,
  takenAtSchedulerPoint,
  type RingRecord,
} from '../../src/input/ring.ts';

const mouse = (kind: 1 | 2 | 3 | 4, x: number, y: number, data = 0): RawInput => ({ k: 'mouse', kind, x, y, data });

describe('the input ring', () => {
  it('delivers mouse and key events in order, with the page clock as a double', () => {
    const sab = newRingBuffer(),
      w = new RingWriter(sab),
      r = new RingReader(sab);
    const evs: RawInput[] = [
      mouse(IN.MOVE, 100, -5),
      mouse(IN.BDOWN, 3, 4, 1),
      { k: 'key', kind: IN.KDOWN, vk: 0x41, scan: 0x1e, ext: 1 },
      mouse(IN.WHEEL, 10, 11, -120),
    ];
    evs.forEach((e, i) => expect(w.push(i + 1, 1.7e12 + i + 0.25, e)).toBe(true));
    expect(r.pending).toBe(4);
    const got: { seq: number; tPage: number; ev: RawInput }[] = [];
    expect(r.drain((x) => got.push(x))).toBe(4);
    expect(got.map((g) => g.ev)).toEqual(evs);
    expect(got.map((g) => g.seq)).toEqual([1, 2, 3, 4]);
    expect(got[0]?.tPage).toBe(1.7e12 + 0.25);
    expect(r.pending).toBe(0);
  });
  it('carries the character a key types and the lock state in its ext word, unchanged', () => {
    const sab = newRingBuffer(),
      w = new RingWriter(sab),
      r = new RingReader(sab);
    const ext = (0xff00 << 8) + 16 + 4; // the unit U+FF00 (a fullwidth form) typed at bits 8-23; CapsLock on; the lock state known (keymap.ts KEY_FLAG)
    const ev: RawInput = { k: 'key', kind: IN.KDOWN, vk: 0x32, scan: 0x03, ext };
    expect(w.push(1, 2.5, ev)).toBe(true);
    const got: RingRecord[] = [];
    r.drain((x) => got.push(x));
    expect(got).toEqual([{ seq: 1, tPage: 2.5, ev }]);
  });
  it('carries a display change (decision 0212) like the other events', () => {
    const sab = newRingBuffer(),
      w = new RingWriter(sab),
      r = new RingReader(sab);
    const ev: RawInput = { k: 'display', kind: IN.DISPLAY, width: 2176, height: 1092 };
    expect(w.push(7, 12.5, ev)).toBe(true);
    const got: RingRecord[] = [];
    r.drain((x) => got.push(x));
    expect(got).toEqual([{ seq: 7, tPage: 12.5, ev }]);
  });
  it('carries detached lifecycle and hardware input in order, with HWND and signed wheel delta intact', () => {
    const sab = newRingBuffer(),
      w = new RingWriter(sab),
      r = new RingReader(sab);
    const evs: RawInput[] = [
      { k: 'detached', kind: IN.DETACHED_HOST, hwnd: 0x7f990104, a: 1, b: 0, c: 0 },
      { k: 'detached', kind: IN.DETACHED_SIZE, hwnd: 0x7f990104, a: 960, b: 880, c: 0 },
      { k: 'detached', kind: IN.WHEEL, hwnd: 0x7f990104, a: 330, b: 450, c: -240 },
      { k: 'detached', kind: IN.DETACHED_CLOSE, hwnd: 0x7f990104, a: 0, b: 0, c: 0 },
    ];
    evs.forEach((ev, i) => expect(w.push(i, i + 0.25, ev)).toBe(true));
    const got: RawInput[] = [];
    r.drain((rec) => {
      expect(takenAtSchedulerPoint(rec.ev)).toBe(true);
      got.push(rec.ev);
    });
    expect(got).toEqual(evs);
  });
  it('carries a system command for a window (decision 0272) like the other events', () => {
    const sab = newRingBuffer(),
      w = new RingWriter(sab),
      r = new RingReader(sab);
    const ev: RawInput = { k: 'syscmd', kind: IN.SYSCMD, lid: 77, cmd: SC.RESTORE };
    const key: RawInput = { k: 'key', kind: IN.KDOWN, vk: 0x41, scan: 0x1e, ext: 0 };
    expect(w.push(8, 3.5, ev)).toBe(true);
    expect(w.push(9, 4.5, key)).toBe(true);
    const got: RingRecord[] = [];
    r.drain((x) => got.push(x));
    expect(got).toEqual([
      { seq: 8, tPage: 3.5, ev },
      { seq: 9, tPage: 4.5, ev: key },
    ]);
  });
  it('wraps around, and says "full" instead of overwriting (the caller then sends the event as a message)', () => {
    const sab = newRingBuffer(),
      w = new RingWriter(sab),
      r = new RingReader(sab);
    for (let i = 0; i < RING_CAPACITY; i++) expect(w.push(i, i, mouse(IN.MOVE, i, i))).toBe(true);
    expect(w.push(9999, 0, mouse(IN.MOVE, 0, 0))).toBe(false);
    expect(w.fullCount).toBe(1);
    const seen: number[] = [];
    r.drain((x) => seen.push(x.seq));
    expect(seen.length).toBe(RING_CAPACITY);
    for (let i = 0; i < 10; i++) w.push(RING_CAPACITY + i, 0, mouse(IN.MOVE, 1, 2));
    const seen2: number[] = [];
    r.drain((x) => seen2.push(x.seq));
    expect(seen2).toEqual(Array.from({ length: 10 }, (_, i) => RING_CAPACITY + i));
  });
  it('takes no record while an input sent by message is not handled: the page keeps its order (#2040)', () => {
    const sab = newRingBuffer(),
      w = new RingWriter(sab),
      r = new RingReader(sab);
    for (let i = 0; i < RING_CAPACITY; i++) expect(w.push(i, i, mouse(IN.MOVE, i, i))).toBe(true);
    expect(w.push(RING_CAPACITY, 0, mouse(IN.MOVE, 1, 2))).toBe(false);
    w.noteMessage();
    expect(r.drain(() => undefined)).toBe(RING_CAPACITY);
    // the ring has room again, but input 1024 is not handled yet: 1025 must go by message, or the Worker would take it first
    expect(w.push(RING_CAPACITY + 1, 0, mouse(IN.MOVE, 3, 4))).toBe(false);
    w.noteMessage();
    r.messageHandled();
    expect(w.push(RING_CAPACITY + 2, 0, mouse(IN.MOVE, 5, 6))).toBe(false);
    w.noteMessage();
    r.messageHandled();
    r.messageHandled();
    expect(w.push(RING_CAPACITY + 3, 0, mouse(IN.MOVE, 7, 8))).toBe(true);
    const seen: number[] = [];
    r.drain((x) => seen.push(x.seq));
    expect(seen).toEqual([RING_CAPACITY + 3]);
    expect(w.fullCount).toBe(1);
  });
  it("decision 0280 (L1c, alpha11): the scheduler point takes mouse, key and display only; a syscmd (the task bar's restore) is not taken and stays first in the ring, with what follows it, for the IdleDriver", () => {
    const sab = newRingBuffer(),
      w = new RingWriter(sab),
      r = new RingReader(sab);
    const kinds: RawInput[] = [
      mouse(IN.MOVE, 5, 6),
      { k: 'key', kind: IN.KDOWN, vk: 0x41, scan: 0x1e, ext: 0 },
      { k: 'display', kind: IN.DISPLAY, width: 1920, height: 1080 },
      { k: 'syscmd', kind: IN.SYSCMD, lid: 14, cmd: 0xf120 },
      mouse(IN.BDOWN, 7, 8),
    ];
    kinds.forEach((ev, i) => w.push(i + 1, i, ev));
    const taken: string[] = [],
      idle: string[] = [];
    expect(
      r.drainN(16, (x) => {
        if (!takenAtSchedulerPoint(x.ev)) return false;
        taken.push(x.ev.k);
        return true;
      }),
    ).toBe(3);
    expect(taken).toEqual(['mouse', 'key', 'display']);
    expect(r.pending).toBe(2);
    expect(
      r.drain((x) => {
        idle.push(x.ev.k);
      }),
    ).toBe(2);
    expect(idle).toEqual(['syscmd', 'mouse']);
    for (const ev of kinds) expect(takenAtSchedulerPoint(ev)).toBe(ev.k !== 'syscmd');
  });
  it("decision 0280: drainN stops at a record that `fn` refuses (returns false): it and the records behind it stay in the ring, in order, for the idle path (the task bar's syscmd is not taken by the scheduler point)", () => {
    const sab = newRingBuffer(),
      w = new RingWriter(sab),
      r = new RingReader(sab);
    for (let i = 1; i <= 4; i++) w.push(i, i, mouse(IN.MOVE, i, i));
    const a: number[] = [],
      b: number[] = [];
    expect(
      r.drainN(16, (x) => {
        if (x.seq === 3) return false;
        a.push(x.seq);
        return true;
      }),
    ).toBe(2);
    expect(a).toEqual([1, 2]);
    expect(r.pending).toBe(2);
    expect(
      r.drain((x) => {
        b.push(x.seq);
      }),
    ).toBe(2);
    expect(b).toEqual([3, 4]);
  });
  it('decision 0280: drainN hands at most `max` records, in order, and leaves the rest for the next look (the runtime takes 16 at a scheduler point)', () => {
    const sab = newRingBuffer(),
      w = new RingWriter(sab),
      r = new RingReader(sab);
    for (let i = 0; i < 40; i++) w.push(i + 1, i, mouse(IN.MOVE, i, i));
    const a: number[] = [],
      b: number[] = [];
    expect(r.drainN(16, (x) => a.push(x.seq))).toBe(16);
    expect(r.pending).toBe(24);
    expect(r.drainN(100, (x) => b.push(x.seq))).toBe(24);
    expect(a).toEqual(Array.from({ length: 16 }, (_, k) => k + 1));
    expect(b).toEqual(Array.from({ length: 24 }, (_, k) => k + 17));
    expect(
      r.drainN(16, () => {
        throw new Error('nothing is left');
      }),
    ).toBe(0);
    expect(
      r.drainN(0, () => {
        throw new Error('max 0 takes nothing');
      }),
    ).toBe(0);
  });
  it("a waiting Reader is woken by the writer's notify, and a record already in the ring is not waited for", async () => {
    const sab = newRingBuffer(),
      w = new RingWriter(sab),
      r = new RingReader(sab);
    const pending = r.waitForWrite();
    expect(w.notify()).toBe(1);
    expect(await pending).toBe('ok');
    expect(w.notify()).toBe(0);
    w.push(1, 0, mouse(IN.MOVE, 1, 2));
    expect(await r.waitForWrite()).toBe('ok');
    expect(r.pending).toBe(1);
  });
});

describe('the input ring: text (issue #1947)', () => {
  it('carries the text units of an operation in order, with the operation, the code unit and the first flag', () => {
    const sab = newRingBuffer(),
      w = new RingWriter(sab),
      r = new RingReader(sab);
    const evs: RawInput[] = [
      { k: 'text', kind: IN.TEXT, op: 1, unit: 0x65e5, first: true },
      { k: 'text', kind: IN.TEXT, op: 1, unit: 0xd842, first: false },
      { k: 'text', kind: IN.TEXT, op: 3, unit: 0, first: true },
    ];
    evs.forEach((ev, i) => expect(w.push(i + 1, 2.5 + i, ev)).toBe(true));
    const got: RawInput[] = [];
    r.drain((rec) => {
      expect(takenAtSchedulerPoint(rec.ev)).toBe(true);
      got.push(rec.ev);
    });
    expect(got).toEqual(evs);
  });
  it('a text record behind a syscmd waits in the ring with it, for the idle', () => {
    const sab = newRingBuffer(),
      w = new RingWriter(sab),
      r = new RingReader(sab);
    const text: RawInput = { k: 'text', kind: IN.TEXT, op: 2, unit: 0xff21, first: true };
    w.push(1, 0, { k: 'syscmd', kind: IN.SYSCMD, lid: 3, cmd: SC.CLOSE });
    w.push(2, 0, text);
    const got: RingRecord[] = [];
    expect(r.drainN(Infinity, (rec) => (takenAtSchedulerPoint(rec.ev) ? (got.push(rec), true) : false))).toBe(0);
    expect(got).toEqual([]);
    expect(r.pending).toBe(2);
  });
});

// Issue #2252: a relative motion (MOVE_REL, under Pointer Lock) is a distance, not a point: its signed x and y go through the ring unchanged
describe('the input ring: relative motion (issue #2252)', () => {
  it('carries MOVE_REL with its signed distance, in order with the other mouse records', () => {
    const sab = newRingBuffer(),
      w = new RingWriter(sab),
      r = new RingReader(sab);
    const evs: RawInput[] = [
      { k: 'mouse', kind: IN.MOVE_REL, x: -60, y: 20, data: 0 },
      { k: 'mouse', kind: IN.MOVE, x: 1000, y: 560, data: 0 },
      { k: 'mouse', kind: IN.MOVE_REL, x: 0, y: -1, data: 0 },
    ];
    evs.forEach((e, i) => expect(w.push(i + 1, 2.5, e)).toBe(true));
    const got: RawInput[] = [];
    expect(r.drain((x) => got.push(x.ev))).toBe(3);
    expect(got).toEqual(evs);
  });
});
