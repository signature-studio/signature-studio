// topbar/lclick-panel-1-probe (Issue #3252): where the chain of a left click on TQuickEditToolbarPanel #1 (the first shown part of the class, the part of Issue #3243) stops, at the 4k-dpr1 and 4k-dpr2 displays. A probe: it covers no feature and judges no effect.
// Per display: the window table gives the part's rectangle and centre (no area: the fact is noted and no click is made). The windows that hold the centre are listed (the top-level ones, then the visible child windows, in the table's order), and whether the frontmost is the part itself: the rule of topbar/click-tquickedittoolbar-probe (the last top-level window other than the main form, else the last visible child window).
// The desk's picture is taken twice, 1000 ms apart, before the press: the part's pixels that differ between them move by themselves. One more picture right before the press is the baseline. The window-API trace is on from before the press (off in finally), and the engine log's count is kept.
// A real left-button click at the centre (guest.click), 1200 ms waited. The increment is read as topbar/lclick-chain-probe does: the interval is from the part's own WM_LBUTTONDOWN in line to its own WM_LBUTTONUP out line (both included); its lines are counted by window-API name and by wndproc (message, phase, lid); the CreateWindow lines and the new windows (class and title) are recorded.
// After 1200 ms the picture is taken again (the new windows are still open): the part's changed pixels (and those that do not count as self-moving), and the whole picture's changed pixels. Then the new windows are closed.
// The left button's input is not counted: lift/runtime writes an input line for the right button only (ss_input.c note_rbutton), so the press has no input line in the increment.
// ok needs the part found with an area and the engine engine-idle; the result does not change ok.
// Issue #3319 (DPR 2 only, after the centre click): a grid of left clicks over the part's rectangle, every GRID_STEP guest px from GRID_EDGE px inside its edges (344x82: 34 x 8 = 272 points).
// Each point: the part's picture before the press, guest.click, WAIT_MS, the increment (received: the part's own WM_LBUTTONDOWN in line), the picture (the part's changed pixels that do not move by themselves)
// and the new windows, which are closed after the point (a window that stays open is taken into the base, so it is not new again at the next point). The grid is a diagnosis: ok does not take it,
// and a throw ends the grid at that point and is recorded. The grid needs GRID_NEED_MS (2404 s measured for 272 points, with a margin): it runs only when the row's budget (--budget) has that much left,
// and is noted as not run (skipped: true, no point pressed) otherwise; without --budget it always runs. ok is read from the engine state before the grid, so the grid does not change it.
import { defineScenario } from '../../lib/scenario.mjs';
import { absoluteRect } from '../../lib/dump.mjs';
import { MAIN_FORM, closeNew, newWindows, openLids, picture, windowTable } from '../../lib/common.mjs';
import { sleep } from '../../lib/flow.mjs';
import { findPart, partOf } from '../../lib/topbar.mjs';
import { changedCount, clipRect } from '../../lib/picture.mjs';

const SLUG = 'tquickedittoolbarpanel';
const SELF_GAP_MS = 1000;
const WAIT_MS = 1200;
const GRID_STEP = 10;
const GRID_EDGE = 5;
const GRID_NEED_MS = 2700000;
const WNDPROC_MAX = 60;
const LINE_CHARS = 180;
const COUNT_LINE_CHARS = 400;
const LEFT_MESSAGES = ['WM_LBUTTONDOWN', 'WM_LBUTTONUP'];
/** one window-api: line (window-api: <name> <argument> ...): its name */
const WINDOW_API = /^window-api: (\S+)/;
/** one wndproc: line (lift/runtime/ss_win.c): its phase, its window's lid, and its message (msg=0x... when the message has no name); out lines carry ret, which is not read */
const WNDPROC = /^wndproc: (in|out|def) \S+ \S+ lid=(\d+) cls=".*?" style=\S+ ex=\S+ parent=\S+ (\S+) wp=\S+ lp=\S+(?: ret=\S+)?$/;

const short = (l) => String(l).slice(0, LINE_CHARS);

/** the engine's line count (every line received) before the left click */
const mark = (guest) => guest.ev('window.__app.engineCount()').then(Number);

