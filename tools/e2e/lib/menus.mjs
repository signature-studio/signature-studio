// The menus' scenarios (Issue #1489): what a menu item does, read from the window table (the new windows, the submenus still open, the windows that changed) and the page's title.
// The pixels are not the judge: a picture change is only written to the notes. The items are chosen by their place in the drop-down (`#n`), with real keys and mouse clicks (lib/common.mjs).
// A scenario starts with ensureEngine: when the engine has stopped (exited or error), the page is loaded again, so that one item's stop does not fail the next scenarios of the shard.
import { clickElement, sleep, waitStable } from './flow.mjs';
import { clearMissingPlugins } from './file.mjs';
import { windowTable, newWindows, menuPath, openMenu, menuBarRect, pixelHashRegion, readMenuRows, startProject, guestText, waitGone, POPUP, MENU_BAR } from './common.mjs';
import { absoluteRect, rootOf, subtree } from './dump.mjs';

const ESC = { code: 'Escape', key: 'Escape', vk: 27 };
// Issue #1550: the wait after the first answer key (a window that closes at once is seen here), and the wait for the window to go (the Plugin list closes 1.7 to 5 s after its key)
const FIRST_WAIT_MS = 1500;
const ANSWER_WAIT_MS = 10000;
// the page's engine log keeps the last 50000 lines (app/src/ui/panels.ts EngineLogView): past that its length stops growing, so a mark is no offset into it
const LOG_KEEP = 50000;
// the paints (a drop-down repaints many times while a window waits) and the focus reads are left out of the trace: they fill its last lines
const TRACE_NOISE = /(window-api: (IsWindowVisible|IsWindowEnabled|GetCursorPos|WindowFromPoint|GetPropW|IsWindow|GetWindowRect|GetClientRect|GetFocus|GetActiveWindow|GetSystemMetrics|GetWindowLongPtrW)\b|wndproc: \w+ (DispatchMessageW|CallWindowProcW|BeginPaint|EndPaint) )/;

/**
 * the windows new since `base` are closed by Escape, as common.mjs's closeNew does (the focus on the desktop first); the ones still open are returned.
 * A window that Escape does not close (a dialog that stays) costs `rounds` x `ms` here, not 8 x 5 s as in closeNew, so a scenario with one stays in its budget.
 */
async function closeNewWindows(guest, base, { rounds = 3, ms = 1500 } = {}) {
  let cur = await newWindows(guest, base);
  if (cur.pops.length + cur.others.length === 0) return [];
  await guest.focusDesktop();
  for (let i = 0; i < rounds; i++) {
    const n = cur.pops.length + cur.others.length;
    await guest.escape();
    const t0 = Date.now();
    for (;;) {
      cur = await newWindows(guest, base);
      if (cur.pops.length + cur.others.length < n || Date.now() - t0 >= ms) break;
      await sleep(150);
    }
    if (cur.pops.length + cur.others.length === 0) return [];
  }
  return [...cur.pops, ...cur.others];
}

/**
 * the menus can be used now: the menu bar is in the window table. (A window table read costs about 2 s: the File drop-down is not opened here for each scenario,
 * so that 51 scenarios fit a shard's 35-minute budget; a drop-down the last scenario left is closed by resetProject.)
 */
async function menusUsable(guest) {
  return menuBarRect(await windowTable(guest)) !== null;
}

/**
 * the engine is idle, the menus are usable and no page box waits for a person; otherwise the page is loaded again (and the project started, as common.mjs persist).
 * A stopped engine (exited or error), the Open box that Ctrl+O leaves up, or a bar that a View item hid stop every later choice of the shared page; the new load clears them.
 */
export async function ensureEngine({ guest, page }) {
  const s = await waitStable(guest, 60000);
  const boxUp = await guest.ev("!!document.getElementById('fx-input-files')").catch(() => true);
  const usable = s.state === 'engine-idle' && !boxUp && (await menusUsable(guest).catch(() => false));
  if (usable) return { restarted: false, state: s.state };
  await page.reload({ waitUntil: 'load', timeout: 120000 });
  const st = await startProject(guest);
  return { restarted: true, state: st.state, opened: st.opened };
}

/** the window table, the lids of its top-level windows, the page's title and engine state, and whether the page's Open box is up (it is not a window of the table) */
async function snapshot(guest) {
  const table = await windowTable(guest);
  const st = await guest.state();
  const box = await guest.ev("!!document.getElementById('fx-input-files')").catch(() => false);
  return { table, lids: new Set(table.top.map((w) => w.lid)), title: st?.title ?? null, state: st?.state ?? null, box };
}

