import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  HZ_DEFAULT,
  HZ_WINDOW_MS,
  HzRecheck,
  STANDARD_HZ,
  applyHz,
  framePeriodMs,
  hzEnv,
  hzUpdate,
  measureFrameRate,
  measureStartHz,
  nextFrameDue,
  parseDwmLatch,
  roundToStandardHz,
  type FrameHost,
  type HzMeasurement,
  type StartPage,
} from '../../src/engine/hz.ts';

// a fake frame clock: `intervals(i)` is the time from frame i to frame i+1; `stopAfter` frames are delivered, then requestAnimationFrame goes quiet (a hidden tab); the timer fires when the fake time passes it
function fakeHost(
  intervals: (i: number) => number,
  stopAfter = Infinity,
): { host: FrameHost; time: () => number; timers: number } {
  let t = 1000,
    i = 0,
    frameCb: ((t: number) => void) | null = null,
    timerFn: (() => void) | null = null,
    timerAt = Infinity,
    timers = 0,
    cleared = 0;
  const host: FrameHost = {
    frame(cb) {
      frameCb = cb;
    },
    setTimer(fn, ms) {
      timerFn = fn;
      timerAt = t + ms;
      timers++;
      return 1;
    },
    clearTimer() {
      cleared++;
      timerFn = null;
      timerAt = Infinity;
    },
  };
  // drive: called by the test after measureFrameRate() to run the clock until the promise settles
  (host as unknown as { run: () => void }).run = () => {
    for (let guard = 0; guard < 100000 && frameCb; guard++) {
      if (i >= stopAfter) {
        t = timerAt;
        const f = timerFn;
        timerFn = null;
        frameCb = null;
        f?.();
        return;
      }
      const cb = frameCb;
      frameCb = null;
      cb(t);
      t += intervals(i++);
      if (timerFn && t >= timerAt) {
        const f = timerFn;
        timerFn = null;
        f();
        return;
      }
    }
    if (timerFn) {
      const f = timerFn;
      timerFn = null;
      f();
    } // the clock stood still: the give-up time comes by itself
  };
  return {
    host,
    time: () => t,
    get timers() {
      return timers - cleared;
    },
  };
}
const run = (h: FrameHost): void => (h as unknown as { run: () => void }).run();

describe('the engine environment (decision 0182)', () => {
  it('carries the SAME value for both variables, as decimal text', () => {
    expect(hzEnv(120)).toEqual({ SS_DWM_HZ: '120', SS_DISPLAYSETTINGS_FREQUENCY: '120' });
  });
});

describe('the display rate: rounding a measured rate to the nearest standard rate (S-hz-standard, S-hz-round)', () => {
  it('the standard list supports high-refresh displays up to 300 Hz', () => {
    expect(STANDARD_HZ).toEqual([30, 60, 75, 90, 120, 144, 165, 180, 240, 300]);
  });
  it.each([
    [60, 60],
    [59.94, 60],
    [61, 60],
    [75, 75],
    [74.9, 75],
    [90, 90],
    [100, 90],
    [119.88, 120],
    [120, 120],
    [143.9, 144],
    [144, 144],
    [165, 165],
    [180, 180],
    [239.76, 240],
    [240, 240],
    [300, 300],
    [30, 30],
    [29.9, 30],
    [31, 30],
    [24, 30],
    [48, 60],
    [50, 60],
    [360, 300],
    [1000, 300],
    [67, 60],
    [68, 75],
    [82, 75],
    [83, 90],
    [103, 90],
    [105, 120],
    [131, 120],
    [132, 144],
    [154, 144],
    [155, 165],
    [172, 165],
    [173, 180],
    [207, 180],
    [209, 240],
    [268, 240],
    [269, 300],
  ])('%f Hz -> %i', (m, want) => {
    expect(roundToStandardHz(m)).toBe(want);
  });
  it('high-refresh rates round up to 300 Hz and cap at 300 Hz', () => {
    for (let m = 1; m <= 2000; m += 0.5) expect(roundToStandardHz(m)).toBeLessThanOrEqual(300);
    for (const m of [300, 360, 500, 1000]) expect(roundToStandardHz(m)).toBe(300);
  });
  it('nonsense is the default', () => {
    expect(roundToStandardHz(0)).toBe(HZ_DEFAULT);
    expect(roundToStandardHz(-5)).toBe(HZ_DEFAULT);
    expect(roundToStandardHz(NaN)).toBe(HZ_DEFAULT);
    expect(roundToStandardHz(Infinity)).toBe(HZ_DEFAULT);
  });
});