/** the engine's lines received since the mark, the count now, and how many lines the page no longer keeps (lost) */
async function increment(guest, from) {
  const r = await guest.ev(`(() => { const s = window.__app.engineLogSince(${from}); return { lines: s.lines, lost: s.lost, total: window.__app.engineCount() }; })()`);
  const total = Number(r.total);
  return { total, received: total - from, lost: Number(r.lost), lines: r.lines.map((l) => String(l).replace(/^\[err\] /, '')) };
}

/** one wndproc: line, parsed (null for any other line) */
function wndproc(line) {
  const m = WNDPROC.exec(line);
  return m === null ? null : { phase: m[1], lid: Number(m[2]), msg: m[3] };
}

/** the click's interval: from the part's own WM_LBUTTONDOWN in line to its WM_LBUTTONUP out line (`to` is the last line when that UP out is not in the increment); null without an own DOWN in line */
function interval(rows, lid) {
  const from = rows.findIndex((r) => r !== null && r.phase === 'in' && r.msg === 'WM_LBUTTONDOWN' && r.lid === lid);
  if (from < 0) return null;
  const up = rows.findIndex((r, i) => i > from && r !== null && r.phase === 'out' && r.msg === 'WM_LBUTTONUP' && r.lid === lid);
  return { from, to: up < 0 ? rows.length - 1 : up, closed: up >= 0 };
}

/** the entries [key, count] of the keys, in the order of their first appearance */
function byKey(keys) {
  const m = new Map();
  for (const k of keys) m.set(k, (m.get(k) ?? 0) + 1);
  return [...m];
}

/** the counts of the increment's lines: the left button's DOWN and UP lines (in and out, all windows and the part's own), the CreateWindow lines, and the interval's lines by window-api name, by wndproc: message, phase and lid, and by the first word of the other lines */
function tally(lines, lid) {
  const rows = lines.map(wndproc);
  const stage = (msg) => {
    const count = (phase, own) => rows.filter((r) => r !== null && r.msg === msg && r.phase === phase && (!own || r.lid === lid)).length;
    return { in: count('in', false), out: count('out', false), partIn: count('in', true), partOut: count('out', true) };
  };
  const span = interval(rows, lid);
  const inside = span === null ? [] : lines.slice(span.from, span.to + 1);
  const windowApi = [];
  const wnd = [];
  const other = [];
  inside.forEach((line, i) => {
    const api = WINDOW_API.exec(line);
    const row = rows[span.from + i];
    if (api) windowApi.push(api[1]);
    else if (row) wnd.push(`${row.msg} ${row.phase} lid=${row.lid}`);
    else other.push(line.split(/[:\s]/, 1)[0] || '(blank)');
  });
  return {
    span: span === null ? null : { lines: inside.length, closed: span.closed, after: lines.length - span.to - 1 },
    down: stage('WM_LBUTTONDOWN'),
    up: stage('WM_LBUTTONUP'),
    createWindow: lines.filter((l) => l.startsWith('window-api: CreateWindow')).length,
    windowApi: byKey(windowApi),
    wndproc: byKey(wnd),
    other: byKey(other),
  };
}

/** the entries as lines of at most COUNT_LINE_CHARS characters: `label: key n, key n`, with a continuation line for the rest */
function packed(label, entries) {
  if (entries.length === 0) return [`${label}: none`];
  const out = [];
  let cur = '';
  for (const [k, n] of entries) {
    const piece = `${k} ${n}`;
    if (cur !== '' && cur.length + piece.length + 2 > COUNT_LINE_CHARS) {
      out.push(cur);
      cur = '';
    }
    cur = cur === '' ? piece : `${cur}, ${piece}`;
  }
  out.push(cur);
  return out.map((l, i) => `${label}${i === 0 ? '' : ' (cont.)'}: ${l}`);
}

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

/** the pixels of a rectangle that differ between two pictures of the same size: a mask over the clipped rectangle (1 where they differ) */
function diffMask(a, b, r) {
  const c = clipRect(a, r);
  if (c === null) return new Uint8Array(0);
  const [x0, y0, x1, y1] = c;
  const w = x1 - x0;
  const mask = new Uint8Array(w * (y1 - y0));
  for (let y = y0; y < y1; y++) {
    for (let x = x0; x < x1; x++) {
      const i = y * a.stride + 4 * x, j = y * b.stride + 4 * x;
      if (a.bytes[i] !== b.bytes[j] || a.bytes[i + 1] !== b.bytes[j + 1] || a.bytes[i + 2] !== b.bytes[j + 2]) mask[(y - y0) * w + (x - x0)] = 1;
    }
  }
  return mask;
}

