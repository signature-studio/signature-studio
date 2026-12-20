// input/cursor-window-edge-provenance (Issue #2729): a diagnosis, not a check of the cursor's shape. The eight edges and corners of a sizable TMIDIForm window (the Settings window, F10)
// are visited in turn with the window-API trace on (off at the end). For each one the note gives the point, the desk's cursor (a picture as its id and its CSS with the URL cut), the ht of
// the move's hit line and the window it went to (final), the SetCursor lines the move printed (handle and idc), and the page's reason (appCursor().why). ok only says that the measurement took place:
// a hit line, a cursor value and a reason for every edge. A window that is not found is not measured (ok false).
import { createHash } from 'node:crypto';
import { defineScenario } from '../../lib/scenario.mjs';
import * as I from '../../lib/input.mjs';

const DIRS = ['N', 'S', 'E', 'W', 'NE', 'SW', 'NW', 'SE'];
const MIN_SIZE = 150;
const HIT_WAIT_MS = 3000;
const SET_CURSOR = /window-api: SetCursor (0x[0-9a-f]+|0) idc=(\d+)/;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const sha8 = (s) => createHash('sha1').update(s).digest('hex').slice(0, 8);
const isSizable = (x) => x.cls === 'TMIDIForm' && x.vis !== false && x.rect && x.rect.w >= MIN_SIZE && x.rect.h >= MIN_SIZE;
const engineState = async (guest) => (await guest.state())?.state ?? null;

/** the move's hit lines since the mark: the engine answers a move at its next idle, so they are read until one comes (3 s at most) */
async function moveHits(guest, mark) {
  const t0 = Date.now();
  for (;;) {
    const hits = (await I.hitsSince(guest, mark)).filter((h) => h.what === 'move');
    if (hits.length > 0 || Date.now() - t0 >= HIT_WAIT_MS) return hits;
    await sleep(150);
  }
}

/** the SetCursor lines since the mark: the handle and the standard cursor identifier (idc) */
async function setCursorsSince(guest, mark) {
  const lines = await guest.ev(`window.__app.engineLog().slice(${Number(mark)}).filter((l) => /window-api: SetCursor /.test(l))`);
  return lines.map((l) => SET_CURSOR.exec(l)).filter(Boolean).map((m) => ({ handle: m[1], idc: Number(m[2]) }));
}

/** the pointer 2 px inside one edge: the cursor the desk shows there, and what the engine did with the move */
async function measureEdge({ guest, page }, rect, dir) {
  const p = I.edgePoint(rect, dir);
  const mark = await I.logMark(guest);
  const css = await I.cursorAt(guest, page, p.x, p.y);
  const hits = await moveHits(guest, mark);
  const sets = await setCursorsSince(guest, mark);
  const app = await I.appCursor(page);
  const last = hits.at(-1) ?? null;
  const shown = css.startsWith('image-set(') ? `picture ${sha8(css)} ${css.replace(/url\("[^"]*"\)/, 'url(…)')}` : css;
  const hit = last ? `hit move ht ${last.ht} final ${last.final} (${hits.length} line${hits.length === 1 ? '' : 's'})` : 'no hit line';
  const set = sets.length > 0 ? sets.map((s) => `SetCursor ${s.handle} idc ${s.idc}`).join(', ') : 'no SetCursor line';
  return {
    row: { dir, at: `${p.x},${p.y}`, css, hits: hits.length, ht: last ? last.ht : null, final: last ? last.final : null, setCursor: sets, why: app.why || null },
    note: `${dir} at ${p.x},${p.y}: cursor ${shown}; ${hit}; ${set}; why: ${app.why || '(none)'}`,
  };
}

async function measure(ctx) {
  const { guest } = ctx;
  const w = await I.ensureShown(guest, isSizable, 10);
  if (!w) {
    return { ok: false, engineState: await engineState(guest), notes: [`no TMIDIForm of ${MIN_SIZE} px or more in each direction (the Settings window, F10) in the window table: not measured`] };
  }
  const notes = [`TMIDIForm "${w.label}" ${w.rect.w}x${w.rect.h} at ${w.rect.x},${w.rect.y}`];
  const rows = [];
  for (const dir of DIRS) {
    const m = await measureEdge(ctx, w.rect, dir);
    rows.push(m.row);
    notes.push(m.note);
  }
  const ok = rows.every((r) => r.hits > 0 && Boolean(r.css) && Boolean(r.why));
  return { ok, engineState: await engineState(guest), notes, results: rows };
}

export default defineScenario({
  id: 'input/cursor-window-edge-provenance',
  covers: ['input/cursor/window-edge'],
  async run(ctx) {
    const { guest } = ctx;
    await I.traceOn(guest);
    await sleep(300);
    let base = null;
    try {
      base = I.lidsOf((await I.deskNow(guest)).table);
      return await measure(ctx);
    } finally {
      await guest.ev('window.__app.windowApiTrace(false)');
      if (base) await I.closeFresh(guest, base);
    }
  },
});
