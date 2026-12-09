// The top bar's parts and their operations (Issue #1485, the topbar area). A part is a child window of the window table: the n-th shown child of its class by lid
// (the number after the hyphen in features/generated/topbar.tsv; the splitter is the 13th shown TQuickEditToolbarPanel). Its place is the table's absolute rectangle.
// A person's operation: a left click, a right click, wheel notches or a drag at the part's centre (a drag along the longer side, from a quarter to three quarters).
// The effect is read from the picture: the part's rectangle hashed before the operation, after one second with no input (the control), and after the operation.
// A part whose picture moves by itself (a meter) has before !== control; its effect is still the change from the control. A right click's menu is a new TQuickPopupMenuWindow that holds the click point.
// The memory label ("<n> MB") is read from the guest's memory (guestText); its value is the MiB floor of the last K32GetProcessMemoryInfo answer in the engine log (#1391).
import { createHash } from 'node:crypto';
import { isPlaying, space } from './audio.mjs';
import { absoluteRect } from './dump.mjs';
import { closeNew, guestText, newWindows, openLids, picture, pixelHashRegion, windowTable } from './common.mjs';
import { sleep } from './flow.mjs';
import { decodePngRgba } from './perceptual.mjs';
import { regionColours } from './picture.mjs';

const CLASS_OF = { twpcontrol: 'TWPControl', tquickcontrolbar: 'TQuickControlBar', tquickedittoolbar: 'TQuickEditToolBar', tquickedittoolbarpanel: 'TQuickEditToolbarPanel', tnewmenu: 'TNewMenu' };
const OPS = ['click', 'rclick', 'wheel', 'drag'];
const MIB = 1048576;
const MEMORY_TOLERANCE_MIB = 4;
const MEMORY_WAIT_MS = 15000;
const MB_RUN = /^(\d+) MB$/;
// one wheel notch is 120 (WHEEL_DELTA). The page turns a DOM deltaY of 100 into one notch (app/src/input/tracker.ts), and at DPR 2 the browser gives a CDP delta of 120 as a DOM deltaY of
// 60 (measured: DOM = CDP / DPR, e.g. DPR 1.37: 120 -> 87.6; DPR 2.6: 120 -> 46.2), so the notch is sent as 120 x DPR, which the page reads as 120 at any DPR.
const WHEEL_NOTCH = 120;
// the page's rAF count and clock (browser.mjs readRaf, inlined: this module stays free of Playwright, as common.mjs documents for the shared lib modules)
const readRaf = (page) => page.evaluate(() => ({ n: window.__e2eRaf ? window.__e2eRaf.n : 0, t: performance.now() }));
const K32_CALLS = 'window.__app.engineLog().filter(function (l) { return /memory-usage: K32GetProcessMemoryInfo/.test(l); }).map(function (l) { return Number(/WorkingSetSize (\\d+)/.exec(l)[1]); })';

/** the class and the ordinal of a part from its slug (`twpcontrol-2`: the 2nd TWPControl; `splitter-1`: the 13th TQuickEditToolbarPanel) */
export function partOf(slug) {
  if (slug === 'splitter-1') return { cls: 'TQuickEditToolbarPanel', n: 13 };
  const m = /^([a-z]+)(?:-(\d+))?$/.exec(String(slug));
  const cls = m ? CLASS_OF[m[1]] : undefined;
  if (!cls) throw new Error(`topbar part ${slug}: not one of the top bar's parts (${Object.keys(CLASS_OF).join(', ')}, splitter-1)`);
  return { cls, n: m[2] ? Number(m[2]) : 1 };
}

/** the n-th shown child of the part's class in the table, by lid (the inventory numbers the shown parts; a hidden window of the class does not count); null when there is none */
export function findPart(table, spec) {
  const kids = table.children.filter((c) => c.cls === spec.cls && c.vis).sort((a, b) => a.lid - b.lid);
  return kids[spec.n - 1] ?? null;
}

