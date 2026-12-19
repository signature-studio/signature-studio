// topbar/cpu-load-probe (Issue #2394): reads the top bar's CPU Load number from the guest's memory in an idle section and a playing section, with the engine's busy time (window.__app.idles) of each.
// A probe: it covers no feature (topbar/value/cpu is covered by the Issue #2379 scenario). ok needs an integer-only string in both sections and busy time while playing.
import { defineScenario } from '../../lib/scenario.mjs';
import { absoluteRect } from '../../lib/dump.mjs';
import { pixelHashRegion, windowTable } from '../../lib/common.mjs';
import { sleep } from '../../lib/flow.mjs';
import { findPart, partOf } from '../../lib/topbar.mjs';

const MARKERS = ['CPU', 'Load'];
const RADIUS = 600;
// the shortest printable run listed: 1, so that a one-digit value is listed (the default 2 drops it; minRun, #2411)
const MIN_RUN = 1;
const INTEGER = /^\d{1,3}$/;
const LIST_MAX = 40;
const IDLE_MS = 10000;
const PLAY_MS = 5000;
// the CPU field: the 8th shown TQuickEditToolbarPanel (the features/generated/topbar.tsv numbering: at 301,0 196x41 in the top bar's first row)
const CPU_PART = 'tquickedittoolbarpanel-8';
const SNAP = `(() => { const a = window.__app; return { abs: performance.timeOrigin + performance.now(), idles: a.idles.map((x) => [x.at, x.busyMs]) }; })()`;

const snap = (guest) => guest.ev(SNAP);

/** the engine's idle reports between two snapshots and their busy time (by the time of each report) */
function busyOf(a, b) {
  const inside = b.idles.filter(([at]) => at > a.abs && at <= b.abs);
  return { busyMs: inside.reduce((t, [, busy]) => t + (typeof busy === 'number' ? busy : 0), 0), reports: inside.length };
}

/** per marker: the places it is found at, the runs listed near them, and the integer-only runs with their counts */
async function readNumbers(guest) {
  const out = [];
  for (const marker of MARKERS) {
    const t = await guest.ev(`window.__app.guestText(${JSON.stringify([marker])}, ${RADIUS}, ${MIN_RUN})`);
    const near = t.near ?? [];
    const runs = near.flatMap((n) => n.runs.map(String));
    const counts = new Map();
    for (const r of runs) if (INTEGER.test(r)) counts.set(r, (counts.get(r) ?? 0) + 1);
    out.push({ marker, places: near.length, runs: runs.length, ints: [...counts].map(([value, count]) => ({ value, count })) });
  }
  return out;
}

/** a section: the engine's busy time and the field's picture around the wait. The picture is hashed before the first snapshot (a hash takes about 2 s at 4k, and it must not count as the section's time); start (optional) runs after that snapshot, the numbers are read before stop (optional) */
async function section(guest, rect, ms, start = null, stop = null) {
  const pa = await pixelHashRegion(guest, rect);
  const a = await snap(guest);
  if (start) await start();
  await sleep(ms);
  const b = await snap(guest);
  const reads = await readNumbers(guest);
  if (stop) await stop();
  const pb = await pixelHashRegion(guest, rect);
  const busy = busyOf(a, b);
  return { wallMs: Math.round(b.abs - a.abs), busyMs: busy.busyMs, reports: busy.reports, pictureChanged: pa !== pb, reads };
}

const found = (reads) => reads.some((r) => r.ints.length > 0);
const ints = (reads) => reads.map((r) => r.ints.map((i) => i.value));
const listed = (reads) => {
  const parts = reads.filter((r) => r.ints.length > 0).map((r) => {
    const shown = r.ints.slice(0, LIST_MAX).map((i) => `${i.value} x${i.count}`);
    return `${r.marker} ${shown.join(', ')}${r.ints.length > LIST_MAX ? ` (+${r.ints.length - LIST_MAX} more)` : ''}`;
  });
  return parts.length ? parts.join('; ') : 'none';
};
const missed = (reads) => reads
  .filter((r) => r.ints.length === 0)
  .map((r) => `${r.marker} (${r.places === 0 ? 'not in the guest\'s memory' : `${r.places} places, ${r.runs} runs, no integer-only run`})`)
  .join('; ');
const sectionNote = (name, s) => `${name}: wall ${s.wallMs} ms; busyMs ${s.busyMs.toFixed(1)} over ${s.reports} idle reports; field picture ${s.pictureChanged ? 'changed' : 'unchanged'}; integers read: ${listed(s.reads)}`;

export default defineScenario({
  id: 'topbar/cpu-load-probe',
  covers: [],
  displays: ['4k-dpr1'],
  async run({ guest }) {
    const t = await windowTable(guest);
    const hit = findPart(t, partOf(CPU_PART));
    const rect = hit ? absoluteRect(t, hit.lid) : null;
    const engineState = (await guest.state())?.state ?? null;
    if (!rect || rect.w < 1 || rect.h < 1) {
      return { ok: false, engineState, notes: [`${CPU_PART}: no TQuickEditToolbarPanel with an area in the window table (the CPU field's place is unknown)`], results: [] };
    }
    const idle = await section(guest, rect, IDLE_MS);
    await guest.focusDesktop();
    const space = () => guest.key('Space', 'Space', 32);
    const play = await section(guest, rect, PLAY_MS, space, space);
    await sleep(300);
    const idleOk = found(idle.reads);
    const playOk = found(play.reads);
    const busyOk = play.busyMs > 0;
    const ok = idleOk && playOk && busyOk;
    const same = JSON.stringify(ints(idle.reads)) === JSON.stringify(ints(play.reads));
    const notes = [
      `CPU field ${CPU_PART} (lid ${hit.lid}) at ${rect.x},${rect.y} ${rect.w}x${rect.h}; markers ${MARKERS.join(', ')}; radius ${RADIUS}; minRun ${MIN_RUN}`,
      sectionNote('idle (no input, 10 s)', idle),
      sectionNote('playing (Space, 5 s)', play),
    ];
    if (idleOk && playOk) notes.push(`the integers read are ${same ? 'the same in both sections (no change with the playback)' : 'not the same in both sections'}`);
    if (!idleOk) notes.push(`ok false: no integer read in the idle section; not read: ${missed(idle.reads)}`);
    if (!playOk) notes.push(`ok false: no integer read in the playing section; not read: ${missed(play.reads)}`);
    if (!busyOk) notes.push(`ok false: busyMs sum is 0 in the playing section (${play.reports} idle reports)`);
    const row = {
      probe: 'topbar/cpu-load-probe', part: CPU_PART, rect, markers: MARKERS, radius: RADIUS, minRun: MIN_RUN,
      idle: { wallMs: idle.wallMs, busyMs: Math.round(idle.busyMs * 10) / 10, reports: idle.reports, pictureChanged: idle.pictureChanged, reads: idle.reads },
      playing: { wallMs: play.wallMs, busyMs: Math.round(play.busyMs * 10) / 10, reports: play.reports, pictureChanged: play.pictureChanged, reads: play.reads },
      sameIntegers: same, ok,
    };
    return { ok, engineState: (await guest.state())?.state ?? engineState, notes, results: [row] };
  },
});
