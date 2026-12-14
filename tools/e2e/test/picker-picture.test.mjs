import assert from 'node:assert/strict';
import test from 'node:test';
import { pickerPulseTarget, pickerSearchWidth, pickerTileLayout, pickerUndimmedTarget } from '../lib/picker-picture.mjs';

const picture = (w, h, rgb) => {
  const stride = (w + 2) * 4;
  const bytes = Buffer.alloc(stride * h);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) bytes.set(rgb, y * stride + x * 4);
  return { w, h, stride, bytes };
};

const fillRect = (pic, x0, y0, w, h, rgb) => {
  for (let y = y0; y < y0 + h; y++) for (let x = x0; x < x0 + w; x++) {
    pic.bytes.set(rgb, y * pic.stride + x * 4);
  }
};

test('pickerSearchWidth ignores dim backdrop and neutral pixels, and grows from magnifier to glyphs', () => {
  const pic = picture(24, 6, [33, 39, 43]);
  assert.equal(pickerSearchWidth(pic), 0);
  pic.bytes.set([200, 200, 200], 2 * 4);
  assert.equal(pickerSearchWidth(pic), 0);
  // Magnifier alone has a small positive span; each added amber glyph widens it.
  pic.bytes.set([255, 192, 90], 5 * 4);
  assert.equal(pickerSearchWidth(pic), 1);
  pic.bytes.set([229, 172, 81], pic.stride + 10 * 4);
  assert.equal(pickerSearchWidth(pic), 6);
  pic.bytes.set([255, 192, 90], pic.stride + 14 * 4);
  assert.equal(pickerSearchWidth(pic), 10);
});

test('pickerTileLayout rejects a dim backdrop and tracks placement across highlight colour changes', () => {
  const tiles = picture(96, 10, [33, 39, 43]);
  assert.equal(pickerTileLayout(tiles), null);
  fillRect(tiles, 10, 0, 8, 10, [125, 145, 150]);
  assert.equal(pickerTileLayout(tiles), '0,0');
  fillRect(tiles, 10, 0, 8, 10, [150, 170, 185]);
  assert.equal(pickerTileLayout(tiles), '0,0');
  fillRect(tiles, 10, 0, 8, 10, [33, 39, 43]);
  fillRect(tiles, 55, 0, 8, 10, [125, 145, 150]);
  assert.equal(pickerTileLayout(tiles), '48,0');
});

test('pickerPulseTarget isolates the pulsing tile box and ignores static bright neighbours', () => {
  const area = { x: 1920, y: 324 };
  const f0 = picture(320, 200, [33, 39, 43]);
  const f1 = picture(320, 200, [33, 39, 43]);
  const f2 = picture(320, 200, [33, 39, 43]);
  assert.equal(pickerPulseTarget(area, [f0, f1]), null);

  // Larger static bright neighbour (dimmed plugin or caption) must be ignored.
  for (const f of [f0, f1, f2]) fillRect(f, 160, 80, 140, 90, [160, 160, 160]);
  // Pulsing selected tile: x in [40..130), y in [50..110) => geometric center (85, 80).
  fillRect(f0, 40, 50, 90, 60, [125, 145, 150]);
  fillRect(f1, 40, 50, 90, 60, [145, 165, 175]);
  fillRect(f2, 40, 50, 90, 60, [130, 150, 158]);

  const found = pickerPulseTarget(area, [f0, f1, f2]);
  assert.ok(found);
  assert.equal(found.components, 1);
  assert.equal(found.x, area.x + 85);
  assert.equal(found.y, area.y + 80);
  assert.deepEqual(found.box, [area.x + 40, area.y + 50, area.x + 129, area.y + 109]);
});

test('pickerUndimmedTarget ignores dimmed non-matching tiles and locates the undimmed tile in screen coordinates', () => {
  const area = { x: 1920, y: 324 };
  const before = picture(320, 200, [33, 39, 43]);
  const after = picture(320, 200, [33, 39, 43]);
  assert.equal(pickerUndimmedTarget(area, before, after), null);

  // Large non-matching tile that was very bright before (230) and dimmed to 110 after: excluded.
  fillRect(before, 160, 60, 140, 100, [230, 230, 230]);
  fillRect(after, 160, 60, 140, 100, [110, 110, 110]);
  // Matching tile stayed undimmed/brightened: x in [40..130), y in [50..110) => center (85, 80).
  fillRect(before, 40, 50, 90, 60, [125, 145, 150]);
  fillRect(after, 40, 50, 90, 60, [150, 170, 185]);

  const found = pickerUndimmedTarget(area, before, after);
  assert.ok(found);
  assert.equal(found.components, 1);
  assert.equal(found.x, area.x + 85);
  assert.equal(found.y, area.y + 80);
});
