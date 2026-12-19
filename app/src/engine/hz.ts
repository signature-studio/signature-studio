// The refresh rate of the virtual display the guest is paced by (decision 0182; the runtime side is decision 0166: lift/runtime/ss_thread.c reads SS_DWM_HZ and SS_DISPLAYSETTINGS_FREQUENCY from the engine's
// environment, 24..1000, default 60). The page measures the rate of requestAnimationFrame for `windowMs` and rounds it to the nearest standard rate (STANDARD_HZ, nearest in the ratio sense; the highest standard rate is 120, so a faster screen gets 120: decision 0268); if requestAnimationFrame
// does not deliver enough frames (a hidden tab, a browser that stops it) the answer is the default and the page says so. It passes the SAME value for both variables.
// Everything here is pure: the frame clock and the timer are passed in (test/unit/hz.test.ts), the page wires them to requestAnimationFrame and setTimeout (main.ts).

export const HZ_MIN = 24;
export const HZ_MAX = 1000;
/** S-hz-window: the default measurement window, ms. 500 ms is 30 frames at 60 Hz and 120 at 240 Hz. Startup uses a shorter window, after the assets are ready. */
export const HZ_WINDOW_MS = 500;
/** the engine's default (ss_thread.c SS_DWM_HZ, ss_monitor.h SS_DISPLAYSETTINGS_FREQUENCY): what the engine runs at until the screen's rate is measured */
export const HZ_DEFAULT = 60;
/** S-hz-standard: the refresh rates displays are sold with that the measured rate is rounded to (50 and 100 Hz panels round to 60 and 90; Issue #1402 adds 30 at the low end for throttled pages; high-refresh displays run up to 300 Hz). */
export const STANDARD_HZ: readonly number[] = [30, 60, 75, 90, 120, 144, 165, 180, 240, 300];

/** S-hz-round: the nearest standard rate by ratio (|ln(hz / s)|); at or below the lowest standard (30) and at or above the highest (300) the end value */
export function roundToStandardHz(measured: number): number {
  if (!(measured > 0) || !Number.isFinite(measured)) return HZ_DEFAULT;
  let best = STANDARD_HZ[0] as number,
    bestD = Infinity;
  for (const s of STANDARD_HZ) {
    const d = Math.abs(Math.log(measured / s));
    if (d < bestD) {
      bestD = d;
      best = s;
    }
  }
  return best;
}

/** the update after a re-measurement (the page's frame clock, once the engine runs): the rate to put into the engine, or null when there is nothing to put. A measurement that found too few frames puts nothing (the rate in use stands); so does the rate in use.
 * `latched`: the rate the guest has taken (parseDwmLatch); once it has, nothing is put, because the guest's cached tick fixes the pace it was given (Issue #1848). */
export function hzUpdate(current: number | null, measured: HzMeasurement, latched: number | null): number | null {
  if (latched !== null || measured.measuredHz === null) return null;
  const hz = roundToStandardHz(measured.measuredHz);
  return hz === current ? null : hz;
}

// The prefix is not "fle: ": the harness reads the newest "fle: " line as the engine's stop reason (exit-message.ts), and this line is not a reason.
const DWM_LATCH_LINE = /^hz: DwmGetCompositionTimingInfo gave the guest (\d+) Hz: /;
/** Issue #1848: the engine's stderr line that says the guest has taken its rate (ss_thread.c ss_thread_latch_dwm_hz): the rate, or null for any other line */
export function parseDwmLatch(line: string): number | null {
  const m = DWM_LATCH_LINE.exec(line);
  if (!m) return null;
  const hz = Number(m[1]);
  return hz >= HZ_MIN && hz <= HZ_MAX ? hz : null;
}

/** the engine environment for a rate: both variables, the same value */
export function hzEnv(hz: number): Record<string, string> {
  return { SS_DWM_HZ: String(hz), SS_DISPLAYSETTINGS_FREQUENCY: String(hz) };
}

/** the time between two frames of the desktop's render loop, ms, for a rate (a rate out of 24..1000 or not a number is the default: 60 Hz is 16.67 ms, 120 Hz is 8.33 ms) */
export function framePeriodMs(hz: number): number {
  const rate = Number.isFinite(hz) && hz >= HZ_MIN && hz <= HZ_MAX ? hz : HZ_DEFAULT;
  return 1000 / rate;
}

export interface FrameHost {
  /** calls `cb` with the frame's timestamp (ms, DOMHighResTimeStamp) at the next frame */
  frame(cb: (t: number) => void): void;
  setTimer(fn: () => void, ms: number): unknown;
  clearTimer(h: unknown): void;
}
export interface MeasureOptions {
  /** S-hz-skip: frame intervals ignored at the start (the first frames of a page are late: layout, style, the first paint) */
  skipIntervals?: number;
  /** S-hz-window: the measured stretch after the skipped intervals, ms */
  windowMs?: number;
  /** S-hz-min: fewest intervals that make an answer */
  minIntervals?: number;
  /** S-hz-giveup: after this many ms without enough intervals the answer is the default */
  giveUpMs?: number;
}
export interface HzMeasurement {
  /** the median frame interval's rate, Hz; null when there were not enough frames */
  measuredHz: number | null;
  intervals: number;
  hz: number;
  /** why the answer is what it is, for the log */
  note: string;
}

