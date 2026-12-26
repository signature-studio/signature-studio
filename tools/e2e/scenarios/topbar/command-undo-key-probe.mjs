// topbar/command-undo-key-probe (diagnostic): which item of the top bar's drop-down takes a change back (Undo). The items are reached with the keyboard (ArrowDown, then Enter), not by a click at a coordinate: a click can miss an item, and an item that runs can break the readings after it.
// The block is the first block wider than 80 px in the upper row, as topbar/command-undo-probe. Control, as windows/piano-note-undo: a note is added with the pencil, Ctrl+Z is pressed, and the grid is read.
// Round k (1 to MAX_K): the grid is put back to the picture before any note (one right-click on the note, as windows/piano-note-delete; not back: the probe ends at this round). A note is added (the pencil at NOTE_AT).
// The drop-down is opened from the block and ArrowDown is pressed k times. The k-th press must move the highlight (the drop-down's pixels change by MOVE_MIN_PX px at least). A round whose k-th press does not move it gets no Enter (the item before it would run again): its drop-down is closed.
// Otherwise Enter is pressed and the record is read SETTLE_MS later: whether the drop-down closed, the windows that opened (class, title, rectangle), the OPFS Save dialog (as topbar/command-save-as-dropdown-probe: polled for 15 s, closed by #fx-cancel-dialog),
// the grid's change since the note (and how much of it gives the picture before the note back), and the engine's state. The new windows are closed with closeNew.
// The probe ends after STILL_ROUNDS rounds in a row whose k-th press does not move the highlight, at the first round whose grid is not restored or whose drop-down does not open, when the engine stops, or at MAX_K rounds.
// A probe: it covers no feature and has no expectFail. ok needs the drop-down opened in at least one round (the control is recorded before the rounds).
import { defineScenario } from '../../lib/scenario.mjs';
import { absoluteRect } from '../../lib/dump.mjs';
import { closeNew, newWindows, openLids, picture, windowTable } from '../../lib/common.mjs';
import { rest } from '../../lib/audio.mjs';
import { clickElement, isEngineStopped, sleep } from '../../lib/flow.mjs';
import { changedCount, clipRect } from '../../lib/picture.mjs';
import { dialogState } from '../../lib/file.mjs';
import { box, place } from '../../lib/layout.mjs';
import { ensureChannelRack, ensurePianoRoll, findWin, isPianoRoll, shiftKey } from '../../lib/input.mjs';
import { childTexts, PLAYLIST, selectChannel } from '../../lib/windows.mjs';
import { rowBlocks } from './_view-button.mjs';

const ID = 'topbar/command-undo-key-probe';
const UPPER_ROW = ['upper', 0, 41];
const WIDE = 80;
const SETTLE_MS = 1200;
const KEY_GAP_MS = 250;
const MAX_K = 30;
const STILL_ROUNDS = 2;
const MOVE_MIN_PX = 40;
const NOTE_GRID = { x: 0.1, y: 0.1, w: 0.88, h: 0.6 };
const NOTE_AT = [0.4, 0.4];
const NOTE_MIN_PX = 40;
const GIVEN_BACK = 0.95;
const PENCIL = ['KeyP', 'p', 80];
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
const describe = (w) => (w.rect ? `${w.cls} "${w.title}" ${w.rect.x},${w.rect.y} ${w.rect.w}x${w.rect.h}` : `${w.cls} "${w.title}" (rectangle not found)`);
const gridOf = (r) => box(r, NOTE_GRID.x, NOTE_GRID.y, NOTE_GRID.w, NOTE_GRID.h);
const closedOf = (left) => (left === null ? 'not closed (engine stopped)' : left.length === 0 ? 'yes' : `${left.length} still open`);
const pct = (n, d) => (d > 0 ? `${((100 * n) / d).toFixed(1)}%` : '-');
const yn = (b) => (b ? 'はい' : 'いいえ');
const engineOf = async (guest) => (await guest.state())?.state ?? null;
const stateNow = async (guest) => {
  const st = await guest.state();
  return { engine: st?.state ?? null, stopped: isEngineStopped(st) };
};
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