/** the windows that the menus do not count as an effect: the drop-downs (TQuickPopupMenuWindow) and the menu bar (TNewMenu) and what is in them */
function sig(table) {
  const m = new Map();
  for (const w of table.top) if (w.cls !== POPUP && w.cls !== MENU_BAR) m.set(w.lid, `${w.cls}|${w.title}|${w.x},${w.y},${w.w},${w.h}`);
  for (const c of table.children) {
    if (c.cls === MENU_BAR) continue;
    const root = rootOf(table, c.lid);
    if (!root || root.cls === POPUP || root.cls === MENU_BAR) continue;
    m.set(c.lid, `${c.cls}|${c.text}|${c.vis ? 1 : 0}|${c.x},${c.y},${c.w},${c.h}`);
  }
  return m;
}

/**
 * the windows that change with no input (a meter, a clock): two snapshots a second apart with no key or click between them. Their changes are not an effect of a choice.
 */
const quietByPage = new WeakMap();
export async function quietWindows(guest) {
  if (quietByPage.has(guest)) return quietByPage.get(guest);
  const a = sig((await snapshot(guest)).table);
  await sleep(1000);
  const b = sig((await snapshot(guest)).table);
  const quiet = new Set([...a.keys()].filter((k) => b.has(k) && a.get(k) !== b.get(k)));
  quietByPage.set(guest, quiet);
  return quiet;
}

/**
 * what changed between two snapshots: `dialogs` (new top-level windows that are not drop-downs), `popups` (new drop-downs still open: a submenu),
 * `changed` (windows that were there and whose class, text, visibility or place changed, except the `quiet` ones), `titleChanged`. hasEffect: any of them.
 */
export function observe(before, after, quiet = new Set()) {
  const baseTop = new Set(before.table.top.map((w) => w.lid));
  const fresh = after.table.top.filter((w) => !baseTop.has(w.lid));
  const popups = fresh.filter((w) => w.cls === POPUP).sort((a, b) => a.lid - b.lid);
  const dialogs = fresh.filter((w) => w.cls !== POPUP && w.cls !== MENU_BAR);
  const sb = sig(before.table), sa = sig(after.table);
  const changed = [...sa.keys()].filter((k) => sb.has(k) && sb.get(k) !== sa.get(k) && !quiet.has(k));
  const titleChanged = before.title !== after.title;
  const box = !before.box && after.box;
  const byLid = new Map([...after.table.top, ...after.table.children].map((w) => [w.lid, w]));
  return {
    dialogs,
    popups,
    changed: changed.map((k) => ({ lid: k, cls: byLid.get(k)?.cls ?? '', text: byLid.get(k)?.title || byLid.get(k)?.text || '' })),
    titleChanged,
    box,
    hasEffect: dialogs.length > 0 || popups.length > 0 || changed.length > 0 || titleChanged || box,
  };
}

const winName = (w) => `${w.cls}${w.title ? `[${w.title}]` : ''}`;

/** the notes of an observation, one line */
export function describe(obs) {
  const parts = [
    `windows: ${obs.dialogs.length ? obs.dialogs.map(winName).join(', ') : 'none'}`,
    `submenus open: ${obs.popups.length}`,
    `changed: ${obs.changed.length ? obs.changed.map((c) => `${c.cls}${c.text ? `[${c.text}]` : ''}`).slice(0, 6).join(', ') : 'none'}`,
    `title: ${obs.titleChanged ? 'changed' : 'same'}`,
    `page box (Open): ${obs.box ? 'up' : 'no'}`,
  ];
  return parts.join('; ');
}

const engineState = async (guest) => (await guest.state())?.state ?? null;

/** the sizes of the drop-downs that are open (a submenu is one more than its parent); null when none. The items are not counted here (each count is a Down press per item, with a whole picture read each time) */
const popSizes = (pops) => (pops.length ? pops.map((p) => `${p.w}x${p.h}`) : null);

/** a scenario's result with one more note (the display the set runs it on, for example) */
export function withNote(r, note) {
  return { ...r, notes: [...(r.notes ?? []), note] };
}

/** the E0 list's item count of a label (the rows `menus/item/<label>-<n>`), for the notes */
function e0Count(label) {
  const slug = label.toLowerCase();
  return readMenuRows().filter((r) => new RegExp(`^menus/item/${slug}-\\d+$`).test(r.id)).length;
}

/**
 * chooses a menu item by its path (menuPath: the keys Down and Enter, as a person does). ok: the choice shows an effect (a window, a submenu or a changed window or title)
 * and the engine is idle afterwards. The new windows are closed afterwards (Escape), and their number left is in the notes.
 */
