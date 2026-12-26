// A left click on the body of the top bar's part tquickedittoolbar, at a point of its middle row that no other shown window holds.
// The observation area is that uncovered run, extended vertically (exposedArea). The no-click control is taken over the same area.
// The area does not depend on where the part's leftmost shown child starts. In the recorded DPR 2 run that child started at x 2, so the earlier area (from the part's left edge to it) was 2 px wide (pm-work/findings/topbar-lclick-toolbar-body-grid.md).
// The pointer moves and hovers before the first picture is taken, so a change caused by hover is in the control and not in the press's change.
import { defineScenario } from '../../lib/scenario.mjs';
import { absoluteRect } from '../../lib/dump.mjs';
import { closeNew, newWindows, openLids, picture, pixelHashRegion, windowTable } from '../../lib/common.mjs';
import { traceOn } from '../../lib/input.mjs';
import { sleep } from '../../lib/flow.mjs';
import { regionColours } from '../../lib/picture.mjs';
import { findPart, gradePartOperation, partOf } from '../../lib/topbar.mjs';

// the engine's hit line for a press (lib/input.mjs parseHit): the window the pointer's hit test chose (its final hwnd)
const FINAL = / final=(0x[0-9a-f]+|0) /;

/** whether a guest px point is inside a rectangle (the right and bottom edges are outside) */
const inside = (q, p) => q !== null && p.x >= q.x && p.y >= q.y && p.x < q.x + q.w && p.y < q.y + q.h;

/** the lids of the parents of a window, nearest first (the chain ends at a top-level window) */
function parentsOf(t, lid) {
  const parent = new Map(t.children.map((c) => [c.lid, c.parent]));
  const out = new Set();
  for (let p = parent.get(lid); p !== undefined && !out.has(p); p = parent.get(p)) out.add(p);
  return out;
}

/** the rectangles that hold the pointer over the part: the table's top-level and visible child windows, except the part and its parents (guest px) */
function otherRects(t, lid) {
  const behind = parentsOf(t, lid);
  return [
    ...t.top.filter((w) => w.lid !== lid && !behind.has(w.lid)),
    ...t.children.filter((c) => c.vis && c.lid !== lid && !behind.has(c.lid)).map((c) => absoluteRect(t, c.lid)).filter(Boolean),
  ].filter((q) => q.w > 0 && q.h > 0);
}

/**
 * Find the widest uncovered run of the toolbar's middle row (guest px),
 * then extend it vertically without including any covering window.
 */
function exposedArea(r, others) {
  const free = (x, y) => !others.some((q) => inside(q, { x, y }));
  const y0 = r.y + Math.floor(r.h / 2);
  let run = null;
  for (let x = r.x; x < r.x + r.w; ) {
    if (!free(x, y0)) {
      x++;
      continue;
    }
    const x0 = x;
    while (x < r.x + r.w && free(x, y0)) x++;
    if (run === null || x - x0 > run.x1 - run.x0) run = { x0, x1: x };
  }
  if (run === null) return null;
  const rowFree = (y) => {
    for (let x = run.x0; x < run.x1; x++) if (!free(x, y)) return false;
    return true;
  };
  let top = y0, bottom = y0 + 1;
  while (top > r.y && rowFree(top - 1)) top--;
  while (bottom < r.y + r.h && rowFree(bottom)) bottom++;
  return { x: run.x0, y: top, w: run.x1 - run.x0, h: bottom - top };
}

/** the window the trace names for an hwnd (` 0x7f9900a8 lid=42 cls="TQuickEditToolBar"`): its lid and class; null when the trace has none */
function windowOf(lines, hwnd) {
  const re = new RegExp(` ${hwnd} lid=(\\d+) cls="([^"]*)"`);
  for (const l of lines) {
    const m = re.exec(l);
    if (m) return { lid: Number(m[1]), cls: m[2] };
  }
  return null;
}

