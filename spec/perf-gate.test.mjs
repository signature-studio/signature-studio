// spec/perf-gate.test.mjs — Unit tests for the L-105 Always-On Performance Regression Gate.
import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import {
  BOOT_FINAL_LIMIT_MS,
  BOOT_STALL_LIMIT_MS,
  BOOT_START_TRIES,
  calibrateCpu,
  classifyBootAttempt,
  computeUniqueVisualFps,
  countOsPthreadWorkers,
  counterDelta,
  deltaInterpStats,
  evaluatePerfReport,
  evaluateProductTargets,
  extractAudioMetrics,
  extractBootMetrics,
  extractBuildStatsMetrics,
  extractDragMetrics,
  formatBootTimeoutDiagnostic,
  formatSummaryMarkdown,
  parseVmRssKiB,
  PRODUCT_TARGETS,
  READ_TELEMETRY,
  runBootAttempts,
  sumRssMb,
} from '../tools/perf-gate/eval.mjs';
import { browserArgs } from '../tools/e2e/lib/browser.mjs';
import { ABS_LIMIT, Judge, LIMIT, PRODUCT_TARGET, sameRunBase } from '../tools/e2e/lib/perf.mjs';
import {
  buildRssBreakdownDiagnostics,
  clearOriginState,
  collectChromiumRssBreakdown,
  findProfileRootPid,
  formatRssBreakdownTable,
  launchPerfBrowser,
  matchesProfileRoot,
  startMemorySampler,
  withPerfPage,
} from '../tools/perf-gate/run.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, '..');
const baseline = JSON.parse(fs.readFileSync(path.join(repo, 'tools', 'perf-gate', 'baseline.json'), 'utf8'));
// The worst CI run recorded for the rssMb / engineMemoryBytes ceilings (run 48774465332; pm-work/perf-gate/memory-baseline.md).
const MEASURED_RSS_MIB = 2762.15;
const MEASURED_ENGINE_BYTES = 2_057_830_400;

const healthyMeasured = (sw = false) => ({
  p1: {
    wasmBrBytes: 16_500_000,
    seedBrBytes: 28_500_000,
    bootTransferBrBytes: 60_800_000,
    aotCoveragePct: 98.49,
    firstPixelMs: sw ? 5900 : 3200,
    engineIdleMs: sw ? 20300 : 7400,
    startStalls: 0,
    bootInterpInsns: 171_600,
    engineMemoryBytes: MEASURED_ENGINE_BYTES,
    rssMb: MEASURED_RSS_MIB,
    osWorkerCount: 4,
  },
  p2: {
    playlistPresentFps: sw ? 9.6 : 55,
    playlistUniqueVisualFps: sw ? 9.6 : 48,
    playlistFrameCpuMs: sw ? 1.2 : 6,
    playlistLatencyP95Ms: sw ? 60 : 22,
    playlistTailMotionMs: 40,
    playlistEdgeDiffShare: 0.005,
    playlistExposedBlank: 0,
    playlistUploadsPerPresent: 4,
    playlistUploadBytesPerPresent: 500_000,
    playlistGlCallsPerPresent: 36,
    playlistInterpInsns: 0,
    pianoRollPresentFps: sw ? 12 : 52,
    pianoRollUniqueVisualFps: sw ? 12 : 45,
    pianoRollFrameCpuMs: sw ? 1.2 : 7,
    pianoRollTailMotionMs: 40,
    pianoRollEdgeDiffShare: 0.005,
    pianoRollUploadsPerPresent: 5,
    pianoRollUploadBytesPerPresent: 800_000,
    pianoRollGlCallsPerPresent: 42,
    pianoRollInterpInsns: 0,
    ledFadeOutMs: sw ? 520 : 480,
    ledFadeInMs: sw ? 400 : 490,
    ledInterpInsns: 0,
    menuLatencyMedianMs: sw ? 30 : 12,
    menuInterpInsns: 399,
  },
  p3: {
    underrunQuanta: 0,
    gapFrames: 0,
    engineSkippedFrames: 0,
    engineLateWriteLost: 0,
    nonSilentQuanta: 1200,
    asioCpuPctAvg: 12,
    asioCpuPctP95: 22,
    asioOver100: 0,
    uiBusyPct: 14,
    audioInterpInsns: 0,
  },
  hotInterpTop: [],
});

test('perf-gate: calibrateCpu returns finite positive calibMs and clamped cpuScale', () => {
  const c = calibrateCpu(baseline.calibration, 200_000);
  assert.ok(c.calibMs > 0);
  assert.ok(c.cpuScale >= baseline.calibration.minScale && c.cpuScale <= baseline.calibration.maxScale);
});

test('perf-gate: deltaInterpStats computes exact deltas and ranks top hot VAs', () => {
  const d = deltaInterpStats(
    { calls: 10, insns: 1000, top: [{ va: '0x401000', calls: 5, insns: 500 }] },
    {
      calls: 25,
      insns: 9500,
      top: [
        { va: '0x401000', calls: 8, insns: 900 },
        { va: '0x9af0e7', calls: 12, insns: 8100 },
      ],
    },
  );
  assert.equal(d.available, true);
  assert.equal(d.calls, 15);
  assert.equal(d.insns, 8500);
  assert.equal(d.top[0].va, '0x9af0e7');
  assert.equal(d.top[0].insns, 8100);
});

test('perf-gate: healthy GPU & software-CI reports pass all checks and render summary markdown', () => {
  const gpuRes = evaluatePerfReport(healthyMeasured(false), baseline, { softwareRenderer: false, cpuScale: 1.0 });
  assert.equal(gpuRes.pass, true, JSON.stringify(gpuRes.failures));

  const swRes = evaluatePerfReport(healthyMeasured(true), baseline, { softwareRenderer: true, cpuScale: 1.15 });
  assert.equal(swRes.pass, true, JSON.stringify(swRes.failures));

  const md = formatSummaryMarkdown(swRes, { calibMs: 57.5, project: 'NewStuff.flp' });
  assert.match(md, /Tier-1 Performance Regression Gate \(L-105\): PASS/);
  assert.match(md, /NewStuff\.flp/);
  assert.match(md, /`underrunQuanta`/);
  assert.match(md, /`engineSkippedFrames`/);
  assert.match(md, /`rssMb`/);
  assert.match(md, /`engineMemoryBytes`/);
  assert.match(md, /`osWorkerCount`/);
});

test('perf-gate: rssMb and engineMemoryBytes overruns fail the memory ceilings', () => {
  const cases = [
    ['rssMb', (m) => { m.p1.rssMb = 3_300; }],
    ['rssMb', (m) => { m.p1.rssMb = 3_600; }],
    ['rssMb', (m) => { m.p1.rssMb = 6_000; }],
    ['engineMemoryBytes', (m) => { m.p1.engineMemoryBytes = 2_200_000_000; }],
    ['engineMemoryBytes', (m) => { m.p1.engineMemoryBytes = 2_500_000_000; }],
    ['engineMemoryBytes', (m) => { m.p1.engineMemoryBytes = 3_800_000_000; }],
  ];
  for (const sw of [false, true]) {
    for (const [name, mutate] of cases) {
      const measured = healthyMeasured(sw);
      mutate(measured);
      const res = evaluatePerfReport(measured, baseline, { softwareRenderer: sw, cpuScale: 1.0 });
      assert.equal(res.pass, false, `${name} must fail the gate (software=${sw})`);
      assert.ok(res.failures.some((f) => f.name === name && f.group === 'p1'), `expected failure for ${name} (software=${sw})`);
    }
  }
});

test('perf-gate: osWorkerCount above 4 fails the production gate', () => {
  assert.equal(baseline.p1.osWorkerCount.absMax, 4, 'the Issue #1819 requirement: at most 4 OS pthread workers');
  for (const sw of [false, true]) {
    const measured = healthyMeasured(sw);
    measured.p1.osWorkerCount = 5;
    const res = evaluatePerfReport(measured, baseline, { softwareRenderer: sw, cpuScale: 1.0 });
    assert.equal(res.pass, false, `osWorkerCount 5 must fail the gate (software=${sw})`);
    assert.ok(res.failures.some((f) => f.name === 'osWorkerCount' && f.group === 'p1'), `expected failure for osWorkerCount (software=${sw})`);
  }
});

test('perf-gate: missing rssMb, engineMemoryBytes and osWorkerCount fail the production gate', () => {
  const cases = [
    ['rssMb', (m) => { m.p1.rssMb = null; }],
    ['rssMb', (m) => { m.p1.rssMb = Number.NaN; }],
    ['rssMb', (m) => { delete m.p1.rssMb; }],
    ['engineMemoryBytes', (m) => { m.p1.engineMemoryBytes = null; }],
    ['engineMemoryBytes', (m) => { m.p1.engineMemoryBytes = Number.NaN; }],
    ['osWorkerCount', (m) => { m.p1.osWorkerCount = null; }],
    ['osWorkerCount', (m) => { m.p1.osWorkerCount = Number.NaN; }],
  ];
  for (const sw of [false, true]) {
    for (const [name, mutate] of cases) {
      const measured = healthyMeasured(sw);
      mutate(measured);
      const res = evaluatePerfReport(measured, baseline, { softwareRenderer: sw, cpuScale: 1.0 });
      assert.equal(res.pass, false, `missing ${name} must fail the gate (software=${sw})`);
      const f = res.failures.find((x) => x.name === name && x.group === 'p1');
      assert.ok(f, `expected failure for missing ${name} (software=${sw})`);
      assert.match(f.reason, /missing\/NaN metric/, `missing ${name} must fail as a missing value, not via the ceiling (software=${sw})`);
    }
  }
  const missing = evaluatePerfReport({ ...healthyMeasured(false), p1: { ...healthyMeasured(false).p1, osWorkerCount: null } }, baseline, { softwareRenderer: false });
  assert.match(formatSummaryMarkdown(missing), /`osWorkerCount` \| missing/);

  for (const name of ['rssMb', 'engineMemoryBytes', 'osWorkerCount']) {
    const p1 = { ...baseline.p1 };
    delete p1[name];
    const res = evaluatePerfReport(healthyMeasured(false), { ...baseline, p1 }, { softwareRenderer: false });
    assert.equal(res.pass, false, `a baseline without ${name} must fail the gate`);
    assert.ok(res.failures.some((f) => f.name === name && f.group === 'p1'), `expected failure for the missing ${name} entry`);
  }
});

