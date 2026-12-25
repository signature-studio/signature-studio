// topbar/command-save-as-probe (Issue #3271): the top bar part that shows "Save as", found by the strings that appear while the pointer rests on it (a diff of the guest's
// memory text), not by the count of places that hold the word (Save as is always in the memory, 31-32 places, so a count cannot see a new hint).
// 1. Calibration: the pointer rests on the Song Position part (panel #9); its hint "Song position" must add a string to the memory. Recorded, not judged.
// 2. Listing: the blocks of the upper row (y 0-41) and the lower row (y 41-82), read from the picture (rowBlocks of _view-button.mjs). No name is read from the picture (no OCR).
// 3. Diff: the strings near the places of "Save as" are read at rest and while the pointer rests on the block (up to TRIES rests). A string is added when its place and run
//    were not there at rest. A block that adds a run containing "Save as" is a candidate; its rectangle is recorded (guest px, x and y at the top left, w and h).
//    A run that is added next to a place that was already there is not "Save as" (a number beside it is not evidence): only a run that contains the word counts.
// 4. Press: the centre of the first candidate is left-clicked once. The page's OPFS Save dialog (L-083: not an engine window, read from window.__app.fileDlg) is polled for up to
//    15 s after the press, as file/save-shows-opfs-window does. Then the windows that open (class, title, rectangle), the changed pixels and the files the engine saved are recorded.
//    The dialog is closed by its Cancel (#fx-cancel-dialog) first, then the windows by closeNew, and the dialog is read again after that.
// An engine stop ends the probe at the read or check where it is seen: a read that fails after the stop throws Stop, and the record keeps what was measured before it
// (the calibration, the blocks, the press's reads). ok means the measurement is complete (no engine stop before its end). A recorded stop is therefore not a pass (ok false):
// the Issue passes the probe when the measurement completes, and the runner fails a stop too (no expectStop is declared). An effect is not a pass or a fail. It covers no feature and has no expectFail.
import { defineScenario } from '../../lib/scenario.mjs';
import { sleep, isEngineStopped, clickElement } from '../../lib/flow.mjs';
import { closeNew, openLids, picture, windowTable } from '../../lib/common.mjs';
import { absoluteRect } from '../../lib/dump.mjs';
import { changedCount } from '../../lib/picture.mjs';
import { diffSavedFiles, dialogState, savedFiles } from '../../lib/file.mjs';
import { valuePanel } from './_value-menu.mjs';
import { rowBlocks } from './_view-button.mjs';

const ID = 'topbar/command-save-as-probe';
const PART = 'tquickedittoolbarpanel-9';
const CALIBRATION = 'Song position';
const TARGET = 'Save as';
const WORDS = [TARGET];
const BANDS = [['upper', 0, 41], ['lower', 41, 82]];
const RADIUS = 64;
const MIN_RUN = 3;
const TRIES = 2;
const HOVER_MS = 400;
const SHOW_MS = 1200;
const REST_MS = 1600;
const SETTLE_MS = 1200;
const DIALOG_MS = 15000;
const DIALOG_STEP_MS = 300;
const LEAVE = [0.25, 0.5, 0.75, 1];
const SEP = String.fromCharCode(1);

/** the engine stopped during `what` (a read or a check): the probe ends there, and its record keeps what was measured before */
class Stop extends Error {
  constructor(what) {
    super(`the engine stopped during ${what}`);
    this.what = what;
  }
}

/** a read of the engine or the page: a failure after the engine has stopped is a Stop; any other failure is thrown as it is */
async function read(guest, what, fn) {
  try {
    return await fn();
  } catch (e) {
    if (isEngineStopped(await guest.state().catch(() => null))) throw new Stop(what);
    throw e;
  }
}

/** a check after a step: the engine has stopped (its state is error or exited) */
async function alive(guest, what) {
  if (isEngineStopped(await guest.state())) throw new Stop(what);
}

/** the strings near the places of each word: one call per word (guestText stops at the first word whose text has 3 lines, so one call does not read them all) */
async function strings(guest, words) {
  const keys = new Map();
  const places = {};
  for (const w of words) {
    const t = await read(guest, `the text read of ${JSON.stringify(w)}`, () => guest.ev(`window.__app.guestText(${JSON.stringify([w])}, ${RADIUS}, ${MIN_RUN})`));
    const near = t.near ?? [];
    places[w] = near.length;
    for (const n of near) for (const run of n.runs) keys.set([w, n.enc, n.offset, run].join(SEP), { word: w, enc: n.enc, offset: n.offset, run });
  }
  return { keys, places };
}

