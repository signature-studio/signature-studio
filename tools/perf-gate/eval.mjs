// tools/perf-gate/eval.mjs — Pure evaluation, CPU calibration & Markdown formatting for the L-105 Perf Gate.
// Zero external dependencies so Tier-0 unit tests run without Playwright installed.

export function clamp(v, lo, hi) {
  return Math.min(hi, Math.max(lo, v));
}

export function round2(v) {
  return typeof v === 'number' && Number.isFinite(v) ? Math.round(v * 100) / 100 : null;
}

export function percentile(values, p) {
  const arr = values.filter((v) => typeof v === 'number' && Number.isFinite(v)).sort((a, b) => a - b);
  if (arr.length === 0) return null;
  const idx = Math.min(arr.length - 1, Math.max(0, Math.ceil((p / 100) * arr.length) - 1));
  return arr[idx];
}

export function median(values) {
  const arr = values.filter((v) => typeof v === 'number' && Number.isFinite(v)).sort((a, b) => a - b);
  if (arr.length === 0) return null;
  const m = Math.floor(arr.length / 2);
  return arr.length % 2 === 1 ? arr[m] : (arr[m - 1] + arr[m]) / 2;
}

/** Returns v when it is a finite number, otherwise null (never coerces missing metrics to 0). */
export function finiteNum(v) {
  return typeof v === 'number' && Number.isFinite(v) ? v : null;
}

/** Strict median: returns null if the array is empty or contains any non-finite/missing sample. */
export function strictMedian(values) {
  if (!Array.isArray(values) || values.length === 0) return null;
  if (values.some((v) => typeof v !== 'number' || !Number.isFinite(v))) return null;
  return median(values);
}

/** Monotonic counter delta: returns null whenever either endpoint is missing, non-finite, or decreased mid-window (counter reset). */
export function counterDelta(before, after) {
  const b = finiteNum(before);
  const a = finiteNum(after);
  if (b === null || a === null || a < b) return null;
  return a - b;
}

/** Browser evaluation expression for reading window.__app telemetry; emits null (never silent 0 or substituted counters) on missing fields. */
export const READ_TELEMETRY = `(async () => {
  const a = window.__app;
  if (!a) return null;
  const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null);
  const ds = a.deskStats && typeof a.deskStats === 'object' ? a.deskStats : null;
  const presents = num(a.canvasPresentedFrames) ?? num(ds?.presents);
  const interp = typeof a.interpStats === 'function' ? await Promise.resolve(a.interpStats()).catch(() => null) : null;
  const audio = a.audio && typeof a.audio.detail === 'function' ? a.audio.detail() : null;
  const lat = (a.latency && Array.isArray(a.latency.records)) ? a.latency.records.map((r) => {
    let at = -1;
    for (const f of Object.values(r.answers || {})) if (at < 0 || f.at < at) at = f.at;
    return [r.seq, r.tEvent ?? r.tPage, r.dropped !== null, at];
  }) : null;
  return {
    state: a.state ?? null,
    timeline: a.timeline ?? {},
    presents,
    engineMemoryBytes: num(a.engineMemoryBytes),
    desk: ds ? {
      presents,
      composeMs: num(ds.composeMs),
      putMs: num(ds.putMs),
      drawMs: num(ds.drawMs),
      draws: num(ds.draws),
      uploads: num(ds.uploads),
      uploadBytes: num(ds.uploadBytes),
      glCalls: num(ds.glCalls),
      whole: num(ds.whole),
    } : null,
    interp,
    audio,
    latency: lat,
  };
})()`;

/**
 * Screenshot-gated visual stall detector for drag windows: gates real presentFps on observed PNG hash diversity.
 * Screenshot sampling runs every 3 drag steps (not an independent 120 Hz sampler), so distinct hashes verify
 * the canvas actually moved rather than re-presenting a frozen frame:
 * - Missing telemetry (no presents or zero screenshots captured) -> null (fails closed).
 * - Frozen frame or single captured screenshot (< 2 distinct hashes) -> 0 (fails FPS floors).
 * - Multiple distinct hashes -> presentFps scaled by observed distinct-transition fraction
 *   (unique - 1) / (denom - 1), where denom = min(samples, max(2, dPresents)) when dPresents is known
 *   so oversampling a slow software runner (samples > dPresents) never penalizes 100%-distinct presents.
 */
