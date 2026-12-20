// Unit tests for tools/e2e/lib/audio.mjs (#2287 record-toggle and #2500 active sample-rate helpers).
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import {
  CHECKS,
  IN_W_RATE,
  PLACE,
  activeSampleRate,
  boxAt,
  captureLevel,
  captureStereo,
  clickPeaks,
  evaluateRecordToggle,
  evaluateSampleRate,
  framesForSeconds,
  isRecordPromptWindow,
  maxRgbDelta,
  onsetDebounceFrames,
  pickRecordDialogTarget,
  takeClicksExpression,
  takeLevelExpression,
} from '../lib/audio.mjs';
import { POPUP } from '../lib/common.mjs';

function makePic(w, h, fill = [40, 40, 40, 255]) {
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

function paintBox(pic, rect, rgba) {
  const bytes = Buffer.from(pic.bytes);
  for (let y = rect.y; y < rect.y + rect.h; y++) {
    for (let x = rect.x; x < rect.x + rect.w; x++) {
      const i = y * pic.stride + 4 * x;
      bytes[i] = rgba[0];
      bytes[i + 1] = rgba[1];
      bytes[i + 2] = rgba[2];
      bytes[i + 3] = rgba[3];
    }
  }
  return { ...pic, bytes };
}

function makePulseBuffer(totalFrames, pulses) {
  const frames = new Float32Array(totalFrames * 2);
  for (const { at, amp = 0.8, len = 16 } of pulses) {
    for (let k = 0; k < len && at + k < totalFrames; k++) {
      frames[2 * (at + k)] = amp;
      frames[2 * (at + k) + 1] = amp;
    }
  }
  return frames;
}

// ---- #2500: sample-rate & active-rate capture helpers ----

test('framesForSeconds and onsetDebounceFrames derive frame counts from the active sample rate', () => {
  assert.equal(framesForSeconds(44100, 2), 88200);
  assert.equal(framesForSeconds(48000, 2), 96000);
  assert.equal(framesForSeconds(96000, 0.5), 48000);
  assert.equal(onsetDebounceFrames(44100), 4410);
  assert.equal(onsetDebounceFrames(48000), 4800);
  assert.equal(onsetDebounceFrames(96000), 9600);
  assert.throws(() => framesForSeconds(0, 2), /invalid sample rate/);
  assert.throws(() => framesForSeconds(48000, 0), /invalid duration/);
  assert.throws(() => onsetDebounceFrames(NaN), /invalid sample rate/);
});

test('takeLevelExpression and takeClicksExpression use 100 ms debounce and timestamps scaled to 48 kHz', () => {
  // At 48 kHz, 100 ms is 4800 frames: a second pulse at +4500 frames (93.75 ms) is debounced,
  // whereas at 44.1 kHz (4410 frames) it would have been counted erroneously as a second onset.
  const frames = makePulseBuffer(96000, [
    { at: 1000, amp: 0.9 },
    { at: 5500, amp: 0.85 }, // +4500 frames (< 4800 debounce at 48 kHz)
    { at: 48000, amp: 0.9 }, // t = 1.0 s at 48 kHz
    { at: 72000, amp: 0.5 }, // t = 1.5 s at 48 kHz
  ]);

  const levelCtx = { window: { __app: { audio: { captures: [{ valid: true, validFrames: 96000, frames }] } } } };
  const level = vm.runInNewContext(takeLevelExpression(0, 48000), levelCtx);
  assert.equal(level.valid, true);
  assert.equal(level.frames, 96000);
  assert.equal(level.onsets, 3);

  const clicksCtx = { window: { __app: { audio: { captures: [{ valid: true, validFrames: 96000, frames }] } } } };
  const clicks = vm.runInNewContext(takeClicksExpression(0, 48000), clicksCtx);
  assert.equal(clicks.valid, true);
  assert.equal(clicks.clicks.length, 3);
  assert.ok(Math.abs(clicks.clicks[1].t - 1.0) < 1e-6);
  assert.ok(Math.abs(clicks.clicks[2].t - 1.5) < 1e-6);
});

test('captureLevel, captureStereo, and clickPeaks arm captures with active ctx.sampleRate and fail closed without one', async () => {
  const armed = [];
  const fakeFrames = makePulseBuffer(48000, [{ at: 100, amp: 0.8 }, { at: 24000, amp: 0.8 }]);
  const captures = [];
  const audio = {
    ctx: { sampleRate: 48000 },
    captures,
    armCapture(n) {
      armed.push(n);
      captures.push({ valid: true, validFrames: n, frames: fakeFrames });
    },
  };
  const guest = {
    async ev(expr) {
      return vm.runInNewContext(expr, { window: { __app: { audio } } });
    },
  };

  assert.equal(await activeSampleRate(guest), 48000);
  const lvl = await captureLevel(guest, 1);
  const st = await captureStereo(guest, 1.5);
  const cl = await clickPeaks(guest, 1);
  assert.deepEqual(armed, [48000, 72000, 48000]);
  assert.equal(lvl.onsets, 2);
  assert.equal(st.valid, true);
  assert.equal(cl.clicks.length, 2);
  assert.ok(Math.abs(cl.clicks[1].t - 0.5) < 1e-6);

  const noCtxGuest = {
    async ev(expr) {
      return vm.runInNewContext(expr, { window: { __app: { audio: { ctx: null } } } });
    },
  };
  await assert.rejects(() => activeSampleRate(noCtxGuest), /no active AudioContext sampleRate/);
});

test('IN_W_RATE matches IN_W.RATE in app/src/audio/ring-layout.ts', () => {
  const src = readFileSync(new URL('../../../app/src/audio/ring-layout.ts', import.meta.url), 'utf8');
  const block = src.match(/export\s+const\s+IN_W\s*=\s*\{([\s\S]*?)\}\s*as\s+const/);
  assert.ok(block, 'IN_W definition must exist in app/src/audio/ring-layout.ts');
  const rate = block[1].match(/\bRATE\s*:\s*(\d+)/);
  assert.ok(rate, 'IN_W.RATE must exist in app/src/audio/ring-layout.ts');
  assert.equal(IN_W_RATE, Number(rate[1]));
});

test('evaluateSampleRate and CHECKS[sample-rate] verify guest-accepted rate without self-comparing opts.sampleRate', async () => {
  // Valid at 44.1 kHz
  assert.equal(
    evaluateSampleRate({ context: 44100, ring: 44100, inRing: 44100, deviceState: 'playing', ringState: 2, publishes: 40, publishedFrames: 20480 }).ok,
    true,
  );
  // Valid at 48 kHz
  assert.equal(
    evaluateSampleRate({ context: 48000, ring: 48000, inRing: 48000, deviceState: 'playing', ringState: 2, publishes: 40, publishedFrames: 20480 }).ok,
    true,
  );
  // Non-vacuous: fails if guest never opened device or published 0 frames even when ring rate === ctx rate
  assert.equal(
    evaluateSampleRate({ context: 48000, ring: 48000, inRing: 48000, deviceState: 'closed', ringState: 0, publishes: 0, publishedFrames: 0 }).ok,
    false,
  );
  // Fails if guest opened at 44.1 kHz while page AudioContext is 48 kHz
  assert.equal(
    evaluateSampleRate({ context: 48000, ring: 44100, inRing: 48000, deviceState: 'playing', ringState: 2, publishes: 40, publishedFrames: 20480 }).ok,
    false,
  );
  // Fails if input ring IN_W.RATE is missing or mismatches context
  assert.equal(
    evaluateSampleRate({ context: 48000, ring: 48000, inRing: null, deviceState: 'playing', ringState: 2, publishes: 40, publishedFrames: 20480 }).ok,
    false,
  );
  assert.equal(
    evaluateSampleRate({ context: 48000, ring: 48000, inRing: 44100, deviceState: 'playing', ringState: 2, publishes: 40, publishedFrames: 20480 }).ok,
    false,
  );

  // CHECKS['sample-rate'] works even when opts.sampleRate is completely absent
  const inSab = new SharedArrayBuffer(64);
  const inHeader = new Int32Array(inSab);
  Atomics.store(inHeader, IN_W_RATE, 48000);
  const audioObj = {
    opts: {},
    ctx: { sampleRate: 48000 },
    inHeader,
    counters: () => ({ rate: 48000, state: 2, publishes: 12, publishedFrames: 6144 }),
    detail: () => ({ sampleRate: 48000, deviceState: 'playing' }),
  };
  const guest = {
    async ev(expr) {
      return vm.runInNewContext(expr, { window: { __app: { audio: audioObj } }, Atomics });
    },
  };
  const r = await CHECKS['sample-rate'](guest);
  assert.equal(r.ok, true);
  assert.equal(r.results.contextRate, 48000);
  assert.equal(r.results.ringRate, 48000);
  assert.equal(r.results.inputRingRate, 48000);
});

// ---- #2287: record-toggle & native recording dialog helpers ----

test('maxRgbDelta and evaluateRecordToggle tolerate 1-LSB repaint delta while rejecting false toggles and unclosed prompts', () => {
  const rect = boxAt(PLACE.record, 14);
  const base = makePic(500, 60, [40, 40, 40, 255]);
  const armed = paintBox(base, rect, [241, 40, 40, 255]);
  const restoredExact = makePic(500, 60, [40, 40, 40, 255]);
  const restored1Lsb = paintBox(base, { x: rect.x + 2, y: rect.y + 2, w: 4, h: 4 }, [41, 40, 40, 255]);
  const stuckArmed = paintBox(base, rect, [200, 40, 40, 255]);

  assert.equal(maxRgbDelta(base, armed, rect), 201);
  assert.equal(maxRgbDelta(base, restored1Lsb, rect), 1);
  assert.equal(maxRgbDelta(base, restoredExact, rect), 0);
  assert.throws(() => maxRgbDelta(base, makePic(100, 60), rect), /incomparable picture frames/);
  assert.throws(() => maxRgbDelta(base, armed, { x: 9999, y: 9999, w: 10, h: 10 }), /rectangle outside picture bounds/);

  // Genuine toggle + 1-LSB restore passes
  const ok1 = evaluateRecordToggle(base, armed, restored1Lsb, rect, { dialogShown: true, dialogClosed: true });
  assert.equal(ok1.ok, true);
  assert.equal(ok1.toggleDelta, 201);
  assert.equal(ok1.restoreDelta, 1);

  // 1-LSB noise alone MUST NOT count as a toggle
  const noiseOnly = evaluateRecordToggle(base, restored1Lsb, restoredExact, rect);
  assert.equal(noiseOnly.ok, false);
  assert.equal(noiseOnly.changed, false);

  // Failing to disarm on second click MUST fail
  const notRestored = evaluateRecordToggle(base, armed, stuckArmed, rect);
  assert.equal(notRestored.ok, false);
  assert.equal(notRestored.restored, false);

  // Unclosed recording dialog MUST fail
  const unclosed = evaluateRecordToggle(base, armed, restoredExact, rect, { dialogShown: true, dialogClosed: false });
  assert.equal(unclosed.ok, false);
  assert.equal(unclosed.dialogOk, false);
});

test('pickRecordDialogTarget requires verified recording prompt caption/rows and fails closed on unverified windows', () => {
  const dlg = { lid: 500, cls: 'TMsgForm', title: 'Recording', x: 1000, y: 500, w: 400, h: 300 };

  // 1) Named child captions: picks "Notes and automation" (never Edison or Don't ask)
  const t1 = pickRecordDialogTarget(dlg, [
    { lid: 501, parent: 500, cls: 'TButton', text: 'Audio, into the Edison audio editor/recorder', vis: true, rect: [1020, 560, 360, 36] },
    { lid: 502, parent: 500, cls: 'TButton', text: 'Notes and automation', vis: true, rect: [1020, 650, 360, 36] },
    { lid: 503, parent: 500, cls: 'TCheckBox', text: "Don't ask this in the future", vis: true, rect: [1020, 740, 200, 24] },
  ]);
  assert.equal(t1.kind, 'click');
  assert.equal(t1.by, 'caption:Notes and automation');
  assert.equal(t1.x, 1200);
  assert.equal(t1.y, 668);

  // 2) Caption-verified prompt with 4 uncaptioned leaf rows inside a container panel: clicks 3rd leaf row
  const t2 = pickRecordDialogTarget(dlg, [
    { lid: 509, parent: 500, cls: 'TNewCaption', text: 'What would you like to record?', vis: true, rect: [1020, 510, 360, 24] },
    { lid: 510, parent: 500, cls: 'TVectorPanel', text: '', vis: true, rect: [1010, 540, 380, 220] },
    { lid: 511, parent: 510, cls: 'TVectorPanel', text: '', vis: true, rect: [1020, 550, 360, 36] },
    { lid: 512, parent: 510, cls: 'TVectorPanel', text: '', vis: true, rect: [1020, 595, 360, 36] },
    { lid: 513, parent: 510, cls: 'TVectorPanel', text: '', vis: true, rect: [1020, 640, 360, 36] },
    { lid: 514, parent: 510, cls: 'TVectorPanel', text: '', vis: true, rect: [1020, 685, 360, 36] },
  ]);
  assert.equal(t2.kind, 'click');
  assert.equal(t2.by, 'child-row-3');
  assert.equal(t2.y, 658);

  // 3) Arbitrary TQuickPopupMenuWindow without recording captions MUST fail closed (no blind ArrowDown x3)
  assert.equal(isRecordPromptWindow({ ...dlg, cls: POPUP, title: '' }, []), false);
  assert.equal(pickRecordDialogTarget({ ...dlg, cls: POPUP, title: '' }, []), null);

  // 4) Title-only window without prompt captions or option rows MUST fail closed (no blind proportional click)
  assert.equal(isRecordPromptWindow(dlg, []), false);
  assert.equal(pickRecordDialogTarget(dlg, []), null);
  assert.equal(pickRecordDialogTarget({ ...dlg, title: 'What would you like to record?' }, []), null);

  // 5) Unrecognized non-recording window (even with a generic "Don't ask" checkbox) returns null (fail closed)
  const unrelated = { lid: 520, cls: 'TInAppShopForm', title: 'Trial version', x: 1000, y: 500, w: 400, h: 300 };
  const genericDontAsk = [{ lid: 521, parent: 520, cls: 'TCheckBox', text: "Don't ask this in the future", vis: true, rect: [1020, 740, 200, 24] }];
  assert.equal(isRecordPromptWindow(unrelated, []), false);
  assert.equal(isRecordPromptWindow(unrelated, genericDontAsk), false);
  assert.equal(pickRecordDialogTarget(unrelated, genericDontAsk), null);
});

test('CHECKS[record-toggle] answers native first-click recording prompt and verifies arm + 1-LSB restore', async () => {
  const rect = boxAt(PLACE.record, 14);
  const basePic = makePic(500, 60, [40, 40, 40, 255]);
  const armedPic = paintBox(basePic, rect, [241, 40, 40, 255]);
  const disarmed1Lsb = paintBox(basePic, { x: rect.x + 1, y: rect.y + 1, w: 2, h: 2 }, [41, 40, 40, 255]);

  let armed = false;
  let dialogOpen = false;
  let clicksOnRecord = 0;
  const clicks = [];
  const dlg = { lid: 900, x: 100, y: 100, w: 300, h: 200, cls: 'TMsgForm', title: 'What would you like to record?' };

  const dumpWindows = () => {
    const lines = ['lid 1 at (0, 0) 500x60 vis 1 class "TFruityLoopsMainForm" title "FL Studio"'];
    if (dialogOpen) {
      lines.push(`lid ${dlg.lid} at (${dlg.x}, ${dlg.y}) ${dlg.w}x${dlg.h} vis 1 class "${dlg.cls}" title "${dlg.title}"`);
      lines.push(`child lid 901 parent lid ${dlg.lid} at (20, 100) 260x30 vis 1 class "TButton" text "Notes and automation"`);
    }
    return lines.join('\n');
  };

  const guest = {
    dumpRetries: 0,
    async pointAt(x, y) { return { x, y }; },
    async move() {},
    async focusDesktop() {},
    async escape() { dialogOpen = false; },
    async click(x, y) {
      clicks.push({ x, y });
      if (dialogOpen) {
        // Click on "Notes and automation" (100+20+130 = 250, 100+100+15 = 215)
        if (Math.abs(x - 250) <= 5 && Math.abs(y - 215) <= 5) {
          dialogOpen = false;
          armed = true;
        }
        return;
      }
      if (x === PLACE.record.x && y === PLACE.record.y) {
        clicksOnRecord++;
        if (clicksOnRecord === 1) {
          dialogOpen = true;
          armed = true;
        } else {
          armed = false;
        }
      }
    },
    async windows() {
      const list = [{ lid: 1, x: 0, y: 0, w: 500, h: 60, cls: 'TFruityLoopsMainForm', title: 'FL Studio' }];
      if (dialogOpen) list.push({ ...dlg });
      return list;
    },
    async ev(expr) {
      if (expr.includes('deskDumpBase64(false)')) return dumpWindows();
      if (expr.includes('deskDumpBase64(true)')) {
        const pic = armed ? armedPic : (clicksOnRecord >= 2 ? disarmed1Lsb : basePic);
        return { width: pic.w, height: pic.h, base64: pic.bytes.toString('base64') };
      }
      throw new Error(`unexpected ev: ${expr}`);
    },
  };

  const res = await CHECKS['record-toggle'](guest, { r: 14 });
  assert.equal(res.ok, true);
  assert.equal(res.results.changed, true);
  assert.equal(res.results.restored, true);
  assert.equal(res.results.toggleDelta, 201);
  assert.equal(res.results.restoreDelta, 1);
  assert.equal(res.results.dialogShown, true);
  assert.equal(res.results.dialogClosed, true);
  assert.equal(res.results.answeredBy, 'caption:Notes and automation');
  assert.equal(dialogOpen, false);
  assert.equal(clicks.length, 3);
});

test('CHECKS[record-toggle] fails closed and cleans up if the recording prompt refuses to close', async () => {
  const rect = boxAt(PLACE.record, 14);
  const basePic = makePic(500, 60, [40, 40, 40, 255]);
  const armedPic = paintBox(basePic, rect, [241, 40, 40, 255]);
  let dialogOpen = false;
  let escaped = 0;
  const dlg = { lid: 910, x: 100, y: 100, w: 300, h: 200, cls: 'TMsgForm', title: 'What would you like to record?' };

  const dumpWindows = () => {
    const lines = ['lid 1 at (0, 0) 500x60 vis 1 class "TFruityLoopsMainForm" title "FL Studio"'];
    if (dialogOpen) {
      lines.push(`lid ${dlg.lid} at (${dlg.x}, ${dlg.y}) ${dlg.w}x${dlg.h} vis 1 class "${dlg.cls}" title "${dlg.title}"`);
      lines.push(`child lid 911 parent lid ${dlg.lid} at (20, 100) 260x30 vis 1 class "TButton" text "Notes and automation"`);
    }
    return lines.join('\n');
  };

  const guest = {
    dumpRetries: 0,
    async pointAt(x, y) { return { x, y }; },
    async move() {},
    async focusDesktop() {},
    async escape() { escaped++; dialogOpen = false; },
    async click(x, y) {
      if (x === PLACE.record.x && y === PLACE.record.y && !dialogOpen) {
        dialogOpen = true;
      }
      // Deliberately ignore the option click so waitGone times out and closeNew cleanup runs
    },
    async windows() {
      const list = [{ lid: 1, x: 0, y: 0, w: 500, h: 60, cls: 'TFruityLoopsMainForm', title: 'FL Studio' }];
      if (dialogOpen) list.push({ ...dlg });
      return list;
    },
    async ev(expr) {
      if (expr.includes('deskDumpBase64(false)')) return dumpWindows();
      if (expr.includes('deskDumpBase64(true)')) {
        const pic = dialogOpen ? armedPic : basePic;
        return { width: pic.w, height: pic.h, base64: pic.bytes.toString('base64') };
      }
      throw new Error(`unexpected ev: ${expr}`);
    },
  };

  const res = await CHECKS['record-toggle'](guest, { r: 14 });
  assert.equal(res.ok, false);
  assert.equal(res.results.dialogShown, true);
  assert.equal(res.results.dialogClosed, false);
  assert.equal(res.results.answeredBy, 'caption:Notes and automation');
  assert.equal(dialogOpen, false);
  assert.ok(escaped >= 1);
});

test('CHECKS[record-toggle] fails closed and cleans up if answering opens an unintended window (e.g. Edison)', async () => {
  const rect = boxAt(PLACE.record, 14);
  const basePic = makePic(500, 60, [40, 40, 40, 255]);
  const armedPic = paintBox(basePic, rect, [241, 40, 40, 255]);
  let dialogOpen = false;
  let edisonOpen = false;
  let armed = false;
  let escaped = 0;
  const dlg = { lid: 920, x: 100, y: 100, w: 300, h: 200, cls: 'TMsgForm', title: 'What would you like to record?' };
  const edison = { lid: 921, x: 200, y: 150, w: 400, h: 300, cls: 'TWrapperPluginForm', title: 'Edison' };

  const dumpWindows = () => {
    const lines = ['lid 1 at (0, 0) 500x60 vis 1 class "TFruityLoopsMainForm" title "FL Studio"'];
    if (dialogOpen) {
      lines.push(`lid ${dlg.lid} at (${dlg.x}, ${dlg.y}) ${dlg.w}x${dlg.h} vis 1 class "${dlg.cls}" title "${dlg.title}"`);
      lines.push(`child lid 922 parent lid ${dlg.lid} at (20, 100) 260x30 vis 1 class "TButton" text "Notes and automation"`);
    }
    if (edisonOpen) {
      lines.push(`lid ${edison.lid} at (${edison.x}, ${edison.y}) ${edison.w}x${edison.h} vis 1 class "${edison.cls}" title "${edison.title}"`);
    }
    return lines.join('\n');
  };

  const guest = {
    dumpRetries: 0,
    async pointAt(x, y) { return { x, y }; },
    async move() {},
    async focusDesktop() {},
    async escape() { escaped++; dialogOpen = false; edisonOpen = false; },
    async click(x, y) {
      if (dialogOpen) {
        dialogOpen = false;
        edisonOpen = true; // Simulate unintended Edison launch
        return;
      }
      if (x === PLACE.record.x && y === PLACE.record.y) {
        if (!armed) {
          dialogOpen = true;
          armed = true;
        } else {
          armed = false;
        }
      }
    },
    async windows() {
      const list = [{ lid: 1, x: 0, y: 0, w: 500, h: 60, cls: 'TFruityLoopsMainForm', title: 'FL Studio' }];
      if (dialogOpen) list.push({ ...dlg });
      if (edisonOpen) list.push({ ...edison });
      return list;
    },
    async ev(expr) {
      if (expr.includes('deskDumpBase64(false)')) return dumpWindows();
      if (expr.includes('deskDumpBase64(true)')) {
        const pic = armed ? armedPic : basePic;
        return { width: pic.w, height: pic.h, base64: pic.bytes.toString('base64') };
      }
      throw new Error(`unexpected ev: ${expr}`);
    },
  };

  const res = await CHECKS['record-toggle'](guest, { r: 14 });
  assert.equal(res.ok, false);
  assert.equal(res.results.dialogShown, true);
  assert.equal(res.results.dialogClosed, false);
  assert.equal(res.results.answeredBy, 'caption:Notes and automation');
  assert.equal(edisonOpen, false);
  assert.ok(escaped >= 1);
});