export async function chooseItem(ctx, names) {
  const { guest } = ctx;
  const pre = await ensureEngine(ctx);
  const quiet = await quietWindows(guest);
  const before = await snapshot(guest);
  const id = await menuPath(guest, names);
  await sleep(700);
  const after = await snapshot(guest);
  const obs = observe(before, after, quiet);
  const sub = popSizes(obs.popups);
  // the table after the choice shows no new window: nothing to close (a read of the table costs about 2 s)
  const left = [...after.lids].some((l) => !before.lids.has(l)) ? await closeNewWindows(guest, before.lids) : [];
  const notes = [`${names.join(' > ')} is ${id}`, describe(obs)];
  if (sub !== null) notes.push(`drop-downs open: ${sub.join(', ')}`);
  if (left.length) notes.push(`still open after Escape: ${left.map(winName).join(', ')}`);
  if (pre.restarted) notes.push('the engine had stopped: the page was loaded again first');
  if (obs.changed.length && !obs.dialogs.length && !obs.popups.length) {
    // a toggle (a panel shown or hidden): the same choice again puts it back, so the next scenario starts from the same window table
    await menuPath(guest, names);
    await sleep(700);
    await closeNewWindows(guest, before.lids);
    notes.push('the change was a toggle: the same item was chosen again to put it back');
  }
  const state = await engineState(guest);
  return {
    ok: obs.hasEffect && state === 'engine-idle',
    engineState: state,
    notes,
    results: { id, dialogs: obs.dialogs.map(winName), submenus: obs.popups.length, submenuSizes: sub, changed: obs.changed.length, titleChanged: obs.titleChanged },
  };
}

/**
 * chooses a dialog's item and closes the dialog by `how`: ok (a click on the dialog's OK button, after Enter), cancel (Escape), esc (a click on the dialog's caption, then Escape).
 * ok: the choice opens a window, and the window is gone from the table after the answer, and the engine is idle.
 */
