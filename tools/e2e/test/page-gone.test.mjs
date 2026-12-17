// The page of a shard is gone (its renderer stopped: page.evaluate: Target crashed) and is made again for the next scenario (Issue #1528). A scenario that did
// not run (its page did not start) is an error of its own, and fails the acceptance whether it is marked or not.
import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { spawnSync } from 'node:child_process';
import { registerHooks } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { erroredScenario, formatFailureDiagnostics, needsFailLog, pageGone, scenarioPasses, scenarioResult } from '../lib/plan.mjs';
import { waitProjectOpen, waitStable } from '../lib/flow.mjs';
import r21, { CONSECUTIVE_NULL_STATE_LIMIT, waitDemoLoadStep } from '../scenarios/regression/r21-welcome-ui-crash-crawl.mjs';

const sc = { id: 'visual/black-dpr-random-2', name: 'visual/black-dpr-random-2', area: 'visual', covers: [], displays: ['4k-dpr1'], expectFail: null, expectStop: null };
const d = { name: '4k-dpr1', dpr: 1, cssWidth: 3840, cssHeight: 2160 };
const here = path.dirname(fileURLToPath(import.meta.url));
const JUDGE = path.join(here, '..', 'judge.jq');
const hasJq = spawnSync('jq', ['--version']).status === 0;

// Tier-0 Fast Gate (run-tier0.sh) runs tools/e2e/test/*.test.mjs without installing tools/e2e/node_modules;
// importing ../run.mjs transitively imports playwright via lib/browser.mjs, so stub playwright only on ERR_MODULE_NOT_FOUND.
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === 'playwright') {
      try {
        return nextResolve(specifier, context);
      } catch (e) {
        if (e?.code === 'ERR_MODULE_NOT_FOUND') {
          return { shortCircuit: true, url: 'data:text/javascript,export const chromium = {};' };
        }
        throw e;
      }
    }
    return nextResolve(specifier, context);
  },
});

test('pageGone: the renderer stopped (Target crashed in the error, or the crash event) or the page is closed: the page is made again', () => {
  assert.equal(pageGone({ error: 'Error: evaluate: page.evaluate: Target crashed\n    at Guest.ev' }), true);
  assert.equal(pageGone({ crashed: true }), true);
  assert.equal(pageGone({ closed: true }), true);
  assert.equal(pageGone({ error: 'evaluate: page.evaluate: Target page, context or browser has been closed' }), true);
  assert.equal(pageGone({ error: 'Protocol error (Emulation.setDeviceMetricsOverride): Session closed. Most likely the page has been closed.' }), true);
});

test('pageGone: an error of the scenario itself, or a timeout, leaves the page as it is', () => {
  assert.equal(pageGone({}), false);
  assert.equal(pageGone({ error: null }), false);
  assert.equal(pageGone({ error: 'Error: F10 opened no TMIDIForm (the Settings window) within 15 s' }), false);
  assert.equal(pageGone({ error: 'Error: evaluate: timeout 20000 ms: evaluate' }), false);
});

test('erroredScenario: a scenario that did not run is an error, not ok, and fails the acceptance (marked or not)', () => {
  const r = erroredScenario(sc, 1, d, 'the page did not start', 12);
  assert.equal(r.id, sc.id);
  assert.equal(r.display, '4k-dpr1');
  assert.equal(r.error, 'the page did not start');
  assert.equal(r.ok, false);
  assert.equal(r.ms, 12);
  assert.equal(scenarioPasses(r), false);
  assert.equal(scenarioPasses({ ...r, expectFail: 'new' }), false);
});

