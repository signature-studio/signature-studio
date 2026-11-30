// R07 (#1408, hardened Harness V2) topbar-numbers:
// Memory Usage, CPU Load, and Frame Rate must reflect REAL runtime values — never 0 MB or fake fixed 120 FPS!
// Verifies:
// 1. Memory: K32GetProcessMemoryInfo WorkingSetSize > 0.
// 2. CPU: engine busyMs > 0 over 5 s of active UI hover motion.
// 3. Real Canvas Presents vs Displayed Frame Rate: stimulates gentle continuous pointer hover across the topbar
//    during the 5 s window (so the canvas renders actively instead of sleeping at 1 Hz idle), then checks
//    canvasPresentedFrames / deskStats.presents alongside envHz and dwmPerSec. Fails if presentPerSec falls
//    below the active floor (10 fps GPU / 4 fps software 2D CI), if fake high FPS is reported while canvas
//    presents are stalled, or if envHz / dwmPerSec fail to track the display refresh rate.
import { readRaf } from '../../lib/browser.mjs';
import { sleep } from '../../lib/flow.mjs';
import { isSoftwareRenderer } from '../../lib/perceptual.mjs';
import { engineLines, geometry, startDefault, result } from './common.mjs';

const SCENARIO = {
  name: 'topbar-numbers',
  report: 'R07',
  expect: 'top bar: real Memory (>0), real CPU (>0), real active canvas presents (>= 10 GPU / >= 4 software 2D) agreeing with topbar FPS (never fake 120 FPS when canvas stalls)',
  expectFail: null,
};
const SETTLE_MS = 10000;
const WINDOW_MS = 5000;
const TRACK = 0.25;
const MIN_REAL_PRESENT_FPS_GPU = 10;
const MIN_REAL_PRESENT_FPS_SW = 4;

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
    const software = await isSoftwareRenderer(guest);
    const minPresentFps = software ? MIN_REAL_PRESENT_FPS_SW : MIN_REAL_PRESENT_FPS_GPU;
    const g = await geometry(guest);
    const k32 = (await engineLines(guest)).filter((l) => /memory-usage: K32GetProcessMemoryInfo/.test(l));
    const workingSet = k32.length ? Number(/WorkingSetSize (\d+)/.exec(k32.at(-1))?.[1] ?? 0) : 0;
    const r0 = await readRaf(page);
    const s0 = await guest.ev(SAMPLE);
    // Gentle continuous pointer hover across the topbar (no clicks, paced at 120 ms so 4-vCPU software-2D
    // still flushes engine idle telemetry while rendering real hover/hint updates instead of sleeping at 1 Hz).
    const tWin0 = performance.now();
    let step = 0;
    while (performance.now() - tWin0 < WINDOW_MS) {
      const frac = 0.28 + 0.34 * ((step % 20) / 19);
      const pt = await guest.pointAt(Math.round(g.gw * frac), Math.round(g.gh * 0.025));
      await guest.move(pt);
      step++;
      await sleep(120);
    }
    // Brief settle so the engine Worker posts its trailing idle/busyMs/dwm telemetry sample before s1.
    await sleep(300);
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
    const presentOk = presentPerSec !== null && presentPerSec >= minPresentFps;
    const fakeHighFps = s1.hz !== null && s1.hz >= 60 && (presentPerSec === null || presentPerSec < minPresentFps);
    const within = (v, ref) => v !== null && ref !== null && ref > 0 && Math.abs(v - ref) <= Math.max(TRACK * ref, 8);
    const hzTracksPresents = !fakeHighFps && (within(s1.hz, presentPerSec) || (presentOk && within(s1.hz, rafPerSec)));
    const dwmTracksPresents = presentOk && (within(dwmPerSec, presentPerSec) || within(dwmPerSec, rafPerSec));
    const notes = [
      ...start.notes,
      `Renderer: ${software ? 'software-2d' : 'webgl2-gpu'} (minPresentFps ${minPresentFps})`,
      `Memory: K32 WorkingSetSize ${workingSet} bytes (${k32.length} answers; > 0: ${memOk})`,
      `CPU: busy ${busyMs.toFixed(1)} ms over ${((s1.abs - s0.abs) / 1000).toFixed(1)} s (> 0: ${cpuOk})`,
      `Real Canvas Presents: ${presentPerSec === null ? 'null' : presentPerSec.toFixed(1)}/s (>= ${minPresentFps}: ${presentOk}; fakeHighFps: ${fakeHighFps})`,
      `Frame Rate: envHz ${s1.hz} (tracks: ${hzTracksPresents}); dwmPerSec ${dwmPerSec === null ? 'null' : dwmPerSec.toFixed(1)} (tracks: ${dwmTracksPresents}); diagnostic rAF ${rafPerSec.toFixed(1)}/s`,
    ];
    log(notes.slice(-4).join(' | '));
    return result(
      memOk && cpuOk && presentOk && hzTracksPresents && dwmTracksPresents,
      (await guest.state())?.state ?? null,
      notes,
      {
        softwareRenderer: software,
        minPresentFps,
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