/** the children of the part's class in the table, by lid, as text (the note when the part is not found) */
function sameClass(t, spec) {
  const kids = t.children.filter((c) => c.cls === spec.cls).sort((a, b) => a.lid - b.lid);
  return kids.length ? kids.map((c) => `lid ${c.lid} ${c.vis ? 'shown' : 'hidden'} ${c.w}x${c.h}`).join(', ') : 'none';
}

const holds = (w, p, tol = 4) => p.x >= w.x - tol && p.y >= w.y - tol && p.x < w.x + w.w + tol && p.y < w.y + w.h + tol;

/** a part that the table holds with no area (its width or height is 0): the part is listed, and it has no place to operate on */
export async function presentPart(guest, slug) {
  const spec = partOf(slug);
  const t = await windowTable(guest);
  const c = findPart(t, spec);
  const engineState = (await guest.state())?.state ?? null;
  if (!c) return { ok: false, engineState, notes: [`${slug}: no ${spec.cls} #${spec.n} in the window table (${sameClass(t, spec)})`], results: [] };
  const zero = c.w === 0 || c.h === 0;
  const row = { part: slug, cls: spec.cls, n: spec.n, lid: c.lid, vis: c.vis, size: [c.w, c.h] };
  return { ok: zero, engineState, notes: [`${slug}: listed as ${spec.cls} lid ${c.lid}, ${c.w}x${c.h}, ${zero ? 'with no area (presence only)' : 'with an area (not a zero-size part)'}`], results: [row] };
}

/**
 * one operation on a part: op is click, rclick, wheel or drag. ok: a click changes the part's picture or opens a window; a right click opens a drop-down at the point;
 * a wheel or a drag changes the part's picture. Returns { ok, engineState, notes, results } (results: one row with the hashes, the new windows and the menu).
 */
export async function partOperation(guest, slug, op) {
  if (!OPS.includes(op)) throw new Error(`partOperation: op ${op} (${OPS.join(', ')})`);
  const spec = partOf(slug);
  const t = await windowTable(guest);
  const hit = findPart(t, spec);
  const rect = hit ? absoluteRect(t, hit.lid) : null;
  const at = hit && rect ? { lid: hit.lid, rect } : null;
  const engineState = (await guest.state())?.state ?? null;
  if (!at || at.rect.w < 1 || at.rect.h < 1) {
    return { ok: false, engineState, notes: [`${slug}: no ${spec.cls} #${spec.n} with an area in the window table (${sameClass(t, spec)})`], results: [] };
  }
  const r = at.rect;
  const c = { x: r.x + r.w / 2, y: r.y + r.h / 2 };
  const base = await openLids(guest);
  const dpr = await guest.ev('window.devicePixelRatio');
  const before = await pixelHashRegion(guest, r);
  await sleep(1000);
  const control = await pixelHashRegion(guest, r);
  const under = await elementAt(guest, c);
  if (op === 'click') await guest.click(c.x, c.y);
  else if (op === 'rclick') await guest.rightClick(c.x, c.y);
  else if (op === 'wheel') await guest.wheel(c.x, c.y, 3, WHEEL_NOTCH * dpr);
  else {
    const horizontal = r.w >= r.h;
    const a = horizontal ? { x: r.x + r.w * 0.25, y: c.y } : { x: c.x, y: r.y + r.h * 0.25 };
    const b = horizontal ? { x: r.x + r.w * 0.75, y: c.y } : { x: c.x, y: r.y + r.h * 0.75 };
    await guest.drag(a, b, 10);
  }
  await sleep(1200);
  const after = await pixelHashRegion(guest, r);
  const fresh = await newWindows(guest, base);
  const opened = [...fresh.pops, ...fresh.others].map((w) => w.cls);
  const menu = fresh.pops.find((w) => holds(w, c)) ?? null;
  await closeNew(guest, base);
  const changed = after !== control;
  const animating = control !== before;
  const inert = op === 'click' && slug === 'splitter-1';
  const ok = op === 'rclick' ? fresh.pops.length > 0 : op === 'click' ? (inert ? !changed && opened.length === 0 : changed || opened.length > 0) : changed;
  const colours = regionColours(await picture(guest), r);
  const row = {
    part: slug, op, cls: spec.cls, n: spec.n, lid: at.lid, rect: r, before, control, after, animating, changed,
    opened, menu: menu ? { cls: menu.cls, x: menu.x, y: menu.y, w: menu.w, h: menu.h } : null, colours, under,
  };
  // a drag moves its part (the splitter): it is dragged back by the same distance, so the parts that the scenarios after it read are where they were (one page is shared)
  const back = op === 'drag' ? await dragBack(guest, at.lid, r) : null;
  const verdict = inert ? (ok ? 'inert: a click does not move it' : 'moved by a click') : (ok ? 'effect' : 'no effect');
  const note = `${slug} ${op}: ${verdict} (picture ${changed ? 'changed' : 'unchanged'}${animating ? ', moves by itself' : ''}; opened ${opened.join(',') || 'none'}; menu ${fresh.pops.length ? `${fresh.pops[0].w}x${fresh.pops[0].h}${menu ? ' at the point' : ' not at the point'}` : 'none'}; rect ${r.x},${r.y} ${r.w}x${r.h} colours ${colours}; under the centre ${under ?? 'none'})`;
  if (back) row.draggedBack = back;
  const notes = back ? [note, `${slug}: dragged back by ${back.dx},${back.dy} guest px`] : [note];
  return { ok, engineState: (await guest.state())?.state ?? engineState, notes, results: [row] };
}

