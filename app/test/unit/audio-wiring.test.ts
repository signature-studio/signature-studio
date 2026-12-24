import { describe, expect, it, vi } from 'vitest';
import { onAudioMessage, setAsioStatsReader, stopAudioReport } from '../../src/audio/worker-hook.ts';
import { AUDIO, installAudio } from '../../src/audio/install.ts';
import { PageAudio } from '../../src/audio/page-audio.ts';
import { DATA_OFFSET, IN_W, IN_WORDS, W, WORDS } from '../../src/audio/ring-layout.ts';

// install.ts imports the worklet with ?url, which vitest's node environment resolves like vite does; the module is loaded for AUDIO only.
describe('audio wiring (decision 0175): the constants and the messages between the page, the Worker and the engine', () => {
  it("the ring is a constant (decision 0243: no URL parameter): the engine's own 32,768-frame ring; the rate is the browser default, not a constant", () => {
    expect(AUDIO).toEqual({ capFrames: 32768 });
  });

  it('the page gives the Worker the ring (the init message carries the SharedArrayBuffer, its capacity and the data offset)', () => {
    const a = new PageAudio({ capFrames: 8192, workletUrl: '/w.js', workerReportMs: 500 });
    const m = a.initMessage();
    expect(m.cmd).toBe('audio-init');
    expect(m.sab).toBe(a.sab);
    expect(m.cap).toBe(8192);
    expect(m.dataOffset).toBe(DATA_OFFSET);
    expect(m.reportMs).toBe(500);
    expect('leadMs' in m).toBe(false); // the lead is the engine's own constant (60 ms), not a message
  });

  it("the context's rate (the browser default, 48 kHz here) is the rate of both rings and of the init message, and the Worker hook keeps it for the engine", () => {
    vi.stubGlobal(
      'AudioContext',
      class {
        readonly sampleRate = 48000;
      },
    );
    try {
      const a = new PageAudio({ capFrames: 4096, workletUrl: '/w.js' });
      expect(a.initMessage().sampleRate).toBe(0); // no context yet: the engine takes its own default
      a.openContext();
      const m = a.initMessage();
      expect(m.sampleRate).toBe(48000);
      expect(a.opts.sampleRate).toBe(48000); // the rate the capture probe reads
      expect(new Int32Array(a.sab, 0, WORDS)[W.RATE]).toBe(48000);
      expect(new Int32Array(a.inSab, 0, IN_WORDS)[IN_W.RATE]).toBe(48000);
      const scope: { ssAudioSab?: { sampleRate?: number }; postMessage(m: unknown): void } = { postMessage() {} };
      expect(onAudioMessage(m, scope as never)).toBe(true);
      expect(scope.ssAudioSab?.sampleRate).toBe(48000);
    } finally {
      stopAudioReport();
      vi.unstubAllGlobals();
    }
  });

  it('installAudio makes the context before it posts the init message to the engine Worker, so the engine is given the device rate', () => {
    vi.stubGlobal(
      'AudioContext',
      class {
        readonly sampleRate = 48000;
      },
    );
    const sent: { cmd?: string; sampleRate?: number }[] = [];
    class EngineWorker {
      postMessage(m: unknown): void {
        sent.push(m as { cmd?: string; sampleRate?: number });
      }
      addEventListener(): void {}
    }
    const win = {
      SharedArrayBuffer,
      AudioContext: globalThis.AudioContext,
      AudioWorkletNode: class {},
      Worker: EngineWorker,
      setTimeout: vi.fn(),
      addEventListener: vi.fn(),
    };
    try {
      expect(installAudio(win as unknown as Window & typeof globalThis)).not.toBeNull();
      new (win.Worker as unknown as new (url: string, o: { name: string }) => EngineWorker)('engine.js', {
        name: 'ss-engine',
      });
      expect(sent[0]).toMatchObject({ cmd: 'audio-init', sampleRate: 48000 });
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("a context that cannot be made is the error status, and the stand-in consumer still moves RD at the guest's rate (the transport keeps going without an output)", async () => {
    vi.stubGlobal(
      'AudioContext',
      class {
        constructor() {
          throw new Error('no audio output device');
        }
      },
    );
    const a = new PageAudio({ capFrames: 4096, workletUrl: '/w.js' });
    try {
      a.openContext();
      expect(a.ctx).toBeNull();
      expect(a.statusKind()).toBe('error');
      await a.start();
      const internals = a as unknown as { sinkTimer: ReturnType<typeof setInterval> | null };
      expect(internals.sinkTimer).not.toBeNull();
      expect(a.statusKind()).toBe('error');
      expect(a.error).toContain('no audio output device');
      expect(a.initMessage().sampleRate).toBe(0);
      // the guest opens at its default rate and writes it with its state (ss_js_state): the stand-in moves RD at that rate
      Atomics.store(a.header, W.RATE, 44100);
      Atomics.store(a.header, W.STATE, 2);
      a.sink.tick(0);
      a.sink.tick(200);
      expect(a.sink.frames).toBe(8820);
    } finally {
      a.close();
      vi.unstubAllGlobals();
    }
  });

  it("the Worker hook sets globalThis.ssAudioSab for the engine's EM_JS and ignores every other message", () => {
    const scope: { ssAudioSab?: unknown; postMessage(m: unknown): void } = { postMessage() {} };
    const sab = new SharedArrayBuffer(DATA_OFFSET + 1024 * 8);
    expect(onAudioMessage({ cmd: 'init' }, scope as never)).toBe(false);
    expect(onAudioMessage({ cmd: 'start', sab, cap: 1024, dataOffset: DATA_OFFSET }, scope as never)).toBe(false); // a SharedArrayBuffer in another command is not the ring
    expect(scope.ssAudioSab).toBeUndefined();
    expect(onAudioMessage(null, scope as never)).toBe(false);
    expect(onAudioMessage({ cmd: 'audio-init', sab: new ArrayBuffer(8) }, scope as never)).toBe(false); // not shared
    expect(scope.ssAudioSab).toBeUndefined();
    expect(onAudioMessage({ cmd: 'audio-init', sab, cap: 1024, dataOffset: DATA_OFFSET }, scope as never)).toBe(true);
    expect(scope.ssAudioSab).toEqual({ sab, cap: 1024, dataOffset: DATA_OFFSET });
    const noLead: { ssAudioSab?: unknown; postMessage(m: unknown): void } = { postMessage() {} };
    onAudioMessage({ cmd: 'audio-init', sab, cap: 1024, dataOffset: DATA_OFFSET }, noLead as never);
    expect(noLead.ssAudioSab).toEqual({ sab, cap: 1024, dataOffset: DATA_OFFSET });
  });

  it('the Worker hook drains unlocks via splice(0) so telemetry never stalls at the 4,000-entry transport cap', () => {
    vi.useFakeTimers();
    try {
      const unlocks = [
        { first: 0, n: 4096, t: 1 },
        { first: 4096, n: 4096, t: 2 },
      ];
      const posted: Array<{ unlocks: unknown[] }> = [];
      const scope = {
        fleAudioWorkerState: () => ({ unlocks, waits: 0, publishes: 2, skipped: 0, gapFrames: 0, maxWaitDrift: 0 }),
        postMessage: (m: unknown) => {
          posted.push(m as { unlocks: unknown[] });
        },
      };
      const sab = new SharedArrayBuffer(DATA_OFFSET + 1024 * 8);
      onAudioMessage({ cmd: 'audio-init', sab, cap: 1024, dataOffset: DATA_OFFSET, reportMs: 100 }, scope as never);
      vi.advanceTimersByTime(100);
      expect(posted).toHaveLength(1);
      expect(posted[0]!.unlocks).toHaveLength(2);
      expect(unlocks).toHaveLength(0);
      unlocks.push({ first: 8192, n: 4096, t: 3 });
      vi.advanceTimersByTime(100);
      expect(posted).toHaveLength(2);
      expect(posted[1]!.unlocks).toEqual([{ first: 8192, n: 4096, t: 3 }]);
      expect(unlocks).toHaveLength(0);
    } finally {
      stopAudioReport();
      vi.useRealTimers();
    }
  });

  it('the ASIO counters reach the report through the reader the engine Worker registers (no global): the report carries what the reader returns, null once none is registered', () => {
    vi.useFakeTimers();
    try {
      const asio = { quanta: 4, avgPct: 2.5, p95Pct: 3, maxPct: 4, over50: 0, over80: 0, over100: 0, quantumMs: 2.9 };
      const posted: Array<{ asio: unknown }> = [];
      const scope = {
        fleAudioWorkerState: () => ({ unlocks: [], waits: 0, publishes: 1, skipped: 0, gapFrames: 0, maxWaitDrift: 0 }),
        postMessage: (m: unknown) => {
          posted.push(m as { asio: unknown });
        },
      };
      const sab = new SharedArrayBuffer(DATA_OFFSET + 1024 * 8);
      expect('fleAudioAsioStats' in globalThis).toBe(false);
      setAsioStatsReader(() => asio);
      onAudioMessage({ cmd: 'audio-init', sab, cap: 1024, dataOffset: DATA_OFFSET, reportMs: 100 }, scope as never);
      vi.advanceTimersByTime(100);
      expect(posted[0]!.asio).toEqual(asio);
      expect('fleAudioAsioStats' in globalThis).toBe(false);
      setAsioStatsReader(null);
      vi.advanceTimersByTime(100);
      expect(posted[1]!.asio).toBeNull();
    } finally {
      stopAudioReport();
      setAsioStatsReader(null);
      vi.useRealTimers();
    }
  });

  it("the page records the engine's pulses and the Worker's reports from the Worker's messages and nothing else", () => {
    const a = new PageAudio({ workletUrl: '/w.js' });
    let handler: (ev: MessageEvent) => void = () => {};
    const worker = {
      addEventListener: (_t: string, f: (ev: MessageEvent) => void) => {
        handler = f;
      },
      postMessage() {},
    } as unknown as Worker;
    a.watch(worker);
    handler({ data: { t: 'idle', n: 1 } } as MessageEvent);
    handler({ data: 'text' } as MessageEvent);
    handler({
      data: {
        type: 'audio-pulse',
        real: 1,
        epoch: 2,
        virt: 3,
        consumed: 4,
        written: 5,
        threads: [],
        mixer: -1,
        unlockCompute: { n: 0, sumMs: 0, maxMs: 0, over78: 0 },
      },
    } as MessageEvent);
    handler({
      data: {
        type: 'aud2-worker',
        at: 1,
        unlocks: [{ first: 0, n: 4096, t: 7 }],
        waits: 0,
        publishes: 1,
        skipped: 0,
        gapFrames: 0,
        maxWaitDrift: 0,
        pace: null,
      },
    } as MessageEvent);
    expect(a.pulses.length).toBe(1);
    expect(a.reports.length).toBe(1);
    expect(a.workerUnlocks).toEqual([{ first: 0, n: 4096, t: 7 }]);
  });

  it("the counters read from the ring are the worklet's: a fresh ring has no underruns and 0 playing quanta, P3 is 0 and the share is 0", () => {
    const a = new PageAudio({ workletUrl: '/w.js' });
    const u = a.underruns();
    expect(u.p3).toBe(0);
    expect(u.c.playing).toBe(0);
    expect(u.share).toBe(0);
    expect(u.level).toEqual({ peak: 0, rms: 0 });
    expect(a.fill()).toBe(0);
  });

  it("detail(): the counts per state of the device, since the first idle and over the last minute; the guest's transport is not visible to the page", () => {
    const a = new PageAudio({ workletUrl: '/w.js' });
    let handler: (ev: MessageEvent) => void = () => {};
    a.watch({
      addEventListener: (_t: string, f: (ev: MessageEvent) => void) => {
        handler = f;
      },
      postMessage() {},
    } as unknown as Worker);
    const h = a.header;
    const put = (i: number, v: number): void => {
      Atomics.store(h, i, v);
    };
    put(W.RATE, 44100); // the rate the guest opened the ring at
    put(W.STATE, 2);
    put(W.Q_TOTAL, 1000);
    put(W.Q_PLAYING, 800);
    put(W.UR_QUANTA, 700);
    put(W.UR_RUNS, 30);
    put(W.UR_MAXRUN, 90);
    put(W.NONSILENT_Q, 0);
    handler({ data: { t: 'idle', n: 1 } } as MessageEvent); // the first idle: the mark
    expect(a.marks['first-idle']?.c.urQuanta).toBe(700);
    put(W.UR_QUANTA, 700 + 5);
    put(W.Q_PLAYING, 900);
    put(W.Q_TOTAL, 1100);
    put(W.NONSILENT_Q, 40);
    const d = a.detail(performance.now());
    expect(d.deviceState).toBe('playing');
    expect(d.underrunQuanta).toBe(705);
    expect(d.underrunQuantaSinceFirstIdle).toBe(5);
    expect(d.underrunQuantaSinceFirstSound).toBeNull(); // no non-silent quantum yet
    expect(d.quantaWhileOpen).toBe(200);
    expect(d.quantaWhilePlaying).toBe(900);
    expect(d.episodes).toBe(30);
    expect(d.longestRunQuanta).toBe(90);
    expect(d.nonSilentQuanta).toBe(40);
    expect(d.playingSeconds).toBeCloseTo((900 * 128) / 44100, 6);
    (a as unknown as { onSample(x: object): void }).onSample({
      frame: 0,
      time: 0,
      rd: 0,
      wr: 0,
      state: 2,
      peak: 0.5,
      sumSq: 1,
      n: 128,
      nonSilent: 1,
      fmin: 100,
    });
    put(W.UR_QUANTA, 700 + 9);
    expect(a.detail().underrunQuantaSinceFirstSound).toBe(4); // the mark was made when the first non-silent post arrived (705 underruns by then)
    expect(a.marks['first-sound']?.c.urQuanta).toBe(705);
    handler({ data: { t: 'idle', n: 2 } } as MessageEvent); // only the first idle makes the mark
    expect(a.marks['first-idle']?.c.urQuanta).toBe(700);
  });

  it('the page does not ask for the microphone at boot: no guest request means no getUserMedia, whatever the input poll sees', () => {
    const getUserMedia = vi.fn();
    vi.stubGlobal('navigator', { mediaDevices: { getUserMedia } });
    try {
      const a = new PageAudio({ capFrames: 4096, workletUrl: '/w.js' });
      const scope: { ssAudioSab?: unknown; postMessage(m: unknown): void } = { postMessage() {} };
      onAudioMessage(a.initMessage(), scope as never);
      a.node = { connect: vi.fn() } as unknown as AudioWorkletNode;
      (a as unknown as { pollInputDriver(): void }).pollInputDriver();
      expect(a.micActive).toBe(false);
      expect(getUserMedia).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('close() (A-04: the engine has ended) closes the AudioContext and clears the output timers', () => {
    const a = new PageAudio({ capFrames: 8192, workletUrl: '/w.js', workerReportMs: 500 });
    const closed = vi.fn(() => Promise.resolve());
    a.ctx = { close: closed, state: 'running' } as unknown as AudioContext;
    const internals = a as unknown as { sinkTimer: ReturnType<typeof setInterval> | null };
    internals.sinkTimer = setInterval(() => undefined, 1000);
    a.close();
    expect(closed).toHaveBeenCalledTimes(1);
    expect(internals.sinkTimer).toBeNull();
  });
});