/** the changed pixels of the part's rectangle by the press (`changed`), those that also differ between the two idle pictures (`self`: they move by themselves), the rest (`notSelf`), and the whole picture's changed pixels; null when the sizes differ */
function pixelReport(idle1, idle2, before, after, r) {
  if ([idle2, before].some((p) => p.w !== idle1.w || p.h !== idle1.h) || after.w !== idle1.w || after.h !== idle1.h) return null;
  const self = diffMask(idle1, idle2, r);
  const press = diffMask(before, after, r);
  let selfCount = 0, changed = 0, notSelf = 0;
  for (let i = 0; i < press.length; i++) {
    if (self[i]) selfCount++;
    if (press[i]) { changed++; if (!self[i]) notSelf++; }
  }
  return { self: selfCount, changed, notSelf, whole: changedCount(before, after, { x: 0, y: 0, w: before.w, h: before.h }) };
}

/** the grid offsets along one side (guest px): 5, 15, 25, ... while below size - GRID_EDGE (344 wide: 5..335, 34 columns; 82 high: 5..75, 8 rows); none when the side is 10 px or less */
function gridOffsets(size) {
  const out = [];
  for (let o = GRID_EDGE; o < size - GRID_EDGE; o += GRID_STEP) out.push(o);
  return out;
}

/** the grid points of a rectangle (guest px), row by row; none when a side has no offset */
function gridPoints(r) {
  const xs = gridOffsets(r.w), ys = gridOffsets(r.h);
  return ys.flatMap((dy) => xs.map((dx) => ({ x: r.x + dx, y: r.y + dy })));
}

/** one grid point: the part's picture before the press, a left click there (guest.click), WAIT_MS after it the increment and the picture; then the new windows, closed when there are any */
async function gridPoint(guest, hit, rect, idle1, idle2, base, p) {
  const before = await picture(guest);
  const from = await mark(guest);
  await guest.click(p.x, p.y);
  await sleep(WAIT_MS);
  const inc = await increment(guest, from);
  const counts = tally(inc.lines, hit.lid);
  const after = await picture(guest);
  const pixels = pixelReport(idle1, idle2, before, after, rect);
  const fresh = await newWindows(guest, base);
  const opened = [...fresh.pops, ...fresh.others];
  if (opened.length > 0) {
    for (const w of await closeNew(guest, base)) base.add(w.lid);
  }
  return {
    x: p.x, y: p.y,
    received: counts.down.partIn > 0,
    changed: pixels === null ? null : pixels.notSelf,
    windows: opened.map((w) => w.lid),
    lines: inc.received,
    lost: inc.lost,
  };
}