/** the strings of `after` that `before` does not hold (a word, an encoding, a place and a run) */
const addedIn = (before, after) => [...after.keys].filter(([k]) => !before.keys.has(k)).map(([, v]) => v);
const nudge = (p, d) => ({ x: p.x + 2 < d.gw ? p.x + 2 : p.x - 2, y: p.y + 1 < d.gh ? p.y + 1 : p.y - 1 });

/** the pointer rests on a point: a move on it, a small move, a wait (the steps of topbar/hint-calibrated-probe) */
async function restOn(guest, at, d) {
  const small = nudge(at, d);
  await guest.move(await guest.pointAt(at.x, at.y));
  await sleep(HOVER_MS);
  await guest.move(await guest.pointAt(small.x, small.y));
  await sleep(SHOW_MS);
}

/** the pointer leaves a part in steps, as a hand does: the engine clears the hint on the move after the one that leaves the part */
async function leave(guest, from, to) {
  for (const f of LEAVE) await guest.move(await guest.pointAt(Math.round(from.x + (to.x - from.x) * f), Math.round(from.y + (to.y - from.y) * f)));
}

/** the windows the table shows (the top-level ones and the visible children) with their class, title (or text) and rectangle (guest px) */
const listed = (t) => [
  ...t.top.map((w) => ({ lid: w.lid, cls: w.cls, title: w.title ?? '', rect: { x: w.x, y: w.y, w: w.w, h: w.h } })),
  ...t.children.filter((c) => c.vis).map((c) => ({ lid: c.lid, cls: c.cls, title: c.text ?? '', rect: absoluteRect(t, c.lid) })),
];

/** the page's Save dialog: open, and the id of the newest entry of its history (the history is capped at 50 entries, so its length cannot count the dialogs) */
const dialogSeen = async (guest) => ({
  ...(await dialogState(guest)),
  last: await guest.ev('(() => { const h = window.__app && window.__app.fileDlg ? window.__app.fileDlg.history : []; return h.length ? h[h.length - 1].id : null; })()'),
});

/** the Save dialog is gone within 3 s (its Cancel closes it at once) */
async function dialogGone(guest) {
  for (let i = 0; i < 15; i++) {
    if (!(await dialogState(guest)).open) return true;
    await sleep(200);
  }
  return false;
}

/** a new dialog since `before` (none was open before the press): it is open, or its history got an entry (it opened and closed again before the read) */
const newDialog = (before, now) => !before.open && (now.open || now.last !== before.last);

/** the page's Save dialog after a press: polled in 300 ms steps for up to 15 s, ending at the first new dialog or an engine stop; `waitedMs` is the time the poll took */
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