test('perf-gate: rssMb fails on a relative regression against its baseline', () => {
  const measured = healthyMeasured(false);
  measured.p1.rssMb = 3_300;
  const res = evaluatePerfReport(measured, baseline, { softwareRenderer: false, cpuScale: 1.0 });
  const f = res.failures.find((x) => x.name === 'rssMb' && x.group === 'p1');
  assert.ok(f, 'rssMb 3300 MiB must fail against the shipped 2695.24 MiB baseline (1.15x = 3099.53 MiB)');
  assert.match(f.reason, /regressed vs baseline/);
  assert.ok(!/hard ceiling/.test(f.reason), 'rssMb has no absolute ceiling, so the failure must be the relative one');
});

test('perf-gate: a memory metric without a ceiling fails even at healthy values', () => {
  const variants = {
    rssMb: [{ unit: 'MiB' }, { baseline: 2000, unit: 'MiB' }],
    engineMemoryBytes: [{ unit: 'B' }, { baseline: 2_000_000_000, unit: 'B' }],
  };
  for (const [name, specs] of Object.entries(variants)) {
    for (const spec of specs) {
      const p1 = { ...baseline.p1, [name]: spec };
      const res = evaluatePerfReport(healthyMeasured(false), { ...baseline, p1 }, { softwareRenderer: false, cpuScale: 1.0 });
      assert.equal(res.pass, false, `${name} ${JSON.stringify(spec)} has no ceiling and must fail the gate`);
      assert.ok(res.failures.some((f) => f.name === name && f.group === 'p1' && /no ceiling/.test(f.reason)), `expected no-ceiling failure for ${name}`);
    }
  }
});

test('perf-gate: the shipped baseline pins a ceiling for rssMb and engineMemoryBytes and passes healthy values', () => {
  for (const name of ['rssMb', 'engineMemoryBytes']) {
    assert.ok(Number.isFinite(baseline.p1[name].baseline) && baseline.p1[name].maxRatio > 1, `${name} must have a baseline and a maxRatio`);
  }
  for (const sw of [false, true]) {
    const res = evaluatePerfReport(healthyMeasured(sw), baseline, { softwareRenderer: sw, cpuScale: sw ? 1.15 : 1.0 });
    assert.equal(res.pass, true, JSON.stringify(res.failures));
  }
});

test('perf-gate: the shipped baseline fails rssMb and engineMemoryBytes overruns', () => {
  for (const sw of [false, true]) {
    for (const [name, value] of [['rssMb', 6_000], ['engineMemoryBytes', 3_800_000_000]]) {
      const measured = healthyMeasured(sw);
      measured.p1[name] = value;
      const res = evaluatePerfReport(measured, baseline, { softwareRenderer: sw, cpuScale: 1.0 });
      assert.equal(res.pass, false, `${name} ${value} must not pass the shipped gate (software=${sw})`);
      assert.ok(res.failures.some((f) => f.name === name && f.group === 'p1'), `expected failure for ${name} (software=${sw})`);
    }
  }
});

test('perf-gate: parseVmRssKiB reads VmRSS and sumRssMb totals the browser processes in MiB', () => {
  const status = 'Name:\tchrome\nVmPeak:\t 9000000 kB\nVmSize:\t 8000000 kB\nVmRSS:\t   2048 kB\nThreads:\t3\n';
  assert.equal(parseVmRssKiB(status), 2048);
  assert.equal(parseVmRssKiB('Name:\tkthreadd\nVmPeak:\t0 kB\n'), null, 'a process without VmRSS');
  assert.equal(parseVmRssKiB(''), null);
  assert.equal(parseVmRssKiB(undefined), null);
  assert.equal(sumRssMb([1024, 2048, null, 1024]), 4, 'KiB to MiB, the unread processes are left out');
  assert.equal(sumRssMb([1_048_576, 524_288]), 1536);
  assert.equal(sumRssMb([null, undefined]), null, 'no process read');
  assert.equal(sumRssMb([]), null);
});

test('perf-gate: countOsPthreadWorkers counts only the OS pthread workers of the given browser context', () => {
  const pthread = 'http://127.0.0.1:8787/static/pthread-worker-BBHax9C-.js';
  const targets = [
    { type: 'worker', browserContextId: 'ctx-a', url: pthread, title: pthread },
    { type: 'worker', browserContextId: 'ctx-a', url: pthread, title: pthread },
    { type: 'worker', browserContextId: 'ctx-a', url: '', title: 'fl-pthread-3' },
    { type: 'worker', browserContextId: 'ctx-a', url: 'http://127.0.0.1:8787/static/worker-Di5ZeIhH.js', title: '' },
    { type: 'worker', browserContextId: 'ctx-a', url: 'http://127.0.0.1:8787/static/render-worker-C9inLeBc.js', title: '' },
    { type: 'worklet', browserContextId: 'ctx-a', url: 'http://127.0.0.1:8787/static/ss-out.worklet-B3pVa__F.js', title: '' },
    { type: 'page', browserContextId: 'ctx-a', url: 'http://127.0.0.1:8787/pthread-worker', title: 'pthread-worker' },
    { type: 'worker', browserContextId: 'ctx-b', url: pthread, title: pthread },
  ];
  assert.equal(countOsPthreadWorkers(targets, 'ctx-a'), 3);
  assert.equal(countOsPthreadWorkers(targets, 'ctx-b'), 1);
  assert.equal(countOsPthreadWorkers(targets, 'ctx-c'), 0);
  assert.equal(countOsPthreadWorkers(undefined, 'ctx-a'), 0);
});

test('perf-gate: catches P1 boot/size, P2 drag/LED, P3 audio underrun/ASIO, and ss-interp regressions', () => {
  const regressed = healthyMeasured(false);
  regressed.p1.engineIdleMs = 16500;
  regressed.p1.wasmBrBytes = 25_000_000;
  regressed.p2.playlistPresentFps = 4;
  regressed.p2.playlistTailMotionMs = 320;
  regressed.p2.playlistUploadsPerPresent = 90;
  regressed.p2.playlistUploadBytesPerPresent = 12_000_000;
  regressed.p2.playlistGlCallsPerPresent = 500;
  regressed.p2.ledFadeOutMs = 1200;
  regressed.p2.playlistInterpInsns = 900_000;
  regressed.p3.underrunQuanta = 3;
  regressed.p3.asioCpuPctAvg = 68;
  regressed.hotInterpTop = [{ va: '0x71e0d2', calls: 420, insns: 900_000 }];

  const res = evaluatePerfReport(regressed, baseline, { softwareRenderer: false, cpuScale: 1.0 });
  assert.equal(res.pass, false);
  const failedNames = new Set(res.failures.map((f) => f.name));
  for (const k of [
    'engineIdleMs',
    'wasmBrBytes',
    'playlistPresentFps',
    'playlistTailMotionMs',
    'playlistUploadsPerPresent',
    'playlistUploadBytesPerPresent',
    'playlistGlCallsPerPresent',
    'ledFadeOutMs',
    'playlistInterpInsns',
    'underrunQuanta',
    'asioCpuPctAvg',
  ]) {
    assert.ok(failedNames.has(k), `expected failure for ${k}`);
  }
  const md = formatSummaryMarkdown(res);
  assert.match(md, /FAIL/);
  assert.match(md, /`0x71e0d2`/);
});

test('perf-gate: CPU scale cushions noisy CI wall-clock without weakening deterministic budgets', () => {
  const noisy = healthyMeasured(true);
  noisy.p2.ledFadeOutMs = 1250; // > 700 * 1.7 * 1.0 (=1190) but <= 700 * 1.7 * 1.3 (=1547) and <= 1450 absMax
  const passOnSlowVm = evaluatePerfReport(noisy, baseline, { softwareRenderer: true, cpuScale: 1.3 });
  assert.equal(passOnSlowVm.pass, true);

  // Even on a slow VM (cpuScale=1.8), deterministic underrunQuanta > 0 and ss-interp budget still FAIL
  noisy.p3.underrunQuanta = 1;
  noisy.p2.pianoRollInterpInsns = 100_000;
  const failDet = evaluatePerfReport(noisy, baseline, { softwareRenderer: true, cpuScale: 1.8 });
  assert.equal(failDet.pass, false);
  assert.ok(failDet.failures.some((f) => f.name === 'underrunQuanta'));
  assert.ok(failDet.failures.some((f) => f.name === 'pianoRollInterpInsns'));
});

