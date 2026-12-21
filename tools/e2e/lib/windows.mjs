// The window operations and the window checks of the windows area (Issue #1490). A person's actions are real mouse and key events (lib/guest.mjs); the checks read the
// window table (deskDumpBase64) and the picture's hash of a part of a window (pixelHashRegion). The places are the window table's rectangles plus the offsets inside a
// window (guest px, measured on the 3840 x 2160 guest picture; the guest picture is the same size at every DPR).
import { absoluteRect, childrenOfClass, subtree } from './dump.mjs';
import { closeNew, GDPR, MAIN_FORM, newWindows, openLids, openMenu, picture, pixelHashRegion, POPUP, waitGone, waitTable, windowTable } from './common.mjs';
import { noThanks, sleep, waitStable, WELCOME } from './flow.mjs';
import { box, boxH, place, placeH } from './layout.mjs';
import { decodePngRgba } from './perceptual.mjs';
import { changedCount, clipRect, noteSelectionDiff, regionHash } from './picture.mjs';
import { ensureChannelRack, ensurePianoRoll, ensurePlaylist, findWin, isPianoRoll, pianoRollCentre, shiftKey, waitFor, wheelAt } from './input.mjs';

export const RACK = 'TStepSeqForm';
export const PLAYLIST = 'TEventEditForm';
export const MIXER = 'TFXForm';
export const BROWSER = 'TSampleListForm';
export const SETTINGS = 'TMIDIForm';
export const PLUGIN_LIST = 'TPlugListForm';

/** the keys, as Guest.key takes them (code, key, Windows virtual key) */
export const KEYS = { F6: ['F6', 'F6', 117], F7: ['F7', 'F7', 118], F8: ['F8', 'F8', 119], F10: ['F10', 'F10', 121], F11: ['F11', 'F11', 122], F12: ['F12', 'F12', 123], Escape: ['Escape', 'Escape', 27], ArrowUp: ['ArrowUp', 'ArrowUp', 38], ArrowDown: ['ArrowDown', 'ArrowDown', 40], Delete: ['Delete', 'Delete', 46] };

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

// These offsets were measured on the 4k-dpr1 guest picture. Locate each
// control relative to the actual caption, popup or scroller, not the desktop.
function controlRect(t, parent, cls) {
  const control = t.children.find((c) => c.parent === parent && c.cls === cls && c.vis && c.w > 0 && c.h > 0);
  if (!control) throw new Error(`${cls} is not shown under window ${parent}`);
  return absoluteRect(t, control.lid);
}

const offset = (r, s, x, y) => ({ x: r.x + x * s, y: r.y + y * s });
const clickAt = (guest, p) => guest.click(p.x, p.y);
const moveTo = async (guest, p) => guest.move(await guest.pointAt(p.x, p.y));

// Sample what is presented on screen. At 4k-dpr1 the screenshot and the
// guest use the same pixel scale; clipping avoids transferring the whole desk.
export async function presented(guest, r) {
  const d = await guest.desk();
  const clip = { x: Math.round(d.x + r.x), y: Math.round(d.y + r.y), width: Math.round(r.w), height: Math.round(r.h), scale: 1 };
  const { data } = await guest.send('Page.captureScreenshot', { format: 'png', clip });
  const { width: w, height: h, rgba: bytes } = decodePngRgba(Buffer.from(data, 'base64'));
  return { w, h, bytes, stride: w * 4 };
}

const frameRect = (pic) => rect(0, 0, pic.w, pic.h);
export async function presentedHash(guest, r) {
  const pic = await presented(guest, r);
  return regionHash(pic, frameRect(pic));
}

async function frontRack(guest) {
  const w = await ensureChannelRack(guest);
  if (!w?.rect) throw new Error('the Channel rack is not shown after F6');
  const caption = controlRect(await windowTable(guest), w.lid, 'TNewCaption');
  const title = place(caption, 0.58, 0.5);
  await clickAt(guest, title);
  return { rack: w.rect, caption, title, scale: w.rect.w / 499 };
}

async function rackMenuItem(guest, at, scale, x, y) {
  const base = await openLids(guest);
  await guest.rightClick(at.x, at.y, 200);
  const menu = await waitTable(guest, async (t) => t.top.find((w) => w.cls === POPUP && !base.has(w.lid) && w.h > y * scale), 3000);
  if (!menu) throw new Error(`no Channel rack menu containing an item at offset ${x},${y}`);
  await clickAt(guest, offset(menu, scale, x, y));
  return menu;
}

/** Solo is the first item of the LED's menu; only the other channels go dark. */
export async function rackSolo(guest) {
  const { rack, title, scale } = await frontRack(guest);
  const target = place(rack, RACK_LAYOUT.ledX, rowY(0));
  const led = (row) => box(rack, RACK_LAYOUT.ledX - 5 / 499, rowY(row) - 5 / 246, 10 / 499, 10 / 246);
  const lit = async (row) => {
    const { bytes } = await presented(guest, led(row));
    for (let i = 0; i < bytes.length; i += 4) {
      if (bytes[i + 1] > bytes[i] + 45 && bytes[i + 1] > bytes[i + 2] + 45) return true;
    }
    return false;
  };
  const toggle = async () => {
    await rackMenuItem(guest, target, scale, 35, 12);
    await moveTo(guest, title);
  };
  const before = await lit(0) && await lit(1);
  if (!before) return done(false, {}, ['Solo: expected both template channels to start with their LEDs lit']);
  await toggle();
  const changed = Boolean(await waitFor(async () => await lit(0) && !await lit(1), 3000));
  await toggle();
  const restored = Boolean(await waitFor(async () => await lit(0) && await lit(1), 3000));
  return done(changed && restored, { changed, restored }, [`Solo: the other LED changed while the soloed LED stayed lit ${changed}; restored ${restored}`]);
}

