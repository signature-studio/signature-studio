// windows/piano-note-redo-route: after a note delete in the same page, Ctrl+Z (a note is added, then taken back) and Edit > #1 are run in two sections, marked in the engine's log.
// The engine's window-API trace (wndproc: lines, trace on) of each section is noted: its count, the WM_COMMAND lines (wp, in the order they came), the messages (the top ones)
// and the input-state lines. Only that both sections run to the end and that the engine is idle at the end are judged; the messages and the redo's result are observed.
import { defineScenario } from '../../lib/scenario.mjs';
import { childTexts, done, PLAYLIST, pianoNoteDelete, selectChannel } from '../../lib/windows.mjs';
import { ensureChannelRack, ensurePianoRoll, findWin, isPianoRoll, logMark, shiftKey, stateOf, traceOn, waitFor } from '../../lib/input.mjs';
import { logSince } from '../../lib/file.mjs';
import { openMenu, windowTable } from '../../lib/common.mjs';
import { place } from '../../lib/layout.mjs';
import { sleep } from '../../lib/flow.mjs';

// the note's place in the grid (fractions of the Piano roll), the same as windows/piano-note-redo's; the pencil's key
const ADD_AT = [0.4, 0.55];
const PENCIL = ['KeyP', 'p', 80];
const TOP_MSGS = 5;
const ENGINE_LOG_LIMIT = 50000;
// `wndproc: <in|out|def> <api> <window> lid= cls= style= ex= parent= <message> wp= lp=`: the phase, the message and wp
const WNDPROC = /wndproc: (\S+) \S+ \S+ lid=\d+ cls="[^"]*" style=\S+ ex=\S+ parent=\S+ (\S+) wp=(\S+)/;

/** the lines of one section: its wndproc lines, the WM_COMMAND lines (phase and wp, in order), the messages (the top ones) and the input-state lines */
function traceOf(lines) {
  const procs = lines.filter((l) => /wndproc: /.test(l));
  const counts = new Map();
  const commands = [];
  for (const l of procs) {
    const m = WNDPROC.exec(l);
    const msg = m ? m[2] : 'unparsed';
    counts.set(msg, (counts.get(msg) ?? 0) + 1);
    if (m && msg === 'WM_COMMAND') commands.push(`${m[1]} wp=${m[3]}`);
  }
  const top = [...counts].sort((a, b) => b[1] - a[1]).slice(0, TOP_MSGS).map(([k, v]) => `${k} ${v}`);
  return { wndproc: procs.length, commands, top, inputState: lines.filter((l) => /input-state: /.test(l)).length };
}

function describeTrace(t) {
  const cmd = t.commands.length > 0 ? `${t.commands.length} line(s): ${t.commands.join(', ')}` : 'none (no WM_COMMAND line in this section)';
  return `wndproc lines ${t.wndproc}; WM_COMMAND ${cmd}; messages (top ${TOP_MSGS}): ${t.top.join(', ') || 'none'}; input-state lines ${t.inputState}`;
}

/** the steps of a section: null when they ran to the end, the message of the error when they did not */
async function attempt(steps) {
  try {
    await steps();
    return null;
  } catch (e) {
    return String(e?.message ?? e).slice(0, 200);
  }
}

/** the engine is idle again (asked every 150 ms, 4 s at most): the section's messages are in the log */
const idle = (guest) => waitFor(async () => ((await stateOf(guest)) === 'engine-idle' ? true : null), 4000);

/** the Piano roll shown (F7 for channel 1 when it is not): its rectangle */
async function rollRect(guest) {
  const shown = findWin(await windowTable(guest), isPianoRoll);
  if (shown?.rect) return shown.rect;
  await ensureChannelRack(guest);
  await selectChannel(guest, 0);
  const w = await ensurePianoRoll(guest);
  if (!w?.rect) throw new Error('the Piano roll (TEventEditForm, "Piano roll") is not shown after F7');
  return w.rect;
}

/** Escape closes the Piano roll (3 presses at most); each one is waited for */
async function closeRoll(guest) {
  const open = async () => (await childTexts(guest, PLAYLIST, 'Piano roll')).length > 0;
  for (let i = 0; i < 3 && (await open()); i++) {
    await guest.focusDesktop();
    await guest.escape();
    for (let t = 0; t < 15 && (await open()); t++) await sleep(200);
  }
}

/** the pencil's key, pressed with the desk focused and Shift held (the key of typing to the piano is not taken) */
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

/** the pointer rests outside the grid (near the bottom of the Piano roll) */
async function rest(guest, r) {
  const p = place(r, 0.02, 0.97);
  await guest.move(await guest.pointAt(p.x, p.y));
}

/** section 1: the pencil adds a note at ADD_AT, then Ctrl+Z takes it back */
async function addAndUndo(guest, r) {
  await pencil(guest);
  const p = place(r, ADD_AT[0], ADD_AT[1]);
  await guest.click(p.x, p.y);
  await sleep(700);
  await rest(guest, r);
  await guest.ctrl('KeyZ', 'z', 90);
  await sleep(800);
}

/** section 2: Edit > #1 (menus/item/edit-1, the redo): the Edit drop-down, Down to its second item, Enter */
async function editRedo(guest) {
  await guest.focusDesktop();
  await openMenu(guest, 'Edit');
  await guest.key('ArrowDown', 'ArrowDown', 0x28);
  await sleep(150);
  await guest.key('Enter', 'Enter', 0x0d);
  await sleep(800);
}

export default defineScenario({
  id: 'windows/piano-note-redo-route',
  covers: [],
  displays: ['4k-dpr1', '4k-random', '4k-dpr2'],
  async run({ guest }) {
    const del = await pianoNoteDelete(guest);
    const notes = [`setup: piano-note-delete ${del.ok ? 'ok' : 'not ok'} (observed, not judged)`];
    const results = {};
    let ran = false;
    const r = await rollRect(guest);
    try {
      await traceOn(guest);
      await sleep(300);
      const m0 = await logMark(guest);
      const undoErr = await attempt(async () => {
        await addAndUndo(guest, r);
        await idle(guest);
      });
      const m1 = await logMark(guest);
      const undo = traceOf((await logSince(guest, m0)).slice(0, m1 - m0));
      const redoErr = await attempt(async () => {
        await editRedo(guest);
        await idle(guest);
      });
      const end = await logMark(guest);
      const redo = traceOf((await logSince(guest, m1)).slice(0, end - m1));
      notes.push(`add a note and Ctrl+Z: ${undoErr ? `stopped: ${undoErr}` : 'ran to the end'}; ${describeTrace(undo)}`);
      notes.push(`Edit > #1: ${redoErr ? `stopped: ${redoErr}` : 'ran to the end'}; ${describeTrace(redo)}`);
      if (end >= ENGINE_LOG_LIMIT) notes.push(`the engine log reached its ${ENGINE_LOG_LIMIT}-line limit; these trace counts may be incomplete`);
      results.undo = { ran: undoErr === null, ...undo };
      results.redo = { ran: redoErr === null, ...redo };
      ran = undoErr === null && redoErr === null;
    } catch (e) {
      notes.push(`route trace: ${String(e?.message ?? e).slice(0, 200)}`);
    } finally {
      try {
        await guest.ev('window.__app.windowApiTrace(false)');
      } finally {
        await closeRoll(guest);
      }
    }
    const engineState = await stateOf(guest);
    return { ...done(ran && engineState === 'engine-idle', results, notes), engineState };
  },
});