/** the Save dialog of the page: open, and the id of the newest entry of its history (the history is capped, so its length cannot count the dialogs) */
async function dialogSeen(guest) {
  return {
    ...(await dialogState(guest)),
    last: await guest.ev('(() => { const h = window.__app && window.__app.fileDlg ? window.__app.fileDlg.history : []; return h.length ? h[h.length - 1].id : null; })()'),
  };
}
/** a new dialog since `before`: none was open before the press, and it is open now or its history got an entry (it opened and closed again before the read) */
const newDialog = (before, now) => !before.open && (now.open || now.last !== before.last);
/** the dialog after a press: polled in 300 ms steps for up to 15 s, ending at the first new dialog or an engine stop */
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

/** the Piano roll's rectangle: the shown one, or the Piano roll of channel 1 (shown by F7, as windows/piano-note-undo does); null when it is not shown */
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

/** a note added on the Piano roll (the pencil, one click at NOTE_AT): the grid before it, the grid after it, and the changed pixels */
async function addNote(guest, r) {
  await pencil(guest);
  const before = await gridPicture(guest, r);
  const p = place(r, NOTE_AT[0], NOTE_AT[1]);
  await guest.click(p.x, p.y);
  await sleep(700);
  const after = await gridPicture(guest, r);
  return { before, after, grid: changedCount(before, after, gridOf(r)) };
}

/** one right-click on the note at NOTE_AT (with the pencil, as windows/piano-note-delete does): the grid's pixels that still differ from `base` */
async function deleteNote(guest, r, base) {
  await pencil(guest);
  const p = place(r, NOTE_AT[0] + 0.01, NOTE_AT[1]);
  await guest.rightClick(p.x, p.y, 150);
  await sleep(800);
  return changedCount(base, await gridPicture(guest, r), gridOf(r));
}

/** the grid is put back to `base` with at most one right-click: the pixels that still differ from `base` afterwards */
async function restoreOnce(guest, r, base) {
  const left = changedCount(base, await gridPicture(guest, r), gridOf(r));
  return left < NOTE_MIN_PX ? left : deleteNote(guest, r, base);
}

/** the grid's pixels that the item changed (`note` and `after` differ), and how many of them `pre` gives back (the colour before the note) */
function takenBack(pre, note, after, rect) {
  const c = clipRect(pre, rect);
  let changed = 0, back = 0;
  if (c === null) return { changed, back };
  const [x0, y0, x1, y1] = c;
  for (let y = y0; y < y1; y++) {
    for (let x = x0; x < x1; x++) {
      const i = y * pre.stride + 4 * x, j = y * note.stride + 4 * x, k = y * after.stride + 4 * x;
      if (note.bytes[j] === after.bytes[k] && note.bytes[j + 1] === after.bytes[k + 1] && note.bytes[j + 2] === after.bytes[k + 2]) continue;
      changed++;
      if (pre.bytes[i] === after.bytes[k] && pre.bytes[i + 1] === after.bytes[k + 1] && pre.bytes[i + 2] === after.bytes[k + 2]) back++;
    }
  }
  return { changed, back };
}

/** the control (as windows/piano-note-undo): a note is added, Ctrl+Z is pressed, and the grid is read. `seen`: the note's change is in the pixels; `works`: Ctrl+Z takes it back (the grid is the picture before any note) */
async function control(guest, r, base) {
  const note = await addNote(guest, r);
  await guest.ctrl('KeyZ', 'z', 90);
  await sleep(800);
  const undone = await gridPicture(guest, r);
  const reverted = changedCount(note.after, undone, gridOf(r));
  const left = changedCount(base, undone, gridOf(r));
  const seen = note.grid >= NOTE_MIN_PX;
  return { added: note.grid, reverted, left, seen, works: seen && reverted >= NOTE_MIN_PX && left < NOTE_MIN_PX };
}

