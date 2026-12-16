// The top bar's value readers (Issue #1653): the tempo (BPM) and the Song position (B:S:T, M:S:CS) are read from the picture of their value panels.
// A panel is the n-th TQuickEditToolbarPanel of the window table (lib/topbar.mjs findPart) on a TQuickEditToolBar. The labels are matched to masks captured on the
// 4k-dpr1 panel (the only display of these scenarios): the foreground mask of a label after its exterior whitespace is removed. This is not OCR, and a label
// that is not one of the captured readings is not a pass. The file is a scenario helper (the _ prefix keeps the runner from loading it as a scenario).
import { createHash } from 'node:crypto';
import { space } from '../../lib/audio.mjs';
import { absoluteRect } from '../../lib/dump.mjs';
import { closeNew, newWindows, openLids, picture, windowTable } from '../../lib/common.mjs';
import { sleep } from '../../lib/flow.mjs';
import { typeText } from '../../lib/input.mjs';
import { decodePngRgba } from '../../lib/perceptual.mjs';
import { findPart } from '../../lib/topbar.mjs';

// one wheel notch is 120 (WHEEL_DELTA). The page turns a DOM deltaY of 100 into one notch (app/src/input/tracker.ts), and at DPR 2 the browser gives a CDP delta of 120 as a DOM deltaY of
// 60, so the notch is sent as 120 x DPR, which the page reads as 120 at any DPR.
const WHEEL_NOTCH = 120;
const VALUE_PANELS = { tempo: 8, position: 9 };
const inset = (r, x, y, w, h) => ({ x: r.x + x, y: r.y + y, w, h });
const middle = (r) => ({ x: r.x + Math.floor(r.w / 2), y: r.y + Math.floor(r.h / 2) });
const crop = (x0, y0, w, h, red) => ({ w, h, red: (x, y) => red(x + x0, y + y0) });
const holds = (w, p, tol = 4) => p.x >= w.x - tol && p.y >= w.y - tol && p.x < w.x + w.w + tol && p.y < w.y + w.h + tol;
const sameClass = (t, cls) => {
  const kids = t.children.filter((c) => c.cls === cls).sort((a, b) => a.lid - b.lid);
  return kids.length ? kids.map((c) => `lid ${c.lid} ${c.vis ? 'shown' : 'hidden'} ${c.w}x${c.h}`).join(', ') : 'none';
};

async function valuePanel(guest, name) {
  const table = await windowTable(guest);
  const cls = 'TQuickEditToolbarPanel', n = VALUE_PANELS[name];
  const hit = findPart(table, { cls, n });
  const rect = hit ? absoluteRect(table, hit.lid) : null;
  const parent = table.children.find((c) => c.lid === hit?.parent);
  if (!rect || rect.w <= 0 || rect.h <= 0 || parent?.cls !== 'TQuickEditToolBar') {
    throw new Error(`${name}: no ${cls} #${n} on a toolbar (${sameClass(table, cls)})`);
  }
  return { lid: hit.lid, cls, n, rect };
}

async function capture(guest, r) {
  const d = await guest.desk();
  if (d.w === d.gw && d.h === d.gh && (await guest.ev('devicePixelRatio')) === 1) {
    // A clipped compositor screenshot avoids transferring the entire desktop.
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

// The captured menu labels of the popups (4k-dpr1).
const MENU_LABEL = {
  'Type in value...': '762ac5215f8947f2',
  '120 BPM': '38c5dcfc9008e4e0',
  'Bar : Beat/Step : Tick': '9947b7f5d1bc99d8',
  'Minute : Second : Centisecond': 'bc1210efe8b142cd',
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

// The item rows of a popup: one per column (the tempo popup has two columns in one window-table rectangle), with the label's mask. The gutter is skipped.
function menuRows(pic) {
  const { w, h, red } = pic;
  const borders = bands(w, (x) => {
    let dark = 0;
    for (let y = 0; y < h; y++) if (red(x, y) < 95) dark++;
    return dark > h * 0.9;
  });
  return borders.slice(1).flatMap(([right], i) => {
    const left = borders[i][1];
    const x0 = left + 15, x1 = right - 3;
    return bands(h, (y) => {
      if (red(right - 4, y) <= 165) return false;
      for (let x = x0; x < x1; x++) if (menuInk(red(x, y))) return true;
      return false;
    }).map(([top, bottom]) => ({
      y: Math.floor((top + bottom) / 2), x: x0 + 5,
      key: inkKey(crop(x0, top, x1 - x0, bottom - top, red), menuInk),
    }));
  });
}

async function chooseValueMenu(guest, at, caption, action = async () => {}) {
  const base = await openLids(guest);
  try {
    await guest.rightClick(at.x, at.y);
    const menu = await guest.waitFor(async () => (await newWindows(guest, base)).pops.find((w) => holds(w, at)), 4000, caption);
    if (!menu) throw new Error(`no popup at (${at.x}, ${at.y}) for ${caption}`);
    const rows = menuRows(await capture(guest, menu));
    const matches = rows.filter((r) => r.key === MENU_LABEL[caption]);
    if (matches.length !== 1) {
      throw new Error(`could not locate ${caption} in ${menu.w}x${menu.h} popup; row masks: ${rows.map((r) => `${r.y}:${r.key}`).join(' ')}`);
    }
    const [row] = matches;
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

// The masks of the 4k-dpr1 tempo box. 140.000 is the default of a fresh project (pm-work/findings/topbar-parts-1311.md).
const TEMPO_INK = {
  '2885be5146efc6e6': '140.000',
  fa4891c08a1e0712: '120.000',
  d6eb66c1792136e4: '122.456', '2734bfb4f28710ac': '122.456',
  '5825c3779c297c07': '123.456', '5bf95a622c090f10': '130.000',
};

export async function tempoValue(guest) {
  return onValuePanel(guest, 'tempo', async (r) => {
    // the box and the wheel point, measured on the 4k-dpr1 panel (the tempo box is at the panel's right end; the wheel acts on its left digits)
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
      // charKey has no key for the decimal point: it is sent as the OEM period key (VK_OEM_PERIOD), the way charKey sends '-'
      const [whole, fraction] = bpm.split('.');
      await typeText(guest, whole);
      if (fraction !== undefined) {
        await guest.key('Period', '.', 0xbe);
        await typeText(guest, fraction);
      }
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
      // the wheel's value is judged by its change (the box still shows a label, and the label is not the edited one); a step to a value not in TEMPO_INK still counts
      return { ok: before.bpm === '120.000' && edited.bpm === '123.456' && wheeled.mask !== null && wheeled.mask !== edited.mask && preset.bpm === '120.000', initial, before, edited, wheeled, preset };
    } finally {
      // a failed restore is reported, not thrown: the first failure (the try block's) stays the one that is shown
      try {
        if (initial.bpm && initial.bpm !== (await read()).bpm) await enter(initial.bpm);
      } catch (e) {
        process.stderr.write(`tempo: restoring ${initial.bpm} failed: ${e?.message ?? e}\n`);
      }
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