/** Delete the last template channel, then undo so the other rack tests keep all five rows. */
export async function rackRemove(guest) {
  const { rack, title, scale } = await frontRack(guest);
  const name = place(rack, RACK_LAYOUT.nameX, rowY(4));
  const label = box(rack, 114 / 499, rowY(4) - 5 / 246, 72 / 499, 10 / 246);
  const before = await presentedHash(guest, label);
  const menu = await rackMenuItem(guest, name, scale, 36, 274); // Delete... in the channel menu's first column.
  const dialog = await waitTable(guest, async (t) => t.top.find((w) => w.cls === 'TMsgForm' && w.title === 'Confirm'), 4000);
  if (!dialog) return done(false, {}, ['Delete: no Confirm dialog appeared']);
  // OK is a painted button in the dialog, not a separate child window.
  await clickAt(guest, place(dialog, 240 / 355, 180 / 207));
  if (!await waitGone(guest, [dialog.lid], 4000)) return done(false, {}, ['Delete: the Confirm dialog stayed open']);
  await moveTo(guest, title);
  if (!await waitGone(guest, [menu.lid], 4000)) return done(false, {}, ['Delete: the channel menu stayed open after confirmation']);
  const shorter = await waitTable(guest, async (t) => t.children.find((w) => w.cls === RACK && w.vis && w.h < rack.h), 4000);
  const missing = await presentedHash(guest, label);
  const removed = Boolean(shorter && Math.abs(rack.h - shorter.h - 30 * scale) <= 2 && before !== missing);
  await guest.ctrl('KeyZ', 'z', 90);
  const full = await waitTable(guest, async (t) => t.children.find((w) => w.cls === RACK && w.vis && w.h === rack.h), 4000);
  const restored = Boolean(full && await waitFor(async () => missing !== await presentedHash(guest, label), 4000));
  return done(removed && restored, { removed, restored, height: rack.h, afterDelete: shorter?.h ?? null },
    [`Delete: fifth row disappeared ${removed} (rack ${rack.h} → ${shorter?.h ?? rack.h}px); undo restored the row ${restored}`]);
}

/** The caption's graph button opens the per-step velocity editor for the selected row. */
export async function rackGraphEditor(guest) {
  const { rack, caption, title, scale } = await frontRack(guest);
  const button = offset(caption, scale, 435, 12);
  const shown = (t) => t.children.find((w) => w.cls === 'TGraphEditorForm' && w.vis && w.w > 0 && w.h > 0);
  if (shown(await windowTable(guest))) {
    await clickAt(guest, button);
    if (!await waitTable(guest, async (t) => !shown(t), 3000)) return done(false, {}, ['Graph editor was already visible and did not close']);
  }
  const step = rackPoint(rack, 0, 0);
  const row = rowStepsRect(rack, 0);
  await clickAt(guest, place(rack, 203 / 499, rowY(0))); // The row selector is immediately left of the steps.
  await moveTo(guest, title);
  await sleep(400);
  const before = await presentedHash(guest, row);
  await clickAt(guest, step); // Give the velocity graph a step to edit.
  await clickAt(guest, button);
  const graph = await waitTable(guest, async (t) => {
    const w = shown(t);
    return w && absoluteRect(t, w.lid);
  }, 3000);
  if (!graph) {
    await clickAt(guest, step);
    return done(false, {}, ['The graph button did not show TGraphEditorForm']);
  }
  const column = box(graph, 0, 0, 1 / 16, 0.9);
  await moveTo(guest, title);
  await sleep(400);
  const initial = await presentedHash(guest, column);
  const still = initial === await presentedHash(guest, column);
  await guest.drag(place(graph, 0.5 / 16, 0.12), place(graph, 0.5 / 16, 0.5));
  await moveTo(guest, title);
  await sleep(400);
  const changed = still && Boolean(await waitFor(async () => initial !== await presentedHash(guest, column), 3000));
  await clickAt(guest, button);
  const closed = await waitTable(guest, async (t) => !shown(t), 3000);
  if (closed) await clickAt(guest, step);
  await moveTo(guest, title);
  await sleep(400);
  const restored = closed && Boolean(await waitFor(async () => before === await presentedHash(guest, row), 3000));
  return done(changed && restored, { graph, still, changed, restored },
    [`TGraphEditorForm opened; first velocity column still ${still}, value changed by drag ${changed}; rack restored ${restored}`]);
}

/** F6 opens the step sequencer, which is hosted by the Channel rack. */
export async function stepOpen(guest) {
  const shown = (t) => t.children.find((w) => w.cls === RACK && w.vis && w.w > 0 && w.h > 0);
  if (shown(await windowTable(guest))) {
    await press(guest, 'F6');
    if (!await waitTable(guest, async (t) => !shown(t), 3000)) return done(false, {}, ['F6 did not hide the Channel rack for the starting state']);
  }
  await press(guest, 'F6');
  const rack = await waitTable(guest, async (t) => shown(t), 3000);
  return done(Boolean(rack), { rack }, [rack ? `F6 showed ${rack.cls} (lid ${rack.lid}, ${rack.w}×${rack.h})` : `F6 did not show ${RACK}`]);
}