/** the grid scan (DPR 2 only; it runs when the row's budget has GRID_NEED_MS left, and always without --budget): one gridPoint per point, row by row; the scan's note and row (a row per scan, not judged). A throw ends the scan at that point and is recorded; a scan that does not run is noted (skipped: true) */
async function scanGrid(guest, hit, rect, idle1, idle2, log, budget) {
  const points = gridPoints(rect);
  const head = `${SLUG} (DPR 2, lid ${hit.lid})`;
  if (!budget.canStart(GRID_NEED_MS)) {
    const leftMs = Math.max(0, Math.round(budget.remainingMs()));
    const note = `${head} grid (rect ${rect.x},${rect.y} ${rect.w}x${rect.h}): not run (the row's budget has ${leftMs} ms left, the grid needs ${GRID_NEED_MS} ms); points ${points.length}, none pressed`;
    log(note);
    return { note, row: { part: SLUG, grid: true, dpr: 2, lid: hit.lid, rect, step: GRID_STEP, edge: GRID_EDGE, points: points.length, scanned: 0, skipped: true, leftMs, needMs: GRID_NEED_MS } };
  }
  const cols = gridOffsets(rect.w).length;
  const t0 = Date.now();
  const done = [];
  let base = null;
  let threw = null;
  try {
    base = await openLids(guest);
    log(`${head} grid: ${points.length} points, every ${GRID_STEP} px from ${GRID_EDGE} px inside the edges of ${rect.x},${rect.y} ${rect.w}x${rect.h}`);
    for (const p of points) {
      const r = await gridPoint(guest, hit, rect, idle1, idle2, base, p);
      done.push(r);
      if ((r.changed ?? 0) > 0 || r.windows.length > 0) {
        log(`${head} grid ${r.x},${r.y}: picture changed ${r.changed ?? 'no count (size changed)'}, windows opened ${r.windows.join(', ') || 'none'}`);
      }
      if (done.length % cols === 0) {
        log(`${head} grid: ${done.length}/${points.length} points, received ${done.filter((q) => q.received).length}, ${Date.now() - t0} ms`);
      }
    }
  } catch (e) {
    threw = String(e?.message ?? e).slice(0, 200);
  }
  const left = base === null ? [] : await closeNew(guest, base).catch(() => []);
  const ms = Date.now() - t0;
  const received = done.filter((r) => r.received).length;
  const pictureAt = done.filter((r) => (r.changed ?? 0) > 0).length;
  const windowAt = done.filter((r) => r.windows.length > 0).length;
  const changed = done.filter((r) => (r.changed ?? 0) > 0 || r.windows.length > 0);
  const noCount = done.filter((r) => r.changed === null).length;
  const note = `${head} grid (rect ${rect.x},${rect.y} ${rect.w}x${rect.h}, every ${GRID_STEP} px, ${GRID_EDGE} px inside the edges): points ${points.length}, scanned ${done.length}, received ${received} (own WM_LBUTTONDOWN in line); `
    + `picture changed at ${pictureAt} points, window opened at ${windowAt} points, changed at ${changed.length} points`
    + `${noCount > 0 ? `; picture size changed at ${noCount} points (no pixel count)` : ''}; `
    + `${threw ? `threw at point ${done.length + 1} (${threw}); ` : ''}`
    + `new windows open after the scan: ${left.map((w) => `lid ${w.lid} ${w.cls} "${w.title}"`).join(', ') || 'none'}; elapsed ${ms} ms`;
  const row = {
    part: SLUG, grid: true, dpr: 2, lid: hit.lid, rect, step: GRID_STEP, edge: GRID_EDGE,
    points: points.length, scanned: done.length, received, threw, ms,
    changed: changed.map((r) => ({ x: r.x, y: r.y, changed: r.changed, windows: r.windows })),
    detail: done,
  };
  return { note, row };
}

