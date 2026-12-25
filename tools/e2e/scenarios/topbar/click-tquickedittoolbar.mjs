// topbar/click-tquickedittoolbar: a left click on the top bar's part tquickedittoolbar (its place from the window table), at the point of the part nearest to its centre that no other shown window holds.
// At DPR 2 the centre is held by the child TQuickEditToolbarPanel, which is drawn over the part, so a click there reaches the panel and not the part. The point is taken from the table's current rectangles (no fixed place).
// The windows that are parents of the part are drawn under it and do not count. The verdict is lib/topbar.mjs gradePartOperation's click result, unchanged; the picture is read over the part's rectangle as partOperation reads it.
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

/**
 * the point of the part's rectangle nearest to its centre that no other shown window holds (guest px, the point is the pixel's index;
 * the distance is from the pixel's centre). The other windows are the table's top-level and visible child windows, except the part and its parents.
 * Null when every point of the rectangle is held.
 */
export function clearPoint(t, lid, r) {
  const behind = parentsOf(t, lid);
  const others = [
    ...t.top.filter((w) => w.lid !== lid && !behind.has(w.lid)),
    ...t.children.filter((c) => c.vis && c.lid !== lid && !behind.has(c.lid)).map((c) => absoluteRect(t, c.lid)).filter(Boolean),
  ].filter((q) => q.w > 0 && q.h > 0);
  const cx = r.x + r.w / 2, cy = r.y + r.h / 2;
  let best = null, bestD = Infinity;
  for (let y = r.y; y < r.y + r.h; y++) {
    for (let x = r.x; x < r.x + r.w; x++) {
      const d = (x + 0.5 - cx) ** 2 + (y + 0.5 - cy) ** 2;
      if (d < bestD && !others.some((q) => inside(q, { x, y }))) {
        best = { x, y };
        bestD = d;
      }
    }
  }
  return best;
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
  const c = clearPoint(t, hit.lid, rect);
  if (c === null) {
    return { ok: false, engineState, notes: [`${slug}: every point of ${spec.cls} lid ${hit.lid} is held by another shown window (no click)`], results: [] };
  }
  const centre = { x: rect.x + rect.w / 2, y: rect.y + rect.h / 2 };
  const holders = [
    ...t.top.filter((w) => inside(w, c)).map((w) => `lid ${w.lid} ${w.cls}`),
    ...t.children.filter((k) => k.vis && inside(absoluteRect(t, k.lid), c)).map((k) => `lid ${k.lid} ${k.cls} (child)`),
  ];
  const dpr = await guest.ev('window.devicePixelRatio');
  const base = await openLids(guest);
  const before = await pixelHashRegion(guest, rect);
  await sleep(1000);
  const control = await pixelHashRegion(guest, rect);
  const p = await guest.pointAt(c.x, c.y);
  const under = await guest.ev(`(() => { const e = document.elementFromPoint(${p.x}, ${p.y}); return e ? [e.tagName, e.id || null].filter(Boolean).join(' ') : null; })()`);
  const from = await guest.ev('window.__app.engineCount()');
  await traceOn(guest);
  let after;
  try {
    await guest.click(c.x, c.y);
    await sleep(1200);
    after = await pixelHashRegion(guest, rect);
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
  const colours = regionColours(await picture(guest), rect);
  const verdict = grade.ok ? 'effect' : grade.animating ? 'no verifiable effect (moves by itself)' : 'no effect';
  const windowText = win ? `lid ${win.lid} ${win.cls}${reached ? ' (the part)' : ' (not the part)'}` : hwnd ? `not in the trace (final ${hwnd})` : 'not traced';
  const note = `${slug} click at ${c.x},${c.y} (the nearest point to the centre ${centre.x},${centre.y} that no other shown window holds; dpr ${dpr}): ${verdict} (holders ${holders.join(', ') || 'none'}; window the press reached ${windowText}; picture ${grade.changed ? 'changed' : 'unchanged'}${grade.animating ? ', moves by itself' : ''}; opened ${opened.join(',') || 'none'}; rect ${rect.x},${rect.y} ${rect.w}x${rect.h} colours ${colours}; under the point ${under ?? 'none'})`;
  const row = {
    part: slug, op: 'click', cls: spec.cls, n: spec.n, lid: hit.lid, rect, point: c, centre, dpr,
    before, control, after, animating: grade.animating, changed: grade.changed, attributedChange: grade.attributedChange,
    opened, holders, colours, under, hwnd, window: win ? { lid: win.lid, cls: win.cls } : null, reached,
  };
  const hits = text.filter((l) => /^hit: (down|up) /.test(l)).slice(0, 4);
  return { ok: grade.ok, engineState: (await guest.state())?.state ?? engineState, notes: [note, ...hits], results: [row] };
}

export default defineScenario({
  id: 'topbar/click-tquickedittoolbar',
  covers: ['topbar/click/tquickedittoolbar', 'topbar/part/tquickedittoolbar'],
  displays: ['4k-dpr1', '4k-random', '4k-dpr2'],
  expectFail: 'new', // #3242: the click moves off the centre (held by the child panel at DPR 2) to the nearest point the part holds; kept until a run shows the effect (docs/topbar-click-probe-2792.md)
  async run({ guest }) {
    return clickClear(guest, 'tquickedittoolbar');
  },
});
