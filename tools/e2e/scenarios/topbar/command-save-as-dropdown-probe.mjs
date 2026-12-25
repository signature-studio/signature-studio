// topbar/command-save-as-dropdown-probe (Issue #3316): the drop-down of the first block wider than 80 px in the top bar's upper row (as topbar/command-menu-probe), and a left click at each 10 px band of its height,
// with the page's OPFS Save dialog read after each press (as topbar/command-save-as-probe does). The block is left-clicked and the drop-down it opens is read from the window table (its rectangle; no coordinate is fixed).
// The points are at the drop-down's centre x and at y = top + 5 + 10k, for each k whose point is above the bottom edge. The drop-down is opened again from the block before each point.
// After a point the record holds: the OPFS Save dialog (window.__app.fileDlg, L-083: not an engine window) polled for up to 15 s after a 1.2 s wait (a dialog open before the press is not counted),
// the windows that opened (class, title, rectangle; a child drop-down is recorded and its items are not pressed), whether the drop-down is still shown, the saved files, the changed pixels in the drop-down and in the picture, and the engine's state.
// The dialog is closed by its Cancel (#fx-cancel-dialog) and the windows by closeNew. Nothing is reverted: a point pressed later is pressed on a project that the earlier presses changed (noted in the notes).
// An engine stop ends the probe at that point, and the record keeps the stop. ok needs no stop and every point of the drop-down pressed. An effect is not a pass or a fail. It covers no feature and has no expectFail.
import { defineScenario } from '../../lib/scenario.mjs';
import { absoluteRect } from '../../lib/dump.mjs';
import { closeNew, newWindows, openLids, picture, POPUP, windowTable } from '../../lib/common.mjs';
import { rest } from '../../lib/audio.mjs';
import { clickElement, isEngineStopped, sleep } from '../../lib/flow.mjs';
import { changedCount } from '../../lib/picture.mjs';
import { diffSavedFiles, dialogState, savedFiles } from '../../lib/file.mjs';
import { rowBlocks } from './_view-button.mjs';

const ID = 'topbar/command-save-as-dropdown-probe';
const UPPER_ROW = ['upper', 0, 41];
const WIDE = 80;
const FIRST_OFFSET = 5;
const STEP = 10;
const SETTLE_MS = 1200;
const DIALOG_MS = 15000;
const DIALOG_STEP_MS = 300;

const topRect = (w) => ({ x: w.x, y: w.y, w: w.w, h: w.h });
/** the windows the table shows (the top-level ones and the visible children) with their class, title (or text) and rectangle (guest px) */
const listed = (t) => [
  ...t.top.map((w) => ({ lid: w.lid, cls: w.cls, title: w.title ?? '', rect: topRect(w) })),
  ...t.children.filter((c) => c.vis).map((c) => ({ lid: c.lid, cls: c.cls, title: c.text ?? '', rect: absoluteRect(t, c.lid) })),
];
/** the windows of `after` that are not in `before` (by lid) */
const fresh = (before, after) => {
  const seen = new Set(before.map((w) => w.lid));
  return after.filter((w) => !seen.has(w.lid));
};
const engineOf = async (guest) => (await guest.state())?.state ?? null;

/** the drop-down that a press opened since the baseline: the newest popup that is new, with its lid, rectangle and the count of new popups; null when none opened */
async function dropOpened(guest, base) {
  const { pops } = await newWindows(guest, base);
  if (pops.length === 0) return null;
  const pop = pops.at(-1);
  const w = (await windowTable(guest)).top.find((x) => x.lid === pop.lid);
  return w ? { lid: w.lid, rect: topRect(w), popups: pops.length } : null;
}

/** the page's Save dialog: open, and the id of the newest entry of its history (the history is capped, so its length cannot count the dialogs) */
async function dialogSeen(guest) {
  return {
    ...(await dialogState(guest)),
    last: await guest.ev('(() => { const h = window.__app && window.__app.fileDlg ? window.__app.fileDlg.history : []; return h.length ? h[h.length - 1].id : null; })()'),
  };
}

