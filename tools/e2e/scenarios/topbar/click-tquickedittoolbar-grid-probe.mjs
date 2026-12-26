// topbar/click-tquickedittoolbar-grid-probe (Issue #3242): at DPR 2 (4k-dpr2), one left press and release at each point of the top bar's part tquickedittoolbar
// (TQuickEditToolBar, lib/topbar.mjs findPart) that no other shown window holds. The holders are those of topbar/click-tquickedittoolbar's clearPoint: the top-level windows and the
// visible child windows, except the part and its parents. The points are listed row by row over the part's rectangle; 40 at most are pressed, thinned evenly by their index in that list
// (the first and the last included). Per press: the window the press reached (the final= of its hit: down line, named by the trace), whether that is the part, whether the part's
// WM_LBUTTONDOWN is in the log (wndproc: in), and the 9 x 9 guest px around the point (changed pixels: just before the press against just after it; and one second before the press
// against just before it, the change by itself). The judged area of topbar/click-tquickedittoolbar (the part's left edge to its leftmost shown child) is read too.
// A probe: it judges no effect. ok is whether the measurement completed: the part has an area, and no press threw.
import { defineScenario } from '../../lib/scenario.mjs';
import { absoluteRect, subtree } from '../../lib/dump.mjs';
import { closeNew, newWindows, openLids, picture, windowTable } from '../../lib/common.mjs';
import { traceOn } from '../../lib/input.mjs';
import { sleep } from '../../lib/flow.mjs';
import { changedCount } from '../../lib/picture.mjs';
import { findPart, partOf } from '../../lib/topbar.mjs';

const SLUG = 'tquickedittoolbar';
const MAX_PRESSES = 40;
const NEAR = 4; // the 9 x 9 guest px around a press point
// the engine's hit line for a press (lib/input.mjs parseHit): the window the pointer's hit test chose (its final hwnd)
const FINAL = / final=(0x[0-9a-f]+|0) /;
// a wndproc: in line of WM_LBUTTONDOWN: the DispatchMessageW line names it, a CallWindowProcW line gives its number (0x201)
const LBUTTONDOWN = /WM_LBUTTONDOWN| msg=0x201 /;

/** whether a guest px point is inside a rectangle (the right and bottom edges are outside) */
const inside = (q, p) => q !== null && p.x >= q.x && p.y >= q.y && p.x < q.x + q.w && p.y < q.y + q.h;

// holdersOf, shownUnder and judgedArea repeat the definitions of topbar/click-tquickedittoolbar.mjs (clearPoint's others, shownUnder, judgedArea):
// that scenario is not to change and no lib exports them, so they are copied here; keep them in step with it.
/** the windows that hold a point as clearPoint (topbar/click-tquickedittoolbar) counts them: the top-level and the visible child windows, except the part and its parents */
function holdersOf(t, lid) {
  const parent = new Map(t.children.map((c) => [c.lid, c.parent]));
  const behind = new Set();
  for (let p = parent.get(lid); p !== undefined && !behind.has(p); p = parent.get(p)) behind.add(p);
  return [
    ...t.top.filter((w) => w.lid !== lid && !behind.has(w.lid)),
    ...t.children.filter((c) => c.vis && c.lid !== lid && !behind.has(c.lid)).map((c) => absoluteRect(t, c.lid)).filter(Boolean),
  ].filter((q) => q.w > 0 && q.h > 0);
}

/** every point of the rectangle r that no holder holds, row by row (guest px: the pixel's index) */
function freePoints(holders, r) {
  const out = [];
  for (let y = r.y; y < r.y + r.h; y++) {
    for (let x = r.x; x < r.x + r.w; x++) {
      if (!holders.some((q) => inside(q, { x, y }))) out.push({ x, y });
    }
  }
  return out;
}

