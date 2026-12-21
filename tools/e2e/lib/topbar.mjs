// The top bar's parts and their operations (Issue #1485, the topbar area). A part is a child window of the window table: the n-th shown child of its class by lid
// (the number after the hyphen in features/generated/topbar.tsv; the splitter is the 13th shown TQuickEditToolbarPanel). Its place is the table's absolute rectangle.
// A person's operation: a left click, a right click, wheel notches or a drag at the part's target point (the part's centre, or for wheel on the main workspace TWPControl #1
// the scrollable Playlist grid inside it so higher DPRs do not land over the empty Pattern Picker; a drag runs along the longer side, from a quarter to three quarters).
// The effect is read from the picture: the part's rectangle hashed before the operation, after one second with no input (the control), and after the operation.
// A part whose picture moves by itself (a meter, or a toolbar strip containing one) has before !== control (animating); pixel-hash change attribution fails closed when
// animating is true so a self-animating part cannot false-pass with zero input. A right click's menu is a new TQuickPopupMenuWindow that holds the click point.
// The memory label ("<n> MB") is read from the guest's memory (guestText); its value is the MiB floor of the last K32GetProcessMemoryInfo answer in the engine log (#1391).
import { absoluteRect, subtree } from './dump.mjs';
import { closeNew, guestText, newWindows, openLids, picture, pixelHashRegion, windowTable } from './common.mjs';
import { sleep } from './flow.mjs';
import { regionColours } from './picture.mjs';

const CLASS_OF = { twpcontrol: 'TWPControl', tquickcontrolbar: 'TQuickControlBar', tquickedittoolbar: 'TQuickEditToolBar', tquickedittoolbarpanel: 'TQuickEditToolbarPanel', tnewmenu: 'TNewMenu' };
const OPS = ['click', 'rclick', 'wheel', 'drag'];
const PLAYLIST_CLASS = 'TEventEditForm';
const CAPTION_CLASS = 'TNewCaption';
const CAPTION_H1 = 23;
// Measured Playlist layout offsets at DPR 1 (tools/e2e/lib/windows.mjs): left 280 px holds Pattern Picker + Track Headers,
// top 60 px holds caption + toolbar + timeline ruler, scrollbars take ~24 px at right/bottom, and ~180 px below the ruler sits on the track grid.
const PLAYLIST_GRID_LEFT_X1 = 280;
const PLAYLIST_GRID_TOP_Y1 = 60;
const PLAYLIST_SCROLLBAR_PX1 = 24;
const PLAYLIST_TARGET_DY1 = 180;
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

function buildWindowIndex(table) {
  const byId = new Map();
  for (const w of table.top ?? []) byId.set(w.lid, { ...w, child: false, vis: true });
  for (const c of table.children ?? []) byId.set(c.lid, { ...c, child: true });
  return byId;
}

function isShownChain(byId, lid) {
  let cur = byId.get(lid);
  let guard = 0;
  while (cur && guard++ < 64) {
    if (!cur.vis) return false;
    if (!cur.child) return true;
    cur = byId.get(cur.parent);
  }
  return false;
}

function findPlaylistUnder(table, workspaceLid, byId) {
  const descendants = subtree(table, workspaceLid);
  const candidates = [];
  for (const c of descendants) {
    if (c.cls !== PLAYLIST_CLASS || c.w < 1 || c.h < 1 || !isShownChain(byId, c.lid)) continue;
    const cap =
      (table.children ?? []).find((k) => k.parent === c.lid && k.cls === CAPTION_CLASS && k.vis && k.h > 0) ?? null;
    const label = c.text || cap?.text || '';
    if (/^Piano roll/i.test(label)) continue;
    candidates.push({ win: c, cap, label });
  }
  return candidates.find((x) => /^Playlist/i.test(x.label)) ?? candidates[0] ?? null;
}

/**
 * guest px point inside the scrollable Playlist grid (`TEventEditForm`) docked under `workspaceLid` (clipped to `workspaceRect`),
 * scaling past Pattern Picker + Track Headers (280 px at DPR 1) and caption/toolbar/ruler (60 px at DPR 1), and avoiding higher-z-order
 * visible sibling windows (such as Mixer `TFXForm`) at the target X. Returns null when no visible Playlist intersects `workspaceRect`.
 */
