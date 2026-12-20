// The pure parts of the visual area (Issue #1496): the cells of a golden, the edge and text readings, the scroll shift, the theme tiles and the cursor reading.
// No browser: the pictures are built here.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { CELLS, cellsOf, cellsShare, cursorReading, edgeReadings, scrollShift, sideReading, textReading, tileOfTheme, themeOrderNames, THEMES, LANGUAGES, WINDOWS, FIXED_DPRS } from '../lib/visual.mjs';

/** a picture of w x h with the luminance `value(x, y)` (grey, RGBA) */
function picture(w, h, value) {
  const stride = w * 4;
  const bytes = Buffer.alloc(stride * h);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const v = value(x, y);
      const i = y * stride + 4 * x;
      bytes[i] = v; bytes[i + 1] = v; bytes[i + 2] = v; bytes[i + 3] = 255;
    }
  }
  return { w, h, stride, bytes };
}

test('the cells of a flat rectangle are its colour; a moved cell is counted once', () => {
  const flat = picture(64, 64, () => 100);
  const a = cellsOf(flat, { x: 0, y: 0, w: 64, h: 64 });
  assert.equal(a.length, CELLS * CELLS * 3 * 2);
  assert.equal(cellsShare(a, a), 0);
  const moved = picture(64, 64, (x, y) => (x < 4 && y < 4 ? 200 : 100));
  const b = cellsOf(moved, { x: 0, y: 0, w: 64, h: 64 });
  assert.equal(cellsShare(a, b), 1 / (CELLS * CELLS));
});

test('a small colour change (within the cell limit) is not a difference', () => {
  const a = cellsOf(picture(32, 32, () => 100), { x: 0, y: 0, w: 32, h: 32 });
  const b = cellsOf(picture(32, 32, () => 104), { x: 0, y: 0, w: 32, h: 32 });
  assert.equal(cellsShare(a, b), 0);
});

test('a hard edge is sharp; a blurred edge is not; a flat or faint (< 20 contrast) side is not sharp', () => {
  assert.equal(sideReading([0, 0, 0, 0, 0, 0, 200, 200, 200, 200, 200, 200]).sharp, true);
  const blur = sideReading([0, 0, 0, 0, 20, 60, 100, 140, 180, 200, 200, 200]);
  assert.equal(blur.sharp, false);
  assert.equal(sideReading([50, 50, 50, 50, 50, 50, 50, 50, 50, 50, 50, 50]).sharp, false);
  const faint = sideReading([50, 50, 50, 50, 50, 50, 55, 55, 55, 55, 55, 55]);
  assert.equal(faint.sharp, false);
  assert.equal(faint.contrast, 5);
  const threshold = sideReading([50, 50, 50, 50, 50, 50, 70, 70, 70, 70, 70, 70]);
  assert.equal(threshold.sharp, true);
  assert.equal(threshold.contrast, 20);
});

test('a 1 px frame on a window is read as a frame of 1 with sharp sides', () => {
  const rect = { x: 20, y: 20, w: 60, h: 60 };
  const pic = picture(100, 100, (x, y) => {
    const inside = x >= 20 && x < 80 && y >= 20 && y < 80;
    if (!inside) return 0;
    return x === 20 || y === 20 || x === 79 || y === 79 ? 255 : 90;
  });
  const e = edgeReadings(pic, rect);
  assert.equal(e.measured, 4);
  assert.equal(e.width, 1);
  assert.equal(e.sharp, true);
});