describe('measureFrameRate (a fake frame clock)', () => {
  it.each([
    [1000 / 60, 60],
    [1000 / 120, 120],
    [1000 / 144, 144],
    [1000 / 165, 165],
    [1000 / 75, 75],
    [1000 / 240, 240],
    [1000 / 30, 30],
  ])('steady frames %f ms -> %i Hz', async (iv, want) => {
    const f = fakeHost(() => iv);
    const p = measureFrameRate(f.host);
    run(f.host);
    const m = await p;
    expect(m.hz).toBe(want);
    expect(m.measuredHz).not.toBeNull();
    expect(m.measuredHz as number).toBeCloseTo(1000 / iv, 6);
    expect(m.intervals).toBeGreaterThanOrEqual(20);
    expect(f.timers).toBe(0); // the give-up timer is cleared
  });
  it('the window is covered (HZ_WINDOW_MS = 500 ms, decision 0243; it was 1000): at 60 Hz about 30 intervals after the skipped ones, at 240 Hz about 120', async () => {
    expect(HZ_WINDOW_MS).toBe(500);
    const a = fakeHost(() => 1000 / 60);
    const pa = measureFrameRate(a.host);
    run(a.host);
    const ma = await pa;
    const b = fakeHost(() => 1000 / 240);
    const pb = measureFrameRate(b.host);
    run(b.host);
    const mb = await pb;
    expect(ma.intervals).toBeGreaterThanOrEqual(29);
    expect(ma.intervals).toBeLessThanOrEqual(32);
    expect(mb.intervals).toBeGreaterThanOrEqual(119);
    expect(mb.intervals).toBeLessThanOrEqual(122);
    expect(ma.hz).toBe(60);
    expect(mb.hz).toBe(240);
  });
  it("late frames of the page's start-up do not move the answer (median): every 7th frame is 5x late, the first intervals are slow", async () => {
    const f = fakeHost((i) => (i < 5 ? 80 : i % 7 === 0 ? 5 * (1000 / 120) : 1000 / 120));
    const p = measureFrameRate(f.host);
    run(f.host);
    expect((await p).hz).toBe(120);
  });
  it('jitter of +-15% around 144 Hz still rounds to 144 Hz', async () => {
    let s = 7;
    const rnd = (): number => {
      s = (s * 1103515245 + 12345) & 0x7fffffff;
      return s / 0x7fffffff;
    };
    const f = fakeHost(() => (1000 / 144) * (0.85 + 0.3 * rnd()));
    const p = measureFrameRate(f.host);
    run(f.host);
    expect((await p).hz).toBe(144);
  });
  it('a browser that stops animation frames (a hidden tab) gives the default after the give-up time, and says so', async () => {
    const f = fakeHost(() => 1000 / 60, 3);
    const p = measureFrameRate(f.host);
    run(f.host);
    const m = await p;
    expect(m.hz).toBe(HZ_DEFAULT);
    expect(m.measuredHz).toBeNull();
    expect(m.note).toMatch(/only \d+ frame intervals/);
  });
  it('a throttled page (5 frames a second) gives the default: the window never fills with enough intervals before the give-up time', async () => {
    const f = fakeHost(() => 200);
    const p = measureFrameRate(f.host);
    run(f.host);
    const m = await p;
    expect(m.measuredHz).toBeNull();
    expect(m.hz).toBe(HZ_DEFAULT);
  });
  it('equal timestamps (a median interval of 0) are not a rate', async () => {
    const f = fakeHost(() => 0);
    const p = measureFrameRate(f.host, { giveUpMs: 50 });
    run(f.host);
    const m = await p;
    expect(m.measuredHz).toBeNull();
    expect(m.hz).toBe(HZ_DEFAULT);
  });
  it('the options are honoured: a shorter window and fewer intervals answer sooner', async () => {
    const f = fakeHost(() => 1000 / 120);
    const p = measureFrameRate(f.host, { skipIntervals: 1, windowMs: 100, minIntervals: 5 });
    run(f.host);
    const m = await p;
    expect(m.hz).toBe(120);
    expect(m.intervals).toBeLessThan(20);
  });
});

