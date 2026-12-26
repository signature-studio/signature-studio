// topbar/command-undo-probe (Issue #3255): which point of the top bar's drop-down takes a change back (Undo) is not known (#3182 pressed only the centre of each of 12 bands).
// The drop-down of the first block wider than 80 px in the top bar's upper row (4k-dpr1) is opened once, and its height is pressed at every 10 px: a left click at the centre x of each band's middle. The drop-down is read from the window table; no coordinate is fixed.
// Each point starts from the grid as it was before any note: a note left by the point before is deleted by a right-click (as windows/piano-note-delete does), at most RESTORE_TRIES times, and the grid is read after each deletion. A point whose grid is not back to that picture gets no note and is not pressed (recorded with its reason). Otherwise a note is added on the Piano roll (the pencil at NOTE_AT, as windows/piano-note-undo does).
// Only a point whose change is seen in the pixels is pressed: the drop-down is opened again, the point is left-clicked, and the grid is read 1.2 s later. A point gives the change back when at least 95% of the pixels the note changed are the colour they were before it.
// The new windows, the drop-down still shown and the engine's state are recorded, and the new windows are closed with closeNew. An engine that stops (isEngineStopped) at a point ends the probe there, and that point is recorded.
// Before each click the drop-down is opened again, and a point whose y lies outside that reopened rectangle is not pressed (recorded as outside the drop-down).
// needsMs (10 min) is the least time worth starting with: the drop-down, the Piano roll and a few points. In a budgeted row (quarantine --budget 35m) the probe presses the points the row has time for: before a point (after the first) it stops when the row's time left is less than the average time a point has taken so far, and the points it does not reach are recorded as not run.
// With no budget (the accept and the judge run the probe without --budget), no point is skipped: every point of the drop-down is pressed, and the presses stop only when the engine stops (isEngineStopped).
// A probe: it covers no feature and has no expectFail. ok needs the drop-down opened and at least one point pressed.
import { defineScenario } from '../../lib/scenario.mjs';
import { absoluteRect } from '../../lib/dump.mjs';
import { closeNew, newWindows, openLids, picture, windowTable } from '../../lib/common.mjs';
import { rest } from '../../lib/audio.mjs';
import { isEngineStopped, sleep } from '../../lib/flow.mjs';
import { changedCount, clipRect } from '../../lib/picture.mjs';
import { box, place } from '../../lib/layout.mjs';
import { ensureChannelRack, ensurePianoRoll, findWin, isPianoRoll, shiftKey } from '../../lib/input.mjs';
import { childTexts, PLAYLIST, selectChannel } from '../../lib/windows.mjs';
import { rowBlocks } from './_view-button.mjs';

const ID = 'topbar/command-undo-probe';
const UPPER_ROW = ['upper', 0, 41];
const WIDE = 80;
const STEP = 10;
const SETTLE_MS = 1200;
const NOTE_GRID = { x: 0.1, y: 0.1, w: 0.88, h: 0.6 };
const NOTE_AT = [0.4, 0.4];
const NOTE_MIN_PX = 40;
const RESTORE_TRIES = 3;
const GIVEN_BACK = 0.95;
const PENCIL = ['KeyP', 'p', 80];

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
const gridOf = (r) => box(r, NOTE_GRID.x, NOTE_GRID.y, NOTE_GRID.w, NOTE_GRID.h);
const closedOf = (left) => (left === null ? 'not closed (engine stopped)' : left.length === 0 ? 'yes' : `${left.length} still open`);
/** the windows opened since `base` are closed (closeNew); null when the engine has stopped, as no key is sent to a stopped engine */
const closeIfRunning = async (guest, base) => (isEngineStopped(await guest.state()) ? null : closeNew(guest, base));

/** the drop-down that a click on the block opened since the baseline (the newest new popup, with its lid and rectangle); null when none opened */
async function dropOpened(guest, base) {
  const { pops } = await newWindows(guest, base);
  if (pops.length === 0) return null;
  const pop = pops.at(-1);
  const w = (await windowTable(guest)).top.find((x) => x.lid === pop.lid);
  return w ? { lid: w.lid, rect: topRect(w), popups: pops.length } : null;
}

/** a left click on the block's centre, after a rest: the drop-down it opens (read once it appears, 200 ms steps, 1.2 s at most), and the baseline it is new against */
async function openDrop(guest, c) {
  const base = await openLids(guest);
  await rest(guest);
  await guest.click(c.x, c.y);
  let drop = null;
  for (let t = 0; t < SETTLE_MS / 200 && drop === null; t++) {
    await sleep(200);
    drop = await dropOpened(guest, base);
  }
  return { base, drop };
}

