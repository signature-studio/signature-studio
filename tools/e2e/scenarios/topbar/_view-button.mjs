// The top bar's View buttons (Issue #2498). The lower row's icons are found in the picture: a block is a run of x columns that hold a pixel of another colour than the row's
// background, and the icons are the run of blocks 29 to 33 px wide that step 33 px apart (measured at 4k-dpr1: x 304, 337, ..., 502; y 45 to 78). The centre of an icon is the centre of its
// block. The window table is read only for the change: a left click opens the button's window (a child of the main form with the class and the title), or a drop-down at the point.
import { closeNew, openLids, picture, windowTable } from '../../lib/common.mjs';
import { sleep } from '../../lib/flow.mjs';
import { clipRect } from '../../lib/picture.mjs';

const LOWER_ROW = ['lower', 41, 82];
const ICON_MIN = 29, ICON_MAX = 33, ICON_STRIDE = 33, STRIDE_TOLERANCE = 2, ICON_MIN_HEIGHT = 30;
const POPUP = 'TQuickPopupMenuWindow';
const SETTLE_MS = 1200;

/** the View buttons by their place in the run of icons (0 is the first icon, left to right). The 7th icon (index 6) opens a drop-down; the 6th (index 5) changes its picture only */
export const VIEW = {
  'view-sb': { icon: 0, cls: 'TSampleListForm', title: 'Browser' },
  'view-ss': { icon: 1, cls: 'TStepSeqForm', title: 'Channel rack' },
  'view-pr': { icon: 2, cls: 'TEventEditForm', title: 'Piano roll' },
  'view-pl': { icon: 3, cls: 'TEventEditForm', title: 'Playlist' },
  'view-fx': { icon: 4, cls: 'TFXForm' },
  'view-projpicker': { icon: 6, cls: POPUP, drop: true },
};

const rgbAt = (pic, x, y) => {
  const i = y * pic.stride + 4 * x;
  return (pic.bytes[i] << 16) | (pic.bytes[i + 1] << 8) | pic.bytes[i + 2];
};

/** one row of the top bar: its background (the most frequent colour), its frame rows (left out of the column test) and its blocks, each as the box of a run of columns that differ from the background */
export function rowBlocks(pic, [band, y0, y1]) {
  const c = clipRect(pic, { x: 0, y: y0, w: pic.w, h: y1 - y0 });
  if (c === null) return { band, background: null, share: 0, frames: [], blocks: [] };
  const [x0, ya, x1, yb] = c;
  const width = x1 - x0;
  const count = new Map();
  for (let y = ya; y < yb; y++) for (let x = x0; x < x1; x++) {
    const k = rgbAt(pic, x, y);
    count.set(k, (count.get(k) ?? 0) + 1);
  }
  let background = null, most = 0;
  for (const [k, n] of count) if (n > most) { background = k; most = n; }
  const frames = new Set();
  for (let y = ya; y < yb; y++) {
    let other = 0;
    for (let x = x0; x < x1; x++) if (rgbAt(pic, x, y) !== background) other++;
    if (other > width / 2) frames.add(y);
  }
  const first = new Int32Array(pic.w).fill(-1), last = new Int32Array(pic.w).fill(-1);
  for (let x = x0; x < x1; x++) for (let y = ya; y < yb; y++) {
    if (frames.has(y) || rgbAt(pic, x, y) === background) continue;
    if (first[x] < 0) first[x] = y;
    last[x] = y;
  }
  const blocks = [];
  for (let x = x0; x < x1;) {
    if (last[x] < 0) { x++; continue; }
    const s = x;
    let top = Infinity, bottom = -1;
    for (; x < x1 && last[x] >= 0; x++) { top = Math.min(top, first[x]); bottom = Math.max(bottom, last[x]); }
    blocks.push({ band, x0: s, x1: x, y0: top, y1: bottom + 1 });
  }
  return { band, background, share: most / (width * (yb - ya)), frames: [...frames], blocks };
}

/** the View icons of the lower row: the first run of icon-sized blocks that step 33 px apart, left to right, each with its centre (guest px) */
export function viewIcons(pic) {
  const run = [];
  for (const b of rowBlocks(pic, LOWER_ROW).blocks) {
    const w = b.x1 - b.x0, h = b.y1 - b.y0;
    if (w < ICON_MIN || w > ICON_MAX || h < ICON_MIN_HEIGHT) continue;
    const last = run[run.length - 1];
    if (last && Math.abs(b.x0 - last.x0 - ICON_STRIDE) > STRIDE_TOLERANCE) break;
    run.push(b);
  }
  return run.map((b) => ({ x0: b.x0, x1: b.x1, y0: b.y0, y1: b.y1, cx: Math.floor((b.x0 + b.x1) / 2), cy: Math.floor((b.y0 + b.y1) / 2) }));
}