describe('HzRecheck (Issue #2517)', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  function setup() {
    const frames: FrameRequestCallback[] = [];
    const measured = vi.fn<(m: HzMeasurement) => void>();
    const host: FrameHost = {
      frame: (cb) => frames.push(cb),
      setTimer: (cb, ms) => setTimeout(cb, ms),
      clearTimer: (timer) => clearTimeout(timer as ReturnType<typeof setTimeout>),
    };
    const recheck = new HzRecheck(host, () => true, measured);
    let stamp = 0;
    function deliver(hz: number, count: number): void {
      for (let i = 0; i < count; i++) {
        stamp += 1000 / hz;
        for (const cb of frames.splice(0)) cb(stamp);
      }
    }
    return { recheck, measured, frames, deliver };
  }

  it('keeps a display-change event whose debounce expires during the old sampling deadline', async () => {
    const { recheck, measured, deliver, frames } = setup();
    recheck.schedule();
    await vi.advanceTimersByTimeAsync(400);
    deliver(60, 19); // enough intervals to report 60 Hz at the deadline, but not a full window
    recheck.schedule(); // the window moved to a 240 Hz display
    await vi.advanceTimersByTimeAsync(400); // still before the old window's 1000 ms deadline
    expect(measured).not.toHaveBeenCalled();
    deliver(240, 100);
    await vi.runAllTimersAsync();
    expect(measured).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ hz: 240 }));
    expect(recheck.pending).toBe(false);
    expect(frames).toHaveLength(0);
  });

  it('stops after three cooldown retries, then accepts a new display event', async () => {
    const { recheck, measured, deliver, frames } = setup();
    recheck.schedule();
    await vi.runAllTimersAsync();
    expect(frames).toHaveLength(4); // one outstanding callback for each starved attempt
    expect(recheck.pending).toBe(false);
    expect(measured).not.toHaveBeenCalled();
    recheck.schedule();
    await vi.advanceTimersByTimeAsync(400);
    deliver(120, 50);
    await vi.runAllTimersAsync();
    expect(measured).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ hz: 120 }));
  });

  it('does not publish a just-completed window after cancellation', async () => {
    const { recheck, measured, deliver } = setup();
    recheck.schedule();
    await vi.advanceTimersByTimeAsync(400);
    deliver(120, 50);
    recheck.cancel();
    await vi.runAllTimersAsync();
    expect(measured).not.toHaveBeenCalled();
    expect(recheck.pending).toBe(false);
  });
});

