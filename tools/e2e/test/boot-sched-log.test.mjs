// Deterministic unit tests for bounded `boot-sched:` diagnostic preservation across failLog eviction,
// cap enforcement, line-length capping, inter-test reset, judge.jq schema compatibility, and watchEngine stall snapshots.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  attachFailLog,
  BOOT_SCHED_LINE_MAX_CHARS,
  BOOT_SCHED_LOG_LINES,
  bootSchedLines,
  createBootSchedBuffer,
  FAIL_LOG_LINES,
  isBootSchedLine,
  rowPasses,
  scenarioPasses,
  scenarioResult,
} from '../lib/plan.mjs';
import { watchEngine } from '../lib/detect.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, '..', '..', '..');
const JUDGE = path.join(here, '..', 'judge.jq');
const hasJq = spawnSync('jq', ['--version']).status === 0;

const makeBootSched = (seq, extra = '') =>
  `[err] boot-sched: vclock ${seq * 1000} ms, audio ${seq * 1000}.0 ms, paced 1, running thread 0; os_holder: 4:start_pc=0x140001000,last_pc=0x140002000,last_import=NtWaitForSingleObject,phase=wait,phase_ms=${seq * 1000},host_calls=${seq},wait_cnt=2,resumes=${seq}${extra}`;

const makeScenario = (overrides = {}) => ({
  ...scenarioResult(
    { id: 'opfs-file-open', name: 'opfs-file-open', area: 'smoke', covers: [], displays: ['4k-dpr1'], expectFail: null, expectStop: null },
    1,
    { name: '4k-dpr1' },
  ),
  ok: false,
  engineState: 'engine-idle',
  engineStuckRunning: true,
  engineRunningMaxMs: 140400,
  dprOk: true,
  ...overrides,
});

test('boot-sched: lines survive in bootSchedLog after >300 wndproc/missing-path lines flush the 200-line failLog', () => {
  const bootLines = Array.from({ length: 12 }, (_, i) => makeBootSched(i + 1));
  const postRecoveryChatter = Array.from({ length: 320 }, (_, i) =>
    i % 2 === 0 ? `[err] wndproc: WM_TIMER hwnd=0x${i.toString(16)}` : `[err] missing-path: /data/item-${i}.dat`,
  );
  const allLines = ['[err] engine-start', ...bootLines, ...postRecoveryChatter];

  const out = makeScenario();
  attachFailLog(out, allLines);

  // failLog keeps its exact existing 200-line tail schema (all post-recovery chatter, 0 boot-sched lines).
  assert.equal(out.failLog.length, FAIL_LOG_LINES);
  assert.deepEqual(out.failLog, postRecoveryChatter.slice(-FAIL_LOG_LINES));
  assert.equal(out.failLog.some(isBootSchedLine), false);

  // Dedicated bootSchedLog preserves every boot-sched: diagnostic line with os_holder phase telemetry intact.
  assert.deepEqual(out.bootSchedLog, bootLines);
  assert.match(out.bootSchedLog.at(-1), /os_holder:.*phase=wait,phase_ms=12000,host_calls=12,wait_cnt=2,resumes=12/);
});

test('bounded cap (<= 64 lines) keeps the most recent boot-sched: lines, caps line length, and resets cleanly between tests', () => {
  assert.equal(BOOT_SCHED_LOG_LINES, 64);
  assert.equal(BOOT_SCHED_LINE_MAX_CHARS, 8192);

  const ring = createBootSchedBuffer();
  const manyBoot = Array.from({ length: 100 }, (_, i) => makeBootSched(i));
  for (const line of manyBoot) ring.push(line);
  ring.push('[err] wndproc: ignored non-boot-sched chatter');

  assert.equal(ring.size, BOOT_SCHED_LOG_LINES);
  assert.deepEqual(ring.snapshot(), manyBoot.slice(36));

  // Long line is capped without dropping the boot-sched: entry.
  const longBuf = createBootSchedBuffer({ maxLines: 4, maxLineChars: 120 });
  const oversized = makeBootSched(99, ' ' + 'x'.repeat(500));
  assert.equal(longBuf.push(oversized), true);
  assert.equal(longBuf.snapshot()[0].length, 120);
  assert.ok(longBuf.snapshot()[0].startsWith('[err] boot-sched:'));

  // Default cap preserves full os_holder tails up to 8192 chars and clips runaway lines.
  const defaultOversized = makeBootSched(1, ' ' + 'z'.repeat(BOOT_SCHED_LINE_MAX_CHARS + 500));
  const clipped = bootSchedLines([defaultOversized]);
  assert.equal(clipped.length, 1);
  assert.equal(clipped[0].length, BOOT_SCHED_LINE_MAX_CHARS);

  // Reset cleanly between tests: Test 1 carries boot-sched:, clear(), Test 2 has none -> bootSchedLog omitted.
  const test1 = makeScenario({ id: 'test-1', name: 'test-1' });
  attachFailLog(test1, ['[err] wndproc: tail'], { bootSched: ring });
  assert.equal(test1.bootSchedLog.length, BOOT_SCHED_LOG_LINES);

  ring.clear();
  assert.equal(ring.size, 0);
  assert.deepEqual(ring.snapshot(), []);

  const test2 = makeScenario({ id: 'test-2', name: 'test-2', engineStuckRunning: false });
  attachFailLog(test2, ['[err] wndproc: only-chatter-1', '[err] wndproc: only-chatter-2'], { bootSched: ring });
  assert.deepEqual(test2.failLog, ['[err] wndproc: only-chatter-1', '[err] wndproc: only-chatter-2']);
  assert.equal(test2.bootSchedLog, undefined);
});

