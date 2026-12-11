// R24 (Issue #1848) dwm-anim-pacing: the guest's DwmFlush pace stays the rate it was first given (DwmGetCompositionTimingInfo, ss_thread_latch_dwm_hz).
// The guest caches its tick duration at startup (TSharedAnimTimer), so a higher display rate put in later (setHz at 240 Hz or above)
// must not change the flushes per wall-clock second: before and after agree (ratio 0.8..1.25), where 2-4x would mean the animations run that much too fast.
import { openMenuLabel, result, sleep, startDefault } from './common.mjs';

const FILE_LABEL = { fx: 0.057, fy: 0.45 };
const SCENARIO = {
  name: 'dwm-anim-pacing',
  report: 'R24',
  expect: 'after a higher display rate is put in, the DwmFlush rate stays the rate the guest was first given (ratio 0.8..1.25), not 2-4x',
};

const WINDOW_MS = 2000;
const SETTLE_MS = 500;
const MIN_PUT_HZ = 240;
const MIN_RATE_HZ = 10;
const RATIO_MIN = 0.8;
const RATIO_MAX = 1.25;

// the newest idle that carries the DwmFlush count (performance.timeOrigin ms, and ss_g3_dwm_count)
const LAST_FLUSH_IDLE = `(() => { const a = window.__app.idles; for (let i = a.length - 1; i >= 0; i--) if (a[i].dwm !== null) return { at: a[i].at, dwm: a[i].dwm }; return null; })()`;

// the DwmFlush rate over a window of wall-clock time, flushes per second
async function flushRate(guest, ms) {
  const a = await guest.ev(LAST_FLUSH_IDLE);
  await sleep(ms);
  const b = await guest.ev(LAST_FLUSH_IDLE);
  if (!a || !b || !(b.at > a.at)) return null;
  return { hz: (b.dwm - a.dwm) / ((b.at - a.at) / 1000), flushes: b.dwm - a.dwm, ms: Math.round(b.at - a.at) };
}

const fmt = (label, r) => (r ? `${label}: ${r.hz.toFixed(1)} flushes/s (${r.flushes} in ${r.ms} ms)` : `${label}: no flush count`);
const latchedInLog = (guest) =>
  guest.ev(`window.__app.engineLog().some((l) => /DwmGetCompositionTimingInfo gave the guest/.test(l))`);
// the rate the engine says the guest took (ss_thread.c)
const latchedHzInLog = (guest) =>
  guest.ev(`(() => { const m = window.__app.engineLog().map((l) => /DwmGetCompositionTimingInfo gave the guest (\\d+) Hz/.exec(String(l))).find(Boolean); return m ? Number(m[1]) : null; })()`);
// the rate the page put in reached the engine (ss_display_hz_put, one line per put): the put itself, not only its effect on the flushes
const putInLog = (guest, hz) =>
  guest.ev(`window.__app.engineLog().some((l) => String(l).includes("the page's refresh rate ${hz} Hz is put in"))`);
// Diagnostic only: the page's latest measurement may be from a recheck after the guest took its rate.
const pageMeasure = (guest) => guest.ev(`(() => { const m = window.__app.hz.measurement; return m ? { measuredHz: m.measuredHz, hz: m.hz } : null; })()`);

export default {
  ...SCENARIO,
  async run({ guest, log }) {
    const start = await startDefault(guest, log);
    if (!start.ok) return result(false, start.state, start.notes);
    const notes = [...start.notes];

    // the guest asks for its rate when its menu bar is clicked (ss_dwm.c: delay-loaded there), so a File menu opened and closed gives it the chance
    let latched = await latchedInLog(guest);
    if (!latched) {
      const pop = await openMenuLabel(guest, FILE_LABEL.fx, FILE_LABEL.fy);
      notes.push(pop ? 'the File menu was opened to let the guest take its rate' : 'the File menu did not open');
      await sleep(800);
      await guest.key('Escape', 'Escape', 27);
      await sleep(800);
      latched = await latchedInLog(guest);
    }
    if (!latched) {
      const end = (await guest.state().catch(() => null)) ?? { state: 'unreadable' };
      return result(false, end.state, [...notes, 'the guest never took its rate (no DwmGetCompositionTimingInfo in the engine log): the pace has nothing to hold']);
    }

    const takenHz = await latchedHzInLog(guest);
    // Force a rate change even if headless rAF already measured 240 Hz or higher.
    const putHz = Math.max(MIN_PUT_HZ, 2 * takenHz);
    const measure = await pageMeasure(guest);
    const before = await flushRate(guest, WINDOW_MS);
    await guest.ev(`(() => { window.__app.setHz(${putHz}); return true; })()`);
    await sleep(SETTLE_MS);
    const after = await flushRate(guest, WINDOW_MS);
    const put = await putInLog(guest, putHz);

    const end = (await guest.state().catch(() => null)) ?? { state: 'unreadable' };
    // the 0.8..1.25 band is a known bound: the flush counts are wall-clock over 2 s and carry the CI load's noise, while the bug is 2-4x, outside it
    const ratio = before && after && before.hz > 0 ? after.hz / before.hz : null;
    const ok =
      end.state === 'engine-idle' &&
      before !== null &&
      before.hz >= MIN_RATE_HZ &&
      ratio !== null &&
      ratio >= RATIO_MIN &&
      ratio <= RATIO_MAX &&
      takenHz !== null &&
      put;
    notes.push(`${fmt(`before setHz(${putHz})`, before)}; ${fmt(`after setHz(${putHz})`, after)}; ratio ${ratio === null ? 'n/a' : ratio.toFixed(2)}; the guest took ${takenHz} Hz, the engine got the put ${put ? 'yes' : 'no'}, the page measured ${measure?.measuredHz ?? 'nothing'} Hz (${measure?.hz ?? 'n/a'} Hz)`);
    log(notes[notes.length - 1]);
    return result(ok, end.state, notes, { before, after, ratio, putHz, takenHz, put });
  },
};
