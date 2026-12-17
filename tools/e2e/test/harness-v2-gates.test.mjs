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
import { attachDetectors, shouldCountRequestFailed } from '../lib/detect.mjs';
import {
  clickRow,
  closeWelcome,
  DEMO_OPEN_DIAG_EXPR,
  dismissProblems,
  FILE_DLG_DIAG_EXPR,
  FILE_DLG_WAIT_STATE_EXPR,
  formatDemoOpenFailureNote,
  MISSING_PLUGINS,
  openProjectFile,
  waitProjectOpen,
  WELCOME,
} from '../lib/flow.mjs';
import { formatFailureDiagnostics, rowPasses, scenarioPasses } from '../lib/plan.mjs';
import { ABS_LIMIT, sameRunBase } from '../lib/perf.mjs';
import { decodePngRgba, evaluateCrashCrawl, evaluateDragResponsiveness, evaluateLedFadeCadence, formatCrashCrawlFailureLines, meanRgbOfPng, shiftedRegionDiff } from '../lib/perceptual.mjs';
import { openSlotPicker } from '../lib/plugins.mjs';
import { BOOT_DIAG_EXPR, firstIdle, formatBootFailureDetail } from '../../smoke/welcome-flow.mjs';
import smokeSet, { ALLOWED_MARKS } from '../scenarios/smoke/index.mjs';
import fileOpenDemo from '../scenarios/smoke/file-open-demo.mjs';
import { startDefault } from '../scenarios/regression/common.mjs';
import r03 from '../scenarios/regression/r03-open-demo-project.mjs';
import r12 from '../scenarios/regression/r12-recent-persists.mjs';
import r13, { parkPointer } from '../scenarios/regression/r13-settings-general-scroll.mjs';
import r15, { dismissPopups, formatRiffFailureDetail } from '../scenarios/regression/r15-riff-machine-open.mjs';
import r19 from '../scenarios/regression/r19-drag-responsiveness.mjs';
import r20 from '../scenarios/regression/r20-led-fade-cadence.mjs';
import r21, { openSettingsWithFocus, pickMainFocusPoint, SETTINGS_OPEN_ATTEMPTS } from '../scenarios/regression/r21-welcome-ui-crash-crawl.mjs';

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
  accessGate: true,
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
      { name: 'welcome-launch-loop-starter', state: 'exited', exitCode: 134, error: 'RaiseException across ss_call_guest' },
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