/** a new dialog since `before`: none was open before the press, and it is open now or its history got an entry (it opened and closed again before the read) */
const newDialog = (before, now) => !before.open && (now.open || now.last !== before.last);

/** the dialog after a press: polled in 300 ms steps for up to 15 s, ending at the first new dialog or an engine stop; `waitedMs` is the time the poll took */
async function dialogAfterPress(guest, before) {
  const t0 = Date.now();
  let now = await dialogSeen(guest);
  while (!newDialog(before, now) && Date.now() - t0 < DIALOG_MS) {
    if (isEngineStopped(await guest.state())) break;
    await sleep(DIALOG_STEP_MS);
    now = await dialogSeen(guest);
  }
  return { ...now, waitedMs: Date.now() - t0 };
}

/** the Save dialog is gone within 3 s (its Cancel closes it at once) */
async function dialogGone(guest) {
  for (let i = 0; i < 15; i++) {
    if (!(await dialogState(guest)).open) return true;
    await sleep(200);
  }
  return false;
}

/** the offsets from the drop-down's top of its points: 5, 15, 25, ... while the point is above the bottom edge */
const offsets = (h) => {
  const out = [];
  for (let y = FIRST_OFFSET; y < h; y += STEP) out.push(y);
  return out;
};

/** one point: the drop-down is opened again from the block, then left-clicked at its centre x and at its top + `rec.offset`. What the press opened, changed, saved and left is read after it.
 *  Returns 'pressed', 'stopped' (the click was made and the engine stopped after it: its reads are kept, and the point is not counted as pressed), 'no drop-down' (the block did not open it) or 'outside' (the reopened drop-down is shorter than the offset) */
async function pressPoint(guest, c, rec) {
  const base = await openLids(guest);
  await rest(guest);
  await guest.click(c.x, c.y);
  await sleep(SETTLE_MS);
  const drop = await dropOpened(guest, base);
  if (drop === null) return 'no drop-down';
  rec.drop = { lid: drop.lid, rect: drop.rect, popups: drop.popups };
  if (rec.offset >= drop.rect.h) return 'outside';
  const at = { x: drop.rect.x + Math.floor(drop.rect.w / 2), y: drop.rect.y + rec.offset };
  rec.centre = at;
  const dlgBefore = await dialogSeen(guest);
  const shownBefore = listed(await windowTable(guest));
  const before = await picture(guest);
  const savedBefore = await savedFiles(guest);
  rec.clicked = true;
  await guest.click(at.x, at.y);
  await sleep(SETTLE_MS);
  const dlgAfter = await dialogAfterPress(guest, dlgBefore);
  const tableAfter = listed(await windowTable(guest));
  const after = await picture(guest);
  const savedAfter = await savedFiles(guest);
  const st = await guest.state();
  Object.assign(rec, {
    opened: fresh(shownBefore, tableAfter).map((w) => ({ cls: w.cls, title: w.title, rect: w.rect })),
    dropStill: tableAfter.some((w) => w.lid === drop.lid),
    dialog: { openedBefore: dlgBefore.open, opened: newDialog(dlgBefore, dlgAfter), shown: dlgAfter.open, waitedMs: dlgAfter.waitedMs, cancelled: null, openAfterClose: null },
    saved: { before: savedBefore.length, after: savedAfter.length, new: diffSavedFiles(savedBefore, savedAfter).map((f) => f.name) },
    changedInDrop: changedCount(before, after, drop.rect),
    changedPixels: changedCount(before, after, { x: 0, y: 0, w: after.w, h: after.h }),
    engine: st?.state ?? null,
  });
  if (isEngineStopped(st)) {
    rec.closed = 'not closed (engine stopped)';
    return 'stopped';
  }
  if (dlgAfter.open) rec.dialog.cancelled = (await clickElement(guest, '#fx-cancel-dialog')) && (await dialogGone(guest)) ? 'yes' : 'still open';
  const left = await closeNew(guest, base);
  rec.dialog.openAfterClose = (await dialogState(guest)).open;
  rec.closed = left.length === 0 ? 'yes' : `${left.length} still open`;
  return 'pressed';
}