describe('the start-up measurement and its update (Issue #1848)', () => {
  const initial = { guest: HZ_DEFAULT, render: HZ_DEFAULT, latched: false };
  const unchanged = { guest: null, render: null };
  const measured = (measuredHz: number | null): HzMeasurement => ({
    measuredHz,
    intervals: 20,
    hz: measuredHz === null ? HZ_DEFAULT : roundToStandardHz(measuredHz),
    note: '',
  });
  it('a clean measurement of a higher rate is put in, once', () => {
    expect(hzUpdate(initial, measured(239.8))).toEqual({ guest: 240, render: 240 });
    expect(hzUpdate({ guest: 240, render: 240, latched: false }, measured(240.4))).toEqual(unchanged);
  });
  it('a measurement that found too few frames puts nothing: the rate in use stands', () => {
    expect(hzUpdate({ guest: 240, render: 240, latched: false }, measured(null))).toEqual(unchanged);
    expect(hzUpdate(initial, measured(null))).toEqual(unchanged);
  });
  it('a starved measurement puts nothing, a clean one puts the screen rate in (the re-check path, before the guest takes its rate)', async () => {
    const starved = fakeHost(() => 400);
    const ps = measureFrameRate(starved.host, { skipIntervals: 3, windowMs: 350, minIntervals: 12, giveUpMs: 900 });
    run(starved.host);
    const s = await ps;
    expect(s.measuredHz).toBeNull();
    expect(s.hz).toBe(HZ_DEFAULT);
    expect(hzUpdate(initial, s)).toEqual(unchanged);
    const clean = fakeHost(() => 1000 / 240);
    const pc = measureFrameRate(clean.host, { skipIntervals: 3, windowMs: 350, minIntervals: 12, giveUpMs: 1000 });
    run(clean.host);
    expect(hzUpdate(initial, await pc)).toEqual({ guest: 240, render: 240 });
  });
  const visiblePage: StartPage = { hidden: () => false, whenVisible: () => Promise.resolve() };
  const flush = (): Promise<void> => new Promise((r) => setTimeout(r, 0));
  it.each([120, 144, 165, 240])('a clean %i Hz startup measurement completes within 350 ms', async (hz) => {
    const f = fakeHost((i) => (i < 3 ? 35 : 1000 / hz));
    const t = f.time();
    const start = measureStartHz(f.host, visiblePage);
    run(f.host);
    expect((await start).hz).toBe(hz);
    expect(f.time() - t).toBeLessThan(350);
  });
  it('a visible page with stopped frames starts at the default after one 900 ms deadline (Issue #2517)', async () => {
    const f = fakeHost(() => 1000 / 120, 0);
    const t = f.time();
    const start = measureStartHz(f.host, visiblePage);
    run(f.host);
    const m = await start;
    expect(m.measuredHz).toBeNull();
    expect(applyHz(m, {}).hz).toBe(HZ_DEFAULT);
    expect(f.time() - t).toBe(900);
    expect(f.timers).toBe(0);
  });
  it.each([120, 144, 240])(
    'a missed startup deadline does not stop the renderer following a later %i Hz measurement',
    async (hz) => {
      const boot = fakeHost(() => 1000 / hz, 0);
      const start = measureStartHz(boot.host, visiblePage);
      run(boot.host);
      expect((await start).measuredHz).toBeNull();

      const recovered = fakeHost(() => 1000 / hz);
      const later = measureFrameRate(recovered.host);
      run(recovered.host);
      const m = await later;
      expect(hzUpdate(initial, m)).toEqual({ guest: hz, render: hz });
      expect(hzUpdate({ ...initial, latched: true }, m)).toEqual({ guest: null, render: hz });
      expect(hzUpdate({ ...initial, latched: true, render: hz }, m)).toEqual(unchanged);
    },
  );
  it('a hidden page is not measured until it is visible: no frame is asked for while hidden, so no fallback rate is handed to the guest (Issue #1848)', async () => {
    let hidden = true;
    let show!: () => void;
    const visible = new Promise<void>((r) => (show = r));
    const f = fakeHost(() => 1000 / 144);
    let asked = 0;
    const frame = f.host.frame.bind(f.host);
    f.host.frame = (cb) => {
      asked++;
      frame(cb);
    };
    const start = measureStartHz(f.host, { hidden: () => hidden, whenVisible: () => visible });
    await flush();
    expect(asked).toBe(0);
    hidden = false;
    show();
    await flush();
    expect(asked).toBeGreaterThan(0);
    run(f.host);
    const m = await start;
    expect(m.hz).toBe(144);
    expect(m.measuredHz).not.toBeNull();
  });
  it('once the guest has taken its rate only the renderer follows the screen', () => {
    const latched = { ...initial, latched: true };
    expect(hzUpdate(latched, measured(240))).toEqual({ guest: null, render: 240 });
    expect(hzUpdate(latched, measured(59.9))).toEqual(unchanged);
  });
  it('the engine line that says the guest took its rate gives that rate; any other line gives nothing', () => {
    expect(
      parseDwmLatch(
        'hz: DwmGetCompositionTimingInfo gave the guest 240 Hz: DwmFlush keeps that pace (a display rate put in later does not change it)',
      ),
    ).toBe(240);
    expect(
      parseDwmLatch('fle: DwmGetCompositionTimingInfo gave the guest 240 Hz: DwmFlush keeps that pace'),
    ).toBeNull();
    expect(
      parseDwmLatch("hz: the page's refresh rate 240 Hz is put in: DwmFlush follows it from the next call"),
    ).toBeNull();
    expect(parseDwmLatch('fle: SS_DWM_HZ="x" is not a number of hertz in 24..1000: ignored, 60 Hz')).toBeNull();
    expect(
      parseDwmLatch('hz: DwmGetCompositionTimingInfo gave the guest 2000 Hz: DwmFlush keeps that pace'),
    ).toBeNull();
  });
});

