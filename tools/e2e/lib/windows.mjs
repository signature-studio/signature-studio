// The window operations and the window checks of the windows area (Issue #1490). A person's actions are real mouse and key events (lib/guest.mjs); the checks read the
// window table (deskDumpBase64) and the picture's hash of a part of a window (pixelHashRegion). The places are the window table's rectangles plus the offsets inside a
// window (guest px, measured on the 3840 x 2160 guest picture; the guest picture is the same size at every DPR).
import { absoluteRect, childrenOfClass, subtree } from './dump.mjs';
import { closeNew, GDPR, MAIN_FORM, newWindows, openLids, openMenu, picture, pixelHashRegion, waitGone, waitTable, windowTable } from './common.mjs';
import { noThanks, sleep, waitStable, WELCOME } from './flow.mjs';
import { box, boxH, place, placeH } from './layout.mjs';
import { changedCount, noteSelectionDiff } from './picture.mjs';
import { ensureChannelRack, ensurePianoRoll, findWin, isPianoRoll, pianoRollCentre, shiftKey, wheelAt } from './input.mjs';

export const RACK = 'TStepSeqForm';
export const PLAYLIST = 'TEventEditForm';
export const MIXER = 'TFXForm';
export const BROWSER = 'TSampleListForm';
export const SETTINGS = 'TMIDIForm';
export const PLUGIN_LIST = 'TPlugListForm';

/** the keys, as Guest.key takes them (code, key, Windows virtual key) */
export const KEYS = { F6: ['F6', 'F6', 117], F7: ['F7', 'F7', 118], F8: ['F8', 'F8', 119], F10: ['F10', 'F10', 121], F11: ['F11', 'F11', 122], F12: ['F12', 'F12', 123], Escape: ['Escape', 'Escape', 27], ArrowUp: ['ArrowUp', 'ArrowUp', 38], ArrowDown: ['ArrowDown', 'ArrowDown', 40] };

const rect = (x, y, w, h) => ({ x, y, w, h });
export { rect };

/** the absolute rectangle of the first shown child of a class (the window table), or null */
export async function childRect(guest, cls, text = undefined) {
  const t = await windowTable(guest);
  const c = childrenOfClass(t, [cls], text).find((x) => x.vis);
  return c ? absoluteRect(t, c.lid) : null;
}

/** the absolute rectangle of a window by lid, or null */
export async function lidRect(guest, lid) {
  return absoluteRect(await windowTable(guest), lid);
}

/** the hash of a part of the picture (a rectangle in guest px) */
export async function hash(guest, r) {
  return pixelHashRegion(guest, r);
}

/** a key press, then the window table's answer after `ms` */
export async function press(guest, name, ms = 1200) {
  await guest.focusDesktop();
  await guest.key(...KEYS[name]);
  await sleep(ms);
}

/**
 * the Channel rack is shown again after a window was closed (Issue #1507, the cleanup of the chain): when the table has no shown rack, F6 shows it (F6 toggles
 * the rack); returns whether the rack is shown in the table now. The cause of a hidden rack is #1510's.
 */
export async function rackBack(guest) {
  const shown = async () => (await childRect(guest, RACK)) !== null;
  if (await shown()) return true;
  await guest.focusDesktop();
  await guest.key(...KEYS.F6);
  await sleep(1200);
  return shown();
}

/** the windows of the top level and the child windows whose text starts with `prefix` */
export async function childTexts(guest, cls, prefix) {
  const t = await windowTable(guest);
  return childrenOfClass(t, [cls]).filter((c) => c.text.startsWith(prefix)).map((c) => ({ lid: c.lid, text: c.text, vis: c.vis, w: c.w, h: c.h }));
}

/**
 * waits until the child window with this lid is gone from the window table's children (waitGone reads the top level only, so it never sees a child): the table is
 * read every 200 ms, for up to `ms`. True when it is gone.
 */
export async function waitChildGone(guest, lid, ms) {
  const t0 = Date.now();
  for (;;) {
    const t = await windowTable(guest);
    if (!t.children.some((c) => c.lid === lid)) return true;
    if (Date.now() - t0 >= ms) return false;
    await sleep(200);
  }
}

/**
 * the Channel rack: the places of its rows, steps and buttons as ratios of the rack (Issue #1507). The rack is 499 x 246 guest px at DPR 1 (the window table): x is the
 * DPR 1 offset over 499 (the width), y over 246 (the height). At DPR 2 the rack is 998 x 492 and the same ratios give the same parts (lib/layout.mjs).
 */
export const RACK_LAYOUT = { rowY0: 62 / 246, rowH: 30 / 246, ledX: 18 / 499, nameX: 110 / 499, knobX: 40 / 499, stepX0: 219 / 499, stepW: 15.5 / 499, plusX: 145 / 499, plusY: 235 / 246 };
/** the y ratio of a row's centre line */
const rowY = (row) => RACK_LAYOUT.rowY0 + row * RACK_LAYOUT.rowH;
export function rackPoint(rack, row, col) {
  return place(rack, RACK_LAYOUT.stepX0 + (col + 0.5) * RACK_LAYOUT.stepW, rowY(row));
}

/** the grid of steps of the Channel rack (one row's steps as a rectangle, for the hash) */
export function rowStepsRect(rack, row) {
  return box(rack, RACK_LAYOUT.stepX0, rowY(row) - 10 / 246, 16 * RACK_LAYOUT.stepW, 20 / 246);
}

/** a result: the checks, the values and the notes of one scenario */
export function done(ok, results, notes) {
  return { ok: ok === true, results, notes };
}

export async function rackOf(guest) {
  const r = await childRect(guest, RACK);
  if (!r) {
    const t = await windowTable(guest);
    const all = t.children.filter((c) => c.cls === RACK).map((c) => `lid ${c.lid} parent ${c.parent} vis ${c.vis} ${c.w}x${c.h}`);
    const main = t.children.filter((c) => c.cls === 'TWPControl' && c.lid === 16).map((c) => `${c.x},${c.y} ${c.w}x${c.h} vis ${c.vis}`);
    throw new Error(`the Channel rack (TStepSeqForm) is not shown: ${all.join('; ') || 'not in the table'}; workspace ${main.join('; ') || '-'}; tops ${t.top.map((w) => w.cls).join(',')}`);
  }
  return r;
}