/** `opts.noOk`: the window has no OK control (Issue #1550: TTapTempoForm), so OK (Enter) is not an answer of it and the window must stay open */
export async function dialogAnswer(ctx, names, how, opts = {}) {
  const { guest } = ctx;
  const pre = await ensureEngine(ctx);
  // the window-API trace is on from here, so that a dialog that stays shows its messages and the focus of its keys (Issue #1550: traceSince)
  await guest.ev('window.__app.windowApiTrace(true)');
  const logFrom = await logLength(guest);
  const before = await snapshot(guest);
  const id = await menuPath(guest, names);
  await sleep(700);
  const mid = await snapshot(guest);
  const obs = observe(before, mid);
  const notes = [`${names.join(' > ')} is ${id}`, `answer: ${how}`];
  if (pre.restarted) notes.push('the engine had stopped: the page was loaded again first');
  const dlg = obs.dialogs.find((w) => w.cls !== 'TNewCaption') ?? obs.dialogs[0] ?? null;
  if (!dlg) {
    await closeNewWindows(guest, before.lids);
    await guest.ev('window.__app.windowApiTrace(false)');
    return { ok: false, engineState: await engineState(guest), notes: [...notes, describe(obs), 'no window opened: no dialog to answer'], results: { id, dialogs: [], answer: how } };
  }
  const lids = obs.dialogs.map((w) => w.lid);
  if (how === 'esc') { await guest.click(dlg.x + dlg.w / 2, dlg.y + 8); await sleep(300); }
  // Issue #1550: OK is a click on the dialog's OK button (a mouse click) when the window table has one: the Enter of the input controls is taken by the input, and the
  // table has no OK button for TSpeechForm and TWAVRenderForm (their buttons are drawn, and their answers are Accept and Start). The Enter is sent first, and its effect is
  // recorded (enterKeepsOpen). A window with noOk has no OK control: its Enter is the one answer, and it must leave the window open.
  const okButton = how === 'ok' && opts.noOk !== true ? okButtonOf(mid.table, dlg.lid) : null;
  await answerKey(guest, how);
  // the window is read until it is gone, up to 10 s: the answer takes effect later than a fixed wait (the Plugin list closes 1.7 to 5 s after its key, Issue #1550)
  let gone = await waitGone(guest, lids, FIRST_WAIT_MS);
  let pressed = 1;
  let focus = null;
  let okClicked = false;
  let enterKeepsOpen = null;
  if (okButton !== null) {
    enterKeepsOpen = !gone;
    if (!gone) {
      const t = await windowTable(guest);
      const btn = okButtonOf(t, dlg.lid);
      const r = btn !== null ? absoluteRect(t, btn.lid) : null;
      if (r !== null) {
        await guest.click(r.x + r.w / 2, r.y + r.h / 2);
        okClicked = true;
      }
      gone = await waitGone(guest, lids, ANSWER_WAIT_MS);
    }
  } else if (opts.noOk === true) {
    // the window must stay: it is read for the whole answer time (a window that closes late is not seen as staying after 1.5 s)
    gone = await waitGone(guest, lids, ANSWER_WAIT_MS);
  } else if (!gone) {
    // Issue #1550 (a measured order, not a checked cause): the key that reached a control of the dialog (its focus inside the dialog, not the dialog itself) left the window open once,
    // and the same key sent again closes it. The focus is the one the trace gives for the key down; with no key-down line (the trace is capped per engine run, or no key
    // reached a window) it is unknown, and the key is sent again: a window that is still there after 1.5 s has not answered, and the Plugin list's second Escape is harmless
    focus = keyDownFocus(await traceSince(guest, logFrom));
    const inControl = focus !== null && focus !== dlg.lid && isInside((await windowTable(guest)).children, focus, dlg.lid);
    if (inControl || focus === null) {
      pressed = 2;
      await answerKey(guest, how);
    }
    gone = await waitGone(guest, lids, ANSWER_WAIT_MS);
  }
  if (how === 'ok' && okButton === null) enterKeepsOpen = !gone;
  // the trace is read before the windows are closed (closeNewWindows sends Escape again, which would close the dialog and hide the answer's messages)
  const trace = gone ? [] : (await traceSince(guest, logFrom)).slice(-400).map((l) => l.slice(0, 180));
  // the trace is off again after the answer: on, it fills the engine log (a page's log view is redrawn with each line), and the next scenarios of the page are slow
  await guest.ev('window.__app.windowApiTrace(false)');
  const left = await closeNewWindows(guest, before.lids);
  const state = await engineState(guest);
  notes.push(`dialog ${winName(dlg)} ${gone ? 'is gone' : 'is still there'} after ${how}`);
  if (pressed === 2) notes.push(`the answer was sent a second time: the window was still there after the first key, whose focus was ${focus === null ? 'not in the trace' : `lid ${focus}`}`);
  if (enterKeepsOpen !== null) notes.push(enterKeepsOpen ? `OK (Enter) left ${winName(dlg)} open: its input control took the key (Issue #1550)` : `OK (Enter) closed ${winName(dlg)}`);
  if (okClicked) notes.push(`then the OK button (lid ${okButton.lid}, class ${okButton.cls}) was clicked`);
  const stays = how === 'ok' && opts.noOk === true;
  if (stays) notes.push(`${winName(dlg)} has no OK control: the answer OK (Enter) must leave it open`);
  if (left.length) notes.push(`still open after the answer: ${left.map(winName).join(', ')}`);
  // the dialog's child windows as the table has them (Issue #1550: a window of the table with the text OK is the OK button; the drawn buttons are not in the table)
  const controls = subtree(mid.table, dlg.lid).slice(0, 40).map((c) => ({ lid: c.lid, cls: c.cls, text: c.text, vis: c.vis, w: c.w, h: c.h }));
  const results = { id, dialogs: obs.dialogs.map(winName), answer: how, gone, pressed, focus, trace, enterKeepsOpen, okClicked, okLid: okButton?.lid ?? null, controls };
  return { ok: (stays ? !gone : gone) && state === 'engine-idle', engineState: state, notes, results };
}

/** the OK button of a dialog: the visible child window of the dialog (at any depth) whose text is OK (Issue #1550: the table's child lines); null when there is none */
export function okButtonOf(table, dlg) {
  return subtree(table, dlg).find((c) => c.vis && /^&?OK$/i.test(c.text.trim())) ?? null;
}

/** the engine log's length (the mark of a read since here) */
async function logLength(guest) {
  return Number(await guest.ev('window.__app.engineLog().length').catch(() => 0)) || 0;
}

/**
 * the engine's trace lines (window-API, window procedure messages, input) since the log mark `from`, without the noise (Issue #1550). Past LOG_KEEP the log keeps its
 * last lines and its length stops growing, so the mark is then read as the last 20000 lines (a read of the last 4000 gave 0 lines once the log was full).
 */
async function traceSince(guest, from) {
  const start = from >= LOG_KEEP ? -20000 : from;
  const lines = await guest.ev(`window.__app.engineLog().slice(${Number(start)}).filter((l) => /(window-api|wndproc|input|input-state): /.test(String(l)))`).catch(() => []);
  return lines.map((l) => String(l)).filter((l) => !TRACE_NOISE.test(l));
}

