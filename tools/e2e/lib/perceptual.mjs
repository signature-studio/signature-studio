// tools/e2e/lib/perceptual.mjs : Pure perceptual QA & exploratory crash-crawl evaluators for Harness V2.
// Unit-tested directly in tools/e2e/test/harness-v2-gates.test.mjs and consumed by r19, r20, r21.

/**
 * Compares pixel values between `rectA` in `picA` and `rectB` in `picB` (shifted region comparison).
 * Used to detect top/left edge glitching, tearing, or dirty-rect misalignment after a bottom-right drag.
 */
export function shiftedRegionDiff(picA, rectA, picB, rectB, tolerance = 6) {
  const w = Math.max(0, Math.min(Math.floor(rectA.w), Math.floor(rectB.w)));
  const h = Math.max(0, Math.min(Math.floor(rectA.h), Math.floor(rectB.h)));
  const ax0 = Math.floor(rectA.x), ay0 = Math.floor(rectA.y);
  const bx0 = Math.floor(rectB.x), by0 = Math.floor(rectB.y);
  let diffPx = 0;
  let total = 0;
  for (let dy = 0; dy < h; dy++) {
    const ay = ay0 + dy;
    const by = by0 + dy;
    if (ay < 0 || ay >= picA.h || by < 0 || by >= picB.h) continue;
    for (let dx = 0; dx < w; dx++) {
      const ax = ax0 + dx;
      const bx = bx0 + dx;
      if (ax < 0 || ax >= picA.w || bx < 0 || bx >= picB.w) continue;
      total++;
      const i = ay * picA.stride + 4 * ax;
      const j = by * picB.stride + 4 * bx;
      const dr = Math.abs(picA.bytes[i] - picB.bytes[j]);
      const dg = Math.abs(picA.bytes[i + 1] - picB.bytes[j + 1]);
      const db = Math.abs(picA.bytes[i + 2] - picB.bytes[j + 2]);
      if (dr > tolerance || dg > tolerance || db > tolerance) diffPx++;
    }
  }
  return { diffPx, total, share: total > 0 ? diffPx / total : 0 };
}

/**
 * Evaluates active drag responsiveness, post-drop tail-motion ("inertia"), and top/left edge artifacts.
 */
export function evaluateDragResponsiveness({
  activePresentFps,
  minActivePresentFps = 12,
  postDropSamples = [],
  motionThresholdPx = 64,
  maxTailMotionMs = 150,
  topEdgeDiffShare = 0,
  leftEdgeDiffShare = 0,
  maxEdgeDiffShare = 0.04,
  exposedTopBlank = 0,
  exposedLeftBlank = 0,
  maxExposedBlank = 0.05,
} = {}) {
  const fpsOk = typeof activePresentFps === 'number' && Number.isFinite(activePresentFps) && activePresentFps >= minActivePresentFps;
  let lastMotionMs = 0;
  for (const s of postDropSamples) {
    if (typeof s?.tMs === 'number' && typeof s?.changedPx === 'number' && s.changedPx > motionThresholdPx) {
      if (s.tMs > lastMotionMs) lastMotionMs = s.tMs;
    }
  }
  const tailMotionOk = lastMotionMs <= maxTailMotionMs;
  const topEdgeOk = topEdgeDiffShare <= maxEdgeDiffShare;
  const leftEdgeOk = leftEdgeDiffShare <= maxEdgeDiffShare;
  const exposedBlankOk = exposedTopBlank < maxExposedBlank && exposedLeftBlank < maxExposedBlank;
  const ok = fpsOk && tailMotionOk && topEdgeOk && leftEdgeOk && exposedBlankOk;
  return {
    ok,
    fpsOk,
    tailMotionOk,
    topEdgeOk,
    leftEdgeOk,
    exposedBlankOk,
    lastMotionMs: Math.round(lastMotionMs),
    activePresentFps: typeof activePresentFps === 'number' ? Number(activePresentFps.toFixed(2)) : null,
    topEdgeDiffShare: Number(topEdgeDiffShare.toFixed(4)),
    leftEdgeDiffShare: Number(leftEdgeDiffShare.toFixed(4)),
    exposedTopBlank: Number(exposedTopBlank.toFixed(4)),
    exposedLeftBlank: Number(exposedLeftBlank.toFixed(4)),
  };
}