/** the element under a guest px point (the page's element at the CSS point: its tag, id and the Browser face's webview mark); a diagnosis only, the verdict does not use it */
async function elementAt(guest, c) {
  const p = await guest.pointAt(c.x, c.y);
  return guest.ev(`(() => { const e = document.elementFromPoint(${p.x}, ${p.y}); if (!e) return null; return [e.tagName, e.id || null, e.hasAttribute('data-ss-webview2') ? 'webview2' : null].filter(Boolean).join(' '); })()`);
}

/** a part that a drag moved (its place now differs from `before`, its rectangle): dragged back from its centre by the distance; the new distance { dx, dy }, or null when it did not move */
async function dragBack(guest, lid, before) {
  const now = absoluteRect(await windowTable(guest), lid);
  if (!now) return null;
  const dx = before.x - now.x, dy = before.y - now.y;
  if (dx === 0 && dy === 0) return null;
  const from = { x: now.x + now.w / 2, y: now.y + now.h / 2 };
  await guest.drag(from, { x: from.x + dx, y: from.y + dy }, 10);
  await sleep(300);
  return { dx, dy };
}

/** the "<n> MB" runs of a guestText answer (the memory label): { mb, run } */
function memoryRuns(text) {
  const out = [];
  for (const n of text.near) for (const run of n.runs) {
    const m = MB_RUN.exec(String(run).trim());
    if (m) out.push({ mb: Number(m[1]), run: String(run).trim() });
  }
  return out;
}

/**
 * the top bar's Memory Usage: the "<n> MB" label in the guest's memory is read until it agrees with the last K32GetProcessMemoryInfo answer
 * (its MiB floor, within MEMORY_TOLERANCE_MIB; the label is redrawn, so the wait is up to MEMORY_WAIT_MS). Returns { ok, engineState, notes, results }.
 */
export async function memoryValue(guest) {
  const t0 = Date.now();
  let calls = [], runs = [], shown = null;
  for (;;) {
    runs = memoryRuns(await guestText(guest, [' MB'], 40));
    calls = await guest.ev(K32_CALLS);
    const last = calls.length ? calls[calls.length - 1] : null;
    const floor = last === null ? null : Math.floor(last / MIB);
    shown = floor === null ? null : runs.find((r) => r.mb > 0 && Math.abs(r.mb - floor) <= MEMORY_TOLERANCE_MIB) ?? null;
    if (shown || Date.now() - t0 >= MEMORY_WAIT_MS) break;
    await sleep(500);
  }
  const last = calls.length ? calls[calls.length - 1] : null;
  const row = {
    feature: 'topbar/value/memory', k32Calls: calls.length, lastBytes: last, floorMiB: last === null ? null : Math.floor(last / MIB),
    labels: runs.map((r) => r.run), shownMiB: shown ? shown.mb : null, waitedMs: Date.now() - t0,
  };
  const note = `memory label ${shown ? `${shown.mb} MB` : 'not found'}; K32 calls ${calls.length}, last ${last ?? 'none'} B (floor ${row.floorMiB ?? 'none'} MiB, tolerance ${MEMORY_TOLERANCE_MIB})`;
  return { ok: shown !== null, engineState: (await guest.state())?.state ?? null, notes: [note], results: [row] };
}

