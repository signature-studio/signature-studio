// tools/ab/gates.mjs (#1422, tightened Harness V2 + CODEBASE_AUDIT T-07): medians & strict anti-ratchet gates for A/B comparison.
// Tightened regression gates (distinct from PRODUCT_TARGET end-user goals):
// - P2: minWindowFps >= 0.95 x base AND >= 10 FPS CI regression floor; inputToPresentMsP95 <= 1.10 x base.
// - P3: NOISE_BAND = 2 when base max > 0 (0 when base max === 0), enforced on BOTH changed median AND changed max
//   (closes [0, 0, 100] median loophole and base-0 +2 drift), plus engineLateWriteLost === 0 on every changed run.
import { PRODUCT_TARGETS } from '../perf-gate/eval.mjs';

export const MEDIAN_KEYS = { p2: ['minWindowFps', 'inputToPresentMsP95', 'inputDropped'], p3: ['pcmRepeat8192', 'underrunDelta', 'last60sUnderruns', 'nonSilentDelta'] };
export const NOISE_BAND = 2;
export const MIN_WINDOW_FPS_FLOOR = 10;
export const PRODUCT_TARGET = Object.freeze({
  p2MinVisualRate: PRODUCT_TARGETS.p2.minInteractiveRate,
  p3MaxUnderrunDelta: PRODUCT_TARGETS.p3.underrunQuantaMax,
  p3MaxLast60sUnderruns: PRODUCT_TARGETS.p3.underrunQuantaMax,
  p3MaxLateWriteLost: PRODUCT_TARGETS.p3.engineLateWriteLostMax,
});

const finiteAll = (values) => values.length > 0 && values.every((x) => typeof x === 'number' && Number.isFinite(x));

export function median(values) {
  if (!finiteAll(values)) return null;
  const v = [...values].sort((a, b) => a - b);
  const m = v.length >> 1;
  return v.length % 2 === 1 ? v[m] : (v[m - 1] + v[m]) / 2;
}

export function maxOf(values) {
  return finiteAll(values) ? Math.max(...values) : null;
}

export function mediansOf(kind, base, changed) {
  const keyed = (runs, f) => Object.fromEntries(MEDIAN_KEYS[kind].map((k) => [k, f(runs.map((r) => r[k]))]));
  const b = keyed(base, median);
  const c = keyed(changed, median);
  return {
    base: b,
    changed: c,
    baseMax: keyed(base, maxOf),
    changedMax: keyed(changed, maxOf),
    ...Object.fromEntries(MEDIAN_KEYS[kind].map((k) => [k, { base: b[k], after: c[k] }])),
  };
}