/** a step of the Channel rack: pressed on (the hash of its row changes), and pressed again (it changes back) */
export async function stepToggle(guest, row, col) {
  const rack = await rackOf(guest);
  const area = rowStepsRect(rack, row);
  const p = rackPoint(rack, row, col);
  const h0 = await hash(guest, area);
  await guest.click(p.x, p.y);
  await sleep(600);
  const h1 = await hash(guest, area);
  await guest.click(p.x, p.y);
  await sleep(600);
  const h2 = await hash(guest, area);
  const on = h0 !== h1, off = h1 !== h2;
  return done(on && off, { row, col, changedOn: on, changedOff: off, point: p }, [`step ${row + 1}.${col + 1}: on ${on}, off ${off}`]);
}

/** the mute button of a channel's row: pressed twice; the row's LED area changes each time */
export async function muteToggle(guest, row) {
  const rack = await rackOf(guest);
  const led = box(rack, RACK_LAYOUT.ledX - 12 / 499, rowY(row) - 8 / 246, 36 / 499, 16 / 246);
  const p = place(rack, RACK_LAYOUT.ledX, rowY(row));
  const h0 = await hash(guest, led);
  await guest.click(p.x, p.y);
  await sleep(600);
  const h1 = await hash(guest, led);
  await guest.click(p.x, p.y);
  await sleep(600);
  const h2 = await hash(guest, led);
  const on = h0 !== h1, off = h1 !== h2;
  return done(on && off, { row, changedOn: on, changedOff: off }, [`mute row ${row + 1}: changed on ${on}, back ${off}`]);
}

/** a channel's name: clicked; the row's strip changes (its selection) */
export async function selectChannel(guest, row) {
  const rack = await rackOf(guest);
  const strip = box(rack, 100 / 499, rowY(row) - 10 / 246, 380 / 499, 20 / 246);
  const h0 = await hash(guest, strip);
  const name = place(rack, RACK_LAYOUT.nameX, rowY(row));
  await guest.click(name.x, name.y);
  await sleep(600);
  const h1 = await hash(guest, strip);
  return done(h0 !== h1, { row, changed: h0 !== h1 }, [`select row ${row + 1}: strip changed ${h0 !== h1}`]);
}

/** the knob of a channel's row: dragged up by `dy` guest px; the knob's area changes */
export async function knobDrag(guest, row, dy = 30) {
  const rack = await rackOf(guest);
  const knob = box(rack, RACK_LAYOUT.knobX - 12 / 499, rowY(row) - 10 / 246, 24 / 499, 20 / 246);
  const h0 = await hash(guest, knob);
  const from = place(rack, RACK_LAYOUT.knobX, rowY(row));
  const to = place(rack, RACK_LAYOUT.knobX, rowY(row) - dy / 246);
  await guest.drag(from, to, 10);
  await sleep(600);
  const h1 = await hash(guest, knob);
  return done(h0 !== h1, { row, dy, changed: h0 !== h1 }, [`knob row ${row + 1} dragged ${dy} px: changed ${h0 !== h1}`]);
}

/** the right-click menu of a channel: one drop-down (TQuickPopupMenuWindow) opens; its size is read from the table; Escape closes it */
export async function rowMenu(guest, row) {
  const rack = await rackOf(guest);
  const base = await openLids(guest);
  const name = place(rack, RACK_LAYOUT.nameX, rowY(row));
  await guest.rightClick(name.x, name.y, 1000);
  await sleep(800);
  const { pops } = await newWindows(guest, base);
  const p = pops[0] ?? null;
  const left = await closeNew(guest, base);
  return done(!!p && p.h > 0 && left.length === 0, { row, pop: p ? { w: p.w, h: p.h } : null }, [`row ${row + 1} menu: ${pops.length} drop-down(s), ${p ? `${p.w}x${p.h}` : 'none'}`]);
}

/** the + button under the channels: a drop-down opens or the rack's picture changes */
export async function plusButton(guest) {
  const rack = await rackOf(guest);
  const whole = rect(rack.x, rack.y, rack.w, rack.h);
  const h0 = await hash(guest, whole);
  const base = await openLids(guest);
  const plus = place(rack, RACK_LAYOUT.plusX, RACK_LAYOUT.plusY);
  await guest.click(plus.x, plus.y);
  await sleep(800);
  const h1 = await hash(guest, whole);
  const { pops } = await newWindows(guest, base);
  const left = await closeNew(guest, base);
  const changed = h0 !== h1;
  return done(changed || pops.length > 0, { rackChanged: changed, drops: pops.length }, [`+: rack changed ${changed}, drop-downs ${pops.length}`]);
}

/**
 * the height of a TNewCaption (the caption bar) at DPR 1: the Playlist's caption and the Piano roll's caption are both 23 guest px high (measured), 46 at DPR 2.
 * The DPI scale of the Playlist now (Issue #1507) is its caption's height over this; the Playlist's own size is cut by the screen at DPR 2 (2969 x 2078 at DPR 1,
 * 2095 x 1996 at DPR 2), so it is not the scale; its top-left and offsets are.
 */
const CAPTION_H1 = 23;
export async function playlistScale(guest) {
  const t = await windowTable(guest);
  const cap = childrenOfClass(t, ['TNewCaption']).find((c) => c.vis && c.text.startsWith('Playlist'));
  const r = cap ? absoluteRect(t, cap.lid) : null;
  if (!r) throw new Error('the Playlist caption (TNewCaption "Playlist ...") is not shown in the table');
  return r.h / CAPTION_H1;
}

/** a Playlist cell (track t, bar b): clicked with the default tool; the grid changes */
export async function playlistCell(guest, t, b) {
  const pl = await childRect(guest, PLAYLIST);
  if (!pl) throw new Error('the Playlist (TEventEditForm) is not shown');
  const s = await playlistScale(guest);
  const grid = rect(pl.x + 280 * s, pl.y + 60 * s, 1200 * s, 520 * s);
  const p = { x: pl.x + (300 + b * 60) * s, y: pl.y + (100 + t * 48) * s };
  const h0 = await hash(guest, grid);
  await guest.click(p.x, p.y);
  await sleep(700);
  const h1 = await hash(guest, grid);
  return done(h0 !== h1, { track: t, bar: b, point: p, changed: h0 !== h1 }, [`playlist track ${t + 1} bar ${b + 1}: grid changed ${h0 !== h1}`]);
}