export function computeUniqueVisualFps({ presentFps, uniqueHashes, totalSamples, activeSecs, dPresents = null } = {}) {
  const fps = finiteNum(presentFps);
  const secs = finiteNum(activeSecs);
  const samples = finiteNum(totalSamples);
  const unique = finiteNum(uniqueHashes);
  if (fps === null || fps < 0 || secs === null || secs <= 0 || samples === null || samples <= 0 || unique === null || unique < 0) {
    return null;
  }
  if (unique < 2 || samples < 2) return 0;
  const presents = finiteNum(dPresents);
  const denom = presents !== null ? Math.min(samples, Math.max(2, Math.floor(presents))) : samples;
  const clamped = Math.min(unique, denom);
  const distinctFraction = denom > 1 ? (clamped - 1) / (denom - 1) : 0;
  return round2(fps * distinctFraction);
}

/** Issue #1376 / tools/smoke/welcome-flow.mjs exact parity (START_LIMIT_MS = 40000, START_TRIES = 4): counts non-final stalled starts. */
export const BOOT_STALL_LIMIT_MS = 40_000;
export const BOOT_START_TRIES = 4;
export const BOOT_FINAL_LIMIT_MS = 120_000;

/**
 * Runs up to maxTries cold-boot attempts matching tools/smoke/welcome-flow.mjs (lines 40-41, 238-249):
 * non-final attempts that do not reach engine-idle within stallLimitMs (without error/exited) increment stalledAttempts and reload.
 */
export async function runBootAttempts({
  attemptFn,
  maxTries = BOOT_START_TRIES,
  stallLimitMs = BOOT_STALL_LIMIT_MS,
  finalLimitMs = BOOT_FINAL_LIMIT_MS,
  onStall = null,
} = {}) {
  let tel = null;
  let elapsedMs = 0;
  let stalledAttempts = 0;
  for (let attempt = 1; attempt <= maxTries; attempt++) {
    const limitMs = attempt < maxTries ? stallLimitMs : finalLimitMs;
    const res = await attemptFn({ attempt, maxTries, limitMs });
    tel = res?.tel ?? null;
    elapsedMs = finiteNum(res?.elapsedMs) ?? 0;
    if (tel && tel.state === 'engine-idle') break;
    if (tel && (tel.state === 'error' || tel.state === 'exited')) break;
    if (attempt < maxTries) {
      stalledAttempts++;
      if (typeof onStall === 'function') onStall({ attempt, maxTries, limitMs, elapsedMs, tel });
    }
  }
  return { tel, elapsedMs, stalledAttempts };
}

/**
 * Classifies one completed P1 cold-boot probe run from telemetry and observed non-final stall retries
 * (exact welcome-flow.mjs semantics: startStalls === stalledAttempts, never fabricated as 0 when telemetry is absent).
 */
export function classifyBootAttempt({ tel, stalledAttempts } = {}) {
  const firstPixelMs = finiteNum(tel?.timeline?.first_pixel);
  const engineIdleMs = finiteNum(tel?.timeline?.idle);
  const interpInsns = finiteNum(tel?.interp?.insns);
  const engineMemoryBytes = finiteNum(tel?.engineMemoryBytes);
  const retries = finiteNum(stalledAttempts);
  const idleReached = tel?.state === 'engine-idle' && engineIdleMs !== null && retries !== null && retries >= 0;
  return {
    firstPixelMs,
    engineIdleMs,
    startStalls: idleReached ? retries : null,
    interpInsns,
    engineMemoryBytes,
  };
}

/** Extracts build-stats P1 metrics without fabricating default percentages or zero byte sizes on missing data. */
export function extractBuildStatsMetrics(bs, manifestSizes = null) {
  const wasmBrBytes = finiteNum(bs?.wasmBrBytes) ?? finiteNum(manifestSizes?.wasmBrBytes);
  const seedBrBytes = finiteNum(bs?.seedBrBytes) ?? finiteNum(manifestSizes?.seedBrBytes);
  const dllBrBytes = finiteNum(manifestSizes?.dllBrBytes);
  const fallbackTotal =
    wasmBrBytes !== null && seedBrBytes !== null && dllBrBytes !== null ? wasmBrBytes + seedBrBytes + dllBrBytes : null;
  return {
    aotFunctions: finiteNum(bs?.aotFunctions),
    totalFunctions: finiteNum(bs?.totalFunctions),
    aotCoveragePct: finiteNum(bs?.aotCoveragePct),
    wasmRawBytes: finiteNum(bs?.wasmRawBytes),
    wasmBrBytes,
    seedBrBytes,
    bootTransferBrBytes: finiteNum(bs?.bootTransferBrBytes) ?? fallbackTotal,
  };
}

