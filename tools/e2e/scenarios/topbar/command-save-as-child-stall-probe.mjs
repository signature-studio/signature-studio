// topbar/command-save-as-child-stall-probe (Issue #3447): where the child drop-down of the top bar's drop-down stops opening. The judge of #3431 recorded the stall at its child point 16 (the block did not open its drop-down); its cause is not known yet.
// The block is the first one wider than 80 px in the upper row (y 0-41, rowBlocks of _view-button.mjs), read from the picture. Its centre is left-clicked, and the drop-down it opens is read from the window table (no coordinate is fixed).
// Parent search (no picture is read): the drop-down is cut in 10 px bands (x at the centre, y = top + 5 + 10k, above the bottom edge). Each point is pressed after the block is left-clicked again.
// The first point that opens a new TQuickPopupMenuWindow is the parent: its child's rectangle is read from the table, and the child is closed.
// Child points: up to 24 points of the child drop-down (10 px bands, x at the centre), each pressed in the order block -> parent point -> child point; the block is left-clicked again first.
// When the block does not open its drop-down, the recovery stages run in order, each followed by a left click on the block: (a) a wait of 1.2 s, (b) Escape, (c) closeNew of the windows left open,
// (d) the OPFS Save dialog cancelled with #fx-cancel-dialog when it is open. The first stage that opens the drop-down ends the recovery; that point is not pressed, and the next point goes on.
// Every press (a parent search press, and the parent and child presses of a child point) is read the same way, as topbar/command-save-as-dropdown-probe reads it: the drop-downs shown before the press,
// the windows that opened, the OPFS Save dialog (window.__app.fileDlg: open before the press, polled for up to 15 s after a 1.2 s wait), the saved files and the engine's state.
// After each point the dialog is cancelled and the windows are closed by closeNew. Nothing is reverted: a press that changed the project is kept, and the notes say so.
// The engine's state is read after each press, cleanup and reopen, and at the end: a stop found at any of them ends the probe at that place, and the record keeps it (ok false).
// ok needs no stop and a record of every point the sweep reached (its block read and its cleanup). A block that does not open is recorded with its recovery results, and a sweep with no drop-down
// or no parent point is recorded too: ok stays true there, and the notes name the outcome.
// A diagnosis only: it covers no feature and has no expectFail. No Save as candidate is searched, and an effect is neither a pass nor a fail.
import { defineScenario } from '../../lib/scenario.mjs';
import { absoluteRect } from '../../lib/dump.mjs';
import { closeNew, newWindows, openLids, picture, POPUP, windowTable } from '../../lib/common.mjs';
import { rest } from '../../lib/audio.mjs';
import { clickElement, isEngineStopped, sleep } from '../../lib/flow.mjs';
import { diffSavedFiles, dialogState, savedFiles } from '../../lib/file.mjs';
import { rowBlocks } from './_view-button.mjs';

const ID = 'topbar/command-save-as-child-stall-probe';
const UPPER_ROW = ['upper', 0, 41];
const WIDE = 80;
const FIRST_OFFSET = 5;
const STEP = 10;
const CHILD_MAX = 24;
const SETTLE_MS = 1200;
const DIALOG_MS = 15000;
const DIALOG_STEP_MS = 300;
const STAGES = ['a', 'b', 'c', 'd'];

