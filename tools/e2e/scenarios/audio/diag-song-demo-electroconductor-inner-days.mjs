// audio/diag-song-demo-electroconductor-inner-days: a diagnosis of the song's output, not a judgement (Issue #2465). The demo song "Electroconductor - Inner Days - Original" (Data\Demo projects\Demo songs\Electroconductor - Inner Days - Original.flp) is opened by the open box (Ctrl+O) and set to Song mode as audio/song-mode-plays does. Three rounds of play and stop (6 s each) report the output's underrun and non-silent quanta, the transport and the device, and the engine's busy share (lib/perf.mjs busyPctOver). A round with an underrun, or with non-silent quanta at most SOUND_MIN, adds the last 20 lines of the engine log to the notes. ok is true only when the three rounds are all measured. Displays: 4k-dpr1 (the output's numbers do not depend on the DPR).
import { defineScenario } from '../../lib/scenario.mjs';
import { dataPath, openDataFile } from '../../lib/file.mjs';
import { PLACE, WARM_MS, clickAt, detail, diff, isPlaying, playStart, playStop, rest, snap } from '../../lib/audio.mjs';
import { busyPctOver } from '../../lib/perf.mjs';

const SONG = 'Electroconductor - Inner Days - Original';
const FILE = 'Data\\Demo projects\\Demo songs\\Electroconductor - Inner Days - Original.flp';
const ROUNDS = 3;
const PLAY_MS = 6000;
const SOUND_MIN = 20;
const LOG_TAIL = 20;

const pct = (x) => (typeof x === 'number' ? `${x.toFixed(1)} %` : 'n/a');

async function round(ctx, n) {
  const { guest, page } = ctx;
  const row = { round: n, complete: false, error: null, transportAtStart: null, transportAtEnd: null, transportStopped: null, underrun: null, nonSilent: null, quanta: null, busyPct: null, busyIdles: null, seconds: null, ctxState: null, deviceState: null, logTail: null };
  try {
    row.transportAtStart = await playStart(guest, WARM_MS);
    const a = await snap(guest);
    const busy = await busyPctOver(page, PLAY_MS);
    const b = await snap(guest);
    const w = diff(a, b);
    row.transportAtEnd = await isPlaying(guest);
    const d = await detail(guest);
    Object.assign(row, { underrun: w.underrun, nonSilent: w.nonSilent, quanta: w.quanta, busyPct: busy.pct, busyIdles: busy.idles, seconds: busy.seconds, ctxState: d.ctxState, deviceState: d.deviceState });
    if (w.underrun !== 0 || w.nonSilent <= SOUND_MIN) {
      row.logTail = (await guest.ev(`window.__app.engineLog().slice(-${LOG_TAIL})`)).map((l) => String(l).slice(0, 200));
    }
    row.transportStopped = await playStop(guest);
    row.complete = true;
  } catch (e) {
    row.error = String(e?.message ?? e).slice(0, 200);
    await playStop(guest).catch(() => {});
  }
  return row;
}

export default defineScenario({
  id: 'audio/diag-song-demo-electroconductor-inner-days',
  covers: [],
  displays: ['4k-dpr1'],
  async run(ctx) {
    const { guest } = ctx;
    const o = await openDataFile(ctx, dataPath(ctx.repo, FILE));
    await clickAt(guest, PLACE.pattern);
    await rest(guest);
    const rows = [];
    try {
      for (let n = 1; n <= ROUNDS; n++) rows.push(await round(ctx, n));
    } finally {
      await clickAt(guest, PLACE.pattern);
      await rest(guest);
    }
    const completed = rows.filter((r) => r.complete).length;
    const notes = [`${SONG}: opened ${o.opened} (title "${o.title}", before "${o.titleBefore}"), state ${o.state}${o.error ? `; open error ${o.error}` : ''}; Song mode set by the button (audio/song-mode-plays)`];
    for (const r of rows) {
      notes.push(r.complete
        ? `round ${r.round}: underrun +${r.underrun}, non-silent +${r.nonSilent}, quanta +${r.quanta} in ${r.seconds} s; transport at start ${r.transportAtStart}, at end ${r.transportAtEnd}, stopped ${r.transportStopped}; ctx ${r.ctxState}, device ${r.deviceState}; engine busy ${pct(r.busyPct)} (${r.busyIdles} idle reports)`
        : `round ${r.round}: not measured${r.error ? `: ${r.error}` : ''}`);
      if (r.logTail) {
        notes.push(`round ${r.round}: engine log, last ${r.logTail.length} lines`);
        notes.push(...r.logTail.map((l) => `  ${l}`));
      }
    }
    notes.push(`completed ${completed} of ${ROUNDS} rounds`);
    return {
      ok: completed === ROUNDS,
      engineState: (await guest.state())?.state ?? null,
      notes,
      results: { song: SONG, opened: o.opened, titleBefore: o.titleBefore, title: o.title, playMs: PLAY_MS, soundMin: SOUND_MIN, completed, rounds: rows },
    };
  },
});