test('perf-gate: formatBootTimeoutDiagnostic preserves timeline, error/exit, pageLog, and engineLog tails', () => {
  const info = formatBootTimeoutDiagnostic({
    run: 2,
    elapsedMs: 120045,
    tel: { state: 'starting', timeline: { fetch_done: 420.123, first_pixel: 3100.5 } },
    diag: {
      appMissing: false,
      state: 'starting',
      timeline: { fetch_done: 420.123, first_pixel: 3100.5 },
      error: 'wasm trap `unreachable`\x07',
      exit: { reason: 'abort', code: 1, message: 'fatal `trap`' },
      pageLog: Array.from({ length: 25 }, (_, i) => `page line ${i + 1}`),
      engineLog: Array.from({ length: 25 }, (_, i) => `engine line ${i + 1}`),
    },
  });
  assert.match(info.message, /boot run 2 did not reach engine-idle/);
  assert.match(info.message, /fetch_done=420\.12, first_pixel=3100\.5/);
  assert.match(info.message, /lastPageLog=page line 25/);
  assert.match(info.message, /lastEngineLog=engine line 25/);
  assert.equal(info.diagnostics.pageLog.length, 20);
  assert.equal(info.diagnostics.pageLog[0], 'page line 6');
  assert.equal(info.diagnostics.engineLog.length, 20);
  assert.equal(info.diagnostics.engineLog[19], 'engine line 25');
  assert.equal(info.diagnostics.error, "wasm trap 'unreachable'");
  assert.equal(info.diagnostics.exit.message, "fatal 'trap'");
  assert.ok(info.summaryLines.some((l) => l.includes('Boot Timeline') && l.includes('first_pixel=3100.5')));
  assert.ok(info.summaryLines.some((l) => l.includes('page line 25')));
  assert.ok(info.summaryLines.some((l) => l.includes('engine line 25')));

  const missing = formatBootTimeoutDiagnostic({
    run: 1,
    elapsedMs: 120001,
    tel: null,
    diag: { appMissing: true, readyState: 'loading' },
  });
  assert.match(missing.message, /state=null.*appMissing=true readyState=loading/);
  assert.equal(missing.diagnostics.appMissing, true);
  assert.deepEqual(missing.diagnostics.pageLog, []);
});

test('perf-gate (T-06): missing interpStats, latency, counters, and build-stats emit null and fail eval.mjs closed', async () => {
  // 1. counterDelta and deltaInterpStats fail closed on missing endpoints OR mid-window counter resets (after < before)
  assert.equal(counterDelta(10, 5), null);
  assert.equal(counterDelta(null, 5), null);
  assert.equal(counterDelta(5, null), null);
  assert.equal(counterDelta(5, 5), 0);
  assert.deepEqual(deltaInterpStats(null, { calls: 5, insns: 100, top: [] }), { available: false, calls: null, insns: null, top: [] });
  assert.deepEqual(deltaInterpStats({ calls: 5, insns: 100, top: [] }, null), { available: false, calls: null, insns: null, top: [] });
  assert.deepEqual(deltaInterpStats({ calls: 5, insns: 100, top: [] }, { calls: 6, insns: 50, top: [] }), { available: false, calls: null, insns: null, top: [] });
  assert.deepEqual(deltaInterpStats({ calls: 5, insns: 100, top: [] }, { calls: 4, insns: 120, top: [] }), { available: false, calls: null, insns: null, top: [] });

  // 2. Boot probe mirrors tools/smoke/welcome-flow.mjs (40s limit, 4 tries) and counts real non-final stalled attempts
  assert.equal(BOOT_STALL_LIMIT_MS, 40_000);
  assert.equal(BOOT_START_TRIES, 4);
  assert.equal(BOOT_FINAL_LIMIT_MS, 120_000);

  const okTel = { state: 'engine-idle', timeline: { first_pixel: 5000, idle: 14500 }, interp: { insns: 84000 }, engineMemoryBytes: MEASURED_ENGINE_BYTES };
  const stallEvents = [];
  const seenLimits = [];
  let seq = 0;
  const retried = await runBootAttempts({
    attemptFn: async ({ limitMs }) => {
      seenLimits.push(limitMs);
      seq++;
      if (seq === 1) return { tel: { state: 'running', timeline: {} }, elapsedMs: 40_050 };
      return { tel: okTel, elapsedMs: 14_600 };
    },
    onStall: (ev) => stallEvents.push(ev),
  });
  assert.deepEqual(seenLimits, [40_000, 40_000]);
  assert.equal(stallEvents.length, 1);
  assert.equal(retried.stalledAttempts, 1);

  const cleanBoot = classifyBootAttempt({ tel: okTel, stalledAttempts: 0 });
  assert.equal(cleanBoot.startStalls, 0);

  const reloadedStallBoot = classifyBootAttempt({ tel: retried.tel, stalledAttempts: retried.stalledAttempts });
  assert.equal(reloadedStallBoot.startStalls, 1);
  const stallAgg = extractBootMetrics([cleanBoot, reloadedStallBoot]);
  assert.equal(stallAgg.startStalls, 1);
  const stallMeasured = healthyMeasured(true);
  stallMeasured.p1.startStalls = stallAgg.startStalls;
  const stallRes = evaluatePerfReport(stallMeasured, baseline, { softwareRenderer: true, cpuScale: 1.0 });
  assert.equal(stallRes.pass, false);
  assert.ok(stallRes.failures.some((f) => f.name === 'startStalls' && /exceeded hard ceiling/.test(f.reason)));

  // Error/exited attempt stops immediately without retrying; 4th attempt uses finalLimitMs (120s) and does not count as a non-final stall
  const errorRun = await runBootAttempts({
    attemptFn: async () => ({ tel: { state: 'error', timeline: {} }, elapsedMs: 500 }),
  });
  assert.equal(errorRun.stalledAttempts, 0);
  assert.equal(errorRun.tel.state, 'error');

  const fourthLimits = [];
  const fourthSuccess = await runBootAttempts({
    attemptFn: async ({ attempt, limitMs }) => {
      fourthLimits.push(limitMs);
      return attempt < 4 ? { tel: { state: 'running', timeline: {} }, elapsedMs: limitMs } : { tel: okTel, elapsedMs: 50_000 };
    },
  });
  assert.deepEqual(fourthLimits, [40_000, 40_000, 40_000, 120_000]);
  assert.equal(fourthSuccess.stalledAttempts, 3);
  assert.equal(classifyBootAttempt({ tel: fourthSuccess.tel, stalledAttempts: fourthSuccess.stalledAttempts }).startStalls, 3);

  const missingTelBoot = classifyBootAttempt({ tel: { state: 'engine-idle', timeline: {}, interp: null, engineMemoryBytes: null }, stalledAttempts: 0 });
  assert.equal(missingTelBoot.firstPixelMs, null);
  assert.equal(missingTelBoot.engineIdleMs, null);
  assert.equal(missingTelBoot.startStalls, null);
  assert.equal(missingTelBoot.interpInsns, null);
  assert.equal(missingTelBoot.engineMemoryBytes, null);

  const bootMissingInterp = extractBootMetrics([
    cleanBoot,
    { ...cleanBoot, interpInsns: null },
  ]);
  assert.equal(bootMissingInterp.bootInterpInsns, null);
  assert.equal(extractBootMetrics([]).startStalls, null);

  // 3. READ_TELEMETRY behavioral verification: missing glCalls/deskStats/latency emit null (never substituted uploads + draws or 0)
  const evalReadTelemetry = (appObj) => vm.runInNewContext(READ_TELEMETRY, { window: { __app: appObj } });
  assert.equal(await evalReadTelemetry(null), null);
  const partialTel = await evalReadTelemetry({
    state: 'engine-idle',
    deskStats: { presents: 12, uploads: 4, draws: 8, composeMs: 1.5, putMs: 0.5, drawMs: 0.2, uploadBytes: 4096, whole: 0 },
  });
  assert.equal(partialTel.presents, 12);
  assert.equal(partialTel.desk.glCalls, null, 'missing ds.glCalls must emit null, not uploads + draws');
  assert.equal(partialTel.latency, null, 'missing a.latency must emit null, not []');
  assert.equal(partialTel.interp, null);
  assert.equal(partialTel.audio, null);
  const noDeskTel = await evalReadTelemetry({ state: 'engine-idle' });
  assert.equal(noDeskTel.desk, null);
  assert.equal(noDeskTel.presents, null);

  // 4. Build stats emits null (never 95.0 or 0) when missing
  const missingBuild = extractBuildStatsMetrics(null, { wasmBrBytes: null, seedBrBytes: null, dllBrBytes: null });
  assert.equal(missingBuild.aotCoveragePct, null);
  assert.equal(missingBuild.wasmBrBytes, null);
  assert.equal(missingBuild.bootTransferBrBytes, null);

  // 5. Drag metrics emit null (never 0) when latency records, interpStats, or desk counters are missing
  const tel0 = {
    presents: 100,
    desk: { composeMs: 10, putMs: 5, drawMs: 5, uploads: 10, uploadBytes: 1_000_000, glCalls: 50 },
    interp: { calls: 10, insns: 500, top: [] },
    latency: [[1, 100, false, 120]],
  };
  const tel1Missing = {
    presents: 120,
    desk: { composeMs: 20, putMs: 10, drawMs: 10, uploads: 30, uploadBytes: 21_000_000, glCalls: 150 },
    interp: null,
    latency: [[1, 100, false, 120]], // no new answered drag inputs
  };
  const dragMissing = extractDragMetrics({
    tel0,
    tel1: tel1Missing,
    seenSeqs: new Set([1]),
    activeSecs: 1.5,
    uniqueHashes: 10,
    totalSamples: 10,
    tailMotionMs: 0,
    topDiffShare: 0,
    leftDiffShare: 0,
    exposedTopBlank: 0,
    exposedLeftBlank: 0,
  });
  assert.equal(dragMissing.latencyP95Ms, null);
  assert.equal(dragMissing.interpInsns, null);
  assert.equal(dragMissing.presentFps, 13.33);
  assert.equal(dragMissing.uniqueVisualFps, 13.33);

  const dragNoDesk = extractDragMetrics({
    tel0: { ...tel0, desk: null },
    tel1: { ...tel1Missing, desk: null, latency: null },
    seenSeqs: new Set(),
    activeSecs: 1.5,
    uniqueHashes: 10,
    totalSamples: 10,
    tailMotionMs: null,
    topDiffShare: null,
    leftDiffShare: null,
    exposedTopBlank: null,
    exposedLeftBlank: null,
  });
  assert.equal(dragNoDesk.frameCpuMs, null);
  assert.equal(dragNoDesk.uploadsPerPresent, null);
  assert.equal(dragNoDesk.uploadBytesPerPresent, null);
  assert.equal(dragNoDesk.glCallsPerPresent, null);
  assert.equal(dragNoDesk.tailMotionMs, null);
  assert.equal(dragNoDesk.edgeDiffShare, null);
  assert.equal(dragNoDesk.exposedBlank, null);

  // 6. Audio metrics emit null (never 0) on missing counters, counter resets, ASIO CPU, UI busy, or interpStats; reads engineGapFrames & engineSkippedFrames directly
  const audioHealthy = extractAudioMetrics({
    tel0: {
      audio: { underrunQuanta: 0, engineGapFrames: 0, engineSkippedFrames: 128, engineLateWriteLost: 0, nonSilentQuanta: 100, asioOver100: 0 },
      interp: { calls: 1, insns: 100, top: [] },
    },
    tel1: {
      audio: { underrunQuanta: 0, engineGapFrames: 0, engineSkippedFrames: 128, engineLateWriteLost: 0, nonSilentQuanta: 4300, asioCpuPctAvg: 7.2, asioCpuPctP95: 31.1, asioOver100: 1 },
      interp: { calls: 1, insns: 100, top: [] },
    },
    busy: { pct: 1.11, idles: 120 },
  });
  assert.equal(audioHealthy.p3.gapFrames, 0);
  assert.equal(audioHealthy.p3.engineSkippedFrames, 0, 'benign boot-time engineSkippedFrames before tel0 cancel out in window delta');
  assert.equal(audioHealthy.p3.underrunQuanta, 0);
  assert.equal(audioHealthy.p3.asioCpuPctAvg, 7.2);
  assert.equal(audioHealthy.p3.uiBusyPct, 1.11);
  assert.equal(audioHealthy.p3.audioInterpInsns, 0);

  const audioReset = extractAudioMetrics({
    tel0: {
      audio: { underrunQuanta: 5, engineGapFrames: 10, engineSkippedFrames: 64, engineLateWriteLost: 2, nonSilentQuanta: 500, asioOver100: 3 },
      interp: { calls: 10, insns: 500, top: [] },
    },
    tel1: {
      audio: { underrunQuanta: 0, engineGapFrames: 0, engineSkippedFrames: 0, engineLateWriteLost: 0, nonSilentQuanta: 100, asioCpuPctAvg: 7.2, asioCpuPctP95: 31.1, asioOver100: 0 },
      interp: { calls: 1, insns: 10, top: [] },
    },
    busy: { pct: 1.11, idles: 120 },
  });
  assert.equal(audioReset.p3.underrunQuanta, null);
  assert.equal(audioReset.p3.gapFrames, null);
  assert.equal(audioReset.p3.engineSkippedFrames, null);
  assert.equal(audioReset.p3.engineLateWriteLost, null);
  assert.equal(audioReset.p3.asioOver100, null);
  assert.equal(audioReset.p3.audioInterpInsns, null);

  const audioMissing = extractAudioMetrics({
    tel0: { audio: { gapFrames: 0 }, interp: null },
    tel1: { audio: { underrunQuanta: 0, gapFrames: 0 }, interp: null },
    busy: { pct: 0, idles: 0 },
  });
  for (const key of [
    'underrunQuanta',
    'gapFrames',
    'engineSkippedFrames',
    'engineLateWriteLost',
    'nonSilentQuanta',
    'asioCpuPctAvg',
    'asioCpuPctP95',
    'asioOver100',
    'uiBusyPct',
    'audioInterpInsns',
  ]) {
    assert.equal(audioMissing.p3[key], null, `missing P3 ${key} must emit null, never 0`);
  }

  // 6. Feeding these nulls into evaluatePerfReport fails closed with missing/NaN metric
  const broken = healthyMeasured(true);
  broken.p1.bootInterpInsns = bootMissingInterp.bootInterpInsns;
  broken.p1.startStalls = null;
  broken.p1.aotCoveragePct = missingBuild.aotCoveragePct;
  broken.p2.playlistLatencyP95Ms = dragMissing.latencyP95Ms;
  broken.p2.playlistInterpInsns = dragMissing.interpInsns;
  broken.p2.ledInterpInsns = null;
  broken.p2.menuInterpInsns = null;
  broken.p3 = audioMissing.p3;

  const res = evaluatePerfReport(broken, baseline, { softwareRenderer: true, cpuScale: 1.0 });
  assert.equal(res.pass, false);
  const byName = new Map(res.failures.map((f) => [f.name, f]));
  for (const k of [
    'bootInterpInsns',
    'startStalls',
    'aotCoveragePct',
    'playlistLatencyP95Ms',
    'playlistInterpInsns',
    'ledInterpInsns',
    'menuInterpInsns',
    'underrunQuanta',
    'gapFrames',
    'engineSkippedFrames',
    'engineLateWriteLost',
    'asioCpuPctAvg',
    'asioCpuPctP95',
    'asioOver100',
    'uiBusyPct',
    'audioInterpInsns',
  ]) {
    assert.ok(byName.has(k), `expected missing-metric failure for ${k}`);
    assert.match(byName.get(k).reason, /missing\/NaN metric/);
  }
});

