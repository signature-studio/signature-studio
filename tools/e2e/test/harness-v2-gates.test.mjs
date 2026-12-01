// Harness V2 E2E gate unit tests:
// Verifies judge.jq + lib/plan.mjs + lib/perf.mjs enforce real canvas presents (>0),
// zero startStalls, zero engineLateWriteLost, pinned baselines (no self-comparison), and new gating smoke scenarios.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import zlib from 'node:zlib';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { shouldCountRequestFailed } from '../lib/detect.mjs';
import { dismissProblems, MISSING_PLUGINS, waitProjectOpen } from '../lib/flow.mjs';
import { rowPasses, scenarioPasses } from '../lib/plan.mjs';
import { ABS_LIMIT, sameRunBase } from '../lib/perf.mjs';
import { decodePngRgba, evaluateCrashCrawl, evaluateDragResponsiveness, evaluateLedFadeCadence, meanRgbOfPng, shiftedRegionDiff } from '../lib/perceptual.mjs';
import smokeSet, { ALLOWED_MARKS } from '../scenarios/smoke/index.mjs';
import r19 from '../scenarios/regression/r19-drag-responsiveness.mjs';
import r20 from '../scenarios/regression/r20-led-fade-cadence.mjs';
import r21 from '../scenarios/regression/r21-welcome-ui-crash-crawl.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const JUDGE = path.join(here, '..', 'judge.jq');
const hasJq = spawnSync('jq', ['--version']).status === 0;

const baseScenario = {
  id: 'smoke/opfs-file-open',
  name: 'opfs-file-open',
  ok: true,
  expectFail: null,
  expectStop: null,
  pageErrors: 0,
  consoleErrors: 0,
  stuckToasts: 0,
  failedRequests: 0,
  engineStops: 0,
  engineStuckRunning: false,
  dprOk: true,
  skipped: false,
  error: null,
  startStalls: 0,
  engineLateWriteLost: 0,
  presentFps: 30,
};

const makeRow = (sc, display = { achievedFps: 60, presentFps: 30 }) => ({
  servedHeadersMatch: true,
  error: null,
  display,
  scenarios: [sc],
});

const runJq = (rows) => spawnSync('jq', ['-e', '-s', '-f', JUDGE], {
  input: rows.map((r) => JSON.stringify(r)).join('\n'),
  encoding: 'utf8',
});

test('plan.mjs: fails on achievedFps <= 0, presentFps <= 0, startStalls > 0, or engineLateWriteLost > 0', () => {
  assert.equal(rowPasses(makeRow(baseScenario), 1), true);
  assert.equal(rowPasses(makeRow(baseScenario, { achievedFps: 0, presentFps: 30 }), 1), false);
  assert.equal(rowPasses(makeRow(baseScenario, { achievedFps: 60, presentFps: 0 }), 1), false);
  assert.equal(scenarioPasses({ ...baseScenario, presentFps: 0 }), false);
  assert.equal(scenarioPasses({ ...baseScenario, startStalls: 1 }), false);
  assert.equal(scenarioPasses({ ...baseScenario, engineLateWriteLost: 2 }), false);
});

test('judge.jq: rejects 0 achievedFps, 0 presentFps, startStalls > 0, and engineLateWriteLost > 0', { skip: !hasJq && 'jq not installed' }, () => {
  assert.equal(runJq([makeRow(baseScenario)]).status, 0);
  assert.notEqual(runJq([makeRow(baseScenario, { achievedFps: 0, presentFps: 30 })]).status, 0);
  assert.notEqual(runJq([makeRow(baseScenario, { achievedFps: 60, presentFps: 0 })]).status, 0);
  assert.notEqual(runJq([makeRow({ ...baseScenario, presentFps: 0 })]).status, 0);
  assert.notEqual(runJq([makeRow({ ...baseScenario, startStalls: 1 })]).status, 0);
  assert.notEqual(runJq([makeRow({ ...baseScenario, engineLateWriteLost: 1 })]).status, 0);
});

