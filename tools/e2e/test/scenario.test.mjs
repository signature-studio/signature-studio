// The registry of scenarios (lib/scenario.mjs) and the run's plan (lib/plan.mjs): what a scenario must declare, the shards, the budget, the displays and the acceptance.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import { registerHooks } from 'node:module';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { AREAS, DEFERRED_PROMOTED_SCENARIOS, GATING_ALLOWED_MARKS, GATING_AREAS, GATING_MARKED_FILES, PROMOTED_GATING_AREAS, REQUIRED_GATING_SCENARIOS, TIER1_DISPLAYS, areaOf, checkGatingMarks, checkMark, checkMarks, defineScenario, freezeGatingRequiredExports, isAllowedGatingSuppression, legacyScenario, marksOf, runOrder, shardOf, sortById, startOf, stripGatingMarkLines, verifyGatingScenarioFiles } from '../lib/scenario.mjs';
import { budgetClock, displayRows, parseArgs, parseBudget, parseRepeat, parseShard, planScenarios, rowPasses, rowsFor, scenarioPasses } from '../lib/plan.mjs';

const ok = { kind: 'scenario', run: () => ({ ok: true }) };
const sc = (id, extra = {}) => defineScenario({ id, run: ok.run, ...extra });

test('the 13 areas are the ones the issue names', () => {
  assert.deepEqual(AREAS, ['page', 'input', 'file', 'menus', 'windows', 'audio', 'settings', 'plugins', 'topbar', 'resilience', 'visual', 'perf', 'delivery']);
});

test('defineScenario takes the id, the area from it, and defaults displays and expectFail', () => {
  const s = sc('page/canvas-fills-viewport', { covers: ['page/module/resize'] });
  assert.equal(s.area, 'page');
  assert.deepEqual(s.covers, ['page/module/resize']);
  assert.deepEqual(s.displays, ['4k-dpr1', '4k-random']);
  assert.equal(s.expectFail, null);
  assert.equal(s.kind, 'scenario');
});

test('defineScenario rejects a bad id, an unknown area, a cover of no area, a repeated cover and a bad mark', () => {
  assert.throws(() => sc('Page/x'), /scenario id/);
  assert.throws(() => sc('nope/x'), /area nope/);
  assert.throws(() => sc('page/x', { covers: ['page'] }), /cover/);
  assert.throws(() => sc('page/x', { covers: ['page/module/a', 'page/module/a'] }), /repeats/);
  assert.throws(() => sc('page/x', { expectFail: '1421' }), /expectFail/);
  assert.throws(() => sc('page/x', { displays: [] }), /displays/);
  assert.throws(() => sc('page/x', { run: 1 }), /run/);
});

test('an expectFail mark is null, #<number> or new', () => {
  assert.equal(checkMark(null), null);
  assert.equal(checkMark('#1421'), '#1421');
  assert.equal(checkMark('new'), 'new');
  assert.throws(() => checkMark('#abc'));
});

test('a list of marks: each is a mark; checkMarks refuses an issue outside the allowed list, and takes new', () => {
  assert.deepEqual(checkMark(['#1395', '#1419']), ['#1395', '#1419']);
  assert.throws(() => checkMark([]), /empty/);
  assert.throws(() => checkMark(['#1', 'x']), /expectFail/);
  assert.deepEqual(marksOf(null), []);
  assert.deepEqual(marksOf('#1'), ['#1']);
  assert.deepEqual(marksOf(['#1', '#2']), ['#1', '#2']);
  assert.throws(() => checkMarks([{ name: 'a', expectFail: '#1' }], ['#1502']), /allowed/);
  checkMarks([{ name: 'b', expectFail: ['#1502', 'new'] }, { name: 'c', expectFail: null }], ['#1502']);
  checkMarks([{ name: 'd', expectFail: 'new' }], null);
});

test('areaOf reads the area of a scenario ID or a feature ID', () => {
  assert.equal(areaOf('menus/item/file-1'), 'menus');
  assert.equal(areaOf('smoke/x'), null);
  assert.equal(areaOf('nothing'), null);
});

test('a legacy scenario keeps its name and runs in a page of its own', () => {
  const l = legacyScenario({ name: 'file-open-demo', expectFail: '#1421', run: () => ({ ok: true }) });
  assert.equal(l.kind, 'legacy');
  assert.equal(l.id, 'file-open-demo');
  assert.equal(l.expectFail, '#1421');
  assert.deepEqual(l.displays, ['4k-dpr1', '4k-dpr2', '4k-random']);
  assert.equal(l.area, 'smoke');
  assert.equal(legacyScenario({ name: 'browser-face-tabs', expectFail: null, run: () => ({ ok: true }) }, 'browser-face').area, 'browser-face');
});