/** the points to press: the list itself when it has `max` points or fewer, else `max` points evenly spaced by index (the first and the last included); each keeps its index in the list */
function thin(list, max) {
  const n = list.length;
  const idx = n <= max ? list.map((_, i) => i) : Array.from({ length: max }, (_, i) => Math.round((i * (n - 1)) / (max - 1)));
  return idx.map((index) => ({ ...list[index], index }));
}

/** whether a child window is shown: it and every window between it and the part are visible (as topbar/click-tquickedittoolbar) */
function shownUnder(t, lid, c) {
  const byLid = new Map(t.children.map((k) => [k.lid, k]));
  let cur = c;
  while (cur.parent !== lid) {
    cur = byLid.get(cur.parent);
    if (!cur?.vis) return false;
  }
  return true;
}

/** the area the picture is judged on (as topbar/click-tquickedittoolbar): from the part's left edge to the left edge of its leftmost shown child; the whole rectangle when there is none */
function judgedArea(t, lid, r) {
  const kids = subtree(t, lid)
    .filter((c) => c.vis && c.w > 0 && c.h > 0 && shownUnder(t, lid, c))
    .map((c) => ({ lid: c.lid, cls: c.cls, rect: absoluteRect(t, c.lid) }))
    .filter((k) => k.rect !== null);
  if (kids.length === 0) return { area: { ...r }, first: null };
  const first = kids.reduce((a, b) => (b.rect.x < a.rect.x ? b : a));
  const edge = Math.min(Math.max(first.rect.x, r.x), r.x + r.w);
  return { area: { x: r.x, y: r.y, w: edge - r.x, h: r.h }, first: { lid: first.lid, cls: first.cls, x: first.rect.x } };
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

/** one left press and release at p, and what it reached (the lids of the windows that got WM_LBUTTONDOWN, the final window of the hit, the 9 x 9 around p) */
async function pressAt(guest, lid, rect, area, p) {
  const near = { x: p.x - NEAR, y: p.y - NEAR, w: 2 * NEAR + 1, h: 2 * NEAR + 1 };
  const before = await picture(guest);
  await sleep(1000);
  const control = await picture(guest);
  const base = await openLids(guest);
  const from = await guest.ev('window.__app.engineCount()');
  let thrown = null;
  try {
    await guest.click(p.x, p.y);
    await sleep(1200);
  } catch (e) {
    thrown = String(e?.message ?? e).slice(0, 200);
  }
  const after = await picture(guest);
  const inc = await guest.ev(`window.__app.engineLogSince(${Number(from)})`);
  const text = inc.lines.map((l) => String(l).replace(/^\[err\] /, ''));
  const hwnd = text.filter((l) => l.startsWith('hit: down ')).map((l) => FINAL.exec(l)?.[1]).find((f) => f !== undefined && f !== '0' && f !== '0x0') ?? null;
  const win = hwnd ? windowOf(text, hwnd) : null;
  const lbd = [...new Set(text.filter((l) => /^wndproc: in /.test(l) && LBUTTONDOWN.test(l)).map((l) => Number(/ lid=(\d+) /.exec(l)?.[1] ?? NaN)).filter(Number.isFinite))];
  const fresh = await newWindows(guest, base);
  const opened = [...fresh.pops, ...fresh.others].map((w) => w.cls);
  await closeNew(guest, base);
  const now = absoluteRect(await windowTable(guest), lid);
  const moved = now === null || now.x !== rect.x || now.y !== rect.y || now.w !== rect.w || now.h !== rect.h;
  return {
    x: p.x, y: p.y, index: p.index, inJudged: inside(area, p),
    hwnd, finalLid: win?.lid ?? null, finalCls: win?.cls ?? null, reached: win !== null && win.lid === lid,
    partDown: lbd.includes(lid), lbdLids: lbd,
    nearChanged: changedCount(control, after, near), nearSelf: changedCount(before, control, near),
    opened, partMoved: moved, lines: text.length, lost: inc.lost, thrown,
  };
}

export default defineScenario({
  id: 'topbar/click-tquickedittoolbar-grid-probe',
  displays: ['4k-dpr2'],
  async run({ guest }) {
    const dpr = await guest.ev('window.devicePixelRatio');
    const spec = partOf(SLUG);
    const t = await windowTable(guest);
    const hit = findPart(t, spec);
    const rect = hit ? absoluteRect(t, hit.lid) : null;
    const engineState = (await guest.state())?.state ?? null;
    if (!hit || !rect || rect.w < 1 || rect.h < 1) {
      return { ok: false, engineState, notes: [`${SLUG}: no ${spec.cls} #${spec.n} with an area in the window table`], results: [] };
    }
    const { area, first } = judgedArea(t, hit.lid, rect);
    const reach = first ? `leftmost shown child ${first.cls} lid ${first.lid} at x ${first.x}` : 'no shown child window';
    const free = freePoints(holdersOf(t, hit.lid), rect);
    const chosen = thin(free, MAX_PRESSES);
    const presses = [];
    await traceOn(guest);
    try {
      for (const p of chosen) presses.push(await pressAt(guest, hit.lid, rect, area, p));
    } finally {
      await guest.ev('window.__app.windowApiTrace(false)');
    }
    const count = (f) => presses.filter(f).length;
    const reached = count((r) => r.reached);
    const partDown = count((r) => r.partDown);
    const changedAfter = count((r) => r.nearChanged > 0);
    const changedBySelf = count((r) => r.nearSelf > 0);
    const threw = count((r) => r.thrown !== null);
    const finals = new Map();
    for (const r of presses) {
      const k = r.finalLid === null ? 'none' : String(r.finalLid);
      finals.set(k, (finals.get(k) ?? 0) + 1);
    }
    const finalText = [...finals].map(([k, n]) => `lid ${k} x${n}`).join(', ') || 'none';
    const step = free.length > MAX_PRESSES ? (free.length - 1) / (MAX_PRESSES - 1) : null;
    const summary = `${SLUG} (DPR ${dpr}, lid ${hit.lid} ${spec.cls}): rect ${rect.x},${rect.y} ${rect.w}x${rect.h}; judged area ${area.x},${area.y} ${area.w}x${area.h} (${reach})`;
    const counts = `free points (no other shown window holds them): ${free.length}; pressed ${presses.length}${step === null ? ' (all of them)' : `, thinned evenly by index (every ${step.toFixed(2)} of the list, the first and the last included)`}`;
    const totals = `final window of the presses: ${finalText}; reached the part: ${reached} of ${presses.length}; the part's WM_LBUTTONDOWN in the log: ${partDown} of ${presses.length}; 9 x 9 changed after the press: ${changedAfter} of ${presses.length} (changed before the press by itself: ${changedBySelf}); presses that threw: ${threw}`;
    const perPress = presses.map((r, i) => `press ${i + 1}/${presses.length} at ${r.x},${r.y} (index ${r.index}, ${r.inJudged ? 'in' : 'out of'} the judged area): final ${r.hwnd ?? 'none'} lid ${r.finalLid ?? 'none'} (${r.reached ? 'the part' : 'not the part'}); part WM_LBUTTONDOWN ${r.partDown ? 'yes' : 'no'}; 9 x 9 changed ${r.nearChanged} (by itself ${r.nearSelf}); opened ${r.opened.join(',') || 'none'}; part ${r.partMoved ? 'moved' : 'not moved'}; lines ${r.lines}${r.lost ? `, lost ${r.lost}` : ''}${r.thrown ? `, threw ${r.thrown}` : ''}`);
    const notes = presses.length === 0 ? [summary, counts, `${SLUG}: no point is free of other shown windows (0 points)`] : [summary, counts, totals, ...perPress];
    const row = {
      part: SLUG, dpr, lid: hit.lid, cls: spec.cls, rect, area, judged: first, free: free.length, pressed: presses.length, step,
      finals: Object.fromEntries(finals), reached, partDown, changedAfter, changedBySelf, threw, presses,
    };
    return { ok: threw === 0, engineState: (await guest.state())?.state ?? engineState, notes, results: [row] };
  },
});