/** the first drop-down (its rectangle is read, then it is closed), and then one point per band in order; the sweep ends at the first point that is not pressed. `rec` keeps what was measured as it is made */
async function sweep(guest, c, rec) {
  rec.step = 'the first drop-down';
  const base = await openLids(guest);
  await rest(guest);
  await guest.click(c.x, c.y);
  await sleep(SETTLE_MS);
  const drop = await dropOpened(guest, base);
  if (drop === null) return;
  const left = await closeNew(guest, base);
  rec.first = { lid: drop.lid, rect: drop.rect, popups: drop.popups, closed: left.length === 0 ? 'yes' : `${left.length} still open` };
  const bands = offsets(drop.rect.h);
  rec.total = bands.length;
  rec.last = bands.at(-1) ?? null;
  for (const offset of bands) {
    const point = rec.points.length + 1;
    rec.step = `point ${point}`;
    const p = { probe: ID, point, offset, status: null, clicked: false, drop: null, centre: null };
    rec.points.push(p);
    p.status = await pressPoint(guest, c, p);
    if (p.status === 'stopped') {
      rec.stop = `point ${point}, after its press`;
      return;
    }
    if (p.status !== 'pressed') return;
  }
}

const WHY = {
  'no drop-down': 'the drop-down did not open again from the block',
  outside: 'the reopened drop-down is shorter than this offset',
};

const pointLine = (r, total, stop) => {
  const drop = r.drop
    ? `drop-down lid ${r.drop.lid} at ${r.drop.rect.x},${r.drop.rect.y} ${r.drop.rect.w}x${r.drop.rect.h}${r.drop.popups > 1 ? ` (${r.drop.popups} popups new, the newest is used)` : ''}`
    : 'no drop-down';
  const where = `point ${r.point}/${total} (offset ${r.offset}, ${drop})`;
  if (!r.clicked) return `${where}: not pressed (${r.status ? WHY[r.status] : `the engine stopped in ${stop}, before the press`})`;
  if (r.status === null) return `${where} at ${r.centre.x},${r.centre.y}: clicked; the reads after the press did not finish (the engine stopped in ${stop})`;
  const opened = r.opened.map((w) => `${w.cls} "${w.title}" ${w.rect ? `${w.rect.x},${w.rect.y} ${w.rect.w}x${w.rect.h}` : 'no rect'}`);
  const press = r.status === 'stopped' ? 'clicked, then the engine stopped (not counted as pressed)' : 'pressed';
  return `${where} at ${r.centre.x},${r.centre.y}: ${press}; new windows ${opened.join('; ') || 'none'}; drop-down still shown ${r.dropStill}; OPFS Save dialog open before the press ${r.dialog.openedBefore}, opened ${r.dialog.opened} (shown ${r.dialog.shown} after ${r.dialog.waitedMs} ms of polling, Cancel ${r.dialog.cancelled ?? (r.dialog.shown ? 'not done (engine stopped)' : 'not needed')}); saved ${r.saved.before} -> ${r.saved.after} (new ${r.saved.new.join(', ') || 'none'}); changed pixels in the drop-down ${r.changedInDrop} (in the picture ${r.changedPixels}); engine ${r.engine}; closed ${r.closed}; OPFS Save dialog open after closing the windows ${r.dialog.openAfterClose ?? 'not read'}`;
};