/** the picture with the pointer resting outside the grid, once the grid stops changing (4 reads 300 ms apart at most) */
async function gridPicture(guest, r) {
  const p = place(r, 0.02, 0.97);
  await guest.move(await guest.pointAt(p.x, p.y));
  let pic = await picture(guest);
  for (let i = 0; i < 4; i++) {
    await sleep(300);
    const next = await picture(guest);
    if (changedCount(pic, next, gridOf(r)) === 0) return next;
    pic = next;
  }
  return pic;
}

/** the Piano roll's rectangle: the shown one, or the Piano roll of channel 1 (shown by F7 as windows/piano-note-undo does); null when it is not shown */
async function noteRoll(guest) {
  const shown = findWin(await windowTable(guest), isPianoRoll);
  if (shown?.rect) return shown.rect;
  if (!(await ensureChannelRack(guest))) return null;
  await selectChannel(guest, 0);
  const w = await ensurePianoRoll(guest);
  return w?.rect ?? null;
}

/** Escape closes the Piano roll (3 presses at most), each one waited for */
async function closeRoll(guest) {
  const open = async () => (await childTexts(guest, PLAYLIST, 'Piano roll')).length > 0;
  for (let i = 0; i < 3 && (await open()); i++) {
    await guest.focusDesktop();
    await guest.escape();
    for (let t = 0; t < 15 && (await open()); t++) await sleep(200);
  }
}

/** the pencil (P with Shift held, as windows/piano-note-undo does), with the desk focused */
async function pencil(guest) {
  await guest.focusDesktop();
  await shiftKey(guest, true);
  try {
    await guest.key(...PENCIL, 8);
  } finally {
    await shiftKey(guest, false);
  }
  await sleep(300);
}

/** a note added on the Piano roll (the pencil, one click at NOTE_AT): the grid before it and after it, and the changed pixels */
async function addNote(guest, r) {
  await pencil(guest);
  const before = await gridPicture(guest, r);
  const p = place(r, NOTE_AT[0], NOTE_AT[1]);
  await guest.click(p.x, p.y);
  await sleep(700);
  const after = await gridPicture(guest, r);
  const whole = { x: 0, y: 0, w: after.w, h: after.h };
  return { before, after, grid: changedCount(before, after, gridOf(r)), picture: changedCount(before, after, whole) };
}

/** the grid is put back to `base` (the picture before any note): a note left by the point before is deleted by a right-click at NOTE_AT, as windows/piano-note-delete does, at most RESTORE_TRIES times (each read); true when the grid is `base` (fewer than NOTE_MIN_PX px differ) */
async function restoreGrid(guest, r, base) {
  let left = changedCount(base, await gridPicture(guest, r), gridOf(r));
  for (let i = 0; i < RESTORE_TRIES && left >= NOTE_MIN_PX; i++) {
    await pencil(guest);
    const p = place(r, NOTE_AT[0] + 0.01, NOTE_AT[1]);
    await guest.rightClick(p.x, p.y, 150);
    await sleep(800);
    left = changedCount(base, await gridPicture(guest, r), gridOf(r));
  }
  return left < NOTE_MIN_PX;
}

/** the grid's pixels that the note changed (`pre` and `added` differ) and how many of them `back` gives the `pre` colour again */
function givenBack(pre, added, back, rect) {
  const c = clipRect(pre, rect);
  let changed = 0, given = 0;
  if (c === null) return { changed, given };
  const [x0, y0, x1, y1] = c;
  for (let y = y0; y < y1; y++) {
    for (let x = x0; x < x1; x++) {
      const i = y * pre.stride + 4 * x, j = y * added.stride + 4 * x, k = y * back.stride + 4 * x;
      if (pre.bytes[i] === added.bytes[j] && pre.bytes[i + 1] === added.bytes[j + 1] && pre.bytes[i + 2] === added.bytes[j + 2]) continue;
      changed++;
      if (back.bytes[k] === pre.bytes[i] && back.bytes[k + 1] === pre.bytes[i + 1] && back.bytes[k + 2] === pre.bytes[i + 2]) given++;
    }
  }
  return { changed, given };
}