test('perf.mjs: sameRunBase prefers pinned golden baseline over self-comparison and defines ABS_LIMIT floors', () => {
  const m = sameRunBase('startup.engineIdle.ms', 999999);
  assert.ok(m.get('startup.engineIdle.ms').value < 999999, 'must use pinned baseline.tsv instead of regressed self-value');
  assert.ok(ABS_LIMIT.minPresentFps >= 10);
  assert.ok(ABS_LIMIT.startupEngineIdleMs <= 15000);
  assert.equal(ABS_LIMIT.maxLateWriteLost, 0);
});

test('smoke suite includes OPFS, welcome stability, knob left-drag, and playlist drag with zero expectFail marks', () => {
  assert.deepEqual(ALLOWED_MARKS, []);
  const names = new Set(smokeSet.map((s) => s.name));
  for (const required of ['opfs-file-open', 'welcome-close-stability', 'knob-left-drag', 'playlist-drag', 'page-chrome', 'file-open-demo']) {
    assert.ok(names.has(required), `missing required gating smoke scenario: ${required}`);
  }
  for (const sc of smokeSet) {
    assert.equal(sc.expectFail ?? null, null, `gating smoke scenario ${sc.name} must not carry expectFail`);
  }
});

test('regression suite registers perceptual QA & crash-crawl gates (r19, r20, r21) with expectFail === null', () => {
  const indexSrc = fs.readFileSync(path.join(here, '..', 'scenarios', 'regression', 'index.mjs'), 'utf8');
  for (const [sc, report, name, file] of [
    [r19, 'R19', 'drag-responsiveness', 'r19-drag-responsiveness.mjs'],
    [r20, 'R20', 'led-fade-cadence', 'r20-led-fade-cadence.mjs'],
    [r21, 'R21', 'welcome-ui-crash-crawl', 'r21-welcome-ui-crash-crawl.mjs'],
  ]) {
    assert.equal(sc.report, report);
    assert.equal(sc.name, name);
    assert.equal(sc.expectFail, null, `${report} must be gating (expectFail: null)`);
    assert.equal(typeof sc.run, 'function');
    assert.match(indexSrc, new RegExp(file.replace('.', '\\.')), `regression/index.mjs must import ${file}`);
  }
});

