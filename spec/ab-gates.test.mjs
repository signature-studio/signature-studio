import { test } from 'node:test';
import assert from 'node:assert/strict';
import { median, mediansOf, gatesOf, NOISE_BAND, MIN_WINDOW_FPS_FLOOR } from '../tools/ab/gates.mjs';

const p3 = (underrunDelta, extra = {}) => ({ error: null, playing: true, underrunDelta, last60sUnderruns: 0, inputRateOk: true, nonSilentDelta: 100, pcmRepeat8192: 0, engineLateWriteLost: 0, ...extra });
const p2 = (minWindowFps, inputDropped, p95 = 70) => ({ error: null, inputRateOk: true, minWindowFps, inputToPresentMsP95: p95, inputDropped });
const gateNamed = (gates, part) => gates.find((g) => g.name.includes(part));

test('median: middle value, mean of two middle values, null for missing/empty', () => {
  assert.equal(median([3, 1, 2]), 2);
  assert.equal(median([4, 1, 3, 2]), 2.5);
  assert.equal(median([1, null, 2]), null);
  assert.equal(median([]), null);
});

test('medians keep base/changed medians and baseMax', () => {
  const m = mediansOf('p3', [p3(1), p3(0), p3(1)], [p3(0), p3(0), p3(0)]);
  assert.equal(m.base.underrunDelta, 1);
  assert.equal(m.changed.underrunDelta, 0);
  assert.equal(m.baseMax.underrunDelta, 1);
  assert.deepEqual(m.underrunDelta, { base: 1, after: 0 });
  const q = mediansOf('p2', [p2(14.5, 58)], [p2(15.9, 78)]);
  assert.deepEqual(q.inputDropped, { base: 58, after: 78 });
  assert.equal(q.changed.minWindowFps, 15.9);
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

test('p3: tightened noise band (NOISE_BAND = 2) catches small underrun regressions', () => {
  assert.equal(NOISE_BAND, 2);
  const byKey = {
    underrunDelta: (v) => p3(v),
    last60sUnderruns: (v) => p3(0, { last60sUnderruns: v }),
  };
  const cases = [
    ['base 4,2,5 and changed 4,5,5 pass', [4, 2, 5], [4, 5, 5], true],
    ['base 0,0,0 and changed 2,2,2 pass (within band 2)', [0, 0, 0], [2, 2, 2], true],
    ['base 0,0,0 and changed 3,3,3 fail (exceeds band 2)', [0, 0, 0], [3, 3, 3], false],
    ['base 4,4,4 and changed 7,7,7 fail (exceeds 4+2)', [4, 4, 4], [7, 7, 7], false],
  ];
  for (const [key, make] of Object.entries(byKey)) {
    for (const [, base, changed, pass] of cases) {
      const runs = { base: base.map(make), changed: changed.map(make) };
      assert.equal(gateNamed(gatesOf('p3', runs, mediansOf('p3', runs.base, runs.changed)), key).pass, pass);
    }
    const emptyBase = { base: [], changed: [make(0), make(0), make(0)] };
    assert.equal(gateNamed(gatesOf('p3', emptyBase, mediansOf('p3', emptyBase.base, emptyBase.changed)), key).pass, false);
    const nullChanged = { base: [make(0), make(0), make(0)], changed: [make(null), make(0), make(0)] };
    assert.equal(gateNamed(gatesOf('p3', nullChanged, mediansOf('p3', nullChanged.base, nullChanged.changed)), key).pass, false);
  }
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
