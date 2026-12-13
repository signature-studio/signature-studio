// The top bar's parts and their operations (Issue #1485, the topbar area). A part is a child window of the window table: the n-th shown child of its class by lid
// (the number after the hyphen in features/generated/topbar.tsv; the splitter is the 13th shown TQuickEditToolbarPanel). Its place is the table's absolute rectangle.
// A person's operation: a left click, a right click, wheel notches or a drag at the part's centre (a drag along the longer side, from a quarter to three quarters).
// The effect is read from the picture: the part's rectangle hashed before the operation, after one second with no input (the control), and after the operation.
// A part whose picture moves by itself (a meter) has before !== control; its effect is still the change from the control. A right click's menu is a new TQuickPopupMenuWindow that holds the click point.
// The memory label ("<n> MB") is read from the guest's memory (guestText); its value is the MiB floor of the last K32GetProcessMemoryInfo answer in the engine log (#1391).
import { absoluteRect } from './dump.mjs';
import { closeNew, guestText, newWindows, openLids, picture, pixelHashRegion, windowTable } from './common.mjs';
import { sleep } from './flow.mjs';
import { regionColours } from './picture.mjs';
import { PLACE, clickChangesPicture, rest } from './audio.mjs';

const CLASS_OF = { twpcontrol: 'TWPControl', tquickcontrolbar: 'TQuickControlBar', tquickedittoolbar: 'TQuickEditToolBar', tquickedittoolbarpanel: 'TQuickEditToolbarPanel', tnewmenu: 'TNewMenu' };
const OPS = ['click', 'rclick', 'wheel', 'drag'];
const MIB = 1048576;
const MEMORY_TOLERANCE_MIB = 4;
const MEMORY_WAIT_MS = 15000;
const MB_RUN = /^(\d+) MB$/;
// one wheel notch is 120 (WHEEL_DELTA). The page turns a DOM deltaY of 100 into one notch (app/src/input/tracker.ts), and at DPR 2 the browser gives a CDP delta of 120 as a DOM deltaY of
// 60 (measured: DOM = CDP / DPR, e.g. DPR 1.37: 120 -> 87.6; DPR 2.6: 120 -> 46.2), so the notch is sent as 120 x DPR, which the page reads as 120 at any DPR.
const WHEEL_NOTCH = 120;
const K32_CALLS = 'window.__app.engineLog().filter(function (l) { return /memory-usage: K32GetProcessMemoryInfo/.test(l); }).map(function (l) { return Number(/WorkingSetSize (\\d+)/.exec(l)[1]); })';

/** the class and the ordinal of a part from its slug (`twpcontrol-2`: the 2nd TWPControl; `splitter-1`: the 13th TQuickEditToolbarPanel) */
export function partOf(slug) {
  if (slug === 'splitter-1') return { cls: 'TQuickEditToolbarPanel', n: 13 };
  const m = /^([a-z]+)(?:-(\d+))?$/.exec(String(slug));
  const cls = m ? CLASS_OF[m[1]] : undefined;
  if (!cls) throw new Error(`topbar part ${slug}: not one of the top bar's parts (${Object.keys(CLASS_OF).join(', ')}, splitter-1)`);
  return { cls, n: m[2] ? Number(m[2]) : 1 };
}

/** the n-th shown child of the part's class in the table, by lid (the inventory numbers the shown parts; a hidden window of the class does not count); null when there is none */
export function findPart(table, spec) {
  const kids = table.children.filter((c) => c.cls === spec.cls && c.vis).sort((a, b) => a.lid - b.lid);
  return kids[spec.n - 1] ?? null;
}

/** the children of the part's class in the table, by lid, as text (the note when the part is not found) */
function sameClass(t, spec) {
  const kids = t.children.filter((c) => c.cls === spec.cls).sort((a, b) => a.lid - b.lid);
  return kids.length ? kids.map((c) => `lid ${c.lid} ${c.vis ? 'shown' : 'hidden'} ${c.w}x${c.h}`).join(', ') : 'none';
}