describe('applyHz: the measured rate goes into the engine environment (decision 0182)', () => {
  const base = (): Record<string, string> => ({ SS_CALL_FRUITY: '1', SS_VFS_SEED: '/data/seed/x.tsv' });
  it('the measured rate: both variables, the same value, nothing else changed; the log says how it was measured', () => {
    const env = base();
    const r = applyHz(
      {
        measuredHz: 143.7,
        intervals: 144,
        hz: 120,
        note: '144 intervals, median 6.96 ms = 143.7 Hz, rounded to 120 Hz',
      },
      env,
    );
    expect(env).toEqual({ ...base(), SS_DWM_HZ: '120', SS_DISPLAYSETTINGS_FREQUENCY: '120' });
    expect(r.hz).toBe(120);
    expect(r.warning).toBeNull();
    expect(r.lines[0]?.text).toContain('rounded to 120 Hz');
    expect(r.lines[0]?.level).toBe('info');
  });
  it('an unmeasurable page is 60 Hz with a warning line', () => {
    const env = base();
    const r = applyHz({ measuredHz: null, intervals: 3, hz: 60, note: 'only 3 frame intervals were seen' }, env);
    expect(env.SS_DWM_HZ).toBe('60');
    expect(env.SS_DISPLAYSETTINGS_FREQUENCY).toBe('60');
    expect(r.lines[0]?.level).toBe('warn');
  });
  it('no measurement at all is 60 Hz with a warning line', () => {
    const env = base();
    const r = applyHz(null, env);
    expect(r.hz).toBe(60);
    expect(env.SS_DWM_HZ).toBe('60');
    expect(r.lines[0]?.level).toBe('warn');
  });
});

describe('framePeriodMs (the render loop paced at the page rate, Issue #2517)', () => {
  it('is 1000 / rate: 120 Hz is 8.33 ms, 240 Hz is 4.17 ms, 60 Hz is 16.67 ms', () => {
    expect(framePeriodMs(120)).toBeCloseTo(8.333, 3);
    expect(framePeriodMs(240)).toBeCloseTo(4.167, 3);
    expect(framePeriodMs(60)).toBeCloseTo(16.667, 3);
  });
  it('a rate out of 24..1000 or not a number is the default 60 Hz', () => {
    for (const hz of [0, 23, 1001, Number.NaN, Number.POSITIVE_INFINITY])
      expect(framePeriodMs(hz)).toBeCloseTo(1000 / HZ_DEFAULT, 9);
  });
  it('a 120 Hz frame is not 16 ms: the period is below the 60 Hz frame', () => {
    expect(framePeriodMs(120)).toBeLessThan(framePeriodMs(60) / 1.9);
  });
});

describe('nextFrameDue (the timer-paced render loop of a Worker without requestAnimationFrame, Issue #2517)', () => {
  it('on time frames at 120 Hz fall 8.33 ms apart: 120 frames take 1000 ms, not 1920 ms (a fixed 16 ms)', () => {
    const period = framePeriodMs(120);
    let due = 0;
    for (let k = 0; k < 120; k++) due = nextFrameDue(due, due, period);
    expect(due).toBeCloseTo(1000, 6);
  });
  it('a frame that runs late keeps the cadence: the next due time is one period after the last, not after the late time', () => {
    const period = framePeriodMs(120);
    expect(nextFrameDue(100, 101, period)).toBeCloseTo(100 + period, 9);
  });
  it('a frame that runs very late is not repaid with a burst: the next due time is now, and the one after it is one period later', () => {
    const period = framePeriodMs(120);
    const due = nextFrameDue(100, 150, period);
    expect(due).toBe(150);
    expect(nextFrameDue(due, due, period)).toBeCloseTo(150 + period, 9);
  });
});
