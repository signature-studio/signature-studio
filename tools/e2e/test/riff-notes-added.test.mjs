import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';
import r22, {
  captionBlockerRows,
  clearStuckPopups,
  clickSettled,
  clipRectCss,
  coveringRows,
  decidePressAction,
  evaluateClickRecords,
  frontPianoRoll,
  neutralPark,
  pressPoint,
  pressRiffButton,
  riffDrawn,
  runAcceptAfterCancel,
  safeCaptionPoint,
  sendKeySettled,
  settledRun,
  waitRiffWindow,
} from '../scenarios/regression/r22-riff-notes-added.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const row = (lid, cls, x, y, w, h, extra = {}) => ({ lid, cls, text: '', child: false, parent: null, vis: true, ax: x, ay: y, w, h, ...extra });

/** Builds a minimal uncompressed-filter RGBA PNG buffer of solid (r, g, b, 255) for clipped screenshot tests. */
function solidPng(w, h, r, g, b) {
  const crcTable = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    crcTable[n] = c >>> 0;
  }
  const crc32 = (buf) => {
    let c = 0xffffffff;
    for (let i = 0; i < buf.length; i++) c = crcTable[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  };
  const chunk = (type, data) => {
    const t = Buffer.from(type, 'ascii');
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length, 0);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(crc32(Buffer.concat([t, data])), 0);
    return Buffer.concat([len, t, data, crc]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0);
  ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8; // depth
  ihdr[9] = 6; // RGBA
  const raw = Buffer.alloc(h * (1 + w * 4));
  for (let y = 0; y < h; y++) {
    const base = y * (1 + w * 4);
    raw[base] = 0;
    for (let x = 0; x < w; x++) {
      raw[base + 1 + x * 4] = r;
      raw[base + 2 + x * 4] = g;
      raw[base + 3 + x * 4] = b;
      raw[base + 4 + x * 4] = 255;
    }
  }
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk('IHDR', ihdr),
    chunk('IDAT', zlib.deflateSync(raw)),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

const tableLine = (w) => (w.child
  ? `child lid ${w.lid} parent lid ${w.parent} at (${w.ax}, ${w.ay}) ${w.w}x${w.h} vis ${w.vis ? 1 : 0} class "${w.cls}" text "${w.text}"`
  : `lid ${w.lid} at (${w.ax}, ${w.ay}) ${w.w}x${w.h} style 0x94000000 vis ${w.vis ? 1 : 0} class "${w.cls}" title "${w.text}"`);

test('riff-notes-added: neutralPark picks a guest corner off all avoided rectangles', () => {
  const gw = 3840, gh = 2160;
  assert.deepEqual(neutralPark(gw, gh, [{ x: 0, y: 0, w: 100, h: 100 }]), { x: gw - 2, y: gh - 2 });
  assert.deepEqual(neutralPark(gw, gh, [{ x: gw - 10, y: gh - 10, w: 20, h: 20 }]), { x: 1, y: gh - 2 });
  assert.deepEqual(neutralPark(gw, gh, [{ x: 0, y: 0, w: gw, h: gh }]), { x: gw - 2, y: gh - 2 });
});

test('riff-notes-added: settledRun requires consecutive trailing matches', () => {
  assert.equal(settledRun([]), false);
  assert.equal(settledRun([true]), false);
  assert.equal(settledRun([false, true, true]), true);
  assert.equal(settledRun([true, true, false]), false);
  assert.equal(settledRun([true, true, true], 3), true);
});

test('riff-notes-added: pressPoint places Accept and Cancel inside the settled rectangle', () => {
  const r = { x: 1200, y: 400, w: 500, h: 400 };
  const acc = pressPoint(r, true), can = pressPoint(r, false);
  assert.ok(Math.abs(acc.x - (1200 + 0.958 * 500)) < 1e-9 && Math.abs(acc.y - (400 + 0.953 * 400)) < 1e-9);
  assert.ok(Math.abs(can.x - (1200 + 0.955 * 500)) < 1e-9 && Math.abs(can.y - (400 + 0.03 * 400)) < 1e-9);
  for (const p of [acc, can]) assert.ok(p.x > r.x && p.x < r.x + r.w && p.y > r.y && p.y < r.y + r.h);
});

test('riff-notes-added: clipRectCss scales guest coordinates to CSS pixels across DPR 1 and DPR 2', () => {
  const g1 = { x: 0, y: 0, w: 3840, h: 2160, gw: 3840, gh: 2160, dpr: 1 };
  assert.deepEqual(clipRectCss(g1, { x: 1753, y: 827, w: 334, h: 506 }), { x: 1753, y: 827, width: 334, height: 506 });
  const g2 = { x: 0, y: 0, w: 1920, h: 1080, gw: 3840, gh: 2160, dpr: 2 };
  assert.deepEqual(clipRectCss(g2, { x: 1586, y: 574, w: 668, h: 1012 }), { x: 793, y: 287, width: 334, height: 506 });
  // clamps cleanly at viewport right/bottom edge
  assert.deepEqual(clipRectCss(g2, { x: 3700, y: 2100, w: 300, h: 200 }), { x: 1850, y: 1050, width: 70, height: 30 });
});

test('riff-notes-added: coveringRows detects top-level occluders and newly opened sibling plugin editors without flagging pre-existing siblings', () => {
  const main = row(1, 'TFruityLoopsMainForm', 0, 0, 3840, 2160);
  const pr = { ...row(5, 'TEventEditForm', 100, 100, 974, 779, { text: 'Piano roll' }), child: true, parent: 1 };
  const prChild = { ...row(6, 'TPRScroll', 110, 110, 40, 40), child: true, parent: 5 };
  const existingRack = { ...row(17, 'TStepSeqForm', 120, 120, 499, 246, { text: 'Channel rack' }), child: true, parent: 1 };
  const newSytrus = { ...row(88, 'TPluginForm', 200, 200, 600, 500, { text: 'Sytrus' }), child: true, parent: 1 };
  const riff = row(7, 'TPRScoreCreatorForm', 300, 300, 500, 500, { text: 'Piano roll - riff machine' });
  const menu = row(8, 'TQuickPopupMenuWindow', 150, 150, 200, 200);
  const hidden = { ...row(10, 'TBrowserForm', 150, 150, 200, 200), vis: false };
  const otherTop = row(9, 'TMixerForm', 50, 50, 200, 200);
  const away = row(11, 'TSettingsForm', 2000, 1500, 300, 300);
  const rows = [main, pr, prChild, existingRack, newSytrus, riff, menu, hidden, otherTop, away];
  const grid = { x: 130, y: 200, w: 900, h: 650 };
  const baseLids = new Set([1, 5, 6, 17]);

  assert.deepEqual(coveringRows(rows, pr, grid, 7, baseLids).map((w) => w.lid), [88, 9]);
  assert.deepEqual(coveringRows(rows, pr, grid, 7, null).map((w) => w.lid), [9]);
  assert.deepEqual(coveringRows([main, pr, existingRack], pr, grid, 7, baseLids), []);
  // When Piano roll is itself top-level, only top-level windows earlier in z-order rows stack above it
  const prTop = row(5, 'TEventEditForm', 100, 100, 974, 779, { text: 'Piano roll' });
  const aboveTop = row(20, 'TPluginForm', 150, 150, 200, 200);
  const belowTop = row(21, 'TMixerForm', 150, 150, 200, 200);
  assert.deepEqual(coveringRows([aboveTop, prTop, belowTop], prTop, grid).map((w) => w.lid), [20]);
});

test('riff-notes-added: safeCaptionPoint picks an uncovered point on the caption bar and returns null when fully occluded', () => {
  const pr = { ...row(5, 'TEventEditForm', 100, 100, 1000, 800, { text: 'Piano roll' }), child: true, parent: 1 };
  const cap = { ...row(6, 'TNewCaption', 100, 100, 1000, 40), child: true, parent: 5 };
  // center covered at x=500..700 -> picks left candidate x=450 (0.35 * 1000 + 100 = 450)
  const partialCover = [row(88, 'TPluginForm', 500, 80, 200, 400)];
  const pt = safeCaptionPoint(pr, partialCover, cap, 2);
  assert.deepEqual(pt, { x: 450, y: 120 });
  // entire caption covered -> refuses stray click
  const fullCover = [row(88, 'TPluginForm', 50, 80, 1200, 400)];
  assert.equal(safeCaptionPoint(pr, fullCover, cap, 2), null);
});

test('riff-notes-added: riffDrawn waits for rect stability + idle advance + consecutive non-black page.screenshot clips (never secondary-CDP clip), and rejects changing pictures', async () => {
  const main = row(1, 'TFruityLoopsMainForm', 0, 0, 3840, 2160);
  const riff0 = row(70, 'TPRScoreCreatorForm', 1586, 574, 668, 1012, { text: 'Piano roll - riff machine' });
  const litPng = solidPng(8, 8, 90, 100, 110);
  const darkPng = solidPng(8, 8, 0, 0, 0);

  // 1. Waits until idleN advances past idleMark and consecutive clipped page.screenshot hashes converge (never touches guest.send Page.captureScreenshot, which clobbers DPR on 4k-dpr2)
  let poll = 0, clipCalls = 0, fullDumps = 0;
  const shotOpts = [];
  const guest1 = {
    async state() { return { state: 'engine-idle' }; },
    page: {
      async screenshot(opts) {
        clipCalls++;
        shotOpts.push(opts);
        return clipCalls === 1 ? darkPng : litPng;
      },
    },
    async send(method) {
      throw new Error(`must never call secondary-session CDP ${method} during riffDrawn`);
    },
    async ev(expr) {
      if (expr.includes('deskDumpBase64(false)')) { poll++; return [tableLine(main), tableLine(riff0)].join('\n'); }
      if (expr.includes('deskDumpBase64(true)')) { fullDumps++; throw new Error('should not call 4K dump when page.screenshot clip works'); }
      if (expr.includes('__app?.idles')) return poll >= 3 ? 12 : 10;
      if (expr.includes('getBoundingClientRect')) return { x: 0, y: 0, w: 1920, h: 1080, gw: 3840, gh: 2160, dpr: 2 };
      return null;
    },
  };
  const d1 = await riffDrawn(guest1, riff0, { ms: 2000, pollMs: 0, idleMark: 10 });
  assert.equal(d1.drawn, true);
  assert.match(d1.why, /^settled \(clip, 4 captures\)$/);
  assert.equal(clipCalls, 4);
  assert.equal(fullDumps, 0);
  assert.deepEqual(shotOpts[0], { type: 'png', clip: { x: 793, y: 287, width: 334, height: 506 }, scale: 'css' });
  assert.deepEqual(d1.rect, { x: 1586, y: 574, w: 668, h: 1012 });

  // 2. Fixed rectangle + idle advanced + non-black picture that keeps changing every capture -> drawn=false
  let frameIdx = 0;
  const guestChanging = {
    async state() { return { state: 'engine-idle' }; },
    page: {
      async screenshot() {
        frameIdx++;
        const c = 40 + (frameIdx * 17) % 180;
        return solidPng(8, 8, c, 100, 120);
      },
    },
    async send(method) { throw new Error(`must never call secondary-session CDP ${method}`); },
    async ev(expr) {
      if (expr.includes('deskDumpBase64(false)')) return [tableLine(main), tableLine(riff0)].join('\n');
      if (expr.includes('__app?.idles')) return 20;
      if (expr.includes('getBoundingClientRect')) return { x: 0, y: 0, w: 1920, h: 1080, gw: 3840, gh: 2160, dpr: 2 };
      return null;
    },
  };
  const dChanging = await riffDrawn(guestChanging, riff0, { ms: 40, pollMs: 5, idleMark: 10 });
  assert.equal(dChanging.drawn, false);
  assert.equal(dChanging.openLid, 70);
  assert.match(dChanging.why, /picture did not settle/);
  assert.ok(frameIdx >= 2, 'must sample multiple clipped captures before rejecting changing picture');

  // 3. Rejects when riff window disappears during the screenshot check (prevents clicking empty grid)
  let tableReads = 0;
  const guest2 = {
    async state() { return { state: 'engine-idle' }; },
    page: { async screenshot() { return litPng; } },
    async ev(expr) {
      if (expr.includes('deskDumpBase64(false)')) {
        tableReads++;
        return tableReads <= 2 ? [tableLine(main), tableLine(riff0)].join('\n') : tableLine(main);
      }
      if (expr.includes('__app?.idles')) return 20;
      if (expr.includes('getBoundingClientRect')) return { x: 0, y: 0, w: 3840, h: 2160, gw: 3840, gh: 2160, dpr: 1 };
      return null;
    },
  };
  const d2 = await riffDrawn(guest2, riff0, { ms: 2000, pollMs: 0, idleMark: 10 });
  assert.equal(d2.drawn, false);
  assert.match(d2.why, /closed during draw check/);

  // 4. Rejects mostly black window on timeout and reports openLid so caller can close it
  const guest3 = {
    async state() { return { state: 'engine-idle' }; },
    page: { async screenshot() { return darkPng; } },
    async ev(expr) {
      if (expr.includes('deskDumpBase64(false)')) return [tableLine(main), tableLine(riff0)].join('\n');
      if (expr.includes('__app?.idles')) return 20;
      if (expr.includes('getBoundingClientRect')) return { x: 0, y: 0, w: 3840, h: 2160, gw: 3840, gh: 2160, dpr: 1 };
      return null;
    },
  };
  const d3 = await riffDrawn(guest3, riff0, { ms: 15, pollMs: 5, idleMark: 10 });
  assert.equal(d3.drawn, false);
  assert.equal(d3.openLid, 70);
  assert.match(d3.why, /mostly black|not settled/);
});

test('riff-notes-added: frontPianoRoll is a no-op when uncovered, clicks safe caption + verifies when covered, and avoids stray clicks when caption is fully occluded', async () => {
  const main = row(1, 'TFruityLoopsMainForm', 0, 0, 3840, 2160);
  const pr = { ...row(5, 'TEventEditForm', 100, 100, 1000, 800, { text: 'Piano roll' }), child: true, parent: 1 };
  // parseTable adds parent coordinates to child lines, so cap's relative offset inside pr is (0, 0) -> absolute (100, 100)
  const cap = { ...row(6, 'TNewCaption', 0, 0, 1000, 40), child: true, parent: 5 };
  const ctx = { area: { x: 130, y: 200, w: 900, h: 650 }, prLid: 5, k: 2 };

  // 1. Uncovered -> zero clicks
  const clicks1 = [];
  const g1 = {
    async click(x, y) { clicks1.push({ x, y }); },
    async ev() { return [tableLine(main), tableLine(pr), tableLine(cap)].join('\n'); },
  };
  const r1 = await frontPianoRoll(g1, ctx, 70, new Set([1, 5, 6]), { settleMs: 0 });
  assert.equal(r1.visible, true);
  assert.equal(r1.clicked, false);
  assert.equal(r1.raised, false);
  assert.equal(clicks1.length, 0);

  // 2. Covered by top-level window overlapping part of caption -> clicks uncovered caption point and re-reads to verify
  const clicks2 = [];
  const cover = row(99, 'TPluginForm', 500, 80, 200, 400, { text: 'Sytrus' });
  let reads2 = 0;
  const g2 = {
    async click(x, y) { clicks2.push({ x, y }); },
    async ev() {
      reads2++;
      return reads2 === 1
        ? [tableLine(main), tableLine(pr), tableLine(cap), tableLine(cover)].join('\n')
        : [tableLine(main), tableLine(pr), tableLine(cap)].join('\n');
    },
  };
  const r2 = await frontPianoRoll(g2, ctx, 70, new Set([1, 5, 6]), { settleMs: 0 });
  assert.equal(r2.clicked, true);
  assert.equal(r2.raised, true);
  assert.deepEqual(clicks2, [{ x: 450, y: 120 }]);

  // 3. Fully covered caption -> refuses stray click
  const clicks3 = [];
  const fullCover = row(99, 'TPluginForm', 50, 80, 1200, 400, { text: 'Blocker' });
  const g3 = {
    async click(x, y) { clicks3.push({ x, y }); },
    async ev() { return [tableLine(main), tableLine(pr), tableLine(cap), tableLine(fullCover)].join('\n'); },
  };
  const r3 = await frontPianoRoll(g3, ctx, 70, new Set([1, 5, 6]), { settleMs: 0 });
  assert.equal(r3.clicked, false);
  assert.equal(r3.raised, false);
  assert.equal(clicks3.length, 0);

  // 4. Newly opened child sibling (e.g. Sytrus TPluginForm) stays over grid after caption click -> raised=false and afterCovering preserves it
  const clicks4 = [];
  const childSytrus = { ...row(88, 'TPluginForm', 500, 80, 200, 400, { text: 'Sytrus' }), child: true, parent: 1 };
  const g4 = {
    async click(x, y) { clicks4.push({ x, y }); },
    async ev() { return [tableLine(main), tableLine(pr), tableLine(cap), tableLine(childSytrus)].join('\n'); },
  };
  const r4 = await frontPianoRoll(g4, ctx, 70, new Set([1, 5, 6]), { settleMs: 0 });
  assert.equal(r4.clicked, true);
  assert.equal(r4.raised, false);
  assert.deepEqual(r4.afterCovering, ['TPluginForm("Sytrus")']);
  assert.deepEqual(clicks4, [{ x: 450, y: 120 }]);

  // 5. Occluder covering ONLY the caption band (not overlapping grid y=200..850) must never receive a stray click
  const clicks5 = [];
  const gridOnlyCover = row(91, 'TPluginForm', 200, 300, 300, 300, { text: 'Sytrus' });
  const captionOnlyCover = row(92, 'TQuickPopupMenuWindow', 50, 90, 1200, 60, { text: '' });
  const g5 = {
    async click(x, y) { clicks5.push({ x, y }); },
    async ev() { return [tableLine(main), tableLine(pr), tableLine(cap), tableLine(gridOnlyCover), tableLine(captionOnlyCover)].join('\n'); },
  };
  const r5 = await frontPianoRoll(g5, ctx, 70, new Set([1, 5, 6]), { settleMs: 0 });
  assert.equal(r5.clicked, false);
  assert.equal(r5.raised, false);
  assert.equal(clicks5.length, 0);

  // 6. Still-open Riff machine window (lid 70) over the caption band must never receive a stray click even when passed as riffLid
  const clicks6 = [];
  const openRiffOverCaption = row(70, 'TPRScoreCreatorForm', 50, 90, 1200, 60, { text: 'Piano roll - riff machine' });
  const g6 = {
    async click(x, y) { clicks6.push({ x, y }); },
    async ev() { return [tableLine(main), tableLine(pr), tableLine(cap), tableLine(gridOnlyCover), tableLine(openRiffOverCaption)].join('\n'); },
  };
  const r6 = await frontPianoRoll(g6, ctx, 70, new Set([1, 5, 6]), { settleMs: 0 });
  assert.equal(r6.clicked, false);
  assert.equal(r6.raised, false);
  assert.equal(clicks6.length, 0);
  // Also verify captionBlockerRows retains both caption-only and riff windows while excluding pr, pr children, and MAIN
  const blockerLids = captionBlockerRows([main, pr, cap, gridOnlyCover, captionOnlyCover, openRiffOverCaption], pr).map((w) => w.lid);
  assert.deepEqual(blockerLids, [91, 92, 70]);
});

test('riff-notes-added: clearStuckPopups is strictly Escape-only (zero stray clicks) and recovers via settle-gated Escape or reports full failure diagnostics', async () => {
  const main = row(1, 'TFruityLoopsMainForm', 0, 0, 3840, 2160);
  const popup = row(234, 'TQuickPopupMenuWindow', 226, 36, 437, 464);
  const cornerPanel = { ...row(55, 'TQuickEditToolbarPanel', 3800, 2100, 40, 60), child: true, parent: 1 };

  // 1. Stuck after r15 dismissPopups (3 short Escapes), then cleared on 1st settle-gated Escape with zero mouse clicks
  let popupOpen = true;
  let seq = 1;
  const events1 = [];
  const g1 = {
    async focusDesktop() { events1.push('focus'); },
    async escape() { events1.push('escape'); },
    async send(method, params) {
      events1.push(`send:${params.type}:${params.code}`);
      seq++;
      if (params.type === 'keyUp' && params.code === 'Escape') popupOpen = false;
    },
    async click() { events1.push('CLICK'); throw new Error('must never click desktop to dismiss popup'); },
    async ev(expr) {
      if (expr.includes('deskDumpBase64(false)')) return popupOpen ? `${tableLine(main)}\n${tableLine(cornerPanel)}\n${tableLine(popup)}` : `${tableLine(main)}\n${tableLine(cornerPanel)}`;
      if (expr.includes('latency?.records')) return expr.includes('new Promise') ? true : seq;
      return null;
    },
  };
  const res1 = await clearStuckPopups(g1, { forceEscape: true, settleMs: 20, pollMs: 5, base: [1, 55], extraEscapes: 2 });
  assert.equal(res1.cleared, true);
  assert.equal(res1.method, 'settled-escape');
  assert.ok(events1.includes('send:rawKeyDown:Escape'));
  assert.ok(!events1.includes('CLICK'));
  assert.match(res1.detail, /lid=234@\(226,36\) 437x464 vis=true/);

  // 2. Permanently stuck popup with a non-popup panel at the corner -> returns cleared=false with zero clicks
  let clicks2 = 0;
  const g2 = {
    async focusDesktop() {},
    async escape() {},
    async key() {},
    async click() { clicks2++; },
    async ev(expr) {
      if (expr.includes('deskDumpBase64(false)')) return `${tableLine(main)}\n${tableLine(cornerPanel)}\n${tableLine(popup)}`;
      return null;
    },
  };
  const res2 = await clearStuckPopups(g2, { forceEscape: true, settleMs: 10, pollMs: 5, base: [1, 55], extraEscapes: 2 });
  assert.equal(res2.cleared, false);
  assert.equal(clicks2, 0);
  assert.match(res2.detail, /after settled-escape:/);
  assert.match(res2.detail, /keys=esc#1:ungated,esc#2:ungated/);
});

test('riff-notes-added: sendKeySettled gates rawKeyDown and keyUp sequentially and surfaces settle timeouts', async () => {
  const trace = [];
  let seq = 10;
  const guest = {
    async send(method, params) {
      assert.equal(method, 'Input.dispatchKeyEvent');
      seq++;
      trace.push(`${params.type}:${params.code}:seq${seq}`);
    },
    async ev(expr) {
      if (expr.includes('latency?.records')) {
        if (expr.includes('new Promise')) { trace.push(`wait:${seq}`); return seq !== 12; }
        return seq;
      }
      return null;
    },
    async key() { throw new Error('should use gated send when latency records exist'); },
  };
  const out = await sendKeySettled(guest, 'ArrowDown', 'ArrowDown', 40, 200);
  assert.deepEqual(out, { gated: true, downOk: true, upOk: false });
  assert.deepEqual(trace, ['rawKeyDown:ArrowDown:seq11', 'wait:11', 'keyUp:ArrowDown:seq12', 'wait:12']);
});

test('riff-notes-added: evaluateClickRecords classifies valid, reordered, pending, dropped, incomplete, and move-stalled clicks', () => {
  const down = (tInject, tIdle = tInject + 10, dropped = null) => ({ desc: 'button L down at screen (2224, 604)', tInject, tIdle, dropped });
  const up = (tInject, tIdle = tInject + 10, dropped = null) => ({ desc: 'button L up at screen (2224, 604)', tInject, tIdle, dropped });

  const ok = evaluateClickRecords([down(1000, 1012), up(1062, 1075)]);
  assert.deepEqual(ok, { text: 'd:0ms,u:62ms', ordered: true, valid: true, stalled: false, pendingCount: 0, droppedCount: 0, reason: 'ok' });

  // Worker input-ring FIFO inversion: BUP injected inline before BDOWN flushes from driver.queue
  const reordered = evaluateClickRecords([down(1080, 1090), up(1020, 1030)]);
  assert.equal(reordered.valid, false);
  assert.equal(reordered.stalled, true);
  assert.equal(reordered.ordered, false);
  assert.equal(reordered.reason, 'reordered');

  // Trapped in driver.queue (tInject=null) and unfinished in engine (tIdle=null)
  const trapped = evaluateClickRecords([down(null, null), up(1050, 1060)]);
  assert.equal(trapped.stalled, true);
  assert.equal(trapped.pendingCount, 1);
  assert.equal(trapped.reason, 'pending');
  assert.equal(trapped.text, 'd:pend,u:0ms');

  const busy = evaluateClickRecords([down(1000, 1010), up(1060, null)]);
  assert.equal(busy.stalled, true);
  assert.equal(busy.pendingCount, 1);
  assert.equal(busy.reason, 'pending');
  assert.equal(busy.text, 'd:0ms,u:60ms(busy)');

  // Dropped, incomplete, no-records (fails closed: not a ring stall), error, and move stalls
  assert.equal(evaluateClickRecords([down(1000, 1010, 'queue full'), up(1060, 1070)]).reason, 'dropped');
  assert.equal(evaluateClickRecords([up(1060, 1070)]).reason, 'incomplete');
  const noRec = evaluateClickRecords([]);
  assert.equal(noRec.reason, 'no-records');
  assert.equal(noRec.valid, false);
  assert.equal(noRec.stalled, false);
  assert.equal(evaluateClickRecords(null).reason, 'error');
  assert.equal(evaluateClickRecords([down(1000, 1010), up(1060, 1070)], { moveOk: false, movePending: 1 }).reason, 'move-pending');
  assert.equal(evaluateClickRecords([down(1000, 1010), up(1060, 1070)], { moveOk: false, moveDropped: 1 }).reason, 'move-dropped');
});

test('riff-notes-added: decidePressAction fails closed on valid stationary clicks and retries only on delivery stalls or rect shifts', () => {
  assert.equal(decidePressAction({ gone: true, click: { stalled: false }, attempt: 0 }), 'done');
  // Valid ordered click on an unmoved window that did not close -> must NEVER retry (zero masking)
  assert.equal(decidePressAction({ gone: false, click: { stalled: false }, rectChanged: false, attempt: 0, maxAttempts: 2 }), 'fail');
  // Stalled delivery -> retries up to maxAttempts, then fails
  assert.equal(decidePressAction({ gone: false, click: { stalled: true }, rectChanged: false, attempt: 0, maxAttempts: 2 }), 'retry');
  assert.equal(decidePressAction({ gone: false, click: { stalled: true }, rectChanged: false, attempt: 1, maxAttempts: 2 }), 'fail');
  // Mid-click window movement -> retries once on updated coordinates
  assert.equal(decidePressAction({ gone: false, click: { stalled: false }, rectChanged: true, attempt: 0, maxAttempts: 2 }), 'retry');
  assert.equal(decidePressAction({ gone: false, click: { stalled: false }, rectChanged: true, attempt: 1, maxAttempts: 2 }), 'fail');
});

test('riff-notes-added: clickSettled gates move, mousePressed, and mouseReleased sequentially and falls back when ungated', async () => {
  const trace = [];
  let seq = 20;
  const records = [];
  const guest = {
    async pointAt(gx, gy) { return { x: gx / 2, y: gy / 2 }; },
    async send(method, params) {
      assert.equal(method, 'Input.dispatchMouseEvent');
      seq++;
      trace.push(`${params.type}:seq${seq}`);
      if (params.type === 'mousePressed') records.push({ seq, desc: 'button L down at screen (2224, 604)', tInject: 1000, tIdle: 1012, dropped: null });
      if (params.type === 'mouseReleased') records.push({ seq, desc: 'button L up at screen (2224, 604)', tInject: 1065, tIdle: 1080, dropped: null });
    },
    async ev(expr) {
      if (expr.includes('new Promise')) {
        trace.push(`wait:seq${seq}`);
        return { ok: true, count: 1, pending: 0, dropped: 0 };
      }
      if (expr.includes('.map((r) =>')) return records;
      if (expr.includes('latency?.records')) return seq;
      return null;
    },
    async click() { throw new Error('must use settle-gated dispatch when latency hook exists'); },
  };
  const res = await clickSettled(guest, 2224, 604, { settleMs: 200, postMoveMs: 0, holdMs: 0, postUpMs: 0 });
  assert.equal(res.gated, true);
  assert.equal(res.valid, true);
  assert.equal(res.stalled, false);
  assert.equal(res.reason, 'ok');
  assert.match(res.diag, /inj d:0ms,u:65ms, ok/);
  assert.deepEqual(trace, [
    'mouseMoved:seq21', 'wait:seq21',
    'mousePressed:seq22', 'wait:seq22',
    'mouseReleased:seq23', 'wait:seq23',
  ]);

  // Skips mouseReleased when mousePressed emits 0 records (did not reach #desktop -> no-records, fails closed)
  const traceNoRec = [];
  const noRecGuest = {
    async pointAt(gx, gy) { return { x: gx, y: gy }; },
    async send(method, params) { traceNoRec.push(params.type); },
    async ev(expr) {
      if (expr.includes('new Promise')) return { ok: false, count: 0, pending: 0, dropped: 0 };
      if (expr.includes('.map((r) =>')) return [];
      if (expr.includes('latency?.records')) return 5;
      return null;
    },
    async click() { throw new Error('must not call ungated click'); },
  };
  const noRecRes = await clickSettled(noRecGuest, 100, 200, { settleMs: 10, postMoveMs: 0, holdMs: 0, postUpMs: 0 });
  assert.equal(noRecRes.reason, 'no-records');
  assert.equal(noRecRes.stalled, false);
  assert.match(noRecRes.diag, /u:skip.*css=\(100,200\)/);
  assert.deepEqual(traceNoRec, ['mouseMoved', 'mousePressed']);

  // Fallback when latency hook is absent
  const clicks = [];
  const ungatedGuest = {
    async pointAt(gx, gy) { return { x: gx, y: gy }; },
    async send() { throw new Error('should not dispatch raw CDP without latency hook'); },
    async ev() { return null; },
    async click(x, y) { clicks.push({ x, y }); },
  };
  const fallback = await clickSettled(ungatedGuest, 100, 200, { postMoveMs: 0, holdMs: 0, postUpMs: 0 });
  assert.equal(fallback.gated, false);
  assert.equal(fallback.reason, 'ungated');
  assert.deepEqual(clicks, [{ x: 100, y: 200 }]);
});

test('riff-notes-added: pressRiffButton retries stalled Cancel clicks, never retries valid stationary failures, and adapts to rect shifts', async () => {
  const main = row(1, 'TFruityLoopsMainForm', 0, 0, 3840, 2160);
  const riff0 = row(70, 'TPRScoreCreatorForm', 1586, 574, 668, 1012, { text: 'Piano roll - riff machine' });

  const makeMockGuest = ({ onAttempt, rectFor }) => {
    let seq = 0;
    let attemptIdx = -1;
    let open = true;
    let curRecords = [];
    const dispatches = [];
    return {
      dispatches,
      async pointAt(gx, gy) { return { x: gx / 2, y: gy / 2 }; },
      async send(method, params) {
        if (method !== 'Input.dispatchMouseEvent') throw new Error(`unexpected ${method}`);
        seq++;
        if (params.type === 'mousePressed') {
          attemptIdx++;
          dispatches.push({ x: params.x, y: params.y });
          const cfg = onAttempt(attemptIdx);
          curRecords = cfg.records;
          if (cfg.closes) open = false;
        }
      },
      async ev(expr) {
        if (expr.includes('deskDumpBase64(false)')) {
          if (!open) return tableLine(main);
          const r = rectFor ? rectFor(attemptIdx) : riff0;
          return `${tableLine(main)}\n${tableLine(r)}`;
        }
        if (expr.includes('new Promise')) return { ok: true, count: 2, pending: 0, dropped: 0 };
        if (expr.includes('.map((r) =>')) return curRecords;
        if (expr.includes('latency?.records')) return seq;
        return null;
      },
    };
  };

  // 1. Live 152023371184 replay: attempt 1 stalls (BDOWN pending in driver.queue, stays open), drains pending before attempt 2 settles and closes
  const gRetry = makeMockGuest({
    onAttempt: (i) => (i === 0
      ? { closes: false, records: [{ desc: 'button L down at screen (2224, 604)', tInject: null, tIdle: null, dropped: null }, { desc: 'button L up at screen (2224, 604)', tInject: 1050, tIdle: 1060, dropped: null }] }
      : { closes: true, records: [{ desc: 'button L down at screen (2224, 604)', tInject: 2000, tIdle: 2010, dropped: null }, { desc: 'button L up at screen (2224, 604)', tInject: 2060, tIdle: 2070, dropped: null }] }),
  });
  const resRetry = await pressRiffButton(gRetry, riff0, false, {
    maxAttempts: 2, retryWaitMs: 0, finalWaitMs: 0, betweenMs: 0, clickOpts: { postMoveMs: 0, holdMs: 0, postUpMs: 0 },
  });
  assert.equal(resRetry.pressed, true);
  assert.equal(resRetry.gone, true);
  assert.equal(resRetry.attempts.length, 2);
  assert.match(resRetry.attempts[0], /pending/);
  assert.match(resRetry.attempts[1], /ok\)$/);

  // 1b. Pending drain closes Riff window before retry -> skips 2nd click so no stray click lands on Piano roll grid underneath
  let drainCalls = 0;
  let drainOpen = true;
  let drainSeq = 0;
  const drainPresses = [];
  const gDrainCloses = {
    async pointAt(gx, gy) { return { x: gx / 2, y: gy / 2 }; },
    async send(method, params) {
      drainSeq++;
      if (params.type === 'mousePressed') drainPresses.push(params);
    },
    async ev(expr) {
      if (expr.includes('deskDumpBase64(false)')) return drainOpen ? `${tableLine(main)}\n${tableLine(riff0)}` : tableLine(main);
      if (expr.includes('new Promise')) {
        // The 4th waitRecordsState call is the pre-retry pending drain (after move, down, up)
        drainCalls++;
        if (drainCalls === 4) drainOpen = false;
        return { ok: true, count: 1, pending: 0, dropped: 0 };
      }
      if (expr.includes('.map((r) =>')) {
        return [{ desc: 'button L down at screen (2224, 604)', tInject: null, tIdle: null, dropped: null }, { desc: 'button L up at screen (2224, 604)', tInject: 1050, tIdle: 1060, dropped: null }];
      }
      if (expr.includes('latency?.records')) return drainSeq;
      return null;
    },
  };
  const resDrainCloses = await pressRiffButton(gDrainCloses, riff0, false, {
    maxAttempts: 2, retryWaitMs: 0, finalWaitMs: 0, betweenMs: 0, clickOpts: { postMoveMs: 0, holdMs: 0, postUpMs: 0 },
  });
  assert.equal(resDrainCloses.pressed, true);
  assert.equal(resDrainCloses.gone, true);
  assert.equal(drainPresses.length, 1, 'must not dispatch a second click after pending drain closed the window');
  assert.equal(drainCalls, 4, 'must drain pending records before re-reading the window table');

  // 2. Zero-masking guard: attempt 1 delivers a clean ordered click on a stationary window that stays open -> fails closed after 1 attempt
  const gNoMask = makeMockGuest({
    onAttempt: () => ({
      closes: false,
      records: [{ desc: 'button L down at screen (2224, 604)', tInject: 1000, tIdle: 1010, dropped: null }, { desc: 'button L up at screen (2224, 604)', tInject: 1060, tIdle: 1070, dropped: null }],
    }),
  });
  const resNoMask = await pressRiffButton(gNoMask, riff0, false, {
    maxAttempts: 2, retryWaitMs: 0, finalWaitMs: 0, betweenMs: 0, clickOpts: { postMoveMs: 0, holdMs: 0, postUpMs: 0 },
  });
  assert.equal(resNoMask.pressed, true);
  assert.equal(resNoMask.gone, false);
  assert.equal(resNoMask.attempts.length, 1);
  assert.equal(gNoMask.dispatches.length, 1);

  // 3. Mid-click window shift -> retries once at updated live coordinates and closes
  const shiftedRiff = row(70, 'TPRScoreCreatorForm', 1686, 674, 668, 1012, { text: 'Piano roll - riff machine' });
  const gMoved = makeMockGuest({
    rectFor: (attemptIdx) => (attemptIdx < 0 ? riff0 : shiftedRiff),
    onAttempt: (i) => ({
      closes: i === 1,
      records: [{ desc: 'button L down at screen (2224, 604)', tInject: 1000 + i * 500, tIdle: 1010 + i * 500, dropped: null }, { desc: 'button L up at screen (2224, 604)', tInject: 1060 + i * 500, tIdle: 1070 + i * 500, dropped: null }],
    }),
  });
  const resMoved = await pressRiffButton(gMoved, riff0, false, {
    maxAttempts: 2, retryWaitMs: 0, finalWaitMs: 0, betweenMs: 0, clickOpts: { postMoveMs: 0, holdMs: 0, postUpMs: 0 },
  });
  assert.equal(resMoved.pressed, true);
  assert.equal(resMoved.gone, true);
  assert.equal(resMoved.attempts.length, 2);
  assert.match(resMoved.attempts[0], /rect-moved/);
  assert.ok(gMoved.dispatches[1].x > gMoved.dispatches[0].x && gMoved.dispatches[1].y > gMoved.dispatches[0].y);

  // 4. Window already gone before attempt 0 -> zero clicks, pressed=false (fails closed in ok)
  const gGone = {
    async ev() { return tableLine(main); },
    async send() { throw new Error('must not click when window is already gone'); },
  };
  const resGone = await pressRiffButton(gGone, riff0, false, {
    maxAttempts: 2, retryWaitMs: 0, finalWaitMs: 0, betweenMs: 0, clickOpts: { postMoveMs: 0, holdMs: 0, postUpMs: 0 },
  });
  assert.deepEqual(resGone, { pressed: false, gone: true, attempts: [] });
});

test('riff-notes-added: runAcceptAfterCancel runs Accept on clean close or draw-failure with closed modal, and cleans up + skips only when modal stays open', async () => {
  const main = row(1, 'TFruityLoopsMainForm', 0, 0, 3840, 2160);
  const riff0 = row(70, 'TPRScoreCreatorForm', 1586, 574, 668, 1012, { text: 'Piano roll - riff machine' });

  // 1. Clean Cancel close -> runs Accept reusing unobstructed after snapshot
  const reusedArgs = [];
  const dummyAfter = { pic: 'clean-after', still: true };
  const cleanRes = await runAcceptAfterCancel(
    {},
    { opened: true, pressed: true, gone: true, openLid: null, front: { visible: true, afterCovering: [] }, after: dummyAfter },
    async (reuse) => { reusedArgs.push(reuse); return { opened: true, pressed: true, gone: true, changed: 9000 }; },
  );
  assert.equal(cleanRes.changed, 9000);
  assert.deepEqual(reusedArgs, [dummyAfter]);

  // 2. Cancel failed in !drawn.drawn with window already closed / cleaned (openLid=null, gone=false) -> STILL runs Accept with reuseBefore=null and zero Escape calls
  const drawFailArgs = [];
  const drawFailGuest = {
    async focusDesktop() { throw new Error('must not send cleanup Escape when openLid is null'); },
    async send() { throw new Error('must not send cleanup Escape when openLid is null'); },
  };
  const drawFailRes = await runAcceptAfterCancel(
    drawFailGuest,
    { opened: true, pressed: false, gone: false, openLid: null, front: null, after: null },
    async (reuse) => { drawFailArgs.push(reuse); return { opened: true, pressed: true, gone: true, changed: 8000 }; },
  );
  assert.equal(drawFailRes.changed, 8000);
  assert.deepEqual(drawFailArgs, [null]);

  // 3. Cancel left modal visibly open (openLid=70) -> focusDesktop + settle-gated Escape cleanup, skips Accept
  let modalOpen = true;
  let seq = 1;
  const events3 = [];
  let acceptCalled3 = false;
  const gStale = {
    async focusDesktop() { events3.push('focus'); },
    async send(method, params) {
      events3.push(`${params.type}:${params.code}`);
      seq++;
      if (params.type === 'keyUp' && params.code === 'Escape') modalOpen = false;
    },
    async ev(expr) {
      if (expr.includes('deskDumpBase64(false)')) return modalOpen ? `${tableLine(main)}\n${tableLine(riff0)}` : tableLine(main);
      if (expr.includes('latency?.records')) return expr.includes('new Promise') ? true : seq;
      return null;
    },
  };
  const staleRes = await runAcceptAfterCancel(
    gStale,
    { opened: true, pressed: true, gone: false, openLid: 70, front: { visible: true, afterCovering: ['TPRScoreCreatorForm'] } },
    async () => { acceptCalled3 = true; return { opened: true }; },
    { cleanupMs: 0 },
  );
  assert.equal(acceptCalled3, false);
  assert.equal(staleRes.opened, false);
  assert.equal(staleRes.gone, false);
  assert.equal(staleRes.label, 'skipped');
  assert.deepEqual(events3, ['focus', 'rawKeyDown:Escape', 'keyUp:Escape']);
  assert.match(staleRes.diag, /skipped: Cancel left Riff machine open \(lid=70, cleanupEsc=true\)/);

  // 4. Cancel left modal open and cleanup Escape also fails to close it -> still skips Accept with cleanupEsc=false
  let acceptCalled4 = false;
  const gStuck = {
    async focusDesktop() {},
    async key() {},
    async ev(expr) {
      if (expr.includes('deskDumpBase64(false)')) return `${tableLine(main)}\n${tableLine(riff0)}`;
      return null;
    },
  };
  const stuckRes = await runAcceptAfterCancel(
    gStuck,
    { opened: true, pressed: true, gone: false, openLid: 70, front: null },
    async () => { acceptCalled4 = true; return { opened: true }; },
    { cleanupMs: 0 },
  );
  assert.equal(acceptCalled4, false);
  assert.equal(stuckRes.label, 'skipped');
  assert.match(stuckRes.diag, /skipped: Cancel left Riff machine open \(lid=70, cleanupEsc=false\)/);

  // 5. Cancel timed out (opened=false, openLid=null) and TPRScoreCreatorForm leaked late -> cleans up with Escape and runs Accept cleanly
  let leakedOpen = true;
  let seq5 = 1;
  const events5 = [];
  const acceptReused5 = [];
  const gLeaked = {
    async focusDesktop() { events5.push('focus'); },
    async send(method, params) {
      events5.push(`${params.type}:${params.code}`);
      seq5++;
      if (params.type === 'keyUp' && params.code === 'Escape') leakedOpen = false;
    },
    async ev(expr) {
      if (expr.includes('deskDumpBase64(false)')) return leakedOpen ? `${tableLine(main)}\n${tableLine(riff0)}` : tableLine(main);
      if (expr.includes('latency?.records')) return expr.includes('new Promise') ? true : seq5;
      return null;
    },
  };
  const leakedRes = await runAcceptAfterCancel(
    gLeaked,
    { opened: false, pressed: false, gone: false, openLid: null, front: null },
    async (reuse) => { acceptReused5.push(reuse); return { opened: true, pressed: true, gone: true, changed: 12000 }; },
    { cleanupMs: 0 },
  );
  assert.equal(leakedRes.changed, 12000);
  assert.deepEqual(acceptReused5, [null]);
  assert.deepEqual(events5, ['focus', 'rawKeyDown:Escape', 'keyUp:Escape']);
});

test('riff-notes-added: waitRiffWindow does not bail early as stuckPopup while Enter is still executing (engine-running or pending input) and still detects genuinely stuck idle popups', async () => {
  const main = row(1, 'TFruityLoopsMainForm', 0, 0, 3840, 2160);
  const popup = row(177, 'TQuickPopupMenuWindow', 452, 72, 847, 941);
  const riff0 = row(228, 'TPRScoreCreatorForm', 1586, 574, 668, 1012, { text: 'Piano roll - riff machine' });

  // 1. Live 152166668685 replay: popup stays visible while engine is engine-running loading Riff machine, then becomes idle right before Riff registers -> idleSince resets while busy so it keeps waiting and catches late TPRScoreCreatorForm
  let poll1 = 0;
  const gBusyState = {
    async state() { return { state: poll1 < 3 ? 'engine-running' : 'engine-idle' }; },
    async ev(expr) {
      if (expr.includes('deskDumpBase64(false)')) {
        poll1++;
        return poll1 < 4 ? `${tableLine(main)}\n${tableLine(popup)}` : `${tableLine(main)}\n${tableLine(riff0)}`;
      }
      if (expr.includes('new Promise')) return { ok: true, count: 1, pending: 0, dropped: 0 };
      return null;
    },
  };
  const res1 = await waitRiffWindow(gBusyState, [1], 177, 2000, 15, { enterMark: 10, pollMs: 2 });
  assert.equal(res1.stuckPopup, false);
  assert.equal(res1.row?.lid, 228);

  // 2. Engine reports idle transiently but Enter input record is still pending -> keeps waiting and catches late TPRScoreCreatorForm
  let poll2 = 0;
  const gBusyInput = {
    async state() { return { state: 'engine-idle' }; },
    async ev(expr) {
      if (expr.includes('deskDumpBase64(false)')) {
        poll2++;
        return poll2 < 3 ? `${tableLine(main)}\n${tableLine(popup)}` : `${tableLine(main)}\n${tableLine(riff0)}`;
      }
      if (expr.includes('new Promise')) return { ok: false, count: 1, pending: 1, dropped: 0 };
      return null;
    },
  };
  const res2 = await waitRiffWindow(gBusyInput, [1], 177, 2000, 15, { enterMark: 10, pollMs: 2 });
  assert.equal(res2.stuckPopup, false);
  assert.equal(res2.row?.lid, 228);

  // 3. Genuinely stuck popup (engine-idle + 0 pending Enter records for >= stuckMs) -> bails early with stuckPopup=true
  const gStuck = {
    async state() { return { state: 'engine-idle' }; },
    async ev(expr) {
      if (expr.includes('deskDumpBase64(false)')) return `${tableLine(main)}\n${tableLine(popup)}`;
      if (expr.includes('new Promise')) return { ok: true, count: 2, pending: 0, dropped: 0 };
      return null;
    },
  };
  const res3 = await waitRiffWindow(gStuck, [1], 177, 2000, 10, { enterMark: 10, pollMs: 2 });
  assert.equal(res3.row, null);
  assert.equal(res3.stuckPopup, true);
});

test('riff-notes-added: scenario preserves unchanged pass criteria (RIFF_MIN_CHANGED=5000, expectFail=null, no expectStop) and routes post-Cancel through runAcceptAfterCancel', () => {
  assert.equal(r22.name, 'riff-notes-added');
  assert.equal(r22.expectFail, null);
  assert.equal(r22.expectStop, undefined);
  assert.deepEqual(r22.covers, ['windows/piano/riff']);
  const src = fs.readFileSync(path.join(here, '..', 'scenarios/regression/r22-riff-notes-added.mjs'), 'utf8');
  assert.match(src, /const RIFF_MIN_CHANGED = 5000;/);
  assert.match(src, /const ok = cancel\.opened && cancel\.pressed && cancel\.gone && cancel\.changed < RIFF_MIN_CHANGED/);
  assert.match(src, /&& accept\.opened && accept\.pressed && accept\.gone && accept\.changed >= RIFF_MIN_CHANGED && state === 'engine-idle';/);
  assert.match(src, /const accept = await runAcceptAfterCancel\(guest, cancel,/);
});