// Calibrated on the rendered default 4K desktop. The part origins come from the window table,
// not from fixed desktop coordinates. Only the inner label areas are sampled, excluding e.g.
// the CPU graph, memory usage, tempo arrows and the position unit when reading position digits.
const VALUE_PANELS = { meter: 7, tempo: 8, position: 9 };
const inset = (r, x, y, w, h) => ({ x: r.x + x, y: r.y + y, w, h });
const middle = (r) => ({ x: r.x + Math.floor(r.w / 2), y: r.y + Math.floor(r.h / 2) });
const crop = (x0, y0, w, h, red) => ({ w, h, red: (x, y) => red(x + x0, y + y0) });

async function valuePanel(guest, name) {
  const table = await windowTable(guest);
  const cls = 'TQuickEditToolbarPanel', n = VALUE_PANELS[name];
  const hit = findPart(table, { cls, n });
  const rect = hit ? absoluteRect(table, hit.lid) : null;
  const parent = table.children.find((c) => c.lid === hit?.parent);
  if (!rect || rect.w <= 0 || rect.h <= 0 || parent?.cls !== 'TQuickEditToolBar') {
    throw new Error(`${name}: no ${cls} #${n} on a toolbar (${sameClass(table, { cls })})`);
  }
  return { lid: hit.lid, cls, n, rect };
}

async function capture(guest, r) {
  const d = await guest.desk();
  if (d.w === d.gw && d.h === d.gh && (await guest.ev('devicePixelRatio')) === 1) {
    // A clipped compositor screenshot avoids transferring the entire desktop during FPS sampling.
    const clip = { x: d.x + r.x, y: d.y + r.y, width: r.w, height: r.h, scale: 1 };
    const { data } = await guest.send('Page.captureScreenshot', { format: 'png', clip });
    const { width, height, rgba } = decodePngRgba(Buffer.from(data, 'base64'));
    if (width !== r.w || height !== r.h) throw new Error(`unexpected label screenshot size ${width}x${height}`);
    return crop(0, 0, width, height, (x, y) => rgba[4 * (y * width + x)]);
  }
  const p = await picture(guest);
  return crop(r.x, r.y, r.w, r.h, (x, y) => p.bytes[y * p.stride + 4 * x]);
}

const light = (r) => r > 158;
const menuInk = (r) => r < 120;
const headerInk = (r) => r > 175;

// Fingerprint the foreground mask after removing exterior whitespace. Unknown, blank or clipped
// labels are not values. These are templates for specific observed UI glyphs, not OCR or a
// comparison of whole widgets (which would also match hover effects and unrelated animations).
function inkKey({ w, h, red }, ink) {
  let left = w, right = -1, top = h, bottom = -1;
  const rows = Array.from({ length: h }, (_, y) => Array.from({ length: w }, (_, x) => {
    if (!ink(red(x, y))) return '0';
    left = Math.min(left, x); right = Math.max(right, x);
    top = Math.min(top, y); bottom = y;
    return '1';
  }));
  if (right < left) return null;
  const bits = rows.slice(top, bottom + 1).map((row) => row.slice(left, right + 1).join('')).join('/');
  return createHash('sha256').update(bits).digest('hex').slice(0, 16);
}

async function valueKey(guest, r, ink = light) { return inkKey(await capture(guest, r), ink); }

