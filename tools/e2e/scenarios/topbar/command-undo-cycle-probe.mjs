// topbar/command-undo-cycle-probe (Issue #3305): how long one cycle of #3255 takes on the top bar's drop-down, at 3 points only (the first band, the middle band and the last band), and the time of all the bands estimated from them.
// The drop-down of the first block wider than 80 px in the top bar's upper row is opened to read its height, and closed; no coordinate is fixed. Its bands are 10 px high: the middle of the first, the middle and the last band is pressed.
// Each point runs the cycle of #3255 (a to d), each segment timed and its picture reads counted:
//   a: the drop-down is closed, the grid is put back to the picture before any note (a note left by the point before is deleted by a right-click, as windows/piano-note-delete does), and a note is added on the Piano roll (the pencil at NOTE_AT, as windows/piano-note-undo does);
//   b: the drop-down is opened again from the block, and the point is left-clicked;
//   c: 1.2 s later, the picture is read;
//   d: the windows and the engine are recorded, and the new windows are closed with closeNew.
// As #3255, a point is pressed only when the note's change is seen in the pixels; a point not pressed is recorded with its reason. An engine that stops (isEngineStopped) ends the probe at that point.
// The estimate is a note only: the mean of the pressed points' totals times the bands (the height divided by 10, rounded up), set against the judge's limit (2700000 ms). Nothing is decided by it.
// A probe: it covers no feature and has no expectFail. ok needs the drop-down opened and at least one point pressed.
import { defineScenario } from '../../lib/scenario.mjs';
import { absoluteRect } from '../../lib/dump.mjs';
import { closeNew, newWindows, openLids, picture, windowTable } from '../../lib/common.mjs';
import { rest } from '../../lib/audio.mjs';
import { isEngineStopped, sleep } from '../../lib/flow.mjs';
import { changedCount } from '../../lib/picture.mjs';
import { box, place } from '../../lib/layout.mjs';
import { ensureChannelRack, ensurePianoRoll, findWin, isPianoRoll, shiftKey } from '../../lib/input.mjs';
import { childTexts, PLAYLIST, selectChannel } from '../../lib/windows.mjs';
import { rowBlocks } from './_view-button.mjs';

const ID = 'topbar/command-undo-cycle-probe';
const UPPER_ROW = ['upper', 0, 41];
const WIDE = 80;
const BAND_PX = 10;
const SETTLE_MS = 1200;
const NOTE_GRID = { x: 0.1, y: 0.1, w: 0.88, h: 0.6 };
const NOTE_AT = [0.4, 0.4];
const NOTE_MIN_PX = 40;
const PENCIL = ['KeyP', 'p', 80];
const JUDGE_LIMIT_MS = 2700000;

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
const gridOf = (r) => box(r, NOTE_GRID.x, NOTE_GRID.y, NOTE_GRID.w, NOTE_GRID.h);
const closedOf = (left) => (left === null ? 'not closed (engine stopped)' : left.length === 0 ? 'yes' : `${left.length} still open`);
const describe = (w) => (w.rect ? `${w.cls} "${w.title}" ${w.rect.x},${w.rect.y} ${w.rect.w}x${w.rect.h}` : `${w.cls} "${w.title}" (rectangle not found)`);

/** a picture read, counted in `tally` (the reads of a segment are the difference of the count) */
async function shot(guest, tally) {
  tally.n += 1;
  return picture(guest);
}

/** `work` run and timed: its value, its time (ms) and the picture reads it made */
async function segment(tally, work) {
  const t0 = Date.now();
  const n0 = tally.n;
  const value = await work();
  return { value, ms: Date.now() - t0, reads: tally.n - n0 };
}

/** the picture with the pointer resting outside the grid, once the grid stops changing (12 reads 300 ms apart at most, as lib/windows.mjs gridPicture) */
async function gridPicture(guest, r, tally) {
  const p = place(r, 0.02, 0.97);
  await guest.move(await guest.pointAt(p.x, p.y));
  let pic = await shot(guest, tally);
  for (let i = 0; i < 12; i++) {
    await sleep(300);
    const next = await shot(guest, tally);
    if (changedCount(pic, next, gridOf(r)) === 0) return next;
    pic = next;
  }
  return pic;
}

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

