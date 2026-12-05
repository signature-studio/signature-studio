// The window operations and the window checks of the windows area (Issue #1490). A person's actions are real mouse and key events (lib/guest.mjs); the checks read the
// window table (deskDumpBase64) and the picture's hash of a part of a window (pixelHashRegion). The places are the window table's rectangles plus the offsets inside a
// window (guest px, measured on the 3840 x 2160 guest picture; the guest picture is the same size at every DPR).
import { absoluteRect, childrenOfClass } from './dump.mjs';
import { closeNew, menuBarRect, menuLabelPlace, newWindows, openLids, openMenu, picture, pixelHashRegion, waitGone, windowTable } from './common.mjs';
import { sleep } from './flow.mjs';
import { box, boxH, place, placeH } from './layout.mjs';
import { dropDown, ensurePianoRoll, findWin, pianoRollCentre, waitFor, wheelAt } from './input.mjs';
import { changedPixels, regionHash } from './picture.mjs';

export const RACK = 'TStepSeqForm';
export const PLAYLIST = 'TEventEditForm';
export const MIXER = 'TFXForm';
export const BROWSER = 'TSampleListForm';
export const SETTINGS = 'TMIDIForm';
export const PLUGIN_LIST = 'TPlugListForm';

/** the keys, as Guest.key takes them (code, key, Windows virtual key) */
export const KEYS = { F6: ['F6', 'F6', 117], F7: ['F7', 'F7', 118], F8: ['F8', 'F8', 119], F10: ['F10', 'F10', 121], F11: ['F11', 'F11', 122], F12: ['F12', 'F12', 123], Escape: ['Escape', 'Escape', 27], ArrowDown: ['ArrowDown', 'ArrowDown', 40], Enter: ['Enter', 'Enter', 13] };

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
 * the DPI scale of the Playlist now (Issue #1507): its caption (a TNewCaption "Playlist ...", 23 guest px high at DPR 1, 46 at DPR 2) over 23. The Playlist's own
 * size is cut by the screen at DPR 2 (2969 x 2078 at DPR 1, 2095 x 1996 at DPR 2), so it is not the scale; its top-left and offsets are.
 */
const PLAYLIST_CAPTION_H1 = 23;
export async function playlistScale(guest) {
  const t = await windowTable(guest);
  const cap = childrenOfClass(t, ['TNewCaption']).find((c) => c.vis && c.text.startsWith('Playlist'));
  const r = cap ? absoluteRect(t, cap.lid) : null;
  if (!r) throw new Error('the Playlist caption (TNewCaption "Playlist ...") is not shown in the table');
  return r.h / PLAYLIST_CAPTION_H1;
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

// the riff machine (Piano roll > TOOLS > Riff machine, the window "Piano roll - riff machine"): the ArrowDown presses on the TOOLS drop-down (as r15-riff-machine-open).
// Accept puts the riff's notes into the Piano roll and closes the window; Escape closes it without them (the control). The Accept button is the riff window's lower right
// corner as a fraction of the window (not yet verified on the current HEAD: the first run's picture decides it).
const RIFF_DOWNS = 4;
const RIFF_ACCEPT = { fx: 0.958, fy: 0.953 };
// the changed pixels of the Piano roll's rectangle that count as notes added: an Accept must change at least this many, and the control (Escape) fewer
// (not yet measured on the current HEAD: adjust it from the first run's numbers, and record them in the PR)
const RIFF_MIN_PIXELS = 300;

/** the picture once it is still: two reads of the rectangle's hash 300 ms apart are the same; at the limit `still` is false (the picture is read either way) */
async function stillPicture(guest, r, ms = 4000) {
  const t0 = Date.now();
  let pic = await picture(guest);
  let h = regionHash(pic, r);
  for (;;) {
    await sleep(300);
    pic = await picture(guest);
    const h2 = regionHash(pic, r);
    if (h2 === h) return { pic, still: true };
    if (Date.now() - t0 >= ms) return { pic, still: false };
    h = h2;
  }
}

/**
 * one run of the riff machine from TOOLS: Accept (accept true) or Escape. The pointer rests on the TOOLS label (over the menu bar, not the grid) for both reads of the
 * Piano roll's picture, which are taken before the menu opens and 3 s after the window closed. Every early exit closes the windows that are new (closeNew).
 */
async function riffOnce(guest, pr, tools, accept) {
  const park = await guest.pointAt(tools.x, tools.y);
  await guest.move(park);
  const before = await stillPicture(guest, pr.rect);
  const base = await openLids(guest);
  await openMenu(guest, 'Tools');
  const pop = await waitFor(async () => dropDown(await windowTable(guest), base), 6000);
  if (!pop) { await closeNew(guest, base); return { opened: false, still: before.still, gone: false, changed: 0, label: null }; }
  for (let i = 0; i < RIFF_DOWNS; i++) { await guest.key(...KEYS.ArrowDown); await sleep(250); }
  await guest.key(...KEYS.Enter);
  const riff = await waitFor(async () => findWin(await windowTable(guest), (w) => !w.child && w.vis !== false && !base.has(w.lid) && /riff/i.test(w.label ?? '')), 15000);
  if (!riff) { await closeNew(guest, base); return { opened: false, still: before.still, gone: false, changed: 0, label: null }; }
  if (accept) {
    const at = place(riff.rect, RIFF_ACCEPT.fx, RIFF_ACCEPT.fy);
    await guest.click(at.x, at.y);
  } else {
    await guest.focusDesktop();
    await guest.escape();
  }
  const gone = await waitGone(guest, [riff.lid], 10000);
  await closeNew(guest, base);
  await sleep(3000);
  await guest.move(park);
  const after = await stillPicture(guest, pr.rect);
  return { opened: true, still: before.still && after.still, gone, changed: changedPixels(before.pic, after.pic, pr.rect), label: riff.label };
}

/**
 * the riff machine (Issue #1674): the control (Escape: the Piano roll must change by fewer than RIFF_MIN_PIXELS pixels), then Accept (the notes stay: at least
 * RIFF_MIN_PIXELS pixels change in the Piano roll's rectangle). Both pictures are settled before the reads. The engine is engine-idle after.
 */
export async function riffNotes(guest) {
  await selectChannel(guest, 0);
  const pr = await pianoRollCentre(guest);
  if (!pr) return done(false, {}, ['no Piano roll (F7)']);
  const bar = menuBarRect(await windowTable(guest));
  if (!bar) return done(false, {}, ['the menu bar (TNewMenu) is not in the window table']);
  const tools = menuLabelPlace(bar, 'Tools');
  const control = await riffOnce(guest, pr, tools, false);
  const accept = await riffOnce(guest, pr, tools, true);
  const state = (await guest.state())?.state ?? null;
  const ok = control.opened && control.gone && control.still && control.changed < RIFF_MIN_PIXELS
    && accept.opened && accept.gone && accept.still && accept.changed >= RIFF_MIN_PIXELS && state === 'engine-idle';
  const counts = { control: { changed: control.changed, gone: control.gone, still: control.still }, accept: { changed: accept.changed, gone: accept.gone, still: accept.still }, state };
  return done(ok, counts, [`riff machine control (Escape): opened ${control.opened}, closed ${control.gone}, picture still ${control.still}, changed ${control.changed} px (must stay under ${RIFF_MIN_PIXELS})`,
    `riff machine (Accept): opened ${accept.opened}, closed ${accept.gone}, picture still ${accept.still}, changed ${accept.changed} px (need ${RIFF_MIN_PIXELS}); engine ${state}`]);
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
