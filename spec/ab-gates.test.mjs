import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { median, mediansOf, gatesOf, summarizeAb, targetAchievementOf, NOISE_BAND, MIN_WINDOW_FPS_FLOOR, PRODUCT_TARGET } from '../tools/ab/gates.mjs';

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const p3 = (underrunDelta, extra = {}) => ({ error: null, playing: true, underrunDelta, last60sUnderruns: 0, inputRateOk: true, nonSilentDelta: 100, pcmRepeat8192: 0, engineLateWriteLost: 0, ...extra });
const p2 = (minWindowFps, inputDropped, p95 = 70) => ({ error: null, inputRateOk: true, minWindowFps, inputToPresentMsP95: p95, inputDropped });
const gateNamed = (gates, part) => gates.find((g) => g.name.includes(part));

test('median: middle value, mean of two middle values, null for missing/empty', () => {
  assert.equal(median([3, 1, 2]), 2);
  assert.equal(median([4, 1, 3, 2]), 2.5);
  assert.equal(median([1, null, 2]), null);
  assert.equal(median([]), null);
});

test('medians keep base/changed medians, baseMax, and changedMax', () => {
  const m = mediansOf('p3', [p3(1), p3(0), p3(1)], [p3(0), p3(0), p3(100)]);
  assert.equal(m.base.underrunDelta, 1);
  assert.equal(m.changed.underrunDelta, 0);
  assert.equal(m.baseMax.underrunDelta, 1);
  assert.equal(m.changedMax.underrunDelta, 100);
  assert.deepEqual(m.underrunDelta, { base: 1, after: 0 });
  const q = mediansOf('p2', [p2(14.5, 58)], [p2(15.9, 78)]);
  assert.deepEqual(q.inputDropped, { base: 58, after: 78 });
  assert.equal(q.changed.minWindowFps, 15.9);
  assert.equal(q.changedMax.minWindowFps, 15.9);
});

test('p3: underrunDelta passes when changed median <= base median', () => {
  const runs = { base: [p3(1), p3(0), p3(1)], changed: [p3(0), p3(0), p3(0)] };
  const gates = gatesOf('p3', runs, mediansOf('p3', runs.base, runs.changed));
  assert.equal(gateNamed(gates, 'underrunDelta').pass, true);
  assert.equal(gates.every((g) => g.pass), true);
});

test('p3: engineLateWriteLost > 0 fails gate', () => {
  const runs = { base: [p3(0), p3(0), p3(0)], changed: [p3(0), p3(0, { engineLateWriteLost: 1 }), p3(0)] };
  const gates = gatesOf('p3', runs, mediansOf('p3', runs.base, runs.changed));
  assert.equal(gateNamed(gates, 'engineLateWriteLost').pass, false);
});

test('p3 (T-07): closes [0, 0, 100] median loophole and base-0 +2 drift while keeping noisy-base band', () => {
  assert.equal(NOISE_BAND, 2);
  const byKey = {
    underrunDelta: (v) => p3(v),
    last60sUnderruns: (v) => p3(0, { last60sUnderruns: v }),
  };
  const cases = [
    ['base 0,0,0 and changed 0,0,0 pass (zero underruns)', [0, 0, 0], [0, 0, 0], true],
    ['base 0,0,0 and changed 0,0,100 fail (closes [0,0,100] median loophole)', [0, 0, 0], [0, 0, 100], false],
    ['base 0,0,0 and changed 0,0,1 fail (zero tolerance when base max is 0)', [0, 0, 0], [0, 0, 1], false],
    ['base 0,0,0 and changed 2,2,2 fail (closes base-0 +2 drift)', [0, 0, 0], [2, 2, 2], false],
    ['base 4,2,5 and changed 4,5,5 pass (within noisy band 5+2)', [4, 2, 5], [4, 5, 5], true],
    ['base 4,2,5 and changed 0,0,100 fail (closes [0,0,100] spike on noisy base)', [4, 2, 5], [0, 0, 100], false],
    ['base 1,1,1 and changed 3,3,3 pass (within noisy band 1+2)', [1, 1, 1], [3, 3, 3], true],
    ['base 1,1,1 and changed 1,1,4 fail (single spike exceeds 1+2)', [1, 1, 1], [1, 1, 4], false],
    ['base 4,4,4 and changed 7,7,7 fail (exceeds 4+2)', [4, 4, 4], [7, 7, 7], false],
  ];
  for (const [key, make] of Object.entries(byKey)) {
    for (const [label, base, changed, pass] of cases) {
      const runs = { base: base.map(make), changed: changed.map(make) };
      assert.equal(gateNamed(gatesOf('p3', runs, mediansOf('p3', runs.base, runs.changed)), key).pass, pass, `${key}: ${label}`);
    }
    const emptyBase = { base: [], changed: [make(0), make(0), make(0)] };
    assert.equal(gateNamed(gatesOf('p3', emptyBase, mediansOf('p3', emptyBase.base, emptyBase.changed)), key).pass, false);
    const nullChanged = { base: [make(0), make(0), make(0)], changed: [make(null), make(0), make(0)] };
    assert.equal(gateNamed(gatesOf('p3', nullChanged, mediansOf('p3', nullChanged.base, nullChanged.changed)), key).pass, false);
  }
});