/** a Browser tab (k from 0): clicked; the tab strip's picture changes */
export async function browserTab(guest, k) {
  const t = await windowTable(guest);
  const s = absoluteRect(t, 107);
  if (!s) throw new Error('the Browser tab strip (lid 107) is not in the table');
  const h0 = await hash(guest, s);
  // the strip is 352 x 36 guest px at DPR 1: a tab is 44 px apart from the first one, 22 px in from the strip's left
  const tab = place(s, (22 + k * 44) / 352, 18 / 36);
  await guest.click(tab.x, tab.y);
  await sleep(600);
  const h1 = await hash(guest, s);
  return done(h0 !== h1, { tab: k + 1, changed: h0 !== h1 }, [`browser tab ${k + 1}: strip changed ${h0 !== h1}`]);
}

/**
 * The Browser's tab strip is the top visible TVectorPanel directly under TSampleListForm.
 * Its nominal shape is 352 × 36; do not confuse it with the taller content panel below.
 */
function browserStrip(t) {
  const browser = childrenOfClass(t, [BROWSER]).find((c) => c.vis);
  if (!browser) throw new Error('the Browser (TSampleListForm) is not shown');
  const strip = childrenOfClass(t, ['TVectorPanel']).filter((c) => c.parent === browser.lid && c.vis && c.h > 0).sort((a, b) => a.y - b.y)[0];
  const r = strip ? absoluteRect(t, strip.lid) : null;
  if (!r) throw new Error('the Browser tab strip (the top-most TVectorPanel under the Browser) is not in the table');
  const aspect = 352 / 36;
  if (Math.abs(r.w / r.h - aspect) > 0.05 * aspect) throw new Error(`the Browser tab strip (lid ${strip.lid}) is ${r.w} x ${r.h}, not the 352 x 36 strip of the tabs`);
  return r;
}

/**
 * Probe slots 3, 6 and 7 on the actual strip. The inventory numbers eight equal
 * press positions (as in crash-hunt), not eight distinct icons. At the default
 * layout slot 3 hits the files icon, and slots 6 and 7 hit the cloud icon.
 */
export async function browserTabSlot(guest, slot) {
  const strip = browserStrip(await windowTable(guest));
  // Read both hashes without the mouse hovering over either tab.
  const caption = await guest.pointAt(strip.x + strip.w / 2, strip.y - strip.h / 4);
  const select = async (n) => {
    const p = place(strip, (n - 0.5) / 8, 0.5);
    await guest.click(p.x, p.y);
    await guest.move(caption);
    await sleep(600);
    return hash(guest, strip);
  };
  const before = await select(1);
  const after = await select(slot);
  const changed = before !== after;
  return done(changed, { slot, strip, changed }, [`browser slot ${slot}: strip changed ${changed}`]);
}

/**
 * the Mixer (TFXForm) is 500 guest px high at DPR 1 and 1000 at DPR 2, but its width is cut by the screen (3436 at DPR 1, 3029 at DPR 2): its parts are placed
 * by the height. mixAt: the place of a DPR 1 offset (dx from the Mixer's left, dy from its top, guest px) (Issue #1507)
 */
const MIXER_H1 = 500;
const mixAt = (mx, dx, dy) => placeH(mx, dx / MIXER_H1, dy / MIXER_H1);

/** a Mixer insert (slot k from 0): clicked; the mixer's insert area changes */
export async function mixerInsert(guest, k) {
  const mx = await childRect(guest, MIXER);
  if (!mx) throw new Error('the Mixer (TFXForm) is not shown');
  const area = boxH(mx, 100 / 500, 60 / 500, 2600 / 500, 400 / 500);
  // another slot is pressed first: a slot that is already selected (by the fader of its own slot) does not change its picture
  const other = mixAt(mx, 127 + 44 * (k === 0 ? 1 : 0), 120);
  await guest.click(other.x, other.y);
  await sleep(600);
  const h0 = await hash(guest, area);
  const slot = mixAt(mx, 127 + 44 * k, 120);
  await guest.click(slot.x, slot.y);
  await sleep(600);
  const h1 = await hash(guest, area);
  return done(h0 !== h1, { slot: k + 1, changed: h0 !== h1 }, [`insert ${k + 1}: area changed ${h0 !== h1}`]);
}

/** a Mixer fader (slot k from 0): dragged up by `dy`; the fader's area changes */
export async function mixerFader(guest, k, dy = 40) {
  const mx = await childRect(guest, MIXER);
  if (!mx) throw new Error('the Mixer (TFXForm) is not shown');
  const area = boxH(mx, (127 + 44 * k - 16) / 500, 236 / 500, 32 / 500, 44 / 500);
  const h0 = await hash(guest, area);
  await guest.drag(mixAt(mx, 127 + 44 * k, 258), mixAt(mx, 127 + 44 * k, 258 - dy), 10);
  await sleep(600);
  const h1 = await hash(guest, area);
  return done(h0 !== h1, { slot: k + 1, dy, changed: h0 !== h1 }, [`fader ${k + 1} dragged ${dy}: changed ${h0 !== h1}`]);
}

/** a top-level window opened by a key: it is new since the baseline (its class and title); closed again with Escape */
export async function openByKey(guest, name, cls) {
  const base = await openLids(guest);
  await guest.focusDesktop();
  await guest.key(...KEYS[name]);
  await sleep(1500);
  const { others } = await newWindows(guest, base);
  const w = others.find((x) => x.cls === cls) ?? null;
  return { w, base };
}

/** the Settings window (TMIDIForm, top-level) opened by a key (F10: the MIDI page; F11: the project credits): its rectangle, or null */
export async function settingsOpen(guest, key = 'F10') {
  const { w, base } = await openByKey(guest, key, SETTINGS);
  const left = await closeNew(guest, base);
  return done(!!w && left.length === 0, { key, title: w?.title ?? null, rect: w ? { x: w.x, y: w.y, w: w.w, h: w.h } : null }, [`${key}: ${w ? `${SETTINGS} "${w.title}" ${w.w}x${w.h}` : 'no Settings window'}`]);
}

