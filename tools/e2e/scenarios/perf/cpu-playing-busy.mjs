// Compare the engine's busy share over 20 s of metronome playback with 20 s of silence in the same run.
import { defineScenario } from '../../lib/scenario.mjs';
import { Judge, LIMIT, sleep, startSound, stopSound } from '../../lib/perf.mjs';

const ITEM = 'cpu.playing.busyPct';
const WINDOW_MS = 20000;

async function busySnapshot(page) {
  return page.evaluate(() => {
    const { idles, driverStats } = window.__app;
    const idle = idles.at(-1);
    return idle ? { at: idle.at, n: idle.n, busyTotalMs: idle.busyTotalMs, timerWakes: driverStats.timerWakes } : null;
  });
}

async function busyOver(page) {
  const start = await busySnapshot(page);
  await sleep(WINDOW_MS);
  const end = await busySnapshot(page);
  if (!start || !end || end.n <= start.n) return { pct: null, idles: 0, timerWakes: 0, seconds: 0 };
  // Subtract cumulative counters (#2317) at the report boundaries. Summing
  // individual busyMs samples drops more work when the engine wakes more often.
  const span = end.at - start.at;
  const busy = end.busyTotalMs - start.busyTotalMs;
  return {
    pct: span > 0 && Number.isFinite(busy) && busy >= 0 ? (100 * busy) / span : null,
    idles: end.n - start.n,
    timerWakes: end.timerWakes - start.timerWakes,
    seconds: Math.round(span / 10) / 100,
  };
}

export default defineScenario({
  id: 'perf/cpu-playing-busy',
  covers: ['perf/cpu/playing-busy'],
  displays: ['4k-dpr1'],
  // run of 2026-12-18 (HEAD a13c7569): busy 6.77 % with the sound on (10,380 idles, about 505 timer wakes a second) against 2.03 % with no sound in the same run (1,359 idles, about 68 wakes a second): ratio 3.34 > 1.5.
  // Cause (measured): the engine's idle deadlines come about every 2 ms with the sound on, and each wake costs about 0.12 ms (0.29 ms with no sound). The deadlines are computed by ss_audio_next_tick (lift/runtime/ss_dsound.c) through
  // ss_audio_tick_of_frame (lift/runtime/ss_audio_ring.c), which rounds to the 128-frame quantum edges; the page cannot change them without a runtime change and a bundle rebuild.
  expectFail: 'new',
  async run(ctx) {
    const dpr = await ctx.page.evaluate(() => window.devicePixelRatio);
    const quiet = await busyOver(ctx.page);
    // The quiet reference is a separate window, not the pinned golden baseline
    // used by the other perf scenarios and not the value under test.
    const j = new Judge(new Map([[ITEM, { value: quiet.pct }]]));
    const s = await startSound(ctx.guest, dpr);
    if (!s.playing) return { ok: false, engineState: (await ctx.guest.state())?.state ?? null, notes: [`no sound: ${s.why}`], results: j.results() };
    const b = await busyOver(ctx.page);
    await stopSound(ctx.guest, dpr);
    const ok = j.ratio(ITEM, b.pct, { kind: 'upper', limit: LIMIT.busy, unit: '%' });
    j.notes.push(`reference (no sound): ${quiet.idles} idles, ${quiet.timerWakes} timer wakes in ${quiet.seconds} s`);
    j.notes.push(`sound on (nonSilentQuanta from ${s.start}): ${b.idles} idles, ${b.timerWakes} timer wakes in ${b.seconds} s`);
    return { ok, engineState: (await ctx.guest.state())?.state ?? null, notes: j.notes, results: j.results() };
  },
});