test('perceptual.mjs: catches drag inertia tail, low active present FPS, top/left edge glitches, slow LED fade, and crash-crawl aborts', () => {
  // 1. shiftedRegionDiff catches top/left edge corruption on bottom-right drag
  const makePic = (w, h, fn) => {
    const stride = w * 4;
    const bytes = Buffer.alloc(stride * h);
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) bytes.set(fn(x, y), y * stride + 4 * x);
    return { w, h, stride, bytes };
  };
  const picA = makePic(40, 40, (x, y) => [x * 4, y * 4, 80, 255]);
  const picBClean = makePic(40, 40, (x, y) => (x >= 10 && y >= 10 ? [(x - 10) * 4, (y - 10) * 4, 80, 255] : [30, 30, 30, 255]));
  const picBGlitch = makePic(40, 40, (x, y) => (x >= 10 && y >= 10 ? (y < 14 ? [255, 0, 255, 255] : [(x - 10) * 4, (y - 10) * 4, 80, 255]) : [30, 30, 30, 255]));
  assert.equal(shiftedRegionDiff(picA, { x: 0, y: 0, w: 20, h: 8 }, picBClean, { x: 10, y: 10, w: 20, h: 8 }).share, 0);
  assert.ok(shiftedRegionDiff(picA, { x: 0, y: 0, w: 20, h: 8 }, picBGlitch, { x: 10, y: 10, w: 20, h: 8 }).share >= 0.49);

  // 2. evaluateDragResponsiveness catches inertia (>150ms), low active present FPS, and edge artifacts
  assert.equal(
    evaluateDragResponsiveness({
      activePresentFps: 48,
      postDropSamples: [{ tMs: 40, changedPx: 400 }, { tMs: 110, changedPx: 120 }, { tMs: 180, changedPx: 0 }, { tMs: 320, changedPx: 0 }],
      topEdgeDiffShare: 0.01,
      leftEdgeDiffShare: 0.01,
      exposedTopBlank: 0.0,
      exposedLeftBlank: 0.0,
    }).ok,
    true,
  );
  const inertia = evaluateDragResponsiveness({
    activePresentFps: 48,
    postDropSamples: [{ tMs: 40, changedPx: 400 }, { tMs: 260, changedPx: 320 }, { tMs: 380, changedPx: 180 }],
  });
  assert.equal(inertia.ok, false);
  assert.equal(inertia.tailMotionOk, false);
  assert.equal(inertia.lastMotionMs, 380);
  assert.equal(evaluateDragResponsiveness({ activePresentFps: 4, postDropSamples: [] }).fpsOk, false);
  assert.equal(evaluateDragResponsiveness({ activePresentFps: 40, topEdgeDiffShare: 0.12 }).topEdgeOk, false);
  assert.equal(evaluateDragResponsiveness({ activePresentFps: 40, exposedLeftBlank: 0.2 }).exposedBlankOk, false);

  // 3. evaluateLedFadeCadence passes fast wall-clock fade (~280ms) and catches slow-motion fade (1600ms)
  const fastFade = evaluateLedFadeCadence({
    samples: [
      { tMs: 0, r: 40, g: 220, b: 40 },
      { tMs: 100, r: 40, g: 150, b: 40 },
      { tMs: 200, r: 40, g: 95, b: 40 },
      { tMs: 280, r: 40, g: 60, b: 40 },
      { tMs: 600, r: 40, g: 58, b: 40 },
      { tMs: 1200, r: 40, g: 58, b: 40 },
      { tMs: 1800, r: 40, g: 58, b: 40 },
      { tMs: 2000, r: 40, g: 58, b: 40 },
    ],
  });
  assert.equal(fastFade.ok, true);
  assert.ok(fastFade.fadeCompleteMs <= 300);

  const slowFade = evaluateLedFadeCadence({
    samples: [
      { tMs: 0, r: 40, g: 220, b: 40 },
      { tMs: 400, r: 40, g: 190, b: 40 },
      { tMs: 800, r: 40, g: 160, b: 40 },
      { tMs: 1200, r: 40, g: 125, b: 40 },
      { tMs: 1600, r: 40, g: 90, b: 40 },
      { tMs: 1800, r: 40, g: 75, b: 40 },
      { tMs: 1900, r: 40, g: 65, b: 40 },
      { tMs: 2000, r: 40, g: 58, b: 40 },
    ],
  });
  assert.equal(slowFade.ok, false);
  assert.equal(slowFade.settledFast, false);

  // 4. evaluateCrashCrawl catches SIGABRT (134) and console errors
  assert.equal(
    evaluateCrashCrawl({
      steps: [{ name: 'welcome-launch-loop-starter', state: 'engine-idle', exitCode: null, error: null }],
      consoleErrors: 0,
      pageErrors: 0,
    }).ok,
    true,
  );
  const crashed = evaluateCrashCrawl({
    steps: [
      { name: 'welcome-launch-loop-starter', state: 'exited', exitCode: 134, error: 'RaiseException across fle_call_guest' },
    ],
    consoleErrors: 0,
    pageErrors: 0,
  });
  assert.equal(crashed.ok, false);
  assert.equal(crashed.failedCount, 1);
  assert.equal(
    evaluateCrashCrawl({
      steps: [{ name: 'menu-FILE', state: 'engine-idle', exitCode: null, error: null }],
      consoleErrors: 2,
      pageErrors: 0,
    }).ok,
    false,
  );
});

test('detect.mjs: ignores benign net::ERR_ABORTED on /assets/, /_wv2/, and /__perf reload prefetch/beacon while counting real failures', () => {
  assert.equal(
    shouldCountRequestFailed({
      url: 'http://127.0.0.1:37567/assets/ss-Oz/effects.fruity-panomatic.11840000.wasm',
      errorText: 'net::ERR_ABORTED',
    }),
    false,
  );
  assert.equal(
    shouldCountRequestFailed({
      url: 'http://127.0.0.1:37567/_wv2/sounds.cloud.image-line.com/_next/data/abc/fl-studio.json',
      errorText: 'net::ERR_ABORTED',
    }),
    false,
  );
  assert.equal(
    shouldCountRequestFailed({
      url: 'http://127.0.0.1:35153/__perf',
      errorText: 'net::ERR_ABORTED',
    }),
    false,
  );
  assert.equal(
    shouldCountRequestFailed({
      url: 'http://127.0.0.1:35153/__perf',
      errorText: 'net::ERR_CONNECTION_REFUSED',
    }),
    true,
  );
  assert.equal(
    shouldCountRequestFailed({
      url: 'http://127.0.0.1:37567/_wv2/sounds.cloud.image-line.com/_next/data/abc/fl-studio.json',
      errorText: 'net::ERR_BLOCKED_BY_CSP',
    }),
    true,
  );
  assert.equal(
    shouldCountRequestFailed({
      url: 'http://127.0.0.1:37567/assets/ss-Oz/effects.fruity-panomatic.11840000.wasm',
      errorText: 'net::ERR_FAILED',
    }),
    true,
  );
  assert.equal(
    shouldCountRequestFailed({
      url: 'http://127.0.0.1:37567/static/index.js',
      errorText: 'net::ERR_ABORTED',
    }),
    true,
  );
});

