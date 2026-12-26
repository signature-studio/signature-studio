import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  DATA_OFFSET,
  makeRingBuffer,
  readCounters,
  readWorkletTelemetry,
  W,
  ringBytes,
  STATE_OPEN,
  STATE_PLAYING,
} from '../../src/audio/ring-layout.ts';
import { UnderrunStats } from '../../src/audio/underrun.ts';
import { PageAudio } from '../../src/audio/page-audio.ts';
import { StandInCounters } from '../../src/audio/soft-sink.ts';
import { makeAudioSabState, publishPlanar, type AudioSabState } from '../../src/audio/transport-sab.ts';

// The real AudioWorkletProcessor source (src/audio/ss-out.worklet.js) is evaluated here with a minimal AudioWorkletGlobalScope, and process() is driven with a scripted ring. Nothing is re-implemented in the test:
// what it checks is what the worklet counts.
const SRC = fs.readFileSync(
  path.join(path.dirname(fileURLToPath(import.meta.url)), '../../src/audio/ss-out.worklet.js'),
  'utf8',
);
const CAP = 4096,
  RATE = 44100;

interface Proc {
  process(inputs: unknown[], outputs: Float32Array[][]): boolean;
  port: { posted: Record<string, number>[] };
}
function makeProc(ring: SharedArrayBuffer = makeRingBuffer(CAP, RATE)): {
  proc: Proc;
  sab: SharedArrayBuffer;
  h: Int32Array;
  d: Float32Array;
  scope: { currentFrame: number; currentTime: number };
} {
  const sab = ring;
  const scope = { currentFrame: 0, currentTime: 0 };
  class Base {
    port = {
      posted: [] as Record<string, number>[],
      postMessage(m: Record<string, number>) {
        this.posted.push(m);
      },
    };
  }
  let Registered: new (o: unknown) => Proc = undefined as never;
  // currentFrame / currentTime are globals of the worklet scope: provide them as getters on a function scope object through `with`-free code by wrapping the source
  // oxlint-disable-next-line typescript/no-implied-eval -- AudioWorklet script loaded into synthetic global scope in unit test
  const wrapped = new Function(
    'AudioWorkletProcessor',
    'registerProcessor',
    'sampleRate',
    'scope',
    `
    Object.defineProperty(globalThis, 'currentFrame', { get: () => scope.currentFrame, configurable: true });
    Object.defineProperty(globalThis, 'currentTime', { get: () => scope.currentTime, configurable: true });
    ${SRC}`,
  );
  wrapped(
    Base,
    (_name: string, c: new (o: unknown) => Proc) => {
      Registered = c;
    },
    RATE,
    scope,
  );
  const proc = new Registered({ processorOptions: { sab, dataOffset: DATA_OFFSET, cap: CAP } });
  return { proc, sab, h: new Int32Array(sab, 0, 32), d: new Float32Array(sab, DATA_OFFSET, CAP * 2), scope };
}

/** one quantum of 128 frames; the clock advances like the audio thread's */
function quantum(t: ReturnType<typeof makeProc>): { L: Float32Array; R: Float32Array } {
  const L = new Float32Array(128),
    R = new Float32Array(128);
  t.proc.process([], [[L, R]]);
  t.scope.currentFrame += 128;
  t.scope.currentTime = t.scope.currentFrame / RATE;
  return { L, R };
}
/** the engine publishes `n` frames starting at the current WR, with value v (L) and -v (R) */
function publish(t: ReturnType<typeof makeProc>, n: number, v: number): void {
  const wr = Atomics.load(t.h, W.WR) >>> 0;
  for (let i = 0; i < n; i++) {
    const p = ((wr + i) & (CAP - 1)) * 2;
    t.d[p] = v;
    t.d[p + 1] = -v;
  }
  Atomics.store(t.h, W.WR, (wr + n) | 0);
}
const set = (t: ReturnType<typeof makeProc>, state: number): void => {
  Atomics.store(t.h, W.STATE, state);
};
const stats = (t: ReturnType<typeof makeProc>): UnderrunStats =>
  new UnderrunStats(readCounters(t.h), { peak: 0, rms: 0 });