/** the focus lid of the last key-down the input path sent (fle_win.c fle_win_input_note: `input-state: key down vk=0x1b target lid=N fg lid=N thread=N focus lid=N active lid=N`); null when none */
export function keyDownFocus(lines) {
  let focus = null;
  for (const l of lines) {
    const m = /input-state: key down vk=\S+ target lid=\d+ fg lid=\d+ thread=\d+ focus lid=(\d+)/.exec(String(l));
    if (m) focus = Number(m[1]);
  }
  return focus;
}

/** whether window `lid` is `root` or one of its descendants; `children` is the window table's child windows (`lid`, `parent`) */
export function isInside(children, lid, root) {
  const parent = new Map(children.map((c) => [c.lid, c.parent]));
  let cur = lid;
  for (let k = 0; k < 64 && cur; k++) {
    if (cur === root) return true;
    cur = parent.get(cur);
  }
  return false;
}

/** one answer key: OK is Enter, Cancel and Esc are Escape. The key goes to the desktop's focus (closeNew does the same before its Escape): another focus does not reach the dialog */
async function answerKey(guest, how) {
  await guest.focusDesktop();
  if (how === 'ok') await guest.key('Enter', 'Enter', 13);
  else await guest.key(ESC.code, ESC.key, ESC.vk);
}

/** the same item twice: the effect of the first choice, the window closed by Escape, the effect of the second choice (the same kind) */
export async function chooseTwice(ctx, names) {
  const { guest } = ctx;
  const pre = await ensureEngine(ctx);
  const quiet = await quietWindows(guest);
  const b1 = await snapshot(guest);
  const id = await menuPath(guest, names);
  await sleep(700);
  const o1 = observe(b1, await snapshot(guest), quiet);
  const left1 = await closeNewWindows(guest, b1.lids);
  await sleep(500);
  const b2 = await snapshot(guest);
  await menuPath(guest, names);
  await sleep(700);
  const o2 = observe(b2, await snapshot(guest), quiet);
  const left2 = await closeNewWindows(guest, b2.lids);
  const state = await engineState(guest);
  // the same kind: the same window classes (a title can differ: a new pattern is named with its number), and a change in both or in neither
  const same = o1.dialogs.map((w) => w.cls).join('|') === o2.dialogs.map((w) => w.cls).join('|') && o1.changed.length > 0 === o2.changed.length > 0;
  const notes = [`${names.join(' > ')} is ${id}`, `first: ${describe(o1)}`, `second: ${describe(o2)}`];
  if (pre.restarted) notes.push('the engine had stopped: the page was loaded again first');
  if (left1.length || left2.length) notes.push(`still open after Escape: ${[...left1, ...left2].map(winName).join(', ')}`);
  return { ok: o1.hasEffect && o2.hasEffect && same && state === 'engine-idle', engineState: state, notes, results: { id, first: o1.dialogs.map(winName), second: o2.dialogs.map(winName), same } };
}

/** Alt with a key, as a person presses it: Alt goes down first (the engine reads Alt from its own key messages), then the key, then Alt comes up */
export async function altChord(guest, code, key, vk) {
  await guest.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', code: 'AltLeft', key: 'Alt', windowsVirtualKeyCode: 0x12, nativeVirtualKeyCode: 0x12, modifiers: 1 });
  await sleep(40);
  await guest.key(code, key, vk, 1);
  await guest.send('Input.dispatchKeyEvent', { type: 'keyUp', code: 'AltLeft', key: 'Alt', windowsVirtualKeyCode: 0x12, nativeVirtualKeyCode: 0x12, modifiers: 0 });
  await sleep(40);
}

/** the kind of effect of an observation, for comparing two paths: the dialogs (class and title), a changed window, a changed title (a drop-down the item leaves open is not compared) */
const effectOf = (obs) => `dialogs=${obs.dialogs.map(winName).join('|') || 'none'};changed=${obs.changed.length ? 1 : 0};title=${obs.titleChanged ? 1 : 0}`;

/**
 * a shortcut and the menu item that it duplicates, each as a person chooses it, on the same page: the key first (press), then the item (names).
 * ok: both have an effect, and it is the same kind of effect (effectOf). A toggle (a change with no window) is put back by the same path, so the second path starts from the same state.
 */