/** the Settings window moved by its title (a drag of the caption row): the rectangle moves by the drag */
export async function settingsMove(guest, dx, dy) {
  const { w, base } = await openByKey(guest, 'F10', SETTINGS);
  if (!w) { await closeNew(guest, base); return done(false, {}, ['no Settings window']); }
  const before = { x: w.x, y: w.y, w: w.w, h: w.h };
  // the caption row: 300 px from the left and 12 px from the top at DPR 1 (a ratio of the settings window, 668 x 900 there)
  const grab = place(w, 300 / 668, 12 / 900);
  await guest.drag(grab, { x: grab.x + dx, y: grab.y + dy }, 12);
  await sleep(800);
  const now = await lidRect(guest, w.lid);
  await closeNew(guest, base);
  const ddx = now.x - before.x, ddy = now.y - before.y;
  const ok = Math.abs(ddx - dx) <= 2 && Math.abs(ddy - dy) <= 2 && now.w === before.w && now.h === before.h;
  return done(ok, { before, after: now, moved: { dx: ddx, dy: ddy }, asked: { dx, dy } }, [`settings moved by ${ddx},${ddy} (asked ${dx},${dy})`]);
}

/** the Settings window's bottom edge dragged down by `dy` guest px: the height grows by it; the width stays */
export async function settingsResize(guest, dy) {
  const { w, base } = await openByKey(guest, 'F10', SETTINGS);
  if (!w) { await closeNew(guest, base); return done(false, {}, ['no Settings window']); }
  const before = { x: w.x, y: w.y, w: w.w, h: w.h };
  await guest.drag({ x: w.x + w.w - 2, y: w.y + w.h - 2 }, { x: w.x + w.w - 2, y: w.y + w.h - 2 + dy }, 12);
  await sleep(800);
  const now = await lidRect(guest, w.lid);
  await closeNew(guest, base);
  const dh = now.h - before.h, dw = now.w - before.w;
  const ok = Math.abs(dh - dy) <= 3 && dw === 0;
  return done(ok, { before, after: now, dh, dw, asked: dy }, [`settings height ${dh} (asked ${dy}), width ${dw}`]);
}

/** a top-level window is closed with Escape: it is gone from the table */
export async function closeByEscape(guest, key, cls) {
  const { w, base } = await openByKey(guest, key, cls);
  if (!w) { await closeNew(guest, base); return done(false, {}, [`${key}: no ${cls}`]); }
  await guest.focusDesktop();
  await guest.escape();
  const gone = await waitGone(guest, [w.lid], 10000);
  await closeNew(guest, base);
  return done(gone, { key, closed: gone }, [`${key} ${cls}: closed by Escape ${gone}`]);
}

/** F12 closes all the windows that are open: only the main form is left in the table */
export async function f12CloseAll(guest, key) {
  const { w, base } = await openByKey(guest, key, cls_for(key));
  if (!w) { await closeNew(guest, base); return done(false, {}, [`${key}: nothing opened`]); }
  await guest.focusDesktop();
  await guest.key(...KEYS.F12);
  await sleep(1500);
  const left = (await guest.windows()).map((x) => x.cls);
  await closeNew(guest, base);
  const ok = !left.includes(w.cls) && left.length === 1;
  return done(ok, { key, left }, [`F12 after ${key}: top-level left ${left.join(', ')}`]);
}
function cls_for(key) {
  return { F8: PLUGIN_LIST, F10: SETTINGS, F11: SETTINGS }[key] ?? '';
}

/** the plugin list (TPlugListForm, top-level) by F8 or Alt+F8: it opens, at the size the table gives */
export async function pluginListOpen(guest, key = 'F8') {
  if (key === 'AltF8') {
    // the inventory's order: F8 first (its list is closed), then Alt+F8 (modifier Alt, no Alt key message)
    await guest.focusDesktop();
    await guest.key(...KEYS.F8);
    await sleep(1500);
    await closeNew(guest, await openLids(guest));
  }
  const base = await openLids(guest);
  await guest.focusDesktop();
  await guest.key(...KEYS.F8, key === 'AltF8' ? 1 : 0);
  await sleep(1500);
  const { others } = await newWindows(guest, base);
  const w = others.find((x) => x.cls === PLUGIN_LIST) ?? null;
  const left = await closeNew(guest, base);
  return done(!!w && left.length === 0, { key, rect: w ? { x: w.x, y: w.y, w: w.w, h: w.h } : null }, [`${key}: ${w ? `${PLUGIN_LIST} ${w.w}x${w.h}` : 'no plugin list'}`]);
}

/** the Piano roll (a child of the main form, class TEventEditForm, caption "Piano roll"): F7 opens it for the selected channel; Escape closes it */
export async function pianoRoll(guest, selectFirst = true) {
  if (selectFirst) await selectChannel(guest, 0);
  await guest.focusDesktop();
  await guest.key(...KEYS.F7);
  await sleep(1500);
  const open = await childTexts(guest, PLAYLIST, 'Piano roll');
  await guest.focusDesktop();
  await guest.escape();
  await sleep(800);
  const after = await childTexts(guest, PLAYLIST, 'Piano roll');
  return done(open.length > 0 && after.length === 0, { open: open.length, afterEscape: after.length, selectFirst }, [`piano roll: open ${open.length}, after Escape ${after.length}`]);
}

// ---- the Piano roll's notes (windows/piano-note-*, windows/piano/...) -----------------------------------------------------
// The note grid is the upper part of the Piano roll window: fractions of its rectangle (the keyboard is at its left, the toolbar above it, the Event editor below).
// The checks are the grid's pixels: the changed pixels between two pictures. Each scenario opens the Piano roll (F7) and closes it after its work (the scenarios share the page),
// and puts its note at a place of its own. The pointer rests outside the grid while a picture is read (a hovered grid draws differently).
const NOTE_GRID = { x: 0.1, y: 0.1, w: 0.88, h: 0.6 };
const NOTE_MIN_PX = 40;
const NOTE_AT = { add: [0.5, 0.45], pencil: [0.3, 0.5], select: [0.62, 0.4], move: [0.45, 0.6], delete: [0.55, 0.5], undo: [0.4, 0.4], redo: [0.4, 0.55] };
/** P selects Draw and E selects Select; Shift keeps typing-to-piano from intercepting them. */
const TOOL = { pencil: ['KeyP', 'p', 80], select: ['KeyE', 'e', 69] };