describe('the AudioWorklet counts what the output lacked (decision 0175)', () => {
  it("ring layout: the size of the ring and the header words the engine's own JavaScript uses (RD 0, WR 1, STATE 2) are where decision 0139 put them", () => {
    expect(ringBytes(CAP)).toBe(256 + CAP * 8 + CAP);
    expect([W.RD, W.WR, W.STATE, W.RATE, W.CAP, W.MAGIC, W.VERSION]).toEqual([0, 1, 2, 3, 4, 5, 6]);
    expect([
      W.Q_TOTAL,
      W.Q_PLAYING,
      W.UR_QUANTA,
      W.UR_FRAMES,
      W.FILL_MIN,
      W.FILL_MAX,
      W.PUBLISHES,
      W.PUBLISHED_FRAMES,
      W.SKIPPED_FRAMES,
    ]).toEqual([8, 9, 10, 11, 12, 13, 14, 15, 16]);
    expect([W.ASIO_LEAD, W.GAP_FRAMES]).toEqual([29, 30]);
    expect(() => makeRingBuffer(1000, RATE)).toThrow();
  });

  it('a block the engine published after a gap: the gap is silence the output plays, counted as underrun quanta when the output plays it, and counted in GAP_FRAMES', () => {
    const t = makeProc();
    set(t, STATE_PLAYING);
    const mem = new ArrayBuffer(0x4000);
    const tx = makeAudioSabState({ sab: t.sab, cap: CAP, dataOffset: DATA_OFFSET });
    const publishAt = (first: number, n: number, v: number): void => {
      new Float32Array(mem, 0x1000, n).fill(v);
      new Float32Array(mem, 0x2000, n).fill(-v);
      publishPlanar(tx, mem, 0x1000, 0x2000, n, first);
    };
    publishAt(0, 256, 0.25);
    quantum(t);
    quantum(t);
    publishAt(512, 128, 0.5); // frames 256..511 were not published in time
    expect(Atomics.load(t.h, W.GAP_FRAMES)).toBe(256);
    expect(quantum(t).L[0]).toBe(0);
    expect(quantum(t).R[127]).toBe(0);
    expect(quantum(t).L[0]).toBe(0.5);
    const c = readCounters(t.h);
    expect([c.rd, c.urQuanta, c.urFrames, c.urSteady, c.playing]).toEqual([640, 2, 256, 2, 5]);
  });

  it('while the device is not playing the output is silence, RD does not move and nothing is counted as an underrun', () => {
    const t = makeProc();
    set(t, STATE_OPEN);
    for (let i = 0; i < 10; i++) quantum(t);
    const c = readCounters(t.h);
    expect(c.quanta).toBe(10);
    expect(c.playing).toBe(0);
    expect(c.urQuanta).toBe(0);
    expect(c.rd).toBe(0);
  });

  it('a fully fed playing stream has 0 underrun quanta, plays the published frames as they are and counts the non-silent quanta', () => {
    const t = makeProc();
    set(t, STATE_PLAYING);
    publish(t, 1024, 0.25);
    for (let i = 0; i < 8; i++) {
      const o = quantum(t);
      expect(o.L[0]).toBe(0.25);
      expect(o.R[127]).toBe(-0.25);
    }
    const s = stats(t);
    expect(s.c.playing).toBe(8);
    expect(s.total).toBe(0);
    expect(s.p3).toBe(0);
    expect(s.c.nonSilent).toBe(8);
    expect(s.c.rd).toBe(1024);
    expect(s.c.warm).toBe(true);
  });

  it('a published block of exactly one quantum is complete; one frame less is an underrun quantum with 1 missing frame (the rest of the quantum is silence)', () => {
    const t = makeProc();
    set(t, STATE_PLAYING);
    publish(t, 128, 0.5);
    quantum(t);
    expect(readCounters(t.h).urQuanta).toBe(0);
    publish(t, 127, 0.5);
    const o = quantum(t);
    const c = readCounters(t.h);
    expect(c.urQuanta).toBe(1);
    expect(c.urFrames).toBe(1);
    expect(o.L[126]).toBe(0.5);
    expect(o.L[127]).toBe(0);
    expect(c.urSteady).toBe(1); // warm after the first complete quantum
  });

  it('the output is a timeline: RD advances by 128 on an underrun too, and frames published late for a passed position are not played', () => {
    const t = makeProc();
    set(t, STATE_PLAYING);
    for (let i = 0; i < 5; i++) quantum(t); // nothing published: 5 underruns, all warm-up
    expect(readCounters(t.h).rd).toBe(640);
    const c = readCounters(t.h);
    expect(c.urQuanta).toBe(5);
    expect(c.urStartup).toBe(5);
    expect(c.urSteady).toBe(0);
    expect(c.warm).toBe(false);
    expect(c.urRuns).toBe(1);
    expect(c.urMaxRun).toBe(5);
    expect(c.urCurRun).toBe(5);
  });

  it('warm-up: the underruns before the first complete quantum are counted apart; after it every underrun is a steady one', () => {
    const t = makeProc();
    set(t, STATE_PLAYING);
    quantum(t);
    quantum(t); // 2 startup underruns
    publish(t, 256, 0.1);
    quantum(t); // here WR = 256 and RD = 256: the engine published for frames the output has passed -> underrun too
    const c1 = readCounters(t.h);
    expect(c1.urStartup).toBe(3);
    // the engine catches up: it publishes ahead of the output timeline
    publish(t, 1024, 0.1);
    quantum(t);
    expect(readCounters(t.h).warm).toBe(true);
    expect(readCounters(t.h).urSteady).toBe(0);
    expect(readCounters(t.h).urFirstAfterWarm).toBe(0);
  });

  it('episodes: a maximal run of consecutive underrun quanta is one episode, the longest run is kept, and the run that is going on is visible', () => {
    const t = makeProc();
    set(t, STATE_PLAYING);
    publish(t, 4000, 0.1);
    for (let i = 0; i < 6; i++) quantum(t); // 6 complete
    // drain: no more frames; then a run of 3 underruns
    const rd = Atomics.load(t.h, W.RD) >>> 0;
    Atomics.store(t.h, W.WR, rd | 0);
    for (let i = 0; i < 3; i++) quantum(t);
    let c = readCounters(t.h);
    expect([c.urQuanta, c.urRuns, c.urMaxRun, c.urCurRun, c.urSteady, c.urSteadyRuns, c.urSteadyMaxRun]).toEqual([
      3, 1, 3, 3, 3, 1, 3,
    ]);
    expect(c.urFirstAfterWarm).toBe(7); // the 7th quantum of the playing state
    publish(t, 4000, 0.1);
    for (let i = 0; i < 4; i++) quantum(t);
    c = readCounters(t.h);
    expect(c.urCurRun).toBe(0);
    // a second, shorter run
    Atomics.store(t.h, W.WR, (Atomics.load(t.h, W.RD) >>> 0) | 0);
    quantum(t);
    quantum(t);
    publish(t, 4000, 0.1);
    quantum(t);
    c = readCounters(t.h);
    expect([c.urQuanta, c.urRuns, c.urMaxRun, c.urSteadyRuns, c.urSteadyMaxRun]).toEqual([5, 2, 3, 2, 3]);
  });

  it('silent and non-silent quanta are told apart, and telemetry is written to SAB with zero port.postMessage allocations during playback', () => {
    const t = makeProc();
    set(t, STATE_PLAYING);
    publish(t, 128, 0);
    quantum(t);
    publish(t, 128, 0.5);
    quantum(t);
    const c = readCounters(t.h);
    expect(c.playing).toBe(2);
    expect(c.nonSilent).toBe(1);
    expect(stats(t).silentQuanta).toBe(1);
    // Zero real-time port.postMessage object allocations during normal playback
    expect(t.proc.port.posted.length).toBe(0);
    const telem = readWorkletTelemetry(t.sab, false);
    expect(telem.peak).toBe(0.5);
    expect(telem.samplesN).toBe(256);
    expect(telem.sumSq).toBeCloseTo(2 * 0.25 * 128, 6); // L = 0.5 and R = -0.5 over 128 frames
    expect(Atomics.load(t.h, W.RD_OWNER)).toBe(1);
  });

  it('FILL_MIN is negative when the engine is behind the output timeline', () => {
    const t = makeProc();
    set(t, STATE_PLAYING);
    for (let i = 0; i < 3; i++) quantum(t);
    expect(readCounters(t.h).fillMin).toBe(-256); // the signed fill at the three quanta: 0, -128, -256
    expect(readCounters(t.h).fillMax).toBe(0);
  });

  it('SAB telemetry tracks the smallest fill in each polling window and resets cleanly on readWorkletTelemetry(sab, true)', () => {
    const t = makeProc();
    set(t, STATE_PLAYING);
    publish(t, 1000, 0.1);
    quantum(t); // fill 1000
    expect(readWorkletTelemetry(t.sab, true).fmin).toBe(1000);
    publish(t, 400, 0.1);
    quantum(t); // fill 1272
    quantum(t); // fill 1144
    expect(readWorkletTelemetry(t.sab, true).fmin).toBe(1144);
    quantum(t); // fill 1016
    expect(readWorkletTelemetry(t.sab, true).fmin).toBe(1016);
    expect(t.proc.port.posted.length).toBe(0);
  });

  it('capture: on request the worklet copies N frames from the first non-zero sample on, once, and says whether every frame of them was there', () => {
    const t = makeProc();
    set(t, STATE_PLAYING);
    const port = t.proc.port as unknown as {
      onmessage: (ev: { data: unknown }) => void;
      posted: Record<string, unknown>[];
    };
    port.onmessage({ data: { cmd: 'capture', frames: 200 } });
    publish(t, 128, 0); // silence first
    quantum(t);
    publish(t, 64, 0);
    publish(t, 64, 0.5); // the first 64 frames of this quantum are silent, then 0.5
    quantum(t);
    expect(port.posted.some((m) => m.capture)).toBe(false); // 64 of 200 frames so far
    publish(t, 256, 0.25);
    quantum(t);
    quantum(t);
    const cap = port.posted.filter((m) => m.capture);
    expect(cap.length).toBe(1);
    const buf = cap[0]!.capture as Float32Array;
    expect(buf.length).toBe(400);
    expect(buf[0]).toBe(0.5);
    expect(buf[1]).toBe(-0.5);
    expect(buf[2 * 63]).toBe(0.5);
    expect(buf[2 * 64]).toBe(0.25);
    expect(cap[0]!.valid).toBe(true);
    expect(cap[0]!.validFrames).toBe(200);
    expect(cap[0]!.firstFrame).toBe(128 + 64);
    for (let i = 0; i < 4; i++) quantum(t);
    expect(port.posted.filter((m) => m.capture).length).toBe(1); // once
  });

  it('capture: a missing frame inside the stretch makes it invalid', () => {
    const t = makeProc();
    set(t, STATE_PLAYING);
    const port = t.proc.port as unknown as {
      onmessage: (ev: { data: unknown }) => void;
      posted: Record<string, unknown>[];
    };
    port.onmessage({ data: { cmd: 'capture', frames: 300 } });
    publish(t, 128, 0.5);
    quantum(t);
    quantum(t); // nothing published: an underrun inside the stretch
    publish(t, 1000, 0.5);
    quantum(t);
    quantum(t);
    const cap = port.posted.filter((m) => m.capture);
    expect(cap.length).toBe(1);
    expect(cap[0]!.valid).toBe(false);
    expect(cap[0]!.validFrames).toBe(128); // the first quantum was complete; the frames after the missing ones are not aligned
  });

  it("capture with timeline (decision 0211): the frames the engine had not delivered are copied as silence, so the copy keeps the output's time axis; it is still marked invalid", () => {
    const t = makeProc();
    set(t, STATE_PLAYING);
    const port = t.proc.port as unknown as {
      onmessage: (ev: { data: unknown }) => void;
      posted: Record<string, unknown>[];
    };
    port.onmessage({ data: { cmd: 'capture', frames: 512, timeline: true } });
    publish(t, 128, 0.5);
    quantum(t); // frames 0..127: sound
    quantum(t); // frames 128..255: missing (silence on the time axis)
    publish(t, 384, 0.25); // the engine is late: positions 128..511, of which 128..255 have been played already
    quantum(t);
    quantum(t); // frames 256..511: sound again
    const cap = port.posted.filter((m) => m.capture);
    expect(cap.length).toBe(1);
    const buf = cap[0]!.capture as Float32Array;
    expect(buf.length).toBe(1024);
    expect(buf[0]).toBe(0.5);
    expect(buf[2 * 127]).toBe(0.5);
    expect(buf[2 * 128]).toBe(0); // the gap
    expect(buf[2 * 255]).toBe(0);
    expect(buf[2 * 256]).toBe(0.25); // aligned with the time axis, not shifted into the gap
    expect(buf[2 * 511]).toBe(0.25);
    expect(cap[0]!.valid).toBe(false);
    expect(cap[0]!.validFrames).toBe(128);
  });

  it('UnderrunStats: seconds, share and the number P3 shows (the steady count)', () => {
    const t = makeProc();
    set(t, STATE_PLAYING);
    publish(t, 128 * 10, 0.1);
    for (let i = 0; i < 10; i++) quantum(t);
    for (let i = 0; i < 5; i++) quantum(t);
    const s = stats(t);
    expect(s.total).toBe(5);
    expect(s.p3).toBe(5);
    expect(s.share).toBeCloseTo(5 / 15, 9);
    expect(s.playingSeconds).toBeCloseTo((15 * 128) / RATE, 9);
    expect(s.steadyMissingSeconds).toBeCloseTo((5 * 128) / RATE, 9);
  });
});

