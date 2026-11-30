// R07 (#1408, hardened Harness V2) topbar-numbers:
// Memory Usage, CPU Load, and Frame Rate must reflect REAL runtime values — never 0 MB or fake fixed 120 FPS!
// Verifies:
// 1. Memory: K32GetProcessMemoryInfo WorkingSetSize > 0.
// 2. CPU: engine busyMs > 0 over 5 s.
// 3. Real Canvas Presents vs Displayed Frame Rate: samples window.__app.canvasPresentedFrames / deskStats.presents
//    alongside envHz and dwmPerSec over 5 s. Fails if presentPerSec <= 0, if fake high FPS is reported while
//    canvas presents are stalled (envHz >= 60 && presentPerSec < 15), or if dwmPerSec diverges from real presents.
import { readRaf } from '../../lib/browser.mjs';
import { sleep } from '../../lib/flow.mjs';
import { engineLines, startDefault, result } from './common.mjs';

const SCENARIO = {
  name: 'topbar-numbers',
  report: 'R07',
  expect: 'top bar: real Memory (>0), real CPU (>0), real canvas presents (>0) agreeing with topbar FPS (never fake 120 FPS when canvas stalls)',
  expectFail: null,
};
const SETTLE_MS = 10000;
const WINDOW_MS = 5000;
const TRACK = 0.25;
const MIN_REAL_PRESENT_FPS = 10;

const SAMPLE = `(() => {
  const a = window.__app;
  const p = typeof a?.canvasPresentedFrames === 'number'
    ? a.canvasPresentedFrames
    : (a?.deskStats && typeof a.deskStats.presents === 'number' ? a.deskStats.presents : null);
  return {
    abs: performance.timeOrigin + performance.now(),
    hz: a.hz ? a.hz.hz : null,
    presents: p,
    idles: a.idles.map((x) => [x.at, x.busyMs, x.now, x.dwm]),
  };
})()`;
const lastDwm = (idles) => idles.reduce((v, x) => (typeof x[3] === 'number' ? x[3] : v), null);

export default {
  ...SCENARIO,
  async run({ guest, page, log }) {
    const start = await startDefault(guest, log);
    if (!start.ok) return result(false, start.state, start.notes);
    await sleep(SETTLE_MS);
    const k32 = (await engineLines(guest)).filter((l) => /memory-usage: K32GetProcessMemoryInfo/.test(l));
    const workingSet = k32.length ? Number(/WorkingSetSize (\d+)/.exec(k32.at(-1))?.[1] ?? 0) : 0;
    const r0 = await readRaf(page);
    const s0 = await guest.ev(SAMPLE);
    await sleep(WINDOW_MS);
    const r1 = await readRaf(page);
    const s1 = await guest.ev(SAMPLE);
    const secs = (r1.t - r0.t) / 1000;
    const rafPerSec = (r1.n - r0.n) / secs;
    const dwm0 = lastDwm(s0.idles), dwm1 = lastDwm(s1.idles);
    const dwmPerSec = dwm0 === null || dwm1 === null ? null : (dwm1 - dwm0) / secs;
    const presentPerSec = s0.presents !== null && s1.presents !== null && secs > 0
      ? (s1.presents - s0.presents) / secs
      : null;
    const busyMs = s1.idles.filter(([at]) => at > s0.abs && at <= s1.abs).reduce((t, [, b]) => t + (typeof b === 'number' ? b : 0), 0);
    const memOk = workingSet > 0;
    const cpuOk = busyMs > 0;
    const presentOk = presentPerSec !== null && presentPerSec >= MIN_REAL_PRESENT_FPS;
    const fakeHighFps = s1.hz !== null && s1.hz >= 60 && (presentPerSec === null || presentPerSec < 15);
    const within = (v, ref) => v !== null && ref !== null && ref > 0 && Math.abs(v - ref) <= Math.max(TRACK * ref, 8);
    const hzTracksPresents = !fakeHighFps && (within(s1.hz, presentPerSec) || (presentOk && within(s1.hz, rafPerSec)));
    const dwmTracksPresents = presentOk && (within(dwmPerSec, presentPerSec) || within(dwmPerSec, rafPerSec));
    const notes = [
      ...start.notes,
      `Memory: K32 WorkingSetSize ${workingSet} bytes (${k32.length} answers; > 0: ${memOk})`,
      `CPU: busy ${busyMs.toFixed(1)} ms over ${((s1.abs - s0.abs) / 1000).toFixed(1)} s (> 0: ${cpuOk})`,
      `Real Canvas Presents: ${presentPerSec === null ? 'null' : presentPerSec.toFixed(1)}/s (>= ${MIN_REAL_PRESENT_FPS}: ${presentOk}; fakeHighFps: ${fakeHighFps})`,
      `Frame Rate: envHz ${s1.hz} (tracks: ${hzTracksPresents}); dwmPerSec ${dwmPerSec === null ? 'null' : dwmPerSec.toFixed(1)} (tracks: ${dwmTracksPresents}); diagnostic rAF ${rafPerSec.toFixed(1)}/s`,
    ];
    log(notes.slice(-4).join(' | '));
    return result(
      memOk && cpuOk && presentOk && hzTracksPresents && dwmTracksPresents,
      (await guest.state())?.state ?? null,
      notes,
      {
        workingSet,
        busyMs: Math.round(busyMs),
        presentPerSec: presentPerSec === null ? null : Number(presentPerSec.toFixed(2)),
        rafPerSec: Number(rafPerSec.toFixed(2)),
        envHz: s1.hz,
        dwmPerSec: dwmPerSec === null ? null : Number(dwmPerSec.toFixed(2)),
        fakeHighFps,
      },
    );
  },
};