/** the press of the candidate: its centre is left-clicked once, and what the press opened, changed and saved is read after it. A stop after the click keeps the reads before it */
async function press(guest, target, rec) {
  rec.step = `the press at block #${target.block}`;
  const base = await read(guest, 'the window list before the press', () => openLids(guest));
  const tBefore = await read(guest, 'the window table before the press', () => windowTable(guest));
  const picBefore = await read(guest, 'the picture before the press', () => picture(guest));
  const savedBefore = await read(guest, 'the saved files before the press', () => savedFiles(guest));
  const dlgBefore = await read(guest, 'the OPFS dialog before the press', () => dialogSeen(guest));
  const click = { probe: ID, part: 'press', block: target.block, rect: target.rect, centre: target.centre, stopped: null };
  rec.click = click;
  await guest.click(target.centre.x, target.centre.y);
  await sleep(SETTLE_MS);
  try {
    const dlgAfter = await read(guest, 'the OPFS dialog after the press', () => dialogAfterPress(guest, dlgBefore));
    const tAfter = await read(guest, 'the window table after the press', () => windowTable(guest));
    const picAfter = await read(guest, 'the picture after the press', () => picture(guest));
    const savedAfter = await read(guest, 'the saved files after the press', () => savedFiles(guest));
    const seen = new Set(listed(tBefore).map((w) => w.lid));
    const opened = listed(tAfter).filter((w) => !seen.has(w.lid));
    const saved = diffSavedFiles(savedBefore, savedAfter);
    const dialogOpened = newDialog(dlgBefore, dlgAfter);
    const full = { x: 0, y: 0, w: picAfter.w, h: picAfter.h };
    const kinds = [opened.length > 0 && 'window', dialogOpened && 'OPFS Save dialog', saved.length > 0 && 'save result'].filter(Boolean);
    Object.assign(click, {
      opened: opened.map((w) => ({ cls: w.cls, title: w.title, rect: w.rect })),
      dialog: { openedBefore: dlgBefore.open, opened: dialogOpened, shown: dlgAfter.open, waitedMs: dlgAfter.waitedMs, closed: 'none open', openAfterClose: null },
      changedPixels: changedCount(picBefore, picAfter, full),
      changedInBlock: changedCount(picBefore, picAfter, { x: target.rect.x, y: target.rect.y, w: target.rect.w, h: target.rect.h }),
      saved: { before: savedBefore.length, after: savedAfter.length, new: saved.map((f) => f.name) },
      effect: kinds.length ? kinds.join(' and ') : 'none',
    });
    await alive(guest, 'the reads after the press');
    if (dlgAfter.open) click.dialog.closed = (await read(guest, 'the Cancel of the OPFS dialog', () => clickElement(guest, '#fx-cancel-dialog'))) && (await dialogGone(guest)) ? 'yes' : 'still open';
    const left = await read(guest, 'the window close', () => closeNew(guest, base));
    click.dialog.openAfterClose = (await dialogState(guest)).open;
    click.closed = `windows ${left.length === 0 ? 'yes' : `${left.length} still open`}; OPFS dialog ${click.dialog.closed}; OPFS dialog open after closing the windows ${click.dialog.openAfterClose}`;
  } catch (e) {
    if (!(e instanceof Stop)) throw e;
    rec.stop = { step: rec.step, what: e.what };
    click.stopped = e.what;
  }
  click.engine = (await guest.state())?.state ?? null;
}

/** the calibration, the blocks (each rests the pointer on its centre and reads the strings), and the press of the first candidate; the measurements are kept in `rec` as they are made */
async function sweep(guest, d, away, rec) {
  rec.step = 'the calibration';
  const panel = await read(guest, 'the window table (calibration)', () => valuePanel(guest, PART));
  if (!panel?.rect) {
    rec.noPanel = true;
    return;
  }
  const rect = panel.rect;
  const calAt = { x: Math.floor(rect.x + rect.w / 2), y: Math.floor(rect.y + rect.h / 2) };
  await guest.move(await guest.pointAt(away.x, away.y));
  await sleep(REST_MS);
  const calBefore = await strings(guest, [CALIBRATION]);
  await restOn(guest, calAt, d);
  const calAfter = await strings(guest, [CALIBRATION]);
  const calAdded = addedIn(calBefore, calAfter);
  await leave(guest, calAt, away);
  await sleep(REST_MS);
  rec.calibration = {
    probe: ID, part: 'calibration', hint: CALIBRATION, lid: panel.hit?.lid ?? null, rect, centre: calAt,
    places: { before: calBefore.places[CALIBRATION], after: calAfter.places[CALIBRATION] },
    added: calAdded.length, addedRuns: calAdded.slice(0, 3).map((x) => x.run.slice(0, 120)),
  };

  rec.step = 'the picture';
  rec.pic = await read(guest, 'the picture', () => picture(guest));
  const blocks = BANDS.flatMap((band) => rowBlocks(rec.pic, band).blocks.map((b) => ({ ...b, cx: Math.floor((b.x0 + b.x1) / 2), cy: Math.floor((b.y0 + b.y1) / 2) })));
  rec.blocks = blocks;
  for (const [i, b] of blocks.entries()) {
    rec.step = `block #${i + 1}`;
    const at = { x: b.cx, y: b.cy };
    const before = await strings(guest, WORDS);
    let after = before, added = [], tries = 0;
    while (tries < TRIES && added.length === 0) {
      await restOn(guest, at, d);
      tries++;
      after = await strings(guest, WORDS);
      added = addedIn(before, after);
    }
    const removed = addedIn(after, before);
    const appeared = added.filter((x) => x.word === TARGET && x.run.includes(TARGET));
    rec.measured.push({
      probe: ID, block: i + 1, band: b.band, rect: { x: b.x0, y: b.y0, w: b.x1 - b.x0, h: b.y1 - b.y0 }, centre: at, tries,
      added: added.length, removed: removed.length,
      saveAsPlaces: { before: before.places[TARGET], after: after.places[TARGET] },
      saveAsRuns: appeared.slice(0, 3).map((x) => ({ enc: x.enc, offset: x.offset, run: x.run.slice(0, 120) })),
    });
    await leave(guest, at, away);
    await sleep(REST_MS);
    await alive(guest, 'the check after the rest');
  }

  const target = rec.measured.find((r) => r.saveAsRuns.length > 0);
  if (target) await press(guest, target, rec);
}