/** Aggregates cold-boot probe runs strictly: any missing metric across runs emits null (never silent 0). */
export function extractBootMetrics(samples) {
  if (!Array.isArray(samples) || samples.length === 0) {
    return {
      firstPixelMs: null,
      engineIdleMs: null,
      startStalls: null,
      bootInterpInsns: null,
      engineMemoryBytes: null,
    };
  }
  const stalls = samples.map((s) => finiteNum(s?.startStalls));
  const startStalls = stalls.every((v) => v !== null && v >= 0) ? Math.max(...stalls) : null;
  return {
    firstPixelMs: strictMedian(samples.map((s) => s?.firstPixelMs)),
    engineIdleMs: strictMedian(samples.map((s) => s?.engineIdleMs)),
    startStalls,
    bootInterpInsns: strictMedian(samples.map((s) => s?.interpInsns)),
    engineMemoryBytes: strictMedian(samples.map((s) => s?.engineMemoryBytes)),
  };
}

/** Extracts P2 drag metrics from before/after telemetry snapshots; missing counters or latency records emit null. */
export function extractDragMetrics({
  tel0,
  tel1,
  seenSeqs = new Set(),
  activeSecs,
  uniqueHashes,
  totalSamples,
  tailMotionMs = null,
  topDiffShare,
  leftDiffShare,
  exposedTopBlank,
  exposedLeftBlank,
} = {}) {
  const secs = finiteNum(activeSecs);
  const validSecs = secs !== null && secs > 0 ? secs : null;
  const dPresents = counterDelta(tel0?.presents, tel1?.presents);
  const presentFps = dPresents !== null && validSecs !== null ? dPresents / validSecs : null;
  const uniqueVisualFps = computeUniqueVisualFps({ presentFps, uniqueHashes, totalSamples, activeSecs: validSecs, dPresents });

  const dCompose = counterDelta(tel0?.desk?.composeMs, tel1?.desk?.composeMs);
  const dPut = counterDelta(tel0?.desk?.putMs, tel1?.desk?.putMs);
  const dDraw = counterDelta(tel0?.desk?.drawMs, tel1?.desk?.drawMs);
  const dCpuMs = dCompose !== null && dPut !== null && dDraw !== null ? dCompose + dPut + dDraw : null;
  const frameCpuMs = dCpuMs !== null && dPresents !== null && dPresents > 0 ? dCpuMs / dPresents : null;

  const dUploads = counterDelta(tel0?.desk?.uploads, tel1?.desk?.uploads);
  const dUploadBytes = counterDelta(tel0?.desk?.uploadBytes, tel1?.desk?.uploadBytes);
  const dGlCalls = counterDelta(tel0?.desk?.glCalls, tel1?.desk?.glCalls);
  const uploadsPerPresent = dUploads !== null && dPresents !== null && dPresents > 0 ? dUploads / dPresents : null;
  const uploadBytesPerPresent = dUploadBytes !== null && dPresents !== null && dPresents > 0 ? Math.round(dUploadBytes / dPresents) : null;
  const glCallsPerPresent = dGlCalls !== null && dPresents !== null && dPresents > 0 ? dGlCalls / dPresents : null;

  const dragLats =
    Array.isArray(tel0?.latency) && Array.isArray(tel1?.latency)
      ? tel1.latency
          .filter((r) => Array.isArray(r) && !seenSeqs.has(r[0]) && !r[2] && r[3] >= 0 && r[3] >= r[1])
          .map((r) => r[3] - r[1])
      : [];
  const latencyP95Ms = dragLats.length > 0 ? percentile(dragLats, 95) : null;

  const topShare = finiteNum(topDiffShare);
  const leftShare = finiteNum(leftDiffShare);
  const topBlank = finiteNum(exposedTopBlank);
  const leftBlank = finiteNum(exposedLeftBlank);
  const interpDelta = deltaInterpStats(tel0?.interp, tel1?.interp);

  return {
    presentFps: round2(presentFps),
    uniqueVisualFps,
    frameCpuMs: round2(frameCpuMs),
    latencyP95Ms: round2(latencyP95Ms),
    tailMotionMs: finiteNum(tailMotionMs),
    edgeDiffShare: topShare !== null && leftShare !== null ? Math.max(topShare, leftShare) : null,
    exposedBlank: topBlank !== null && leftBlank !== null ? Math.max(topBlank, leftBlank) : null,
    uploadsPerPresent: round2(uploadsPerPresent),
    uploadBytesPerPresent,
    glCallsPerPresent: round2(glCallsPerPresent),
    interpInsns: interpDelta.available ? interpDelta.insns : null,
    topInterp: interpDelta.top,
  };
}

