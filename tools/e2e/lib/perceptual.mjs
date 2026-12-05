// tools/e2e/lib/perceptual.mjs : Pure perceptual QA & exploratory crash-crawl evaluators for Harness V2.
// Unit-tested directly in tools/e2e/test/harness-v2-gates.test.mjs and consumed by r19, r20, r21, r07.
import zlib from 'node:zlib';

/**
 * Minimal zero-dependency 8-bit non-interlaced RGB/RGBA PNG decoder (used to decode clipped screenshots in r20).
 */
export function decodePngRgba(buf) {
  const sig = [137, 80, 78, 71, 13, 10, 26, 10];
  if (!Buffer.isBuffer(buf) || buf.length < 24) throw new Error('not a PNG');
  for (let i = 0; i < 8; i++) if (buf[i] !== sig[i]) throw new Error('not a PNG');
  let pos = 8, width = 0, height = 0, depth = 0, ctype = 0, interlace = 0;
  const idat = [];
  while (pos + 12 <= buf.length) {
    const len = buf.readUInt32BE(pos);
    const type = buf.toString('latin1', pos + 4, pos + 8);
    const data = buf.subarray(pos + 8, pos + 8 + len);
    if (type === 'IHDR') {
      width = data.readUInt32BE(0);
      height = data.readUInt32BE(4);
      depth = data[8];
      ctype = data[9];
      interlace = data[12];
    } else if (type === 'IDAT') {
      idat.push(data);
    } else if (type === 'IEND') {
      break;
    }
    pos += 12 + len;
  }
  if (depth !== 8 || (ctype !== 2 && ctype !== 6) || interlace !== 0 || width <= 0 || height <= 0) {
    throw new Error(`unsupported PNG: ${width}x${height} depth=${depth} ctype=${ctype} interlace=${interlace}`);
  }
  const ch = ctype === 2 ? 3 : 4;
  const raw = zlib.inflateSync(Buffer.concat(idat));
  const stride = width * ch;
  if (raw.length !== height * (stride + 1)) {
    throw new Error(`unexpected PNG inflated size ${raw.length} for ${width}x${height}x${ch}`);
  }
  const recon = Buffer.alloc(height * stride);
  for (let y = 0; y < height; y++) {
    const ft = raw[y * (stride + 1)];
    const src = y * (stride + 1) + 1;
    const dst = y * stride;
    const up = dst - stride;
    for (let x = 0; x < stride; x++) {
      const a = x >= ch ? recon[dst + x - ch] : 0;
      const b = y > 0 ? recon[up + x] : 0;
      const c = x >= ch && y > 0 ? recon[up + x - ch] : 0;
      let v = raw[src + x];
      if (ft === 1) v += a;
      else if (ft === 2) v += b;
      else if (ft === 3) v += (a + b) >> 1;
      else if (ft === 4) {
        const p = a + b - c;
        const pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c);
        v += pa <= pb && pa <= pc ? a : (pb <= pc ? b : c);
      } else if (ft !== 0) {
        throw new Error(`bad PNG filter ${ft}`);
      }
      recon[dst + x] = v & 255;
    }
  }
  if (ch === 4) return { width, height, rgba: recon };
  const rgba = Buffer.alloc(width * height * 4);
  for (let i = 0; i < width * height; i++) {
    rgba[i * 4] = recon[i * 3];
    rgba[i * 4 + 1] = recon[i * 3 + 1];
    rgba[i * 4 + 2] = recon[i * 3 + 2];
    rgba[i * 4 + 3] = 255;
  }
  return { width, height, rgba };
}

/** Computes mean R/G/B of a PNG buffer (used for clipped LED patch sampling in r20). */
export function meanRgbOfPng(buf) {
  const { width, height, rgba } = decodePngRgba(buf);
  const n = width * height;
  if (n === 0) return { r: 0, g: 0, b: 0 };
  let sr = 0, sg = 0, sb = 0;
  for (let i = 0; i < n; i++) {
    sr += rgba[i * 4];
    sg += rgba[i * 4 + 1];
    sb += rgba[i * 4 + 2];
  }
  return { r: sr / n, g: sg / n, b: sb / n };
}

/**
 * Detects whether the active desktop renderer is CPU software (2D putImageData fallback or SwiftShader/llvmpipe)
 * vs a hardware WebGL2 GPU. Used to calibrate CI active-present FPS floors without relaxing GPU gates.
 */
export async function isSoftwareRenderer(guest) {
  return guest.ev(`(() => {
    const logs = window.__app?.logs ?? [];
    for (let i = logs.length - 1; i >= 0; i--) {
      const t = String(logs[i]?.text ?? logs[i] ?? '');
      if (/display method D:.*WebGL2 presenter \\(GPU zero-copy/.test(t)) return false;
      if (/display method D:.*(putImageData|software-GL)/.test(t)) return true;
    }
    try {
      const c = document.createElement('canvas');
      const gl = c.getContext('webgl2', { failIfMajorPerformanceCaveat: true });
      if (!gl) return true;
      const dbg = gl.getExtension('WEBGL_debug_renderer_info');
      const r = String(dbg ? gl.getParameter(dbg.UNMASKED_RENDERER_WEBGL) : gl.getParameter(gl.RENDERER) || '');
      gl.getExtension('WEBGL_lose_context')?.loseContext();
      return /swiftshader|llvmpipe|softpipe|software rasterizer|microsoft basic render|lavapipe/i.test(r);
    } catch {
      return true;
    }
  })()`);
}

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

/**
 * Formats bounded single-line failure diagnostics for crash-crawl runs so CI logs and .handoff.md show exact failing steps.
 */
export function formatCrashCrawlFailureLines(verdict = {}, endState = 'engine-idle', { maxSteps = 8, maxErrChars = 240 } = {}) {
  const isOk = verdict?.ok === true && endState === 'engine-idle';
  if (isOk) return [];
  const stepLimit = Math.max(1, Number(maxSteps) || 8);
  const errLimit = Math.max(32, Number(maxErrChars) || 240);
  const failedSteps = Array.isArray(verdict?.failedSteps) ? verdict.failedSteps : [];
  const lines = [];
  for (const s of failedSteps.slice(0, stepLimit)) {
    const parts = [
      `step=${String(s?.name ?? 'unknown').replace(/\s+/g, ' ').trim()}`,
      `state=${String(s?.state ?? 'unknown').replace(/\s+/g, ' ').trim()}`,
    ];
    if (s?.exitCode !== null && s?.exitCode !== undefined) {
      parts.push(`exit=${s.exitCode}`);
    }
    if (s?.error) {
      const errText = String(s.error).replace(/[\u0000-\u001f\u007f-\u009f]+/g, ' ').replace(/\s+/g, ' ').trim();
      if (errText) parts.push(`error=${errText.slice(0, errLimit)}`);
    }
    lines.push(`Crash crawl failed: ${parts.join(' ')}`);
  }
  if (failedSteps.length > stepLimit) {
    lines.push(`Crash crawl failed: ... (+${failedSteps.length - stepLimit} more failed step(s))`);
  }
  if (failedSteps.length === 0 && endState !== 'engine-idle') {
    lines.push(`Crash crawl failed: endState=${String(endState ?? 'unknown')}`);
  }
  if (lines.length === 0) {
    lines.push(
      `Crash crawl failed: steps=${verdict?.totalSteps ?? 0} consoleErrors=${verdict?.consoleErrors ?? 0} pageErrors=${verdict?.pageErrors ?? 0}`,
    );
  }
  return lines;
}