const holds = (w, p, tol = 4) => p.x >= w.x - tol && p.y >= w.y - tol && p.x < w.x + w.w + tol && p.y < w.y + w.h + tol;

/** a part that the table holds with no area (its width or height is 0): the part is listed, and it has no place to operate on */
export async function presentPart(guest, slug) {
  const spec = partOf(slug);
  const t = await windowTable(guest);
  const c = findPart(t, spec);
  const engineState = (await guest.state())?.state ?? null;
  if (!c) return { ok: false, engineState, notes: [`${slug}: no ${spec.cls} #${spec.n} in the window table (${sameClass(t, spec)})`], results: [] };
  const zero = c.w === 0 || c.h === 0;
  const row = { part: slug, cls: spec.cls, n: spec.n, lid: c.lid, vis: c.vis, size: [c.w, c.h] };
  return { ok: zero, engineState, notes: [`${slug}: listed as ${spec.cls} lid ${c.lid}, ${c.w}x${c.h}, ${zero ? 'with no area (presence only)' : 'with an area (not a zero-size part)'}`], results: [row] };
}

/**
 * one operation on a part: op is click, rclick, wheel or drag. ok: a click changes the part's picture or opens a window; a right click opens a drop-down at the point;
 * a wheel or a drag changes the part's picture. Returns { ok, engineState, notes, results } (results: one row with the hashes, the new windows and the menu).
 */
export async function partOperation(guest, slug, op) {
  if (!OPS.includes(op)) throw new Error(`partOperation: op ${op} (${OPS.join(', ')})`);
  const spec = partOf(slug);
  const t = await windowTable(guest);
  const hit = findPart(t, spec);
  const rect = hit ? absoluteRect(t, hit.lid) : null;
  const at = hit && rect ? { lid: hit.lid, rect } : null;
  const engineState = (await guest.state())?.state ?? null;
  if (!at || at.rect.w < 1 || at.rect.h < 1) {
    return { ok: false, engineState, notes: [`${slug}: no ${spec.cls} #${spec.n} with an area in the window table (${sameClass(t, spec)})`], results: [] };
  }
  const r = at.rect;
  const c = { x: r.x + r.w / 2, y: r.y + r.h / 2 };
  const base = await openLids(guest);
  const dpr = await guest.ev('window.devicePixelRatio');
  const before = await pixelHashRegion(guest, r);
  await sleep(1000);
  const control = await pixelHashRegion(guest, r);
  const under = await elementAt(guest, c);
  if (op === 'click') await guest.click(c.x, c.y);
  else if (op === 'rclick') await guest.rightClick(c.x, c.y);
  else if (op === 'wheel') await guest.wheel(c.x, c.y, 3, WHEEL_NOTCH * dpr);
  else {
    const horizontal = r.w >= r.h;
    const a = horizontal ? { x: r.x + r.w * 0.25, y: c.y } : { x: c.x, y: r.y + r.h * 0.25 };
    const b = horizontal ? { x: r.x + r.w * 0.75, y: c.y } : { x: c.x, y: r.y + r.h * 0.75 };
    await guest.drag(a, b, 10);
  }
  await sleep(1200);
  const after = await pixelHashRegion(guest, r);
  const fresh = await newWindows(guest, base);
  const opened = [...fresh.pops, ...fresh.others].map((w) => w.cls);
  const menu = fresh.pops.find((w) => holds(w, c)) ?? null;
  await closeNew(guest, base);
  const changed = after !== control;
  const animating = control !== before;
  const inert = op === 'click' && slug === 'splitter-1';
  const ok = op === 'rclick' ? fresh.pops.length > 0 : op === 'click' ? (inert ? !changed && opened.length === 0 : changed || opened.length > 0) : changed;
  const colours = regionColours(await picture(guest), r);
  const row = {
    part: slug, op, cls: spec.cls, n: spec.n, lid: at.lid, rect: r, before, control, after, animating, changed,
    opened, menu: menu ? { cls: menu.cls, x: menu.x, y: menu.y, w: menu.w, h: menu.h } : null, colours, under,
  };
  // a drag moves its part (the splitter): it is dragged back by the same distance, so the parts that the scenarios after it read are where they were (one page is shared)
  const back = op === 'drag' ? await dragBack(guest, at.lid, r) : null;
  const verdict = inert ? (ok ? 'inert: a click does not move it' : 'moved by a click') : (ok ? 'effect' : 'no effect');
  const note = `${slug} ${op}: ${verdict} (picture ${changed ? 'changed' : 'unchanged'}${animating ? ', moves by itself' : ''}; opened ${opened.join(',') || 'none'}; menu ${fresh.pops.length ? `${fresh.pops[0].w}x${fresh.pops[0].h}${menu ? ' at the point' : ' not at the point'}` : 'none'}; rect ${r.x},${r.y} ${r.w}x${r.h} colours ${colours}; under the centre ${under ?? 'none'})`;
  if (back) row.draggedBack = back;
  const notes = back ? [note, `${slug}: dragged back by ${back.dx},${back.dy} guest px`] : [note];
  return { ok, engineState: (await guest.state())?.state ?? engineState, notes, results: [row] };
}