/** Extracts P3 audio metrics from before/after telemetry snapshots; missing counters or idle telemetry emit null. */
export function extractAudioMetrics({ tel0, tel1, busy } = {}) {
  const a0 = tel0?.audio && typeof tel0.audio === 'object' ? tel0.audio : null;
  const a1 = tel1?.audio && typeof tel1.audio === 'object' ? tel1.audio : null;
  const delta = (k) => counterDelta(a0?.[k], a1?.[k]);
  const interpDelta = deltaInterpStats(tel0?.interp, tel1?.interp);
  const busyPct = finiteNum(busy?.pct);
  const busyHasIdles = busy?.idles === undefined || (typeof busy.idles === 'number' && Number.isFinite(busy.idles) && busy.idles > 0);

  return {
    p3: {
      underrunQuanta: delta('underrunQuanta'),
      gapFrames: delta('engineGapFrames'),
      engineSkippedFrames: delta('engineSkippedFrames'),
      engineLateWriteLost: delta('engineLateWriteLost'),
      nonSilentQuanta: delta('nonSilentQuanta'),
      asioCpuPctAvg: finiteNum(a1?.asioCpuPctAvg),
      asioCpuPctP95: finiteNum(a1?.asioCpuPctP95),
      asioOver100: delta('asioOver100'),
      uiBusyPct: busyPct !== null && busyHasIdles ? busyPct : null,
      audioInterpInsns: interpDelta.available ? interpDelta.insns : null,
    },
    topInterp: interpDelta.top,
  };
}

/**
 * Deterministic ~50ms JS integer+float micro-calibration kernel.
 * Returns runner cpuScale = clamp(calibMs / refMs, minScale, maxScale) so noisy-neighbor
 * GitHub-Hosted VMs do not cause spurious flakes while real regressions still fail.
 */
export function calibrateCpu(cfg = { refMs: 50, minScale: 0.85, maxScale: 1.8 }, iters = 3_500_000) {
  const t0 = performance.now();
  let acc = 0x12345678 | 0;
  let flt = 1.0001;
  for (let i = 1; i <= iters; i++) {
    acc = (Math.imul(acc ^ i, 2654435761) + (acc >>> 13)) | 0;
    if ((i & 7) === 0) flt = (flt * 1.0000013 + (acc & 255) * 1e-6) % 1024;
  }
  const calibMs = Math.max(1, performance.now() - t0);
  const refMs = cfg.refMs > 0 ? cfg.refMs : 50;
  const cpuScale = clamp(calibMs / refMs, cfg.minScale ?? 0.85, cfg.maxScale ?? 1.8);
  return { calibMs: round2(calibMs), cpuScale: round2(cpuScale), checksum: (acc ^ Math.floor(flt)) >>> 0 };
}