export async function keyAndMenu(ctx, label, press, names) {
  const { guest } = ctx;
  const pre = await ensureEngine(ctx);
  const quiet = await quietWindows(guest);
  const b1 = await snapshot(guest);
  await press(guest);
  await sleep(900);
  const o1 = observe(b1, await snapshot(guest), quiet);
  if (o1.changed.length && !o1.dialogs.length && !o1.popups.length) {
    await press(guest);
    await sleep(700);
  }
  const left1 = await closeNewWindows(guest, b1.lids);
  await sleep(500);
  const b2 = await snapshot(guest);
  const id = await menuPath(guest, names);
  await sleep(700);
  const o2 = observe(b2, await snapshot(guest), quiet);
  if (o2.changed.length && !o2.dialogs.length && !o2.popups.length) {
    await menuPath(guest, names);
    await sleep(700);
  }
  const left2 = await closeNewWindows(guest, b2.lids);
  const state = await engineState(guest);
  const e1 = effectOf(o1), e2 = effectOf(o2);
  const notes = [`shortcut ${label} and ${names.join(' > ')} (${id})`, `shortcut: ${describe(o1)}`, `menu: ${describe(o2)}`, `same effect: ${e1 === e2 ? 'yes' : 'no'} (${e1} | ${e2})`];
  if (left1.length || left2.length) notes.push(`still open after Escape: ${[...left1, ...left2].map(winName).join(', ')}`);
  if (pre.restarted) notes.push('the engine had stopped: the page was loaded again first');
  return {
    ok: o1.hasEffect && o2.hasEffect && e1 === e2 && state === 'engine-idle',
    engineState: state,
    notes,
    results: { key: label, id, shortcut: o1.dialogs.map(winName), menu: o2.dialogs.map(winName), sameEffect: e1 === e2 },
  };
}

/** a key (or a Ctrl or Alt chord) as a person presses it: the effect it has on the window table; the new windows are then closed */
export async function shortcut(ctx, label, press, restore = null) {
  const { guest } = ctx;
  const pre = await ensureEngine(ctx);
  const quiet = await quietWindows(guest);
  const before = await snapshot(guest);
  await press(guest);
  await sleep(900);
  const obs = observe(before, await snapshot(guest), quiet);
  const sub = popSizes(obs.popups);
  if (restore) await restore(guest);
  const left = await closeNewWindows(guest, before.lids);
  const state = await engineState(guest);
  const notes = [`shortcut ${label}`, describe(obs)];
  if (sub !== null) notes.push(`drop-downs open: ${sub.join(', ')}`);
  if (left.length) notes.push(`still open after Escape: ${left.map(winName).join(', ')}`);
  if (pre.restarted) notes.push('the engine had stopped: the page was loaded again first');
  return { ok: obs.hasEffect && state === 'engine-idle', engineState: state, notes, results: { key: label, dialogs: obs.dialogs.map(winName), submenus: obs.popups.length, submenuSizes: sub, changed: obs.changed.length, titleChanged: obs.titleChanged } };
}

/** a label's drop-down opens on a click, and its item count is read (Down presses) */
export async function labelOpens(ctx, label) {
  const { guest } = ctx;
  const pre = await ensureEngine(ctx);
  const before = await snapshot(guest);
  await openMenu(guest, label);
  await sleep(900);
  const obs = observe(before, await snapshot(guest));
  const left = await closeNewWindows(guest, before.lids);
  const state = await engineState(guest);
  const p = obs.popups[0];
  const notes = [`${label} drop-down: ${p ? `${p.w}x${p.h}` : 'none'}`, `items in the E0 list: ${e0Count(label)}`];
  if (left.length) notes.push(`still open after Escape: ${left.map(winName).join(', ')}`);
  if (pre.restarted) notes.push('the engine had stopped: the page was loaded again first');
  return { ok: obs.popups.length >= 1 && state === 'engine-idle', engineState: state, notes, results: { label, e0Items: e0Count(label), w: p?.w ?? null, h: p?.h ?? null } };
}

/** the label's drop-down closes on Escape */
export async function labelEscape(ctx, label) {
  const { guest } = ctx;
  const pre = await ensureEngine(ctx);
  const before = await snapshot(guest);
  await openMenu(guest, label);
  await sleep(900);
  const opened = observe(before, await snapshot(guest)).popups.length;
  await guest.key(ESC.code, ESC.key, ESC.vk);
  await sleep(700);
  const closed = observe(before, await snapshot(guest)).popups.length;
  const left = await closeNewWindows(guest, before.lids);
  const state = await engineState(guest);
  const notes = [`${label}: drop-downs open ${opened}, after Escape ${closed}`];
  if (left.length) notes.push(`still open: ${left.map(winName).join(', ')}`);
  if (pre.restarted) notes.push('the engine had stopped: the page was loaded again first');
  return { ok: opened >= 1 && closed === 0 && state === 'engine-idle', engineState: state, notes, results: { label, opened, closedAfterEscape: closed } };
}