/** the Piano roll's rectangle: the shown one, or the Piano roll of channel 1 (shown by F7, as windows/piano-note-undo does); null when it is not shown */
async function noteRoll(guest) {
  const shown = findWin(await windowTable(guest), isPianoRoll);
  if (shown?.rect) return shown.rect;
  await ensureChannelRack(guest);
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

/** a note added on the Piano roll (the pencil, one click at NOTE_AT): the changed pixels of the grid and of the picture */
async function addNote(guest, r, tally) {
  await pencil(guest);
  const before = await gridPicture(guest, r, tally);
  const p = place(r, NOTE_AT[0], NOTE_AT[1]);
  await guest.click(p.x, p.y);
  await sleep(700);
  const after = await gridPicture(guest, r, tally);
  return { grid: changedCount(before, after, gridOf(r)), picture: changedCount(before, after, { x: 0, y: 0, w: after.w, h: after.h }) };
}

/** the grid is put back to `base` (the picture before any note): a note left by the point before is deleted by a right-click, as windows/piano-note-delete does; true when the grid is `base` after that */
async function restoreGrid(guest, r, base, tally) {
  if (changedCount(base, await gridPicture(guest, r, tally), gridOf(r)) < NOTE_MIN_PX) return true;
  await pencil(guest);
  const p = place(r, NOTE_AT[0] + 0.01, NOTE_AT[1]);
  await guest.rightClick(p.x, p.y, 150);
  await sleep(800);
  return changedCount(base, await gridPicture(guest, r, tally), gridOf(r)) < NOTE_MIN_PX;
}

/** the middle of band i (BAND_PX px from the drop-down's top) in a drop-down h px high (the last band may be shorter); null when the band starts at or below h */
const bandMiddle = (i, h) => {
  const top = i * BAND_PX;
  return top < h ? Math.floor((top + Math.min(top + BAND_PX, h)) / 2) : null;
};

/** the engine's state and whether it has stopped */
const stateNow = async (guest) => {
  const st = await guest.state();
  return { engine: st?.state ?? null, stopped: isEngineStopped(st) };
};
const engineOf = async (guest) => (await stateNow(guest)).engine;
/** the total time (ms) and the picture reads of the segments run so far */
const sums = (seg) => ({
  totalMs: Object.values(seg).reduce((s, x) => s + x.ms, 0),
  reads: Object.values(seg).reduce((s, x) => s + x.reads, 0),
});

/**
 * One point: the cycle a to d. `prevBase` is the baseline of the last opening of the drop-down (its windows are closed in a); `gridBase` is the grid before any note.
 * Returns the record and the baseline of this point's opening (the next point's prevBase).
 */
async function cyclePoint(guest, { c, gridBase, prevBase, band, where }) {
  const tally = { n: 0 };
  const rec = { probe: ID, where, band, pressed: false, reason: null };
  const roll = await noteRoll(guest);
  if (roll === null) return { rec: { ...rec, reason: 'the Piano roll is not shown', ...(await stateNow(guest)), seg: {}, totalMs: 0, reads: 0 }, base: prevBase };

  const a = await segment(tally, async () => {
    const left = await closeNew(guest, prevBase);
    const restored = await restoreGrid(guest, roll, gridBase, tally);
    const added = restored ? await addNote(guest, roll, tally) : null;
    return { left, restored, added };
  });
  const seg = { a: { ms: a.ms, reads: a.reads } };
  rec.restored = a.value.restored;
  rec.closedBeforeNote = closedOf(a.value.left);
  if (!a.value.restored) {
    rec.reason = 'the grid is not back to the picture before any note, so no note is added';
    return { rec: { ...rec, seg, ...sums(seg), ...(await stateNow(guest)), closed: rec.closedBeforeNote }, base: prevBase };
  }
  rec.noteGrid = a.value.added.grid;
  rec.notePicture = a.value.added.picture;
  if (rec.noteGrid < NOTE_MIN_PX) {
    rec.reason = `the note's change is not seen in the pixels (${rec.noteGrid} px in the grid, ${NOTE_MIN_PX} needed)`;
    return { rec: { ...rec, seg, ...sums(seg), ...(await stateNow(guest)), closed: rec.closedBeforeNote }, base: prevBase };
  }

  const shownBefore = listed(await windowTable(guest));
  const b = await segment(tally, async () => {
    const again = await openDrop(guest, c);
    if (again.drop === null) return { again, at: null, before: null, reason: 'the drop-down did not open again from the block' };
    const h = again.drop.rect.h;
    const mid = bandMiddle(band, h);
    if (mid === null) return { again, at: null, before: null, reason: `the band at ${band * BAND_PX} px lies below the drop-down, now ${h} px high` };
    const at = { x: again.drop.rect.x + Math.floor(again.drop.rect.w / 2), y: again.drop.rect.y + mid };
    const before = await shot(guest, tally);
    await guest.click(at.x, at.y);
    return { again, at, before, reason: null };
  });
  seg.b = { ms: b.ms, reads: b.reads };
  const { again, at, before, reason } = b.value;
  rec.reason = reason;
  let after = null;
  if (at !== null) {
    const cw = await segment(tally, async () => {
      await sleep(SETTLE_MS);
      return shot(guest, tally);
    });
    seg.c = { ms: cw.ms, reads: cw.reads };
    after = cw.value;
  }

  const d = await segment(tally, async () => {
    const tableAfter = listed(await windowTable(guest));
    const st = await stateNow(guest);
    const left = st.stopped ? null : await closeNew(guest, again.base);
    return { tableAfter, st, left };
  });
  seg.d = { ms: d.ms, reads: d.reads };
  const dropRect = again.drop?.rect ?? null;
  return {
    rec: {
      ...rec, pressed: at !== null, y: at?.y ?? null, centre: at, dropRect, seg, ...sums(seg),
      changedInDrop: at !== null && dropRect !== null ? changedCount(before, after, dropRect) : null,
      changedPicture: at !== null ? changedCount(before, after, { x: 0, y: 0, w: after.w, h: after.h }) : null,
      opened: fresh(shownBefore, d.value.tableAfter).map(describe),
      dropStill: at !== null ? d.value.tableAfter.some((w) => w.lid === again.drop.lid) : null,
      ...d.value.st, closed: closedOf(d.value.left),
    },
    base: again.base,
  };
}

const tableRow = (r, of) => {
  const cell = (k) => (r.seg[k] ? String(r.seg[k].ms) : '-');
  const reads = ['a', 'b', 'c', 'd'].map((k) => (r.seg[k] ? String(r.seg[k].reads) : '-')).join('/');
  const status = r.pressed ? `押下（drop-down の変化: 中 ${r.changedInDrop} / 画面 ${r.changedPicture} px）` : `未押下: ${r.reason}`;
  return `| ${r.where} ${r.band + 1}/${of} | ${r.y ?? '-'} | ${cell('a')} | ${cell('b')} | ${cell('c')} | ${cell('d')} | ${r.totalMs} | ${reads} (計 ${r.reads}) | ${r.engine ?? '-'} | ${status} |`;
};

export default defineScenario({
  id: ID,
  covers: [],
  displays: ['4k-dpr1'],
  needsMs: 600000,
  async run({ guest }) {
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
      const st = await stateNow(guest);
      notes.push(`ok false: the drop-down did not open from the block's centre ${c.x},${c.y} (engine ${st.engine}), so no point is pressed`);
      return { ok: false, engineState: st.engine, notes, results };
    }
    const measuredLeft = await closeNew(guest, measured.base);
    const rect = measured.drop.rect;
    const bands = Math.ceil(rect.h / BAND_PX);
    notes.push(`drop-down lid ${measured.drop.lid} at ${rect.x},${rect.y} ${rect.w}x${rect.h}: ${bands} bands of ${BAND_PX} px; the points are the first, the middle and the last band (closed ${closedOf(measuredLeft)})`);

    const roll = await noteRoll(guest);
    if (roll === null) {
      notes.push('ok false: the Piano roll is not shown, so no note is added and no point is pressed');
      return { ok: false, engineState: await engineOf(guest), notes, results };
    }
    const gridBase = await gridPicture(guest, roll, { n: 0 });

    const all = [[0, 'first'], [Math.floor((bands - 1) / 2), 'middle'], [bands - 1, 'last']];
    const picks = all.filter(([band], i) => all.findIndex(([b]) => b === band) === i);
    if (picks.length < all.length) notes.push(`${all.length - picks.length} of the 3 points share a band with another point (a drop-down of ${bands} band(s)) and are not run twice`);
    let prevBase = measured.base;
    let stopped = false;
    for (const [band, where] of picks) {
      const out = await cyclePoint(guest, { c, gridBase, prevBase, band, where });
      prevBase = out.base;
      results.push(out.rec);
      if (out.rec.stopped) {
        stopped = true;
        break;
      }
    }
    if (!stopped) {
      const restored = await restoreGrid(guest, roll, gridBase, { n: 0 });
      await closeRoll(guest);
      notes.push(`after the last point: the grid ${restored ? 'is back to the picture before any note' : 'is not back to the picture before any note'}; the Piano roll closed`);
    }

    const engineState = await engineOf(guest);
    const pressed = results.filter((r) => r.pressed);
    notes.push('| 点 | y | a ms | b ms | c ms | d ms | 合計 ms | picture 回数 a/b/c/d（計） | エンジン | 押下 |');
    notes.push('|---|---|---|---|---|---|---|---|---|---|');
    for (const r of results) notes.push(tableRow(r, bands));
    for (const r of results) if (r.pressed) notes.push(`${r.where}: new windows ${r.opened.join('; ') || 'none'}; drop-down still shown ${r.dropStill}; closed ${r.closed}`);
    if (stopped) notes.push(`the engine is ${results.at(-1).engine} after the ${results.at(-1).where} point: the points after it are not run`);
    if (pressed.length > 0) {
      const mean = Math.round(pressed.reduce((s, r) => s + r.totalMs, 0) / pressed.length);
      const estimate = mean * bands;
      const verdict = estimate <= JUDGE_LIMIT_MS ? `within the judge's limit of ${JUDGE_LIMIT_MS} ms` : `over the judge's limit of ${JUDGE_LIMIT_MS} ms by ${estimate - JUDGE_LIMIT_MS} ms`;
      notes.push(`estimate: the mean of ${pressed.length} pressed point(s) is ${mean} ms per cycle; ${bands} bands x ${mean} ms = ${estimate} ms, ${verdict}`);
    } else {
      notes.push('estimate: none (no point pressed)');
    }
    const ok = pressed.length > 0;
    notes.push(ok
      ? `ok: the drop-down opened and ${pressed.length} point(s) of ${results.length} recorded were pressed`
      : `ok false: the drop-down opened, but no point was pressed (${results.length} recorded)`);
    return { ok, engineState, notes, results };
  },
});