test('runFreshPage crash helpers: surface renderer crash as crashed=true, ok=false, explicit error, notes, and details', async () => {
  const { applyFreshPageCrash, createCrashTracker } = await import('../run.mjs');

  // 1. Page crash event while scenario returned ok=false, engineState=unreadable, error=null (exact r21 masking case)
  const startTs = Date.UTC(2026, 11, 14, 0, 0, 0);
  const tracker = createCrashTracker(startTs, () => startTs + 48030);
  assert.equal(tracker.crashed, false);
  tracker.record();
  assert.equal(tracker.crashed, true);
  assert.equal(tracker.elapsedMs, 48030);

  const out = {
    ...scenarioResult({ id: 'welcome-ui-crash-crawl', name: 'welcome-ui-crash-crawl', area: 'regression', expectFail: null, expectStop: null }, 1, d),
    ok: false,
    engineState: 'unreadable',
    error: null,
    notes: [],
    details: [],
  };
  applyFreshPageCrash(out, tracker.snapshot());
  assert.equal(out.crashed, true);
  assert.equal(out.crashedElapsedMs, 48030);
  assert.equal(out.ok, false);
  assert.match(out.error, /renderer crashed at .*48030 ms/);
  assert.ok(out.notes.some((n) => /renderer crashed/i.test(n)));
  assert.ok(out.details.some((n) => /renderer crashed/i.test(n)));
  assert.equal(scenarioPasses(out), false);
  assert.equal(needsFailLog(out), true);
  const diagLines = formatFailureDiagnostics(out);
  assert.ok(diagLines.some((l) => l.includes('error=renderer crashed')));

  // 2. Crash event forces ok=false and fails acceptance even if scenario returned ok=true or carried expectFail
  const okOut = {
    ...scenarioResult({ id: 'page/sample', name: 'page/sample', area: 'page', expectFail: 'new', expectStop: null }, 1, d),
    ok: true,
    engineState: 'engine-idle',
  };
  applyFreshPageCrash(okOut, tracker.snapshot());
  assert.equal(okOut.crashed, true);
  assert.equal(okOut.ok, false);
  assert.match(okOut.error, /renderer crashed/);
  assert.equal(scenarioPasses(okOut), false);

  if (hasJq) {
    const passOut = {
      ...scenarioResult({ id: 'welcome-ui-crash-crawl', name: 'welcome-ui-crash-crawl', area: 'regression', expectFail: null, expectStop: null }, 1, d),
      ok: true,
      engineState: 'engine-idle',
      error: null,
    };
    const passRow = { servedHeadersMatch: true, accessGate: true, error: null, display: { achievedFps: 60 }, scenarios: [passOut] };
    const passJq = spawnSync('jq', ['-e', '-s', '-f', JUDGE], { input: `${JSON.stringify(passRow)}\n`, encoding: 'utf8' });
    assert.equal(passJq.status, 0, 'judge.jq positive control: clean row must pass');
    const crashRow = { servedHeadersMatch: true, accessGate: true, error: null, display: { achievedFps: 60 }, scenarios: [out] };
    const jqRes = spawnSync('jq', ['-e', '-s', '-f', JUDGE], { input: `${JSON.stringify(crashRow)}\n`, encoding: 'utf8' });
    assert.notEqual(jqRes.status, 0, 'judge.jq must reject crashed runFreshPage scenario');
  }

  // 3. Target crashed captured by watchEngine error even without crash event -> still surfaces crashed=true and error
  const watchCrashOut = {
    ...scenarioResult(sc, 1, d),
    ok: true,
    error: null,
  };
  applyFreshPageCrash(watchCrashOut, { crashed: false }, { watchError: 'evaluate: page.evaluate: Target crashed' });
  assert.equal(watchCrashOut.crashed, true);
  assert.equal(watchCrashOut.ok, false);
  assert.match(watchCrashOut.error, /renderer crashed.*Target crashed/);

  // 4. Clean run (no crash event, no crash error) -> leaves result untouched
  const cleanOut = {
    ...scenarioResult(sc, 1, d),
    ok: true,
    engineState: 'engine-idle',
    error: null,
  };
  applyFreshPageCrash(cleanOut, createCrashTracker(startTs).snapshot(), { watchError: null });
  assert.equal(cleanOut.crashed, undefined);
  assert.equal(cleanOut.ok, true);
  assert.equal(cleanOut.error, null);
  assert.equal(scenarioPasses(cleanOut), true);
});