const topRect = (w) => ({ x: w.x, y: w.y, w: w.w, h: w.h });
const describe = (w) => `${w.cls} "${w.title}" ${w.rect ? `${w.rect.x},${w.rect.y} ${w.rect.w}x${w.rect.h}` : 'no rect'}`;
/** the windows the table shows (the top-level ones and the visible children) with their class, title (or text) and rectangle (guest px) */
const listed = (t) => [
  ...t.top.map((w) => ({ lid: w.lid, cls: w.cls, title: w.title ?? '', rect: topRect(w) })),
  ...t.children.filter((c) => c.vis).map((c) => ({ lid: c.lid, cls: c.cls, title: c.text ?? '', rect: absoluteRect(t, c.lid) })),
];
/** the offsets from a window's top of its points: 5, 15, 25, ... while the point is above its bottom edge (at most `max` of them) */
const offsets = (h, max = Infinity) => {
  const out = [];
  for (let y = FIRST_OFFSET; y < h && out.length < max; y += STEP) out.push(y);
  return out;
};
/** whether the point lies in the window's rectangle */
const overPoint = (w, p) => w.rect !== null && p.x >= w.rect.x && p.x < w.rect.x + w.rect.w && p.y >= w.rect.y && p.y < w.rect.y + w.rect.h;
const engineOf = async (guest) => (await guest.state())?.state ?? null;
/** an engine stop read at a check point (after a cleanup, after a reopen, before a point): the probe ends there, and `where` names that place */
class EngineStopped extends Error {
  constructor(where, state) {
    super(`the engine stopped (${state}) in ${where}`);
    this.where = where;
  }
}
/** the engine's state read at a check point: a stop throws EngineStopped, which ends the sweep at that place */
async function checkEngine(guest, where) {
  const st = await guest.state();
  if (isEngineStopped(st)) throw new EngineStopped(where, st.state);
}
const labelOf = (p) => (p.phase === 'first' ? 'the first drop-down' : `${p.phase} point ${p.point}`);
const statusOf = (p) => p.status ?? 'not finished';
const newPoint = (phase, point, offset, residue) => ({ probe: ID, phase, point, offset, residue, reopen: null, drop: null, at: null, press: null, parentPress: null, childBefore: null, status: null, cleanup: null });

/** the page's OPFS Save dialog: open, and the id of the newest entry of its history (the history is capped, so its length cannot count the dialogs) */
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

/** the OPFS Save dialog is closed by its Cancel (#fx-cancel-dialog) when it is open: 'not needed', 'cancelled' or 'still open' */
async function cancelDialog(guest) {
  if (!(await dialogState(guest)).open) return 'not needed';
  return (await clickElement(guest, '#fx-cancel-dialog')) && (await dialogGone(guest)) ? 'cancelled' : 'still open';
}

/** the newest drop-down (TQuickPopupMenuWindow) that is new since `base`: its lid, class, title, rectangle (from the table) and the count of new ones; null when none */
async function newestDrop(guest, base) {
  const { pops } = await newWindows(guest, base);
  if (pops.length === 0) return null;
  const pop = pops.at(-1);
  const w = (await windowTable(guest)).top.find((x) => x.lid === pop.lid);
  return w ? { lid: w.lid, cls: w.cls, title: w.title ?? '', rect: topRect(w), popups: pops.length } : null;
}

/** the block's centre is left-clicked, the settle wait is made, and the drop-down it opened is read (null when none) */
async function clickBlock(guest, c, base) {
  await guest.click(c.x, c.y);
  await sleep(SETTLE_MS);
  return newestDrop(guest, base);
}

/** one recovery stage, run before the block is left-clicked again; returns what the stage did */
async function recover(guest, base, stage) {
  if (stage === 'a') {
    await sleep(SETTLE_MS);
    return 'waited 1.2 s';
  }
  if (stage === 'b') {
    await guest.focusDesktop();
    await guest.escape();
    return 'Escape sent';
  }
  if (stage === 'c') {
    const { pops, others } = await newWindows(guest, base);
    const left = await closeNew(guest, base);
    return `closeNew of ${pops.length} drop-down(s) and ${others.length} other new window(s) (closeNew closes every new top-level window, not only drop-downs), ${left.length === 0 ? 'nothing left open' : `${left.length} still open`}`;
  }
  return `OPFS dialog cancel ${await cancelDialog(guest)}`;
}

/** the block is left-clicked for its drop-down after a rest. When it does not open, the recovery stages run in order, each followed by a left click, until one opens it.
 *  `p.reopen` keeps each step (and the windows over the block's centre at the failure); the engine is read after each click, and a stop ends the probe there. Returns the drop-down, or null */