/** the element under a guest px point (the page's element at the CSS point: its tag, id and the Browser face's webview mark); a diagnosis only, the verdict does not use it */
async function elementAt(guest, c) {
  const p = await guest.pointAt(c.x, c.y);
  return guest.ev(`(() => { const e = document.elementFromPoint(${p.x}, ${p.y}); if (!e) return null; return [e.tagName, e.id || null, e.hasAttribute('data-ss-webview2') ? 'webview2' : null].filter(Boolean).join(' '); })()`);
}

/** a part that a drag moved (its place now differs from `before`, its rectangle): dragged back from its centre by the distance; the new distance { dx, dy }, or null when it did not move */
async function dragBack(guest, lid, before) {
  const now = absoluteRect(await windowTable(guest), lid);
  if (!now) return null;
  const dx = before.x - now.x, dy = before.y - now.y;
  if (dx === 0 && dy === 0) return null;
  const from = { x: now.x + now.w / 2, y: now.y + now.h / 2 };
  await guest.drag(from, { x: from.x + dx, y: from.y + dy }, 10);
  await sleep(300);
  return { dx, dy };
}

/** the "<n> MB" runs of a guestText answer (the memory label): { mb, run } */
function memoryRuns(text) {
  const out = [];
  for (const n of text.near) for (const run of n.runs) {
    const m = MB_RUN.exec(String(run).trim());
    if (m) out.push({ mb: Number(m[1]), run: String(run).trim() });
  }
  return out;
}

/**
 * the top bar's Memory Usage: the "<n> MB" label in the guest's memory is read until it agrees with the last K32GetProcessMemoryInfo answer
 * (its MiB floor, within MEMORY_TOLERANCE_MIB; the label is redrawn, so the wait is up to MEMORY_WAIT_MS). Returns { ok, engineState, notes, results }.
 */
export async function memoryValue(guest) {
  const t0 = Date.now();
  let calls = [], runs = [], shown = null;
  for (;;) {
    runs = memoryRuns(await guestText(guest, [' MB'], 40));
    calls = await guest.ev(K32_CALLS);
    const last = calls.length ? calls[calls.length - 1] : null;
    const floor = last === null ? null : Math.floor(last / MIB);
    shown = floor === null ? null : runs.find((r) => r.mb > 0 && Math.abs(r.mb - floor) <= MEMORY_TOLERANCE_MIB) ?? null;
    if (shown || Date.now() - t0 >= MEMORY_WAIT_MS) break;
    await sleep(500);
  }
  const last = calls.length ? calls[calls.length - 1] : null;
  const row = {
    feature: 'topbar/value/memory', k32Calls: calls.length, lastBytes: last, floorMiB: last === null ? null : Math.floor(last / MIB),
    labels: runs.map((r) => r.run), shownMiB: shown ? shown.mb : null, waitedMs: Date.now() - t0,
  };
  const note = `memory label ${shown ? `${shown.mb} MB` : 'not found'}; K32 calls ${calls.length}, last ${last ?? 'none'} B (floor ${row.floorMiB ?? 'none'} MiB, tolerance ${MEMORY_TOLERANCE_MIB})`;
  return { ok: shown !== null, engineState: (await guest.state())?.state ?? null, notes: [note], results: [row] };
}