/**
 * Evaluates wall-clock Mute/Solo LED fade cadence from high-frequency RGB/luma samples.
 * Catches slow-motion timer / DWM / virtual-clock LED fade stalls (>900ms or still drifting late).
 */
export function evaluateLedFadeCadence({
  samples = [],
  maxFadeCompleteMs = 900,
  minObservedChange = 10,
  settleTolerance = 4,
} = {}) {
  if (!Array.isArray(samples) || samples.length < 4) {
    return { ok: false, reason: 'insufficient-samples', sampleCount: samples?.length ?? 0 };
  }
  const valueOf = (s) => {
    if (typeof s.value === 'number') return s.value;
    // Green channel dominates FL Studio's green Mute/Solo LED; combine with luma for themes.
    return 0.2 * (s.r ?? 0) + 0.65 * (s.g ?? 0) + 0.15 * (s.b ?? 0);
  };
  const ordered = [...samples].sort((a, b) => a.tMs - b.tMs);
  const values = ordered.map(valueOf);
  const baseline = values[0];
  const tail = values.slice(-4).sort((a, b) => a - b);
  const finalVal = tail[Math.floor(tail.length / 2)];
  const totalDelta = Math.abs(finalVal - baseline);
  const toggled = totalDelta >= minObservedChange;
  const band = Math.max(settleTolerance, totalDelta * 0.08);

  // Earliest tMs after which ALL remaining samples remain settled within `band` of `finalVal`
  let fadeCompleteMs = ordered.at(-1).tMs;
  for (let i = 0; i < ordered.length; i++) {
    let allSettled = true;
    for (let j = i; j < ordered.length; j++) {
      if (Math.abs(values[j] - finalVal) > band) {
        allSettled = false;
        break;
      }
    }
    if (allSettled) {
      fadeCompleteMs = ordered[i].tMs;
      break;
    }
  }
  // Detect slow crawl still changing in the final 400ms of the 2s window
  const maxT = ordered.at(-1).tMs;
  const lateSamples = ordered.filter((s) => s.tMs >= maxT - 400).map(valueOf);
  const lateDrift = lateSamples.length >= 2 ? Math.max(...lateSamples) - Math.min(...lateSamples) : 0;
  const settledFast = fadeCompleteMs <= maxFadeCompleteMs && lateDrift <= Math.max(settleTolerance * 1.5, totalDelta * 0.1);
  return {
    ok: toggled && settledFast,
    toggled,
    settledFast,
    baseline: Number(baseline.toFixed(2)),
    finalVal: Number(finalVal.toFixed(2)),
    totalDelta: Number(totalDelta.toFixed(2)),
    fadeCompleteMs: Math.round(fadeCompleteMs),
    lateDrift: Number(lateDrift.toFixed(2)),
    sampleCount: ordered.length,
  };
}

/**
 * Evaluates an exploratory Welcome + UI crash-crawl run: requires zero aborts and zero browser errors.
 */
export function evaluateCrashCrawl({ steps = [], consoleErrors = 0, pageErrors = 0 } = {}) {
  const failedSteps = steps.filter(
    (s) => s.state !== 'engine-idle' || (s.exitCode !== null && s.exitCode !== undefined && s.exitCode !== 0) || Boolean(s.error),
  );
  const ok = steps.length > 0 && failedSteps.length === 0 && consoleErrors === 0 && pageErrors === 0;
  return {
    ok,
    totalSteps: steps.length,
    failedCount: failedSteps.length,
    failedSteps,
    consoleErrors,
    pageErrors,
  };
}