export default defineScenario({
  id: ID,
  covers: [],
  displays: ['4k-dpr1'],
  needsMs: 1800000,
  async run({ guest }) {
    const first = await picture(guest);
    const row = rowBlocks(first, UPPER_ROW);
    const index = row.blocks.findIndex((b) => b.x1 - b.x0 > WIDE);
    const block = index < 0 ? null : row.blocks[index];
    const bg = row.background === null ? 'undetermined' : `#${row.background.toString(16).padStart(6, '0')}`;
    const notes = [`picture ${first.w}x${first.h}; upper row y 0-41, background ${bg}; blocks ${row.blocks.length}`];
    if (block === null) {
      notes.push(`ok false: no block wider than ${WIDE} px in the upper row, so no drop-down is opened`);
      return { ok: false, engineState: await engineOf(guest), notes, results: [] };
    }
    const c = { x: Math.floor((block.x0 + block.x1) / 2), y: Math.floor((block.y0 + block.y1) / 2) };
    notes.push(`block #${index + 1} (x ${block.x0}-${block.x1 - 1}, width ${block.x1 - block.x0}): centre ${c.x},${c.y}`);

    const rec = { step: 'the start', stop: null, first: null, total: 0, last: null, points: [] };
    try {
      await sweep(guest, c, rec);
    } catch (e) {
      if (!isEngineStopped(await guest.state().catch(() => null))) throw e;
      rec.stop = rec.step;
    }
    const engineState = await engineOf(guest);
    const pressed = rec.points.filter((p) => p.status === 'pressed');
    const stoppedAfterPress = rec.points.filter((p) => p.status === 'stopped').length;
    const complete = rec.stop === null && rec.total > 0 && rec.points.length === rec.total && rec.points.every((p) => p.status === 'pressed');
    const last = rec.points.at(-1);

    if (rec.stop) notes.push(`the engine stopped in ${rec.stop}: the probe ends there; the record keeps what was measured before it`);
    if (rec.first === null) {
      if (!rec.stop) notes.push(`the drop-down did not open from the block's centre ${c.x},${c.y} (engine ${engineState}), so no point is pressed`);
    } else {
      const d = rec.first;
      notes.push(`first drop-down: lid ${d.lid} at ${d.rect.x},${d.rect.y} ${d.rect.w}x${d.rect.h}${d.popups > 1 ? ` (${d.popups} popups new, the newest is used)` : ''}; closed ${d.closed}; ${rec.total} points at offsets ${FIRST_OFFSET} to ${rec.last ?? FIRST_OFFSET} in steps of ${STEP} (the drop-down is ${d.rect.h} px high)`);
    }
    for (const p of rec.points) notes.push(pointLine(p, rec.total, rec.stop));
    if (rec.first !== null) {
      notes.push(`pressed ${pressed.length} of ${rec.total} points (one left click each, reads made, no stop); clicked and the engine stopped after it in ${stoppedAfterPress} point (not counted as pressed); new windows in ${pressed.filter((p) => p.opened.length > 0).length} points (a child drop-down in ${pressed.filter((p) => p.opened.some((w) => w.cls === POPUP)).length}, its items not pressed); OPFS Save dialog opened in ${pressed.filter((p) => p.dialog.opened).length} points; OPFS Save dialog open after closing the windows in ${pressed.filter((p) => p.dialog.openAfterClose).length} points; saved files in ${pressed.filter((p) => p.saved.new.length > 0).length} points`);
      notes.push('the presses are not reverted: a point pressed after an earlier press is pressed on the project that the earlier press changed');
      notes.push('the changed pixels in the drop-down are read against a picture with the pointer on the block: the press moves the pointer onto the item, so they may include the item\'s hover, not only the item\'s effect (not separated)');
    }
    if (!rec.stop && last?.status && last.status !== 'pressed') notes.push(`point ${last.point}: ${WHY[last.status]}: the points after it are not pressed`);
    const reason = rec.stop ? 'the engine stopped (the record ends at the stop)' : rec.first === null ? 'the drop-down did not open' : !last ? 'no point was pressed' : `point ${last.point} was not pressed (${WHY[last.status] ?? 'the reads did not finish'})`;
    notes.push(complete ? `ok: all ${rec.total} points were pressed and the engine did not stop` : `ok false: ${reason}`);
    const results = [rec.first && { probe: ID, part: 'first drop-down', ...rec.first }, ...rec.points].filter(Boolean);
    return { ok: complete, engineState, notes, results };
  },
});
