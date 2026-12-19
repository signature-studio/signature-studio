// topbar/cpu-load-source (Issue #2589): where the top bar's CPU Load text comes from. The window-API trace is on for the whole scenario, so every text call that the engine draws
// is in the engine log as a text-draw: line (ss_gdi.c text_run) with its device cell. A diagnosis only (it covers no feature): the text drawn inside the CPU field
// (tquickedittoolbarpanel-8) is counted per section, idle (no input, 10 s) and playing (Space, 5 s), with the last string drawn into the field by the end of each section.
// The control is the memory field (the rightmost TQuickEditToolbarPanel of the top row): its " MB" draws must land in its rectangle, which checks the coordinates.
// ok: both rectangles are found and both sections are read. Whether the CPU string changes between the sections is written to the notes only.
import { defineScenario } from '../../lib/scenario.mjs';
import { absoluteRect } from '../../lib/dump.mjs';
import { windowTable } from '../../lib/common.mjs';
import { sleep } from '../../lib/flow.mjs';
import { findPart, partOf } from '../../lib/topbar.mjs';

const CPU_PART = 'tquickedittoolbarpanel-8';
const PANEL_CLASS = 'TQuickEditToolbarPanel';
const IDLE_MS = 10000;
const PLAY_MS = 5000;
// the engine log reaches the page in batches: each section ends after a short settle, so that its last lines are in its range
const SETTLE_MS = 300;
const TOL = 4;
const LIST_MAX = 40;
const TEXT_DRAW = /^(?:\[err\] )?text-draw: (\S+) hdc=\S+ x=-?\d+ y=-?\d+ cell=(-?\d+),(-?\d+),(-?\d+),(-?\d+) text="(.*)"$/;
const SPACE = (guest) => guest.key('Space', 'Space', 32);
const logLength = (guest) => guest.ev('window.__app.engineLog().length');
const asioNow = (guest) => guest.ev("(() => { const d = window.__app.audio ? window.__app.audio.detail() : null; return { asioCpuPctAvg: d?.asioCpuPctAvg ?? null, asioQuanta: d?.asioQuanta ?? null }; })()");

/** the text-draw: lines of engineLog()[from, to) that the rectangle holds (the cell's centre, within TOL): counts and the distinct strings only, the lines are not kept.
 *  mbAll / mbInside: the lines with " MB" (anywhere / in the rectangle); mbCells: the cells of the first three of them. */
function scanCode(from, to, r) {
  return `(() => {
    const L = window.__app.engineLog();
    const end = Math.min(${to}, L.length);
    const re = ${TEXT_DRAW};
    const counts = new Map();
    const mbCells = [];
    let texts = 0, inside = 0, last = null, mbAll = 0, mbInside = 0;
    for (let i = ${from}; i < end; i++) {
      const m = re.exec(String(L[i]));
      if (!m) continue;
      texts++;
      const cx = (Number(m[2]) + Number(m[4])) / 2, cy = (Number(m[3]) + Number(m[5])) / 2;
      const isIn = cx >= ${r.x - TOL} && cx < ${r.x + r.w + TOL} && cy >= ${r.y - TOL} && cy < ${r.y + r.h + TOL};
      if (m[6].includes(' MB')) {
        mbAll++;
        if (mbCells.length < 3) mbCells.push([Number(m[2]), Number(m[3]), Number(m[4]), Number(m[5])]);
        if (isIn) mbInside++;
      }
      if (!isIn) continue;
      inside++;
      last = m[6];
      counts.set(m[6], (counts.get(m[6]) ?? 0) + 1);
    }
    const strings = [...counts].map(([text, count]) => ({ text, count })).sort((a, b) => b.count - a.count);
    return { lines: L.length, texts, inside, last, distinct: strings.length, strings: strings.slice(0, ${LIST_MAX}), mbAll, mbInside, mbCells };
  })()`;
}
const scan = (guest, from, to, r) => guest.ev(scanCode(from, to, r));

/** the rightmost shown TQuickEditToolbarPanel of the top row (the panels whose top is within TOL of the highest one); null when there is none */
function memoryControl(t) {
  const panels = t.children.filter((c) => c.cls === PANEL_CLASS && c.vis)
    .map((c) => ({ lid: c.lid, rect: absoluteRect(t, c.lid) }))
    .filter((p) => p.rect && p.rect.w > 0 && p.rect.h > 0);
  if (panels.length === 0) return null;
  const top = Math.min(...panels.map((p) => p.rect.y));
  const row = panels.filter((p) => p.rect.y <= top + TOL);
  const right = row.reduce((a, b) => (b.rect.x > a.rect.x ? b : a));
  return { lid: right.lid, rect: right.rect, rowPanels: row.length, topPanels: panels.length };
}

/** a section: the engine log's length at its start and at its end (its lines are [from, to)), the wall time, and the ASIO numbers at both ends */
async function section(guest, ms, start = null) {
  const from = await logLength(guest);
  const a = await asioNow(guest);
  const t0 = Date.now();
  if (start) await start();
  await sleep(ms);
  await sleep(SETTLE_MS);
  const to = await logLength(guest);
  const b = await asioNow(guest);
  return { from, to, wallMs: Date.now() - t0, asio: { start: a, end: b } };
}

const shown = (strings, distinct) => {
  if (strings.length === 0) return 'none';
  const list = strings.map((s) => `"${s.text}" x${s.count}`).join(', ');
  return distinct > strings.length ? `${list} (+${distinct - strings.length} more distinct)` : list;
};
const textsOf = (scanned) => scanned.strings.map((s) => s.text).sort();