/** Switch tools explicitly. The marquee must highlight the clip rather than paint other cells. */
export async function playlistTool(guest, select) {
  const w = await ensurePlaylist(guest);
  if (!w?.rect) throw new Error('the Playlist is not shown after F5');
  const t = await windowTable(guest);
  const caption = controlRect(t, w.lid, 'TNewCaption');
  const scroll = controlRect(t, w.lid, 'TQuickScroller');
  const s = caption.h / CAPTION_H1;
  const title = place(caption, 0.4, 0.5);
  await clickAt(guest, title);
  const pencil = offset(caption, s, 66, 12);
  const marquee = offset(caption, s, 192, 12);
  const tools = rect(pencil.x - 10 * s, pencil.y - 10 * s, marquee.x - pencil.x + 20 * s, 20 * s);
  const icon = (p) => rect(p.x - pencil.x, 0, 20 * s, 20 * s);
  const icons = async () => {
    await moveTo(guest, title);
    await sleep(450);
    return presented(guest, tools);
  };
  const sample = async () => {
    await moveTo(guest, title);
    await sleep(500);
    return presented(guest, grid);
  };
  const switched = (a, b) => [pencil, marquee].every((p) => changedCount(a, b, icon(p)) > 0);
  // Bar 3 on track 10, below the tracks exercised by the clip-place scenarios.
  const point = offset(scroll, s, 160, 500);
  const from = offset(scroll, s, 110, 464);
  const to = offset(scroll, s, 235, 514);
  const grid = rect(from.x, from.y, to.x - from.x, 60 * s);
  const cell = rect(16 * s, 6 * s, 100 * s, 52 * s);
  const min = 100 * s * s;
  await clickAt(guest, marquee);
  const selectMode = await icons();
  await clickAt(guest, pencil);
  const drawMode = await icons();
  const empty = await sample();
  const drawChosen = switched(selectMode, drawMode);
  await clickAt(guest, point);
  const drawn = await sample();
  const placed = changedCount(empty, drawn, cell);
  let selectChosen = false, selection = null;
  if (select && placed >= min) {
    await clickAt(guest, marquee);
    selectChosen = switched(drawMode, await icons());
    const beforeDrag = await sample();
    await guest.drag(from, to);
    const afterDrag = await sample();
    selection = noteSelectionDiff(empty, beforeDrag, afterDrag, frameRect(empty));
    await clickAt(guest, pencil);
  }
  if (placed >= min) {
    // The click snaps to the grid. Erase from inside the clip, not at the snapped left edge.
    const inside = offset(scroll, s, 190, 500);
    await guest.click(inside.x, inside.y, { button: 'right' });
  }
  let left;
  const cleaned = await waitFor(async () => {
    const cleanup = noteSelectionDiff(empty, drawn, await sample(), cell);
    left = cleanup.note - cleanup.erased;
    // The track's active styling can persist: require the temporary clip's
    // pixels to disappear, not that all pixels around it are identical again.
    return left <= placed * 0.1;
  }, 4000);
  const selected = !select || (selectChosen && selection?.highlighted >= min && selection.outside < min);
  return done(drawChosen && placed >= min && selected && cleaned === true, { drawChosen, placed, selectChosen, selection, left },
    [`Draw chosen ${drawChosen}, clip cell changed ${placed}px; Select chosen ${selectChosen}, highlighted ${selection?.highlighted ?? 0}px; cleanup left ${left}px`]);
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

/**
 * Finds the vertical highlight band [firstRow, lastRow] (relative to popRect.y) painted inside a popup menu
 * after pressing ArrowDown (scanlines where at least 25% of the popup width changed by > 4 RGB levels).
 * When Row 0 (Undo) is enabled, ArrowDown #1 highlights Row 0 directly under the top border (firstRow < bandH * 0.7).
 * When Row 0 is disabled and skipped, ArrowDown #1 lands on Row 1 (firstRow >= bandH * 0.7).
 */
export function menuHighlightBand(before, after, popRect) {
  const c = clipRect(before, popRect);
  if (c === null || before.w !== after.w || before.h !== after.h) return null;
  const [x0, y0, x1, y1] = c;
  const minChanged = Math.max(8, Math.floor((x1 - x0) * 0.25));
  let firstRow = -1;
  let lastRow = -1;
  for (let y = y0; y < y1; y++) {
    let diff = 0;
    for (let x = x0; x < x1; x++) {
      const i = y * before.stride + 4 * x;
      const j = y * after.stride + 4 * x;
      const d = Math.max(
        Math.abs(before.bytes[i] - after.bytes[j]),
        Math.abs(before.bytes[i + 1] - after.bytes[j + 1]),
        Math.abs(before.bytes[i + 2] - after.bytes[j + 2]),
      );
      if (d > 4) diff++;
    }
    if (diff >= minChanged) {
      const rel = y - y0;
      if (firstRow < 0) firstRow = rel;
      lastRow = rel;
    }
  }
  if (firstRow < 0) return null;
  const bandH = lastRow - firstRow + 1;
  return { firstRow, lastRow, bandH, atTop: firstRow < bandH * 0.7 };
}

/**
 * Decides whether Edit > ArrowDown #1 landed on an enabled Undo item (requiring a second ArrowDown
 * to select Redo) or already landed on Redo because Row 0 (Undo) was disabled and skipped.
 * Fails closed if the menu highlight band could not be observed.
 */
export function needsSecondDownForRedo(band) {
  if (!band || typeof band.atTop !== 'boolean') {
    throw new Error('cannot determine Edit > Redo position without a menu highlight band');
  }
  return band.atTop;
}

async function editMenuPopup(guest, base) {
  return waitTable(guest, async (t) => {
    const pops = t.top.filter((w) => !base.has(w.lid) && w.cls === POPUP).sort((a, b) => a.lid - b.lid);
    return pops.length ? pops[pops.length - 1] : null;
  }, 2000);
}

/**
 * Invokes Edit > Redo (Ctrl+Y and Ctrl+Shift+Z do not redo a note on the Piano roll).
 * FL Studio's Edit drop-down (TQuickPopupMenuWindow) renders disabled items in place and ArrowDown skips them:
 * on shared pages with prior undo history (e.g. after windows/piano-note-delete), ArrowDown #1 highlights Row 0
 * ("Undo ...") so Redo is #2; on standalone pages with empty undo history, ArrowDown #1 skips disabled Row 0 and
 * lands directly on Row 1 ("Redo ..."). Fails closed if the Edit drop-down or highlight cannot be read.
 */
export async function editRedo(guest) {
  const base = await openLids(guest);
  await guest.focusDesktop();
  await openMenu(guest, 'Edit');
  const pop = await editMenuPopup(guest, base);
  if (!pop) throw new Error('the Edit drop-down (TQuickPopupMenuWindow) did not open');
  await sleep(150);
  const beforeDown = await picture(guest);
  await guest.key('ArrowDown', 'ArrowDown', 0x28);
  let band = null;
  for (let i = 0; i < 5; i++) {
    await sleep(150);
    band = menuHighlightBand(beforeDown, await picture(guest), pop);
    if (band !== null) break;
  }
  if (band === null) {
    await guest.escape();
    await waitGone(guest, [pop.lid], 3000);
    throw new Error('the Edit drop-down highlight did not appear after ArrowDown');
  }
  const extraDown = needsSecondDownForRedo(band);
  let secondBand = null;
  if (extraDown) {
    await guest.key('ArrowDown', 'ArrowDown', 0x28);
    const maxRow1Start = band.lastRow + Math.ceil(band.bandH * 0.6);
    for (let i = 0; i < 5; i++) {
      await sleep(150);
      const cur = menuHighlightBand(beforeDown, await picture(guest), pop);
      if (cur !== null && cur.firstRow > band.firstRow) {
        secondBand = cur;
        break;
      }
    }
    if (secondBand === null || secondBand.firstRow > maxRow1Start) {
      await guest.escape();
      await waitGone(guest, [pop.lid], 3000);
      throw new Error(`Edit > Redo row did not highlight after second ArrowDown (row0=${band.firstRow}..${band.lastRow}, next=${secondBand ? `${secondBand.firstRow}..${secondBand.lastRow}` : 'none'})`);
    }
  }
  await guest.key('Enter', 'Enter', 0x0d);
  return { downs: extraDown ? 2 : 1, band, secondBand };
}

/** Ctrl+Z takes the added note back, Edit > Redo does it again: the grid is the picture with the note once more */
export async function pianoRedo(guest) {
  return withRoll(guest, async (r) => {
    const g = noteGrid(r);
    await tool(guest, TOOL.pencil);
    const { before, after: added } = await gridClick(guest, r, NOTE_AT.redo);
    await guest.ctrl('KeyZ', 'z', 90);
    await sleep(800);
    const undone = await gridPicture(guest, r);
    const redo = await editRedo(guest);
    await sleep(800);
    const redone = await gridPicture(guest, r);
    const n = changedCount(before, added, g);
    const back = changedCount(before, undone, g);
    const again = changedCount(undone, redone, g);
    const same = changedCount(added, redone, g);
    const ok = n >= NOTE_MIN_PX && back < NOTE_MIN_PX && again >= NOTE_MIN_PX && same < NOTE_MIN_PX;
    return done(
      ok,
      { at: NOTE_AT.redo, added: n, back, again, same, redoDowns: redo.downs },
      [`redo: note added ${n} px, undone left ${back} px, redone changed ${again} px (Edit Down x${redo.downs}), differs from the note's picture by ${same} px`],
    );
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

// ---- the Playlist's tools, clips, track names, zoom, snap, marker and range (Issue #1663) ------------------------------------------------
// The places are guest px at DPR 1, scaled by the caption's height (playlistScale). The tool buttons are in the Playlist's caption (Draw 66, Delete 113 and
// Select 192 px from its left); a bar is 60 px wide from x 282 and a track 48 px high from y 78, a cell is 56 x 44 of that box. A scenario empties the cells it
// uses before it starts and after it ends (clearCells), so the scenarios that share the Playlist's page do not depend on the order they run in.
const PL_TOOL = { draw: 66, erase: 113, select: 192 };
const PL_MIN_PX = 200;
const centre = (r) => ({ x: r.x + r.w / 2, y: r.y + r.h / 2 });

/** the Playlist (shown by F5 when it is not): its rectangle, its scale and the places of its parts */
async function playlistFrame(guest) {
  const w = await ensurePlaylist(guest);
  if (!w?.rect) throw new Error('the Playlist (TEventEditForm) is not shown after F5');
  const cap = controlRect(await windowTable(guest), w.lid, 'TNewCaption');
  const s = cap.h / CAPTION_H1;
  const pl = w.rect;
  return {
    s,
    pl,
    title: place(cap, 0.4, 0.5),
    tool: (off) => ({ x: cap.x + off * s, y: cap.y + 12 * s }),
    icon: (off) => rect(cap.x + (off - 10) * s, cap.y, 20 * s, cap.h),
    cell: (t, b) => ({ x: pl.x + (300 + 60 * b) * s, y: pl.y + (100 + 48 * t) * s }),
    cellBox: (t, b) => rect(pl.x + (282 + 60 * b) * s, pl.y + (78 + 48 * t) * s, 56 * s, 44 * s),
    ruler: (b) => rect(pl.x + (276 + 60 * b) * s, pl.y + 40 * s, 48 * s, 18 * s),
    grid: rect(pl.x + 280 * s, pl.y + 60 * s, 1200 * s, 520 * s),
  };
}

/** the Playlist's picture with the pointer on its caption (a hovered cell draws differently; the caption is not in the grid) */
async function parked(guest, f) {
  await moveTo(guest, f.title);
  await sleep(300);
  return picture(guest);
}

/** a caption button is pressed; true when its icon's picture changes, that is the tool was another one before */
async function chooseTool(guest, f, off) {
  const before = await parked(guest, f);
  await clickAt(guest, f.tool(off));
  await sleep(500);
  const after = await parked(guest, f);
  return changedCount(before, after, f.icon(off)) > 0;
}

/** a click on a cell (track t, bar b) with the tool in use: the Draw tool places a clip there */
async function clickCell(guest, f, t, b) {
  await clickAt(guest, f.cell(t, b));
  await sleep(700);
}

/** the cells are emptied with the Delete tool, then the Draw tool is chosen again: the state the scenarios start from and leave */
async function clearCells(guest, f, cells) {
  await chooseTool(guest, f, PL_TOOL.erase);
  for (const [t, b] of cells) {
    await clickAt(guest, centre(f.cellBox(t, b)));
    await sleep(500);
  }
  await chooseTool(guest, f, PL_TOOL.draw);
}

/** a marquee with the Select tool: from the empty cell before the clip (track t, bar b) to the cell after it; the clip is selected */
async function marqueeOver(guest, f, t, b) {
  const box = f.cellBox(t, b);
  await guest.drag({ x: box.x - 30 * f.s, y: box.y - 20 * f.s }, { x: box.x + box.w + 10 * f.s, y: box.y + box.h + 6 * f.s }, 12);
  await sleep(700);
}

/** Ctrl + wheel notches over a guest point: Control goes down first (the engine reads the Control state from its own key messages) */
async function ctrlWheel(guest, p, notches, deltaY) {
  const c = await guest.pointAt(p.x, p.y);
  await guest.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', code: 'ControlLeft', key: 'Control', windowsVirtualKeyCode: 0xa2, nativeVirtualKeyCode: 0xa2, modifiers: 2 });
  try {
    for (let i = 0; i < notches; i++) {
      await guest.send('Input.dispatchMouseEvent', { type: 'mouseWheel', x: c.x, y: c.y, deltaX: 0, deltaY, modifiers: 2, pointerType: 'mouse' });
      await sleep(300);
    }
  } finally {
    await guest.send('Input.dispatchKeyEvent', { type: 'keyUp', code: 'ControlLeft', key: 'Control', windowsVirtualKeyCode: 0xa2, nativeVirtualKeyCode: 0xa2, modifiers: 0 });
    await sleep(300);
  }
}

/** the pixels of a rectangle that differ from its corner pixel by more than a little (the ink of a name against its background) */
function inkCount(pic, r) {
  const c = clipRect(pic, r);
  if (c === null) return 0;
  const [x0, y0, x1, y1] = c;
  const base = y0 * pic.stride + 4 * x0;
  let n = 0;
  for (let y = y0; y < y1; y++) {
    for (let x = x0; x < x1; x++) {
      const i = y * pic.stride + 4 * x;
      if (Math.abs(pic.bytes[i] - pic.bytes[base]) + Math.abs(pic.bytes[i + 1] - pic.bytes[base + 1]) + Math.abs(pic.bytes[i + 2] - pic.bytes[base + 2]) > 60) n++;
    }
  }
  return n;
}

/** Erase tool: a click with the Delete tool (the ⊘ in the caption) removes the clip that the Draw tool placed in the cell */
export async function playlistToolErase(guest) {
  const f = await playlistFrame(guest);
  const cell = f.cellBox(4, 3);
  try {
    await clearCells(guest, f, [[4, 3]]);
    const before = await parked(guest, f);
    await clickCell(guest, f, 4, 3);
    const placed = await parked(guest, f);
    const chosen = await chooseTool(guest, f, PL_TOOL.erase);
    await clickAt(guest, f.cell(4, 3));
    await sleep(700);
    const erased = await parked(guest, f);
    const drawn = changedCount(before, placed, cell), removed = changedCount(placed, erased, cell), residue = changedCount(before, erased, cell);
    const ok = chosen && drawn >= PL_MIN_PX && removed >= PL_MIN_PX && residue < drawn / 2;
    return done(ok, { chosen, drawn, removed, residue }, [`erase tool (chosen ${chosen}) on track 5 bar 4: clip drawn ${drawn} px, removed ${removed} px, left ${residue} px`]);
  } finally {
    await clearCells(guest, f, [[4, 3]]);
  }
}

/** Clip move: a clip placed on track 5 bar 4 is dragged by its middle to bar 8 (the Draw tool moves a clip under the pointer): the old cell is emptied and the new cell is filled */
export async function playlistClipMove(guest) {
  const f = await playlistFrame(guest);
  try {
    await clearCells(guest, f, [[4, 3], [4, 7]]);
    const before = await parked(guest, f);
    await clickCell(guest, f, 4, 3);
    const placed = await parked(guest, f);
    await guest.drag(centre(f.cellBox(4, 3)), centre(f.cellBox(4, 7)), 12);
    await sleep(700);
    const moved = await parked(guest, f);
    const left = changedCount(placed, moved, f.cellBox(4, 3)), arrived = changedCount(before, moved, f.cellBox(4, 7));
    const ok = left >= PL_MIN_PX && arrived >= PL_MIN_PX;
    return done(ok, { left, arrived }, [`clip dragged from bar 4 to bar 8: old cell changed ${left} px, new cell ${arrived} px`]);
  } finally {
    await clearCells(guest, f, [[4, 3], [4, 7]]);
  }
}

/** Clip delete: a clip selected by the Select tool's marquee is removed by the Delete key; the clip's cell is read before, after the placing and after the key */
export async function playlistClipDelete(guest) {
  const f = await playlistFrame(guest);
  const cell = f.cellBox(1, 1);
  try {
    await clearCells(guest, f, [[1, 1]]);
    const before = await parked(guest, f);
    await clickCell(guest, f, 1, 1);
    const placed = await parked(guest, f);
    await chooseTool(guest, f, PL_TOOL.select);
    await marqueeOver(guest, f, 1, 1);
    const selected = await parked(guest, f);
    await guest.key(...KEYS.Delete);
    await sleep(700);
    const removed = await parked(guest, f);
    const drawn = changedCount(before, placed, cell), chosen = changedCount(placed, selected, cell);
    const gone = changedCount(selected, removed, cell), residue = changedCount(before, removed, cell);
    const ok = drawn >= PL_MIN_PX && chosen >= 50 && gone >= PL_MIN_PX && residue < drawn / 2;
    return done(ok, { drawn, chosen, gone, residue }, [`clip drawn ${drawn} px, selected by the marquee ${chosen} px, Delete removed ${gone} px, left ${residue} px`]);
  } finally {
    await clearCells(guest, f, [[1, 1]]);
  }
}

/**
 * Track name: a click on a track's name moves the track's marker (a frame at the grid's left edge) to that track's row. Track 2 is clicked first, so that the
 * click on track 4 moves the frame from row 2 to row 4; the name is read as ink on its background.
 */
export async function playlistTrack(guest) {
  const f = await playlistFrame(guest);
  const name = (t) => ({ x: f.pl.x + 187 * f.s, y: f.pl.y + (77 + 48 * t) * f.s });
  const frame = (t) => rect(f.pl.x + 266 * f.s, f.pl.y + (68 + 48 * t) * f.s, 14 * f.s, 40 * f.s);
  const label = (t) => rect(f.pl.x + 166 * f.s, f.pl.y + (66 + 48 * t) * f.s, 52 * f.s, 22 * f.s);
  await clickAt(guest, name(1));
  await sleep(600);
  const before = await parked(guest, f);
  await clickAt(guest, name(3));
  await sleep(600);
  const after = await parked(guest, f);
  const arrived = changedCount(before, after, frame(3)), left = changedCount(before, after, frame(1));
  const ink = inkCount(after, label(3));
  const ok = arrived >= 20 && left >= 20 && ink >= 20;
  return done(ok, { arrived, left, ink }, [`track 4 name clicked: the frame moved to track 4 (${arrived} px) and off track 2 (${left} px); name ink ${ink} px`]);
}

/**
 * Zoom: Ctrl + wheel (2 notches) over the grid changes the bars' width, so the grid's picture changes. The wheel does not take the zoom back (a Ctrl + wheel down
 * after a zoom in changes nothing), so the zoom stays for the rest of the page. ID order runs the Playlist scenarios that place clips by their bars before this one.
 */
export async function playlistZoom(guest) {
  const f = await playlistFrame(guest);
  const before = await parked(guest, f);
  await ctrlWheel(guest, f.cell(8, 10), 2, -120);
  const zoomed = await parked(guest, f);
  const changed = changedCount(before, zoomed, f.grid);
  return done(changed >= PL_MIN_PX, { changed }, [`Ctrl + wheel (2 notches) over the grid: ${changed} px changed`]);
}

/** Snap: the snap drop-down (Line) in the main form's toolbar is opened and the item below is chosen: its label changes; the first item is chosen again */
export async function playlistSnap(guest) {
  const main = (await windowTable(guest)).top.find((w) => w.cls === MAIN_FORM);
  if (!main) throw new Error('the main form (TFruityLoopsMainForm) is not in the table');
  const box = rect(main.x + 555, main.y + 50, 62, 22);
  const park = async () => {
    await moveTo(guest, { x: box.x - 300, y: box.y + box.h / 2 });
    await sleep(300);
    return picture(guest);
  };
  const choose = async (key) => {
    await clickAt(guest, centre(box));
    await sleep(700);
    await guest.key(...KEYS[key]);
    await sleep(250);
    await guest.key('Enter', 'Enter', 13);
    await sleep(700);
  };
  // the box takes the focus by the click and its list is closed again, so the first picture has the same focus as the ones after a choice
  await clickAt(guest, centre(box));
  await sleep(700);
  await guest.escape();
  await sleep(700);
  const before = await park();
  await choose('ArrowDown');
  const moved = await park();
  const changed = changedCount(before, moved, box);
  await choose('ArrowUp');
  const back = changedCount(before, await park(), box);
  const ok = changed >= 20 && back < 20;
  return done(ok, { changed, back }, [`snap: the label changed ${changed} px on the item below; back to the first item ${back < 20}`]);
}

/** Marker: a click on the ruler at bar 6: the ruler's picture changes at that bar (the changed pixels of the ruler strip) */
export async function playlistMarker(guest) {
  const f = await playlistFrame(guest);
  const box = f.ruler(5);
  const p = { x: f.pl.x + 600 * f.s, y: f.pl.y + 49 * f.s };
  const before = await parked(guest, f);
  await clickAt(guest, p);
  await sleep(700);
  const after = await parked(guest, f);
  const flag = changedCount(before, after, box);
  const ok = flag >= 20;
  return done(ok, { flag }, [`ruler click at bar 6: the ruler's picture changed ${flag} px`]);
}

/** Range selection: a marquee over a clip selects it (the clip's picture changes to the selected colour); the clip is removed afterwards */
export async function playlistRange(guest) {
  const f = await playlistFrame(guest);
  const cell = f.cellBox(1, 1);
  try {
    await clearCells(guest, f, [[1, 1]]);
    const before = await parked(guest, f);
    await clickCell(guest, f, 1, 1);
    const placed = await parked(guest, f);
    await chooseTool(guest, f, PL_TOOL.select);
    await marqueeOver(guest, f, 1, 1);
    const selected = await parked(guest, f);
    const drawn = changedCount(before, placed, cell), chosen = changedCount(placed, selected, cell);
    const ok = drawn >= PL_MIN_PX && chosen >= 50;
    return done(ok, { drawn, chosen }, [`clip drawn ${drawn} px; the marquee over it changed ${chosen} px of its cell`]);
  } finally {
    await clearCells(guest, f, [[1, 1]]);
  }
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
 * the target rectangle a maximized window should fill (guest px): for a child window (`parentLid != null`), its direct parent's absolute rectangle
 * (e.g. FL Studio's TWPControl workspace right of the Browser and below the Toolbar); for a top-level window (`parentLid == null`), the main form
 * (`MAIN_FORM`, the desk). Returns null (fail-closed) when the target window is missing, hidden, or has zero area.
 */
export function maximizeWorkspaceRect(table, parentLid) {
  if (!table) return null;
  if (parentLid != null) {
    const child = table.children?.find((c) => c.lid === parentLid);
    if (child && !child.vis) return null;
    const r = absoluteRect(table, parentLid);
    return r && r.w > 0 && r.h > 0 ? r : null;
  }
  const main = table.top?.find((w) => w.cls === MAIN_FORM) ?? null;
  return main && main.w > 0 && main.h > 0 ? { x: main.x, y: main.y, w: main.w, h: main.h } : null;
}

/** true when `actual` matches `target` on all four coordinates within `tol` guest px (and `target` has positive area) */
export function rectFillsTarget(actual, target, tol = 2) {
  return (
    !!actual &&
    !!target &&
    target.w > 0 &&
    target.h > 0 &&
    Math.abs(actual.x - target.x) <= tol &&
    Math.abs(actual.y - target.y) <= tol &&
    Math.abs(actual.w - target.w) <= tol &&
    Math.abs(actual.h - target.h) <= tol
  );
}

/**
 * the Piano roll (the Event editor) maximized by the "□" button of its caption bar (the second from the right, 30 px from the right end at DPR 1): the window fills its
 * parent workspace (`absoluteRect(t, before.parent)`, i.e. TWPControl right of the Browser and below the Toolbar; `MAIN_FORM` for a top-level window). The rectangles
 * before and after the click are read from the window table; the Piano roll is closed after the check.
 */
export async function eventMaximize(guest) {
  await selectChannel(guest, 0);
  await ensurePianoRoll(guest);
  const before = await pianoRollPlace(guest);
  if (!before?.cap) {
    if (before) await closePianoRoll(guest);
    return done(false, { piano: !!before }, [`piano roll maximize: Piano roll ${before ? 'shown, caption bar not found' : 'not shown'}`]);
  }
  const table = await windowTable(guest);
  const main = table.top.find((w) => w.cls === MAIN_FORM) ?? null;
  const workspace = maximizeWorkspaceRect(table, before.parent);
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
  const filled = rectFillsTarget(after?.rect, workspace);
  return done(
    filled && closed,
    { point: p, hovered, parent: before.parent, before: before.rect, after: after?.rect ?? null, workspace, desk, filled, closed },
    [`piano roll "□" at ${Math.round(p.x)},${Math.round(p.y)}: highlighted on hover ${hovered}; child of ${before.parent}; ${size(before.rect)} to ${size(after?.rect)}; workspace ${size(workspace)}; desk ${size(desk)}; filled ${filled}, closed ${closed}`],
  );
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

// ---- the Piano roll's snap, zoom and chord (windows/piano/snap, zoom, chord) -----------------------------------------------------
// The snap magnet is 54 px from the caption's left at a 23 px caption height (DPR 1); the Main and Bar rows of its popup are at 0.03 and 0.84 of its height.
// The zoom is Ctrl + wheel over the grid's centre (ctrlWheel). The chord tool is the menu bar's Tools (five ArrowDown, Enter); its window is TPRChordToolForm.
const SNAP_MAGNET = 54;
const SNAP_MAIN = 0.03;
const SNAP_BAR = 0.84;
const SNAP_MIN_PX = 40;
const ZOOM_AT = [0.5, 0.45];
const ZOOM_MIN_PX = 1000;
const CHORD_DOWNS = 5;
const CHORD_MIN_PX = 500;
const TOOL_CHORD_CLS = 'TPRChordToolForm';
const CHORD = { start: [0.5, 0.847], generate: [0.5, 0.106], accept: [0.95, 0.965] };

/** the snap drop-down: its magnet in the Piano roll's caption is clicked and the row (a fraction of the popup's height) chosen; true when the popup closes */
async function choosePianoSnap(guest, cap, row) {
  const base = await openLids(guest);
  await guest.click(cap.x + SNAP_MAGNET * (cap.h / CAPTION_H1), cap.y + cap.h / 2);
  const pop = await waitFor(async () => (await newWindows(guest, base)).pops[0], 5000);
  if (!pop) return false;
  await guest.click(pop.x + pop.w / 2, pop.y + pop.h * row);
  return waitGone(guest, [pop.lid], 5000);
}

/** Main → Bar: the snap changes the grid's picture; Main takes it back, and the grid is the picture it was */
export async function pianoSnap(guest) {
  return withRoll(guest, async (r) => {
    const cap = (await pianoRollPlace(guest))?.cap;
    if (!cap || !(await choosePianoSnap(guest, cap, SNAP_MAIN))) return done(false, {}, ['could not select Main in the Piano roll snap menu']);
    const g = noteGrid(r);
    const before = await gridPicture(guest, r);
    if (!(await choosePianoSnap(guest, cap, SNAP_BAR))) return done(false, {}, ['could not select Bar in the Piano roll snap menu']);
    const changed = changedCount(before, await gridPicture(guest, r), g);
    const main = await choosePianoSnap(guest, cap, SNAP_MAIN);
    const restored = main && changedCount(before, await gridPicture(guest, r), g) < NOTE_MIN_PX;
    return done(changed >= SNAP_MIN_PX && restored, { changed, restored }, [`Main → Bar snap: ${changed} grid px changed (need ${SNAP_MIN_PX}); Main restored the grid: ${restored}`]);
  });
}

/** Ctrl + wheel (3 notches) over the grid's centre zooms it: the grid's picture changes; the wheel back takes the zoom out again */
export async function pianoZoom(guest) {
  return withRoll(guest, async (r) => {
    const g = noteGrid(r);
    const p = place(r, ZOOM_AT[0], ZOOM_AT[1]);
    const before = await gridPicture(guest, r);
    await ctrlWheel(guest, p, 3, -120);
    await sleep(800);
    const n = changedCount(before, await gridPicture(guest, r), g);
    await ctrlWheel(guest, p, 3, 120);
    return done(n >= ZOOM_MIN_PX, { at: ZOOM_AT, changed: n }, [`Ctrl + wheel (3 notches) over the grid at ${ZOOM_AT}: ${n} px of the grid changed (need ${ZOOM_MIN_PX})`]);
  });
}

/** the count of the engine's failed loads of python312.dll (LoadLibraryW 126) in its log: a count, since the log keeps its last 50000 lines and its length stops growing */
const pythonLoadFailures = async (guest) => Number(await guest.ev(`window.__app.engineLog().filter((line) => line.includes('LoadLibraryW 126') && /python312\\.dll/i.test(line)).length`)) || 0;

/** the Tools menu (the menu bar), five ArrowDown and Enter: the chord progression tool's window (TPRChordToolForm), or null when its drop-down does not open */
async function openChordTool(guest) {
  await guest.focusDesktop();
  const base = await openLids(guest);
  await openMenu(guest, 'Tools');
  if (!(await newWindows(guest, base)).pops.length) return null;
  for (let i = 0; i < CHORD_DOWNS; i++) { await guest.key(...KEYS.ArrowDown); await sleep(250); }
  await guest.key('Enter', 'Enter', 13);
  return waitFor(() => guest.findWindow((w) => w.cls === TOOL_CHORD_CLS && !base.has(w.lid)), 10000);
}

/** the windows shown since the baseline, as "class (title)" (a drop-down or any other new window) */
async function unexpectedSince(guest, base) {
  const { pops, others } = await newWindows(guest, base);
  return [...pops, ...others].map((w) => `${w.cls} (${w.title})`);
}

/**
 * Start creating, Generate and Accept in the chord progression editor: the editor closes without an error dialog, and the grid changes once the tool is gone.
 * Generate loads the Python runtime (python312.dll); a loader error there fails the scenario at once.
 */
export async function pianoChord(guest) {
  return withRoll(guest, async (r) => {
    const g = noteGrid(r);
    const before = await gridPicture(guest, r);
    const base = await openLids(guest);
    const loadsBefore = await pythonLoadFailures(guest);
    try {
      const tool = await openChordTool(guest);
      if (!tool) return done(false, {}, ['the chord progression tool (TPRChordToolForm) did not open']);
      await guest.click(tool.x + CHORD.start[0] * tool.w, tool.y + CHORD.start[1] * tool.h);
      const editor = await waitFor(() => guest.findWindow((w) => w.lid === tool.lid && w.h > tool.h), 10000);
      if (!editor) return done(false, {}, ['the chord progression editor did not open']);
      const clickEditor = ([fx, fy]) => guest.click(editor.x + fx * editor.w, editor.y + fy * editor.h);
      const editorLids = await openLids(guest);
      await clickEditor(CHORD.generate);
      await sleep(3000);
      const state = (await guest.state())?.state;
      if ((await pythonLoadFailures(guest)) > loadsBefore) return done(false, { state }, ['the chord tool could not load its Python runtime (python312.dll, LoadLibraryW 126): no chord notes are made (#1802)']);
      const unexpected = await unexpectedSince(guest, editorLids);
      if (state !== 'engine-idle' || unexpected.length) {
        return done(false, { state, unexpected }, [`Generate: engine ${state}; unexpected windows: ${unexpected.join(', ') || 'none'}`]);
      }
      await clickEditor(CHORD.accept);
      const closed = await waitGone(guest, [tool.lid], 10000);
      const errors = await unexpectedSince(guest, editorLids);
      if (!closed || errors.length || !(await pianoRollPlace(guest))) {
        return done(false, { closed, unexpected: errors }, [`Accept: editor closed ${closed}; unexpected windows: ${errors.join(', ') || 'none'}; Piano roll shown ${!!(await pianoRollPlace(guest))}`]);
      }
      const n = changedCount(before, await gridPicture(guest, r), g);
      return done(n >= CHORD_MIN_PX, { changed: n }, [`Generate and Accept: ${n} grid px changed after closing the editor (need ${CHORD_MIN_PX})`]);
    } finally {
      const { others } = await newWindows(guest, base);
      const tool = others.find((w) => w.cls === TOOL_CHORD_CLS);
      if (tool) {
        await closeNew(guest, new Set([...base, tool.lid]));
        const t = await windowTable(guest);
        const cap = t.children.find((c) => c.parent === tool.lid && c.cls === 'TNewCaption' && c.vis);
        if (cap) {
          const p = captionPoint(absoluteRect(t, cap.lid), 11);
          await guest.click(p.x, p.y);
          await waitGone(guest, [tool.lid], 5000);
        }
      } else await closeNew(guest, base);
    }
  });
}
