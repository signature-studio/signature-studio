// tools/ab/gates.mjs (#1422, tightened Harness V2): medians & strict anti-ratchet gates for A/B comparison.
// Tightened vs V1:
// - P2: minWindowFps >= 0.95 x base AND >= 10 FPS absolute floor; inputToPresentMsP95 <= 1.10 x base.
// - P3: NOISE_BAND tightened from 4 -> 2, plus engineLateWriteLost === 0 on every changed run.
export const MEDIAN_KEYS = { p2: ['minWindowFps', 'inputToPresentMsP95', 'inputDropped'], p3: ['pcmRepeat8192', 'underrunDelta', 'last60sUnderruns', 'nonSilentDelta'] };
export const NOISE_BAND = 2;
export const MIN_WINDOW_FPS_FLOOR = 10;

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
  return { base: b, changed: c, baseMax: keyed(base, maxOf), ...Object.fromEntries(MEDIAN_KEYS[kind].map((k) => [k, { base: b[k], after: c[k] }])) };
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
      const bm = medians.baseMax[key], cm = medians.changed[key];
      gate(`${key}: changed median <= base max + ${NOISE_BAND}`, bm !== null && cm !== null && cm <= bm + NOISE_BAND, { base: medians.base[key], baseMax: bm, changed: cm });
    };
    noisy('underrunDelta');
    noisy('last60sUnderruns');
  }
  return gates;
}