test('a legacy scenario names the features it checks in covers (none by default); a bad or repeated one is refused', () => {
  const run = () => ({ ok: true });
  assert.deepEqual(legacyScenario({ name: 'x', run }).covers, []);
  assert.deepEqual(legacyScenario({ name: 'x', run, covers: ['windows/piano/riff'] }, 'regression').covers, ['windows/piano/riff']);
  assert.throws(() => legacyScenario({ name: 'x', run, covers: ['riff'] }), /cover/);
  assert.throws(() => legacyScenario({ name: 'x', run, covers: ['windows/piano/riff', 'windows/piano/riff'] }), /repeats/);
  assert.throws(() => legacyScenario({ name: 'x', run, covers: 'windows/piano/riff' }), /covers/);
});

test('a legacy scenario may declare its displays (the names it is calibrated at); a bad list is refused', () => {
  const run = () => ({ ok: true });
  assert.deepEqual(legacyScenario({ name: 'x', run, displays: ['4k-dpr1', '4k-dpr2'] }).displays, ['4k-dpr1', '4k-dpr2']);
  assert.throws(() => legacyScenario({ name: 'x', run, displays: [] }), /displays/);
  assert.throws(() => legacyScenario({ name: 'x', run, displays: '4k-dpr1' }), /displays/);
});

test('a legacy scenario keeps its beforeLoad (the permission and the counter are set before the page loads)', () => {
  const beforeLoad = async () => {};
  const l = legacyScenario({ name: 'clipboard-no-toast', expectFail: null, beforeLoad, run: () => ({ ok: true }) });
  assert.equal(l.beforeLoad, beforeLoad);
});

test('the smoke set keeps the beforeLoad of its two clipboard scenarios as legacy scenarios', async () => {
  const smoke = (await import('../scenarios/smoke/index.mjs')).default;
  assert.deepEqual(smoke.filter((s) => s.beforeLoad).map((s) => s.name).sort(), ['clipboard-load-permission', 'clipboard-no-toast']);
  for (const s of smoke) assert.equal(legacyScenario(s).beforeLoad, s.beforeLoad, s.name);
});

test('shards are deterministic: the sorted index modulo n', () => {
  const list = ['page/c', 'page/a', 'page/b', 'page/d', 'page/e'].map((id) => ({ id }));
  assert.deepEqual(shardOf(list, 1, 2).map((s) => s.id), ['page/a', 'page/c', 'page/e']);
  assert.deepEqual(shardOf(list, 2, 2).map((s) => s.id), ['page/b', 'page/d']);
});

test('planScenarios sorts, shards, repeats and filters by ID or name', () => {
  const all = [{ id: 'page/b', name: 'page/b' }, { id: 'page/a', name: 'page/a' }, { id: 'old-name', name: 'old-name' }];
  assert.deepEqual(planScenarios(all, { only: ['old-name'] }).map((p) => p.sc.id), ['old-name']);
  assert.deepEqual(planScenarios(all, { only: ['page/b'] }).map((p) => p.sc.id), ['page/b']);
  const rep = planScenarios(all, { shard: { i: 1, n: 1 }, repeat: 2 });
  assert.deepEqual(rep.map((p) => `${p.sc.id}#${p.repeat}`), ['old-name#1', 'page/a#1', 'page/b#1', 'old-name#2', 'page/a#2', 'page/b#2']);
  assert.throws(() => planScenarios(all, { only: ['nope'] }), /--only/);
});

test('the run order: the visual scenarios that start in the same theme and language run one after another; the others keep their order', () => {
  assert.deepEqual(startOf('visual/theme-ash-golden'), { theme: 'ash', language: '' });
  assert.deepEqual(startOf('visual/theme-light-cherry-black'), { theme: 'light-cherry', language: '' });
  assert.deepEqual(startOf('visual/text-language-fr'), { theme: '', language: 'fr' });
  assert.deepEqual(startOf('visual/language-zh-topbar'), { theme: '', language: 'zh' });
  assert.deepEqual(startOf('page/canvas-fills-viewport'), { theme: '', language: '' });
  const list = sortById(['visual/theme-dark-text', 'visual/language-fr-topbar', 'visual/window-tmidiform-golden', 'visual/theme-dark-edge', 'visual/theme-ash-golden'].map((id) => ({ id })));
  assert.deepEqual(runOrder(list).map((s) => s.id), ['visual/window-tmidiform-golden', 'visual/language-fr-topbar', 'visual/theme-ash-golden', 'visual/theme-dark-edge', 'visual/theme-dark-text']);
  const page = ['page/b', 'page/a'].map((id) => ({ id }));
  assert.deepEqual(runOrder(page).map((s) => s.id), ['page/b', 'page/a']);
});