const noteGrid = (r) => box(r, NOTE_GRID.x, NOTE_GRID.y, NOTE_GRID.w, NOTE_GRID.h);
/** a rectangle around a place (fractions of the Piano roll): `left` and `right` of the width from the place, `half` of the height either side of it */
const around = (r, [fx, fy], left, right, half) => {
  const p = place(r, fx, fy);
  return { x: p.x - left * r.w, y: p.y - half * r.h, w: (left + right) * r.w, h: 2 * half * r.h };
};

/** the pointer rests outside the grid (near the bottom of the Piano roll, the Event editor) */
async function rest(guest, r) {
  const p = place(r, 0.02, 0.97);
  await guest.move(await guest.pointAt(p.x, p.y));
}

/** the picture once the grid stops changing (two reads 300 ms apart are the same; 12 reads at most), with the pointer resting outside the grid */
async function gridPicture(guest, r) {
  await rest(guest, r);
  let pic = await picture(guest);
  for (let i = 0; i < 12; i++) {
    await sleep(300);
    const next = await picture(guest);
    if (changedCount(pic, next, noteGrid(r)) === 0) return next;
    pic = next;
  }
  return pic;
}

/** the Piano roll shown: its rectangle, or F7 for channel 1 (selected first) when it is not; the Channel rack is shown first (the channel's selection needs it) */
async function noteRoll(guest) {
  const shown = findWin(await windowTable(guest), isPianoRoll);
  if (shown?.rect) return shown.rect;
  await ensureChannelRack(guest);
  await selectChannel(guest, 0);
  const w = await ensurePianoRoll(guest);
  if (!w?.rect) throw new Error('the Piano roll (TEventEditForm, "Piano roll") is not shown after F7');
  return w.rect;
}

/** Escape closes the Piano roll (3 presses at most); each one is waited for, so that the next scenario starts without it */
async function closeRoll(guest) {
  const open = async () => (await childTexts(guest, PLAYLIST, 'Piano roll')).length > 0;
  for (let i = 0; i < 3 && (await open()); i++) {
    await guest.focusDesktop();
    await guest.escape();
    for (let t = 0; t < 15 && (await open()); t++) await sleep(200);
  }
}

/** the work on the Piano roll: its rectangle is passed to `work`, and the Piano roll is closed after it (also when the work fails) */
async function withRoll(guest, work) {
  const r = await noteRoll(guest);
  try {
    return await work(r);
  } finally {
    await closeRoll(guest);
  }
}

/** a tool's key, pressed with the desk focused (the Piano roll is the active window once F7 has shown it) */
async function tool(guest, key) {
  await guest.focusDesktop();
  await shiftKey(guest, true);
  try {
    await guest.key(...key, 8);
  } finally {
    await shiftKey(guest, false);
  }
  await sleep(300);
}

/** a click on a place of the grid: the pictures before it and after it (700 ms on) */
async function gridClick(guest, r, at) {
  const before = await gridPicture(guest, r);
  const p = place(r, at[0], at[1]);
  await guest.click(p.x, p.y);
  await sleep(700);
  return { before, after: await gridPicture(guest, r) };
}

/** a click on the grid adds a note (the pencil): the grid's picture changes */
export async function pianoNoteAdd(guest) {
  return withRoll(guest, async (r) => {
    await tool(guest, TOOL.pencil);
    const { before, after } = await gridClick(guest, r, NOTE_AT.add);
    const n = changedCount(before, after, noteGrid(r));
    return done(n >= NOTE_MIN_PX, { at: NOTE_AT.add, changed: n }, [`a click at ${NOTE_AT.add}: ${n} px of the grid changed (need ${NOTE_MIN_PX})`]);
  });
}

/** Switch from Select to Draw: a click adds a note in the clicked column. */
export async function pianoPencilClick(guest) {
  return withRoll(guest, async (r) => {
    await tool(guest, TOOL.select);
    await tool(guest, TOOL.pencil);
    const g = noteGrid(r);
    const { before, after } = await gridClick(guest, r, NOTE_AT.pencil);
    const p = place(r, NOTE_AT.pencil[0], NOTE_AT.pencil[1]);
    const total = changedCount(before, after, g);
    const column = changedCount(before, after, { x: p.x - 0.03 * r.w, y: g.y, w: 0.08 * r.w, h: g.h });
    const ok = column >= NOTE_MIN_PX && column >= 0.8 * total;
    return done(ok, { at: NOTE_AT.pencil, total, column }, [`pencil click at ${NOTE_AT.pencil}: ${total} px of the grid changed, ${column} of them in the click's column`]);
  });
}

/** The Select tool (E) highlights the existing note without drawing anything along the drag path. */
export async function pianoSelectDrag(guest) {
  return withRoll(guest, async (r) => {
    const at = NOTE_AT.select;
    await tool(guest, TOOL.pencil);
    const first = await gridClick(guest, r, at);
    try {
      await tool(guest, TOOL.select);
      await guest.drag(place(r, at[0] - 0.04, at[1] - 0.03), place(r, at[0] + 0.05, at[1] + 0.03), 12);
      await sleep(800);
      const dragged = await gridPicture(guest, r);
      const diff = noteSelectionDiff(first.before, first.after, dragged, noteGrid(r));
      const ok = diff.highlighted >= NOTE_MIN_PX && diff.erased === 0 && diff.outside === 0;
      return done(ok, { at, ...diff }, [`select drag at ${at}: ${diff.highlighted}/${diff.note} note px highlighted, ${diff.erased} erased, ${diff.outside} changed outside the note`]);
    } finally {
      await tool(guest, TOOL.pencil);
    }
  });
}