// The lit buttons whose places are measured (lib/audio.mjs PLACE, the audio checks that click them). A left click changes the button's picture; the second click restores it.
const LIT = { metronome: PLACE.metronome, precount: PLACE.countIn, 'loop-record': PLACE.loop };

/** one lit button of the top bar (LIT): ok when its picture changes on the click; the second click restores it (the note says whether it did) */
export async function litButton(guest, name) {
  const place = LIT[name];
  if (!place) throw new Error(`litButton ${name}: no measured place (${Object.keys(LIT).join(', ')})`);
  const c = await clickChangesPicture(guest, place);
  const row = { part: name, place, changed: c.changed, restored: c.restored };
  return { ok: c.changed, engineState: (await guest.state())?.state ?? null, notes: [`${name} at ${place.x},${place.y}: picture changed on the click ${c.changed}, restored by the second ${c.restored}`], results: [row] };
}

/** the visibility of each window of the table, by lid */
const shownLids = (t) => new Map(t.children.map((c) => [c.lid, c.vis]));

/**
 * a top bar view button drawn on the bar at a measured guest px point (no window part of its own): a click shows or hides the window of its class (`expect`, the
 * window table's class names), so that window's visibility changes (ok). The second click puts it back (ok needs that too). Other windows that the click changes
 * are listed in the notes, so a misplaced click that toggles an unrelated window fails. Returns { ok, engineState, notes, results }.
 */
export async function viewToggle(guest, name, at, expect) {
  await rest(guest);
  const t0 = await windowTable(guest);
  const v0 = shownLids(t0);
  const base = await openLids(guest);
  await guest.click(at.x, at.y);
  await sleep(1500);
  await rest(guest);
  const t1 = await windowTable(guest);
  const flipped = t1.children.filter((c) => v0.has(c.lid) && v0.get(c.lid) !== c.vis);
  const target = flipped.filter((c) => expect.includes(c.cls));
  await closeNew(guest, base);
  await rest(guest);
  await guest.click(at.x, at.y);
  await sleep(1500);
  await rest(guest);
  const t2 = await windowTable(guest);
  const v2 = shownLids(t2);
  const restored = target.length > 0 && target.every((c) => v2.get(c.lid) === v0.get(c.lid));
  await closeNew(guest, await openLids(guest));
  const shown = flipped.map((c) => `${c.cls} ${c.vis ? 'shown' : 'hidden'}`);
  const row = { part: name, at, expect, flipped: shown, restored };
  const ok = target.length > 0 && restored;
  return {
    ok, engineState: (await guest.state())?.state ?? null,
    notes: [`${name} at ${at.x},${at.y}: windows changed by the click ${shown.join(', ') || 'none'} (expected ${expect.join(' or ')}: ${target.length ? 'changed' : 'not changed'}); put back by the second click ${restored}`],
    results: [row],
  };
}

/**
 * a top bar part with no measured place in this build (no guest px place in the repo, and the window table holds no part names): the check fails, and its notes list the
 * shown TQuickEditToolbarPanel parts with their window-table rectangles, so a run can measure the place. It is not marked (no expectFail).
 */
export async function unmeasuredPart(guest, name) {
  const t = await windowTable(guest);
  const panels = t.children.filter((c) => c.cls === 'TQuickEditToolbarPanel' && c.vis).sort((a, b) => a.lid - b.lid).map((c, i) => {
    const r = absoluteRect(t, c.lid);
    return `#${i + 1} lid ${c.lid} ${r ? `${r.x},${r.y} ${r.w}x${r.h}` : 'no rect'}`;
  });
  const notes = [`${name}: no measured place in this build (the window table has no part names); shown TQuickEditToolbarPanel parts (${panels.length}):`];
  for (let i = 0; i < panels.length; i += 6) notes.push(panels.slice(i, i + 6).join('; '));
  return { ok: false, engineState: (await guest.state())?.state ?? null, notes, results: [] };
}