test('perf-gate (T-06): frozen single-hash frames yield 0 uniqueVisualFps while real software-CI motion passes', () => {
  // Single frozen frame across 10 screenshots -> 0 FPS (must never inherit presentFps)
  assert.equal(computeUniqueVisualFps({ presentFps: 55, uniqueHashes: 1, totalSamples: 10, activeSecs: 1.2 }), 0);
  // Single captured screenshot -> 0 FPS (cannot prove visual motion from 1 frame)
  assert.equal(computeUniqueVisualFps({ presentFps: 55, uniqueHashes: 1, totalSamples: 1, activeSecs: 1.2 }), 0);
  // Zero captured screenshots -> null (missing telemetry)
  assert.equal(computeUniqueVisualFps({ presentFps: 55, uniqueHashes: 0, totalSamples: 0, activeSecs: 1.2 }), null);
  // Mostly frozen (only 2 distinct hashes across 10 samples, 24 presents) -> 1.33 FPS -> fails software floor
  const mostlyFrozen = computeUniqueVisualFps({ presentFps: 12, uniqueHashes: 2, totalSamples: 10, activeSecs: 2.0, dPresents: 24 });
  assert.equal(mostlyFrozen, 1.33);
  // Slow software runner where all 8 presented frames are visually distinct (dPresents=8 < totalSamples=10) -> full 6.67 FPS
  assert.equal(computeUniqueVisualFps({ presentFps: 6.67, uniqueHashes: 8, totalSamples: 10, activeSecs: 1.2, dPresents: 8 }), 6.67);
  // Genuine CI software-runner motion (presentFps ~10.62, 8-10 distinct hashes out of 10, 13 presents) -> passes software gate
  const sw8 = computeUniqueVisualFps({ presentFps: 10.62, uniqueHashes: 8, totalSamples: 10, activeSecs: 1.22, dPresents: 13 });
  const sw10 = computeUniqueVisualFps({ presentFps: 10.62, uniqueHashes: 10, totalSamples: 10, activeSecs: 1.22, dPresents: 13 });
  assert.equal(sw8, 8.26);
  assert.equal(sw10, 10.62);

  const frozenMeasured = healthyMeasured(true);
  frozenMeasured.p2.playlistUniqueVisualFps = computeUniqueVisualFps({ presentFps: 12, uniqueHashes: 1, totalSamples: 10, activeSecs: 1.5 });
  const frozenRes = evaluatePerfReport(frozenMeasured, baseline, { softwareRenderer: true, cpuScale: 1.0 });
  assert.equal(frozenRes.pass, false);
  assert.ok(frozenRes.failures.some((f) => f.name === 'playlistUniqueVisualFps'));

  const swMoving = healthyMeasured(true);
  swMoving.p2.playlistPresentFps = 10.62;
  swMoving.p2.playlistUniqueVisualFps = sw8;
  const swRes = evaluatePerfReport(swMoving, baseline, { softwareRenderer: true, cpuScale: 0.85 });
  assert.equal(swRes.pass, true, JSON.stringify(swRes.failures));
});

