// Unit tests for tools/e2e/lib/windows.mjs Redo helpers (#2537):
// verifies state-aware Edit > Redo selection on both shared pages (Undo #1 enabled, Redo #2)
// and standalone pages (Undo #1 disabled and skipped, Redo #1), plus fail-closed handling.
import test from 'node:test';
import assert from 'node:assert/strict';
import { editRedo, menuHighlightBand, needsSecondDownForRedo } from '../lib/windows.mjs';
import { POPUP } from '../lib/common.mjs';

function makePic(w, h, fill = [30, 30, 30, 255]) {
  const stride = w * 4;
  const bytes = Buffer.alloc(stride * h);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const i = y * stride + 4 * x;
      bytes[i] = fill[0];
      bytes[i + 1] = fill[1];
      bytes[i + 2] = fill[2];
      bytes[i + 3] = fill[3];
    }
  }
  return { w, h, stride, bytes };
}

function paintRect(pic, r, rgba) {
  const bytes = Buffer.from(pic.bytes);
  for (let y = r.y; y < r.y + r.h; y++) {
    for (let x = r.x; x < r.x + r.w; x++) {
      const i = y * pic.stride + 4 * x;
      bytes[i] = rgba[0];
      bytes[i + 1] = rgba[1];
      bytes[i + 2] = rgba[2];
      bytes[i + 3] = rgba[3];
    }
  }
  return { ...pic, bytes };
}

function picToDump(pic) {
  return { width: pic.w, height: pic.h, base64: pic.bytes.toString('base64') };
}

test('menuHighlightBand distinguishes Row 0 (enabled Undo) vs Row 1 (disabled Undo skipped) at DPR 1 and DPR 2', () => {
  for (const scale of [1, 2]) {
    const pop = { x: 20 * scale, y: 30 * scale, w: 180 * scale, h: 108 * scale };
    const rowH = 20 * scale;
    const border = 3 * scale;
    const base = makePic(300 * scale, 200 * scale);
    // Row 0 highlighted (directly under top border -> Undo enabled)
    const row0 = paintRect(base, { x: pop.x + border, y: pop.y + border, w: pop.w - 2 * border, h: rowH }, [90, 120, 160, 255]);
    const b0 = menuHighlightBand(base, row0, pop);
    assert.ok(b0);
    assert.equal(b0.atTop, true);
    assert.equal(b0.firstRow, border);
    assert.equal(b0.bandH, rowH);

    // Row 1 highlighted (Row 0 disabled/skipped -> ArrowDown #1 landed on Redo)
    const row1 = paintRect(base, { x: pop.x + border, y: pop.y + border + rowH, w: pop.w - 2 * border, h: rowH }, [90, 120, 160, 255]);
    const b1 = menuHighlightBand(base, row1, pop);
    assert.ok(b1);
    assert.equal(b1.atTop, false);
    assert.equal(b1.firstRow, border + rowH);
    assert.equal(b1.bandH, rowH);

    // Sub-threshold repaint noise (<= 4 RGB levels) is ignored
    const noisy = paintRect(base, { x: pop.x + border, y: pop.y + border, w: pop.w - 2 * border, h: rowH }, [32, 31, 30, 255]);
    assert.equal(menuHighlightBand(base, noisy, pop), null);
  }
});

test('needsSecondDownForRedo returns true when Row 0 is highlighted, false when skipped, and throws when band is missing', () => {
  assert.equal(needsSecondDownForRedo({ firstRow: 3, lastRow: 22, bandH: 20, atTop: true }), true);
  assert.equal(needsSecondDownForRedo({ firstRow: 23, lastRow: 42, bandH: 20, atTop: false }), false);
  assert.throws(() => needsSecondDownForRedo(null), /without a menu highlight band/);
});