/** a click on another label while one drop-down is open: the first click closes it (no drop-down is left), and a second click on that label opens its drop-down (to the right of the first) */
export async function labelSwitch(ctx, from, to) {
  const { guest } = ctx;
  const pre = await ensureEngine(ctx);
  const before = await snapshot(guest);
  await openMenu(guest, from);
  await sleep(900);
  const first = observe(before, await snapshot(guest)).popups;
  await openMenu(guest, to);
  await sleep(900);
  const afterClick = observe(before, await snapshot(guest)).popups;
  await openMenu(guest, to);
  await sleep(900);
  const second = observe(before, await snapshot(guest)).popups;
  const left = await closeNewWindows(guest, before.lids);
  const state = await engineState(guest);
  const right = first.length === 1 && second.length === 1 && second[0].x > first[0].x;
  const notes = [`${from} open, then ${to}: drop-downs ${afterClick.length} after the click on ${to}, ${second.length} after a second click on ${to}`];
  if (left.length) notes.push(`still open: ${left.map(winName).join(', ')}`);
  if (pre.restarted) notes.push('the engine had stopped: the page was loaded again first');
  return { ok: right && afterClick.length === 0 && state === 'engine-idle', engineState: state, notes, results: { from, to, afterFirstClick: afterClick.length, afterSecondClick: second.length } };
}

/** ArrowRight on a submenu's item (the keys: Down to the item, ArrowRight opens its submenu): the submenu opens (a new drop-down) */
export async function arrowOpens(ctx, names) {
  const { guest } = ctx;
  const pre = await ensureEngine(ctx);
  const before = await snapshot(guest);
  await openMenu(guest, names[0]);
  for (const p of names.slice(1)) {
    const k = Number(p.slice(1));
    for (let i = 0; i < k; i++) { await guest.key('ArrowDown', 'ArrowDown', 40); await sleep(120); }
    await guest.key('ArrowRight', 'ArrowRight', 39);
    await sleep(900);
  }
  const obs = observe(before, await snapshot(guest));
  const n = popSizes(obs.popups);
  const left = await closeNewWindows(guest, before.lids);
  const state = await engineState(guest);
  const notes = [`${names.join(' > ')} by ArrowRight: submenus open ${obs.popups.length}`, `drop-downs open: ${n ? n.join(', ') : 'none'}`];
  if (left.length) notes.push(`still open: ${left.map(winName).join(', ')}`);
  if (pre.restarted) notes.push('the engine had stopped: the page was loaded again first');
  return { ok: obs.popups.length >= 1 && state === 'engine-idle', engineState: state, notes, results: { path: names.join(' > '), submenus: obs.popups.length, submenuSizes: n } };
}

/** a submenu's Escape closes only the submenu: the drop-down of its parent stays open */
export async function submenuEscape(ctx, names) {
  const { guest } = ctx;
  const pre = await ensureEngine(ctx);
  const before = await snapshot(guest);
  await menuPath(guest, names);
  await sleep(500);
  const opened = observe(before, await snapshot(guest)).popups.length;
  await guest.key(ESC.code, ESC.key, ESC.vk);
  await sleep(700);
  const after = observe(before, await snapshot(guest)).popups.length;
  const left = await closeNewWindows(guest, before.lids);
  const state = await engineState(guest);
  const notes = [`${names.join(' > ')}: drop-downs open ${opened}, after Escape ${after}`];
  if (left.length) notes.push(`still open: ${left.map(winName).join(', ')}`);
  if (pre.restarted) notes.push('the engine had stopped: the page was loaded again first');
  return { ok: opened >= 2 && after === opened - 1 && state === 'engine-idle', engineState: state, notes, results: { path: names.join(' > '), opened, afterEscape: after } };
}

/** the File > Manage files item (Issue #1521). Its place in the drop-down is the one above Exit (the DFM's order: after Revert to last backup, before Exit). The
 * drop-down's Down count is not a place: the greyed items and the recent projects change it (a run had Import at the tenth Down), so the item is chosen from the end */
const MANAGE_FILES = 'Manage files';
const MANAGE_WINDOW = "(() => { const i = document.getElementById('fx-input-files'); if (!i) return null; const w = i.closest('.fx-window'); return { cls: w ? w.className : null, parent: w && w.parentElement ? w.parentElement.id : null }; })()";

/** File > Manage files by the keys: the drop-down opens; Up from it goes to Exit (the last item), and Up once more is Manage files (the greyed items and the separators are skipped) */
async function chooseManageFiles(guest) {
  await openMenu(guest, 'File');
  await sleep(600);
  for (let k = 0; k < 2; k++) {
    await guest.key('ArrowUp', 'ArrowUp', 38);
    await sleep(250);
  }
  await guest.key('Enter', 'Enter', 13);
  await sleep(900);
  return 'File > Manage files (the drop-down, ArrowUp x2, Enter)';
}