describe('the holes the output plays are counted (decision 0175, S-ur-hole)', () => {
  /** the engine's own writer (transport-sab.ts) publishes `n` frames at `first`: L = v, R = -v */
  const feed = (tx: AudioSabState, mem: ArrayBuffer, first: number, n: number, v: number): void => {
    new Float32Array(mem, 0, n).fill(v);
    new Float32Array(mem, CAP * 4, n).fill(-v);
    publishPlanar(tx, mem, 0, CAP * 4, n, first);
  };
  const memOf = (): ArrayBuffer => new ArrayBuffer(CAP * 8);

  it('no hole: frames published in order, through a ring wrap, are played and no quantum is counted', () => {
    const t = makeProc();
    const tx = makeAudioSabState({ sab: t.sab, cap: CAP, dataOffset: DATA_OFFSET });
    const mem = memOf();
    set(t, STATE_OPEN);
    feed(tx, mem, 0, 1024, 0.25);
    set(t, STATE_PLAYING);
    for (let i = 0; i < 40; i++) {
      feed(tx, mem, Atomics.load(t.h, W.WR) >>> 0, 128, 0.25);
      quantum(t);
    }
    const c = readCounters(t.h);
    expect([c.playing, c.urQuanta, c.urFrames, c.urSteady, c.warm]).toEqual([40, 0, 0, 0, true]);
    expect(c.rd).toBe(40 * 128);
  });

  it('a hole: frames the engine did not publish while the device was not playing are counted when the output plays them, not taken for published frames', () => {
    const t = makeProc();
    const tx = makeAudioSabState({ sab: t.sab, cap: CAP, dataOffset: DATA_OFFSET });
    const mem = memOf();
    set(t, STATE_OPEN);
    feed(tx, mem, 512, 512, 0.5); // frames 0..511 were skipped
    set(t, STATE_PLAYING);
    for (let i = 0; i < 4; i++) quantum(t);
    let c = readCounters(t.h);
    expect([c.urQuanta, c.urFrames, c.urStartup, c.warm]).toEqual([4, 512, 4, false]);
    const o = quantum(t); // frames 512..639 were published
    expect(o.L[0]).toBe(0.5);
    c = readCounters(t.h);
    expect([c.urQuanta, c.urFrames, c.warm]).toEqual([4, 512, true]);
  });

  it('output delay: the device starts after the engine published ahead; the holes in front of the output are counted, and a publish over them (through a ring wrap) is not', () => {
    const t = makeProc();
    const tx = makeAudioSabState({ sab: t.sab, cap: CAP, dataOffset: DATA_OFFSET });
    const mem = memOf();
    set(t, STATE_OPEN);
    feed(tx, mem, 1024, 512, 0.5); // the output starts 1024 frames behind the engine's timeline
    set(t, STATE_PLAYING);
    for (let i = 0; i < 8; i++) quantum(t);
    expect(readCounters(t.h).urQuanta).toBe(8);
    feed(tx, mem, 1536, 3072, 0.25); // reaches the slots of frames 0..511 again (the ring is 4096 frames)
    for (let i = 0; i < 28; i++) quantum(t);
    const c = readCounters(t.h);
    expect([c.rd, c.urQuanta, c.urFrames, c.urSteady, c.warm]).toEqual([4608, 8, 1024, 0, true]);
  });
});