test('targetAchievementOf (T-07): separates CI A/B regression pass from explicit P2/P3 product targets', () => {
  assert.equal(PRODUCT_TARGET.p2MinVisualRate, 120);
  assert.equal(PRODUCT_TARGET.p3MaxUnderrunDelta, 0);

  // P2 software runner passes A/B regression gate (>= 10 FPS floor) but does NOT claim P2 120 target achieved
  const p2Sw = { base: [p2(20, 50, 70)], changed: [p2(20, 50, 70)] };
  const p2Med = mediansOf('p2', p2Sw.base, p2Sw.changed);
  assert.equal(gatesOf('p2', p2Sw, p2Med).every((g) => g.pass), true);
  assert.equal(targetAchievementOf('p2', p2Sw, p2Med).achieved, false);

  const p2Full = { base: [p2(120, 0, 8)], changed: [p2(120, 0, 8)] };
  assert.equal(targetAchievementOf('p2', p2Full, mediansOf('p2', p2Full.base, p2Full.changed)).achieved, true);

  // P3 noisy-base A/B pass (changed=[4,5,5]) does NOT claim P3 0-underrun target achieved
  const p3Noisy = { base: [p3(4), p3(2), p3(5)], changed: [p3(4), p3(5), p3(5)] };
  const p3NoisyMed = mediansOf('p3', p3Noisy.base, p3Noisy.changed);
  assert.equal(gatesOf('p3', p3Noisy, p3NoisyMed).every((g) => g.pass), true);
  assert.equal(targetAchievementOf('p3', p3Noisy, p3NoisyMed).achieved, false);

  // P3 clean zero-underrun run achieves P3 product target
  const p3Clean = { base: [p3(0), p3(0), p3(0)], changed: [p3(0), p3(0), p3(0)] };
  assert.equal(targetAchievementOf('p3', p3Clean, mediansOf('p3', p3Clean.base, p3Clean.changed)).achieved, true);

  // summarizeAb (wired directly into tools/ab/run.mjs) keeps regression pass independent from targetAchievement
  const abSummary = summarizeAb('p2', p2Sw);
  assert.equal(abSummary.pass, true);
  assert.equal(abSummary.regressionPass, true);
  assert.equal(abSummary.targetAchievement.achieved, false);

  const abP3Noisy = summarizeAb('p3', p3Noisy);
  assert.equal(abP3Noisy.pass, true);
  assert.equal(abP3Noisy.regressionPass, true);
  assert.equal(abP3Noisy.targetAchievement.achieved, false);

  const abRunSrc = fs.readFileSync(path.join(repo, 'tools', 'ab', 'run.mjs'), 'utf8');
  assert.match(abRunSrc, /summarizeAb/);
  assert.match(abRunSrc, /targetAchievement/);
});

test('p2: tightened anti-ratchet gates (0.95x FPS, 1.10x p95 latency, >= 10 FPS floor)', () => {
  assert.equal(MIN_WINDOW_FPS_FLOOR, 10);
  const good = { base: [p2(20, 50, 70), p2(20, 50, 70)], changed: [p2(19.2, 50, 76), p2(19.2, 50, 76)] };
  const gGood = gatesOf('p2', good, mediansOf('p2', good.base, good.changed));
  assert.equal(gateNamed(gGood, 'minWindowFps').pass, true);
  assert.equal(gateNamed(gGood, 'inputToPresentMsP95').pass, true);

  const fpsDrop = { base: [p2(20, 50, 70)], changed: [p2(18.5, 50, 70)] };
  assert.equal(gateNamed(gatesOf('p2', fpsDrop, mediansOf('p2', fpsDrop.base, fpsDrop.changed)), 'minWindowFps').pass, false);

  const belowFloor = { base: [p2(8, 50, 70)], changed: [p2(8, 50, 70)] };
  assert.equal(gateNamed(gatesOf('p2', belowFloor, mediansOf('p2', belowFloor.base, belowFloor.changed)), 'minWindowFps').pass, false);

  const latRegress = { base: [p2(20, 50, 70)], changed: [p2(20, 50, 80)] };
  assert.equal(gateNamed(gatesOf('p2', latRegress, mediansOf('p2', latRegress.base, latRegress.changed)), 'inputToPresentMsP95').pass, false);
});