test('sideReading: before/after ownership excludes unchanged pre-existing desktop lines at indices 4..5 without altering the plateau contrast gate', () => {
  // Empirical profiles from #2580 (PR #2592, run 50565633321), #2681 (PR #2685, run 50566326503), and #2674 (PR #2691, run 50572609876):
  // pre-existing desktop pixels at index 5 stay identical before vs after opening the window, so frame reads exact 2 (not 3),
  // while plateau contrast (inner - outer) and EDGE_MIN_CONTRAST = 20 remain unchanged.
  const empiricalCases = [
    ['dpr 1.25/1.5/1.75 top (unchanged i=5=48)', [58, 58, 58, 58, 58, 48, 10, 10, 67, 67, 67, 67], [58, 58, 58, 58, 58, 48, 30, 48, 58, 58, 58, 58], 9, 2, false],
    ['dpr 2.06/2.07 top (unchanged i=5=54)', [64, 64, 64, 64, 64, 54, 10, 10, 67, 67, 67, 67], [64, 64, 64, 64, 64, 54, 36, 54, 64, 64, 64, 64], 3, 2, false],
    ['dpr 1 left (unchanged i=5=40)', [58, 58, 58, 58, 58, 40, 10, 10, 67, 67, 67, 58], [58, 58, 58, 58, 58, 40, 58, 58, 58, 58, 58, 58], 9, 2, false],
    ['dpr 2 top (unchanged bright i=5=94)', [74, 74, 74, 74, 74, 94, 10, 10, 67, 67, 67, 67], [74, 74, 74, 74, 74, 94, 74, 74, 74, 74, 74, 74], -7, 2, false],
    ['dpr 3 left (outer 7, inner 67, plateau contrast 60)', [7, 7, 7, 7, 7, 7, 10, 10, 67, 67, 67, 67], [7, 7, 7, 7, 7, 7, 7, 7, 7, 7, 7, 7], 60, 0, true],
    ['contrast >= 20 window over unchanged desktop line i=5=48', [58, 58, 58, 58, 58, 48, 10, 10, 90, 90, 90, 90], [58, 58, 58, 58, 58, 48, 58, 58, 58, 58, 58, 58], 32, 2, true],
  ];
  for (const [label, profile, beforeProfile, expectedContrast, expectedFrame, expectedSharp] of empiricalCases) {
    const r = sideReading(profile, beforeProfile);
    assert.equal(r.contrast, expectedContrast, `${label}: contrast`);
    assert.equal(r.frame, expectedFrame, `${label}: frame`);
    assert.equal(r.band, 0, `${label}: band`);
    assert.equal(r.sharp, expectedSharp, `${label}: sharp`);
  }

  // Whole-window contrast >= 20 framed window with pre-existing desktop divider lines at top (48) and left (40)
  const rect = { x: 20, y: 20, w: 60, h: 60 };
  const desktop = picture(100, 100, (x, y) => {
    if (y === 19) return 48;
    if (x === 19) return 40;
    return 58;
  });
  const withWindow = picture(100, 100, (x, y) => {
    const inside = x >= 20 && x < 80 && y >= 20 && y < 80;
    if (inside) {
      const dist = Math.min(x - 20, 79 - x, y - 20, 79 - y);
      return dist < 2 ? 10 : 90;
    }
    if (y === 19) return 48;
    if (x === 19) return 40;
    return 58;
  });
  const e = edgeReadings(withWindow, rect, desktop);
  assert.equal(e.measured, 4);
  assert.equal(e.width, 2);
  assert.equal(e.sharp, true);
  assert.equal(e.sides.top.frame, 2);
  assert.equal(e.sides.left.frame, 2);
  // Fail-closed: omitting beforePic, passing identical beforePic === withWindow, or mismatched dimensions still counts outside index 5 as frame=3
  assert.equal(edgeReadings(withWindow, rect).sides.top.frame, 3);
  assert.equal(edgeReadings(withWindow, rect).sharp, false);
  assert.equal(edgeReadings(withWindow, rect, withWindow).sides.top.frame, 3);
  assert.equal(edgeReadings(withWindow, rect, withWindow).sharp, false);
  assert.equal(edgeReadings(withWindow, rect, picture(80, 80, () => 58)).sides.top.frame, 3);
  assert.equal(edgeReadings(withWindow, rect, picture(80, 80, () => 58)).sharp, false);
});

