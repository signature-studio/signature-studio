import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';
import r22, {
  captionBlockerRows,
  clearStuckPopups,
  clipRectCss,
  coveringRows,
  frontPianoRoll,
  neutralPark,
  pressPoint,
  riffDrawn,
  safeCaptionPoint,
  sendKeySettled,
  settledRun,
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
  assert.deepEqual(clipRectCss(g1, { x: 1753, y: 827, w: 334, h: 506 }), { x: 1753, y: 827, width: 334, height: 506, scale: 1 });
  const g2 = { x: 0, y: 0, w: 1920, h: 1080, gw: 3840, gh: 2160, dpr: 2 };
  assert.deepEqual(clipRectCss(g2, { x: 1586, y: 574, w: 668, h: 1012 }), { x: 793, y: 287, width: 334, height: 506, scale: 1 });
  // clamps cleanly at viewport right/bottom edge
  assert.deepEqual(clipRectCss(g2, { x: 3700, y: 2100, w: 300, h: 200 }), { x: 1850, y: 1050, width: 70, height: 30, scale: 1 });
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

test('riff-notes-added: riffDrawn waits for rect stability + idle advance + consecutive non-black clipped hashes, and rejects changing pictures', async () => {
  const main = row(1, 'TFruityLoopsMainForm', 0, 0, 3840, 2160);
  const riff0 = row(70, 'TPRScoreCreatorForm', 1586, 574, 668, 1012, { text: 'Piano roll - riff machine' });
  const litPng = solidPng(8, 8, 90, 100, 110).toString('base64');
  const darkPng = solidPng(8, 8, 0, 0, 0).toString('base64');

  // 1. Waits until idleN advances past idleMark and consecutive clipped hashes converge (1 dark + 3 identical lit = 4 captures, 0 full 4K dumps)
  let poll = 0, clipCalls = 0, fullDumps = 0;
  const guest1 = {
    async state() { return { state: 'engine-idle' }; },
    async send(method) {
      if (method === 'Page.captureScreenshot') {
        clipCalls++;
        return { data: clipCalls === 1 ? darkPng : litPng };
      }
      throw new Error(`unexpected send ${method}`);
    },
    async ev(expr) {
      if (expr.includes('deskDumpBase64(false)')) { poll++; return [tableLine(main), tableLine(riff0)].join('\n'); }
      if (expr.includes('deskDumpBase64(true)')) { fullDumps++; throw new Error('should not call 4K dump when clip works'); }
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
  assert.deepEqual(d1.rect, { x: 1586, y: 574, w: 668, h: 1012 });

  // 2. Fixed rectangle + idle advanced + non-black picture that keeps changing every capture -> drawn=false
  let frameIdx = 0;
  const guestChanging = {
    async state() { return { state: 'engine-idle' }; },
    async send() {
      frameIdx++;
      const c = 40 + (frameIdx * 17) % 180;
      return { data: solidPng(8, 8, c, 100, 120).toString('base64') };
    },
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
    async send() { return { data: litPng }; },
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
    async send() { return { data: darkPng }; },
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

test('riff-notes-added: scenario preserves unchanged pass criteria (RIFF_MIN_CHANGED=5000, expectFail=null, no expectStop)', () => {
  assert.equal(r22.name, 'riff-notes-added');
  assert.equal(r22.expectFail, null);
  assert.equal(r22.expectStop, undefined);
  assert.deepEqual(r22.covers, ['windows/piano/riff']);
  const src = fs.readFileSync(path.join(here, '..', 'scenarios/regression/r22-riff-notes-added.mjs'), 'utf8');
  assert.match(src, /const RIFF_MIN_CHANGED = 5000;/);
  assert.match(src, /const ok = cancel\.opened && cancel\.pressed && cancel\.gone && cancel\.changed < RIFF_MIN_CHANGED/);
  assert.match(src, /&& accept\.opened && accept\.pressed && accept\.gone && accept\.changed >= RIFF_MIN_CHANGED && state === 'engine-idle';/);
});