test('detect.mjs: ignores benign net::ERR_ABORTED on /assets/, /_wv2/, /__perf and reload-scoped /_net while counting non-reload /_net aborts and real failures', async () => {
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
  // /_net net::ERR_ABORTED is ignored ONLY when duringReload === true (intentional page.reload())
  assert.equal(
    shouldCountRequestFailed({
      url: 'http://127.0.0.1:35153/_net',
      errorText: 'net::ERR_ABORTED',
      duringReload: false,
    }),
    true,
  );
  assert.equal(
    shouldCountRequestFailed({
      url: 'http://127.0.0.1:35153/_net',
      errorText: 'net::ERR_ABORTED',
    }),
    true,
  );
  assert.equal(
    shouldCountRequestFailed({
      url: 'http://127.0.0.1:35153/_net',
      errorText: 'net::ERR_ABORTED',
      duringReload: true,
    }),
    false,
  );
  assert.equal(
    shouldCountRequestFailed({
      url: 'http://127.0.0.1:35153/_net?host=example.invalid',
      errorText: 'net::ERR_ABORTED',
      duringReload: true,
    }),
    false,
  );
  assert.equal(
    shouldCountRequestFailed({
      url: 'http://127.0.0.1:35153/_net/proxy',
      errorText: 'net::ERR_ABORTED',
      duringReload: true,
    }),
    false,
  );
  assert.equal(
    shouldCountRequestFailed({
      url: 'http://127.0.0.1:35153/_net',
      errorText: 'net::ERR_CONNECTION_REFUSED',
      duringReload: true,
    }),
    true,
  );
  assert.equal(
    shouldCountRequestFailed({
      url: 'http://127.0.0.1:35153/_net2',
      errorText: 'net::ERR_ABORTED',
      duringReload: true,
    }),
    true,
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
      duringReload: true,
    }),
    true,
  );

  // attachDetectors(page) ignores ONLY pre-navigation-commit /_net net::ERR_ABORTED (even if delivered after reload settles)
  // while still failing new-document /_net aborts after framenavigated, non-reload aborts, and non-abort errors
  const listeners = new Map();
  const emit = (ev, payload) => { for (const fn of [...(listeners.get(ev) ?? [])]) fn(payload); };
  const fakeReq = (url, errorText) => ({ method: () => 'POST', url: () => url, failure: () => ({ errorText }) });
  const mainFrame = { name: 'main' };
  let reloadBody = async () => {};
  const mockPage = {
    mainFrame: () => mainFrame,
    on(ev, fn) { listeners.set(ev, [...(listeners.get(ev) ?? []), fn]); },
    off(ev, fn) { listeners.set(ev, (listeners.get(ev) ?? []).filter((f) => f !== fn)); },
    async reload() { return reloadBody(); },
  };
  const det = attachDetectors(mockPage);
  // Outside reload: /_net abort counts
  const rOut = fakeReq('http://127.0.0.1:35153/_net', 'net::ERR_ABORTED');
  emit('request', rOut);
  emit('requestfailed', rOut);
  assert.equal(det.failedRequests, 1);

  // Pre-reload in-flight /_net request aborted on reload (and another delivered slightly AFTER reload() resolves) are both ignored
  const rPre = fakeReq('http://127.0.0.1:35153/_net', 'net::ERR_ABORTED');
  const rLate = fakeReq('http://127.0.0.1:35153/_net/session', 'net::ERR_ABORTED');
  emit('request', rPre);
  emit('request', rLate);
  reloadBody = async () => {
    emit('requestfailed', rPre);
    emit('framenavigated', mainFrame);
  };
  await mockPage.reload();
  emit('requestfailed', rLate);
  assert.equal(det.failedRequests, 1);

  // New-document /_net request started AFTER framenavigated (while reload({ waitUntil: 'load' }) is still pending) MUST count
  reloadBody = async () => {
    emit('framenavigated', mainFrame);
    const rNewDoc = fakeReq('http://127.0.0.1:35153/_net', 'net::ERR_ABORTED');
    emit('request', rNewDoc);
    emit('requestfailed', rNewDoc);
  };
  await mockPage.reload();
  assert.equal(det.failedRequests, 2);

  // Pre-reload /_net request failing with non-abort error during reload MUST count
  const rConnErr = fakeReq('http://127.0.0.1:35153/_net', 'net::ERR_CONNECTION_REFUSED');
  emit('request', rConnErr);
  reloadBody = async () => { emit('requestfailed', rConnErr); };
  await mockPage.reload();
  assert.equal(det.failedRequests, 3);

  // Reload rejection before commit cleans up awaitingCommit via finally so subsequent /_net aborts still count
  reloadBody = async () => { throw new Error('reload interrupted'); };
  await assert.rejects(() => mockPage.reload(), /reload interrupted/);
  const rAfterErr = fakeReq('http://127.0.0.1:35153/_net', 'net::ERR_ABORTED');
  emit('request', rAfterErr);
  emit('requestfailed', rAfterErr);
  assert.equal(det.failedRequests, 4);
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
    async windows() {
      return problemsOpen ? [{ cls: MISSING_PLUGINS, title: 'Problems loading the project', x: 100, y: 100, w: 400, h: 200 }] : [];
    },
    async findWindow(pred) {
      return (await this.windows()).find(pred) ?? null;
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

test('flow.mjs: closeWelcome retries focusDesktop+Escape when Welcome remains open in engine-idle and exits early on close or non-idle', async () => {
  // 1. Flaky first Escape swallowed while engine-idle -> second Escape closes Welcome
  let welcomeOpen = true;
  let focusCalls = 0;
  let escapeCalls = 0;
  const flakyGuest = {
    async focusDesktop() { focusCalls++; },
    async escape() {
      escapeCalls++;
      if (escapeCalls >= 2) welcomeOpen = false;
    },
    async state() { return { state: 'engine-idle', title: welcomeOpen ? 'Welcome' : 'FL Studio' }; },
    async findWindow(pred) {
      const wins = welcomeOpen ? [{ cls: WELCOME, title: 'Welcome' }] : [];
      return wins.find(pred) ?? null;
    },
  };
  await closeWelcome(flakyGuest, { retries: 3, waitMs: 20, pollMs: 5 });
  assert.equal(focusCalls, 2);
  assert.equal(escapeCalls, 2);
  assert.equal(welcomeOpen, false);

  // 2. Engine leaves engine-idle immediately (loading default project) -> no redundant Escape retry
  let runningFocus = 0;
  let runningEscape = 0;
  const loadingGuest = {
    async focusDesktop() { runningFocus++; },
    async escape() { runningEscape++; },
    async state() { return { state: 'running', title: 'Welcome' }; },
    async findWindow(pred) { return [{ cls: WELCOME, title: 'Welcome' }].find(pred) ?? null; },
  };
  await closeWelcome(loadingGuest, { retries: 3, waitMs: 30, pollMs: 5 });
  assert.equal(runningFocus, 1);
  assert.equal(runningEscape, 1);

  // 3. Permanently stuck Welcome -> stops cleanly after bounded retries
  let stuckEscape = 0;
  const stuckGuest = {
    async focusDesktop() {},
    async escape() { stuckEscape++; },
    async state() { return { state: 'engine-idle', title: 'Welcome' }; },
    async findWindow(pred) { return [{ cls: WELCOME, title: 'Welcome' }].find(pred) ?? null; },
  };
  await closeWelcome(stuckGuest, { retries: 3, waitMs: 15, pollMs: 5 });
  assert.equal(stuckEscape, 3);

  // 4. Single-shot mode ({ retries: 1 }) used by Welcome-close regression gates never retries
  let singleEscape = 0;
  await closeWelcome({ ...stuckGuest, async escape() { singleEscape++; } }, { retries: 1, waitMs: 15, pollMs: 5 });
  assert.equal(singleEscape, 1);

  // 5. Re-checks Welcome right before retry Escape so closing between deadline and retry sends no stray Escape
  let lateCloseWelcome = true;
  let lateCloseFocus = 0;
  let lateCloseEscape = 0;
  const lateCloseGuest = {
    async focusDesktop() {
      lateCloseFocus++;
      if (lateCloseFocus >= 2) lateCloseWelcome = false;
    },
    async escape() { lateCloseEscape++; },
    async state() { return { state: 'engine-idle', title: lateCloseWelcome ? 'Welcome' : 'FL Studio' }; },
    async findWindow(pred) {
      const wins = lateCloseWelcome ? [{ cls: WELCOME, title: 'Welcome' }] : [];
      return wins.find(pred) ?? null;
    },
  };
  await closeWelcome(lateCloseGuest, { retries: 3, waitMs: 12, pollMs: 5 });
  assert.equal(lateCloseFocus, 2);
  assert.equal(lateCloseEscape, 1);
});

const OPEN_SAMPLE_FILE = fileURLToPath(import.meta.url);
const OPEN_SAMPLE_NAME = path.basename(OPEN_SAMPLE_FILE);
const OPEN_SAMPLE_BYTES = fs.statSync(OPEN_SAMPLE_FILE).size;

function makeDialogHarness({
  onCtrlO,
  onRowClick,
  onOkClick,
  onBeforeStateRead,
  onBeforeRowPoint,
  initialOpen = true,
  initialRequests = 0,
  initialHistory = [],
  initialPageLog = [],
  closeKind = 'open',
  closeOutcome = 'answered',
  closeFiles = undefined,
  closeBytes = undefined,
  skipAutoHistory = false,
  initialRowPresent = true,
  initialStatus = 'Uploaded 1 file.',
  initialStatusError = false,
  okPresent = true,
} = {}) {
  const state = {
    _open: initialOpen,
    get open() { return this._open; },
    set open(v) {
      if (this._open && !v && !this.skipAutoHistory) {
        this.nextHistoryId++;
        this.history.push({
          id: this.nextHistoryId,
          kind: this.closeKind,
          outcome: this.closeOutcome,
          files: this.closeFiles !== undefined ? this.closeFiles : (this.closeOutcome === 'answered' ? 1 : 0),
          bytes: this.closeBytes !== undefined ? this.closeBytes : (this.closeOutcome === 'answered' ? OPEN_SAMPLE_BYTES : 0),
        });
        if (this.history.length > 50) this.history.shift();
      }
      this._open = v;
    },
    closeKind,
    closeOutcome,
    closeFiles,
    closeBytes,
    skipAutoHistory,
    nextHistoryId: initialHistory.length ? initialHistory[initialHistory.length - 1].id : 0,
    history: initialHistory.map((h) => ({ ...h })),
    pageLog: [...initialPageLog],
    rowPresent: initialRowPresent,
    okPresent,
    ariaSelected: 'false',
    status: initialStatus,
    statusError: initialStatusError,
    ctrlOCalls: 0,
    focusCalls: 0,
    rowClicks: 0,
    okClicks: 0,
    reqCountReads: 0,
    requests: initialRequests,
  };
  const rowRect = { x: 100, y: 200, width: 80, height: 20 };
  const okRect = { x: 400, y: 500, width: 60, height: 24 };
  const winObj = {
    get __app() {
      return {
        state: 'engine-idle',
        fileDlg: { requests: Array.from({ length: state.requests }), history: state.history, open: state.open },
        pageLog: () => state.pageLog,
      };
    },
  };
  const makeRowEl = () => ({
    scrollIntoView() {},
    getBoundingClientRect: () => rowRect,
    getAttribute: (k) => (k === 'data-name' ? OPEN_SAMPLE_NAME : k === 'aria-selected' ? state.ariaSelected : null),
  });
  const document = {
    getElementById(id) {
      if (id === 'fx-input-files') return state.open ? {} : null;
      if (id === 'fx-crumbs') return state.open ? { textContent: '/Projects' } : null;
      if (id === 'fx-status') return { textContent: state.status, dataset: { error: state.statusError ? '1' : '0' } };
      return null;
    },
    querySelectorAll(sel) {
      if (!state.open || !state.rowPresent) return [];
      if (sel === '#fx-list [data-name]') return [makeRowEl()];
      return [];
    },
    querySelector(sel) {
      if (!state.open) return null;
      if (sel === `#fx-list [data-name="${OPEN_SAMPLE_NAME}"]`) {
        if (!state.rowPresent) return null;
        return makeRowEl();
      }
      if (sel === '#fx-ok') return state.okPresent ? { getBoundingClientRect: () => okRect } : null;
      return null;
    },
  };
  const guest = {
    page: {
      async evaluate(fn, arg) {
        if (onBeforeRowPoint) onBeforeRowPoint(state);
        const prevDoc = globalThis.document;
        globalThis.document = document;
        try {
          return fn(arg);
        } finally {
          if (prevDoc === undefined) delete globalThis.document;
          else globalThis.document = prevDoc;
        }
      },
    },
    async state() { return { state: 'engine-idle', title: 'Signature Studio' }; },
    async findWindow() { return null; },
    async focusDesktop() { state.focusCalls++; },
    async ctrl() {
      state.ctrlOCalls++;
      if (onCtrlO) onCtrlO(state);
    },
    async ev(expr) {
      if (expr.includes('fileDlg?.requests')) state.reqCountReads++;
      if (expr.includes('aria-selected') && onBeforeStateRead) onBeforeStateRead(state);
      const fn = new Function('document', 'window', `return ${expr}`);
      return fn(document, winObj);
    },
    async move() {},
    async press(pt) {
      if (pt.x === rowRect.x + rowRect.width / 2 && pt.y === rowRect.y + rowRect.height / 2) {
        state.rowClicks++;
        if (onRowClick) onRowClick(state);
      } else if (pt.x === okRect.x + okRect.width / 2 && pt.y === okRect.y + okRect.height / 2) {
        state.okClicks++;
        if (onOkClick) onOkClick(state);
      }
    },
  };
  const cdp = { async send() { return {}; } };
  return { state, guest, cdp };
}

test('flow.mjs: clickRow scrolls only overflowing #fx-list container before measuring coordinates and enforces timed evaluate limit', async () => {
  const pressed = [];
  const listEl = {
    scrollHeight: 400,
    clientHeight: 100,
    scrollTop: 0,
    getBoundingClientRect: () => ({ top: 100, bottom: 200 }),
  };
  const rowEl = {
    getAttribute(k) {
      return k === 'data-name' ? OPEN_SAMPLE_NAME : null;
    },
    getBoundingClientRect() {
      // Row starts at top=260, bottom=284 (60-84 px below #fx-list bottom=200); shifts up by listEl.scrollTop
      const y = 260 - listEl.scrollTop;
      return { x: 100, y, top: y, bottom: y + 24, width: 80, height: 24 };
    },
  };
  const scrollGuest = {
    page: {
      async evaluate(fn, arg) {
        const prevDoc = globalThis.document;
        globalThis.document = {
          getElementById: (id) => (id === 'fx-list' ? listEl : null),
          querySelectorAll: (sel) => (sel === '#fx-list [data-name]' ? [rowEl] : []),
        };
        try {
          return fn(arg);
        } finally {
          if (prevDoc === undefined) delete globalThis.document;
          else globalThis.document = prevDoc;
        }
      },
    },
    async move() {},
    async press(pt, btn, clicks, mods) { pressed.push({ pt, btn, clicks, mods }); },
  };
  await clickRow(scrollGuest, OPEN_SAMPLE_NAME);
  assert.equal(listEl.scrollTop, 84, 'must scroll #fx-list down by 84 px so row bottom aligns with list bottom');
  assert.deepEqual(pressed, [{ pt: { x: 140, y: 188 }, btn: 'left', clicks: 1, mods: 0 }]);

  // Verify hung page.evaluate times out with guest.ev-compatible 'evaluate: timeout ...' error instead of stalling
  const hungGuest = {
    page: { evaluate: () => new Promise(() => {}) },
    async move() {},
    async press() {},
  };
  await assert.rejects(
    () => clickRow(hungGuest, OPEN_SAMPLE_NAME, { limitMs: 25 }),
    /^Error: evaluate: timeout 25 ms: evaluate$/,
  );
});

test('flow.mjs: openProjectFile happy path closes on attempt 1 with single row and #fx-ok clicks', async () => {
  const logs = [];
  const h = makeDialogHarness({
    onRowClick: (s) => { s.ariaSelected = 'true'; },
    onOkClick: (s) => { if (s.ariaSelected === 'true') s.open = false; },
  });
  const box = await openProjectFile(h.guest, h.cdp, OPEN_SAMPLE_FILE, (m) => logs.push(m), { confirmRetries: 3, closeWaitMs: 25, pollMs: 5 });
  assert.equal(box, 'explorer');
  assert.equal(h.state.rowClicks, 1);
  assert.equal(h.state.okClicks, 1);
  assert.match(logs[0], /uploaded into the file manager window, chosen and Open pressed$/);
});

test('flow.mjs: openProjectFile skips #fx-ok when row click is dropped, retries selection, and closes on attempt 2', async () => {
  const logs = [];
  const h = makeDialogHarness({
    onRowClick: (s) => { if (s.rowClicks >= 2) s.ariaSelected = 'true'; },
    onOkClick: (s) => {
      assert.equal(s.ariaSelected, 'true', '#fx-ok must never be pressed while the target row is unselected');
      s.open = false;
    },
  });
  await openProjectFile(h.guest, h.cdp, OPEN_SAMPLE_FILE, (m) => logs.push(m), { confirmRetries: 3, closeWaitMs: 20, pollMs: 5 });
  assert.equal(h.state.rowClicks, 2);
  assert.equal(h.state.okClicks, 1);
  assert.match(logs[0], /\(Open attempt 2\)$/);
});

test('flow.mjs: openProjectFile skips redundant row click when row is already selected and retries #fx-ok only', async () => {
  const h = makeDialogHarness({
    onRowClick: (s) => { s.ariaSelected = 'true'; },
    onOkClick: (s) => { if (s.okClicks >= 2 && s.ariaSelected === 'true') s.open = false; },
  });
  await openProjectFile(h.guest, h.cdp, OPEN_SAMPLE_FILE, () => {}, { confirmRetries: 3, closeWaitMs: 20, pollMs: 5 });
  assert.equal(h.state.rowClicks, 1, 'must not redundantly re-click already-selected row');
  assert.equal(h.state.okClicks, 2);
});

test('flow.mjs: openProjectFile exits immediately without stray #fx-ok when dialog closes before retry', async () => {
  let postOkReads = 0;
  const logs = [];
  const h = makeDialogHarness({
    onRowClick: (s) => { s.ariaSelected = 'true'; },
    onOkClick: () => {},
    onBeforeStateRead: (s) => {
      // First read after okClicks===1 is attempt 0's post-click poll (stays open); next read is attempt 1's pre-check (closed)
      if (s.okClicks === 1) {
        postOkReads++;
        if (postOkReads >= 2) s.open = false;
      }
    },
  });
  await openProjectFile(h.guest, h.cdp, OPEN_SAMPLE_FILE, (m) => logs.push(m), { confirmRetries: 3, closeWaitMs: 0, pollMs: 1 });
  assert.ok(postOkReads >= 2);
  assert.equal(h.state.rowClicks, 1);
  assert.equal(h.state.okClicks, 1);
  assert.match(logs[0], /Open pressed$/);
});

test('flow.mjs: openProjectFile never presses #fx-ok and fails fast without waiting settleTimeoutMs when row stays unselected', async () => {
  const h = makeDialogHarness({
    onRowClick: () => {},
    onOkClick: () => { assert.fail('#fx-ok must never be pressed when target row is not selected'); },
  });
  const t0 = Date.now();
  await assert.rejects(
    () => openProjectFile(h.guest, h.cdp, OPEN_SAMPLE_FILE, () => {}, { confirmRetries: 3, closeWaitMs: 15, settleTimeoutMs: 10000, pollMs: 5 }),
    (err) => {
      assert.match(err.message, /did not close after 3 attempts \(0 Open presses\)/);
      assert.match(err.message, /"ariaSelected":"false"/);
      assert.match(err.message, /"rowPresent":true/);
      return true;
    },
  );
  assert.ok(Date.now() - t0 < 2000, 'must fail fast without waiting settleTimeoutMs when selection failed');
  assert.equal(h.state.rowClicks, 3);
  assert.equal(h.state.okClicks, 0);
});

test('flow.mjs: openProjectFile waits up to settleTimeoutMs for slow valid answer() read and succeeds once hidden', async () => {
  let readsAfterThirdOk = 0;
  const logs = [];
  const h = makeDialogHarness({
    onRowClick: (s) => { s.ariaSelected = 'true'; },
    onOkClick: () => {},
    onBeforeStateRead: (s) => {
      if (s.okClicks >= 3) {
        readsAfterThirdOk++;
        // Close after confirmRetries's post-click poll, inside settleTimeoutMs
        if (readsAfterThirdOk >= 4) s.open = false;
      }
    },
  });
  await openProjectFile(h.guest, h.cdp, OPEN_SAMPLE_FILE, (m) => logs.push(m), {
    confirmRetries: 3,
    closeWaitMs: 0,
    settleTimeoutMs: 500,
    pollMs: 2,
  });
  assert.equal(h.state.rowClicks, 1);
  assert.equal(h.state.okClicks, 3);
  assert.match(logs[0], /\(Open attempt 3, settled after answer\)$/);
});

test('flow.mjs: openProjectFile fails fast out of settleTimeoutMs when ex.reopen() sets #fx-status data-error=1', async () => {
  let readsAfterThirdOk = 0;
  const h = makeDialogHarness({
    onRowClick: (s) => { s.ariaSelected = 'true'; },
    onOkClick: () => {},
    onBeforeStateRead: (s) => {
      if (s.okClicks >= 3) {
        readsAfterThirdOk++;
        if (readsAfterThirdOk >= 2) {
          s.status = 'The engine could not be given that.';
          s.statusError = true;
        }
      }
    },
  });
  const t0 = Date.now();
  await assert.rejects(
    () => openProjectFile(h.guest, h.cdp, OPEN_SAMPLE_FILE, () => {}, {
      confirmRetries: 3,
      closeWaitMs: 0,
      settleTimeoutMs: 10000,
      pollMs: 2,
    }),
    (err) => {
      assert.match(err.message, /The engine could not be given that\./);
      assert.match(err.message, /"statusError":true/);
      return true;
    },
  );
  assert.ok(Date.now() - t0 < 2000, 'must exit settleTimeoutMs immediately once statusError becomes true');
});

test('flow.mjs: openProjectFile retries focusDesktop+Ctrl+O on focus slip with no new fileDlg request and logs Ctrl+O retry', async () => {
  const logs = [];
  const h = makeDialogHarness({
    initialOpen: false,
    initialRequests: 1,
    onCtrlO: (s) => {
      if (s.ctrlOCalls >= 2) { s.open = true; s.requests++; }
    },
    onRowClick: (s) => { s.ariaSelected = 'true'; },
    onOkClick: (s) => { if (s.ariaSelected === 'true') s.open = false; },
  });
  await openProjectFile(h.guest, h.cdp, OPEN_SAMPLE_FILE, (m) => logs.push(m), {
    openRetries: 2,
    openRetryDelayMs: 15,
    openTimeoutMs: 200,
    openPollMs: 5,
    confirmRetries: 2,
    closeWaitMs: 20,
    pollMs: 5,
  });
  assert.equal(h.state.ctrlOCalls, 2);
  assert.equal(h.state.focusCalls, 2);
  assert.match(logs[0], /\(Ctrl\+O retry 1\)$/);
});

test('flow.mjs: openProjectFile does not redundantly re-send Ctrl+O once fileDlg.requests increments', async () => {
  const h = makeDialogHarness({
    initialOpen: false,
    initialRequests: 1,
    onCtrlO: (s) => { s.requests++; },
  });
  await assert.rejects(
    () => openProjectFile(h.guest, h.cdp, OPEN_SAMPLE_FILE, () => {}, {
      openRetries: 2,
      openRetryDelayMs: 10,
      openTimeoutMs: 60,
      openPollMs: 5,
    }),
    /no file manager window/,
  );
  assert.ok(h.state.reqCountReads >= 2, `retry guard must inspect fileDlg.requests after openRetryDelayMs (reads=${h.state.reqCountReads})`);
  assert.equal(h.state.ctrlOCalls, 1, 'must not re-send Ctrl+O once fileDlg already recorded a new request');
});

test('flow.mjs: openProjectFile polls briefly detached row during refresh() re-render on attempt 0 and retry attempt 1', async () => {
  // Attempt 0 detached row (row detaches right after uploadToWindow and re-appears during waitForRow polling before rowPoint runs)
  let detachedPolls0 = 0;
  const h0 = makeDialogHarness({
    onRowClick: (s) => { s.ariaSelected = 'true'; },
    onOkClick: (s) => { if (s.ariaSelected === 'true') s.open = false; },
    onBeforeStateRead: (s) => {
      if (s.rowClicks === 0) {
        detachedPolls0++;
        s.rowPresent = detachedPolls0 >= 2;
      }
    },
  });
  await openProjectFile(h0.guest, h0.cdp, OPEN_SAMPLE_FILE, () => {}, { confirmRetries: 2, closeWaitMs: 100, pollMs: 2 });
  assert.ok(detachedPolls0 >= 2, `expected attempt 0 waitForRow to poll detached row before re-attach (polls=${detachedPolls0})`);
  assert.equal(h0.state.rowClicks, 1);
  assert.equal(h0.state.okClicks, 1);

  // Retry attempt 1 (0-based): attempt 0 row click drops selection and detaches row, skipping #fx-ok so attempt 1's waitForRow immediately observes detachment and polls state-driven until re-attached
  let detachedPollsAfterDrop = 0;
  const h1 = makeDialogHarness({
    onRowClick: (s) => {
      if (s.rowClicks === 1) {
        s.rowPresent = false;
        s.ariaSelected = 'false';
      } else {
        s.ariaSelected = 'true';
      }
    },
    onOkClick: (s) => { if (s.ariaSelected === 'true') s.open = false; },
    onBeforeStateRead: (s) => {
      if (s.rowClicks === 1 && !s.rowPresent) {
        detachedPollsAfterDrop++;
        // Poll 1: attempt 0 post-row-click beforeOk read (skips #fx-ok); Poll 2: attempt 1 waitForRow initial read (detached); Poll 3: attempt 1 waitForRow retry poll (re-attached)
        if (detachedPollsAfterDrop >= 3) s.rowPresent = true;
      }
    },
  });
  await openProjectFile(h1.guest, h1.cdp, OPEN_SAMPLE_FILE, () => {}, { confirmRetries: 3, closeWaitMs: 100, pollMs: 2 });
  assert.ok(detachedPollsAfterDrop >= 3, `expected retry attempt 1 waitForRow to poll detached row before re-attach (polls=${detachedPollsAfterDrop})`);
  assert.equal(h1.state.rowClicks, 2);
  assert.equal(h1.state.okClicks, 1);
});

test('flow.mjs: openProjectFile absorbs TOCTOU row detachment between waitForRow and row click without throwing', async () => {
  let rowPointCalls = 0;
  let reattachedAfterMiss = false;
  const h = makeDialogHarness({
    onBeforeRowPoint: (s) => {
      rowPointCalls++;
      // Detach row right as attempt 0 tries to measure/click it
      if (rowPointCalls === 1) s.rowPresent = false;
    },
    onBeforeStateRead: (s) => {
      if (rowPointCalls === 1 && !s.rowPresent && !reattachedAfterMiss) {
        reattachedAfterMiss = true;
        s.rowPresent = true;
      }
    },
    onRowClick: (s) => { s.ariaSelected = 'true'; },
    onOkClick: (s) => { if (s.ariaSelected === 'true') s.open = false; },
  });
  await openProjectFile(h.guest, h.cdp, OPEN_SAMPLE_FILE, () => {}, { confirmRetries: 3, closeWaitMs: 25, pollMs: 2 });
  assert.ok(rowPointCalls >= 2);
  assert.equal(h.state.rowClicks, 1);
  assert.equal(h.state.okClicks, 1);
});

test('flow.mjs: openProjectFile still settles a slow valid Open despite a pre-existing stale status error, yet fails fast on a new reopen() error', async () => {
  // Part 1: Pre-existing stale error in #fx-status (which Explorer.choose() never clears on success); slow answer() settles cleanly
  let readsAfterThirdOk = 0;
  const logs = [];
  const slowAfterStale = makeDialogHarness({
    initialStatus: 'Another operation is still running.',
    initialStatusError: true,
    onRowClick: (s) => { s.ariaSelected = 'true'; },
    onOkClick: () => {},
    onBeforeStateRead: (s) => {
      if (s.okClicks >= 3) {
        readsAfterThirdOk++;
        if (readsAfterThirdOk >= 4) s.open = false;
      }
    },
  });
  await openProjectFile(slowAfterStale.guest, slowAfterStale.cdp, OPEN_SAMPLE_FILE, (m) => logs.push(m), {
    confirmRetries: 3,
    closeWaitMs: 0,
    settleTimeoutMs: 500,
    pollMs: 2,
  });
  assert.equal(slowAfterStale.state.rowClicks, 1);
  assert.equal(slowAfterStale.state.okClicks, 3);
  assert.match(logs[0], /\(Open attempt 3, settled after answer\)$/);

  // Part 2: Same stale error baseline, then answer() rejects via ex.reopen() with a new error -> exits settleTimeoutMs fail-fast
  let reopenReads = 0;
  const reopenAfterStale = makeDialogHarness({
    initialStatus: 'Another operation is still running.',
    initialStatusError: true,
    onRowClick: (s) => { s.ariaSelected = 'true'; },
    onOkClick: () => {},
    onBeforeStateRead: (s) => {
      if (s.okClicks >= 3) {
        reopenReads++;
        if (reopenReads >= 2) {
          s.status = 'The engine could not be given that.';
          s.statusError = true;
        }
      }
    },
  });
  const t0 = Date.now();
  await assert.rejects(
    () => openProjectFile(reopenAfterStale.guest, reopenAfterStale.cdp, OPEN_SAMPLE_FILE, () => {}, {
      confirmRetries: 3,
      closeWaitMs: 0,
      settleTimeoutMs: 10000,
      pollMs: 2,
    }),
    (err) => {
      assert.match(err.message, /The engine could not be given that\./);
      assert.match(err.message, /"statusError":true/);
      return true;
    },
  );
  assert.ok(Date.now() - t0 < 2000, 'must exit settleTimeoutMs immediately when reopen() replaces stale error with a new error');
});

test('flow.mjs: openProjectFile fails fast with 0 Open presses when #fx-ok button is absent even if row is selected', async () => {
  const h = makeDialogHarness({
    okPresent: false,
    onRowClick: (s) => { s.ariaSelected = 'true'; },
  });
  const t0 = Date.now();
  await assert.rejects(
    () => openProjectFile(h.guest, h.cdp, OPEN_SAMPLE_FILE, () => {}, {
      confirmRetries: 2,
      closeWaitMs: 10,
      settleTimeoutMs: 10000,
      pollMs: 2,
    }),
    (err) => {
      assert.match(err.message, /did not close after 2 attempts \(0 Open presses\)/);
      assert.match(err.message, /"ariaSelected":"true"/);
      return true;
    },
  );
  assert.ok(Date.now() - t0 < 2000, 'must fail fast without entering settleTimeoutMs when #fx-ok was never clicked');
  assert.equal(h.state.okClicks, 0);
});

test('flow.mjs: openProjectFile returns cleanly without falsely throwing when an ultra-slow valid Open is still selected without fresh error past settleTimeoutMs', async () => {
  const logs = [];
  const h = makeDialogHarness({
    onRowClick: (s) => { s.ariaSelected = 'true'; },
    onOkClick: () => {},
  });
  const box = await openProjectFile(h.guest, h.cdp, OPEN_SAMPLE_FILE, (m) => logs.push(m), {
    confirmRetries: 2,
    closeWaitMs: 5,
    settleTimeoutMs: 15,
    pollMs: 3,
  });
  assert.equal(box, 'explorer');
  assert.equal(h.state.rowClicks, 1);
  assert.equal(h.state.okClicks, 2);
  assert.match(logs[0], /\(Open attempt 2, dialog still settling\)$/);
});

test('Wave 9: formatCrashCrawlFailureLines and formatFailureDiagnostics emit bounded actionable stderr diagnostics on failure', () => {
  const passVerdict = evaluateCrashCrawl({
    steps: [{ name: 'welcome-launch-loop-starter', state: 'engine-idle', exitCode: null, error: null }],
    consoleErrors: 0,
    pageErrors: 0,
  });
  assert.deepEqual(formatCrashCrawlFailureLines(passVerdict, 'engine-idle'), []);

  const failVerdict = evaluateCrashCrawl({
    steps: [
      { name: 'welcome-launch-loop-starter', state: 'engine-idle', exitCode: null, error: null },
      { name: 'settings-all-10-tabs', state: 'error', exitCode: 1, error: 'Settings (TMIDIForm) did not open\n(top windows: TMsgForm)' },
    ],
    consoleErrors: 0,
    pageErrors: 0,
  });
  const crawlLines = formatCrashCrawlFailureLines(failVerdict, 'error');
  assert.equal(crawlLines.length, 1);
  assert.match(crawlLines[0], /Crash crawl failed: step=settings-all-10-tabs state=error exit=1 error=Settings \(TMIDIForm\) did not open \(top windows: TMsgForm\)/);

  const endStateOnly = formatCrashCrawlFailureLines(passVerdict, 'exited');
  assert.deepEqual(endStateOnly, ['Crash crawl failed: endState=exited']);

  // formatFailureDiagnostics: empty on passing and on expected expectFail without unexpected errors; reports skipped=true cleanly
  assert.deepEqual(formatFailureDiagnostics({ ...baseScenario, ok: true }), []);
  assert.deepEqual(formatFailureDiagnostics({ ...baseScenario, ok: false, expectFail: '#1395' }), []);
  assert.deepEqual(formatFailureDiagnostics({ ...baseScenario, ok: false, skipped: true }), ['fail-reason: skipped=true']);

  // formatFailureDiagnostics: emits bounded fail-reason, notes tail, and browser error details on real failure
  const manyNotes = Array.from({ length: 12 }, (_, i) => `step-note-${i}`);
  const diag = formatFailureDiagnostics({
    ...baseScenario,
    ok: false,
    engineState: 'running',
    error: 'waitStable timed out after 180000 ms',
    consoleErrors: 1,
    notes: manyNotes,
    details: ['console.error: CSP violation on tab-6'],
  });
  assert.match(diag[0], /^fail-reason: error=waitStable timed out after 180000 ms; errors=0\/1\/0$/);
  assert.ok(diag.includes('notes: (showing last 8 of 12)'));
  assert.ok(diag.includes('note: step-note-11') && !diag.includes('note: step-note-0'));
  assert.ok(diag.includes('detail: console.error: CSP violation on tab-6'));
});

test('Wave 10: r15 formatRiffFailureDetail surfaces window diagnostics and r12 uses shared flow.mjs diagnostics', () => {
  assert.equal(r12.name, 'recent-persists');
  assert.equal(r15.name, 'riff-machine-open');
  const rows = [
    { child: false, lid: 1, ax: 0, ay: 0, w: 3840, h: 2160, cls: 'TFruityLoopsMainForm', text: 'Default', vis: true },
    { child: false, lid: 2, ax: 400, ay: 200, w: 1600, h: 900, cls: 'TEventEditForm', text: 'Piano roll - Pattern 1', vis: true },
    { child: false, lid: 3, ax: 100, ay: 40, w: 220, h: 320, cls: 'TQuickPopupMenuWindow', text: '', vis: true },
    { child: true, lid: 4, ax: 0, ay: 0, w: 600, h: 40, cls: 'TNewMenu', text: '', vis: true },
  ];
  const riffDiag = formatRiffFailureDetail(rows, [1, 2]);
  assert.match(riffDiag, /newTops=\[TQuickPopupMenuWindow\("", vis=true\)\]/);
  assert.match(riffDiag, /visibleTops=\[TFruityLoopsMainForm\("Default"\), TEventEditForm\("Piano roll - Pattern 1"\), TQuickPopupMenuWindow\(""\)\]/);
  assert.match(riffDiag, /popups=\[lid=3@\(100,40\) 220x320 vis=true\]/);
  assert.match(formatRiffFailureDetail(rows, [1, 2, 3]), /newTops=\[none\]/);

  const recentDiag = formatDemoOpenFailureNote({
    startTitle: 'Default - Signature Studio',
    end: { title: 'Default - Signature Studio', state: 'engine-idle' },
    dialog: { fxOpen: true, status: '', statusError: false, fileDlgOpen: true, requests: 1, history: [] },
    fileDlgDiag: { lines: ["the engine's file 1 is in its memory (4.2 MiB)"] },
    windows: [{ cls: 'TFruityLoopsMainForm', title: 'Default - Signature Studio' }],
  });
  assert.match(recentDiag, /startTitle="Default - Signature Studio"/);
  assert.match(recentDiag, /endTitle="Default - Signature Studio"/);
  assert.match(recentDiag, /state=engine-idle/);
  assert.match(recentDiag, /"fxOpen":true/);
  assert.match(recentDiag, /is in its memory/);
});

test('Wave 11: openSlotPicker polls for picker, retries once on engine-idle focus slip, and emits rich failure diagnostics', async () => {
  const makePickerGuest = ({ onWindows, engineState = 'engine-idle' }) => {
    const state = { focusCalls: 0, escapeCalls: 0, slotClicks: 0, winReads: 0 };
    const dumpText = (extraTop = []) => [
      'lid 1 at (0, 0) 3436x2160 class "TFruityLoopsMainForm" title "Default"',
      'child lid 10 parent lid 1 at (0, 400) 3436x500 vis 1 class "TFXForm" text "Mixer"',
      ...extraTop,
    ].join('\n');
    const guest = {
      dumpRetries: 0,
      async focusDesktop() { state.focusCalls++; },
      async escape() { state.escapeCalls++; },
      async pointAt(x, y) { return { x, y }; },
      async move() {},
      async send() {},
      async click() { state.slotClicks++; },
      async state() { return { state: engineState }; },
      async ev(expr) {
        if (expr.includes('deskDumpBase64')) return { windows: dumpText(onWindows(state)) };
        return null;
      },
      async windows() {
        state.winReads++;
        const base = [{ lid: 1, x: 0, y: 0, w: 3436, h: 2160, cls: 'TFruityLoopsMainForm', title: 'Default' }];
        return [...base, ...onWindows(state, true)];
      },
    };
    return { guest, state };
  };
  const fastPickerOpts = { pollTimeoutMs: 25, pollMs: 5, maxAttempts: 2, escapeDelayMs: 0, retryDelayMs: 0, doubleClickOpts: { pressMs: 0, gapMs: 0, settleMs: 0 } };

  // 1. Slow picker appears on 2nd poll after Slot 1 click -> succeeds on attempt 1 with zero retries
  let polls1 = 0;
  const g1 = makePickerGuest({
    onWindows: (s, asObj) => {
      if (asObj && s.slotClicks >= 1) {
        polls1++;
        if (polls1 >= 2) return [{ lid: 99, x: 3100, y: 470, w: 220, h: 300, cls: 'TQuickPopupMenuWindow', title: '' }];
      }
      return [];
    },
  });
  const res1 = await openSlotPicker(g1.guest, fastPickerOpts);
  assert.equal(res1.error, null);
  assert.equal(res1.pop?.lid, 99);
  assert.equal(g1.state.slotClicks, 1);

  // 2. Attempt 1 focus-slip while engine-idle -> refocuses desktop, retries Slot 1 click once, succeeds on attempt 2
  const g2 = makePickerGuest({
    onWindows: (s, asObj) => (asObj && s.slotClicks >= 2 ? [{ lid: 105, x: 3100, y: 470, w: 220, h: 300, cls: 'TQuickPopupMenuWindow', title: '' }] : []),
  });
  const res2 = await openSlotPicker(g2.guest, fastPickerOpts);
  assert.equal(res2.error, null);
  assert.equal(res2.pop?.lid, 105);
  assert.equal(g2.state.slotClicks, 2);
  assert.equal(g2.state.focusCalls, 2);

  // 3. Engine exited on attempt 1 -> does NOT retry, includes mixer rect, state, and visible others in error
  const g3 = makePickerGuest({
    engineState: 'exited',
    onWindows: (s, asObj) => (asObj && s.slotClicks >= 1 ? [{ lid: 88, x: 500, y: 500, w: 300, h: 120, cls: 'TMsgForm', title: 'Notice' }] : []),
  });
  const res3 = await openSlotPicker(g3.guest, fastPickerOpts);
  assert.equal(res3.pop, null);
  assert.equal(g3.state.slotClicks, 1, 'must not retry Slot 1 click when engine is not idle');
  assert.match(res3.error, /no picker after 1 Slot 1 click\(s\)/);
  assert.match(res3.error, /mixer=0,400 3436x500/);
  assert.match(res3.error, /state=exited/);
  assert.match(res3.error, /others=\[TMsgForm\("Notice"\)\]/);
});

test('Wave 11: welcome-flow firstIdle exits immediately before ROOM resize on boot exit and attaches engineLog/pageLog diagnostics', async () => {
  // 1. Evaluate BOOT_DIAG_EXPR directly against a mock window.__app
  const engineLines = Array.from({ length: 20 }, (_, i) => (i === 18 ? '[err] memory-usage 100MB' : `[err] fle: boot line ${i}`));
  const pageLines = Array.from({ length: 14 }, (_, i) => `page line ${i}`);
  const mockWin = {
    __app: {
      exit: { reason: 'exited', code: 134, message: 'abort in startup' },
      error: { what: 'engine stopped' },
      engineLog: () => engineLines,
      pageLog: () => pageLines,
    },
  };
  const diag = new Function('window', `return (${BOOT_DIAG_EXPR})`)(mockWin);
  assert.equal(diag.exit.code, 134);
  assert.equal(diag.engineLog.length, 15);
  assert.ok(diag.engineLog.every((l) => !/memory-usage/.test(l)));
  assert.equal(diag.pageLog.length, 10);

  const formatted = formatBootFailureDetail('exited', null, diag);
  assert.match(formatted, /^state exited before the first idle;/);
  assert.match(formatted, /error=engine stopped/);
  assert.match(formatted, /exit=\{"reason":"exited","code":134,"message":"abort in startup"\}/);
  assert.match(formatted, /engineLog=\[.*fle: boot line 19\]/);
  assert.match(formatted, /pageLog=\[page line 4 \| .*page line 13\]/);

  // 2. firstIdle breaks BEFORE ROOM resize loop when bootState is exited
  let roomReads = 0;
  let resizeCalls = 0;
  const mockSess = {
    async state() { return { state: 'exited', error: null }; },
    async ev(expr) {
      if (expr.includes("getElementById('stage')")) { roomReads++; return { sw: 1000, sh: 800, iw: 1000, ih: 800 }; }
      if (expr === BOOT_DIAG_EXPR) return diag;
      return null;
    },
    async send(method) {
      if (method === 'Emulation.setDeviceMetricsOverride') resizeCalls++;
      return {};
    },
  };
  await assert.rejects(
    () => firstIdle(mockSess, Date.now(), 2000),
    (err) => {
      assert.match(err.message, /state exited before the first idle/);
      assert.match(err.message, /"code":134/);
      assert.match(err.message, /fle: boot line 19/);
      assert.match(err.message, /page line 13/);
      return true;
    },
  );
  assert.equal(roomReads, 0, 'firstIdle must break before ROOM resize loop on exited/error state');
  assert.equal(resizeCalls, 0, 'firstIdle must not issue Emulation.setDeviceMetricsOverride after boot exit');
});

test('Wave 12: openProjectFile retries pre-open and post-open silent cancelled/refused dialogs via monotonic lastId and rejects unsettled closes', async () => {
  const fastOpts = {
    openRetries: 3,
    openRetryDelayMs: 15,
    cancelledRetryDelayMs: 5,
    openTimeoutMs: 200,
    openPollMs: 5,
    confirmRetries: 2,
    closeWaitMs: 20,
    settleTimeoutMs: 25,
    pollMs: 3,
  };

  // 1. Pre-open cancelled at 50-entry history cap -> monotonic lastId (50 -> 51) triggers Ctrl+O retry and succeeds
  const cap50 = Array.from({ length: 50 }, (_, i) => ({ id: i + 1, kind: 'open', outcome: 'answered', files: 1, bytes: 10 }));
  const logs1 = [];
  const h1 = makeDialogHarness({
    initialOpen: false,
    initialRequests: 50,
    initialHistory: cap50,
    onCtrlO: (s) => {
      s.requests++;
      if (s.ctrlOCalls === 1) {
        s.nextHistoryId++;
        s.history.shift();
        s.history.push({ id: s.nextHistoryId, kind: 'open', outcome: 'cancelled', files: 0, bytes: 0 });
      } else {
        s.open = true;
      }
    },
    onRowClick: (s) => { s.ariaSelected = 'true'; },
    onOkClick: (s) => { if (s.ariaSelected === 'true') s.open = false; },
  });
  await openProjectFile(h1.guest, h1.cdp, OPEN_SAMPLE_FILE, (m) => logs1.push(m), fastOpts);
  assert.equal(h1.state.ctrlOCalls, 2);
  assert.match(logs1[0], /Ctrl\+O retry 1/);
  assert.match(logs1[0], /recovered 1 cancelled dialog\(s\)/);

  // 2. Post-open silent cancel after #fx-ok -> catches outcome="cancelled", retries Ctrl+O, and succeeds on dialog #2
  const logs2 = [];
  const h2 = makeDialogHarness({
    initialOpen: false,
    onCtrlO: (s) => {
      s.requests++;
      s.open = true;
      s.ariaSelected = 'false';
      s.closeOutcome = s.ctrlOCalls === 1 ? 'cancelled' : 'answered';
    },
    onRowClick: (s) => { s.ariaSelected = 'true'; },
    onOkClick: (s) => { if (s.ariaSelected === 'true') s.open = false; },
  });
  await openProjectFile(h2.guest, h2.cdp, OPEN_SAMPLE_FILE, (m) => logs2.push(m), fastOpts);
  assert.equal(h2.state.ctrlOCalls, 2);
  assert.equal(h2.state.history.at(-1)?.outcome, 'answered');
  assert.match(logs2[0], /recovered 1 cancelled dialog\(s\)/);

  // 3. Repeated post-open cancelled dialogs exhausting openRetries -> throws immediately with diagnostics (no silent 240s hang)
  const h3 = makeDialogHarness({
    initialOpen: false,
    closeOutcome: 'cancelled',
    initialPageLog: ['file dialog cancelled: storage unavailable'],
    onCtrlO: (s) => {
      s.requests++;
      s.open = true;
      s.ariaSelected = 'false';
    },
    onRowClick: (s) => { s.ariaSelected = 'true'; },
    onOkClick: (s) => { if (s.ariaSelected === 'true') s.open = false; },
  });
  await assert.rejects(
    () => openProjectFile(h3.guest, h3.cdp, OPEN_SAMPLE_FILE, () => {}, { ...fastOpts, openRetries: 1 }),
    (err) => {
      assert.match(err.message, /closed with outcome "cancelled" instead of "answered"/);
      assert.match(err.message, /storage unavailable/);
      return true;
    },
  );
  assert.equal(h3.state.ctrlOCalls, 2);

  // 4. Silent close without settle() (no new history entry -> outcome "unsettled") -> throws immediately
  const h4 = makeDialogHarness({
    initialOpen: true,
    skipAutoHistory: true,
    onRowClick: (s) => { s.ariaSelected = 'true'; },
    onOkClick: (s) => { s.open = false; },
  });
  await assert.rejects(
    () => openProjectFile(h4.guest, h4.cdp, OPEN_SAMPLE_FILE, () => {}, fastOpts),
    /closed with outcome "unsettled" instead of "answered"/,
  );
});

test('Wave 12: file-open-demo DEMO_OPEN_DIAG_EXPR and formatDemoOpenFailureNote capture dialog, history, log lines, and windows', () => {
  assert.equal(fileOpenDemo.name, 'file-open-demo');
  const mockDoc = {
    getElementById(id) {
      if (id === 'fx-input-files') return null;
      if (id === 'fx-status') return { textContent: 'Cancelled', dataset: { error: '1' } };
      return null;
    },
  };
  const mockWin = {
    __app: {
      fileDlg: {
        open: false,
        requests: [{ id: 1 }],
        history: [{ id: 1, kind: 'open', outcome: 'cancelled', files: 0, bytes: 0 }],
      },
    },
  };
  const dialog = new Function('document', 'window', `return (${DEMO_OPEN_DIAG_EXPR})`)(mockDoc, mockWin);
  assert.equal(dialog.fxOpen, false);
  assert.equal(dialog.statusError, true);
  assert.equal(dialog.history[0].outcome, 'cancelled');

  const note = formatDemoOpenFailureNote({
    startTitle: 'FL Studio 2026',
    end: { state: 'engine-idle', title: 'FL Studio 2026', error: null },
    dialog,
    fileDlgDiag: { lines: ['file dialog cancelled: storage unavailable'] },
    windows: [{ cls: 'TFruityLoopsMainForm', title: 'FL Studio 2026' }, { cls: 'TMissingPluginsForm', title: 'Problems loading' }],
  });
  assert.match(note, /startTitle="FL Studio 2026"/);
  assert.match(note, /endTitle="FL Studio 2026"/);
  assert.match(note, /"outcome":"cancelled"/);
  assert.match(note, /windows=\[TFruityLoopsMainForm\("FL Studio 2026"\), TMissingPluginsForm\("Problems loading"\)\]/);
  assert.match(note, /logLines=\["file dialog cancelled: storage unavailable"\]/);
});

test('Wave 15: r13 parkPointer clears hover hints via multi-step leave + post-leave border move without excluding topbar Hint Panel', async () => {
  assert.equal(r13.name, 'settings-general-scroll');
  const moved = [];
  const guest = {
    async pointAt(x, y) { return { x, y }; },
    async move(pt) { moved.push(pt); },
  };
  await parkPointer(guest, { x: 1920, y: 1139 }, { x: 2584, y: 1976 });
  assert.equal(moved.length, 6, 'expected 4 stepped leave moves + 2 post-leave border moves');
  assert.deepEqual(moved[3], { x: 2584, y: 1976 });
  assert.deepEqual(moved[4], { x: 2583, y: 1976 });
  assert.deepEqual(moved[5], { x: 2584, y: 1976 });
  assert.ok(moved[0].x > 1920 && moved[0].x < 2584 && moved[0].y > 1139 && moved[0].y < 1976);

  const r13Src = fs.readFileSync(path.join(here, '..', 'scenarios/regression/r13-settings-general-scroll.mjs'), 'utf8');
  assert.ok(!r13Src.includes('topbarHintRect'), 'r13 must not weaken excludedRects by exempting the topbar Hint Panel');
  assert.match(r13Src, /const excludedRects = measured \? \[measured\] : \[\];/);
  assert.equal((r13Src.match(/await parkPointer\(guest, activeWheel, park\);/g) || []).length, 4);
});

test('Wave 15: r15 dismissPopups clears nested popups and retry non-popup modals via Escape-only focusDesktop+Escape (zero stray clicks)', async () => {
  const mainLine = 'lid 14 at (0, 0) 3840x2160 style 0x94030000 class "TFruityLoopsMainForm" title "FL Studio 2026"';
  const popupLine = 'lid 99 at (0, 1800) 400x360 style 0x94000000 class "TQuickPopupMenuWindow" title ""';
  const makeGuest = (popupClearsAt) => {
    const state = { focusCalls: 0, escapeCalls: 0, clickCalls: 0 };
    let popupVisible = popupClearsAt !== 'none';
    const guest = {
      async focusDesktop() { state.focusCalls++; },
      async escape() {
        state.escapeCalls++;
        if (typeof popupClearsAt === 'number' && state.escapeCalls >= popupClearsAt) popupVisible = false;
      },
      async click() { state.clickCalls++; },
      async ev() {
        return popupVisible ? `${mainLine}\n${popupLine}` : mainLine;
      },
    };
    return { guest, state };
  };

  // 1. Fast no-op when zero visible popups exist and forceEscape is false (attempt 1)
  const none = makeGuest('none');
  const rNone = await dismissPopups(none.guest, { settleMs: 0 });
  assert.deepEqual(rNone, { cleared: true, escapes: 0, remaining: [] });
  assert.equal(none.state.focusCalls, 0);
  assert.equal(none.state.escapeCalls, 0);
  assert.equal(none.state.clickCalls, 0);

  // 2. Retry mode (forceEscape: true) still sends 1 generic focusDesktop+Escape even when no TQuickPopupMenuWindow is listed
  const retryNonPopup = makeGuest('none');
  const rRetry = await dismissPopups(retryNonPopup.guest, { settleMs: 0, forceEscape: true });
  assert.deepEqual(rRetry, { cleared: true, escapes: 1, remaining: [] });
  assert.equal(retryNonPopup.state.focusCalls, 1);
  assert.equal(retryNonPopup.state.escapeCalls, 1);
  assert.equal(retryNonPopup.state.clickCalls, 0);

  // 3. Nested submenu/popup closes on 2nd focusDesktop()+Escape
  const twoEsc = makeGuest(2);
  const rTwo = await dismissPopups(twoEsc.guest, { settleMs: 0 });
  assert.deepEqual(rTwo, { cleared: true, escapes: 2, remaining: [] });
  assert.equal(twoEsc.state.focusCalls, 2);
  assert.equal(twoEsc.state.escapeCalls, 2);
  assert.equal(twoEsc.state.clickCalls, 0);

  // 4. Stuck popup fails closed after 3 Escape rounds with zero stray clicks
  const stuck = makeGuest('stuck');
  const rStuck = await dismissPopups(stuck.guest, { settleMs: 0 });
  assert.equal(rStuck.cleared, false);
  assert.equal(rStuck.escapes, 3);
  assert.equal(rStuck.remaining.length, 1);
  assert.equal(rStuck.remaining[0].lid, 99);
  assert.equal(stuck.state.clickCalls, 0);

  // 5. r15 structural contract: MENU_OPEN_ATTEMPTS=3, dismissPopups with forceEscape on retry before openMenuLabel, post-settle focusDesktop before ArrowDown
  const r15Src = fs.readFileSync(path.join(here, '..', 'scenarios/regression/r15-riff-machine-open.mjs'), 'utf8');
  assert.match(r15Src, /const MENU_OPEN_ATTEMPTS = 3;/);
  const dismissPos = r15Src.indexOf('const clear = await dismissPopups(guest, { forceEscape: attempt > 1 });');
  const openPos = r15Src.indexOf('const pop = await openMenuLabel(guest, TOOLS_LABEL.fx, TOOLS_LABEL.fy);');
  const settledPos = r15Src.indexOf('const settled = ');
  const postFocusPos = r15Src.indexOf('await guest.focusDesktop();', settledPos);
  const downPos = r15Src.indexOf("await guest.key('ArrowDown'");
  assert.ok(dismissPos > 0 && openPos > dismissPos && settledPos > openPos && postFocusPos > settledPos && downPos > postFocusPos);
});

test('Wave 16: flow.mjs validates openProjectFile payload (kind/files/bytes), captures memory-transfer logs, supports waitProjectOpen dismissProblemsOnWait, and startDefault refreshes postTitle', async () => {
  // 1. FILE_DLG_WAIT_STATE_EXPR surfaces lastKind/lastFiles/lastBytes and FILE_DLG_DIAG_EXPR prioritizes "is in its memory"
  const diagWin = {
    __app: {
      state: 'engine-idle',
      fileDlg: {
        open: false,
        requests: [{ id: 1 }],
        history: [{ id: 7, kind: 'open', outcome: 'answered', files: 1, bytes: 42000 }],
      },
      pageLog: () => [
        ...Array.from({ length: 12 }, (_, i) => `file dialog offers: item ${i}`),
        "the engine's file 7 is in its memory (0.0 MiB)",
      ],
    },
  };
  const ws = new Function('window', `return (${FILE_DLG_WAIT_STATE_EXPR})`)(diagWin);
  assert.deepEqual(ws, {
    requests: 1,
    open: false,
    lastOutcome: 'answered',
    lastId: 7,
    lastKind: 'open',
    lastFiles: 1,
    lastBytes: 42000,
  });
  const fdDiag = new Function('window', `return (${FILE_DLG_DIAG_EXPR})`)(diagWin);
  assert.ok(fdDiag.lines.some((l) => l.includes("the engine's file 7 is in its memory")), 'FILE_DLG_DIAG_EXPR must preserve Worker OPFS memory-transfer line');

  // 2. openProjectFile strictly rejects answered payloads with wrong kind, 0 files, or truncated bytes
  const fastOpts = { confirmRetries: 2, closeWaitMs: 20, settleTimeoutMs: 20, pollMs: 3 };
  for (const [label, overrides, pattern] of [
    ['wrong kind', { closeKind: 'save', closeFiles: 1, closeBytes: OPEN_SAMPLE_BYTES }, /kind="save"/],
    ['zero files', { closeKind: 'open', closeFiles: 0, closeBytes: OPEN_SAMPLE_BYTES }, /files=0/],
    ['truncated bytes', { closeKind: 'open', closeFiles: 1, closeBytes: Math.max(0, OPEN_SAMPLE_BYTES - 1) }, /bytes=/],
  ]) {
    const h = makeDialogHarness({
      ...overrides,
      initialPageLog: ["the engine's file 1 is in its memory (0.0 MiB)"],
      onRowClick: (s) => { s.ariaSelected = 'true'; },
      onOkClick: (s) => { if (s.ariaSelected === 'true') s.open = false; },
    });
    await assert.rejects(
      () => openProjectFile(h.guest, h.cdp, OPEN_SAMPLE_FILE, () => {}, fastOpts),
      (err) => {
        assert.match(err.message, /answered with invalid payload/, `${label} must fail payload verification`);
        assert.match(err.message, pattern);
        assert.match(err.message, /is in its memory/);
        return true;
      },
    );
  }

  // 3. waitProjectOpen({ dismissProblemsOnWait: true }) dismisses TMissingPluginsForm during demo open and returns updated title
  let problemsModal = true;
  let demoTitle = 'FL Studio 2026';
  let okClicks = 0;
  const modalGuest = {
    async state() {
      return { state: 'engine-idle', title: problemsModal ? 'Problems loading the project' : demoTitle };
    },
    async windows() {
      return problemsModal ? [{ cls: MISSING_PLUGINS, title: 'Problems loading the project', x: 50, y: 50, w: 400, h: 200 }] : [];
    },
    async findWindow(pred) {
      return (await this.windows()).find(pred) ?? null;
    },
    async guestPerCss() { return 1; },
    async click() {
      okClicks++;
      problemsModal = false;
      demoTitle = 'DEDZII - NIGHT TERROR.flp - FL Studio';
    },
    async key() {},
    async escape() {},
    async waitFor(pred) { return await pred(); },
  };
  const openedDemo = await waitProjectOpen(modalGuest, 'FL Studio 2026', 2000, {
    settleMs: 10,
    quietMs: 25,
    pollMs: 5,
    dismissProblemsOnWait: true,
  });
  assert.equal(openedDemo.opened, true);
  assert.equal(openedDemo.title, 'DEDZII - NIGHT TERROR.flp - FL Studio');
  assert.equal(openedDemo.dismissedProblems, 1);
  assert.equal(okClicks, 1);

  // 4. regression/common.mjs startDefault clears TMissingPluginsForm via clearProblems and re-reads postTitle (never stale "Problems loading the project")
  let stateCalls = 0;
  let problemsPhase = 1; // 1: initial Problems modal (closed by dismissProblems), 2: follow-up modal (closed by clearProblems), 3: cleared
  const startGuest = {
    async state() {
      stateCalls++;
      if (stateCalls === 1) return { state: 'engine-idle', title: 'Welcome to FL Studio - in trial mode' };
      if (problemsPhase < 3) return { state: 'engine-idle', title: 'Problems loading the project' };
      return { state: 'engine-idle', title: 'FL Studio 2026' };
    },
    async findWindow(pred) {
      const wins = problemsPhase === 1 ? [{ cls: MISSING_PLUGINS, title: 'Problems loading the project', x: 100, y: 100, w: 400, h: 200 }] : [];
      return wins.find(pred) ?? null;
    },
    async windows() {
      return problemsPhase === 2 ? [{ cls: MISSING_PLUGINS, title: 'Problems loading the project' }] : [];
    },
    async guestPerCss() { return 1; },
    async click() { if (problemsPhase === 1) problemsPhase = 2; },
    async key(k) { if (k === 'Enter' && problemsPhase === 2) problemsPhase = 3; },
    async escape() {},
    async waitFor(pred) { return await pred(); },
    async ev(expr) {
      if (expr.includes('deskDumpBase64')) return 'lid 1 at (0, 0) 1920x1080 style 0x94030000 class "TFruityLoopsMainForm" title "FL Studio 2026"';
      return null;
    },
  };
  const started = await startDefault(startGuest, () => {});
  assert.equal(started.ok, true);
  assert.equal(started.title, 'FL Studio 2026', 'startDefault must return refreshed post-clearProblems title, not stale Problems loading title');
  assert.equal(problemsPhase, 3);
  assert.ok(started.notes.some((n) => n.includes('2 time(s)')));

  // 5. Structural contract: r03, r12, file-open-demo, and resilience demo-open scenarios share flow.mjs helpers with zero duplicates
  assert.equal(r03.name, 'open-demo-project');
  for (const rel of [
    'scenarios/regression/r03-open-demo-project.mjs',
    'scenarios/regression/r12-recent-persists.mjs',
    'scenarios/resilience/demo-open-replace-50.mjs',
    'scenarios/resilience/reload-then-open-project.mjs',
    'scenarios/resilience/stop-chord-tool.mjs',
  ]) {
    const src = fs.readFileSync(path.join(here, '..', rel), 'utf8');
    assert.match(src, /dismissProblemsOnWait:\s*true/, `${rel} must pass dismissProblemsOnWait: true`);
  }
  const r03Src = fs.readFileSync(path.join(here, '..', 'scenarios/regression/r03-open-demo-project.mjs'), 'utf8');
  const r12Src = fs.readFileSync(path.join(here, '..', 'scenarios/regression/r12-recent-persists.mjs'), 'utf8');
  const fodSrc = fs.readFileSync(path.join(here, '..', 'scenarios/smoke/file-open-demo.mjs'), 'utf8');
  assert.match(r03Src, /formatDemoOpenFailureNote/);
  assert.match(r12Src, /formatDemoOpenFailureNote/);
  assert.equal(r12Src.includes('formatProjectNotOpenedNote'), false);
  assert.equal(fodSrc.includes('export function formatDemoOpenFailureNote'), false);
});

test('Wave 19: r21 openSettingsWithFocus focuses TFruityLoopsMainForm on uncovered safe point before F10, retries up to 3 attempts, and aborts immediately on engine exit', async () => {
  assert.equal(SETTINGS_OPEN_ATTEMPTS, 3);

  // 1. pickMainFocusPoint avoids both visible child controls and overlapping floating top-level windows (e.g. Playlist/Piano Roll)
  const rowsWithCornerChild = [
    { lid: 1, child: false, vis: true, cls: 'TFruityLoopsMainForm', ax: 0, ay: 0, w: 1920, h: 1080, parent: 0 },
    { lid: 2, child: true, vis: true, cls: 'TBottomRightPanel', ax: 1800, ay: 1000, w: 120, h: 80, parent: 1 },
  ];
  const pt = pickMainFocusPoint(rowsWithCornerChild);
  assert.deepEqual(pt, { x: 960, y: 1072 });
  const rowsWithFloatingTop = [
    ...rowsWithCornerChild,
    { lid: 3, child: false, vis: true, cls: 'TEventEditForm', ax: 700, ay: 900, w: 500, h: 180, parent: 0 },
  ];
  assert.deepEqual(pickMainFocusPoint(rowsWithFloatingTop), { x: 12, y: 1068 }, 'must avoid overlapping top-level floating windows as well as child panels');
  const rowsAllOccluded = [
    ...rowsWithFloatingTop,
    { lid: 4, child: false, vis: true, cls: 'TLeftDockForm', ax: 0, ay: 900, w: 200, h: 180, parent: 0 },
  ];
  assert.equal(pickMainFocusPoint(rowsAllOccluded), null, 'must return null rather than clicking an occluded window when all 3 candidates are covered');
  assert.equal(pickMainFocusPoint([]), null);

  // 2. Pre-focuses main form before attempt 1, sends Escape only on retries (attempt > 1), succeeds on attempt 3
  const events = [];
  const notes = [];
  let openCalls = 0;
  const guest = {
    async state() { return { state: 'engine-idle' }; },
    async focusDesktop() { events.push('focusDesktop'); },
    async escape() { events.push('escape'); },
    async click(x, y) { events.push(`click:${x},${y}`); },
  };
  const st = await openSettingsWithFocus(guest, {
    notes,
    settleMs: 0,
    dismissModals: async () => { events.push('dismiss'); },
    tableFn: async () => rowsWithCornerChild,
    sleepFn: async () => {},
    openFn: async () => {
      openCalls++;
      events.push(`open:${openCalls}`);
      return openCalls === 3 ? { lid: 99, cls: 'TMIDIForm' } : null;
    },
  });
  assert.deepEqual(st, { lid: 99, cls: 'TMIDIForm' });
  assert.equal(openCalls, 3);
  assert.equal(events.indexOf('click:960,1072') < events.indexOf('open:1'), true, 'must focus TFruityLoopsMainForm before attempt 1');
  assert.equal(events.filter((e) => e === 'escape').length, 2, 'must send Escape only on retries (attempts 2 and 3)');
  assert.equal(notes.length, 2);

  // 3. Aborts immediately without clicking/opening if engine already exited
  let exitedOpenCalls = 0;
  const exitedGuest = {
    async state() { return { state: 'exited' }; },
    async focusDesktop() { throw new Error('must not focus exited engine'); },
    async escape() { throw new Error('must not escape exited engine'); },
    async click() { throw new Error('must not click exited engine'); },
  };
  const stExited = await openSettingsWithFocus(exitedGuest, {
    settleMs: 0,
    dismissModals: async () => { throw new Error('must not dismiss on exited engine'); },
    tableFn: async () => rowsWithCornerChild,
    sleepFn: async () => {},
    openFn: async () => { exitedOpenCalls++; return null; },
  });
  assert.equal(stExited, null);
  assert.equal(exitedOpenCalls, 0);

  // 4. Returns null cleanly after all 3 attempts fail
  let failCalls = 0;
  const stFail = await openSettingsWithFocus(guest, {
    notes: [],
    settleMs: 0,
    dismissModals: async () => {},
    tableFn: async () => rowsWithCornerChild,
    sleepFn: async () => {},
    openFn: async () => { failCalls++; return null; },
  });
  assert.equal(stFail, null);
  assert.equal(failCalls, 3);
});