const named = (w) => w.title ?? w.text ?? '';
const shown = (t) => [...t.top, ...t.children.filter((c) => c.vis)];
const holds = (w, p) => p.x >= w.x && p.x < w.x + w.w && p.y >= w.y && p.y < w.y + w.h;

/** whether the button's window is shown: a window of its class (and its title, when the button names one) in the table */
function windowShown(t, spec) {
  return shown(t).some((w) => w.cls === spec.cls && (spec.title === undefined || named(w).startsWith(spec.title)));
}

/** whether the drop-down of a button is shown: a top-level popup of the class that holds the click point */
function dropShown(t, spec, p) {
  return t.top.some((w) => w.cls === spec.cls && holds(w, p));
}

/**
 * one View button, by a left click at its centre (found in the picture). A window button: it is closed first (a click that only raises the window is followed by a second, which hides it),
 * then one left click must open its window and a second must close it. A drop-down button: one left click must open the drop-down at the point; Escape closes it.
 * Returns { ok, engineState, notes, results }.
 */
export async function viewButtonOperation(guest, slug) {
  const spec = VIEW[slug];
  if (!spec) throw new Error(`viewButtonOperation: ${slug} is not a View button (${Object.keys(VIEW).join(', ')})`);
  const engineState = (await guest.state())?.state ?? null;
  const icons = viewIcons(await picture(guest));
  const icon = icons[spec.icon] ?? null;
  if (!icon) {
    return { ok: false, engineState, notes: [`${slug}: no View icon ${spec.icon} in the lower row (${icons.length} icons found)`], results: [] };
  }
  const c = { x: icon.cx, y: icon.cy };
  const shownNow = async () => (spec.drop ? dropShown(await windowTable(guest), spec, c) : windowShown(await windowTable(guest), spec));
  const where = `${spec.cls}${spec.title ? `[${spec.title}]` : ''}`;
  const place = `icon ${spec.icon} of ${icons.length} at ${c.x},${c.y} (block ${icon.x0}-${icon.x1 - 1} x ${icon.y0}-${icon.y1 - 1})`;

  if (spec.drop) {
    const base = await openLids(guest);
    const before = await shownNow();
    await guest.click(c.x, c.y);
    await sleep(SETTLE_MS);
    const opened = await shownNow();
    const left = await closeNew(guest, base);
    const row = { part: slug, cls: spec.cls, centre: c, before, opened, leftOpen: left.length };
    return {
      ok: !before && opened,
      engineState: (await guest.state())?.state ?? engineState,
      notes: [`${slug}: ${place}; ${where} at the point before ${before}, after the click ${opened} (${opened ? 'opens' : 'no effect'}); closed with Escape: ${left.length === 0 ? 'yes' : `${left.length} still open`}`],
      results: [row],
    };
  }

  let prepared = null;
  if (await shownNow()) {
    await guest.click(c.x, c.y);
    await sleep(SETTLE_MS);
    prepared = (await shownNow()) ? 'raised' : 'hidden';
    if (prepared === 'raised') {
      await guest.click(c.x, c.y);
      await sleep(SETTLE_MS);
      prepared = (await shownNow()) ? 'still shown' : 'hidden on the second click';
    }
  }
  const before = await shownNow();
  await guest.click(c.x, c.y);
  await sleep(SETTLE_MS);
  const opened = await shownNow();
  await guest.click(c.x, c.y);
  await sleep(SETTLE_MS);
  const closed = !(await shownNow());
  const row = { part: slug, cls: spec.cls, title: spec.title ?? null, centre: c, prepared, before, opened, closed };
  const ok = prepared !== 'still shown' && !before && opened && closed;
  return {
    ok,
    engineState: (await guest.state())?.state ?? engineState,
    notes: [`${slug}: ${place}; ${where} shown before ${before} (closing first: ${prepared ?? 'not needed'}), after a left click ${opened}, after the second ${closed ? 'hidden' : 'still shown'}: ${ok ? 'opens and closes' : 'no change'}`],
    results: [row],
  };
}