test('perf-gate (T-07): splits software-runner regression pass from explicit P1/P2/P3 product target achievement', () => {
  assert.equal(PRODUCT_TARGETS.p1.engineIdleMsMax, 10_000);
  assert.equal(PRODUCT_TARGETS.p2.minInteractiveRate, 120);
  assert.equal(PRODUCT_TARGETS.p3.underrunQuantaMax, 0);

  // Typical live software-runner CI pass: regression gate passes, but P1/P2 product targets are honestly NOT_MET
  const sw = healthyMeasured(true);
  sw.p1.engineIdleMs = 14524;
  sw.p2.playlistUniqueVisualFps = 10.62;
  sw.p2.pianoRollUniqueVisualFps = 11.92;
  const swRes = evaluatePerfReport(sw, baseline, { softwareRenderer: true, cpuScale: 0.85 });
  assert.equal(swRes.pass, true);
  assert.equal(swRes.regressionPass, true);
  assert.equal(swRes.gateScope, 'software-runner-regression');
  assert.equal(swRes.targetAchievement.allAchieved, false);
  assert.equal(swRes.targetAchievement.p1.achieved, false);
  assert.equal(swRes.targetAchievement.p2.achieved, false);
  assert.equal(swRes.targetAchievement.p3.achieved, true);
  const md = formatSummaryMarkdown(swRes);
  assert.match(md, /Gate Scope.*software-runner-regression/);
  assert.match(md, /Product Targets.*P1 <=10s=NOT_MET.*P2 >=120=NOT_MET.*P3 0-loss=MET/);

  // Build actually meeting all P1/P2/P3 product targets reports allAchieved: true
  const fullTarget = healthyMeasured(false);
  fullTarget.p1.engineIdleMs = 7400;
  fullTarget.p2.playlistUniqueVisualFps = 120;
  fullTarget.p2.pianoRollUniqueVisualFps = 120;
  const ta = evaluateProductTargets(fullTarget);
  assert.equal(ta.allAchieved, true);
  assert.equal(ta.p1.achieved, true);
  assert.equal(ta.p2.achieved, true);
  assert.equal(ta.p3.achieved, true);
});

test('perf-gate (AUD-05): engineSkippedFrames fails P3 gate and product targets even when worklet underruns are 0', () => {
  assert.equal(baseline.p3.engineSkippedFrames.absMax, 0);
  assert.equal(PRODUCT_TARGETS.p3.engineSkippedFramesMax, 0);

  const extracted = extractAudioMetrics({
    tel0: {
      audio: { underrunQuanta: 0, engineGapFrames: 0, engineSkippedFrames: 64, engineLateWriteLost: 0, nonSilentQuanta: 100, asioOver100: 0 },
      interp: { calls: 1, insns: 100, top: [] },
    },
    tel1: {
      audio: { underrunQuanta: 0, engineGapFrames: 0, engineSkippedFrames: 192, engineLateWriteLost: 0, nonSilentQuanta: 4300, asioCpuPctAvg: 7.2, asioCpuPctP95: 25.0, asioOver100: 0 },
      interp: { calls: 1, insns: 100, top: [] },
    },
    busy: { pct: 2.5, idles: 100 },
  });
  assert.equal(extracted.p3.engineSkippedFrames, 128);

  for (const sw of [false, true]) {
    const measured = healthyMeasured(sw);
    measured.p3.engineSkippedFrames = extracted.p3.engineSkippedFrames;
    const res = evaluatePerfReport(measured, baseline, { softwareRenderer: sw, cpuScale: 1.8 });
    assert.equal(res.pass, false, `engineSkippedFrames > 0 must fail P3 gate (software=${sw})`);
    const f = res.failures.find((x) => x.group === 'p3' && x.name === 'engineSkippedFrames');
    assert.ok(f, `expected p3.engineSkippedFrames failure (software=${sw})`);
    assert.match(f.reason, /exceeded hard ceiling/);
    assert.equal(res.targetAchievement.p3.achieved, false);
    assert.equal(res.targetAchievement.p3.engineSkippedFrames, 128);
    assert.equal(res.targetAchievement.allAchieved, false);
  }
});

test('e2e/lib/perf.mjs (T-07): removes silent sameRunBase self-comparison fallback and shares PRODUCT_TARGETS from eval.mjs', (t) => {
  assert.equal(PRODUCT_TARGET.startupEngineIdleMs, PRODUCT_TARGETS.p1.engineIdleMsMax);
  assert.equal(PRODUCT_TARGET.interactiveVisualRate, PRODUCT_TARGETS.p2.minInteractiveRate);
  assert.equal(PRODUCT_TARGET.maxUnderrunQuanta, PRODUCT_TARGETS.p3.underrunQuantaMax);
  assert.ok(ABS_LIMIT.startupEngineIdleMs >= PRODUCT_TARGET.startupEngineIdleMs);

  // Known pinned item returns baseline.tsv entry (never the passed self-value)
  const pinned = sameRunBase('latency.click.ms', 99999);
  assert.ok(pinned.has('latency.click.ms'));
  assert.ok(pinned.get('latency.click.ms').value < 99999);

  // Unknown item MUST NOT fall back to self-comparison; Judge.ratio fails closed
  const unknown = sameRunBase('renamed.unknown.metric', 42);
  assert.equal(unknown.size, 0);
  const jUnknown = new Judge(unknown);
  assert.equal(jUnknown.ratio('renamed.unknown.metric', 42, { kind: 'upper', limit: LIMIT.latency, unit: 'ms' }), false);
  assert.equal(jUnknown.items['renamed.unknown.metric'].base, null);
  assert.equal(jUnknown.items['renamed.unknown.metric'].ratio, null);

  // Missing baseline file MUST NOT fall back to self-comparison
  const missingFile = sameRunBase('latency.click.ms', 12, path.join(repo, '.nonexistent-perf-baseline.tsv'));
  assert.equal(missingFile.size, 0);
  const jMissing = new Judge(missingFile);
  assert.equal(jMissing.ratio('latency.click.ms', 12, { kind: 'upper', limit: LIMIT.latency, unit: 'ms' }), false);

  // Corrupted non-positive baseline entry also fails closed
  const tmpDir = fs.mkdtempSync(path.join(repo, '.tmp-perf-base-'));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
  const corruptFile = path.join(tmpDir, 'baseline.tsv');
  fs.writeFileSync(corruptFile, 'item\tvalue\tunit\tnproc\tloadavg_before\tloadavg_after\tscenario\nlatency.click.ms\t0\tms\t4\t1\t1\ttest\n');
  const corrupt = sameRunBase('latency.click.ms', 12, corruptFile);
  assert.equal(corrupt.size, 0);

  // Judge.target records explicit PRODUCT_TARGET achievement separately from regression items/pass
  const jTarget = new Judge(sameRunBase('startup.engineIdle.ms', 14000));
  assert.equal(jTarget.ratio('startup.engineIdle.ms', 14000, { kind: 'upper', limit: LIMIT.time, unit: 'ms' }), true);
  assert.equal(jTarget.target('startup.engineIdle.ms', 14000, { kind: 'upper', limit: PRODUCT_TARGET.startupEngineIdleMs, unit: 'ms' }), false);
  const resTarget = jTarget.results();
  assert.equal(resTarget.items['startup.engineIdle.ms'].pass, true);
  assert.equal(resTarget.targetAchievement.gateScope, 'e2e-regression');
  assert.equal(resTarget.targetAchievement.allAchieved, false);
  assert.equal(resTarget.targetAchievement.targets['startup.engineIdle.ms'].achieved, false);
});