/** Measures the page's frame rate: the median of the intervals between frame timestamps over `windowMs`, after `skipIntervals`. The median keeps a few late frames (the page's own start-up work) from moving the answer. */
export function measureFrameRate(host: FrameHost, opts: MeasureOptions = {}): Promise<HzMeasurement> {
  const skip = opts.skipIntervals ?? 5,
    windowMs = opts.windowMs ?? HZ_WINDOW_MS,
    minN = opts.minIntervals ?? 20,
    giveUp = opts.giveUpMs ?? 4000;
  return new Promise((resolve) => {
    let done = false;
    const stamps: number[] = [];
    const finish = (): void => {
      if (done) return;
      done = true;
      host.clearTimer(timer);
      const iv: number[] = [];
      for (let i = 1; i < stamps.length; i++) iv.push((stamps[i] as number) - (stamps[i - 1] as number));
      const used = iv.slice(skip);
      if (used.length < minN) {
        resolve({
          measuredHz: null,
          intervals: used.length,
          hz: HZ_DEFAULT,
          note: `only ${used.length} frame intervals were seen (at least ${minN} are needed; a hidden tab or a browser that stops animation frames does this): ${HZ_DEFAULT} Hz`,
        });
        return;
      }
      const sorted = used.slice().sort((a, b) => a - b);
      const mid = sorted.length >> 1;
      const median =
        sorted.length % 2 ? (sorted[mid] as number) : ((sorted[mid - 1] as number) + (sorted[mid] as number)) / 2;
      if (!(median > 0)) {
        resolve({
          measuredHz: null,
          intervals: used.length,
          hz: HZ_DEFAULT,
          note: `the median frame interval was ${median} ms: ${HZ_DEFAULT} Hz`,
        });
        return;
      }
      const measuredHz = 1000 / median;
      const hz = roundToStandardHz(measuredHz);
      resolve({
        measuredHz,
        intervals: used.length,
        hz,
        note: `${used.length} frame intervals, median ${median.toFixed(2)} ms = ${measuredHz.toFixed(1)} Hz, rounded to ${hz} Hz`,
      });
    };
    const timer = host.setTimer(finish, giveUp);
    const tick = (t: number): void => {
      if (done) return;
      stamps.push(t);
      const first = stamps[skip];
      if (first !== undefined && t - first >= windowMs && stamps.length - 1 - skip >= minN) {
        finish();
        return;
      }
      host.frame(tick);
    };
    host.frame(tick);
  });
}

/** the page's visibility for the start measurement: a hidden page delivers no animation frames */
export interface StartPage {
  hidden(): boolean;
  /** resolves when the page is visible */
  whenVisible(): Promise<void>;
}
/** Issue #2517: the visible deadlines of the start measurement that a page gets before the default (60 Hz) is the answer. A startup stall that makes one 900 ms window miss its frames
 * does not decide the rate: the window is measured again, after the page's start-up work. */
export const HZ_START_ATTEMPTS = 3;
/** Measures the rate before the engine starts (Issue #1848). The guest takes the rate it is given at its first DwmGetCompositionTimingInfo and keeps that pace for the session,
 * so the engine must not start on a guess. A hidden page is not measured: it waits until it is visible (also when it was hidden at the deadline, and measured again then).
 * A visible page that delivers too few frames by a 900 ms deadline is measured again, up to HZ_START_ATTEMPTS deadlines; after the last one it gets the default (60 Hz). */
export async function measureStartHz(host: FrameHost, page: StartPage): Promise<HzMeasurement> {
  let missed = 0;
  for (;;) {
    if (page.hidden()) await page.whenVisible();
    const m = await measureFrameRate(host, { skipIntervals: 3, windowMs: 200, minIntervals: 12, giveUpMs: 900 });
    if (m.measuredHz !== null) return m;
    if (!page.hidden() && ++missed >= HZ_START_ATTEMPTS) return m;
  }
}

export interface HzApplied {
  /** the rate put into the environment */
  hz: number;
  warning: string | null;
  /** lines for the page's log */
  lines: { level: 'info' | 'warn'; text: string }[];
}

/** Puts the measured rate into `env` (the manifest's engine.env, which the Worker hands to the engine): both variables, the same value. `measured` is the result of measureFrameRate (null: no measurement, the engine keeps 60 Hz). */
export function applyHz(measured: HzMeasurement | null, env: Record<string, string>): HzApplied {
  const lines: HzApplied['lines'] = [];
  const hz = measured ? measured.hz : HZ_DEFAULT;
  if (measured)
    lines.push({
      level: measured.measuredHz === null ? 'warn' : 'info',
      text: `display refresh rate: ${measured.note}`,
    });
  else lines.push({ level: 'warn', text: `display refresh rate: no measurement: ${HZ_DEFAULT} Hz` });
  Object.assign(env, hzEnv(hz));
  lines.push({
    level: 'info',
    text: `display refresh rate ${hz} Hz for the engine (SS_DWM_HZ=${hz}, SS_DISPLAYSETTINGS_FREQUENCY=${hz})`,
  });
  return { hz, warning: null, lines };
}