async function reopenBlock(guest, c, base, p) {
  await rest(guest);
  let drop = await clickBlock(guest, c, base);
  const reopen = { firstTry: drop !== null, over: [], stages: [], by: null };
  p.reopen = reopen;
  await checkEngine(guest, `${labelOf(p)}, the block's left click`);
  if (drop === null) {
    reopen.over = listed(await windowTable(guest)).filter((w) => overPoint(w, c)).map((w) => ({ cls: w.cls, title: w.title, rect: w.rect }));
    for (const stage of STAGES) {
      const did = await recover(guest, base, stage);
      drop = await clickBlock(guest, c, base);
      reopen.stages.push({ stage, did, opened: drop !== null });
      await checkEngine(guest, `${labelOf(p)}, recovery stage (${stage})`);
      if (drop !== null) {
        reopen.by = stage;
        break;
      }
    }
  }
  return drop;
}

/** the top-level windows left open by the earlier points (new since the start of the probe): read, then closed by closeNew; the engine is read after that (`where` names the place) */
async function residue(guest, startBase, where) {
  const left = (await windowTable(guest)).top.filter((w) => !startBase.has(w.lid)).map((w) => ({ cls: w.cls, title: w.title ?? '', rect: topRect(w) }));
  if (left.length > 0) await closeNew(guest, startBase);
  await checkEngine(guest, where);
  return left;
}

/** the end of a point: the OPFS dialog cancelled when it is open, then the windows opened since `base` closed by closeNew; the engine is read after that */
async function cleanup(guest, base, p) {
  const dialog = await cancelDialog(guest);
  const left = await closeNew(guest, base);
  p.cleanup = { dialog, closed: left.length === 0 ? 'yes' : `${left.length} still open`, dialogOpenAfter: (await dialogState(guest)).open };
  await checkEngine(guest, `${labelOf(p)}, after its cleanup`);
}

/** the newest drop-down (the highest lid) among the windows a press opened; null when none opened */
const newestPop = (opened) => {
  const pops = opened.filter((w) => w.cls === POPUP);
  return pops.length === 0 ? null : pops.reduce((a, b) => (b.lid > a.lid ? b : a));
};

/** a left click on a point, then the settle wait and the reads: the drop-downs shown before the click, the windows that opened (against the table before the click), the OPFS Save dialog
 *  (open before, polled after), the saved files and the engine. The child is the newest drop-down that opened (null when none). Used for a parent point and for a child point alike */
async function press(guest, at) {
  const dlgBefore = await dialogSeen(guest);
  const shownBefore = listed(await windowTable(guest));
  const savedBefore = await savedFiles(guest);
  await guest.click(at.x, at.y);
  await sleep(SETTLE_MS);
  const dlgAfter = await dialogAfterPress(guest, dlgBefore);
  const tableAfter = listed(await windowTable(guest));
  const savedAfter = await savedFiles(guest);
  const st = await guest.state();
  const seen = new Set(shownBefore.map((w) => w.lid));
  const opened = tableAfter.filter((w) => !seen.has(w.lid)).map((w) => ({ lid: w.lid, cls: w.cls, title: w.title, rect: w.rect }));
  return {
    at,
    popupsBefore: shownBefore.filter((w) => w.cls === POPUP).map((w) => ({ cls: w.cls, title: w.title, rect: w.rect })),
    opened,
    child: newestPop(opened),
    dialog: { openedBefore: dlgBefore.open, opened: newDialog(dlgBefore, dlgAfter), shown: dlgAfter.open, waitedMs: dlgAfter.waitedMs },
    saved: { before: savedBefore.length, after: savedAfter.length, changed: diffSavedFiles(savedBefore, savedAfter).map((f) => f.name) },
    engine: st?.state ?? null,
    stopped: isEngineStopped(st),
  };
}