test('perf-gate (#3135/#3142): collects and formats per-PID Chromium RSS breakdown with engineMemoryBytes comparison', (t) => {
  const procRoot = fs.mkdtempSync(path.join(repo, '.tmp-perf-rss-proc-'));
  t.after(() => fs.rmSync(procRoot, { recursive: true, force: true }));

  const writeProc = (pid, { comm, ppid, status, cmdline, smaps }) => {
    const dir = path.join(procRoot, String(pid));
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'stat'), `${pid} (${comm}) S ${ppid} ${pid} ${pid} 0 -1\n`);
    if (status !== undefined) fs.writeFileSync(path.join(dir, 'status'), status);
    if (cmdline !== undefined) fs.writeFileSync(path.join(dir, 'cmdline'), cmdline);
    if (smaps !== undefined) fs.writeFileSync(path.join(dir, 'smaps_rollup'), smaps);
  };
  const makeStatus = ({ vmRss, rssAnon = 0, rssFile = null, rssShmem = 0 }) =>
    [
      'Name:\tchrome',
      `VmRSS:\t${vmRss} kB`,
      `RssAnon:\t${rssAnon} kB`,
      rssFile !== null ? `RssFile:\t${rssFile} kB` : null,
      `RssShmem:\t${rssShmem} kB`,
    ]
      .filter(Boolean)
      .join('\n') + '\n';
  const makeSmaps = ({ rss, pss, privDirty, anon, shrClean, shrDirty = 0, privClean = 0 }) =>
    [
      '55d1c8a00000-7ffd5b1f1000 ---p 00000000 00:00 0 [rollup]',
      `Rss:                ${rss} kB`,
      `Pss:                ${pss} kB`,
      `Shared_Clean:       ${shrClean} kB`,
      `Shared_Dirty:       ${shrDirty} kB`,
      `Private_Clean:      ${privClean} kB`,
      `Private_Dirty:      ${privDirty} kB`,
      `Anonymous:          ${anon} kB`,
    ].join('\n') + '\n';

  writeProc(1000, {
    comm: 'chrome',
    ppid: 1,
    status: makeStatus({ vmRss: 148480, rssAnon: 35840, rssFile: 107520, rssShmem: 5120 }),
    cmdline: 'chrome\0--remote-debugging-pipe\0--user-data-dir=/tmp/prof\0',
    smaps: makeSmaps({ rss: 148480, pss: 66560, privDirty: 30720, anon: 35840, shrClean: 102400 }),
  });
  writeProc(1001, {
    comm: 'chrome (zygote)',
    ppid: 1000,
    status: makeStatus({ vmRss: 20480, rssAnon: 1024, rssFile: 19456, rssShmem: 0 }),
    cmdline: 'chrome\0--type=zygote\0',
    smaps: makeSmaps({ rss: 20480, pss: 6144, privDirty: 1024, anon: 1024, shrClean: 19456 }),
  });
  writeProc(1002, {
    comm: 'chrome',
    ppid: 1000,
    status: makeStatus({ vmRss: 317440, rssAnon: 128000, rssFile: 133120, rssShmem: 56320 }),
    cmdline: 'chrome\0--type=gpu-process\0',
    smaps: makeSmaps({ rss: 317440, pss: 184320, privDirty: 112640, anon: 128000, shrClean: 143360, shrDirty: 20480 }),
  });
  writeProc(1003, {
    comm: 'chrome',
    ppid: 1001,
    status: makeStatus({ vmRss: 2150400, rssAnon: 1556480, rssFile: 501760, rssShmem: 92160 }),
    cmdline: 'chrome\0--type=renderer\0--lang=en-US\0',
    smaps: makeSmaps({ rss: 2150400, pss: 1597440, privDirty: 1546240, anon: 1556480, shrClean: 491520 }),
  });
  writeProc(1004, {
    comm: 'chrome',
    ppid: 1000,
    status: makeStatus({ vmRss: 55296, rssAnon: 8192, rssFile: null, rssShmem: 0 }),
    cmdline: 'chrome\0--type=utility\0--utility-sub-type=network.mojom.NetworkService\0--secret=/tmp/private-token\0',
    smaps: makeSmaps({ rss: 55296, pss: 18432, privDirty: 8192, anon: 8192, shrClean: 46080 }),
  });
  // Unrelated process outside the Chromium tree must be ignored
  writeProc(2000, {
    comm: 'unrelated',
    ppid: 1,
    status: makeStatus({ vmRss: 999424, rssAnon: 999424, rssFile: 0, rssShmem: 0 }),
    cmdline: 'node\0server.mjs\0',
    smaps: makeSmaps({ rss: 999424, pss: 999424, privDirty: 999424, anon: 999424, shrClean: 0 }),
  });

  const raw = collectChromiumRssBreakdown({ rootPid: 1000, procRoot, atMs: 12345.6, phase: 'p2-ui' });
  assert.ok(raw);
  assert.equal(raw.rootPid, 1000);
  assert.equal(raw.phase, 'p2-ui');
  assert.equal(raw.processCount, 5);
  assert.equal(raw.rssMb, sumRssMb([148480, 20480, 317440, 2150400, 55296]));
  assert.equal(raw.rssMb, 2629);
  assert.equal(raw.pssMb, 1829);
  assert.equal(raw.sharedDoubleCountMb, 800);
  assert.equal(raw.privateDirtyMb, 1659);
  assert.equal(raw.anonymousMb, 1689);
  assert.equal(raw.sharedCleanMb, 784);
  assert.equal(raw.fileMb, 790);
  assert.equal(raw.shmemMb, 150);
  assert.deepEqual(
    raw.processes.map((p) => [p.pid, p.role, p.subType]),
    [
      [1003, 'renderer', null],
      [1002, 'gpu', null],
      [1000, 'browser', null],
      [1004, 'utility', 'NetworkService'],
      [1001, 'zygote', null],
    ],
  );
  assert.equal(raw.byType.renderer.rssMb, 2100);
  assert.equal(raw.byType.gpu.rssMb, 310);
  assert.equal(raw.byType.browser.rssMb, 145);
  assert.equal(raw.byType.utility.fileMb, 46, 'utility without RssFile derives fileMb from Rss - Anonymous');
  assert.equal(raw.topContributors[0].pid, 1003);
  assert.equal(raw.topContributors[0].shareOfRssPct, 79.88);

  const diag = buildRssBreakdownDiagnostics(raw, {
    engineMemoryBytes: MEASURED_ENGINE_BYTES,
    phasePeakRssMb: { 'p1-boot': 2410.5, 'p2-ui': 2629, 'p3-audio': 2580.25 },
  });
  assert.equal(diag.engineComparison.engineMemoryMb, 1962.5);
  assert.equal(diag.engineComparison.rssMinusEngineMb, 666.5);
  assert.equal(diag.engineComparison.pssMinusEngineMb, -133.5);
  assert.equal(diag.engineComparison.rssToEngineRatio, 1.34);
  assert.equal(diag.engineComparison.rendererMinusEngineMb, 137.5);
  assert.deepEqual(diag.phasePeakRssMb, { 'p1-boot': 2410.5, 'p2-ui': 2629, 'p3-audio': 2580.25 });

  const table = formatRssBreakdownTable(diag);
  assert.match(table, /Chromium peak RSS breakdown \(rootPid=1000, phase=p2-ui, atMs=12346ms, procs=5\)/);
  assert.match(table, /VmRSS=2629\.00 \| Pss=1829\.00 \(sharedDoubleCount=800\.00\)/);
  assert.match(table, /Private_Dirty=1659\.00 \| Anonymous=1689\.00 \| Shared_Clean=784\.00 \| File=790\.00 \| Shmem=150\.00/);
  assert.match(table, /engineMemory=1962\.50 MiB \(2057830400 B\) \| VmRSS-engine=\+666\.50 MiB \(1\.34x\)/);
  assert.match(table, /Phase peaks \(MiB\): p1-boot=2410\.50, p2-ui=2629\.00, p3-audio=2580\.25/);
  assert.match(table, /Top contributors: #1 renderer pid=1003 VmRSS=2100\.00 MiB \(79\.9%/);
  assert.match(table, /utility \(NetworkService\)/);
  assert.doesNotMatch(table, /private-token|user-data-dir/, 'never leaks raw cmdline arguments or paths');
});

test('perf-gate (#3135/#3142): handles exited PIDs, unreadable smaps_rollup, and missing /proc fail-safely', (t) => {
  const procRoot = fs.mkdtempSync(path.join(repo, '.tmp-perf-rss-edge-'));
  t.after(() => fs.rmSync(procRoot, { recursive: true, force: true }));

  const dirLive = path.join(procRoot, '500');
  fs.mkdirSync(dirLive, { recursive: true });
  fs.writeFileSync(path.join(dirLive, 'stat'), '500 (chrome) S 1 500 500 0 -1\n');
  fs.writeFileSync(path.join(dirLive, 'status'), 'Name:\tchrome\nVmRSS:\t4096 kB\nRssFile:\t1024 kB\n');
  fs.writeFileSync(path.join(dirLive, 'cmdline'), 'chrome\0--type=renderer\0');

  // Zombie process without VmRSS must be skipped cleanly
  const dirZombie = path.join(procRoot, '501');
  fs.mkdirSync(dirZombie, { recursive: true });
  fs.writeFileSync(path.join(dirZombie, 'stat'), '501 (chrome) Z 500 501 501 0 -1\n');
  fs.writeFileSync(path.join(dirZombie, 'status'), 'Name:\tchrome\nState:\tZ (zombie)\n');

  // Process 502 exited right after status was read (present in statusByPid, absent in /proc)
  const statusByPid = new Map([[502, 'Name:\tchrome\nVmRSS:\t2048 kB\nRssFile:\t512 kB\n']]);

  // PID 99999 never existed
  const res = collectChromiumRssBreakdown({
    rootPid: 500,
    pids: [500, 501, 502, 99999],
    procRoot,
    statusByPid,
  });
  assert.ok(res);
  assert.equal(res.processCount, 2);
  assert.equal(res.rssMb, 6, 'preserves full VmRSS including process that exited mid-sample');
  assert.equal(res.pssMb, null, 'smaps_rollup missing yields null Pss without crashing');
  assert.equal(res.sharedDoubleCountMb, null);
  assert.equal(res.fileMb, 1.5);
  assert.deepEqual(
    res.processes.map((p) => [p.pid, p.role, p.vmRssMb, p.pssMb]),
    [
      [500, 'renderer', 4, null],
      [502, 'unknown', 2, null],
    ],
  );
  const tbl = formatRssBreakdownTable(res);
  assert.match(tbl, /Pss=n\/a/);
  assert.match(tbl, /unknown\s+502\s+2\.00\s+n\/a/);

  // Non-Linux / missing /proc fails safe to null
  const missingProc = path.join(procRoot, 'nonexistent-proc');
  assert.equal(collectChromiumRssBreakdown({ rootPid: 500, procRoot: missingProc }), null);
  assert.equal(collectChromiumRssBreakdown({ pids: [99999], procRoot }), null);
  assert.equal(buildRssBreakdownDiagnostics(null, { engineMemoryBytes: MEASURED_ENGINE_BYTES }), null);
  assert.match(formatRssBreakdownTable(null), /unavailable/);

  // Live Linux self-process check completes fast (<50ms) when /proc is available
  if (fs.existsSync('/proc/self/status')) {
    const t0 = performance.now();
    const selfRes = collectChromiumRssBreakdown({ pids: [process.pid] });
    const dtMs = performance.now() - t0;
    assert.ok(selfRes && selfRes.rssMb > 0, 'live /proc sample reports positive rssMb');
    assert.ok(dtMs < 200, `single-process breakdown took ${dtMs.toFixed(1)}ms`);
  }
});