/** Computes delta between two window.__app.interpStats() snapshots; fails closed (available=false) if either snapshot is missing or counters decreased (reset). */
export function deltaInterpStats(before, after) {
  const dInsns = counterDelta(before?.insns, after?.insns);
  if (dInsns === null) {
    return { available: false, calls: null, insns: null, top: [] };
  }
  const bCalls = finiteNum(before?.calls);
  const aCalls = finiteNum(after?.calls);
  if (bCalls !== null && aCalls !== null && aCalls < bCalls) {
    return { available: false, calls: null, insns: null, top: [] };
  }
  const beforeMap = new Map();
  for (const row of before?.top ?? []) {
    if (row && row.va != null) beforeMap.set(String(row.va), row);
  }
  const top = [];
  for (const row of after.top ?? []) {
    if (!row || row.va == null) continue;
    const prev = beforeMap.get(String(row.va));
    const dCalls = Math.max(0, (row.calls ?? 0) - (prev?.calls ?? 0));
    const rowInsns = Math.max(0, (row.insns ?? 0) - (prev?.insns ?? 0));
    if (rowInsns > 0 || dCalls > 0) top.push({ va: String(row.va), calls: dCalls, insns: rowInsns });
  }
  top.sort((a, b) => b.insns - a.insns || b.calls - a.calls);
  return {
    available: true,
    calls: bCalls !== null && aCalls !== null ? aCalls - bCalls : null,
    insns: dInsns,
    top: top.slice(0, 10),
  };
}

/** Issue #1819: the resident set size (VmRSS, KiB) from the text of one /proc/<pid>/status; null when the text has no VmRSS line (the process has gone). */
export function parseVmRssKiB(statusText) {
  const m = /^VmRSS:\s+(\d+)\s+kB/m.exec(String(statusText ?? ''));
  return m ? Number(m[1]) : null;
}

/** Issue #1819: the total resident memory in MiB (1 MiB = 1,048,576 B) of the processes whose VmRSS (KiB) was read; null when none was read. */
export function sumRssMb(rssKiBs) {
  const vals = (rssKiBs ?? []).filter((v) => typeof v === 'number' && Number.isFinite(v) && v >= 0);
  if (vals.length === 0) return null;
  return round2(vals.reduce((a, b) => a + b, 0) / 1024);
}

const OS_PTHREAD_WORKER = /pthread-worker|fl-pthread-/;

/** Issue #1819: the dedicated OS pthread workers (the engine's fl-pthread-<tid>, app/src/engine/pthread-worker.ts) of one browser context among Target.getTargets entries. */
export function countOsPthreadWorkers(targetInfos, browserContextId) {
  return (targetInfos ?? []).filter((t) => t?.type === 'worker'
    && t.browserContextId === browserContextId
    && (OS_PTHREAD_WORKER.test(String(t.url ?? '')) || OS_PTHREAD_WORKER.test(String(t.title ?? '')))).length;
}

function resolveModeNum(spec, key, softwareRenderer) {
  const suffixed = softwareRenderer ? `${key}Sw` : `${key}Gpu`;
  if (typeof spec[suffixed] === 'number') return spec[suffixed];
  if (typeof spec[key] === 'number') return spec[key];
  return null;
}

function evalMetric(group, name, value, spec, { softwareRenderer, cpuScale }) {
  const unit = spec.unit ?? '';
  const base = resolveModeNum(spec, 'baseline', softwareRenderer);
  const absMax = resolveModeNum(spec, 'absMax', softwareRenderer);
  const absMin = resolveModeNum(spec, 'absMin', softwareRenderer);
  const scale = spec.cpuScaled ? cpuScale : 1;

  if (typeof value !== 'number' || !Number.isFinite(value)) {
    return {
      group,
      name,
      value: null,
      unit,
      baseline: base,
      budget: absMax !== null ? `<= ${absMax}` : absMin !== null ? `>= ${absMin}` : '-',
      ok: false,
      reason: 'missing/NaN metric',
    };
  }

  const reasons = [];
  const budgetParts = [];

  if (absMax !== null) {
    budgetParts.push(`<=${absMax}`);
    if (value > absMax) reasons.push(`exceeded hard ceiling (${round2(value)} > ${absMax} ${unit})`);
  }
  if (absMin !== null) {
    budgetParts.push(`>=${absMin}`);
    if (value < absMin) reasons.push(`below hard floor (${round2(value)} < ${absMin} ${unit})`);
  }
  if (base !== null && typeof spec.maxRatio === 'number') {
    const allowed = base * spec.maxRatio * scale;
    budgetParts.push(`<=${round2(allowed)} (${spec.maxRatio}x${spec.cpuScaled ? '*cpu' : ''})`);
    if (value > allowed) {
      reasons.push(`regressed vs baseline (${round2(value)} > ${round2(allowed)} ${unit}, scale=${scale})`);
    }
  }
  if (base !== null && typeof spec.minRatio === 'number') {
    const allowed = (base * spec.minRatio) / scale;
    budgetParts.push(`>=${round2(allowed)} (${spec.minRatio}x${spec.cpuScaled ? '/cpu' : ''})`);
    if (value < allowed) {
      reasons.push(`regressed vs baseline (${round2(value)} < ${round2(allowed)} ${unit}, scale=${scale})`);
    }
  }

  return {
    group,
    name,
    value: round2(value),
    unit,
    baseline: base,
    budget: budgetParts.join(' & ') || '-',
    ok: reasons.length === 0,
    reason: reasons.length > 0 ? reasons.join('; ') : null,
  };
}

