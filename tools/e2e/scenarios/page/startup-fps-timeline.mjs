// page/startup-fps-timeline (Issue #1575): the picture's rate second by second from the start of the page's load to 40 s, through the start (the splash to the first idle) and after it.
// Each row (results.seconds, one per second from 0): presents (the picture shown in that second: window.__app.deskStats.presents, the render Worker's count, reported at most every 100 ms),
// raf (the page's animation frames in that second), longTasks and longTaskMs (the main thread's long tasks that began in that second: a PerformanceObserver installed before the page's scripts run),
// displayed (the frames the render Worker showed in that second: window.__app.displayFrameTimes), and marks (the start's marks that fell in that second: first_pixel, wasm_instantiated, lazy_done, idle).
// The judgement is the recording only: 40 rows at least. The rates are the measurement; no threshold is set here (Issue #1575: the aim is to measure and to find the cause).
import { defineScenario } from '../../lib/scenario.mjs';
import { sleep } from '../../lib/flow.mjs';

const WINDOW_S = 40;
const WAIT_LIMIT_MS = 90000;
const MARKS = ['first_pixel', 'wasm_instantiated', 'lazy_done', 'idle'];
/** the marks kept in results.marks besides MARKS (the start's others: the engine's start and the lazy files' start) */
const MORE_MARKS = ['engine_start', 'lazy_start'];
/** the virtual clock's start (ms) and its ticks per ms (ss_sys.h SS_CLOCK_START_MS, SS_TICKS_PER_MS) */
const CLOCK_START_MS = 3600000;
const TICKS_PER_MS = 10000;

// the recorder, injected right after commit (not an init script: init scripts run in sandboxed WebView2 iframes and log blocked-script console errors):
// PerformanceObserver uses buffered: true so early long tasks from navigation start are still captured, and rAF recording stops cleanly after 60 s.
const RECORDER = `(() => {
  if (window !== window.top || window.__fpsRec) return true;
  const rec = (window.__fpsRec = { raf: [], longTasks: [], longTaskError: null });
  try {
    new PerformanceObserver((list) => { for (const e of list.getEntries()) if (e.startTime < 60000) rec.longTasks.push([e.startTime, e.duration]); }).observe({ type: 'longtask', buffered: true });
  } catch (e) { rec.longTaskError = String(e && e.message ? e.message : e); }
  const loop = () => {
    const now = performance.now();
    if (now >= 60000) return;
    const s = window.__app ? window.__app.deskStats : null;
    rec.raf.push([now, s && typeof s.presents === 'number' ? s.presents : null]);
    requestAnimationFrame(loop);
  };
  requestAnimationFrame(loop);
  return true;
})();`;

// the page's clock reaches the window's end (the evaluation waits in the page; the page's timers run between its long tasks)
const UNTIL_END = `new Promise((resolve) => { const f = () => (performance.now() >= ${WINDOW_S * 1000} ? resolve(true) : setTimeout(f, 100)); f(); })`;

const READ = `(() => {
  const r = window.__fpsRec ?? { raf: [], longTasks: [], longTaskError: 'no recorder' };
  const a = window.__app ?? null;
  return {
    raf: r.raf, longTasks: r.longTasks, longTaskError: r.longTaskError,
    timeline: a ? a.timeline : {},
    displayFrameTimes: a ? a.displayFrameTimes : [],
    idles: a ? a.idles.map((x) => [x.at, x.now]) : [],
    timeOrigin: performance.timeOrigin,
    engineState: a ? a.state : null,
  };
})()`;

const round = (v) => Math.round(v * 10) / 10;
const median = (xs) => {
  const s = [...xs].sort((a, b) => a - b);
  const m = s.length >> 1;
  return s.length === 0 ? null : s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
};

/** the presents at page time `t`: the last sample before `t` that has a count (null before the render Worker reported one) */
function presentsBefore(raf, t) {
  let v = null;
  for (const [rt, rp] of raf) {
    if (rt >= t) break;
    if (rp !== null) v = rp;
  }
  return v;
}

/** the rows of the window: one per second from 0 (page time, ms) */
function seconds({ raf, longTasks, displayFrameTimes, timeline, timeOrigin }) {
  const bin = (t) => Math.floor(t / 1000);
  const marksAt = new Map();
  for (const name of MARKS) {
    const t = timeline[name];
    if (typeof t !== 'number') continue;
    const s = bin(t);
    marksAt.set(s, [...(marksAt.get(s) ?? []), name]);
  }
  const shown = displayFrameTimes.map((t) => t - timeOrigin);
  const rows = [];
  for (let s = 0; s < WINDOW_S; s++) {
    const a = s * 1000, b = a + 1000;
    const pb = presentsBefore(raf, b), pa = presentsBefore(raf, a);
    const lt = longTasks.filter(([t]) => t >= a && t < b);
    rows.push({
      s,
      presents: pb === null ? null : pb - (pa ?? 0),
      raf: raf.filter(([t]) => t >= a && t < b).length,
      longTasks: lt.length,
      longTaskMs: round(lt.reduce((x, [, d]) => x + d, 0)),
      displayed: shown.filter((t) => t >= a && t < b).length,
      marks: marksAt.get(s) ?? [],
    });
  }
  return rows;
}