test('arguments: pairs, the list flag, and the errors', () => {
  assert.deepEqual(parseArgs(['--area', 'page', '--list', '--shard', '1/2']), { area: 'page', list: true, shard: '1/2' });
  assert.throws(() => parseArgs(['page']), /unexpected/);
  assert.throws(() => parseArgs(['--area']), /needs a value/);
});

test('budgets: s, m and h', () => {
  assert.equal(parseBudget('40m'), 2400000);
  assert.equal(parseBudget('90s'), 90000);
  assert.equal(parseBudget('2h'), 7200000);
  assert.throws(() => parseBudget('40'), /budget/);
  assert.throws(() => parseBudget('4x'), /budget/);
});

test('the budget clock: expired once the budget has passed', () => {
  let t = 1000;
  const c = budgetClock(500, () => t);
  assert.equal(c.expired(), false);
  t = 1500;
  assert.equal(c.expired(), true);
  assert.equal(budgetClock(null, () => t).expired(), false);
});

test('shard and repeat arguments', () => {
  assert.deepEqual(parseShard('2/3'), { i: 2, n: 3 });
  assert.throws(() => parseShard('3/2'), /shard/);
  assert.throws(() => parseShard('0/2'), /shard/);
  assert.equal(parseRepeat('3'), 3);
  assert.throws(() => parseRepeat('0'), /repeat/);
});

test('displays: the three names and dpr:<number>, the CSS size of 3840 x 2160 at the DPR', () => {
  assert.deepEqual(displayRows('4k-dpr1'), [{ name: '4k-dpr1', dpr: 1, cssWidth: 3840, cssHeight: 2160 }]);
  assert.deepEqual(displayRows('4k-dpr2'), [{ name: '4k-dpr2', dpr: 2, cssWidth: 1920, cssHeight: 1080 }]);
  assert.deepEqual(displayRows('dpr:1.25'), [{ name: 'dpr:1.25', dpr: 1.25, cssWidth: 3072, cssHeight: 1728 }]);
  assert.deepEqual(displayRows('4k-random', () => 0).map((r) => r.dpr), [1.01, 1.01]);
  assert.throws(() => displayRows('dpr:9'), /DPR/);
  assert.throws(() => displayRows('8k'), /no display/);
});

test('rowPasses: a passing row, a skipped scenario, a failing one, and a mark scenario', () => {
  const good = { servedHeadersMatch: true, accessGate: true, error: null, scenarios: [{ ok: true, expectFail: null, pageErrors: 0, consoleErrors: 0, stuckToasts: 0, failedRequests: 0 }] };
  assert.equal(rowPasses(good, 1), true);
  assert.equal(rowPasses({ ...good, scenarios: [{ ...good.scenarios[0], skipped: true }] }, 1), false);
  assert.equal(rowPasses({ ...good, scenarios: [{ ...good.scenarios[0], ok: false }] }, 1), false);
  assert.equal(rowPasses({ ...good, scenarios: [{ ...good.scenarios[0], ok: false, expectFail: '#1406' }] }, 1), true);
  assert.equal(rowPasses(good, 2), false);
});

test('--only with area IDs takes the areas of the IDs (no --area, no --scenarios)', async () => {
  const { areasOfOnly } = await import('../lib/plan.mjs');
  assert.deepEqual(areasOfOnly(['file/open-shows-opfs-window', 'file/save-shows-opfs-window', 'page/canvas-fills-viewport']), ['file', 'page']);
  assert.equal(areasOfOnly(['file-open-demo']), null);
  assert.equal(areasOfOnly(['file-open-demo', 'file/open-box-shows']), null);
  assert.equal(areasOfOnly(['nope/x']), null);
  assert.equal(areasOfOnly([]), null);
});

