// spec/perf-gate.test.mjs — Unit tests for the L-105 Always-On Performance Regression Gate.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { calibrateCpu, deltaInterpStats, evaluatePerfReport, formatSummaryMarkdown } from '../tools/perf-gate/eval.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, '..');
const baseline = JSON.parse(fs.readFileSync(path.join(repo, 'tools', 'perf-gate', 'baseline.json'), 'utf8'));

const healthyMeasured = (sw = false) => ({
  p1: {
    wasmBrBytes: 16_500_000,
    seedBrBytes: 28_500_000,
    bootTransferBrBytes: 60_800_000,
    aotCoveragePct: 95.0,
    firstPixelMs: 3200,
    engineIdleMs: 7400,
    startStalls: 0,
    bootInterpInsns: 1200,
  },
  p2: {
    playlistPresentFps: sw ? 8 : 55,
    playlistUniqueVisualFps: sw ? 6 : 48,
    playlistFrameCpuMs: sw ? 90 : 6,
    playlistLatencyP95Ms: sw ? 150 : 22,
    playlistTailMotionMs: 40,
    playlistEdgeDiffShare: 0.005,
    playlistExposedBlank: 0,
    playlistUploadsPerPresent: 4,
    playlistUploadBytesPerPresent: 500_000,
    playlistGlCallsPerPresent: 36,
    playlistInterpInsns: 0,
    pianoRollPresentFps: sw ? 8 : 52,
    pianoRollUniqueVisualFps: sw ? 6 : 45,
    pianoRollFrameCpuMs: sw ? 105 : 7,
    pianoRollTailMotionMs: 40,
    pianoRollEdgeDiffShare: 0.005,
    pianoRollUploadsPerPresent: 5,
    pianoRollUploadBytesPerPresent: 800_000,
    pianoRollGlCallsPerPresent: 42,
    pianoRollInterpInsns: 0,
    ledFadeOutMs: sw ? 680 : 480,
    ledFadeInMs: sw ? 680 : 490,
    ledInterpInsns: 0,
    menuLatencyMedianMs: sw ? 60 : 12,
    menuInterpInsns: 150,
  },
  p3: {
    underrunQuanta: 0,
    gapFrames: 0,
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
});

test('perf-gate: catches P1 boot/size, P2 drag/LED, P3 audio underrun/ASIO, and fe-interp regressions', () => {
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
  noisy.p2.ledFadeOutMs = 950; // > 800 * 1.35 * 0.85 but <= 800 * 1.35 * 1.3 and <= 1100 absMax
  const passOnSlowVm = evaluatePerfReport(noisy, baseline, { softwareRenderer: true, cpuScale: 1.3 });
  assert.equal(passOnSlowVm.pass, true);

  // Even on a slow VM (cpuScale=1.8), deterministic underrunQuanta > 0 and fe-interp budget still FAIL
  noisy.p3.underrunQuanta = 1;
  noisy.p2.pianoRollInterpInsns = 100_000;
  const failDet = evaluatePerfReport(noisy, baseline, { softwareRenderer: true, cpuScale: 1.8 });
  assert.equal(failDet.pass, false);
  assert.ok(failDet.failures.some((f) => f.name === 'underrunQuanta'));
  assert.ok(failDet.failures.some((f) => f.name === 'pianoRollInterpInsns'));
});
