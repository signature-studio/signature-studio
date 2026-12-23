// topbar/view-lower-probe (Issue #3000): presses each icon of the top bar's lower row (y 41-82) once, left to right, and records what the press changed. The icons are the blocks of
// rowBlocks (_view-button.mjs) that are 29 to 33 px wide and 30 px high or more, whatever run they stand in (viewIcons stops at the first run). Before and after a press the windows
// shown (the top-level ones and the visible children: class, title, rectangle) and the picture are read. The windows a press opened are closed with Escape (ESCAPES times at most),
// then by a second click on the same centre. A window it closed is brought back by a second click, or by the shortcut of its class (SHORTCUTS) when the click does not bring it back.
// What is not shown as before is written in the note of the icon. A probe: it covers no feature and has no expectFail. ok needs at least one icon, and every icon pressed and recorded.
import { defineScenario } from '../../lib/scenario.mjs';
import { absoluteRect } from '../../lib/dump.mjs';
import { picture, windowTable } from '../../lib/common.mjs';
import { NEUTRAL, rest } from '../../lib/audio.mjs';
import { isEngineStopped, sleep } from '../../lib/flow.mjs';
import { changedCount } from '../../lib/picture.mjs';
import { rowBlocks } from './_view-button.mjs';

const LOWER_ROW = ['lower', 41, 82];
const ICON_MIN = 29, ICON_MAX = 33, ICON_MIN_HEIGHT = 30;
const SETTLE_MS = 1200, ESCAPE_MS = 500, ESCAPES = 2;
/** the shortcut that shows a window a click closed, by the window's class: the Browser (TSampleListForm) is shown by Alt+F8 */
const SHORTCUTS = { TSampleListForm: { label: 'Alt+F8', code: 'F8', key: 'F8', vk: 0x77 } };

/** the lower row's icons: the blocks 29 to 33 px wide and 30 px high or more, left to right, each with its index (0 is the first) and its centre (guest px) */
function lowerIcons(pic) {
  const blocks = rowBlocks(pic, LOWER_ROW).blocks.filter((b) => {
    const w = b.x1 - b.x0;
    return w >= ICON_MIN && w <= ICON_MAX && b.y1 - b.y0 >= ICON_MIN_HEIGHT;
  });
  return blocks.map((b, index) => ({ index, x0: b.x0, x1: b.x1, y0: b.y0, y1: b.y1, cx: Math.floor((b.x0 + b.x1) / 2), cy: Math.floor((b.y0 + b.y1) / 2) }));
}

/** the windows the table shows (the top-level ones and the visible children), each with its class, title and rectangle (guest px; a child's rectangle is absolute) */
function shownWindows(t) {
  const top = t.top.map((w) => ({ cls: w.cls, title: w.title, rect: { x: w.x, y: w.y, w: w.w, h: w.h } }));
  const kids = t.children.filter((c) => c.vis).map((c) => ({ cls: c.cls, title: c.text, rect: absoluteRect(t, c.lid) }));
  return [...top, ...kids];
}
const shownNow = async (guest) => shownWindows(await windowTable(guest));
const keyOf = (w) => `${w.cls}|${w.title}|${w.rect ? `${w.rect.x},${w.rect.y},${w.rect.w},${w.rect.h}` : 'none'}`;
const keysOf = (ws) => new Set(ws.map(keyOf));
const sameSet = (a, b) => a.size === b.size && [...a].every((k) => b.has(k));
const describe = (w) => `${w.cls} "${w.title}" ${w.rect ? `${w.rect.x},${w.rect.y} ${w.rect.w}x${w.rect.h}` : 'no rectangle'}`;
const listOf = (ws) => (ws.length ? ws.map(describe).join('; ') : 'none');

/** Alt with a key: Alt goes down first, as Guest.ctrl does for Control (the engine reads the modifier from its own key messages) */
async function altKey(guest, { code, key, vk }) {
  await guest.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', code: 'AltLeft', key: 'Alt', windowsVirtualKeyCode: 0x12, nativeVirtualKeyCode: 0x12, modifiers: 1 });
  await sleep(40);
  await guest.key(code, key, vk, 1);
  await guest.send('Input.dispatchKeyEvent', { type: 'keyUp', code: 'AltLeft', key: 'Alt', windowsVirtualKeyCode: 0x12, nativeVirtualKeyCode: 0x12, modifiers: 0 });
  await sleep(40);
}