test('attachFailLog respects needsFailLog gating (passing, skipped, marked without stop vs marked with engineStuckRunning)', () => {
  const sampleLines = [makeBootSched(1), '[err] wndproc: later'];

  const passing = makeScenario({ ok: true, engineStuckRunning: false });
  attachFailLog(passing, sampleLines);
  assert.equal(passing.failLog, undefined);
  assert.equal(passing.bootSchedLog, undefined);

  const skipped = makeScenario({ ok: false, skipped: true });
  attachFailLog(skipped, sampleLines);
  assert.equal(skipped.failLog, undefined);
  assert.equal(skipped.bootSchedLog, undefined);

  const markedNoStop = makeScenario({
    id: 'language-switch-all-7',
    name: 'language-switch-all-7',
    area: 'regression',
    expectFail: 'new',
    ok: false,
    engineStuckRunning: false,
    engineStops: 0,
  });
  attachFailLog(markedNoStop, sampleLines);
  assert.equal(markedNoStop.failLog, undefined);
  assert.equal(markedNoStop.bootSchedLog, undefined);

  const markedStuck = makeScenario({
    id: 'language-switch-all-7',
    name: 'language-switch-all-7',
    area: 'regression',
    expectFail: 'new',
    ok: false,
    engineStuckRunning: true,
    engineRunningMaxMs: 155500,
  });
  attachFailLog(markedStuck, [...sampleLines, ...Array.from({ length: 250 }, (_, i) => `[err] wndproc: ${i}`)]);
  assert.equal(markedStuck.failLog.length, FAIL_LOG_LINES);
  assert.deepEqual(markedStuck.bootSchedLog, [sampleLines[0]]);
});

test('bootSchedLog preserves full compatibility with scenarioPasses, rowPasses, and judge.jq', { skip: !hasJq && 'jq is not installed' }, () => {
  const failing = makeScenario();
  attachFailLog(failing, [makeBootSched(1), ...Array.from({ length: 250 }, (_, i) => `[err] wndproc: ${i}`)]);
  assert.equal(scenarioPasses(failing), false);
  const failRow = { servedHeadersMatch: true, accessGate: true, error: null, display: { achievedFps: 60 }, scenarios: [failing] };
  assert.equal(rowPasses(failRow, 1), false);
  const jqFail = spawnSync('jq', ['-e', '-s', '-f', JUDGE], { input: `${JSON.stringify(failRow)}\n`, encoding: 'utf8' });
  assert.notEqual(jqFail.status, 0);

  // Marked scenario with expectStop carrying failLog + bootSchedLog still passes judge.jq cleanly.
  const declaredStop = makeScenario({
    id: 'settings/sample',
    name: 'settings/sample',
    area: 'settings',
    expectFail: '#3172',
    expectStop: '#3172',
  });
  attachFailLog(declaredStop, [makeBootSched(1)]);
  assert.equal(declaredStop.bootSchedLog.length, 1);
  const passRow = { servedHeadersMatch: true, accessGate: true, error: null, display: { achievedFps: 60 }, scenarios: [declaredStop] };
  assert.equal(rowPasses(passRow, 1), true);
  const jqPass = spawnSync('jq', ['-e', '-s', '-f', JUDGE], { input: `${JSON.stringify(passRow)}\n`, encoding: 'utf8' });
  assert.equal(jqPass.status, 0);
});

