// (e) control-creator-opens (Issue #1853): the Tools menu's item #6 starts the Control Creator and its window opens; the window closes (by Escape, or by its own
// close button in the caption bar); the same item opens it again; and the engine stays engine-idle for 10 s after. The Control Creator is ControlCreator.exe
// (System\Tools\Control Creator\ in the installer), a program of its own: ShellExecuteW of its path starts it as a thread of the engine (#1499, S-ia2-program-start).
// The item is chosen by menuPath (the Tools label, then Down x 6 and Enter, as menus.tsv's Tools > #6).
import { menuPath } from '../../lib/common.mjs';
import { closeWelcome, dismissProblems, noThanks, sleep, WELCOME, waitProjectOpen, waitStable } from '../../lib/flow.mjs';
import { parseDetail } from './plugin-manager-opens.mjs';

const TOOLS_ITEM = ['Tools', '#6'];
const IDLE_MS = 10000;
const CONTROL_CREATOR_FILE = /ControlCreator\.exe/;
const CONTROL_CREATOR_WINDOW = /control creator/i;
const DETAIL = '(async () => (await window.__app.deskDumpBase64(false)).windows)()';

function absolutePosition(list, win) {
  let x = win.x, y = win.y, cur = win;
  while (cur.child && cur.parent !== null) {
    const up = list.find((w) => w.lid === cur.parent);
    if (!up) break;
    x += up.x; y += up.y;
    cur = up;
  }
  return { x, y };
}

/** the windows as the table has them now: a "ask again" answer (the picture is being shown) is asked again for up to 60 s */
async function detail(guest) {
  const t0 = Date.now();
  for (;;) {
    try {
      return parseDetail(await guest.ev(DETAIL));
    } catch (e) {
      if (!/ask again/.test(String(e?.message ?? e)) || Date.now() - t0 >= 60000) throw e;
      await sleep(100);
    }
  }
}

/** Tools > #6, then the engine's new lines and new top-level windows; the lines name the program when the engine starts it (read for up to 10 s: the engine's lines reach the page in batches, and the start can come later under load) */
async function chooseToolsItem(guest) {
  const from = await guest.ev('window.__app.engineLog().length');
  const before = new Set((await detail(guest)).map((w) => w.lid));
  await menuPath(guest, TOOLS_ITEM);
  let named = [];
  for (let t = 0; t < 20 && named.length === 0; t++) {
    await sleep(500);
    const lines = await guest.ev(`window.__app.engineLog().slice(${from})`);
    named = lines.filter((l) => CONTROL_CREATOR_FILE.test(l));
  }
  const fresh = (await detail(guest)).filter((w) => !before.has(w.lid) && !w.child);
  return { named, fresh };
}

/** the Control Creator's top-level window: found by its caption (TMainForm "Control Creator") within 10 s */
async function controlCreatorWindow(guest, fresh = []) {
  let w = fresh.find((x) => CONTROL_CREATOR_WINDOW.test(x.cls) || CONTROL_CREATOR_WINDOW.test(x.text)) ?? null;
  for (let t = 0; t < 20 && !w; t++) {
    await sleep(500);
    w = (await detail(guest)).find((x) => !x.child && (CONTROL_CREATOR_WINDOW.test(x.cls) || CONTROL_CREATOR_WINDOW.test(x.text))) ?? null;
  }
  return w;
}

/** the window is gone from the table within 10 s */
async function gone(guest, lid) {
  const t0 = Date.now();
  for (;;) {
    if (!(await detail(guest)).some((x) => x.lid === lid)) return true;
    if (Date.now() - t0 >= 10000) return false;
    await sleep(200);
  }
}

/** closes the window: Escape first; if it stays, its caption bar's close button (the right end of the caption, as the Event editor's, windows.mjs eventClose) */
async function closeWindow(guest, w, notes) {
  await guest.focusDesktop();
  await guest.escape();
  if (await gone(guest, w.lid)) { notes.push('the Control Creator window closed by Escape'); return true; }
  const all = await detail(guest);
  const cap = all.find((x) => x.child && x.parent === w.lid && x.cls === 'TNewCaption' && x.vis && x.w > 10 && x.h > 6) ?? null;
  if (!cap) { notes.push('the Control Creator window did not close by Escape and has no caption bar'); return false; }
  const at = absolutePosition(all, cap);
  await guest.click(at.x + cap.w * 0.98, at.y + cap.h * 0.5);
  const closed = await gone(guest, w.lid);
  notes.push(`the Control Creator window closed by its caption close button: ${closed}`);
  return closed;
}

export default {
  name: 'control-creator-opens',
  expectFail: null,
  async run({ guest, log }) {
    const notes = [];
    const first = await waitStable(guest, 180000);
    notes.push(`first state ${first.state} after ${first.waitedMs} ms`);
    if (first.state !== 'engine-idle') return { ok: false, engineState: first.state, notes };
    if (await guest.findWindow((w) => w.cls === WELCOME)) {
      await noThanks(guest);
      await closeWelcome(guest);
    }
    const end = await waitProjectOpen(guest, first.title, 120000);
    if (!end.opened) return { ok: false, engineState: end.state, notes: [...notes, 'the default project did not open'] };
    await dismissProblems(guest);
    const start = await chooseToolsItem(guest);
    if (start.named.length === 0) return { ok: false, engineState: (await guest.state())?.state ?? null, notes: [...notes, 'Tools > #6 did not start ControlCreator.exe'] };
    log(`Tools > #6 starts the Control Creator: ${start.named[0]}`);
    notes.push(`Tools > #6: ${start.named[0]}`);
    const opened = await controlCreatorWindow(guest, start.fresh);
    notes.push(opened ? `the Control Creator window: ${opened.cls} "${opened.text}"` : 'no Control Creator window in the window table 10 s after the item');
    if (!opened) return { ok: false, engineState: (await guest.state())?.state ?? null, notes };
    const closed = await closeWindow(guest, opened, notes);
    const again = closed ? await chooseToolsItem(guest) : null;
    const reopened = again ? await controlCreatorWindow(guest, again.fresh) : null;
    notes.push(reopened ? `opened again: ${reopened.cls} "${reopened.text}"` : 'not opened again after the close');
    const t0 = Date.now();
    let idle = true, last = null;
    while (Date.now() - t0 < IDLE_MS) {
      last = await guest.state().catch(() => null);
      if (!last || last.state !== 'engine-idle') { idle = false; break; }
      await sleep(500);
    }
    notes.push(`engine ${last?.state ?? 'unreadable'} for ${Math.min(IDLE_MS, Date.now() - t0)} ms after the item`);
    return { ok: closed && !!reopened && idle, engineState: last?.state ?? null, notes };
  },
};