/** the counters the parity tests compare: the read cursor, the quanta, the underruns and the warm-up */
const view = (h: Int32Array): number[] => {
  const c = readCounters(h);
  return [
    c.rd,
    c.quanta,
    c.playing,
    c.urQuanta,
    c.urFrames,
    c.urRuns,
    c.urMaxRun,
    c.urCurRun,
    c.urStartup,
    c.urFirstAfterWarm,
    c.urSteady,
    c.urSteadyRuns,
    c.urSteadyMaxRun,
    c.warm ? 1 : 0,
  ];
};

describe('the stand-in consumer counts what the worklet counts on the same ring (decision 0175, no gesture)', () => {
  it('quantum by quantum, with the same publishes and the same read cursor, the stand-in writes the counters the worklet writes', () => {
    const t = makeProc();
    set(t, STATE_PLAYING);
    const h2 = new Int32Array(makeRingBuffer(CAP, RATE), 0, 32);
    Atomics.store(h2, W.STATE, STATE_PLAYING);
    const stand = new StandInCounters(h2);
    const pattern = [600, 0, 0, 0, 0, 0, 400, 0, 0, 0, 0, 0, 0, 500, 0, 0, 0, 0, 0, 0];
    for (let i = 0; i < 80; i++) {
      publish(t, pattern[i % pattern.length]!, 0.1);
      Atomics.store(h2, W.WR, Atomics.load(t.h, W.WR));
      quantum(t);
      stand.span(Atomics.load(h2, W.RD) >>> 0, 128);
      Atomics.add(h2, W.RD, 128);
    }
    expect(view(h2)).toEqual(view(t.h));
    const c = readCounters(h2);
    expect(c.urQuanta).toBeGreaterThan(0);
    expect(c.urSteady).toBeGreaterThan(0);
    expect(c.playing - c.urQuanta).toBeGreaterThan(0);
  });

  it('with holes (frames the engine skipped while the device was not playing): the stand-in counts the holes the worklet counts, on the same ring', () => {
    const t = makeProc();
    const tx = makeAudioSabState({ sab: t.sab, cap: CAP, dataOffset: DATA_OFFSET });
    const mem = new ArrayBuffer(CAP * 8);
    set(t, STATE_OPEN);
    new Float32Array(mem, 0, 512).fill(0.5);
    new Float32Array(mem, CAP * 4, 512).fill(-0.5);
    publishPlanar(tx, mem, 0, CAP * 4, 512, 512); // frames 0..511 skipped (holes), 512..1023 published
    set(t, STATE_PLAYING);
    const h2 = new Int32Array(makeRingBuffer(CAP, RATE), 0, 32);
    Atomics.store(h2, W.STATE, STATE_PLAYING);
    Atomics.store(h2, W.WR, Atomics.load(t.h, W.WR));
    new Uint8Array(h2.buffer, DATA_OFFSET + CAP * 8, CAP).set(new Uint8Array(t.sab, DATA_OFFSET + CAP * 8, CAP));
    const stand = new StandInCounters(h2);
    for (let i = 0; i < 10; i++) {
      quantum(t);
      stand.span(Atomics.load(h2, W.RD) >>> 0, 128);
      Atomics.add(h2, W.RD, 128);
    }
    const c = readCounters(t.h);
    expect([c.urQuanta, c.urFrames, c.urStartup, c.urSteady]).toEqual([6, 768, 4, 2]); // the holes 0..511, and 1024..1279 not yet published
    expect(view(h2)).toEqual(view(t.h));
  });
});