/** Issue #1819: the p1 memory metrics the gate must always evaluate; a baseline without one of their entries, or without a ceiling for it, fails. */
const REQUIRED_P1_MEMORY = ['rssMb', 'engineMemoryBytes', 'osWorkerCount'];

/** Issue #1819: a metric has a ceiling when it sets an absolute maximum or a baseline with a maxRatio; without one no measured value can exceed it. */
function hasCeiling(spec) {
  const absolute = ['absMax', 'absMaxGpu', 'absMaxSw'].some((k) => typeof spec[k] === 'number');
  const relative = typeof spec.maxRatio === 'number' && ['baseline', 'baselineGpu', 'baselineSw'].some((k) => typeof spec[k] === 'number');
  return absolute || relative;
}

/**
 * Explicit P1/P2/P3 product performance targets (distinct from CI software-runner regression guardrails in baseline.json).
 * Reported separately in evaluatePerfReport().targetAchievement so a passing CI software-runner regression gate
 * is never conflated with achieving end-user P1/P2/P3 product targets (CODEBASE_AUDIT T-07).
 */
export const PRODUCT_TARGETS = Object.freeze({
  p1: Object.freeze({ engineIdleMsMax: 10_000 }),
  p2: Object.freeze({ minInteractiveRate: 120 }),
  p3: Object.freeze({ underrunQuantaMax: 0, gapFramesMax: 0, engineSkippedFramesMax: 0, engineLateWriteLostMax: 0 }),
});

/** Evaluates explicit P1/P2/P3 product target achievement independently from CI runner regression budgets. */
export function evaluateProductTargets(measured = {}) {
  const p1Idle = finiteNum(measured.p1?.engineIdleMs);
  const p1Achieved = p1Idle !== null && p1Idle <= PRODUCT_TARGETS.p1.engineIdleMsMax;

  const plVisual = finiteNum(measured.p2?.playlistUniqueVisualFps);
  const prVisual = finiteNum(measured.p2?.pianoRollUniqueVisualFps);
  const p2Achieved =
    plVisual !== null &&
    prVisual !== null &&
    plVisual >= PRODUCT_TARGETS.p2.minInteractiveRate &&
    prVisual >= PRODUCT_TARGETS.p2.minInteractiveRate;

  const ur = finiteNum(measured.p3?.underrunQuanta);
  const gap = finiteNum(measured.p3?.gapFrames);
  const skipped = finiteNum(measured.p3?.engineSkippedFrames);
  const late = finiteNum(measured.p3?.engineLateWriteLost);
  const p3Achieved =
    ur !== null &&
    ur <= PRODUCT_TARGETS.p3.underrunQuantaMax &&
    gap !== null &&
    gap <= PRODUCT_TARGETS.p3.gapFramesMax &&
    skipped !== null &&
    skipped <= PRODUCT_TARGETS.p3.engineSkippedFramesMax &&
    late !== null &&
    late <= PRODUCT_TARGETS.p3.engineLateWriteLostMax;

  return {
    allAchieved: p1Achieved && p2Achieved && p3Achieved,
    p1: {
      achieved: p1Achieved,
      engineIdleMs: round2(p1Idle),
      targetMaxMs: PRODUCT_TARGETS.p1.engineIdleMsMax,
    },
    p2: {
      achieved: p2Achieved,
      playlistUniqueVisualFps: round2(plVisual),
      pianoRollUniqueVisualFps: round2(prVisual),
      targetMinRate: PRODUCT_TARGETS.p2.minInteractiveRate,
    },
    p3: {
      achieved: p3Achieved,
      underrunQuanta: round2(ur),
      gapFrames: round2(gap),
      engineSkippedFrames: round2(skipped),
      engineLateWriteLost: round2(late),
    },
  };
}