export default defineScenario({
  id: 'topbar/cpu-load-source',
  covers: [],
  displays: ['4k-dpr1'],
  async run({ guest }) {
    const t = await windowTable(guest);
    const hit = findPart(t, partOf(CPU_PART));
    const cpu = hit ? absoluteRect(t, hit.lid) : null;
    const mem = memoryControl(t);
    const engineState = (await guest.state())?.state ?? null;
    if (!cpu || cpu.w < 1 || cpu.h < 1 || !mem) {
      const notes = [];
      if (!cpu || cpu.w < 1 || cpu.h < 1) notes.push(`${CPU_PART}: no TQuickEditToolbarPanel with an area in the window table (the CPU field's place is unknown)`);
      if (!mem) notes.push(`memory control: no shown TQuickEditToolbarPanel with an area in the top row (the control's place is unknown)`);
      return { ok: false, engineState, notes, results: [] };
    }
    const memRect = mem.rect;
    await guest.ev('window.__app.windowApiTrace(true)');
    let idle, play, idleScan, playScan, playLast, memScan;
    try {
      idle = await section(guest, IDLE_MS);
      await guest.focusDesktop();
      play = await section(guest, PLAY_MS, () => SPACE(guest));
      await SPACE(guest);
      await sleep(SETTLE_MS);
      // the trace is on from the start of the idle section, so each scan from idle.from ends with the string on the screen at that point
      idleScan = await scan(guest, idle.from, idle.to, cpu);
      playScan = await scan(guest, play.from, play.to, cpu);
      playLast = await scan(guest, idle.from, play.to, cpu);
      memScan = await scan(guest, idle.from, play.to, memRect);
    } finally {
      await guest.ev('window.__app.windowApiTrace(false)');
    }
    const recorded = [idleScan, playScan, playLast, memScan].every((s) => s && typeof s.texts === 'number');
    const ok = recorded;
    const changed = JSON.stringify(textsOf(idleScan)) !== JSON.stringify(textsOf(playScan)) || idleScan.last !== playLast.last;
    const noDraws = idleScan.inside + playScan.inside === 0 && playLast.last === null;
    const mbConfirmed = memScan.mbInside > 0;
    const mbNote = mbConfirmed ? 'confirmed' : memScan.mbAll === 0 ? 'not checked (no " MB" line in the trace)' : 'not confirmed (the " MB" lines are outside the memory rectangle)';
    const cells = memScan.mbCells.map((c) => c.join(',')).join(' ') || 'none';
    const notes = [
      `CPU field ${CPU_PART} (lid ${hit.lid}) at ${cpu.x},${cpu.y} ${cpu.w}x${cpu.h}; memory control: rightmost top-row TQuickEditToolbarPanel lid ${mem.lid} at ${memRect.x},${memRect.y} ${memRect.w}x${memRect.h} (${mem.rowPanels} of ${mem.topPanels} panels in the top row); tolerance ${TOL} px; engine log ${idle.from} lines at the start`,
      `idle (no input, 10 s): wall ${idle.wallMs} ms; text-draw lines ${idleScan.texts} (CPU field: ${idleScan.inside}, ${idleScan.distinct} distinct); strings ${shown(idleScan.strings, idleScan.distinct)}; last drawn in the CPU field by the end: ${idleScan.last === null ? 'none' : `"${idleScan.last}"`}; asioCpuPctAvg ${idle.asio.start.asioCpuPctAvg} -> ${idle.asio.end.asioCpuPctAvg} %, asioQuanta ${idle.asio.start.asioQuanta} -> ${idle.asio.end.asioQuanta}`,
      `playing (Space, 5 s): wall ${play.wallMs} ms; text-draw lines ${playScan.texts} (CPU field: ${playScan.inside}, ${playScan.distinct} distinct); strings ${shown(playScan.strings, playScan.distinct)}; last drawn in the CPU field by the end: ${playLast.last === null ? 'none' : `"${playLast.last}"`}; asioCpuPctAvg ${play.asio.start.asioCpuPctAvg} -> ${play.asio.end.asioCpuPctAvg} %, asioQuanta ${play.asio.start.asioQuanta} -> ${play.asio.end.asioQuanta}`,
      noDraws ? 'the CPU field drew no text in either section and none is on the screen from the trace (nothing to compare; diagnosis only)' : `CPU field strings ${changed ? 'change between the sections or by the end (see above)' : 'are the same in both sections and at the end'} (diagnosis only, not judged)`,
      `memory control: " MB" lines ${memScan.mbAll} in the trace, ${memScan.mbInside} inside the memory rectangle; first cells ${cells} (memory rectangle ${memRect.x},${memRect.y} ${memRect.w}x${memRect.h}); correspondence ${mbNote} (diagnosis only)`,
      `ok ${ok}: both rectangles found; the trace recorded both sections (${recorded ? 'yes' : 'no'})`,
    ];
    const row = {
      probe: 'topbar/cpu-load-source', cpu: { part: CPU_PART, lid: hit.lid, rect: cpu }, memory: { lid: mem.lid, rect: memRect, rowPanels: mem.rowPanels, topPanels: mem.topPanels },
      idle: { wallMs: idle.wallMs, texts: idleScan.texts, inside: idleScan.inside, distinct: idleScan.distinct, strings: idleScan.strings, last: idleScan.last, asio: idle.asio },
      playing: { wallMs: play.wallMs, texts: playScan.texts, inside: playScan.inside, distinct: playScan.distinct, strings: playScan.strings, last: playLast.last, asio: play.asio },
      memory: { mbAll: memScan.mbAll, mbInside: memScan.mbInside, mbCells: memScan.mbCells, strings: memScan.strings },
      changed, ok,
    };
    return { ok, engineState: (await guest.state())?.state ?? engineState, notes, results: [row] };
  },
});