export default defineScenario({
  id: 'page/startup-fps-timeline',
  covers: ['page/start/fps-timeline'],
  displays: ['4k-dpr1', '4k-dpr2', '4k-random'],
  async run({ page, origin }) {
    const notes = [];
    const target = `${origin}/`;
    if (typeof page.url === 'function' && page.url() === target) {
      await page.reload({ waitUntil: 'commit', timeout: 120000 });
    } else {
      await page.goto(target, { waitUntil: 'commit', timeout: 120000 });
    }
    // Install RECORDER immediately post-commit (matching page/startup-splash-fps.mjs) instead of page.addInitScript so sandboxed WebView2 iframes do not trigger blocked-script errors; the brief pre-commit interval (<100 ms) has no engine presents (engine_start occurs >1 s after navigation).
    let recorderInstalled = false;
    for (let i = 0; i < 100; i++) {
      if (await page.evaluate(RECORDER).catch(() => false)) {
        recorderInstalled = true;
        break;
      }
      await sleep(10);
    }
    if (!recorderInstalled) {
      return { ok: false, engineState: null, notes: ['startup-fps-timeline recorder failed to install after commit'], results: { seconds: [], recorderInstalled: false } };
    }
    const waited = await Promise.race([
      page.evaluate(UNTIL_END).then(() => true, () => false),
      new Promise((resolve) => setTimeout(() => resolve(false), WAIT_LIMIT_MS)),
    ]);
    const d = await page.evaluate(READ).catch((e) => ({ error: String(e?.message ?? e).slice(0, 300) }));
    if (!d || d.error) return { ok: false, engineState: null, notes: [`no reading of the page: ${d ? d.error : 'none'}`], results: { seconds: [] } };
    const rows = seconds(d);
    const tl = d.timeline;
    const marks = Object.fromEntries([...MARKS, ...MORE_MARKS].map((m) => [m, typeof tl[m] === 'number' ? round(tl[m]) : null]));
    const firstPixel = marks.first_pixel;
    const idle = marks.idle;
    const inStart = (r) => firstPixel !== null && idle !== null && r.s * 1000 >= firstPixel && (r.s + 1) * 1000 <= idle;
    const afterIdle = (r) => idle !== null && r.s * 1000 >= idle;
    const pick = (f) => rows.filter(f).map((r) => r.presents).filter((x) => x !== null);
    const summary = (xs) => (xs.length === 0 ? 'none' : `median ${median(xs)}, min ${Math.min(...xs)}, max ${Math.max(...xs)} (${xs.length} s)`);
    notes.push(`presents per second: ${JSON.stringify(rows.map((r) => r.presents))}`);
    notes.push(`start (first_pixel ${firstPixel ?? 'none'} to idle ${idle ?? 'none'} ms, whole seconds): presents ${summary(pick(inStart))}`);
    notes.push(`after the idle (to ${WINDOW_S} s): presents ${summary(pick(afterIdle))}`);
    notes.push(`marks: ${JSON.stringify(marks)}; waited for ${WINDOW_S} s: ${waited}; long tasks ${d.longTasks.length} (${d.longTaskError ?? 'observer ok'})`);
    return {
      ok: rows.length >= WINDOW_S,
      engineState: d.engineState,
      notes,
      results: {
        seconds: rows,
        marks,
        engineState: d.engineState,
        waited,
        rafSamples: d.raf.length,
        longTaskError: d.longTaskError,
        displayedFrames: d.displayFrameTimes.length,
        // the render Worker's displayed frames (page time, ms): the intervals between them are the picture's own pace (a list of the window, for the analysis)
        displayAt: d.displayFrameTimes.map((t) => round(t - d.timeOrigin)).filter((t) => t < WINDOW_S * 1000),
        // the engine's idles (page time, ms, and the virtual clock in ms from its start: the clock's value is in 100 ns ticks, ss_sys.h): the wake-ups of the guest, and the virtual clock's pace
        idles: d.idles.map(([at, now]) => [round(at - d.timeOrigin), round(now / TICKS_PER_MS - CLOCK_START_MS)]).filter(([t]) => t < WINDOW_S * 1000),
      },
    };
  },
});