describe('the default path: the page reads the underruns the worklet counted on the ring it owns (decision 0175)', () => {
  it('an engine that stalls while the output plays is counted in underrunQuanta (the number perf-gate reads), and the count stops when the engine delivers again', () => {
    const a = new PageAudio({ workletUrl: '/w.js', capFrames: CAP });
    const t = makeProc(a.sab);
    const tx = makeAudioSabState({ sab: t.sab, cap: CAP, dataOffset: DATA_OFFSET });
    const mem = new ArrayBuffer(CAP * 8);
    // the engine publishes up to `until` (its write cursor only moves forward)
    const publishUpTo = (until: number): void => {
      const wr = Atomics.load(t.h, W.WR) >>> 0;
      if (until <= wr) return;
      const n = until - wr;
      new Float32Array(mem, 0, n).fill(0.25);
      new Float32Array(mem, CAP * 4, n).fill(-0.25);
      publishPlanar(tx, mem, 0, CAP * 4, n, wr);
    };
    set(t, STATE_PLAYING);
    for (let q = 0; q < 20; q++) {
      // two quanta ahead of the output, except for quanta 8..12, while the engine is stalled
      if (q < 8 || q >= 13) publishUpTo(readCounters(t.h).rd + 256);
      quantum(t);
    }
    const d = a.detail();
    expect([d.quantaWhilePlaying, d.underrunQuanta, d.underrunQuantaSinceFirstIdle]).toEqual([20, 4, null]);
    expect([d.episodes, d.longestRunQuanta]).toEqual([1, 4]);
    expect(d.underrunQuanta).toBe(readCounters(t.h).urQuanta);
    expect(readCounters(t.h).urSteady).toBe(4); // warm after quantum 0: every one of the four is after warm-up
  });

  it("a gap the engine fills with silence while the output plays is counted in underrunQuanta, when the output plays it (not hidden behind the engine's fill)", () => {
    const a = new PageAudio({ workletUrl: '/w.js', capFrames: CAP });
    const t = makeProc(a.sab);
    const tx = makeAudioSabState({ sab: t.sab, cap: CAP, dataOffset: DATA_OFFSET });
    const mem = new ArrayBuffer(CAP * 8);
    new Float32Array(mem, 0, 256).fill(0.25);
    new Float32Array(mem, CAP * 4, 256).fill(-0.25);
    set(t, STATE_PLAYING);
    publishPlanar(tx, mem, 0, CAP * 4, 256, 0);
    quantum(t);
    quantum(t); // frames 0..255 played in time
    publishPlanar(tx, mem, 0, CAP * 4, 128, 512); // frames 256..511 were not published in time: the engine fills them with silence
    expect(Atomics.load(t.h, W.GAP_FRAMES)).toBe(256);
    expect(quantum(t).L[0]).toBe(0); // the output plays the gap as silence
    quantum(t);
    expect(quantum(t).L[0]).toBe(0.25);
    const d = a.detail();
    expect([d.quantaWhilePlaying, d.underrunQuanta, d.episodes, d.longestRunQuanta]).toEqual([5, 2, 1, 2]);
    expect(d.underrunQuanta).toBe(readCounters(t.h).urQuanta);
  });

  it('the counted underruns are not reset by a read of the detail: the same stall read twice gives the same count', () => {
    const a = new PageAudio({ workletUrl: '/w.js', capFrames: CAP });
    const t = makeProc(a.sab);
    set(t, STATE_PLAYING);
    publish(t, 128, 0.5);
    quantum(t);
    quantum(t); // nothing published: one underrun
    expect(a.detail().underrunQuanta).toBe(1);
    expect(a.detail().underrunQuanta).toBe(1);
    quantum(t);
    expect(a.detail().underrunQuanta).toBe(2);
  });
});