// Captured menu-label masks. Find their rows in the popup's live pixels, ignoring the radio/check
// gutter. In particular the tempo popup can contain two columns in one window-table rectangle.
const MENU_LABEL = {
  Misc: '297c59b2f38f07fd',
  'View FPS': ['62afe4e1b637e342', '7417c66b0e522c66'],
  'View voice count': ['17efc3ac4dda7838', 'dd7c8cc0adb400c8'],
  'Bar : Beat/Step : Tick': '9947b7f5d1bc99d8',
  'Minute : Second : Centisecond': 'bc1210efe8b142cd',
  'Type in value...': '762ac5215f8947f2',
  '120 BPM': '38c5dcfc9008e4e0',
};

function bands(count, test) {
  const spans = [];
  for (let i = 0; i < count;) {
    if (!test(i)) { i++; continue; }
    const start = i++;
    while (i < count && test(i)) i++;
    spans.push([start, i]);
  }
  return spans;
}

function menuRows(pic) {
  const { w, h, red } = pic;
  const borders = bands(w, (x) => {
    let dark = 0;
    for (let y = 0; y < h; y++) if (red(x, y) < 95) dark++;
    return dark > h * 0.9;
  });
  return borders.slice(1).flatMap(([right], i) => {
    const left = borders[i][1];
    return [false, true].flatMap((header) => {
      const x0 = left + (header ? 2 : 15), x1 = right - 3;
      const ink = header ? headerInk : menuInk;
      return bands(h, (y) => {
        const bg = red(right - 4, y);
        if (header ? !(bg > 105 && bg < 165) : bg <= 165) return false;
        for (let x = x0; x < x1; x++) if (ink(red(x, y))) return true;
        return false;
      }).map(([top, bottom]) => ({
        header, column: i, y: Math.floor((top + bottom) / 2), x: x0 + 5,
        key: inkKey(crop(x0, top, x1 - x0, bottom - top, red), ink),
      }));
    });
  });
}

async function chooseValueMenu(guest, at, caption, action = async () => {}, section = null) {
  const base = await openLids(guest);
  try {
    await guest.rightClick(at.x, at.y);
    const menu = await guest.waitFor(async () => (await newWindows(guest, base)).pops.find((w) => holds(w, at)), 4000, caption);
    if (!menu) throw new Error(`no popup at (${at.x}, ${at.y}) for ${caption} (pointer target: ${await elementAt(guest, at)})`);
    const rows = menuRows(await capture(guest, menu));
    const matches = rows.filter((r) => !r.header && [MENU_LABEL[caption]].flat().includes(r.key));
    const [row] = matches;
    const group = row && rows.filter((r) => r.header && r.column === row.column && r.y < row.y).sort((a, b) => b.y - a.y)[0];
    if (matches.length !== 1 || (section && group?.key !== MENU_LABEL[section])) {
      throw new Error(`could not locate ${section ? `${section} > ` : ''}${caption} in ${menu.w}x${menu.h} popup; row masks: ${rows.map((r) => `${r.y}:${r.key}`).join(' ')}`);
    }
    await guest.click(menu.x + row.x, menu.y + row.y);
    await action(base);
  } finally {
    await closeNew(guest, base);
  }
}

async function onValuePanel(guest, name, check) {
  const panel = await valuePanel(guest, name);
  const { ok, ...values } = await check(panel.rect);
  const row = { ...panel, ...values };
  return { ok, engineState: (await guest.state())?.state ?? null, notes: [`${name}: ${JSON.stringify(row)}`], results: [row] };
}

// The meter's number has no unit on the screen (measured on 4k-dpr1: a "0" in the box's top-left, with no % glyph): the integer itself is the percent.
// CPU_INK names the single-digit glyphs seen so far. A pass needs a read single digit that is not 0; a reading that is not in the table (two digits,
// or a digit not seen yet) is not a pass, so it is not counted as one.
const CPU_ZERO = '5af2298fe1369e4f';
const CPU_INK = { [CPU_ZERO]: 0, b60e6a16d10f5f74: 1, '199441bad1131f46': 2 };