/**
 * One point. The grid is restored to `base` (a point whose grid cannot be restored gets no note and is not pressed), and a note is added (a). Only a note whose change is seen in the pixels is pressed: the drop-down is opened again and the point is left-clicked (b),
 * the grid is read 1.2 s later (c), and the new windows, the drop-down and the engine are recorded, the new windows being closed (d). Every path ends with the engine's state, so an engine that stops ends the probe at this point.
 */
async function pressPoint(guest, { c, base, point, y }) {
  const rec = { probe: ID, point, y, pressed: false };
  const finish = async (extra) => {
    const st = await guest.state();
    return { ...rec, ...extra, engine: st?.state ?? null, stopped: isEngineStopped(st) };
  };
  const r = await noteRoll(guest);
  if (r === null) return finish({ roll: false });
  if (!(await restoreGrid(guest, r, base))) return finish({ restored: false });
  const added = await addNote(guest, r);
  const changed = { restored: true, changedGrid: added.grid, changedPicture: added.picture };
  if (added.grid < NOTE_MIN_PX) return finish(changed);
  const again = await openDrop(guest, c);
  if (again.drop === null) return finish({ ...changed, drop: false, closed: closedOf(await closeIfRunning(guest, again.base)) });
  const drop = again.drop.rect;
  if (y < drop.y || y >= drop.y + drop.h) {
    const left = await closeIfRunning(guest, again.base);
    return finish({ ...changed, inDrop: false, dropRect: drop, closed: closedOf(left) });
  }
  const at = { x: drop.x + Math.floor(drop.w / 2), y };
  const shownBefore = listed(await windowTable(guest));
  await guest.click(at.x, at.y);
  await sleep(SETTLE_MS);
  const pressedPic = await picture(guest);
  const tableAfter = listed(await windowTable(guest));
  const st = await guest.state();
  const stopped = isEngineStopped(st);
  const back = givenBack(added.before, added.after, pressedPic, gridOf(r));
  const left = stopped ? null : await closeNew(guest, again.base);
  return {
    ...rec, ...changed, pressed: true, centre: at, dropRect: again.drop.rect, dropPopups: again.drop.popups,
    givenBack: back.given, changedInGrid: back.changed, reverted: back.changed > 0 && back.given >= GIVEN_BACK * back.changed,
    opened: fresh(shownBefore, tableAfter), dropStill: tableAfter.some((w) => w.lid === again.drop.lid),
    engine: st?.state ?? null, stopped, closed: closedOf(left),
  };
}

const pct = (n, d) => (d > 0 ? `${((100 * n) / d).toFixed(1)}%` : '-');
const opened = (ws) => (ws.length === 0 ? 'なし' : ws.map((w) => `${w.cls} "${w.title}" ${w.rect.x},${w.rect.y} ${w.rect.w}x${w.rect.h}`).join('; '));

/** one row of the record table: the point, its y, whether the press gave the change back, the changed pixels (grid / picture), the new windows and the engine's state */
function tableRow(r, of) {
  const head = `| ${r.point}/${of} | ${r.y} |`;
  const tail = ` ${r.engine ?? '-'} |`;
  const changed = r.changedGrid === undefined ? '-' : `${r.changedGrid} / ${r.changedPicture}`;
  if (r.roll === false) return `${head} 未押下（Piano roll が出ない） | - | - |${tail}`;
  if (r.restored === false) return `${head} 未押下（格子を ${RESTORE_TRIES} 回まで消しても戻らない。音は足さない） | - | - |${tail}`;
  if (r.inDrop === false) return `${head} 未押下（開き直した drop-down の外: y ${r.dropRect.y}-${r.dropRect.y + r.dropRect.h - 1}） | ${changed} | - |${tail}`;
  if (!r.pressed && r.drop === false) return `${head} 未押下（drop-down が開き直せない） | ${changed} | - |${tail}`;
  if (!r.pressed) return `${head} 未押下（変更が画素で確かめられない） | ${changed} | - |${tail}`;
  return `${head} ${r.reverted ? 'はい' : 'いいえ'}（戻った画素 ${pct(r.givenBack, r.changedInGrid)}） | ${changed} | ${opened(r.opened)}; drop-down の残り ${r.dropStill ? 'あり' : 'なし'} |${tail}`;
}