/** the windows of `keys` still shown: Escape (ESCAPES times at most), then a second left click on the centre; returns how they were closed, or 'left open' */
async function closeOpened(guest, keys, centre) {
  const stillShown = async () => (await shownNow(guest)).some((w) => keys.has(keyOf(w)));
  for (let i = 0; i < ESCAPES; i++) {
    await guest.escape();
    await sleep(ESCAPE_MS);
    if (!(await stillShown())) return 'Escape';
  }
  await guest.click(centre.x, centre.y);
  await sleep(SETTLE_MS);
  return (await stillShown()) ? 'left open' : 'second click';
}

/** the windows of `closed` brought back: a second left click on the centre, then the shortcut of their class (SHORTCUTS); returns how, or 'not back' */
async function reopenClosed(guest, closed, centre) {
  const back = async () => {
    const keys = keysOf(await shownNow(guest));
    return closed.every((w) => keys.has(keyOf(w)));
  };
  if (await back()) return 'already shown';
  await guest.click(centre.x, centre.y);
  await sleep(SETTLE_MS);
  if (await back()) return 'second click';
  const shortcut = closed.map((w) => SHORTCUTS[w.cls]).find(Boolean);
  if (shortcut) {
    await altKey(guest, shortcut);
    await sleep(SETTLE_MS);
    if (await back()) return `shortcut ${shortcut.label}`;
  }
  return 'not back';
}

/** one press: the picture and the windows before and after one left click on the icon's centre; then the windows it opened are closed and the ones it closed are brought back */
async function press(guest, icon) {
  const centre = { x: icon.cx, y: icon.cy };
  await rest(guest);
  const before = await picture(guest);
  const shownBefore = await shownNow(guest);
  await guest.click(centre.x, centre.y);
  await guest.move(await guest.pointAt(NEUTRAL.x, NEUTRAL.y));
  await sleep(SETTLE_MS);
  const after = await picture(guest);
  const shownAfter = await shownNow(guest);
  const beforeKeys = keysOf(shownBefore), afterKeys = keysOf(shownAfter);
  const opened = shownAfter.filter((w) => !beforeKeys.has(keyOf(w)));
  const closed = shownBefore.filter((w) => !afterKeys.has(keyOf(w)));
  const inIcon = changedCount(before, after, { x: icon.x0, y: icon.y0, w: icon.x1 - icon.x0, h: icon.y1 - icon.y0 });
  const whole = changedCount(before, after, { x: 0, y: 0, w: after.w, h: after.h });
  const st = await guest.state();
  const stopped = isEngineStopped(st);
  let closedBy = 'not needed', reopenedBy = 'not needed';
  if (!stopped && opened.length > 0) closedBy = await closeOpened(guest, keysOf(opened), centre);
  if (!stopped && closed.length > 0) reopenedBy = await reopenClosed(guest, closed, centre);
  const restored = !stopped && sameSet(keysOf(await shownNow(guest)), beforeKeys);
  const row = {
    probe: 'topbar/view-lower-probe', index: icon.index, cx: centre.x, cy: centre.y, x0: icon.x0, x1: icon.x1, y0: icon.y0, y1: icon.y1,
    changedInIcon: inIcon, changedPixels: whole, opened, closed, closedBy, reopenedBy, restored, engine: st?.state ?? null,
  };
  const note = `#${icon.index} (${centre.x},${centre.y}) block ${icon.x0}-${icon.x1 - 1} x ${icon.y0}-${icon.y1 - 1}: icon pixels ${inIcon > 0 ? `changed, ${inIcon}` : 'unchanged'} (picture ${whole}); `
    + `opened ${listOf(opened)} (closed by ${closedBy}); closed ${listOf(closed)} (brought back by ${reopenedBy}); ${restored ? 'shown as before' : 'NOT shown as before'}`
    + (stopped ? `; engine ${st.state} after the press` : '');
  return { row, note, stopped };
}

export default defineScenario({
  id: 'topbar/view-lower-probe',
  covers: [],
  displays: ['4k-dpr1'],
  async run({ guest }) {
    const icons = lowerIcons(await picture(guest));
    const results = [], notes = [];
    let stoppedAt = null;
    for (const icon of icons) {
      const p = await press(guest, icon);
      results.push(p.row);
      notes.push(p.note);
      if (p.stopped) { stoppedAt = icon.index; break; }
    }
    if (icons.length === 0) notes.push('ok false: no icon in the lower row (y 41-82: a block 29 to 33 px wide and 30 px high or more), so nothing is pressed');
    return { ok: icons.length > 0 && stoppedAt === null, engineState: (await guest.state())?.state ?? null, notes, results };
  },
});
