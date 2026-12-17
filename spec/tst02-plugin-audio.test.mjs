// spec/tst02-plugin-audio.test.mjs : Offline Tier-0 verification for Phase 1 Priority D (TST-02, PIN-05/GHS-08, E2E-04).
// Zero network / GitHub API calls; 100% deterministic.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  parseCliArgs,
  passes,
  playFailuresOf,
  pluginKindOf,
  requiresAudioFor,
} from '../tools/plugin-run/run.mjs';
import { CLOSED_ISSUES, EXTERNAL_MARK, INSERT_MARK } from '../tools/e2e/scenarios/plugins/_generate.mjs';
import { scanExpectFailMarks, summarizeExpectFailMarks } from '../tools/e2e/audit-expect-fail.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

test('TST-02: CI pre-build scripts and guard/judge.sh wire cargo test -p ss-wasmgen', () => {
  const runPre = fs.readFileSync(path.join(ROOT, 'tools/harness-v2/run-engine-pre.sh'), 'utf8');
  const depPre = fs.readFileSync(path.join(ROOT, 'tools/harness-v2/run-dependabot-engine-pre.sh'), 'utf8');
  const judge = fs.readFileSync(path.join(ROOT, 'guard/judge.sh'), 'utf8');
  const cmd = 'cargo test --locked --manifest-path lift/Cargo.toml -p ss-wasmgen';
  assert.ok(runPre.includes(cmd), 'run-engine-pre.sh must run ss-wasmgen tests');
  assert.ok(depPre.includes(cmd), 'run-dependabot-engine-pre.sh must run ss-wasmgen tests');
  assert.ok(judge.includes(cmd), 'guard/judge.sh must run ss-wasmgen tests on lift/crates/ss-wasmgen/ edits');
  assert.match(judge, /\^lift\/crates\/ss-wasmgen\//);
});

test('PIN-05 / GHS-08: tools/plugin-run/run.mjs enforces nonSilentQuanta > 0 for generators by default', () => {
  assert.equal(pluginKindOf('generators.sytrus.sytrus_x64.dll'), 'generator');
  assert.equal(pluginKindOf('effects.fruity-balance.fruity_balance_x64.dll'), 'effect');

  const silentGen = {
    plugin: 'Sytrus',
    pluginKind: 'generator',
    sceneKind: 'c',
    instantiated: true,
    processed: true,
    error: null,
    engineStop: null,
    nonSilentQuanta: 0,
  };
  assert.equal(requiresAudioFor(silentGen), true);
  assert.equal(passes(silentGen), false);
  assert.equal(passes({ ...silentGen, nonSilentQuanta: null }), false);
  assert.equal(passes({ ...silentGen, nonSilentQuanta: 48 }), true);
  assert.equal(passes(silentGen, { allowSilent: true }), true);

  const silentFx = { ...silentGen, plugin: 'Fruity Balance', pluginKind: 'effect' };
  assert.equal(requiresAudioFor(silentFx), false);
  assert.equal(passes(silentFx), true);
  assert.equal(passes(silentFx, { requireAudio: true }), false);
  assert.equal(passes({ ...silentFx, nonSilentQuanta: 10 }, { requireAudio: true }), true);

  const failPlay = playFailuresOf({
    lines: [],
    state: 'engine-idle',
    quanta: 400,
    nonSilentQuanta: 0,
    requireAudio: true,
  });
  assert.equal(failPlay.length, 1);
  assert.match(failPlay[0], /nonSilentQuanta did not rise/);

  assert.equal(parseCliArgs(['/bundle', 'Sytrus', '--require-audio']).requireAudio, true);
  assert.equal(parseCliArgs(['/bundle', 'MIDI Out', '--allow-silent']).allowSilent, true);
  assert.ok(parseCliArgs(['/bundle', 'Sytrus', '--require-audio', '--allow-silent']).error);
});

test('E2E-04: zero expectFail/expectStop marks reference CLOSED_ISSUES (including retired plugin batches #1434..#1477)', () => {
  const scan = scanExpectFailMarks(path.join(ROOT, 'tools/e2e/scenarios'));
  const knownClosedPending = ['#1395', '#1527', '#1529', '#1569'];
  const summary = summarizeExpectFailMarks(scan, {
    closedIssues: CLOSED_ISSUES,
    knownClosedPending,
  });

  assert.ok(scan.totalFiles > 1900, `expected >1900 scenario files, got ${scan.totalFiles}`);
  assert.deepEqual(
    summary.closedGuardViolations,
    [],
    `scenarios still reference CLOSED_ISSUES: ${JSON.stringify(summary.closedGuardViolations)}`,
  );

  // Every retired built-in plugin batch Issue (#1434..#1477) must be in CLOSED_ISSUES and absent from scenarios.
  for (let n = 1434; n <= 1477; n++) {
    assert.ok(CLOSED_ISSUES.includes(`#${n}`), `expected #${n} in CLOSED_ISSUES`);
  }
  const byMark = new Map(scan.entries.map((e) => [e.mark, e]));
  assert.equal(byMark.get(INSERT_MARK)?.count, 286, 'all 142 built-in plugins x2 (builtin + position) + 2 presets use INSERT_MARK');
  assert.equal(byMark.get(EXTERNAL_MARK)?.count, 7, 'all 3 external plugins x2 (external + position) + 1 preset use EXTERNAL_MARK');

  // Verify remaining closed-pending marks are explicitly tracked (21 total across #1395/#1527/#1529/#1569; down from 283).
  const pendingTotal = summary.pendingClosed.reduce((acc, e) => acc + e.count, 0);
  assert.equal(pendingTotal, 21, `expected 21 remaining known-closed-pending marks, got ${pendingTotal}`);
  assert.ok(summary.newScenarios > 0, 'untracked new marks should be counted');
});