export function playlistGridPoint(table, workspaceLid, workspaceRect, dpr = 1) {
  if (!table || !workspaceRect || workspaceRect.w < 1 || workspaceRect.h < 1) return null;
  const byId = buildWindowIndex(table);
  const pl = findPlaylistUnder(table, workspaceLid, byId);
  if (!pl) return null;
  const plRect = absoluteRect(table, pl.win.lid);
  if (!plRect || plRect.w < 1 || plRect.h < 1) return null;
  const clipLeft = Math.max(workspaceRect.x, plRect.x);
  const clipTop = Math.max(workspaceRect.y, plRect.y);
  const clipRight = Math.min(workspaceRect.x + workspaceRect.w, plRect.x + plRect.w);
  const clipBottom = Math.min(workspaceRect.y + workspaceRect.h, plRect.y + plRect.h);
  if (clipRight <= clipLeft || clipBottom <= clipTop) return null;

  const scale =
    pl.cap && pl.cap.h > 0
      ? pl.cap.h / CAPTION_H1
      : typeof dpr === 'number' && Number.isFinite(dpr) && dpr > 0
        ? dpr
        : 1;
  const gx0 = Math.max(clipLeft, plRect.x + PLAYLIST_GRID_LEFT_X1 * scale);
  const gx1 = clipRight - PLAYLIST_SCROLLBAR_PX1 * scale;
  const x = gx0 < gx1 ? (gx0 + gx1) / 2 : clipLeft + (clipRight - clipLeft) * 0.75;

  let gy0 = Math.max(clipTop, plRect.y + PLAYLIST_GRID_TOP_Y1 * scale);
  let gy1 = clipBottom - PLAYLIST_SCROLLBAR_PX1 * scale;
  const children = table.children ?? [];
  const plIdx = children.findIndex((c) => c.lid === pl.win.lid);
  if (plIdx >= 0 && gy0 < gy1) {
    const own = new Set([pl.win.lid, ...subtree(table, pl.win.lid).map((c) => c.lid)]);
    for (let i = plIdx + 1; i < children.length; i++) {
      const c = children[i];
      if (own.has(c.lid) || c.w < 1 || c.h < 1 || !isShownChain(byId, c.lid)) continue;
      const or = absoluteRect(table, c.lid);
      if (!or || x < or.x || x >= or.x + or.w) continue;
      if (or.y > gy0 && or.y < gy1 && or.y - 4 > gy0) gy1 = Math.min(gy1, or.y - 4);
      else if (or.y + or.h > gy0 && or.y + or.h + 4 < gy1) gy0 = Math.max(gy0, or.y + or.h + 4);
    }
  }
  const y = gy0 < gy1 ? Math.min((gy0 + gy1) / 2, gy0 + PLAYLIST_TARGET_DY1 * scale) : clipTop + (clipBottom - clipTop) * 0.5;
  return { x, y };
}

/**
 * guest px target point for an operation on a topbar part: the part's rectangle centre, except `wheel` on the main workspace
 * (`twpcontrol`, TWPControl #1) targets the active Playlist grid inside it so higher DPRs (e.g. 4k-random DPR 2.35) do not land on the empty Pattern Picker.
 */
export function partTargetPoint(table, hit, rect, { slug, op, dpr = 1 } = {}) {
  const centre = { x: rect.x + rect.w / 2, y: rect.y + rect.h / 2 };
  if (op !== 'wheel' || slug !== 'twpcontrol' || !table || !hit) return centre;
  return playlistGridPoint(table, hit.lid, rect, dpr) ?? centre;
}

/**
 * grades one topbar part operation from its idle control (`before` -> `control`) and post-operation (`control` -> `after`)
 * picture hashes plus newly opened windows. Self-animation (`control !== before`) makes `after !== control` true even with
 * zero input, so pixel-change attribution fails closed whenever `animating` is true (`attributedChange = changed && !animating`).
 */
export function gradePartOperation({ op, slug, before, control, after, popsCount, openedCount }) {
  const changed = after !== control;
  const animating = control !== before;
  const inert = op === 'click' && slug === 'splitter-1';
  const attributedChange = changed && !animating;
  const ok =
    op === 'rclick'
      ? popsCount > 0
      : op === 'click'
        ? inert
          ? !animating && !changed && openedCount === 0
          : attributedChange || openedCount > 0
        : attributedChange;
  return { changed, animating, attributedChange, inert, ok };
}

/**
 * one operation on a part: op is click, rclick, wheel or drag. ok: a click changes a still part's picture or opens a window; a right click opens a drop-down;
 * a wheel or a drag produces an attributed change on a still part (`after !== control && control === before`). Returns { ok, engineState, notes, results }.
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
  const base = await openLids(guest);
  const dpr = await guest.ev('window.devicePixelRatio');
  const c = partTargetPoint(t, hit, r, { slug, op, dpr });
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
  const { changed, animating, attributedChange, inert, ok } = gradePartOperation({
    op,
    slug,
    before,
    control,
    after,
    popsCount: fresh.pops.length,
    openedCount: opened.length,
  });
  const colours = regionColours(await picture(guest), r);
  const row = {
    part: slug,
    op,
    cls: spec.cls,
    n: spec.n,
    lid: at.lid,
    rect: r,
    point: c,
    before,
    control,
    after,
    animating,
    changed,
    attributedChange,
    opened,
    menu: menu ? { cls: menu.cls, x: menu.x, y: menu.y, w: menu.w, h: menu.h } : null,
    colours,
    under,
  };
  // a drag moves its part (the splitter): it is dragged back by the same distance, so the parts that the scenarios after it read are where they were (one page is shared)
  const back = op === 'drag' ? await dragBack(guest, at.lid, r) : null;
  const verdict = inert
    ? ok
      ? 'inert: a click does not move it'
      : animating
        ? 'unverifiable (moves by itself)'
        : 'moved by a click'
    : ok
      ? 'effect'
      : animating && op !== 'rclick'
        ? 'no verifiable effect (moves by itself)'
        : 'no effect';
  const note = `${slug} ${op}: ${verdict} (picture ${changed ? 'changed' : 'unchanged'}${animating ? ', moves by itself' : ''}; opened ${opened.join(',') || 'none'}; menu ${fresh.pops.length ? `${fresh.pops[0].w}x${fresh.pops[0].h}${menu ? ' at the point' : ' not at the point'}` : 'none'}; rect ${r.x},${r.y} ${r.w}x${r.h} at ${Math.round(c.x)},${Math.round(c.y)} colours ${colours}; under the point ${under ?? 'none'})`;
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