test('sideReading: rejects changed outside bleed (matching or non-matching), 3 px frames, blur bands, and plateau contrast < 20', () => {
  const flat58 = [58, 58, 58, 58, 58, 58, 58, 58, 58, 58, 58, 58];
  // 2 px non-matching outside dark bleed (4 px total border) fails both without and with beforeProfile
  const bleed4NoBefore = sideReading([58, 58, 58, 58, 40, 40, 10, 10, 90, 90, 90, 90]);
  assert.equal(bleed4NoBefore.frame, 4);
  assert.equal(bleed4NoBefore.sharp, false);
  const bleed4WithBefore = sideReading([58, 58, 58, 58, 40, 40, 10, 10, 90, 90, 90, 90], flat58);
  assert.equal(bleed4WithBefore.frame, 4);
  assert.equal(bleed4WithBefore.sharp, false);
  // 1 px non-matching outside bleed drawn by window (changed 58 -> 40 at i=5) fails with frame=3
  const bleed1NonMatch = sideReading([58, 58, 58, 58, 58, 40, 10, 10, 90, 90, 90, 90], flat58);
  assert.equal(bleed1NonMatch.frame, 3);
  assert.equal(bleed1NonMatch.sharp, false);
  // 1 px matching outside bleed (changed 0 -> 200 at i=5) fails with frame=3
  const bleed1Match = sideReading([0, 0, 0, 0, 0, 200, 200, 200, 100, 100, 100, 100], [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]);
  assert.equal(bleed1Match.frame, 3);
  assert.equal(bleed1Match.sharp, false);
  // 3 px inside frame fails
  const threePx = sideReading([58, 58, 58, 58, 58, 58, 10, 10, 10, 90, 90, 90], flat58);
  assert.equal(threePx.frame, 3);
  assert.equal(threePx.sharp, false);
  // 3 px and 4 px blur bands fail
  const blur3 = sideReading([50, 50, 50, 50, 50, 58, 66, 74, 80, 80, 80, 80]);
  assert.equal(blur3.band, 3);
  assert.equal(blur3.sharp, false);
  const blur4 = sideReading([0, 0, 0, 0, 40, 80, 120, 160, 200, 200, 200, 200]);
  assert.equal(blur4.band, 4);
  assert.equal(blur4.sharp, false);
  // Plateau contrast < 20 still fails even with a crisp 2 px dark frame (plateau criterion intact)
  const zeroStep = sideReading([64, 64, 64, 64, 64, 64, 10, 10, 64, 64, 64, 64]);
  assert.equal(zeroStep.contrast, 0);
  assert.equal(zeroStep.frame, 2);
  assert.equal(zeroStep.sharp, false);
  const faintStep = sideReading([64, 64, 64, 64, 64, 64, 10, 10, 67, 67, 67, 58]);
  assert.equal(faintStep.contrast, 3);
  assert.equal(faintStep.frame, 2);
  assert.equal(faintStep.sharp, false);
});

test('a window that fills the picture has no outside on its sides', () => {
  const pic = picture(40, 40, () => 90);
  const e = edgeReadings(pic, { x: 0, y: 0, w: 40, h: 40 });
  assert.equal(e.measured, 0);
  assert.equal(e.sharp, false);
});

test('the text reading: a flat rectangle has no text; drawn glyphs have colours and a range', () => {
  assert.deepEqual(textReading(picture(40, 40, () => 60), { x: 0, y: 0, w: 40, h: 40 }).colours, 1);
  const drawn = picture(40, 40, (x) => (x % 4 < 2 ? 0 : 255));
  const r = textReading(drawn, { x: 0, y: 0, w: 40, h: 40 });
  assert.ok(r.colours >= 2);
  assert.equal(r.range, 255);
});

test('the scroll shift finds how far the content moved up between two profiles', () => {
  const a = Array.from({ length: 200 }, (_, i) => Math.sin(i / 7) * 50 + (i % 13) * 3);
  const b = a.slice(30).concat(new Array(30).fill(0));
  assert.equal(scrollShift(a, b, 60, 0.2), 30);
});

test('the Theme page tiles: the default is tile 0 and the 13 themes are tiles 1 to 13 in the order of the list', () => {
  assert.equal(tileOfTheme('(Default)'), 0);
  const order = themeOrderNames();
  assert.equal(order.length, THEMES.length);
  THEMES.forEach(([, name]) => assert.ok(order.includes(name), `${name} is on the Theme page`));
  assert.equal(tileOfTheme(order[0]), 1);
  assert.equal(tileOfTheme(order[12]), 13);
  assert.throws(() => tileOfTheme('No such theme'));
});

test('the cursor reading: an image-set with a declared resolution is read, a named cursor is not a picture', () => {
  const css = 'image-set(url("data:image/png;base64,iVBORw0KGgo=") 2x) 0 0, default';
  const r = cursorReading(css);
  assert.equal(r.isImageSet, true);
  assert.deepEqual(r.scales, [2]);
  assert.equal(r.sameRatio(2), true);
  assert.equal(r.sameRatio(1.5), false);
  assert.equal(cursorReading('ew-resize').isImageSet, false);
});

test('the golden set: 13 themes, 7 languages, 8 windows and 9 ratios', () => {
  assert.equal(THEMES.length, 13);
  assert.equal(Object.keys(LANGUAGES).length, 7);
  assert.equal(WINDOWS.length, 8);
  assert.equal(FIXED_DPRS.length, 7);
});