export default defineScenario({
  id: ID,
  covers: [],
  displays: ['4k-dpr1'],
  needsMs: 600000,
  async run({ guest, budget }) {
    const first = await picture(guest);
    const row = rowBlocks(first, UPPER_ROW);
    const index = row.blocks.findIndex((b) => b.x1 - b.x0 > WIDE);
    const block = index < 0 ? null : row.blocks[index];
    const bg = row.background === null ? 'undetermined' : `#${row.background.toString(16).padStart(6, '0')}`;
    const notes = [`picture ${first.w}x${first.h}; upper row y 0-41, background ${bg}; blocks ${row.blocks.length}`];
    const results = [];
    if (block === null) {
      notes.push(`ok false: no block wider than ${WIDE} px in the upper row, so no drop-down is opened`);
      return { ok: false, engineState: await engineOf(guest), notes, results };
    }
    const c = { x: Math.floor((block.x0 + block.x1) / 2), y: Math.floor((block.y0 + block.y1) / 2) };
    notes.push(`block #${index + 1} (x ${block.x0}-${block.x1 - 1}, width ${block.x1 - block.x0}): centre ${c.x},${c.y}`);

    const probe = await openDrop(guest, c);
    if (probe.drop === null) {
      await closeIfRunning(guest, probe.base);
      notes.push(`ok false: the drop-down did not open from the block's centre ${c.x},${c.y} (engine ${await engineOf(guest)})`);
      return { ok: false, engineState: await engineOf(guest), notes, results };
    }
    const rect = probe.drop.rect;
    await closeNew(guest, probe.base);
    const ys = [];
    for (let y = rect.y + STEP / 2; y < rect.y + rect.h; y += STEP) ys.push(Math.floor(y));
    const x = rect.x + Math.floor(rect.w / 2);
    notes.push(`drop-down lid ${probe.drop.lid} at ${rect.x},${rect.y} ${rect.w}x${rect.h}: ${ys.length} points at ${STEP} px (x ${x}, y ${ys[0]} to ${ys.at(-1)})`);

    const roll = await noteRoll(guest);
    if (roll === null) {
      notes.push(`ok false: the Piano roll is not shown, so no note is added and no point is pressed`);
      return { ok: false, engineState: await engineOf(guest), notes, results };
    }
    const base = await gridPicture(guest, roll);

    let stoppedAt = null;
    const loopStart = Date.now();
    for (let k = 0; k < ys.length; k++) {
      if (k > 0 && budget.remainingMs() < (Date.now() - loopStart) / k) break;
      const rec = await pressPoint(guest, { c, base, point: k + 1, y: ys[k] });
      results.push(rec);
      if (rec.stopped) {
        stoppedAt = k + 1;
        break;
      }
    }
    let tail = null;
    if (stoppedAt === null) {
      if (results.length > 0) tail = await restoreGrid(guest, roll, base);
      await closeRoll(guest);
    }

    const engineState = await engineOf(guest);
    const pressed = results.filter((r) => r.pressed);
    const reverted = pressed.filter((r) => r.reverted);
    const unrestored = results.filter((r) => r.restored === false);
    notes.push('| 点 | y 座標 | 戻した点か | 変わった画素（格子 / 画面） | 新しいウィンドウ | エンジン状態 |');
    notes.push('|---|---|---|---|---|---|');
    for (const r of results) notes.push(tableRow(r, ys.length));
    if (stoppedAt !== null) notes.push(`the engine is ${engineState} after point ${stoppedAt}: the ${ys.length - stoppedAt} points after it are not pressed`);
    if (stoppedAt === null && results.length < ys.length) notes.push(`the row's budget ends the press after point ${results.length}: the ${ys.length - results.length} points after it are not run`);
    notes.push(`pressed ${pressed.length} of ${ys.length} points; points given back (95% of the changed pixels): ${reverted.length}; points not pressed (the grid not restored, the change not seen in the pixels, outside the reopened drop-down, or not run): ${ys.length - pressed.length}`);
    if (unrestored.length > 0) notes.push(`the grid was not restored before ${unrestored.length} point(s) even after ${RESTORE_TRIES} deletions each, so no note was added to them and they were not pressed: ${unrestored.map((r) => r.point).join(', ')}`);
    if (tail !== null) notes.push(`the grid after the last point: ${tail ? 'restored to the grid before any note' : 'not restored (the note of the last point is left)'}`);
    const ok = pressed.length > 0;
    notes.push(ok
      ? `ok: the drop-down opened and ${pressed.length} point(s) pressed, each with its change seen in the pixels`
      : `ok false: the drop-down opened, but no point's change was seen in the pixels, so no point is pressed (${results.length} recorded)`);
    return { ok, engineState, notes, results };
  },
});