/** the first drop-down (its rectangle is read, then it is closed), the parent search, and the child points; each record is kept as it is made */
async function sweep(guest, c, startBase, rec) {
  rec.step = 'the first drop-down';
  const first = newPoint('first', 1, null, await residue(guest, startBase, 'before the first drop-down'));
  rec.first = first;
  const drop = await reopenBlock(guest, c, startBase, first);
  first.drop = drop;
  await cleanup(guest, startBase, first);
  if (drop === null) return;

  rec.parentTotal = offsets(drop.rect.h).length;
  rec.step = 'the parent search';
  for (const offset of offsets(drop.rect.h)) {
    const p = newPoint('parent', rec.parentPoints.length + 1, offset, await residue(guest, startBase, `before parent point ${rec.parentPoints.length + 1}`));
    rec.parentPoints.push(p);
    rec.step = `parent point ${p.point}`;
    const base = await openLids(guest);
    const d = await reopenBlock(guest, c, base, p);
    if (d === null) p.status = 'block not reopened';
    else if (!p.reopen.firstTry) p.status = 'recovered, not pressed';
    else if (offset >= d.rect.h) p.status = 'outside the drop-down';
    if (p.status !== null) {
      await cleanup(guest, base, p);
      continue;
    }
    const at = { x: d.rect.x + Math.floor(d.rect.w / 2), y: d.rect.y + offset };
    p.at = at;
    p.press = await press(guest, at);
    p.status = p.press.stopped ? 'stopped after its press' : 'pressed';
    if (p.press.stopped) {
      rec.stop = `parent point ${p.point}, after its press`;
      return;
    }
    await cleanup(guest, base, p);
    if (p.press.child !== null) {
      rec.parent = { point: p.point, offset, at, child: p.press.child };
      break;
    }
  }
  if (rec.parent === null) return;

  rec.step = 'the child points';
  const { child } = rec.parent;
  const childOffsets = offsets(child.rect.h, CHILD_MAX);
  rec.childTotal = childOffsets.length;
  for (const [i, offset] of childOffsets.entries()) {
    const p = newPoint('child', i + 1, offset, await residue(guest, startBase, `before child point ${i + 1}`));
    rec.childPoints.push(p);
    rec.step = `child point ${p.point}`;
    const base = await openLids(guest);
    const d = await reopenBlock(guest, c, base, p);
    if (d === null) p.status = 'block not reopened';
    else if (!p.reopen.firstTry) p.status = 'recovered, not pressed';
    if (p.status !== null) {
      await cleanup(guest, base, p);
      continue;
    }
    const parentAt = { x: d.rect.x + Math.floor(d.rect.w / 2), y: d.rect.y + rec.parent.offset };
    if (rec.parent.offset >= d.rect.h) {
      p.status = 'parent point outside the drop-down';
      await cleanup(guest, base, p);
      continue;
    }
    p.parentPress = await press(guest, parentAt);
    if (p.parentPress.stopped) {
      p.status = 'stopped after the parent point';
      rec.stop = `child point ${p.point}, after the parent point`;
      return;
    }
    if (p.parentPress.child === null) {
      p.status = 'parent point opened no child';
      await cleanup(guest, base, p);
      continue;
    }
    const cd = p.parentPress.child;
    p.childBefore = cd;
    if (offset >= cd.rect.h) {
      p.status = 'outside the child drop-down';
      await cleanup(guest, base, p);
      continue;
    }
    const at = { x: cd.rect.x + Math.floor(cd.rect.w / 2), y: cd.rect.y + offset };
    p.at = at;
    p.press = await press(guest, at);
    p.status = p.press.stopped ? 'stopped after its press' : 'pressed';
    if (p.press.stopped) {
      rec.stop = `child point ${p.point}, after its press`;
      return;
    }
    await cleanup(guest, base, p);
  }
}