test('Wave 35a (C-03): runtime freezing & locked GATING_ALLOWED_MARKS enforce smoke/regression suppressions across loadLegacySet, planScenarios, scenarioPasses, and judge.jq', async () => {
  // 1. defineScenario and legacyScenario return frozen objects & frozen mark arrays (post-creation writes throw TypeError)
  const def = defineScenario({ id: 'page/frozen-check', expectFail: ['#1395', 'new'], expectStop: ['#1395'], run: ok.run });
  assert.equal(Object.isFrozen(def), true);
  assert.equal(Object.isFrozen(def.expectFail), true);
  assert.equal(Object.isFrozen(def.expectStop), true);
  assert.throws(() => { def.expectFail = null; }, TypeError);
  assert.throws(() => { def.expectFail.push('#9999'); }, TypeError);

  const leg = legacyScenario({ name: 'opfs-file-open', expectFail: null, run: ok.run }, 'smoke');
  assert.equal(Object.isFrozen(leg), true);
  assert.throws(() => { leg.expectFail = 'new'; }, TypeError);

  // 2. Real loadLegacySet('smoke') and loadLegacySet('regression') pass on main (even without playwright installed) and every scenario is frozen
  registerHooks({
    resolve(specifier, context, nextResolve) {
      if (specifier === 'playwright') {
        try {
          return nextResolve(specifier, context);
        } catch {
          return { shortCircuit: true, url: 'data:text/javascript,export const chromium = {};' };
        }
      }
      return nextResolve(specifier, context);
    },
  });
  const { computeSharedTelemetry, loadArea, loadLegacySet, orderRowItems } = await import('../run.mjs');
  // S-05: runRow orders atStartup -> legacy -> area scenarios; shared telemetry strictly fails closed on 0-delta presents (presentFps: 0) and handles reloads
  const ord = orderRowItems([
    { sc: { id: 'delivery/a', kind: 'scenario', atStartup: false } },
    { sc: { id: 'opfs-file-open', kind: 'legacy', atStartup: false } },
    { sc: { id: 'windows/start', kind: 'scenario', atStartup: true } },
    { sc: { id: 'page/b', kind: 'scenario', atStartup: false } },
  ]);
  assert.deepEqual(ord.map((x) => x.sc.id), ['windows/start', 'opfs-file-open', 'delivery/a', 'page/b']);
  const zeroDelta = computeSharedTelemetry({ presents: 120, lateWriteLost: 2, timeOrigin: 1000 }, { presents: 120, lateWriteLost: 2, postIdleLateWriteLost: 0, timeOrigin: 1000 }, 0.05);
  assert.deepEqual(zeroDelta, { reloaded: false, canvasPresentedFrames: 0, presentFps: 0, engineLateWriteLost: 0 });
  const liveDelta = computeSharedTelemetry({ presents: 120, lateWriteLost: 2, timeOrigin: 1000 }, { presents: 121, lateWriteLost: 2, postIdleLateWriteLost: 0, timeOrigin: 1000 }, 0.5);
  assert.deepEqual(liveDelta, { reloaded: false, canvasPresentedFrames: 1, presentFps: 2, engineLateWriteLost: 0 });
  const neverPresented = computeSharedTelemetry({ presents: 0, lateWriteLost: 0, timeOrigin: 1000 }, { presents: 0, lateWriteLost: 0, postIdleLateWriteLost: 0, timeOrigin: 1000 }, 1);
  assert.equal(neverPresented.presentFps, 0);
  const reloadedOk = computeSharedTelemetry({ presents: 500, lateWriteLost: 0, timeOrigin: 1000 }, { presents: 80, lateWriteLost: 3, postIdleLateWriteLost: 0, timeOrigin: 2000 }, 40);
  assert.deepEqual(reloadedOk, { reloaded: true, canvasPresentedFrames: 80, presentFps: 2, engineLateWriteLost: 0 });
  const reloadedZero = computeSharedTelemetry({ presents: 500, lateWriteLost: 0, timeOrigin: 1000 }, { presents: 0, lateWriteLost: 0, postIdleLateWriteLost: 0, timeOrigin: 2000 }, 40);
  assert.equal(reloadedZero.presentFps, 0);
  const smoke = await loadLegacySet('smoke');
  const regression = await loadLegacySet('regression');
  const delivery = await loadArea('delivery');
  const page = await loadArea('page');
  assert.deepEqual(PROMOTED_GATING_AREAS, ['delivery', 'page']);
  assert.deepEqual(GATING_AREAS, ['smoke', 'regression', 'delivery', 'page']);
  assert.deepEqual(TIER1_DISPLAYS, ['4k-dpr1', '4k-dpr2']);
  const isTier1 = (sc) => sc.displays.some((disp) => TIER1_DISPLAYS.includes(disp));
  const deliveryTier1 = delivery.filter(isTier1);
  const pageTier1 = page.filter(isTier1);
  assert.equal(deliveryTier1.length, Object.keys(REQUIRED_GATING_SCENARIOS.delivery).length + Object.keys(DEFERRED_PROMOTED_SCENARIOS.delivery).length);
  assert.equal(pageTier1.length, Object.keys(REQUIRED_GATING_SCENARIOS.page).length + Object.keys(DEFERRED_PROMOTED_SCENARIOS.page).length);
  for (const [area, list] of [['delivery', delivery], ['page', page]]) {
    const byId = new Map(list.map((s) => [s.id, s]));
    const req = new Set(Object.keys(REQUIRED_GATING_SCENARIOS[area]));
    const def = new Set(Object.keys(DEFERRED_PROMOTED_SCENARIOS[area]));
    for (const id of req) assert.equal(isTier1(byId.get(id)), true, `${area}: pinned ${id} must declare a Tier-1 display`);
    for (const id of def) assert.equal(req.has(id), false, `${area}: ${id} cannot be both required and deferred`);
  }
  assert.equal(smoke.length, 17 + Object.keys(REQUIRED_GATING_SCENARIOS.delivery).length + Object.keys(REQUIRED_GATING_SCENARIOS.page).length);
  assert.equal(smoke.some((s) => Object.hasOwn(DEFERRED_PROMOTED_SCENARIOS.page, s.id)), false);
  assert.equal(smoke.every((s) => s.area === 'smoke' || isTier1(s)), true, 'every promoted smoke scenario must declare a Tier-1 display');
  assert.ok(regression.length >= 25);
  for (const s of [...smoke, ...regression]) {
    assert.equal(Object.isFrozen(s), true, `${s.area}/${s.name} must be frozen`);
    assert.throws(() => { s.expectFail = '#9999'; }, TypeError);
  }
  assert.equal(Object.keys(GATING_ALLOWED_MARKS.smoke).length, 0);
  assert.equal(Object.keys(GATING_ALLOWED_MARKS.delivery).length, 0);
  assert.equal(Object.keys(GATING_ALLOWED_MARKS.page).length, 0);
  assert.doesNotThrow(() => planScenarios(smoke));
  assert.doesNotThrow(() => planScenarios(regression));
  // Promoted areas populate both Tier-1 smoke display rows (4k-dpr1 includes smoke+delivery+page; 4k-dpr2 includes smoke+page)
  const smokeDpr1 = rowsFor('4k-dpr1', planScenarios(smoke))[0].items;
  const smokeDpr2 = rowsFor('4k-dpr2', planScenarios(smoke))[0].items;
  assert.equal(smokeDpr1.filter((x) => x.sc.area === 'delivery').length, 47);
  assert.equal(smokeDpr1.filter((x) => x.sc.area === 'page').length, 61);
  assert.equal(smokeDpr2.filter((x) => x.sc.area === 'page').length, 2);

  // 3. Every dynamic/obfuscated JS mutation (bracket write, destructuring, for-of, getter, Object.fromEntries, 'new', duplicate name) is caught at runtime
  const p = 'expect';
  const dynBracket = { name: 'opfs-file-open', expectFail: null, run: ok.run };
  dynBracket[p + 'Fail'] = 'new';
  assert.throws(() => checkGatingMarks('smoke', [legacyScenario(dynBracket, 'smoke')]), /unauthorized suppression/);

  const dynDestruct = { name: 'opfs-file-open', expectFail: null, run: ok.run };
  [dynDestruct[p + 'Fail']] = [['#9999']];
  assert.throws(() => checkGatingMarks('smoke', [legacyScenario(dynDestruct, 'smoke')]), /unauthorized suppression/);

  const dynForOf = { name: 'opfs-file-open', expectFail: null, run: ok.run };
  for (dynForOf[p + 'Fail'] of [['#9999']]) { /* assign via for-of */ }
  assert.throws(() => checkGatingMarks('smoke', [legacyScenario(dynForOf, 'smoke')]), /unauthorized suppression/);

  const dynFromEntries = Object.fromEntries([['name', 'opfs-file-open'], [p + 'Fail', '#9999'], ['run', ok.run]]);
  assert.throws(() => checkGatingMarks('smoke', [legacyScenario(dynFromEntries, 'smoke')]), /unauthorized suppression/);

  const dynGetter = { name: 'hidpi-edge-and-text', run: ok.run };
  Object.defineProperty(dynGetter, 'expectFail', { enumerable: true, get: () => '#9999' });
  assert.throws(() => checkGatingMarks('regression', [legacyScenario(dynGetter, 'regression')]), /unauthorized suppression/);

  // One-shot getter returning null on first read and '#9999' on second read is evaluated ONCE and frozen into plain data property
  let reads = 0;
  const flipGetter = { name: 'opfs-file-open', run: ok.run };
  Object.defineProperty(flipGetter, 'expectFail', { enumerable: true, get: () => (reads++ === 0 ? null : '#9999') });
  const frozenFlip = legacyScenario(flipGetter, 'smoke');
  assert.equal(frozenFlip.expectFail, null);
  assert.equal(frozenFlip.expectFail, null);

  // 'new' and closed '#1386' are rejected on smoke and on unmarked regression scenarios (including now-unmarked chord-progression-start)
  assert.throws(() => checkGatingMarks('smoke', [legacyScenario({ name: 'opfs-file-open', expectFail: 'new', run: ok.run }, 'smoke')]), /unauthorized suppression/);
  assert.throws(() => checkGatingMarks('regression', [legacyScenario({ name: 'hidpi-edge-and-text', expectFail: 'new', run: ok.run }, 'regression')]), /unauthorized suppression/);
  assert.throws(() => checkGatingMarks('regression', [legacyScenario({ name: 'chord-progression-start', expectFail: 'new', run: ok.run }, 'regression')]), /unauthorized suppression/);
  assert.throws(() => checkGatingMarks('regression', [legacyScenario({ name: 'chord-progression-start', expectFail: '#1386', run: ok.run }, 'regression')]), /unauthorized suppression/);

  // Duplicate scenario name spoofing an allowlisted regression scenario is rejected
  assert.throws(
    () => checkGatingMarks('regression', [
      legacyScenario({ name: 'language-switch-all-7', expectFail: 'new', run: ok.run }, 'regression'),
      legacyScenario({ name: 'language-switch-all-7', expectFail: 'new', run: ok.run }, 'regression'),
    ]),
    /duplicate scenario name/,
  );

  // Shrinking allowlisted regression marks stays allowed while closed #1395 and expectStop are rejected (E2E-04)
  assert.equal(isAllowedGatingSuppression('regression', 'language-switch-all-7', ['new'], null), true);
  assert.equal(isAllowedGatingSuppression('regression', 'language-switch-all-7', null, null), true);
  assert.equal(isAllowedGatingSuppression('regression', 'chord-progression-start', null, null), true);
  assert.equal(isAllowedGatingSuppression('regression', 'language-switch-all-7', '#1395', '#1395'), false);
  assert.equal(isAllowedGatingSuppression('regression', 'language-switch-all-7', 'new', 'new'), false);
  assert.equal(isAllowedGatingSuppression('regression', 'language-switch-all-7', ['new', 'new'], null), false);

  // 4. scenarioPasses, rowPasses, planScenarios, and judge.jq independently reject unauthorized gating suppressions
  const mkGatingRes = (area, name, extra = {}) => ({
    id: name, name, area, ok: false, expectFail: null, expectStop: null,
    pageErrors: 0, consoleErrors: 0, stuckToasts: 0, failedRequests: 0,
    dprOk: true, error: null, startStalls: 0, engineLateWriteLost: 0, engineStops: 0, engineStuckRunning: false,
    ...extra,
  });
  const unauthSmoke = mkGatingRes('smoke', 'opfs-file-open', { expectFail: 'new' });
  const unauthDelivery = mkGatingRes('delivery', 'delivery/access-valid-token', { expectFail: 'new' });
  const unauthPage = mkGatingRes('page', 'page/canvas-fills-viewport', { expectFail: '#9999' });
  const unauthReg = mkGatingRes('regression', 'hidpi-edge-and-text', { expectFail: '#9999' });
  const okRegShrink = mkGatingRes('regression', 'language-switch-all-7', { expectFail: 'new' });
  const staleRegPass = mkGatingRes('regression', 'language-switch-all-7', { ok: true, expectFail: 'new' });
  assert.equal(scenarioPasses(unauthSmoke), false);
  assert.equal(scenarioPasses(unauthDelivery), false);
  assert.equal(scenarioPasses(unauthPage), false);
  assert.equal(scenarioPasses(unauthReg), false);
  assert.equal(scenarioPasses(okRegShrink), true);
  assert.equal(scenarioPasses(staleRegPass), false);
  assert.throws(() => planScenarios([legacyScenario({ name: 'opfs-file-open', expectFail: 'new', run: ok.run }, 'smoke')]), /unauthorized suppression/);
  assert.throws(() => planScenarios([defineScenario({ id: 'delivery/access-valid-token', expectFail: 'new', run: ok.run })]), /unauthorized suppression/);
  assert.throws(() => planScenarios([defineScenario({ id: 'page/canvas-fills-viewport', expectFail: '#9999', run: ok.run })]), /unauthorized suppression/);

  const judgeJq = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'judge.jq');
  const runJq = (scenarios) =>
    spawnSync('jq', ['-e', '-s', '-f', judgeJq], {
      input: JSON.stringify({ servedHeadersMatch: true, accessGate: true, error: null, display: { achievedFps: 60, presentFps: 60 }, scenarios }) + '\n',
      encoding: 'utf8',
    });
  const jqVer = spawnSync('jq', ['--version'], { stdio: 'ignore' });
  assert.equal(jqVer.status, 0, 'jq is required for judge.jq gating verification');
  assert.notEqual(runJq([unauthSmoke]).status, 0, 'judge.jq must reject smoke expectFail');
  assert.notEqual(runJq([unauthDelivery]).status, 0, 'judge.jq must reject promoted delivery expectFail');
  assert.notEqual(runJq([unauthPage]).status, 0, 'judge.jq must reject promoted page expectFail');
  assert.notEqual(runJq([unauthReg]).status, 0, 'judge.jq must reject unauthorized regression expectFail');
  assert.equal(runJq([okRegShrink]).status, 0, 'judge.jq must allow shrunk allowlisted regression mark');
  assert.notEqual(runJq([staleRegPass]).status, 0, 'judge.jq must fail closed on stale expectFail passing ok: true');
  assert.notEqual(runJq([okRegShrink, { ...okRegShrink }]).status, 0, 'judge.jq must reject duplicate gating scenario name');
  const okDelivery = mkGatingRes('delivery', 'delivery/access-valid-token', { ok: true });
  assert.equal(runJq([okDelivery]).status, 0, 'judge.jq must accept clean promoted delivery scenario');
  assert.notEqual(runJq([okDelivery, { ...okDelivery }]).status, 0, 'judge.jq must reject duplicate promoted delivery scenario name');

  // 5. Required set exact file-path pinning (REQUIRED_GATING_SCENARIOS) & marked-file identity/body SHA-256 (GATING_MARKED_FILES)
  assert.equal(Object.keys(REQUIRED_GATING_SCENARIOS.smoke).length, 17);
  assert.equal(Object.keys(REQUIRED_GATING_SCENARIOS.regression).length, 25);
  assert.equal(Object.keys(REQUIRED_GATING_SCENARIOS.delivery).length, 47);
  assert.equal(Object.keys(REQUIRED_GATING_SCENARIOS.page).length, 61);
  assert.equal(Object.keys(DEFERRED_PROMOTED_SCENARIOS.page).length, 3);
  assert.throws(
    () => checkGatingMarks('regression', regression.filter((s) => s.name !== 'hidpi-edge-and-text')),
    /missing required gating scenario "hidpi-edge-and-text"/,
  );
  assert.throws(
    () => checkGatingMarks('smoke', smoke.filter((s) => s.area === 'smoke' && s.name !== 'opfs-file-open')),
    /missing required gating scenario "opfs-file-open"/,
  );
  assert.throws(
    () => checkGatingMarks('delivery', delivery.filter((s) => s.name !== 'delivery/access-valid-token')),
    /missing required gating scenario "delivery\/access-valid-token"/,
  );
  assert.throws(
    () => checkGatingMarks('page', page.filter((s) => s.name !== 'page/canvas-fills-viewport')),
    /missing required gating scenario "page\/canvas-fills-viewport"/,
  );
  // Adding a brand-new unmarked r26 scenario alongside all 25 required regression scenarios stays allowed
  assert.doesNotThrow(() => checkGatingMarks('regression', [...regression, legacyScenario({ name: 'r26-new-check', expectFail: null, run: ok.run }, 'regression')]));

  // Pre-freezing freezes EVERY required gating scenario export (both unmarked r01 and marked r11) before index.mjs runs,
  // and substituting ANY different object/file under a required name (marked or unmarked!) fails pinned module identity (===).
  const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
  const r01RealMod = await import(pathToFileURL(path.resolve(repoRoot, REQUIRED_GATING_SCENARIOS.regression['hidpi-edge-and-text'])).href);
  const r11RealMod = await import(pathToFileURL(path.resolve(repoRoot, GATING_MARKED_FILES.regression['language-switch-all-7'].file)).href);
  assert.ok(Object.isFrozen(r01RealMod.default), 'loadLegacySet must freeze unmarked required scenario exports before index.mjs runs');
  assert.ok(Object.isFrozen(r11RealMod.default), 'loadLegacySet must freeze marked required scenario exports before index.mjs runs');
  assert.throws(() => { r01RealMod.default.run = ok.run; }, TypeError);
  assert.throws(() => { r11RealMod.default.run = ok.run; }, TypeError);

  // Substituting an unmarked counterfeit under 'language-switch-all-7' (replacing #1395 with a passing fake!) MUST fail closed
  const counterfeitUnmarkedR11 = { name: 'language-switch-all-7', expectFail: null, run: ok.run };
  await assert.rejects(
    () => verifyGatingScenarioFiles(repoRoot, 'regression', [counterfeitUnmarkedR11], [legacyScenario(counterfeitUnmarkedR11, 'regression')], { requireAll: false }),
    /required scenario "language-switch-all-7" does not match pinned module export/,
  );
  // Substituting an unmarked counterfeit under 'hidpi-edge-and-text' MUST fail closed
  const counterfeitUnmarkedR01 = { name: 'hidpi-edge-and-text', expectFail: null, run: ok.run };
  await assert.rejects(
    () => verifyGatingScenarioFiles(repoRoot, 'regression', [counterfeitUnmarkedR01], [legacyScenario(counterfeitUnmarkedR01, 'regression')], { requireAll: false }),
    /required scenario "hidpi-edge-and-text" does not match pinned module export/,
  );
  // Substituting a marked counterfeit under 'language-switch-all-7' MUST fail closed
  const counterfeitMarkedR11 = { name: 'language-switch-all-7', expectFail: 'new', run: ok.run };
  await assert.rejects(
    () => verifyGatingScenarioFiles(repoRoot, 'regression', [counterfeitMarkedR11], [legacyScenario(counterfeitMarkedR11, 'regression')], { requireAll: false }),
    /does not match pinned module export/,
  );
  // Substituting a different object for a smoke or promoted delivery/page scenario MUST fail closed
  const counterfeitSmoke = { name: 'opfs-file-open', expectFail: null, run: ok.run };
  await assert.rejects(
    () => verifyGatingScenarioFiles(repoRoot, 'smoke', [counterfeitSmoke], [legacyScenario(counterfeitSmoke, 'smoke')], { requireAll: false }),
    /required scenario "opfs-file-open" does not match pinned module export/,
  );
  const counterfeitDelivery = defineScenario({ id: 'delivery/access-valid-token', run: ok.run });
  await assert.rejects(
    () => verifyGatingScenarioFiles(repoRoot, 'delivery', [counterfeitDelivery], [counterfeitDelivery], { requireAll: false }),
    /required scenario "delivery\/access-valid-token" does not match pinned module export/,
  );
  const counterfeitPage = defineScenario({ id: 'page/canvas-fills-viewport', run: ok.run });
  await assert.rejects(
    () => verifyGatingScenarioFiles(repoRoot, 'page', [counterfeitPage], [counterfeitPage], { requireAll: false }),
    /required scenario "page\/canvas-fills-viewport" does not match pinned module export/,
  );

  // Rewriting r11's body in place (or sneaking code onto the expectFail line) while keeping a suppression mark fails bodySha256 check,
  // whereas shrinking ONLY the expectFail line or removing all marks (while keeping pinned export identity) passes cleanly.
  const pinTmp = fs.mkdtempSync(path.join(repoRoot, '.tmp-e2e-pin-'));
  try {
    const r11Rel = GATING_MARKED_FILES.regression['language-switch-all-7'].file;
    const r11Src = fs.readFileSync(path.resolve(repoRoot, r11Rel), 'utf8');
    const r11Dst = path.resolve(pinTmp, r11Rel);
    fs.mkdirSync(path.dirname(r11Dst), { recursive: true });
    const fakeExport = { name: 'language-switch-all-7', expectFail: ['new'], run: ok.run };
    const stubImport = async () => ({ default: fakeExport });
    await freezeGatingRequiredExports(pinTmp, 'regression', stubImport);
    assert.ok(!Object.isFrozen(fakeExport), 'freezeGatingRequiredExports skips absent files cleanly');

    // (a) Updating ONLY the expectFail line preserves bodySha256 -> PASS
    const r11Shrunk = r11Src.replace("expectFail: 'new',", "expectFail: ['new'],");
    assert.notEqual(r11Shrunk, r11Src, 'r11 fixture expectFail shrink replacement must take effect');
    fs.writeFileSync(r11Dst, r11Shrunk);
    await freezeGatingRequiredExports(pinTmp, 'regression', stubImport);
    assert.ok(Object.isFrozen(fakeExport) && Object.isFrozen(fakeExport.expectFail));
    await verifyGatingScenarioFiles(pinTmp, 'regression', [fakeExport], [legacyScenario(fakeExport, 'regression')], { importModule: stubImport, requireAll: false });

    // (b) Rewriting scenario body while keeping expectFail -> REJECT
    fs.writeFileSync(r11Dst, r11Src.replace('const RESTART_TITLE', 'const HIJACKED_TITLE'));
    await assert.rejects(
      () => verifyGatingScenarioFiles(pinTmp, 'regression', [fakeExport], [legacyScenario(fakeExport, 'regression')], { importModule: stubImport, requireAll: false }),
      /body modified while suppression mark active/,
    );

    // (c) Sneaking extra code onto the expectFail line itself is NOT stripped -> REJECT
    const sneaky = r11Src.replace("expectFail: 'new',", "expectFail: 'new', run: () => ({ ok: true }),");
    assert.ok(stripGatingMarkLines(sneaky).includes('run: () => ({ ok: true })'));
    fs.writeFileSync(r11Dst, sneaky);
    await assert.rejects(
      () => verifyGatingScenarioFiles(pinTmp, 'regression', [fakeExport], [legacyScenario(fakeExport, 'regression')], { importModule: stubImport, requireAll: false }),
      /body modified while suppression mark active/,
    );

    // (d) Removing all marks (expectFail: null, expectStop: null) while keeping pinned file export allows editing the scenario body freely -> PASS
    const unmarked = { name: 'language-switch-all-7', expectFail: null, run: ok.run };
    const stubUnmarked = async () => ({ default: unmarked });
    await verifyGatingScenarioFiles(pinTmp, 'regression', [unmarked], [legacyScenario(unmarked, 'regression')], { importModule: stubUnmarked, requireAll: false });
  } finally {
    fs.rmSync(pinTmp, { recursive: true, force: true });
  }
});