test('perf-gate (#3135/#3142): startMemorySampler tracks single disk-backed rootPid across phases and keeps rssMb gate unchanged', async (t) => {
  const procRoot = fs.mkdtempSync(path.join(repo, '.tmp-perf-rss-sampler-'));
  t.after(() => fs.rmSync(procRoot, { recursive: true, force: true }));

  const writeProc = (pid, ppid, cmdline, vmRssKiB, pssKiB) => {
    const dir = path.join(procRoot, String(pid));
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'stat'), `${pid} (chrome) S ${ppid} ${pid} ${pid} 0 -1\n`);
    fs.writeFileSync(path.join(dir, 'cmdline'), cmdline);
    if (vmRssKiB !== null) {
      fs.writeFileSync(path.join(dir, 'status'), `Name:\tchrome\nVmRSS:\t${vmRssKiB} kB\nRssFile:\t1024 kB\n`);
      fs.writeFileSync(
        path.join(dir, 'smaps_rollup'),
        `Rss: ${vmRssKiB} kB\nPss: ${pssKiB} kB\nPrivate_Dirty: ${pssKiB} kB\nAnonymous: ${pssKiB} kB\nShared_Clean: 0 kB\n`,
      );
    }
  };
  let workerCount = 2;
  const makeCdp = (ctxId) => ({
    async send(method) {
      assert.equal(method, 'Target.getTargets');
      return {
        targetInfos: Array.from({ length: workerCount }, (_, idx) => ({
          type: 'worker',
          browserContextId: ctxId,
          url: `http://127.0.0.1:8787/static/pthread-worker-${idx}.js`,
          title: '',
        })),
      };
    },
  });

  // Synthetic Node parent (pid=600) spawning ONE persistent Chromium root (pid=700) + unrelated host browser (pid=999).
  const prof = '/work/.tmp-e2e-profile-single';
  writeProc(600, 1, 'node\0tools/perf-gate/run.mjs\0', null, null);
  writeProc(999, 1, 'chrome\0--remote-debugging-pipe\0--user-data-dir=/unrelated\0', 4096000, 4096000);
  writeProc(700, 600, `chrome\0--remote-debugging-pipe\0--user-data-dir=${prof}\0`, 102400, 51200);
  writeProc(701, 700, 'chrome\0--type=renderer\0', 1024000, 921600);

  // Supports default persistent context (undefined browserContextId) as well as string context IDs
  const sampler = startMemorySampler(makeCdp(undefined), { procRoot, parentPid: 600, profileDir: prof, intervalMs: 0 });
  sampler.setPhase('p1-boot');
  sampler.setContext(undefined); // 1100 MiB, 2 workers
  await new Promise((r) => setImmediate(r));

  // Peak during p2-ui in the same single browser tree: 2500 MiB total, 4 workers
  sampler.setPhase('p2-ui');
  workerCount = 4;
  writeProc(701, 700, 'chrome\0--type=renderer\0', 2457600, 2048000);
  sampler.sampleNow();
  await new Promise((r) => setImmediate(r));

  // Drop during p3-audio in the same single browser tree: 1500 MiB total (must NOT overwrite peakBreakdown!)
  sampler.setPhase('p3-audio');
  writeProc(701, 700, 'chrome\0--type=renderer\0', 1433600, 1228800);
  sampler.sampleNow();

  const peak = await sampler.stop();
  assert.equal(peak.rssMb, 2500);
  assert.equal(peak.osWorkerCount, 4, 'tracks peak pthread workers across persistent context including default undefined browserContextId');
  assert.equal(peak.rssBreakdown.rootPid, 700);
  assert.equal(peak.rssBreakdown.phase, 'p2-ui');
  assert.equal(peak.rssBreakdown.rssMb, 2500);
  assert.equal(peak.rssBreakdown.byType.renderer.rssMb, 2400);
  assert.deepEqual(peak.phasePeakRssMb, { 'p1-boot': 1100, 'p2-ui': 2500, 'p3-audio': 1500 });

  // Retries rootPid resolution on next sample if Chromium root is not yet visible at startMemorySampler()
  const delayedProf = '/work/.tmp-e2e-profile-delayed';
  const delayedSampler = startMemorySampler(null, { procRoot, parentPid: 600, profileDir: delayedProf, intervalMs: 0 });
  delayedSampler.setPhase('p1-boot');
  writeProc(950, 600, `chrome\0--remote-debugging-pipe\0--user-data-dir=${delayedProf}\0`, 204800, 102400);
  delayedSampler.sampleNow();
  const delayedPeak = await delayedSampler.stop();
  assert.equal(delayedPeak.rssMb, 200);
  assert.equal(delayedPeak.rssBreakdown.rootPid, 950);

  // Non-Linux / missing /proc sampler never throws and preserves fail-closed rssMb=null
  const missingSampler = startMemorySampler(null, {
    procRoot: path.join(procRoot, 'missing'),
    parentPid: 600,
    profileDir: prof,
    intervalMs: 0,
  });
  const missingPeak = await missingSampler.stop();
  assert.equal(missingPeak.rssMb, null);
  assert.equal(missingPeak.rssBreakdown, null);

  // Confirm eval.mjs ignores extra diagnostic fields and keeps rssMb gating 100% unchanged
  const withDiag = { ...healthyMeasured(true), diagnostics: { rssBreakdown: peak.rssBreakdown } };
  withDiag.p1.rssMb = peak.rssMb;
  assert.equal(evaluatePerfReport(withDiag, baseline, { softwareRenderer: true, cpuScale: 1.0 }).pass, true);

  const overrunWithDiag = { ...healthyMeasured(true), diagnostics: { rssBreakdown: peak.rssBreakdown } };
  overrunWithDiag.p1.rssMb = 3_300;
  const overrunRes = evaluatePerfReport(overrunWithDiag, baseline, { softwareRenderer: true, cpuScale: 1.0 });
  assert.equal(overrunRes.pass, false);
  assert.ok(overrunRes.failures.some((f) => f.group === 'p1' && f.name === 'rssMb'));

  const missingWithDiag = { ...healthyMeasured(true), diagnostics: { rssBreakdown: missingPeak.rssBreakdown } };
  missingWithDiag.p1.rssMb = missingPeak.rssMb;
  const missingRes = evaluatePerfReport(missingWithDiag, baseline, { softwareRenderer: true, cpuScale: 1.0 });
  assert.equal(missingRes.pass, false);
  assert.ok(missingRes.failures.some((f) => f.group === 'p1' && f.name === 'rssMb' && /missing\/NaN/.test(f.reason)));
});

test('perf-gate (#3135): matchesProfileRoot and findProfileRootPid strictly resolve persistent context rootPid from /proc', (t) => {
  const dir = '/runner/work/.tmp-e2e-profile-abc123';
  const spaceDir = '/runner/my work/.tmp-e2e-profile-xyz';

  // Positive cases: NUL-delimited /proc/<pid>/cmdline (standard, space-in-path, separate --user-data-dir arg)
  assert.equal(matchesProfileRoot(`/usr/bin/chrome\0--headless\0--user-data-dir=${dir}\0--remote-debugging-pipe\0`, dir), true);
  assert.equal(matchesProfileRoot(`/usr/bin/chrome\0--headless\0--user-data-dir=${spaceDir}\0--remote-debugging-pipe\0`, spaceDir), true);
  assert.equal(matchesProfileRoot(`/usr/bin/chrome\0--headless\0--user-data-dir\0${dir}\0--remote-debugging-pipe\0`, dir), true);

  // Negative cases: sibling prefix, child --type=*, missing pipe, wrong profile, empty profile
  assert.equal(matchesProfileRoot(`/usr/bin/chrome\0--user-data-dir=${dir}999\0--remote-debugging-pipe\0`, dir), false);
  assert.equal(matchesProfileRoot(`/usr/bin/chrome\0--type=renderer\0--user-data-dir=${dir}\0--remote-debugging-pipe\0`, dir), false);
  assert.equal(matchesProfileRoot(`/usr/bin/chrome\0--type=gpu-process\0--user-data-dir=${dir}\0--remote-debugging-pipe\0`, dir), false);
  assert.equal(matchesProfileRoot(`/usr/bin/chrome\0--user-data-dir=${dir}\0`, dir), false);
  assert.equal(matchesProfileRoot(`/usr/bin/chrome\0--user-data-dir=/other/prof\0--remote-debugging-pipe\0`, dir), false);
  assert.equal(matchesProfileRoot(`/usr/bin/chrome\0--user-data-dir=${dir}\0--remote-debugging-pipe\0`, ''), false);
  assert.equal(matchesProfileRoot('', dir), false);

  // End-to-end /proc tree lookup ignores unrelated host browser and sibling profile
  const procRoot = fs.mkdtempSync(path.join(repo, '.tmp-perf-rootpid-'));
  t.after(() => fs.rmSync(procRoot, { recursive: true, force: true }));
  const writeProc = (pid, ppid, cmdline) => {
    const d = path.join(procRoot, String(pid));
    fs.mkdirSync(d, { recursive: true });
    fs.writeFileSync(path.join(d, 'stat'), `${pid} (chrome) S ${ppid} ${pid} ${pid} 0 -1\n`);
    fs.writeFileSync(path.join(d, 'cmdline'), cmdline);
  };
  writeProc(100, 1, 'node\0tools/perf-gate/run.mjs\0');
  writeProc(101, 100, `chrome\0--remote-debugging-pipe\0--user-data-dir=${dir}999\0`);
  writeProc(102, 100, `chrome\0--type=renderer\0--remote-debugging-pipe\0--user-data-dir=${dir}\0`);
  writeProc(103, 100, `chrome\0--remote-debugging-pipe\0--user-data-dir=${dir}\0`);
  writeProc(200, 1, `chrome\0--remote-debugging-pipe\0--user-data-dir=${dir}\0`);

  assert.equal(findProfileRootPid(dir, procRoot, 100), 103);
  assert.equal(findProfileRootPid('/nonexistent', procRoot, 100), null);
  assert.equal(findProfileRootPid('', procRoot, 100), null);
});