export async function cpuValue(guest) {
  return onValuePanel(guest, 'meter', async (r) => {
    const box = inset(r, 62, 5, 26, 13);
    const samples = [];
    const wasPlaying = await isPlaying(guest);
    if (!wasPlaying) await space(guest);
    try {
      for (let i = 0; i < 24; i++) {
        await sleep(500);
        const mask = await valueKey(guest, box, (v) => v > 130);
        const percent = CPU_INK[mask] ?? null;
        samples.push({ percent, mask });
        if (percent !== null && percent > 0) return { ok: true, samples };
      }
      return { ok: false, samples };
    } finally {
      if (!wasPlaying && await isPlaying(guest)) await space(guest);
    }
  });
}

const FPS_INK = { '3c55af8ebfa5730e': 58, c9c1cd688a0df066: 60, f5aa011a9e16e1d6: 61 };
const FPS_BADGE = '0aa18282d9fc1c35';
const FPS_TOLERANCE = 0.15;

export async function fpsValue(guest, page) {
  return onValuePanel(guest, 'meter', async (r) => {
    const at = middle(inset(r, 0, 0, r.w, Math.floor(r.h / 2)));
    const readMeter = async () => {
      const pic = await capture(guest, inset(r, 105, 23, 47, 13));
      const badge = inkKey(crop(30, 2, 17, 10, pic.red), (v) => v > 60);
      const mask = inkKey(crop(0, 0, 33, 13, pic.red), (v) => v > 150);
      return { badge, mask, fps: badge === FPS_BADGE ? FPS_INK[mask] ?? null : null };
    };
    const before = await readMeter();
    const samples = [];
    try {
      await chooseValueMenu(guest, at, 'View FPS', undefined, 'Misc');
      await sleep(1200);
      const engineHz = await guest.ev('window.__app.hz.hz');
      for (let i = 0; i < 3; i++) {
        const a = await readRaf(page);
        await sleep(1500);
        const b = await readRaf(page);
        const raf = (b.n - a.n) * 1000 / (b.t - a.t);
        samples.push({ ...(await readMeter()), raf: Math.round(raf * 10) / 10 });
      }
      return { ok: samples.every(({ fps, raf }) => fps !== null && raf > 0 && Math.abs(fps - raf) <= raf * FPS_TOLERANCE), engineHz, samples };
    } finally {
      if (before.badge !== FPS_BADGE && (await readMeter()).badge === FPS_BADGE) {
        await chooseValueMenu(guest, at, 'View voice count', undefined, 'Misc');
      }
    }
  });
}

// the masks are of the 4k-dpr1 panel (the only display row of these scenarios): 140.000 is the default of a fresh project (pm-work/findings/topbar-parts-1311.md)
const TEMPO_INK = {
  '2885be5146efc6e6': '140.000',
  fa4891c08a1e0712: '120.000',
  d6eb66c1792136e4: '122.456', '2734bfb4f28710ac': '122.456',
  '5825c3779c297c07': '123.456', '5bf95a622c090f10': '130.000',
};

