// Record the same playback with and without mouse input. Metric values are not pass/fail thresholds.
import { defineScenario } from '../../lib/scenario.mjs';
import { clickAt, mouseStorm, PLACE, playStart, playStop, soundOn } from '../../lib/audio.mjs';
import { sleep } from '../../lib/flow.mjs';

const WINDOW_MS = 4000;
const TARGET_HZ = 1000;

// Use the page clock for both window boundaries; __app.idles uses absolute worker time.
const START = `(() => {
  const at = performance.now();
  const audio = window.__app.audio?.detail(at);
  const rec = { at, raf: [], request: null };
  const tick = () => {
    rec.raf.push(performance.now());
    rec.request = requestAnimationFrame(tick);
  };
  rec.request = requestAnimationFrame(tick);
  window.__mouseMoveAttribution = rec;
  return audio;
})()`;

const STOP = `(() => {
  const at = performance.now();
  const app = window.__app;
  const rec = window.__mouseMoveAttribution;
  cancelAnimationFrame(rec.request);
  delete window.__mouseMoveAttribution;
  const origin = performance.timeOrigin;
  return {
    audio: app.audio?.detail(at),
    durationMs: at - rec.at,
    busy: app.idles.filter((x) => x.at > origin + rec.at && x.at <= origin + at).map((x) => x.busyMs),
    rafIntervals: rec.raf.slice(1).map((t, i) => t - rec.raf[i]),
  };
})()`;

const delta = (a, b) => Number.isFinite(a) && Number.isFinite(b) && b >= a ? b - a : null;
const sortedNumbers = (xs) => xs.filter(Number.isFinite).sort((a, b) => a - b);
const p95 = (xs) => xs[Math.ceil(xs.length * 0.95) - 1] ?? null;
const median = (xs) => xs.length ? (xs[Math.floor((xs.length - 1) / 2)] + xs[Math.floor(xs.length / 2)]) / 2 : null;

async function measure(guest, during) {
  const before = await guest.ev(START);
  let mouse, after;
  try {
    mouse = await during();
  } finally {
    after = await guest.ev(STOP);
  }
  const busy = sortedNumbers(after.busy);
  const raf = sortedNumbers(after.rafIntervals);
  return {
    metrics: {
      underrunQuanta: delta(before?.underrunQuanta, after.audio?.underrunQuanta),
      engineGapFrames: delta(before?.engineGapFrames, after.audio?.engineGapFrames),
      busyMsMedian: median(busy),
      busyMsP95: p95(busy),
      rafIntervalMsMax: raf.at(-1) ?? null,
      rafIntervalMsP95: p95(raf),
    },
    durationMs: after.durationMs,
    busySamples: busy.length,
    rafIntervals: raf.length,
    ...(mouse ? { mouse } : {}),
  };
}

export default defineScenario({
  id: 'audio/mouse-move-attribution',
  covers: ['audio/underrun/mouse-1000hz'],
  displays: ['4k-dpr1'],
  async run({ guest }) {
    let clicked = false;
    const notes = ['engineGapFrames uses the latest engine report at each boundary (reported at 1 Hz).'];
    const results = { targetHz: TARGET_HZ, windowMs: WINDOW_MS };
    try {
      ({ clicked } = await soundOn(guest));
      if (!(await playStart(guest))) throw new Error('transport did not start for measurement');
      results.control = await measure(guest, () => sleep(WINDOW_MS));
      results.moving = await measure(guest, () => mouseStorm(guest, WINDOW_MS, TARGET_HZ));
    } finally {
      await playStop(guest).catch(() => false);
      if (clicked) await clickAt(guest, PLACE.metronome);
    }
    for (const phase of ['control', 'moving']) {
      const missing = Object.entries(results[phase].metrics).filter(([, v]) => !Number.isFinite(v)).map(([key]) => key);
      if (missing.length) notes.push(`${phase}: missing metrics: ${missing.join(', ')}`);
    }
    return { ok: notes.length === 1, engineState: (await guest.state())?.state ?? null, notes, results };
  },
});