test('watchEngine: zero snapshot overhead on healthy boot; captures >90s stall across recovery + page.reload() and resets cleanly', async () => {
  // 1. Healthy run (<90s) never invokes boot-sched snapshot eval.
  let tHealthy = 1000;
  let healthySnapshots = 0;
  let healthyPolls = 0;
  const healthyWatch = watchEngine(
    {
      async state() {
        healthyPolls++;
        if (healthyPolls === 1) return { state: 'running' };
        tHealthy += 20000;
        return { state: 'engine-idle' };
      },
      async ev(expr) {
        if (expr.includes('boot-sched:')) healthySnapshots++;
        return null;
      },
    },
    { pollMs: 5, now: () => tHealthy },
  );
  while (healthyPolls < 3) await new Promise((r) => setTimeout(r, 5));
  const hw = await healthyWatch.stop();
  assert.equal(hw.stuckRunning, false);
  assert.equal(healthySnapshots, 0);
  assert.equal(hw.bootSched.size, 0);

  // 2. Self-recovering 155.5s stall followed by page.reload() + >300 wndproc lines preserves pre-reload boot-sched lines.
  let tStall = 0;
  let phase = 0;
  const stallBoot1 = Array.from({ length: 5 }, (_, i) => makeBootSched(i + 1));
  const stallBoot1Full = [...stallBoot1, makeBootSched(6), makeBootSched(7)];
  let pageOrigin = 10001;
  let pageEngineLog = [...stallBoot1];
  const watch = watchEngine(
    {
      async state() {
        phase++;
        if (phase === 1) { tStall = 0; return { state: 'running' }; }
        if (phase === 2) { tStall = 95000; return { state: 'running' }; }
        if (phase === 3) {
          tStall = 155500;
          pageEngineLog = [...stallBoot1Full, ...Array.from({ length: 300 }, (_, i) => `[err] wndproc: pre-reload-${i}`)];
          return { state: 'engine-idle' };
        }
        return { state: 'engine-idle' };
      },
      async ev(expr) {
        if (expr.includes('boot-sched:')) {
          return { t: pageOrigin, lines: pageEngineLog.filter(isBootSchedLine) };
        }
        return null;
      },
    },
    { pollMs: 5, now: () => tStall },
  );
  while (phase < 4) await new Promise((r) => setTimeout(r, 5));
  const eng = await watch.stop();
  assert.equal(eng.stuckRunning, true);

  // Same-origin merge: no duplicate boot-sched lines.
  const sameOriginOut = makeScenario();
  attachFailLog(sameOriginOut, pageEngineLog, { bootSched: eng.bootSched, logOrigin: pageOrigin });
  assert.deepEqual(sameOriginOut.bootSchedLog, stallBoot1Full);

  // Post-reload merge (new timeOrigin + 350 wndproc lines): preserves both stalled boot #1 and post-reload boot #2.
  const reloadOrigin = 20002;
  const reloadBoot2 = [makeBootSched(1, ' reload=2')];
  const reloadLog = [...reloadBoot2, ...Array.from({ length: 350 }, (_, i) => `[err] wndproc: post-reload-${i}`)];
  const reloadOut = makeScenario({ id: 'language-switch-all-7', name: 'language-switch-all-7', area: 'regression', expectFail: 'new' });
  attachFailLog(reloadOut, reloadLog, { bootSched: eng.bootSched, logOrigin: reloadOrigin });
  assert.equal(reloadOut.failLog.length, FAIL_LOG_LINES);
  assert.equal(reloadOut.failLog.some(isBootSchedLine), false);
  assert.deepEqual(reloadOut.bootSchedLog, [...stallBoot1Full, ...reloadBoot2]);

  // Renderer crash after >90s stall (final lines empty, logOrigin null): still retains snapshotted stall lines.
  const crashOut = makeScenario({ error: 'renderer crashed' });
  attachFailLog(crashOut, [], { bootSched: eng.bootSched, logOrigin: null });
  assert.deepEqual(crashOut.bootSchedLog, stallBoot1Full);

  // Shared-page reset clears retained stall lines cleanly for the next scenario.
  watch.resetBootSched();
  assert.equal(eng.bootSched.size, 0);
  const nextOut = makeScenario({ id: 'next-shared', name: 'next-shared', engineStuckRunning: false });
  attachFailLog(nextOut, ['[err] wndproc: next'], { bootSched: eng.bootSched, logOrigin: reloadOrigin });
  assert.equal(nextOut.bootSchedLog, undefined);
});

test('run.mjs wires attachFailLog with watchEngine bootSched snapshots in both runFreshPage and runShared', () => {
  const runSrc = fs.readFileSync(path.join(repo, 'tools/e2e/run.mjs'), 'utf8');
  assert.match(runSrc, /import\s*\{[^}]*\battachFailLog\b[^}]*\}\s*from\s*'\.\/lib\/plan\.mjs'/);
  assert.match(runSrc, /attachFailLog\(out,\s*lines,\s*\{\s*bootSched:\s*eng\?\.bootSched\s*\?\?\s*null,\s*logOrigin:\s*engineSnap\?\.t\s*\?\?\s*null\s*\}\)/);
  assert.match(runSrc, /attachFailLog\(out,\s*lines,\s*\{\s*bootSched:\s*sh\.watch\?\.w\?\.bootSched\s*\?\?\s*null,\s*logOrigin:\s*since\?\.t\s*\?\?\s*null\s*\}\)/);
  assert.match(runSrc, /sh\.watch\?\.resetBootSched\?\.\(\)/);
});