/** a note dragged by 0.15 of the Piano roll's width: its old place is empty and the new place holds it (the click must have added the note first) */
export async function pianoNoteMove(guest) {
  return withRoll(guest, async (r) => {
    const g = noteGrid(r);
    const at = NOTE_AT.move;
    await tool(guest, TOOL.pencil);
    const { before, after: added } = await gridClick(guest, r, at);
    const addedPx = changedCount(before, added, g);
    const from = place(r, at[0] + 0.01, at[1]);
    await guest.drag(from, place(r, at[0] + 0.16, at[1]), 12);
    await sleep(800);
    const moved = await gridPicture(guest, r);
    const left = changedCount(added, moved, around(r, at, 0.01, 0.04, 0.03));
    const arrived = changedCount(added, moved, around(r, [at[0] + 0.15, at[1]], 0.01, 0.04, 0.03));
    const ok = addedPx >= NOTE_MIN_PX && left >= NOTE_MIN_PX && arrived >= NOTE_MIN_PX;
    return done(ok, { at, added: addedPx, left, arrived }, [`note at ${at}: added ${addedPx} px; dragged 0.15 of the width: old place changed ${left} px, new place ${arrived} px`]);
  });
}

/** a right-click on a note deletes it: the grid is the picture it was before the note */
export async function pianoNoteDelete(guest) {
  return withRoll(guest, async (r) => {
    const g = noteGrid(r);
    const at = NOTE_AT.delete;
    await tool(guest, TOOL.pencil);
    const { before, after: added } = await gridClick(guest, r, at);
    const p = place(r, at[0] + 0.01, at[1]);
    await guest.rightClick(p.x, p.y, 150);
    await sleep(800);
    const deleted = await gridPicture(guest, r);
    const addedPx = changedCount(before, added, g);
    const left = changedCount(before, deleted, g);
    const ok = addedPx >= NOTE_MIN_PX && left < NOTE_MIN_PX;
    return done(ok, { at, added: addedPx, left }, [`note at ${at}: added ${addedPx} px, after the right-click ${left} px differ from the picture before the note`]);
  });
}

/** Ctrl+Z after a note is added: the note is taken back (the grid is the picture before it) */
export async function pianoUndo(guest) {
  return withRoll(guest, async (r) => {
    const g = noteGrid(r);
    await tool(guest, TOOL.pencil);
    const { before, after: added } = await gridClick(guest, r, NOTE_AT.undo);
    await guest.ctrl('KeyZ', 'z', 90);
    await sleep(800);
    const undone = await gridPicture(guest, r);
    const n = changedCount(before, added, g);
    const reverted = changedCount(added, undone, g);
    const back = changedCount(before, undone, g);
    const ok = n >= NOTE_MIN_PX && reverted >= NOTE_MIN_PX && back < NOTE_MIN_PX;
    return done(ok, { at: NOTE_AT.undo, added: n, reverted, back }, [`undo: note added ${n} px, undone changed ${reverted} px, left ${back} px from the picture before`]);
  });
}

/** Redo is Edit > #1 (menus/item/edit-1): Ctrl+Y and Ctrl+Shift+Z did not redo a note on the Piano roll */
async function editRedo(guest) {
  await guest.focusDesktop();
  await openMenu(guest, 'Edit');
  await guest.key('ArrowDown', 'ArrowDown', 0x28);
  await sleep(150);
  await guest.key('Enter', 'Enter', 0x0d);
}

/** Ctrl+Z takes the added note back, Edit > #1 does it again: the grid is the picture with the note once more */
export async function pianoRedo(guest) {
  return withRoll(guest, async (r) => {
    const g = noteGrid(r);
    await tool(guest, TOOL.pencil);
    const { before, after: added } = await gridClick(guest, r, NOTE_AT.redo);
    await guest.ctrl('KeyZ', 'z', 90);
    await sleep(800);
    const undone = await gridPicture(guest, r);
    await editRedo(guest);
    await sleep(800);
    const redone = await gridPicture(guest, r);
    const n = changedCount(before, added, g);
    const back = changedCount(before, undone, g);
    const again = changedCount(undone, redone, g);
    const same = changedCount(added, redone, g);
    const ok = n >= NOTE_MIN_PX && back < NOTE_MIN_PX && again >= NOTE_MIN_PX && same < NOTE_MIN_PX;
    return done(ok, { at: NOTE_AT.redo, added: n, back, again, same }, [`redo: note added ${n} px, undone left ${back} px, redone changed ${again} px, differs from the note's picture by ${same} px`]);
  });
}

/** the Playlist's right-click: a drop-down opens on the grid */
export async function playlistMenu(guest) {
  const pl = await childRect(guest, PLAYLIST);
  const s = await playlistScale(guest);
  const base = await openLids(guest);
  await guest.rightClick(pl.x + 20 * s, pl.y + 60 * s, 1000);
  await sleep(800);
  const { pops } = await newWindows(guest, base);
  const left = await closeNew(guest, base);
  return done(pops.length >= 1 && left.length === 0, { drops: pops.length, pop: pops[0] ? { w: pops[0].w, h: pops[0].h } : null }, [`playlist right-click: ${pops.length} drop-down(s)`]);
}

/** the TEdgeBrowser child under the Browser is shown (the web content of the Browser panel) */
export async function browserWebChild(guest) {
  const t = await windowTable(guest);
  const c = childrenOfClass(t, ['TEdgeBrowser'])[0] ?? null;
  const r = c ? absoluteRect(t, c.lid) : null;
  return done(!!c, { rect: r, shown: c ? c.vis : null }, [c ? `TEdgeBrowser child ${r.w}x${r.h}, shown ${c.vis}` : 'no TEdgeBrowser child in the table']);
}

/** a Mixer fader raised by 40 px and then lowered by 40 px: the picture changes on the raise and again on the lower */
export async function mixerFaderRoundTrip(guest, k) {
  const mx = await childRect(guest, MIXER);
  if (!mx) throw new Error('the Mixer (TFXForm) is not shown');
  const area = boxH(mx, (127 + 44 * k - 16) / 500, 236 / 500, 32 / 500, 44 / 500);
  const h0 = await hash(guest, area);
  await guest.drag(mixAt(mx, 127 + 44 * k, 258), mixAt(mx, 127 + 44 * k, 218), 10);
  await sleep(600);
  const h1 = await hash(guest, area);
  await guest.drag(mixAt(mx, 127 + 44 * k, 218), mixAt(mx, 127 + 44 * k, 258), 10);
  await sleep(600);
  const h2 = await hash(guest, area);
  const raised = h0 !== h1, lowered = h1 !== h2;
  return done(raised && lowered, { slot: k + 1, raised, lowered }, [`fader ${k + 1}: raised ${raised}, lowered ${lowered}`]);
}

