// topbar/click-tquickedittoolbar-probe (Issue #2797): where a left click on five of the top bar's parts lands, at each display's DPR (4k-dpr1, 4k-dpr2): tquickedittoolbar, tquickedittoolbarpanel, -7, -8 and -12.
// Per part, one note: its rectangle and centre from the window table (a part with no area is 面積なし and is not clicked); the windows that hold the centre (the top-level ones, then the visible child
// windows, in the table's order); the frontmost of them (the last top-level window other than the main form, else the last visible child window) and whether the part is that window; then one left click
// (lib/topbar.mjs partOperation: changed, opened, under); then the LBUTTONDOWN lines of the engine log's increment around the call (6 at most, 200 characters each; トレースなし when there are none).
// The window-API trace is on while the probe runs (it is off at the start, and the LBUTTONDOWN lines are written only while it is on), and off after it.
// A probe: it covers no feature and judges no effect; the click's result does not change ok (the verdict is #2792's). ok needs an area for all five parts.
import { defineScenario } from '../../lib/scenario.mjs';
import { absoluteRect } from '../../lib/dump.mjs';
import { MAIN_FORM, windowTable } from '../../lib/common.mjs';
import { findPart, partOf, partOperation } from '../../lib/topbar.mjs';

const PARTS = ['tquickedittoolbar', 'tquickedittoolbarpanel', 'tquickedittoolbarpanel-7', 'tquickedittoolbarpanel-8', 'tquickedittoolbarpanel-12'];
const TRACE_MAX = 6;
const TRACE_CHARS = 200;
const ENGINE_LOG_LIMIT = 50000;
const LBUTTONDOWN = /LBUTTONDOWN/;

const logLength = (guest) => guest.ev('window.__app.engineLog().length');
const logFrom = (guest, n) => guest.ev(`window.__app.engineLog().slice(${Number(n)})`);

/** whether a point is inside a rectangle (guest px; the right and bottom edges are outside) */
const inside = (r, p) => p.x >= r.x && p.x < r.x + r.w && p.y >= r.y && p.y < r.y + r.h;
const named = (h) => `lid ${h.lid} ${h.cls}${h.top ? '' : ' (child)'}`;

/** the windows that hold the point, in the window table's order: the top-level windows, then the visible child windows */
function holdersOf(t, p) {
  const out = t.top.filter((w) => inside(w, p)).map((w) => ({ lid: w.lid, cls: w.cls, top: true }));
  for (const c of t.children) {
    const r = c.vis ? absoluteRect(t, c.lid) : null;
    if (r !== null && inside(r, p)) out.push({ lid: c.lid, cls: c.cls, top: false });
  }
  return out;
}

/** one part: its note, whether it has an area, and its row. The click is partOperation's, made once; the engine log is read from before the call to after it */
async function probePart(guest, slug, dpr) {
  const spec = partOf(slug);
  const t = await windowTable(guest);
  const hit = findPart(t, spec);
  const rect = hit ? absoluteRect(t, hit.lid) : null;
  if (!hit || !rect) {
    return { area: false, note: `${slug} (DPR ${dpr}): no ${spec.cls} #${spec.n} in the window table`, row: { part: slug, dpr, found: false } };
  }
  const place = `${slug} (DPR ${dpr}, lid ${hit.lid} ${spec.cls}): rect ${rect.x},${rect.y} ${rect.w}x${rect.h}`;
  if (rect.w < 1 || rect.h < 1) {
    return { area: false, note: `${place}: 面積なし; not clicked`, row: { part: slug, dpr, lid: hit.lid, cls: spec.cls, rect, area: false } };
  }
  const c = { x: Math.floor(rect.x + rect.w / 2), y: Math.floor(rect.y + rect.h / 2) };
  const holders = holdersOf(t, c);
  const front = holders.filter((h) => h.top && h.cls !== MAIN_FORM).at(-1) ?? holders.filter((h) => !h.top).at(-1) ?? null;
  const partFront = front !== null && front.lid === hit.lid;
  const from = await logLength(guest);
  let res = null, thrown = null;
  try {
    res = await partOperation(guest, slug, 'click');
  } catch (e) {
    thrown = String(e?.message ?? e).slice(0, 200);
  }
  const to = await logLength(guest);
  const traces = (await logFrom(guest, from)).filter((l) => LBUTTONDOWN.test(l));
  const shown = traces.slice(0, TRACE_MAX).map((l) => [...l].slice(0, TRACE_CHARS).join(''));
  const row = res?.results?.[0] ?? null;
  const click = row ? `changed ${row.changed}, opened ${row.opened.join(',') || 'none'}, under ${row.under ?? 'none'}` : `threw ${thrown}`;
  const trace = traces.length === 0 ? 'トレースなし' : `${traces.length} LBUTTONDOWN line(s), first ${shown.length}: ${shown.join(' | ')}`;
  const limit = to >= ENGINE_LOG_LIMIT ? ' (the engine log is at its limit: the increment may be short)' : '';
  const note = `${place}, centre ${c.x},${c.y}; holders ${holders.length}: ${holders.map(named).join(', ') || 'none'}; frontmost ${front ? named(front) : 'none'}; the part is frontmost ${partFront}; click: ${click}; trace: ${trace}${limit}`;
  const rowOut = {
    part: slug, dpr, lid: hit.lid, cls: spec.cls, rect, area: true, centre: c, holders, frontmost: front, partFrontmost: partFront,
    click: row ? { changed: row.changed, opened: row.opened, under: row.under, clickOk: res.ok } : null, thrown, traceLines: traces.length, trace: shown, engineLog: { from, to },
  };
  return { area: true, note, row: rowOut };
}

export default defineScenario({
  id: 'topbar/click-tquickedittoolbar-probe',
  covers: [],
  displays: ['4k-dpr1', '4k-dpr2'],
  async run({ guest }) {
    const dpr = await guest.ev('window.devicePixelRatio');
    const parts = [];
    await guest.ev('window.__app.windowApiTrace(true)');
    try {
      for (const slug of PARTS) parts.push(await probePart(guest, slug, dpr));
    } finally {
      await guest.ev('window.__app.windowApiTrace(false)');
    }
    return {
      ok: parts.every((p) => p.area),
      engineState: (await guest.state())?.state ?? null,
      notes: parts.map((p) => p.note),
      results: parts.map((p) => p.row),
    };
  },
});