/** round k, as the header describes: the grid restored, a note added, the drop-down opened from the block, ArrowDown pressed k times (the k-th press must move the highlight), then Enter and the reads */
async function runRound(guest, { c, base, k }) {
  const finish = async (extra) => ({ k, pressed: false, ...extra, ...(await stateNow(guest)) });
  const roll = await noteRoll(guest);
  if (roll === null) return finish({ end: 'the Piano roll is not shown' });
  const gridRect = gridOf(roll);
  const restoredLeft = await restoreOnce(guest, roll, base);
  if (restoredLeft >= NOTE_MIN_PX) return finish({ restoredLeft, end: `the grid is not back to the picture before any note after one right-click (${restoredLeft} px differ), so the round is not run` });
  const note = await addNote(guest, roll);
  const opened = await openDrop(guest, c);
  if (opened.drop === null) {
    return finish({ restoredLeft, noteGrid: note.grid, end: `the drop-down did not open from the block's centre ${c.x},${c.y}`, closed: closedOf(await closeIfRunning(guest, opened.base)) });
  }
  const drop = opened.drop;
  for (let j = 1; j < k; j++) {
    await guest.key('ArrowDown', 'ArrowDown', 40);
    await sleep(KEY_GAP_MS);
  }
  const beforeMove = await picture(guest);
  await guest.key('ArrowDown', 'ArrowDown', 40);
  await sleep(KEY_GAP_MS);
  const movedPx = changedCount(beforeMove, await picture(guest), drop.rect);
  const moved = movedPx >= MOVE_MIN_PX;
  const common = { restoredLeft, noteGrid: note.grid, drop: { lid: drop.lid, rect: drop.rect, popups: drop.popups }, movedPx, moved };
  if (!moved) return finish({ ...common, closed: closedOf(await closeIfRunning(guest, opened.base)) });

  const shownBefore = listed(await windowTable(guest));
  const dlgBefore = await dialogSeen(guest);
  await guest.key('Enter', 'Enter', 13);
  await sleep(SETTLE_MS);
  const dlgAfter = await dialogAfterPress(guest, dlgBefore);
  const tableAfter = listed(await windowTable(guest));
  const after = await gridPicture(guest, roll);
  const st = await stateNow(guest);
  let cancelled = null;
  if (!st.stopped && dlgAfter.open) cancelled = (await clickElement(guest, '#fx-cancel-dialog')) && (await dialogGone(guest)) ? 'yes' : 'still open';
  const openAfterClose = st.stopped ? null : (await dialogState(guest)).open;
  const left = st.stopped ? null : await closeNew(guest, opened.base);
  const took = takenBack(note.before, note.after, after, gridRect);
  return {
    ...common, k, pressed: true, engine: st.engine, stopped: st.stopped,
    dropClosed: !tableAfter.some((w) => w.lid === drop.lid),
    opened: fresh(shownBefore, tableAfter).map(describe),
    dialog: { openedBefore: dlgBefore.open, opened: newDialog(dlgBefore, dlgAfter), shown: dlgAfter.open, cancelled, openAfterClose },
    changed: took.changed, back: took.back, leftFromBefore: changedCount(note.before, after, gridRect),
    closed: closedOf(left),
  };
}

const controlLine = (c) => (c.seen
  ? `control (as windows/piano-note-undo): the note added ${c.added} px in the grid; Ctrl+Z changed ${c.reverted} px of it, and ${c.left} px still differ from the picture before any note: Ctrl+Z ${c.works ? 'takes the note back' : 'does not take the note back, so the rounds below cannot judge Undo'}`
  : `control (as windows/piano-note-undo): the note's change is not seen in the grid (${c.added} px, ${NOTE_MIN_PX} needed): Ctrl+Z is not judged, so the rounds below cannot judge Undo`);

const tableRow = (r) => {
  const tail = ` ${r.engine ?? '-'} |`;
  if (r.pressed) {
    const dlg = r.dialog.opened ? `はい（Cancel ${r.dialog.cancelled ?? '-'}）` : 'いいえ';
    const wins = r.opened.length ? r.opened.join('; ') : 'なし';
    return `| ${r.k} | はい（${r.movedPx} px） | 押下 | ${yn(r.dropClosed)} | ${wins} | ${dlg} | ${r.changed} px / 戻った ${r.back} px（${pct(r.back, r.changed)}）/ 足す前との差 ${r.leftFromBefore} px |${tail}`;
  }
  if (r.moved === false) return `| ${r.k} | いいえ（${r.movedPx} px） | 未押下（Enter を押さない。drop-down を閉じた: ${r.closed}） | - | - | - | - |${tail}`;
  return `| ${r.k} | - | 未押下: ${r.end} | - | - | - | - |${tail}`;
};