/** whether a text is in the engine's memory (ASCII or UTF-16LE, lib/common.mjs guestText) */
async function inMemory(guest, text) {
  return (await guestText(guest, [text])).best !== null;
}

/** the OPFS file window (#fx-input-files in its .fx-window) once it is shown, or null */
async function manageWindow(guest) {
  let win = null;
  const t0 = Date.now();
  while (!win && Date.now() - t0 < 20000) {
    win = await guest.ev(MANAGE_WINDOW);
    if (!win) await sleep(300);
  }
  return win;
}

/** what the page got from the engine: the requests it was asked (the last one's flag Manage files), and the top windows (classes) */
async function askedAndWindows(guest) {
  const asked = await guest.ev("(() => { const r = window.__app.fileDlg.requests; const l = r[r.length - 1]; return { n: r.length, manage: l ? (l.request.manage ?? false) : null, open: window.__app.fileDlg.open }; })()");
  const t = await windowTable(guest);
  return `page: ${asked.n} engine file-dialog request(s), last manage ${asked.manage}, window open ${asked.open}; top windows ${t.top.map((w) => w.cls).join(', ')}`;
}

/** closes the file window with its close button (Esc or Cancel of the page); true when it is gone */
async function closeManageWindow(guest) {
  if ((await guest.ev(MANAGE_WINDOW)) === null) return true;
  await clickElement(guest, '#fx-close');
  const t0 = Date.now();
  while (Date.now() - t0 < 10000) {
    if ((await guest.ev(MANAGE_WINDOW)) === null) return true;
    await sleep(300);
  }
  return false;
}

/**
 * File > Manage files, in the File drop-down (Issue #1521). ok: the caption is in the engine's memory, the drop-down opens, and the item at its place
 * (File > #10, the item after Export and before Exit) is the Manage files item: its choice shows the OPFS file window. The window is closed again.
 * What is not checked here: Revert to last backup is hidden without a backup, so the item's place after it is only the DFM's order, not a read of the drop-down.
 */
export async function manageFilesOrder(ctx) {
  const { guest } = ctx;
  const pre = await ensureEngine(ctx);
  const before = await snapshot(guest);
  const found = await inMemory(guest, MANAGE_FILES);
  const id = await chooseManageFiles(guest);
  const drop = observe(before, await snapshot(guest)).popups.length;
  const win = await manageWindow(guest);
  await sleep(1500);
  const seen = win ?? (await guest.ev(MANAGE_WINDOW));
  const diag = seen ? null : await askedAndWindows(guest);
  const closed = seen ? await closeManageWindow(guest) : false;
  const state = await engineState(guest);
  const notes = [
    `${id}: the drop-down opened ${drop > 0 ? 'yes' : 'no'}; ${seen ? `the file window (class ${seen.cls})` : 'no file window'}; closed ${closed}`,
    `"${MANAGE_FILES}" in the engine's memory: ${found ? 'yes' : 'no'}`,
  ];
  if (diag) notes.push(diag);
  if (pre.restarted) notes.push('the engine had stopped: the page was loaded again first');
  return { ok: found && seen !== null && closed && state === 'engine-idle', engineState: state, notes, results: { found, drop, window: seen ? seen.cls : null, closed } };
}

/**
 * File > Manage files opens the OPFS file window (Issue #1521): the choice of File > #10 shows the page's file window (#fx-input-files inside a .fx-window),
 * the browser's own file chooser does not open, and the window is closed with its close button; the engine is idle again.
 */
export async function manageFilesOpens(ctx) {
  const { guest } = ctx;
  const pre = await ensureEngine(ctx);
  await clearMissingPlugins(guest);
  const found = await inMemory(guest, MANAGE_FILES);
  const id = await chooseManageFiles(guest);
  const win = await manageWindow(guest);
  await sleep(1500);
  const seen = win ?? (await guest.ev(MANAGE_WINDOW));
  const diag = seen ? null : await askedAndWindows(guest);
  const closed = seen ? await closeManageWindow(guest) : false;
  const state = await engineState(guest);
  const notes = [
    `${id}: window ${seen ? `class ${seen.cls} in #${seen.parent}` : 'none (no #fx-input-files in the page)'}; closed with its close button ${closed}; state ${state}`,
    `"${MANAGE_FILES}" in the engine's memory: ${found ? 'yes' : 'no'}`,
  ];
  if (diag) notes.push(diag);
  if (pre.restarted) notes.push('the engine had stopped: the page was loaded again first');
  return { ok: found && seen !== null && closed && state === 'engine-idle', engineState: state, notes, results: { found, window: seen ? seen.cls : null, closed } };
}