const reopenText = (r) => {
  if (r.firstTry) return 'reopened at the first try';
  const stages = r.stages.map((s) => `(${s.stage}) ${s.did}: ${s.opened ? 'reopened' : 'not reopened'}`).join('; ');
  return `NOT reopened at the first try (windows over its centre: ${r.over.map(describe).join('; ') || 'none'}); recovery ${stages}; ${r.by ? `reopened by (${r.by})` : 'reopened by none of (a) to (d)'}`;
};
const pressText = (pr) => `at ${pr.at.x},${pr.at.y}: ${pr.stopped ? 'clicked, then the engine stopped' : 'pressed'}; drop-downs shown before the press ${pr.popupsBefore.map(describe).join('; ') || 'none'}; new windows ${pr.opened.map(describe).join('; ') || 'none'}; OPFS Save dialog open before the press ${pr.dialog.openedBefore}, opened ${pr.dialog.opened} (shown ${pr.dialog.shown} after ${pr.dialog.waitedMs} ms of polling); saved ${pr.saved.before} -> ${pr.saved.after} (changed ${pr.saved.changed.join(', ') || 'none'}); engine ${pr.engine}`;
const childOf = (pr) => (pr.child ? describe(pr.child) : 'none opened');

/** one point's record as a line of the notes */
function pointLine(p, total) {
  const pieces = [`residue before it: ${p.residue.map(describe).join('; ') || 'none'}`, `block ${p.reopen ? reopenText(p.reopen) : 'not reached (the run stopped)'}`];
  if (p.phase === 'parent' && p.press) pieces.push(`parent search press ${pressText(p.press)}; child ${childOf(p.press)}`);
  if (p.parentPress) pieces.push(`parent point ${pressText(p.parentPress)}; child ${childOf(p.parentPress)}`);
  if (p.childBefore) pieces.push(`child before its press: ${describe(p.childBefore)}`);
  if (p.phase === 'child' && p.press) pieces.push(`child point ${pressText(p.press)}`);
  if (p.cleanup) pieces.push(`closed ${p.cleanup.closed}; OPFS dialog cancel ${p.cleanup.dialog}; OPFS dialog open after closing ${p.cleanup.dialogOpenAfter}`);
  return `${p.phase} point ${p.point}/${total} (offset ${p.offset}): ${statusOf(p)}; ${pieces.join('; ')}`;
}