async function clickClear(guest, slug) {
  const spec = partOf(slug);
  const t = await windowTable(guest);
  const hit = findPart(t, spec);
  const rect = hit ? absoluteRect(t, hit.lid) : null;
  const engineState = (await guest.state())?.state ?? null;
  if (!hit || !rect || rect.w < 1 || rect.h < 1) {
    return { ok: false, engineState, notes: [`${slug}: no ${spec.cls} #${spec.n} with an area in the window table`], results: [] };
  }
  const area = exposedArea(rect, otherRects(t, hit.lid));
  if (area === null) {
    return { ok: false, engineState, notes: [`${slug}: every point of the middle row of ${spec.cls} lid ${hit.lid} is covered by another window; no click`], results: [] };
  }
  const centre = { x: area.x + area.w / 2, y: area.y + area.h / 2 };
  const c = { x: Math.ceil(centre.x) - 1, y: Math.ceil(centre.y) - 1 };
  const holders = [
    ...t.top.filter((w) => inside(w, c)).map((w) => `lid ${w.lid} ${w.cls}`),
    ...t.children.filter((k) => k.vis && inside(absoluteRect(t, k.lid), c)).map((k) => `lid ${k.lid} ${k.cls} (child)`),
  ];
  const dpr = await guest.ev('window.devicePixelRatio');
  const p = await guest.pointAt(c.x, c.y);
  // Let hover settle before the no-click control, then press without moving.
  await guest.move(p);
  await sleep(1200);
  const base = await openLids(guest);
  const before = await pixelHashRegion(guest, area);
  await sleep(1000);
  const control = await pixelHashRegion(guest, area);
  const under = await guest.ev(`(() => { const e = document.elementFromPoint(${p.x}, ${p.y}); return e ? [e.tagName, e.id || null].filter(Boolean).join(' ') : null; })()`);
  const from = await guest.ev('window.__app.engineCount()');
  await traceOn(guest);
  let after;
  try {
    await guest.press(p, 'left', 1);
    await sleep(1200);
    after = await pixelHashRegion(guest, area);
  } finally {
    await guest.ev('window.__app.windowApiTrace(false)');
  }
  const { lines } = await guest.ev(`window.__app.engineLogSince(${Number(from)})`);
  const text = lines.map((l) => String(l).replace(/^\[err\] /, ''));
  const hwnd = text.filter((l) => l.startsWith('hit: down ')).map((l) => FINAL.exec(l)?.[1]).find((f) => f !== undefined && f !== '0' && f !== '0x0') ?? null;
  const win = hwnd ? windowOf(text, hwnd) : null;
  const reached = win !== null && win.lid === hit.lid;
  const fresh = await newWindows(guest, base);
  const opened = [...fresh.pops, ...fresh.others].map((w) => w.cls);
  await closeNew(guest, base);
  const grade = gradePartOperation({ op: 'click', slug, before, control, after, popsCount: fresh.pops.length, openedCount: opened.length });
  const ok = grade.ok && reached;
  const colours = regionColours(await picture(guest), area);
  const verdict = ok ? 'effect' : grade.ok ? 'change, but the press did not reach the part' : grade.animating ? 'no verifiable effect (moves by itself)' : 'no effect';
  const windowText = win ? `lid ${win.lid} ${win.cls}${reached ? ' (the part)' : ' (not the part)'}` : hwnd ? `not in the trace (final ${hwnd})` : 'not traced';
  const note = `${slug} click at ${c.x},${c.y} (centre of the exposed toolbar body; dpr ${dpr}; area ${area.x},${area.y} ${area.w}x${area.h}): ${verdict} (holders ${holders.join(', ') || 'none'}; window the press reached ${windowText}; picture ${grade.changed ? 'changed' : 'unchanged'}${grade.animating ? ', moves by itself' : ''}; opened ${opened.join(',') || 'none'}; part rect ${rect.x},${rect.y} ${rect.w}x${rect.h}, area colours ${colours}; under the point ${under ?? 'none'})`;
  const row = {
    part: slug, op: 'click', cls: spec.cls, n: spec.n, lid: hit.lid, rect, area, point: c, centre, dpr,
    before, control, after, animating: grade.animating, changed: grade.changed, attributedChange: grade.attributedChange,
    opened, holders, colours, under, hwnd, window: win ? { lid: win.lid, cls: win.cls } : null, reached,
  };
  const hits = text.filter((l) => /^hit: (down|up) /.test(l)).slice(0, 4);
  return { ok, engineState: (await guest.state())?.state ?? engineState, notes: [note, ...hits], results: [row] };
}

export default defineScenario({
  id: 'topbar/click-tquickedittoolbar',
  covers: ['topbar/click/tquickedittoolbar', 'topbar/part/tquickedittoolbar'],
  displays: ['4k-dpr1', '4k-random', '4k-dpr2'],
  async run({ guest }) {
    return clickClear(guest, 'tquickedittoolbar');
  },
});