/**
 * Evaluates a complete L-105 perf-gate measurement payload against pinned baseline.json.
 * `measured` shape: { p1: {...}, p2: {...}, p3: {...}, hotInterpTop?: [...] }
 */
export function evaluatePerfReport(measured, baseline, { softwareRenderer = false, cpuScale = 1.0 } = {}) {
  const checks = [];
  for (const group of ['p1', 'p2', 'p3']) {
    const specs = baseline[group] ?? {};
    const vals = measured[group] ?? {};
    for (const [name, spec] of Object.entries(specs)) {
      const check = evalMetric(group, name, vals[name], spec, { softwareRenderer, cpuScale });
      if (group === 'p1' && REQUIRED_P1_MEMORY.includes(name) && !hasCeiling(spec)) {
        check.ok = false;
        check.reason = [check.reason, 'no ceiling (absMax, or baseline with maxRatio)'].filter(Boolean).join('; ');
      }
      checks.push(check);
    }
  }
  for (const name of REQUIRED_P1_MEMORY) {
    if (!(baseline.p1 && Object.hasOwn(baseline.p1, name))) {
      checks.push({ group: 'p1', name, value: null, unit: '', baseline: null, budget: '-', ok: false, reason: 'no baseline entry' });
    }
  }
  const failures = checks.filter((c) => !c.ok);
  const hotInterpTop = (measured.hotInterpTop ?? [])
    .filter((x) => x && x.va != null && (x.insns > 0 || x.calls > 0))
    .sort((a, b) => (b.insns ?? 0) - (a.insns ?? 0))
    .slice(0, 10);
  const regressionPass = failures.length === 0;
  const targetAchievement = evaluateProductTargets(measured);

  return {
    pass: regressionPass,
    regressionPass,
    gateScope: softwareRenderer ? 'software-runner-regression' : 'gpu-regression',
    targetAchievement,
    softwareRenderer,
    cpuScale: round2(cpuScale),
    totalChecks: checks.length,
    passedChecks: checks.length - failures.length,
    failedChecks: failures.length,
    checks,
    failures,
    hotInterpTop,
  };
}

/** Formats the evaluation report into a crisp GitHub Actions Job Summary Markdown table. */
export function formatSummaryMarkdown(report, meta = {}) {
  const lines = [
    `## Tier-1 Performance Regression Gate (L-105): ${report.pass ? 'PASS' : 'FAIL'}`,
    '',
    `- **Renderer**: ${report.softwareRenderer ? 'software-2d (CI headless)' : 'webgl2-gpu'} | **CPU Scale**: \`${report.cpuScale}x\`${meta.calibMs != null ? ` (\`calibMs=${meta.calibMs}ms\`)` : ''} | **Checks**: **${report.passedChecks}/${report.totalChecks}** passed${meta.project ? ` | **P3 Project**: \`${meta.project}\`` : ''}`,
  ];
  if (report.targetAchievement) {
    const ta = report.targetAchievement;
    lines.push(
      `- **Gate Scope**: \`${report.gateScope ?? (report.softwareRenderer ? 'software-runner-regression' : 'gpu-regression')}\` (\`${report.pass ? 'PASS' : 'FAIL'}\`) | **Product Targets**: P1 <=10s=${ta.p1.achieved ? 'MET' : 'NOT_MET'}, P2 >=120=${ta.p2.achieved ? 'MET' : 'NOT_MET'}, P3 0-loss=${ta.p3.achieved ? 'MET' : 'NOT_MET'}`,
    );
  }
  lines.push(
    '',
    '| Group | Metric | Measured | Baseline | Budget | Status |',
    '|---|---|---:|---:|---|---|',
  );
  for (const c of report.checks) {
    const valStr = c.value === null ? 'missing' : `${c.value}${c.unit ? ` ${c.unit}` : ''}`;
    const baseStr = c.baseline === null ? '-' : `${c.baseline}${c.unit ? ` ${c.unit}` : ''}`;
    const status = c.ok ? 'PASS' : `FAIL (${c.reason})`;
    lines.push(`| ${c.group.toUpperCase()} | \`${c.name}\` | ${valStr} | ${baseStr} | ${c.budget} | ${status} |`);
  }
  if (report.hotInterpTop.length > 0) {
    lines.push('', '### Top Hot `ss-interp` Fallback VAs', '', '| Guest VA | Calls | Interpreted Insns |', '|---|---:|---:|');
    for (const h of report.hotInterpTop) {
      lines.push(`| \`${h.va}\` | ${h.calls} | ${h.insns} |`);
    }
  }
  return `${lines.join('\n')}\n`;
}