function createEditMenuMockGuest({ mode, openPopup = true, popHeight = 108 }) {
  const pop = { lid: 163, x: 34, y: 36, w: 200, h: popHeight };
  const basePic = makePic(300, 200);
  let menuOpen = false;
  let downs = 0;
  let escapes = 0;
  const keys = [];
  const activated = [];

  const renderPic = () => {
    if (!menuOpen || downs === 0 || mode === 'no-highlight') return basePic;
    if (mode === 'disabled-redo' && downs >= 2) {
      // Simulate disabled Row 1 (Redo): 2nd ArrowDown jumps over Row 1 + separator to Row 3 (Cut)
      return paintRect(basePic, { x: pop.x + 3, y: pop.y + 3 + 3 * 20, w: pop.w - 6, h: 20 }, [90, 120, 160, 255]);
    }
    const rowIndex = mode === 'disabled-undo' ? downs : downs - 1;
    return paintRect(basePic, { x: pop.x + 3, y: pop.y + 3 + rowIndex * 20, w: pop.w - 6, h: 20 }, [90, 120, 160, 255]);
  };

  const dumpWindows = () => {
    const lines = [
      'lid 1 at (0, 0) 300x200 vis 1 class "TFruityLoopsMainForm" title "FL Studio"',
      'child lid 81 parent lid 1 at (4, 4) 260x32 vis 1 class "TNewMenu" text ""',
    ];
    if (menuOpen && openPopup) {
      lines.push(`lid ${pop.lid} at (${pop.x}, ${pop.y}) ${pop.w}x${pop.h} vis 1 class "${POPUP}" title ""`);
    }
    return lines.join('\n');
  };

  return {
    keys,
    activated,
    get escapes() { return escapes; },
    get menuOpen() { return menuOpen; },
    dumpRetries: 0,
    async focusDesktop() {},
    async click() {
      menuOpen = true;
      downs = 0;
    },
    async escape() {
      escapes++;
      menuOpen = false;
    },
    async key(code) {
      keys.push(code);
      if (code === 'ArrowDown' && menuOpen) downs++;
      if (code === 'Enter' && menuOpen) {
        const items = mode === 'shared' ? ['Undo delete', 'Redo add', 'Cut'] : ['Redo add', 'Cut'];
        activated.push(items[downs - 1] ?? 'out-of-range');
        menuOpen = false;
      }
      if (code === 'Escape') menuOpen = false;
    },
    async windows() {
      const list = [{ lid: 1, x: 0, y: 0, w: 300, h: 200, cls: 'TFruityLoopsMainForm', title: 'FL Studio' }];
      if (menuOpen && openPopup) list.push({ ...pop, cls: POPUP, title: '' });
      return list;
    },
    async ev(expr) {
      if (expr.includes('deskDumpBase64(false)')) return dumpWindows();
      if (expr.includes('deskDumpBase64(true)')) return picToDump(renderPic());
      throw new Error(`unexpected ev: ${expr}`);
    },
  };
}

test('editRedo selects Redo (#2) on shared page when Undo (#1) is enabled', async () => {
  const guest = createEditMenuMockGuest({ mode: 'shared', popHeight: 108 });
  const res = await editRedo(guest);
  assert.equal(res.downs, 2);
  assert.deepEqual(guest.activated, ['Redo add']);
  assert.deepEqual(guest.keys, ['ArrowDown', 'ArrowDown', 'Enter']);
});

test('editRedo selects Redo (#1) on standalone page when Undo row is disabled and skipped', async () => {
  const guest = createEditMenuMockGuest({ mode: 'disabled-undo', popHeight: 108 });
  const res = await editRedo(guest);
  assert.equal(res.downs, 1);
  assert.deepEqual(guest.activated, ['Redo add']);
  assert.deepEqual(guest.keys, ['ArrowDown', 'Enter']);
});

test('editRedo fails closed and dismisses Edit menu when no highlight band appears after ArrowDown', async () => {
  const guest = createEditMenuMockGuest({ mode: 'no-highlight', popHeight: 108 });
  await assert.rejects(() => editRedo(guest), /highlight did not appear/);
  assert.equal(guest.escapes, 1);
  assert.equal(guest.menuOpen, false);
  assert.deepEqual(guest.activated, []);
  assert.deepEqual(guest.keys, ['ArrowDown']);
});

test('editRedo fails closed and dismisses Edit menu if second ArrowDown skips past disabled Redo row', async () => {
  const guest = createEditMenuMockGuest({ mode: 'disabled-redo', popHeight: 108 });
  await assert.rejects(() => editRedo(guest), /Edit > Redo row did not highlight after second ArrowDown/);
  assert.equal(guest.escapes, 1);
  assert.equal(guest.menuOpen, false);
  assert.deepEqual(guest.activated, []);
  assert.deepEqual(guest.keys, ['ArrowDown', 'ArrowDown']);
});

test('editRedo fails closed when the Edit drop-down does not open', async () => {
  const guest = createEditMenuMockGuest({ mode: 'shared', openPopup: false });
  await assert.rejects(() => editRedo(guest), /Edit drop-down.*did not open/);
  assert.deepEqual(guest.keys, []);
});