test('perf-gate (#3135): clearOriginState clears disk OPFS/cache/cookies, retries on closing handle, and fails closed if >1 MiB remains', async () => {
  const calls = [];
  let quotaResponses = [
    { usage: 50_000_000, usageBreakdown: [{ storageType: 'file_systems', usage: 50_000_000 }] },
    { usage: 0, usageBreakdown: [{ storageType: 'file_systems', usage: 0 }] },
  ];
  const cdp = {
    async send(method, params) {
      calls.push({ method, params });
      if (method === 'Storage.getUsageAndQuota') return quotaResponses.shift() ?? { usage: 0, usageBreakdown: [] };
      return {};
    },
  };

  const res = await clearOriginState(cdp, 'http://127.0.0.1:4173', { maxRetries: 3, retryDelayMs: 1 });
  assert.deepEqual(res, { cleared: true, fileSystemsBytes: 0, attempts: 2 });
  assert.equal(calls.filter((c) => c.method === 'Storage.clearDataForOrigin' && c.params.storageTypes === 'all').length, 2);
  assert.equal(calls.filter((c) => c.method === 'Network.clearBrowserCache').length, 2);
  assert.equal(calls.filter((c) => c.method === 'Network.clearBrowserCookies').length, 2);

  // Fails closed if >1 MiB OPFS survives after all retries (prevents warm-OPFS boot masquerading as cold boot)
  quotaResponses = [
    { usage: 10_000_000, usageBreakdown: [{ storageType: 'file_systems', usage: 10_000_000 }] },
    { usage: 10_000_000, usageBreakdown: [{ storageType: 'file_systems', usage: 10_000_000 }] },
  ];
  await assert.rejects(
    () => clearOriginState(cdp, 'http://127.0.0.1:4173', { maxRetries: 2, retryDelayMs: 1 }),
    /OPFS not cleared.*10000000 B/,
  );
});

test('perf-gate (#3135): single disk-backed launchPerfBrowser + withPerfPage isolates tabs via clearOriginState and cleans profileDir on exit and error', async (t) => {
  const sandbox = fs.mkdtempSync(path.join(repo, '.tmp-perf-disk-profile-'));
  t.after(() => fs.rmSync(sandbox, { recursive: true, force: true }));

  const launches = [];
  const cdpCalls = [];
  const headerUpdates = [];
  let openedTabs = 0;
  let closedTabs = 0;
  let broughtToFront = 0;
  let controlClosed = false;
  let cdpDetached = 0;
  let failNextLaunch = null;
  let failGrant = null;
  let failClose = null;

  const mockChromium = {
    async launchPersistentContext(profileDir, options) {
      launches.push({ profileDir, options });
      if (failNextLaunch) {
        const err = failNextLaunch;
        failNextLaunch = null;
        throw err;
      }
      const emitter = new EventEmitter();
      const makePage = (isControl) => ({
        isControl,
        async bringToFront() {
          broughtToFront++;
        },
        async close() {
          if (isControl) controlClosed = true;
          else closedTabs++;
        },
      });
      const controlPage = makePage(true);
      const context = Object.assign(emitter, {
        pages: () => [controlPage],
        browser: () => null,
        async newPage() {
          openedTabs++;
          return makePage(false);
        },
        async setExtraHTTPHeaders(headers) {
          headerUpdates.push(headers);
        },
        async newCDPSession(pg) {
          return {
            async send(method, params) {
              cdpCalls.push({ isControl: pg.isControl, method, params });
              if (method === 'Target.getTargetInfo') return { targetInfo: { browserContextId: 'ctx-disk-1' } };
              if (failGrant && method === 'Browser.setPermission') throw failGrant;
              if (method === 'Storage.getUsageAndQuota') return { usage: 0, usageBreakdown: [] };
              return {};
            },
            async detach() {
              cdpDetached++;
            },
          };
        },
        async close() {
          emitter.emit('close');
          if (failClose) throw failClose;
        },
      });
      // Simulate disk-backed OPFS writes inside the throwaway profile directory.
      fs.mkdirSync(path.join(profileDir, 'Default', 'File System'), { recursive: true });
      fs.writeFileSync(path.join(profileDir, 'Default', 'File System', 'lazy.bin'), 'disk-opfs');
      return context;
    },
    launch() {
      throw new Error('incognito chromium.launch() must never be called by perf-gate');
    },
  };

  // 1. Single persistent browser across 2 phases (normal + error): exact options, OPFS cleared before/after each tab, controlPage never closed, profileDir deleted on close()
  const browser = await launchPerfBrowser('raf', 43210, {
    cssWidth: 1920,
    cssHeight: 1080,
    dpr: 1,
    origin: 'http://127.0.0.1:4173',
    token: 'tok-init',
    chromium: mockChromium,
    repoDir: sandbox,
  });
  assert.equal(launches.length, 1);
  assert.equal(path.dirname(browser.profileDir), sandbox);
  assert.equal(fs.existsSync(browser.profileDir), true);
  assert.deepEqual(launches[0].options.args, browserArgs('raf', 43210));
  assert.equal(launches[0].options.headless, true);
  assert.deepEqual(launches[0].options.viewport, { width: 1920, height: 1080 });
  assert.deepEqual(launches[0].options.screen, { width: 1920, height: 1080 });
  assert.equal(launches[0].options.deviceScaleFactor, 1);
  assert.deepEqual(launches[0].options.extraHTTPHeaders, { 'Cf-Access-Jwt-Assertion': 'tok-init' });

  const phaseRes = await withPerfPage(browser, { origin: 'http://127.0.0.1:4173', token: 'tok-p1' }, async (pg) => {
    assert.equal(pg.browserContextId, 'ctx-disk-1');
    assert.equal(pg.browserCdp, browser.browserCdp);
    return 'p1-ok';
  });
  assert.equal(phaseRes, 'p1-ok');

  await assert.rejects(
    () =>
      withPerfPage(browser, { origin: 'http://127.0.0.1:4173', token: 'tok-p2' }, async () => {
        throw new Error('simulated P2 failure');
      }),
    /simulated P2 failure/,
  );

  // Only ONE Chromium browser launched for both phases; both phase tabs opened/closed cleanly; controlPage & browserCdp untouched
  assert.equal(launches.length, 1);
  assert.equal(openedTabs, 2);
  assert.equal(closedTabs, 2);
  assert.equal(broughtToFront, 2);
  assert.equal(controlClosed, false);
  assert.equal(cdpDetached, 0);
  assert.deepEqual(headerUpdates, [
    { 'Cf-Access-Jwt-Assertion': 'tok-p1' },
    { 'Cf-Access-Jwt-Assertion': 'tok-p2' },
  ]);
  assert.equal(cdpCalls.filter((c) => c.isControl && c.method === 'Storage.clearDataForOrigin').length, 4, 'clears disk OPFS before and after each phase');
  assert.equal(cdpCalls.filter((c) => c.isControl && c.method === 'Network.clearBrowserCache').length, 4);
  assert.equal(cdpCalls.filter((c) => c.isControl && c.method === 'Browser.setPermission').length, 3);
  assert.equal(fs.existsSync(browser.profileDir), true, 'shared profileDir stays live while browser is open');

  await browser.close();
  assert.equal(fs.existsSync(browser.profileDir), false, 'profileDir must be deleted when browser closes');
  await browser.close(); // idempotent

  // 2. Launch failure cleans up profileDir
  failNextLaunch = new Error('persistent launch failed');
  await assert.rejects(
    () => launchPerfBrowser('raf', 43210, { origin: 'http://127.0.0.1:4173', chromium: mockChromium, repoDir: sandbox }),
    /persistent launch failed/,
  );
  assert.equal(fs.existsSync(launches[1].profileDir), false);

  // 3. Setup failure (grantPersistentStorage throws) closes context AND deletes profileDir
  failGrant = new Error('permission denied');
  await assert.rejects(
    () => launchPerfBrowser('raf', 43210, { origin: 'http://127.0.0.1:4173', chromium: mockChromium, repoDir: sandbox }),
    /permission denied/,
  );
  failGrant = null;
  assert.equal(fs.existsSync(launches[2].profileDir), false);

  // 4. context.close() error + transient EBUSY on 'close' event still retries and deletes profileDir in finally
  let rmAttempts = 0;
  failClose = new Error('target already closed');
  const b4 = await launchPerfBrowser('raf', 43210, {
    origin: 'http://127.0.0.1:4173',
    chromium: mockChromium,
    repoDir: sandbox,
    rmDir: (dir) => {
      rmAttempts++;
      if (rmAttempts === 1) throw new Error('EBUSY');
      fs.rmSync(dir, { recursive: true, force: true });
    },
  });
  await assert.rejects(() => b4.close(), /target already closed/);
  failClose = null;
  assert.equal(rmAttempts, 2);
  assert.equal(fs.existsSync(b4.profileDir), false);
  assert.deepEqual(fs.readdirSync(sandbox), [], 'zero leftover profile directories remain in sandbox');
});

test('perf-gate (#3135): zero incognito browser.newContext() or chromium.launch() regressions in tools/perf-gate/run.mjs', () => {
  const src = fs.readFileSync(path.join(repo, 'tools', 'perf-gate', 'run.mjs'), 'utf8');
  assert.equal(/\.newContext\s*\(/.test(src), false, 'tools/perf-gate/run.mjs must never call incognito browser.newContext()');
  assert.equal(/\bchromium\.launch\s*\(/.test(src), false, 'tools/perf-gate/run.mjs must never call incognito chromium.launch()');
  assert.equal(/\.newBrowserCDPSession\s*\(/.test(src), false, 'tools/perf-gate/run.mjs must use persistent context CDP session');
  assert.equal(/(?:browserCdp|cdp)\.detach\s*\(/.test(src), false, 'tools/perf-gate/run.mjs must never detach persistent CDP session');
  assert.match(src, /chromium\.launchPersistentContext\s*\(/);
  assert.match(src, /Storage\.clearDataForOrigin/);
  assert.match(src, /startMemorySampler\s*\(\s*browser\.browserCdp\b/);
});