function sanitizeDiagLine(line, maxLen = 240) {
  return String(line ?? '')
    .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, '')
    .replace(/`{3,}/g, "'''")
    .replace(/`/g, "'")
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, maxLen);
}

/** Formats boot timeout/error telemetry, pageLog, and engineLog into compact message + JSON + summary lines. */
export function formatBootTimeoutDiagnostic({ run = 1, elapsedMs = 0, tel = null, diag = null } = {}) {
  const rawTimeline = (diag && typeof diag.timeline === 'object' && diag.timeline)
    || (tel && typeof tel.timeline === 'object' && tel.timeline)
    || {};
  const timeline = {};
  for (const [k, v] of Object.entries(rawTimeline)) {
    timeline[k] = typeof v === 'number' && Number.isFinite(v) ? round2(v) : v;
  }
  const state = diag?.state ?? tel?.state ?? 'null';
  const error = diag?.error ? sanitizeDiagLine(diag.error, 400) : null;
  const exit = diag?.exit && typeof diag.exit === 'object'
    ? {
        reason: diag.exit.reason ?? null,
        code: diag.exit.code ?? null,
        message: diag.exit.message ? sanitizeDiagLine(diag.exit.message, 300) : '',
      }
    : null;
  const pageLog = Array.isArray(diag?.pageLog)
    ? diag.pageLog.slice(-20).map((l) => sanitizeDiagLine(l, 240)).filter(Boolean)
    : [];
  const engineLog = Array.isArray(diag?.engineLog)
    ? diag.engineLog.slice(-20).map((l) => sanitizeDiagLine(l, 240)).filter(Boolean)
    : [];
  const timelinePairs = Object.entries(timeline).map(([k, v]) => `${k}=${v}`);
  const timelineText = timelinePairs.length > 0 ? timelinePairs.join(', ') : '(empty)';

  const parts = [`boot run ${run} did not reach engine-idle (state=${state}, elapsed=${elapsedMs}ms, timeline=${timelineText})`];
  if (diag?.appMissing) parts.push(`appMissing=true readyState=${diag.readyState ?? 'unknown'}`);
  if (diag?.evalError) parts.push(`diagEvalError=${sanitizeDiagLine(diag.evalError, 160)}`);
  if (error) parts.push(`error=${error}`);
  if (exit) parts.push(`exit=${exit.reason ?? 'unknown'}(${exit.code ?? ''})${exit.message ? ` ${exit.message}` : ''}`);
  if (pageLog.length > 0) parts.push(`lastPageLog=${pageLog[pageLog.length - 1]}`);
  if (engineLog.length > 0) parts.push(`lastEngineLog=${engineLog[engineLog.length - 1]}`);

  const summaryLines = [
    `- **Boot Timeline**: \`${timelineText.slice(0, 350)}\``,
  ];
  if (error) summaryLines.push(`- **App Error**: \`${error.slice(0, 300)}\``);
  if (exit) {
    summaryLines.push(`- **Engine Exit**: \`${sanitizeDiagLine(`${exit.reason ?? 'unknown'} code=${exit.code ?? ''} ${exit.message}`, 300)}\``);
  }
  if (pageLog.length > 0) {
    summaryLines.push('- **pageLog tail**:', ...pageLog.slice(-8).map((l) => `  - \`${l.slice(0, 200)}\``));
  }
  if (engineLog.length > 0) {
    summaryLines.push('- **engineLog tail**:', ...engineLog.slice(-8).map((l) => `  - \`${l.slice(0, 200)}\``));
  }

  return {
    message: parts.join(' | '),
    diagnostics: {
      run,
      elapsedMs,
      state,
      appMissing: Boolean(diag?.appMissing),
      evalError: diag?.evalError ? sanitizeDiagLine(diag.evalError, 240) : null,
      timeline,
      error,
      exit,
      pageLog,
      engineLog,
    },
    summaryLines,
  };
}