export async function tempoValue(guest, page) {
  return onValuePanel(guest, 'tempo', async (r) => {
    const box = inset(r, r.w - 54, 12, 42, 17);
    // The wheel acts on the whole or fractional value depending on which digits it is over.
    const at = { x: box.x + 19, y: middle(box).y };
    const read = async () => {
      await guest.move(await guest.pointAt(r.x - 1, r.y + 1));
      await sleep(350);
      const mask = await valueKey(guest, box, (v) => v < 134);
      return { bpm: TEMPO_INK[mask] ?? null, mask };
    };
    const enter = (bpm) => chooseValueMenu(guest, at, 'Type in value...', async (base) => {
      const editor = await guest.waitFor(async () => (await newWindows(guest, base)).others.find((w) => w.cls === 'TNameEditForm' && w.title === 'Tempo (BPM)'), 5000, 'tempo editor');
      if (!editor) throw new Error('the tempo value editor did not open');
      await page.keyboard.type(bpm, { delay: 80 });
      await guest.key('Enter', 'Enter', 13);
      await guest.waitFor(async () => !(await newWindows(guest, base)).others.some((w) => w.lid === editor.lid), 5000, 'close tempo editor');
    });
    const initial = await read();
    // the page is shared by the area: a value that cannot be read back is not changed (the restore below needs it)
    if (initial.bpm === null) throw new Error(`tempo: the initial value is not one of the known readings (mask ${initial.mask}); the tempo is not changed`);
    try {
      await chooseValueMenu(guest, at, '120 BPM');
      const before = await read();
      await enter('123.456');
      const edited = await read();
      await guest.wheel(at.x, at.y, 1, WHEEL_NOTCH * (await guest.ev('devicePixelRatio')));
      const wheeled = await read();
      await chooseValueMenu(guest, at, '120 BPM');
      const preset = await read();
      return { ok: before.bpm === '120.000' && edited.bpm === '123.456' && wheeled.mask !== edited.mask && preset.bpm === '120.000', initial, before, edited, wheeled, preset };
    } finally {
      if (initial.bpm && initial.bpm !== (await read()).bpm) await enter(initial.bpm);
    }
  });
}

const POSITION_UNIT = { '27e006f7978c2e9c': 'B:S:T', b9d2c3b47dbe4f09: 'M:S:CS' };
const TIME_MENU = { 'B:S:T': 'Bar : Beat/Step : Tick', 'M:S:CS': 'Minute : Second : Centisecond' };

export async function positionValue(guest) {
  return onValuePanel(guest, 'position', async (r) => {
    const at = { x: r.x + r.w / 2, y: r.y + r.h / 2 };
    const read = async () => {
      const pic = await capture(guest, r);
      const mask = inkKey(crop(r.w - 32, 4, 31, 10, pic.red), light);
      const digits = inkKey(crop(8, 15, r.w - 16, 23, pic.red), light);
      return { unit: POSITION_UNIT[mask] ?? null, mask, digits };
    };
    const rest = async () => {
      await guest.move(await guest.pointAt(r.x - 1, r.y + 1));
      await sleep(350);
    };
    // Use this panel's live position pixels rather than the audio helper's fixed time region:
    // preceding toolbar scenarios can move the main window or rearrange its toolbar.
    const moving = async () => {
      const a = await read();
      await sleep(570);
      const b = await read();
      return a.unit !== null && a.unit === b.unit && a.digits !== null && b.digits !== null && a.digits !== b.digits;
    };
    await rest();
    const wasPlaying = await moving();
    if (wasPlaying) await space(guest);
    const initial = await read();
    // the page is shared: a start unit that cannot be read back is not changed (the restore below needs it), as tempoValue does
    if (initial.unit === null) {
      if (wasPlaying && !(await moving())) await space(guest);
      throw new Error(`position: the initial unit is not one of the known readings (mask ${initial.mask}); the unit is not changed`);
    }
    let playing = false;
    try {
      if (initial.unit !== 'B:S:T') await chooseValueMenu(guest, at, TIME_MENU['B:S:T']);
      await rest();
      const bars = await read();
      await chooseValueMenu(guest, at, TIME_MENU['M:S:CS']);
      await rest();
      const time = await read();
      await space(guest);
      playing = true;
      const samples = [];
      for (let i = 0; i < 4; i++) {
        await sleep(430);
        samples.push(await read());
      }
      const moved = samples.every((s) => s.unit === 'M:S:CS' && s.digits) && new Set(samples.map((s) => s.digits)).size > 1;
      return { ok: bars.unit === 'B:S:T' && time.unit === 'M:S:CS' && !!bars.digits && !!time.digits && moved, initial, bars, time, samples, moved };
    } finally {
      if (playing && await moving()) await space(guest);
      if (initial.unit !== (await read()).unit) await chooseValueMenu(guest, at, TIME_MENU[initial.unit]);
      if (wasPlaying && !(await moving())) await space(guest);
    }
  });
}