export default defineScenario({
  id: ID,
  covers: [],
  displays: ['4k-dpr1'],
  needsMs: 1500000,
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

    const measured = await openDrop(guest, c);
    if (measured.drop === null) {
      await closeIfRunning(guest, measured.base);
      notes.push(`ok false: the drop-down did not open from the block's centre ${c.x},${c.y} (engine ${await engineOf(guest)})`);
      return { ok: false, engineState: await engineOf(guest), notes, results };
    }
    const measuredLeft = await closeNew(guest, measured.base);
    const rect = measured.drop.rect;
    notes.push(`drop-down lid ${measured.drop.lid} at ${rect.x},${rect.y} ${rect.w}x${rect.h} (closed ${closedOf(measuredLeft)}): the k-th item is run by ArrowDown k times and Enter, for k = 1 to ${MAX_K} at most`);

    const roll = await noteRoll(guest);
    if (roll === null) {
      notes.push('ok false: the Piano roll is not shown, so no control is made and no item is run');
      return { ok: false, engineState: await engineOf(guest), notes, results };
    }
    const base = await gridPicture(guest, roll);
    const ctl = await control(guest, roll, base);
    notes.push(controlLine(ctl));
    results.push({ probe: ID, part: 'control', ...ctl });

    const rounds = [];
    let still = 0;
    let stop = null;
    const loopStart = Date.now();
    for (let k = 1; k <= MAX_K; k++) {
      if (k > 1 && budget.remainingMs() < (Date.now() - loopStart) / (k - 1)) {
        stop = `the row's budget ends the probe before round ${k}`;
        break;
      }
      const r = await runRound(guest, { c, base, k });
      rounds.push(r);
      if (r.stopped) {
        stop = `the engine is ${r.engine} after round ${k}`;
        break;
      }
      if (r.end) {
        stop = `round ${k}: ${r.end}`;
        break;
      }
      still = r.moved === false ? still + 1 : 0;
      if (still >= STILL_ROUNDS) {
        stop = `${STILL_ROUNDS} rounds in a row where the k-th ArrowDown did not move the highlight (the last: round ${k})`;
        break;
      }
    }
    if (stop === null) stop = `the limit of ${MAX_K} rounds`;

    let tail = null;
    if (!(await stateNow(guest)).stopped) {
      const roll2 = await noteRoll(guest);
      if (roll2 !== null) {
        const left = await restoreOnce(guest, roll2, base);
        tail = left < NOTE_MIN_PX ? 'restored to the picture before any note' : `not restored (${left} px differ)`;
      }
      await closeRoll(guest);
    }
    const engineState = await engineOf(guest);
    const dropped = rounds.filter((r) => r.drop);
    const pressed = rounds.filter((r) => r.pressed);
    const took = pressed.filter((r) => r.changed >= NOTE_MIN_PX && r.back >= GIVEN_BACK * r.changed).map((r) => r.k);
    notes.push('| 項目 | ↓ で動いたか | Enter | drop-down 閉じた | 新しいウィンドウ | OPFS 保存ダイアログ | 格子（足した後からの変化 / うち足す前へ戻った / 足す前との差） | エンジン状態 |');
    notes.push('|---|---|---|---|---|---|---|---|');
    for (const r of rounds) notes.push(tableRow(r));
    notes.push(`the probe ends: ${stop}`);
    notes.push(`drop-down opened in ${dropped.length} of ${rounds.length} round(s); Enter pressed in ${pressed.length}; the change taken back (95% of the changed grid px, at least ${NOTE_MIN_PX} px) in round(s): ${took.join(', ') || 'none'}; OPFS Save dialog opened in ${pressed.filter((r) => r.dialog.opened).length} round(s)`);
    if (tail !== null) notes.push(`the grid after the last round: ${tail}`);
    notes.push(dropped.length > 0
      ? `ok: the drop-down opened in ${dropped.length} round(s) and the control is recorded`
      : `ok false: the drop-down did not open in any round (the probe ends: ${stop}); the control is recorded`);
    results.push(...rounds.map((r) => ({ probe: ID, ...r })));
    return { ok: dropped.length > 0, engineState, notes, results };
  },
});