/** the plugin list closed with Escape, then opened again by F8: both the close and the open are seen in the table */
export async function reopenPlugin(guest) {
  const a = await closeByEscape(guest, 'F8', PLUGIN_LIST);
  const b = await pluginListOpen(guest, 'F8');
  const ok = a.ok === true && b.ok === true;
  return done(ok, { closed: a.results, opened: b.results }, [...a.notes, ...b.notes]);
}

/** the Settings window closed with F10 and Escape, then opened again by F10 */
export async function reopenSettings(guest) {
  const a = await closeByEscape(guest, 'F10', SETTINGS);
  const b = await settingsOpen(guest, 'F10');
  const ok = a.ok === true && b.ok === true;
  return done(ok, { closed: a.results, opened: b.results }, [...a.notes, ...b.notes]);
}

/**
 * the Event editor (the Piano roll, TEventEditForm): a wheel over it moves its view, so its picture changes. The wheel goes 15 notches to one end first, so that the
 * 3 notches back have room to move (the Piano roll may be left at the end of its range by an earlier scenario). Its picture is read twice before the wheel (it must be
 * still: an animation would change it by itself). Escape closes it.
 */
export async function eventValue(guest) {
  await selectChannel(guest, 0);
  const pr = await pianoRollCentre(guest);
  if (!pr) return done(false, {}, ['no Piano roll (F7)']);
  await wheelAt(guest, pr.x, pr.y, 15, 0, -120);
  await sleep(800);
  const h0 = await hash(guest, pr.rect);
  await sleep(600);
  const still = (await hash(guest, pr.rect)) === h0;
  await wheelAt(guest, pr.x, pr.y, 3, 0, 120);
  await sleep(1000);
  const h1 = await hash(guest, pr.rect);
  await guest.focusDesktop();
  await guest.escape();
  await sleep(800);
  const changed = still && h0 !== h1;
  return done(changed, { still, changed, point: { x: pr.x, y: pr.y } }, [`event editor (Piano roll) wheel: picture still ${still}, changed by the wheel ${changed}`]);
}

/**
 * the Event editor (the Piano roll) closed by its own close button: the one at the right end of its caption bar (a TNewCaption child; the buttons sit at 88-100 %
 * of the caption's width, the close is the last one). The Piano roll is gone from the table after the click.
 */
export async function eventClose(guest) {
  await selectChannel(guest, 0);
  await ensurePianoRoll(guest);
  const t = await windowTable(guest);
  const pr = childrenOfClass(t, [PLAYLIST]).find((x) => x.vis && /^Piano roll/.test(x.text ?? '')) ?? null;
  const cap = pr ? childrenOfClass(t, ['TNewCaption']).find((x) => x.vis && x.parent === pr.lid && x.w > 10 && x.h > 6) ?? null : null;
  if (!pr || !cap) {
    if (pr) { await guest.focusDesktop(); await guest.escape(); }
    return done(false, { piano: !!pr, caption: !!cap }, [`event editor close: Piano roll ${pr ? 'shown' : 'not shown'}, caption bar ${cap ? 'found' : 'not found'}`]);
  }
  const r = absoluteRect(t, cap.lid);
  const x = r.x + r.w * 0.98, y = r.y + r.h * 0.5;
  await guest.click(x, y);
  const gone = await waitChildGone(guest, pr.lid, 10000);
  return done(gone, { lid: pr.lid, point: { x, y }, gone }, [`event editor (Piano roll) closed by its close button at ${Math.round(x)},${Math.round(y)}: ${gone}`]);
}

/** the Piano roll's lid, its parent's lid, its rectangle and its caption bar's (the visible ones), or null when no Piano roll is shown */
async function pianoRollPlace(guest) {
  const t = await windowTable(guest);
  const pr = childrenOfClass(t, [PLAYLIST]).find((x) => x.vis && /^Piano roll/.test(x.text ?? '')) ?? null;
  if (!pr) return null;
  const cap = childrenOfClass(t, ['TNewCaption']).find((x) => x.vis && x.parent === pr.lid && x.w > 10 && x.h > 6) ?? null;
  return { lid: pr.lid, parent: pr.parent, rect: absoluteRect(t, pr.lid), cap: cap ? absoluteRect(t, cap.lid) : null };
}

/**
 * a caption button's place: `dx` px from the caption's right end at DPR 1 (scaled by the caption's height, CAPTION_H1 at DPR 1), on the caption's middle line. The
 * buttons of the Piano roll are "—" 49 px, "□" 30 px, "×" 11 px from the right end.
 */
const captionPoint = (cap, dx) => ({ x: cap.x + cap.w - dx * (cap.h / CAPTION_H1), y: cap.y + cap.h / 2 });

/**
 * the Piano roll is closed: Escape first; if it stays, its own "×" (the caption's last button) closes it. True when its window is gone from the table's children.
 */
async function closePianoRoll(guest) {
  await guest.focusDesktop();
  await guest.escape();
  await sleep(800);
  const left = await pianoRollPlace(guest);
  if (!left) return true;
  if (left.cap) {
    const x = captionPoint(left.cap, 11);
    await guest.click(x.x, x.y);
  }
  return waitChildGone(guest, left.lid, 10000);
}

/**
 * the Piano roll (the Event editor) minimized by the first button from the right of its caption bar, "—" (its hint is "Captionize"): the window rolls up to the
 * caption bar, so its rectangle shrinks to the bar (392 x 31 guest px at DPR 1; the size it starts at depends on the run). The rolled-up window is closed by closePianoRoll.
 */
export async function eventMinimize(guest) {
  await selectChannel(guest, 0);
  await ensurePianoRoll(guest);
  const before = await pianoRollPlace(guest);
  if (!before?.cap) {
    if (before) await closePianoRoll(guest);
    return done(false, { piano: !!before }, [`piano roll minimize: Piano roll ${before ? 'shown, caption bar not found' : 'not shown'}`]);
  }
  const p = captionPoint(before.cap, 49);
  await guest.click(p.x, p.y);
  await sleep(1200);
  const after = await pianoRollPlace(guest);
  const rolled = !!after?.rect && after.rect.h > 0 && after.rect.h < before.rect.h / 4 && after.rect.w < before.rect.w;
  const closed = await closePianoRoll(guest);
  const size = (r) => (r ? `${r.w}x${r.h}` : 'gone');
  return done(rolled && closed, { point: p, before: before.rect, after: after?.rect ?? null, rolled, closed }, [`piano roll minimized by "—" at ${Math.round(p.x)},${Math.round(p.y)}: ${size(before.rect)} to ${size(after?.rect)}, closed ${closed}`]);
}