test('perceptual.mjs: decodePngRgba & meanRgbOfPng decode clipped PNG buffers accurately', () => {
  const chunk = (type, data) => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length, 0);
    return Buffer.concat([len, Buffer.from(type, 'latin1'), data, Buffer.alloc(4)]);
  };
  const w = 2, h = 2;
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0);
  ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8;
  ihdr[9] = 6; // RGBA
  const raw = Buffer.from([
    0, 40, 220, 60, 255, 60, 200, 80, 255,
    0, 40, 220, 60, 255, 60, 200, 80, 255,
  ]);
  const png = Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk('IHDR', ihdr),
    chunk('IDAT', zlib.deflateSync(raw)),
    chunk('IEND', Buffer.alloc(0)),
  ]);
  const decoded = decodePngRgba(png);
  assert.equal(decoded.width, 2);
  assert.equal(decoded.height, 2);
  assert.equal(decoded.rgba.length, 16);
  assert.deepEqual(meanRgbOfPng(png), { r: 50, g: 210, b: 70 });

  // Software-2D calibrated drag FPS threshold (>=2) vs strict GPU threshold (>=12)
  assert.equal(evaluateDragResponsiveness({ activePresentFps: 3.2, minActivePresentFps: 2, postDropSamples: [] }).ok, true);
  assert.equal(evaluateDragResponsiveness({ activePresentFps: 5.8, minActivePresentFps: 12, postDropSamples: [] }).ok, false);
  assert.equal(evaluateDragResponsiveness({ activePresentFps: 1.5, minActivePresentFps: 2, postDropSamples: [] }).ok, false);
});

test('flow.mjs: waitProjectOpen waits out transient running gap and dismissProblems falls back to Enter', async () => {
  // Simulate Welcome closing -> brief engine-idle -> running (loading default project) -> engine-idle + TMissingPluginsForm
  let tick = 0;
  let problemsOpen = false;
  const guest = {
    async state() {
      tick++;
      if (tick === 1) return { state: 'engine-idle', title: 'FL Studio 2026' };
      if (tick <= 3) return { state: 'running', title: 'FL Studio 2026' };
      problemsOpen = true;
      return { state: 'engine-idle', title: 'Problems loading the project' };
    },
    async findWindow(pred) {
      const wins = problemsOpen ? [{ cls: MISSING_PLUGINS, title: 'Problems loading the project', x: 100, y: 100, w: 400, h: 200 }] : [];
      return wins.find(pred) ?? null;
    },
    async guestPerCss() { return 1; },
    clicks: 0,
    keys: [],
    async click() { this.clicks++; /* simulate click miss so Enter fallback must trigger */ },
    async key(k) { this.keys.push(k); if (k === 'Enter') problemsOpen = false; },
    async escape() { this.keys.push('Escape'); problemsOpen = false; },
    async waitFor(pred) { return await pred(); },
  };
  const opened = await waitProjectOpen(guest, 'Welcome to FL Studio - in trial mode', 2000, { settleMs: 15, quietMs: 60, pollMs: 5 });
  assert.equal(opened.opened, true);
  assert.equal(problemsOpen, true, 'must not return before transient running gap finishes and TMissingPluginsForm appears');

  const closed = await dismissProblems(guest, { waitMs: 50, pollMs: 5 });
  assert.equal(closed, true);
  assert.equal(guest.clicks, 1);
  assert.deepEqual(guest.keys, ['Enter']);
  assert.equal(problemsOpen, false);
});