/** one display: the part's place, the holders of its centre, the two idle pictures and the baseline, the left click with the trace on, the counts of the increment, the new windows (closed after the record), the engine state (read before the grid scan), and at DPR 2 the grid scan */
async function probe(guest, log, budget) {
  const spec = partOf(SLUG);
  const t = await windowTable(guest);
  const hit = findPart(t, spec);
  const rect = hit ? absoluteRect(t, hit.lid) : null;
  const dpr = await guest.ev('window.devicePixelRatio');
  const label = `${SLUG} (${spec.cls} #${spec.n})`;
  if (!hit || rect === null || rect.w < 1 || rect.h < 1) {
    const why = !hit ? 'not in the window table' : rect === null ? 'no absolute rectangle' : `面積なし (${rect.w}x${rect.h})`;
    const note = `${label} (DPR ${dpr}): ${why}; no left click is made`;
    log(note);
    return { found: false, note, row: { part: SLUG, found: false, lid: hit ? hit.lid : null, cls: spec.cls, n: spec.n, rect, dpr }, engineState: (await guest.state())?.state ?? null };
  }
  const c = { x: Math.floor(rect.x + rect.w / 2), y: Math.floor(rect.y + rect.h / 2) };
  const holders = holdersOf(t, c);
  const front = holders.filter((h) => h.top && h.cls !== MAIN_FORM).at(-1) ?? holders.filter((h) => !h.top).at(-1) ?? null;
  const partFront = front !== null && front.lid === hit.lid;

  const idle1 = await picture(guest);
  await sleep(SELF_GAP_MS);
  const idle2 = await picture(guest);
  const before = await picture(guest);

  const base = await openLids(guest);
  await guest.ev('window.__app.windowApiTrace(true)');
  const from = await mark(guest);
  await guest.click(c.x, c.y);
  await sleep(WAIT_MS);
  const inc = await increment(guest, from);
  const counts = tally(inc.lines, hit.lid);
  const after = await picture(guest);
  const pixels = pixelReport(idle1, idle2, before, after, rect);
  const fresh = await newWindows(guest, base);
  const opened = [...fresh.pops, ...fresh.others];
  const left = await closeNew(guest, base);
  const engineState = (await guest.state())?.state ?? null;

  const head = `${SLUG} (DPR ${dpr}, lid ${hit.lid})`;
  const spanText = counts.span === null
    ? 'no own WM_LBUTTONDOWN in line, so no interval'
    : `interval ${counts.span.lines} lines (UP out ${counts.span.closed ? 'in' : 'not in'} the increment; ${counts.span.after} lines after it)`;
  log(`${head}: ${spanText}; lines received ${inc.received}${inc.lost > 0 ? `, lost ${inc.lost}` : ''}`);
  for (const l of packed(`${head} window-api`, counts.windowApi)) log(l);
  for (const l of packed(`${head} wndproc`, counts.wndproc)) log(l);
  for (const l of packed(`${head} other`, counts.other)) log(l);
  const pixelText = pixels === null
    ? 'picture size changed; no pixel count'
    : `part changed ${pixels.changed} (moves by itself ${pixels.self}, not by itself ${pixels.notSelf}); whole picture changed ${pixels.whole}`;
  const note = `${label} (DPR ${dpr}, lid ${hit.lid}): rect ${rect.x},${rect.y} ${rect.w}x${rect.h}, centre ${c.x},${c.y}; holders ${holders.length}: ${holders.map(named).join(', ') || 'none'}; frontmost ${front ? named(front) : 'none'}; the part is frontmost ${partFront}; `
    + `input: no left-button input line in lift/runtime (not counted); WM_LBUTTONDOWN in ${counts.down.in} out ${counts.down.out} (own lid ${hit.lid}: in ${counts.down.partIn} out ${counts.down.partOut}); WM_LBUTTONUP in ${counts.up.in} out ${counts.up.out} (own lid: in ${counts.up.partIn} out ${counts.up.partOut}); `
    + `CreateWindow ${counts.createWindow}; new windows ${opened.length} (${opened.map((w) => `lid ${w.lid} ${w.cls} "${w.title}"`).join(', ') || 'none'}); ${spanText}; ${pixelText}; lines received ${inc.received}${inc.lost > 0 ? `; lines lost ${inc.lost}` : ''}`;
  const leftLines = inc.lines.filter((l) => LEFT_MESSAGES.includes(wndproc(l)?.msg));
  const row = {
    part: SLUG, found: true, lid: hit.lid, cls: spec.cls, n: spec.n, rect, centre: c, dpr,
    holders: holders.map((h) => ({ lid: h.lid, cls: h.cls, top: h.top })), frontmost: front ? { lid: front.lid, cls: front.cls, top: front.top } : null, partFrontmost: partFront,
    pixels: pixels ? { selfMoving: pixels.self, changedRect: pixels.changed, changedRectNotSelfMoving: pixels.notSelf, changedWhole: pixels.whole } : null,
    counts, opened: opened.map((w) => ({ lid: w.lid, cls: w.cls, title: w.title })), closed: left.length,
    log: { from, to: inc.total, received: inc.received, lost: inc.lost, lines: inc.lines.length },
    wndproc: leftLines.slice(0, WNDPROC_MAX),
    createWindow: inc.lines.filter((l) => l.startsWith('window-api: CreateWindow')).map(short),
  };
  const grid = dpr === 2 ? await scanGrid(guest, hit, rect, idle1, idle2, log, budget) : null;
  return { found: true, note, row, grid, engineState };
}

export default defineScenario({
  id: 'topbar/lclick-panel-1-probe',
  covers: [],
  displays: ['4k-dpr1', '4k-dpr2'],
  async run({ guest, log, budget }) {
    let res;
    try {
      res = await probe(guest, log, budget);
    } finally {
      await guest.ev('window.__app.windowApiTrace(false)');
    }
    const grid = res.grid ?? null;
    return {
      ok: res.found && res.engineState === 'engine-idle',
      engineState: res.engineState,
      notes: [res.note, ...(grid ? [grid.note] : [])],
      results: [res.row, ...(grid ? [grid.row] : [])],
    };
  },
});
