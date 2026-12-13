import assert from 'node:assert/strict';
import test from 'node:test';
import { pickerSearchWidth, pickerTileLayout } from '../lib/picker-picture.mjs';

const picture = (w, h, rgb) => {
  const stride = (w + 2) * 4;
  const bytes = Buffer.alloc(stride * h);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) bytes.set(rgb, y * stride + x * 4);
  return { w, h, stride, bytes };
};

test('picker search width ignores the dim backdrop and grows when a glyph is drawn', () => {
  const pic = picture(20, 6, [33, 39, 43]);
  assert.equal(pickerSearchWidth(pic), 0);
  pic.bytes.set([255, 192, 90], 5 * 4); // magnifier
  pic.bytes.set([229, 172, 81], pic.stride + 10 * 4); // first glyph
  assert.equal(pickerSearchWidth(pic), 6);
  pic.bytes.set([255, 192, 90], pic.stride + 14 * 4);
  assert.equal(pickerSearchWidth(pic), 10);
});

test('picker tile layout rejects a dim backdrop and tracks placement, not exact colour', () => {
  const tiles = picture(96, 10, [33, 39, 43]);
  assert.equal(pickerTileLayout(tiles), null);
  const paint = (left, rgb) => {
    for (let y = 0; y < tiles.h; y++) for (let x = left; x < left + 8; x++) {
      tiles.bytes.set(rgb, y * tiles.stride + x * 4);
    }
  };
  paint(10, [125, 145, 150]);
  assert.equal(pickerTileLayout(tiles), '0,0');
  paint(10, [150, 170, 185]);
  assert.equal(pickerTileLayout(tiles), '0,0');
  paint(10, [33, 39, 43]);
  paint(55, [125, 145, 150]);
  assert.equal(pickerTileLayout(tiles), '48,0');
});
