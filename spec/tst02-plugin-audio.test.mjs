// spec/tst02-plugin-audio.test.mjs : Offline Tier-0 verification for Phase 1 Priority D (TST-02, PIN-05/GHS-08, E2E-04).
// Zero network / GitHub API calls; 100% deterministic.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  isSilentUtilityPlugin,
  parseCliArgs,
  passes,
  playFailuresOf,
  pluginKindOf,
  requiresAudioFor,
} from '../tools/plugin-run/run.mjs';
import { CLOSED_ISSUES, EXTERNAL_MARK, INSERT_MARK } from '../tools/e2e/scenarios/plugins/_generate.mjs';
import { GATING_ALLOWED_MARKS } from '../tools/e2e/lib/scenario.mjs';
import {
  queryGithubIssueStates,
  scanExpectFailMarks,
  summarizeExpectFailMarks,
} from '../tools/e2e/audit-expect-fail.mjs';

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

test('PIN-05 / GHS-08: tools/plugin-run/run.mjs enforces nonSilentQuanta > 0 for generators and restricts --allow-silent to non-audio utilities', () => {
  assert.equal(pluginKindOf('generators.sytrus.sytrus_x64.dll'), 'generator');
  assert.equal(pluginKindOf('effects.fruity-balance.fruity_balance_x64.dll'), 'effect');
  assert.equal(isSilentUtilityPlugin('MIDI Out'), true);
  assert.equal(isSilentUtilityPlugin('Sytrus'), false);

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
  const silentUtility = { ...silentGen, plugin: 'MIDI Out' };
  assert.equal(requiresAudioFor(silentGen), true);
  assert.equal(requiresAudioFor(silentGen, { allowSilent: true }), true);
  assert.equal(requiresAudioFor(silentUtility, { allowSilent: true }), false);
  assert.equal(passes(silentGen), false);
  assert.equal(passes(silentGen, { allowSilent: true }), false);
  assert.equal(passes({ ...silentGen, nonSilentQuanta: null }), false);
  assert.equal(passes({ ...silentGen, nonSilentQuanta: 48 }), true);
  assert.equal(passes(silentUtility), false);
  assert.equal(passes(silentUtility, { allowSilent: true }), true);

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

test('E2E-04: zero expectFail/expectStop marks reference ANY closed Issue in CLOSED_ISSUES and Tier-1 regression forbids closed #1395 and expectStop', () => {
  const scan = scanExpectFailMarks(path.join(ROOT, 'tools/e2e/scenarios'));
  const summary = summarizeExpectFailMarks(scan, { closedIssues: CLOSED_ISSUES });

  assert.ok(scan.totalFiles > 1900, `expected >1900 scenario files, got ${scan.totalFiles}`);
  assert.deepEqual(
    summary.closedGuardViolations,
    [],
    `scenarios still reference CLOSED_ISSUES: ${JSON.stringify(summary.closedGuardViolations)}`,
  );

  // All 44 retired plugin batch Issues (#1434..#1477) plus closed E2E trackers (#1395, #1527, #1529, #1569, #1635) must be blocked.
  for (let n = 1434; n <= 1477; n++) {
    assert.ok(CLOSED_ISSUES.includes(`#${n}`), `expected #${n} in CLOSED_ISSUES`);
  }
  for (const closed of ['#1395', '#1527', '#1529', '#1569', '#1635']) {
    assert.ok(CLOSED_ISSUES.includes(closed), `expected ${closed} in CLOSED_ISSUES`);
  }

  // Tier-1 gating regression allowlist forbids closed #1395 and permits zero expectStop exemptions.
  assert.deepEqual(GATING_ALLOWED_MARKS.regression['language-switch-all-7'], {
    expectFail: ['new'],
    expectStop: [],
  });

  const byMark = new Map(scan.entries.map((e) => [e.mark, e]));
  assert.equal(byMark.get(INSERT_MARK)?.count, 286, 'all 142 built-in plugins x2 (builtin + position) + 2 presets use INSERT_MARK');
  assert.equal(byMark.get(EXTERNAL_MARK)?.count, 7, 'all 3 external plugins x2 (external + position) + 1 preset use EXTERNAL_MARK');
  assert.deepEqual(
    summary.issueMarks.map((e) => e.mark).sort(),
    [INSERT_MARK, EXTERNAL_MARK, '#2074'].sort(),
    'only active non-closed tracking marks remain in scenarios',
  );
  assert.ok(summary.newScenarios > 0, 'untracked new marks should be counted');
});

test('E2E-04: audit-expect-fail queryGithubIssueStates handles GraphQL errors and missing issues as UNKNOWN without throwing', () => {
  const warnings = [];
  const partialErr = Object.assign(new Error('gh graphql error: Could not resolve to an Issue'), {
    stdout: JSON.stringify({ data: { repository: { i2074: { number: 2074, state: 'OPEN', stateReason: null }, i999999: null } } }),
  });
  const resPartial = queryGithubIssueStates(['#2074', '#999999'], {
    runGh: () => { throw partialErr; },
    onWarn: (m) => warnings.push(m),
  });
  assert.equal(warnings.length, 1);
  assert.deepEqual(resPartial.get('#2074'), { state: 'OPEN', stateReason: null });
  assert.deepEqual(resPartial.get('#999999'), { state: 'UNKNOWN', stateReason: null });

  const resHardErr = queryGithubIssueStates(['#2074'], {
    runGh: () => { throw new Error('network down'); },
    onWarn: () => {},
  });
  assert.deepEqual(resHardErr.get('#2074'), { state: 'UNKNOWN', stateReason: null });
});