export default defineScenario({
  id: ID,
  covers: [],
  displays: ['4k-dpr1'],
  needsMs: 600000,
  async run({ guest }) {
    const d = await guest.desk();
    const away = { x: Math.floor(d.gw * 0.5), y: Math.floor(d.gh * 0.92) };
    const rec = { step: 'the start', stop: null, noPanel: false, calibration: null, pic: null, blocks: [], measured: [], click: null };
    try {
      await sweep(guest, d, away, rec);
    } catch (e) {
      if (!(e instanceof Stop)) throw e;
      rec.stop = { step: rec.step, what: e.what };
    }
    const results = [rec.calibration, ...rec.measured, rec.click].filter(Boolean);
    const engineState = (await guest.state())?.state ?? null;
    const cands = rec.measured.filter((r) => r.saveAsRuns.length > 0);
    const target = cands[0] ?? null;
    const click = rec.click;
    const cal = rec.calibration;
    const pic = rec.pic;
    const notes = [
      cal
        ? `calibration: the hint ${JSON.stringify(CALIBRATION)} added ${cal.added} strings at the Song Position panel #9 (places ${cal.places.before} -> ${cal.places.after})`
        : `calibration: not measured (${rec.noPanel ? 'no Song Position panel #9 rectangle in the window table' : `the engine stopped in ${rec.stop?.step}`})`,
      pic
        ? `picture ${pic.w}x${pic.h}; blocks ${rec.blocks.length} (${BANDS.map(([band]) => `${band} ${rec.blocks.filter((b) => b.band === band).length}`).join(', ')}); measured ${rec.measured.length}`
        : 'picture: not read',
      `${TARGET}: a run holding it was added in ${cands.length} blocks${cands.length ? ` (${cands.map((r) => `#${r.block}`).join(', ')})` : ''}; strings added in all blocks ${rec.measured.reduce((n, r) => n + r.added, 0)}`,
      target
        ? `${TARGET}: block #${target.block} at rect ${target.rect.x},${target.rect.y} ${target.rect.w}x${target.rect.h} (centre ${target.centre.x},${target.centre.y}); candidates ${cands.length}`
        : `${TARGET}: no block added a string that holds it`,
      rec.stop
        ? `the engine stopped in ${rec.stop.step} (during ${rec.stop.what}): the probe ends there; the record keeps what was measured before it`
        : rec.noPanel ? 'no sweep (no calibration panel)' : 'the sweep reached the last block',
      click === null
        ? (rec.stop ? `press: not done (the engine stopped in ${rec.stop.step})` : 'press: not done (no candidate)')
        : click.effect === undefined
          ? `press at ${click.centre.x},${click.centre.y} (block #${click.block}): the reads after the press stopped (${click.stopped})`
          : `press at ${click.centre.x},${click.centre.y} (block #${click.block}): new windows ${click.opened.map((w) => `${w.cls} "${w.title}" ${w.rect ? `${w.rect.x},${w.rect.y} ${w.rect.w}x${w.rect.h}` : 'no rect'}`).join('; ') || 'none'}; OPFS Save dialog opened ${click.dialog.opened} (shown ${click.dialog.shown} after ${click.dialog.waitedMs} ms of polling); changed pixels in the picture ${click.changedPixels} (in the block ${click.changedInBlock}); saved ${click.saved.before} -> ${click.saved.after} (new ${click.saved.new.join(', ') || 'none'}); effect ${click.effect}; engine ${click.engine}; closed ${click.closed ?? 'not done (the engine stopped)'}`,
    ];
    const complete = rec.stop === null && !rec.noPanel;
    notes.push(complete
      ? 'ok: the measurement is complete (no engine stop)'
      : rec.noPanel
        ? 'ok false: no calibration panel, so no measurement was made'
        : 'ok false: the engine stopped during the measurement; the record ends at the stop (a stop is not a pass: the measurement is not complete)');
    return { ok: complete, engineState, notes, results };
  },
});