test('r21 waitDemoLoadStep: exits immediately on page crash, closed page, Target crashed error, or consecutive null states', async () => {
  assert.equal(r21.expectFail, null);
  assert.equal(CONSECUTIVE_NULL_STATE_LIMIT, 3);

  // 1. Page emits 'crash' during first poll -> exits immediately and removes listener in finally
  const crashPage = new EventEmitter();
  crashPage.isClosed = () => false;
  let crashPolls = 0;
  const crashNotes = [];
  const t0 = Date.now();
  const crashRes = await waitDemoLoadStep({
    async state() {
      crashPolls++;
      if (crashPolls === 1) crashPage.emit('crash');
      return null;
    },
  }, {
    page: crashPage,
    notes: crashNotes,
    timeoutMs: 120000,
    pollMs: 5,
    sleepFn: async () => {},
  });
  assert.equal(crashRes.status, 'crashed');
  assert.match(crashRes.reason, /renderer crashed/);
  assert.equal(crashPolls, 1);
  assert.equal(crashPage.listenerCount('crash'), 0, 'must detach page crash listener in finally');
  assert.ok(Date.now() - t0 < 500, 'must exit immediately instead of spinning 120 s');
  assert.ok(crashNotes.some((n) => /renderer crashed/.test(n)));

  // 2. Closed page -> exits immediately with status=crashed
  const closedPage = new EventEmitter();
  closedPage.isClosed = () => true;
  let closedStateCalls = 0;
  const closedRes = await waitDemoLoadStep({
    async state() { closedStateCalls++; return { state: 'running' }; },
  }, { page: closedPage, timeoutMs: 120000, pollMs: 5, sleepFn: async () => {} });
  assert.equal(closedRes.status, 'crashed');
  assert.equal(closedStateCalls, 0);

  // 3. guest.state() throws Target crashed -> exits immediately on first poll
  let throwPolls = 0;
  const throwRes = await waitDemoLoadStep({
    async state() {
      throwPolls++;
      throw new Error('evaluate: page.evaluate: Target crashed');
    },
  }, { timeoutMs: 120000, pollMs: 5, sleepFn: async () => {} });
  assert.equal(throwRes.status, 'crashed');
  assert.equal(throwPolls, 1);
  assert.match(throwRes.reason, /Target crashed/);

  // 4. 3 consecutive null guest.state() reads -> exits immediately on 3rd null without touching modals/table
  let nullPolls = 0;
  let modalCalls = 0;
  const nullNotes = [];
  const nullRes = await waitDemoLoadStep({
    async state() { nullPolls++; return null; },
  }, {
    notes: nullNotes,
    timeoutMs: 120000,
    pollMs: 5,
    dismissModals: async () => { modalCalls++; return { dismissed: 0, escapedConfirm: false }; },
    sleepFn: async () => {},
  });
  assert.equal(nullRes.status, 'unreadable');
  assert.equal(nullPolls, CONSECUTIVE_NULL_STATE_LIMIT);
  assert.equal(modalCalls, 0);
  assert.match(nullRes.reason, /guest\.state\(\) unreadable \(3 consecutive null reads/);
  assert.doesNotMatch(nullRes.reason, /renderer crashed/);
  assert.ok(nullNotes.some((n) => /3 consecutive null/.test(n)));

  // 5. Engine exited -> returns status=stopped immediately
  const stoppedRes = await waitDemoLoadStep({
    async state() { return { state: 'exited' }; },
  }, { timeoutMs: 120000, pollMs: 5, sleepFn: async () => {} });
  assert.deepEqual(stoppedRes, { status: 'stopped', state: 'exited' });

  // 6. Single transient null resets counter and succeeds once Future House finishes loading
  let seq = 0;
  const okRes = await waitDemoLoadStep({
    async state() {
      seq++;
      if (seq === 1) return null;
      return { state: 'engine-idle', title: 'Asher Postman - Future House.flp' };
    },
  }, {
    beforeMain: 'Default.flp',
    timeoutMs: 5000,
    pollMs: 1,
    minElapsedMs: -1,
    dismissModals: async () => ({ dismissed: 0, escapedConfirm: false }),
    tableFn: async () => [{ child: false, cls: 'TFruityLoopsMainForm', text: 'Asher Postman - Future House.flp' }],
    engineLinesFn: async () => ['loading Future House'],
    sleepFn: async () => {},
  });
  assert.equal(okRes.status, 'loaded');

  // 7. 3+ consecutive transient CDP timeouts on a live slow page do NOT abort as crashed/unreadable; recovers cleanly
  let timeoutSeq = 0;
  const timeoutNotes = [];
  const slowRes = await waitDemoLoadStep({
    async state() {
      timeoutSeq++;
      if (timeoutSeq <= 4) throw new Error('evaluate: timeout 20000 ms: evaluate');
      return { state: 'engine-idle', title: 'Asher Postman - Future House.flp' };
    },
  }, {
    beforeMain: 'Default.flp',
    notes: timeoutNotes,
    timeoutMs: 5000,
    pollMs: 1,
    minElapsedMs: -1,
    dismissModals: async () => ({ dismissed: 0, escapedConfirm: false }),
    tableFn: async () => [{ child: false, cls: 'TFruityLoopsMainForm', text: 'Asher Postman - Future House.flp' }],
    engineLinesFn: async () => ['loading Future House'],
    sleepFn: async () => {},
  });
  assert.equal(slowRes.status, 'loaded');
  assert.equal(timeoutSeq, 5);
  assert.deepEqual(timeoutNotes, []);
});

test('flow.mjs waitStable & waitProjectOpen: exit immediately on Target crashed or closed page instead of spinning full timeout', async () => {
  const t0 = Date.now();
  const s1 = await waitStable({
    async state() { throw new Error('evaluate: page.evaluate: Target crashed'); },
  }, 180000);
  assert.equal(s1.state, 'unreadable');
  assert.ok(Date.now() - t0 < 500, 'waitStable must exit immediately on Target crashed');

  const t1 = Date.now();
  const s2 = await waitProjectOpen({
    page: { isClosed: () => true },
    async state() { return { state: 'running' }; },
    async windows() { return []; },
    async findWindow() { return null; },
  }, 'Welcome', 120000);
  assert.equal(s2.opened, false);
  assert.equal(s2.state, 'unreadable');
  assert.ok(Date.now() - t1 < 500, 'waitProjectOpen must exit immediately on closed page');
});