/** the count of the points by status, for the notes */
const tally = (list) => {
  const count = {};
  for (const p of list) count[statusOf(p)] = (count[statusOf(p)] ?? 0) + 1;
  return count;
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

    const startBase = await openLids(guest);
    const rec = { step: 'the start', stop: null, first: null, parentTotal: 0, parentPoints: [], parent: null, childTotal: 0, childPoints: [] };
    try {
      await sweep(guest, c, startBase, rec);
    } catch (e) {
      if (e instanceof EngineStopped) rec.stop = rec.stop ?? e.where;
      else if (isEngineStopped(await guest.state().catch(() => null))) rec.stop = rec.stop ?? rec.step;
      else throw e;
    }
    const endState = await guest.state().catch(() => null);
    const stoppedAtEnd = isEngineStopped(endState);
    if (stoppedAtEnd) rec.stop = rec.stop ?? 'the end-of-probe read';
    const engineState = endState?.state ?? null;
    const all = [rec.first, ...rec.parentPoints, ...rec.childPoints].filter(Boolean);
    const totalOf = (p) => (p.phase === 'child' ? rec.childTotal : rec.parentTotal);
    const failed = all.filter((p) => p.reopen && !p.reopen.firstTry);
    const recovered = failed.filter((p) => p.reopen.by !== null);

    if (rec.first) {
      notes.push(`first drop-down: ${rec.first.drop ? describe(rec.first.drop) : rec.stop ? 'not read (the engine stopped)' : 'not opened'}; ${rec.first.reopen ? reopenText(rec.first.reopen) : 'not reached (the run stopped)'}; closed ${rec.first.cleanup?.closed ?? 'not done'}`);
    }
    if (rec.stop) notes.push(`the engine stopped in ${rec.stop}: the probe ends there; the record keeps what was measured before it`);
    if (rec.parent) notes.push(`parent: point ${rec.parent.point}/${rec.parentTotal} (offset ${rec.parent.offset}) at ${rec.parent.at.x},${rec.parent.at.y} opened ${describe(rec.parent.child)}; ${rec.childTotal} child points planned (the child drop-down is ${rec.parent.child.rect.h} px high, at most ${CHILD_MAX} points)`);
    else if (rec.first?.drop && !rec.stop) notes.push(`parent: none of the ${rec.parentTotal} parent points opened a child drop-down, so no child point is pressed`);
    for (const p of rec.parentPoints) notes.push(pointLine(p, totalOf(p)));
    for (const p of rec.childPoints) notes.push(pointLine(p, totalOf(p)));
    if (all.length > 0) notes.push(`block reopened at the first try in ${all.length - failed.length} of ${all.length} points; not at the first try in ${failed.length} (recovered by a stage in ${recovered.length}: ${STAGES.map((s) => `(${s}) ${recovered.filter((p) => p.reopen.by === s).length}`).join(', ')}; reopened by no stage in ${failed.length - recovered.length})`);
    notes.push(`child points by status: ${Object.entries(tally(rec.childPoints)).map(([k, v]) => `${k} ${v}`).join(', ') || 'none'}; presses are not reverted: a point pressed after an earlier press is pressed on the project that the earlier press changed`);

    const firstFail = all.find((p) => p.reopen && !p.reopen.firstTry) ?? null;
    if (firstFail === null) {
      if (all.length > 0) notes.push('first point where the block did not reopen its drop-down: none');
    } else {
      const idx = rec.childPoints.indexOf(firstFail);
      const prior = idx > 0 ? rec.childPoints.slice(0, idx).filter((p) => p.status === 'pressed').at(-1) : null;
      const label = firstFail.phase === 'first' ? 'the first drop-down' : `${firstFail.phase} point ${firstFail.point}/${totalOf(firstFail)} (offset ${firstFail.offset})`;
      const before = prior ? `child point ${prior.point}/${rec.childTotal} (offset ${prior.offset}) pressed at ${prior.at.x},${prior.at.y}` : `none (${idx < 0 ? 'the failure is before the child points' : 'no child point was pressed before it'})`;
      const by = firstFail.reopen.by;
      notes.push(`first point where the block did not reopen its drop-down: ${label}`);
      notes.push(`the child point pressed just before it: ${before}`);
      notes.push(`windows over the block's centre at that point: ${firstFail.reopen.over.map(describe).join('; ') || 'none'}`);
      notes.push(`recovery stage that reopened the block there: ${by ? `(${by}) ${firstFail.reopen.stages.find((s) => s.stage === by).did}` : 'none of (a) to (d) reopened it'}`);
    }

    const recorded = (p) => p.reopen !== null && p.cleanup !== null;
    const swept = rec.first !== null && all.every(recorded) && (rec.parent !== null || rec.parentPoints.length === rec.parentTotal) && (rec.parent === null || rec.childPoints.length === rec.childTotal);
    const complete = rec.stop === null && swept;
    const outcome = !rec.first?.drop
      ? 'the block did not open its drop-down at the first try or in the recovery stages, so no parent point is searched and no child point is planned (the recovery results are in the notes)'
      : rec.parent === null ? 'no parent point opened a child drop-down, so no child point is planned'
        : `the parent point is point ${rec.parent.point}, and ${rec.childPoints.length} of ${rec.childTotal} planned child points are recorded`;
    notes.push(complete
      ? `ok: no engine stop, and the record covers every point the sweep reached; ${outcome}`
      : `ok false: ${rec.stop ? `the engine stopped in ${rec.stop} (the record ends there)` : 'the sweep did not record every point it reached'}`);
    return { ok: complete, engineState, notes, results: all };
  },
});