export function gatesOf(kind, runs, medians) {
  const gates = [];
  const gate = (name, pass, values) => gates.push({ name, pass: pass === true, values });
  if (kind === 'p2') {
    const all = [...runs.base, ...runs.changed];
    gate('every run: error is null', all.every((r) => r.error === null), all.map((r) => r.error));
    gate('every run: inputRateOk is true', all.every((r) => r.inputRateOk === true), all.map((r) => r.inputRateOk));
    const mw = medians.changed.minWindowFps, bw = medians.base.minWindowFps;
    gate(`minWindowFps: changed median >= 0.95 x base median and >= ${MIN_WINDOW_FPS_FLOOR}`, mw !== null && bw !== null && mw >= bw * 0.95 && mw >= MIN_WINDOW_FPS_FLOOR, { base: bw, changed: mw, floor: MIN_WINDOW_FPS_FLOOR });
    const mp = medians.changed.inputToPresentMsP95, bp = medians.base.inputToPresentMsP95;
    gate('inputToPresentMsP95: changed median <= 1.10 x base median', mp !== null && bp !== null && mp <= bp * 1.1, { base: bp, changed: mp });
  } else {
    const ch = runs.changed;
    const each = (name, key, ok) => gate(`every changed run: ${name}`, ch.length > 0 && ch.every(ok), ch.map((r) => r[key]));
    each('error is null', 'error', (r) => r.error === null);
    each('playing is true', 'playing', (r) => r.playing === true);
    each('inputRateOk is true', 'inputRateOk', (r) => r.inputRateOk === true);
    each('nonSilentDelta is above 0', 'nonSilentDelta', (r) => typeof r.nonSilentDelta === 'number' && r.nonSilentDelta > 0);
    each('pcmRepeat8192 is null or below 0.01', 'pcmRepeat8192', (r) => r.pcmRepeat8192 === null || (typeof r.pcmRepeat8192 === 'number' && r.pcmRepeat8192 < 0.01));
    each('engineLateWriteLost is null or 0', 'engineLateWriteLost', (r) => r.engineLateWriteLost == null || r.engineLateWriteLost === 0);
    const noisy = (key) => {
      const bm = medians.baseMax[key];
      const cm = medians.changed[key];
      const cmax = medians.changedMax?.[key] ?? maxOf(ch.map((r) => r[key]));
      const band = bm === 0 ? 0 : NOISE_BAND;
      const limit = bm !== null ? bm + band : null;
      gate(
        `${key}: changed median & max <= base max${band > 0 ? ` + ${band}` : ' (0 when base max is 0)'}`,
        bm !== null && cm !== null && cmax !== null && cm <= limit && cmax <= limit,
        { base: medians.base[key], baseMax: bm, changed: cm, changedMax: cmax, band },
      );
    };
    noisy('underrunDelta');
    noisy('last60sUnderruns');
  }
  return gates;
}

/**
 * Evaluates explicit P2/P3 product target achievement independently from CI software-runner A/B regression gates.
 * Prevents an A/B anti-ratchet pass on a software runner from being confused with meeting end-user product targets (T-07).
 */
export function targetAchievementOf(kind, runs, medians) {
  if (kind === 'p2') {
    const mw = medians?.changed?.minWindowFps ?? null;
    const achieved = typeof mw === 'number' && Number.isFinite(mw) && mw >= PRODUCT_TARGET.p2MinVisualRate;
    return {
      gateScope: 'ab-regression',
      kind,
      achieved,
      targets: {
        minWindowFps: { measured: mw, targetMin: PRODUCT_TARGET.p2MinVisualRate, achieved },
      },
    };
  }
  const ch = runs?.changed ?? [];
  const urMax = medians?.changedMax?.underrunDelta ?? maxOf(ch.map((r) => r.underrunDelta));
  const l60Max = medians?.changedMax?.last60sUnderruns ?? maxOf(ch.map((r) => r.last60sUnderruns));
  const lateOk = ch.length > 0 && ch.every((r) => r.engineLateWriteLost === 0);
  const urOk = urMax !== null && urMax <= PRODUCT_TARGET.p3MaxUnderrunDelta;
  const l60Ok = l60Max !== null && l60Max <= PRODUCT_TARGET.p3MaxLast60sUnderruns;
  return {
    gateScope: 'ab-regression',
    kind: 'p3',
    achieved: urOk && l60Ok && lateOk,
    targets: {
      underrunDeltaMax: { measured: urMax, targetMax: PRODUCT_TARGET.p3MaxUnderrunDelta, achieved: urOk },
      last60sUnderrunsMax: { measured: l60Max, targetMax: PRODUCT_TARGET.p3MaxLast60sUnderruns, achieved: l60Ok },
      engineLateWriteLostZero: { achieved: lateOk },
    },
  };
}

/** Computes the complete A/B summary; `pass` reflects regression gates only while `targetAchievement` reports P2/P3 goals separately. */
export function summarizeAb(kind, runs) {
  const medians = mediansOf(kind, runs.base, runs.changed);
  const gates = gatesOf(kind, runs, medians);
  const pass = gates.every((g) => g.pass);
  const targetAchievement = targetAchievementOf(kind, runs, medians);
  return { medians, gates, pass, regressionPass: pass, targetAchievement };
}