/**
 * the Piano roll (the Event editor) maximized by the "□" button of its caption bar (the second from the right, 30 px from the right end at DPR 1): the window fills the
 * main form (MAIN_FORM, the desk). The rectangles before and after the click are read from the window table; the Piano roll is closed after the check.
 */
export async function eventMaximize(guest) {
  await selectChannel(guest, 0);
  await ensurePianoRoll(guest);
  const before = await pianoRollPlace(guest);
  if (!before?.cap) {
    if (before) await closePianoRoll(guest);
    return done(false, { piano: !!before }, [`piano roll maximize: Piano roll ${before ? 'shown, caption bar not found' : 'not shown'}`]);
  }
  const main = (await windowTable(guest)).top.find((w) => w.cls === MAIN_FORM) ?? null;
  const p = captionPoint(before.cap, 30);
  // the button's picture: the pointer is rested outside it, then placed on it; a button that takes the pointer draws itself highlighted (its picture changes)
  const button = { x: p.x - 8, y: before.cap.y, w: 16, h: before.cap.h };
  await rest(guest, before.rect);
  const h0 = await hash(guest, button);
  await guest.move(await guest.pointAt(p.x, p.y));
  await sleep(600);
  const hovered = (await hash(guest, button)) !== h0;
  await guest.click(p.x, p.y);
  await sleep(1200);
  const after = await pianoRollPlace(guest);
  const closed = await closePianoRoll(guest);
  const desk = main ? { x: main.x, y: main.y, w: main.w, h: main.h } : null;
  const size = (r) => (r ? `${r.x},${r.y} ${r.w}x${r.h}` : 'gone');
  const filled = !!after?.rect && !!desk && Math.abs(after.rect.x - desk.x) <= 2 && Math.abs(after.rect.y - desk.y) <= 2 && Math.abs(after.rect.w - desk.w) <= 2 && Math.abs(after.rect.h - desk.h) <= 2;
  return done(filled && closed, { point: p, hovered, parent: before.parent, before: before.rect, after: after?.rect ?? null, desk, filled, closed }, [`piano roll "□" at ${Math.round(p.x)},${Math.round(p.y)}: highlighted on hover ${hovered}; child of ${before.parent}; ${size(before.rect)} to ${size(after?.rect)}; desk ${size(desk)}; filled ${filled}, closed ${closed}`]);
}

/**
 * the plugin list (F8, TPlugListForm): ArrowDown moves its selected row, so the list's picture changes. Its picture is read twice before the key (it must be still: a
 * caret or an animation would change it by itself). Escape closes the list.
 */
export async function pluginValue(guest) {
  const base = await openLids(guest);
  await press(guest, 'F8', 1500);
  const { others } = await newWindows(guest, base);
  const w = others.find((x) => x.cls === PLUGIN_LIST) ?? null;
  if (!w) {
    const left = await closeNew(guest, base);
    return done(false, { left: left.length }, ['F8: no plugin list']);
  }
  const area = rect(w.x, w.y, w.w, w.h);
  const h0 = await hash(guest, area);
  await sleep(600);
  const still = (await hash(guest, area)) === h0;
  await guest.key(...KEYS.ArrowDown);
  await sleep(800);
  const h1 = await hash(guest, area);
  const left = await closeNew(guest, base);
  const changed = still && h1 !== h0;
  return done(changed && left.length === 0, { still, changed }, [`plugin list: picture still ${still}, changed by ArrowDown ${changed}`]);
}

/**
 * The Welcome window (top-level, TWelcomeWizard) at first idle, read from the window table with no input sent. The table is read every 300 ms for up to 30 s after
 * the idle. The usage-data box (TGDPRModule) is looked for among all child windows, as startProject does, not only under the Welcome window.
 */
export async function welcomeAtStart(guest) {
  const { state } = await waitStable(guest, 180000);
  if (state !== 'engine-idle') return { state, welcome: null, usagePrompt: false };
  const welcome = await waitTable(guest, async (t) => t.top.find((w) => w.cls === WELCOME && w.w > 0 && w.h > 0) ?? null, 30000);
  const usagePrompt = childrenOfClass(await windowTable(guest), [GDPR]).some((c) => c.vis);
  return { state, welcome, usagePrompt };
}

/**
 * The demo rows are drawn inside one grid, not separate windows: the "Load a demo project" module (TDemoSongsModule, under the Welcome window) is the grid's parent
 * (TQuickStringGrid) in the window table. The "Start a new project" module has its own grid and is not read. Only that grid's picture is read, to observe its selection.
 */
export async function welcomeValue(guest, { welcome, usagePrompt }) {
  if (usagePrompt) await noThanks(guest);
  const t = await windowTable(guest);
  const demo = subtree(t, welcome.lid).find((c) => c.cls === 'TDemoSongsModule' && c.vis);
  const grid = demo && t.children.find((c) => c.parent === demo.lid && c.cls === 'TQuickStringGrid' && c.vis);
  if (!grid) return done(false, {}, ['Welcome demo list is not shown in the window table']);

  const area = absoluteRect(t, grid.lid);
  await guest.focusDesktop();
  const initial = await hash(guest, area);
  await sleep(600);
  const still = (await hash(guest, area)) === initial;
  await guest.key(...KEYS.ArrowDown);
  await sleep(800);
  const changed = (await hash(guest, area)) !== initial;
  await guest.key(...KEYS.ArrowUp);
  await sleep(800);
  const restored = (await hash(guest, area)) === initial;
  const shown = (await windowTable(guest)).top.some((w) => w.lid === welcome.lid && w.cls === WELCOME);
  return done(still && changed && restored && shown, { gridLid: grid.lid, still, changed, restored, shown },
    [`Welcome demo list: still ${still}, ArrowDown changed the selection ${changed}, ArrowUp restored it ${restored}, Welcome still shown ${shown}`]);
}
