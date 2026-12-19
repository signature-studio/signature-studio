// tools/e2e/test/tst02-plugin-audio.test.mjs : C-03 locked offline Tier-0 verification for Phase 1 Priority D (TST-02, PIN-05/GHS-08, E2E-04).
// Zero network / GitHub API calls; 100% deterministic.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  isSilenceOnlyFailure,
  isSilentUtilityPlugin,
  parseCliArgs,
  passes,
  playFailuresOf,
  pluginKindOf,
  requiresAudioFor,
} from '../../plugin-run/run.mjs';
import { CLOSED_ISSUES, EXTERNAL_MARK, INSERT_MARK } from '../scenarios/plugins/_generate.mjs';
import { GATING_ALLOWED_MARKS } from '../lib/scenario.mjs';
import {
  classifyLiveStates,
  queryGithubIssueStates,
  scanAllExpectFailMarks,
  scanExpectFailMarks,
  scanFeatureTsvMarks,
  summarizeExpectFailMarks,
} from '../lib/audit-expect-fail.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');

test('TST-02: CI pre-build scripts and guard/judge.sh wire cargo test -p ss-wasmgen', () => {
  const runPre = fs.readFileSync(path.join(ROOT, 'tools/harness/run-engine-pre.sh'), 'utf8');
  const depPre = fs.readFileSync(path.join(ROOT, 'tools/harness/run-dependabot-engine-pre.sh'), 'utf8');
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
  assert.equal(isSilentUtilityPlugin('Fruity Wrapper'), false);
  assert.equal(isSilentUtilityPlugin('Patcher'), false);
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
  assert.equal(
    isSilenceOnlyFailure({ instantiated: true, error: null, engineStop: null, playFailures: failPlay }),
    true,
  );
  assert.equal(
    isSilenceOnlyFailure({
      instantiated: true,
      error: null,
      engineStop: { exit: { reason: 'stopped', code: 1 } },
      playFailures: failPlay,
    }),
    false,
  );

  assert.equal(parseCliArgs(['/bundle', 'Sytrus', '--require-audio']).requireAudio, true);
  assert.equal(parseCliArgs(['/bundle', 'MIDI Out', '--allow-silent']).allowSilent, true);
  assert.ok(parseCliArgs(['/bundle', 'Sytrus', '--require-audio', '--allow-silent']).error);
});

test('E2E-04: zero expectFail/expectStop marks in scenarios/** or features/*.tsv reference ANY closed Issue in CLOSED_ISSUES and Tier-1 regression forbids closed #1395 and expectStop', () => {
  const scenariosDir = path.join(ROOT, 'tools/e2e/scenarios');
  const featuresDir = path.join(ROOT, 'tools/e2e/features');
  const scan = scanAllExpectFailMarks({ scenariosDir, featuresDir });
  const summary = summarizeExpectFailMarks(scan, { closedIssues: CLOSED_ISSUES });

  assert.ok(scan.totalFiles > 0, 'scenario tree must be non-empty');
  assert.ok(scan.totalFeatureFiles >= 13, 'features TSV tree must be non-empty');
  assert.deepEqual(
    summary.closedGuardViolations,
    [],
    `scenarios/features still reference CLOSED_ISSUES: ${JSON.stringify(summary.closedGuardViolations)}`,
  );

  // All 44 retired plugin batch Issues (#1434..#1477) plus closed E2E trackers (#1395, #1527, #1529, #1569, #1635) must be blocked.
  for (let n = 1434; n <= 1477; n++) {
    assert.ok(CLOSED_ISSUES.includes(`#${n}`), `expected #${n} in CLOSED_ISSUES`);
  }
  for (const closed of ['#1395', '#1527', '#1529', '#1569', '#1635']) {
    assert.ok(CLOSED_ISSUES.includes(closed), `expected ${closed} in CLOSED_ISSUES`);
  }

  // Tier-1 gating regression allowlist forbids closed #1395 and permits zero expectStop exemptions.
  const closedSet = new Set(CLOSED_ISSUES);
  for (const area of Object.keys(GATING_ALLOWED_MARKS)) {
    for (const [name, spec] of Object.entries(GATING_ALLOWED_MARKS[area])) {
      assert.deepEqual(spec.expectStop, [], `gating ${area}/${name} must not permit expectStop`);
      for (const mk of spec.expectFail) {
        assert.equal(closedSet.has(mk), false, `gating ${area}/${name} must not reference closed ${mk}`);
      }
    }
  }

  // Invariant on generated plugin scenarios: every generated builtin/external/position file uses INSERT_MARK or EXTERNAL_MARK (never a closed batch Issue or 'new').
  const pluginsDir = path.join(scenariosDir, 'plugins');
  const genFiles = fs.readdirSync(pluginsDir).filter((f) => /^(builtin|external|position)-.*\.mjs$/.test(f));
  assert.ok(genFiles.length > 0, 'generated plugin scenarios must exist');
  const allowedGenMarks = new Set([INSERT_MARK, EXTERNAL_MARK]);
  for (const f of genFiles) {
    const src = fs.readFileSync(path.join(pluginsDir, f), 'utf8');
    const m = /expectFail:\s*(null|'([^']+)')/.exec(src);
    assert.ok(m, `${f} must declare expectFail`);
    if (m[2]) {
      assert.ok(
        allowedGenMarks.has(m[2]),
        `${f} uses unexpected mark ${m[2]} (expected ${INSERT_MARK} or ${EXTERNAL_MARK})`,
      );
    }
  }
});

test('E2E-04: scanFeatureTsvMarks captures column and inline marks across features/*.tsv', async () => {
  const { mkdtempSync, rmSync, writeFileSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');

  const tmp = mkdtempSync(path.join(tmpdir(), 'ss-e2e-audit-tsv-'));
  try {
    writeFileSync(
      path.join(tmp, 'sample.tsv'),
      [
        'id\tkind\tname\texpected\thow\texpectFail',
        'sample/a/one\ta\tOne\texp\thow\t#2521 #1953',
        "sample/a/two\ta\tTwo\tnot in this build (#1409)\texpectFail: '#2039'\t",
      ].join('\n') + '\n',
    );
    const tsvScan = scanFeatureTsvMarks(tmp);
    assert.equal(tsvScan.markedRows, 2);
    const foundMarks = new Set(tsvScan.entries.map((e) => e.mark));
    assert.ok(foundMarks.has('#2521'));
    assert.ok(foundMarks.has('#1953'));
    assert.ok(foundMarks.has('#2039'));
    assert.ok(foundMarks.has('#1409'));
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('E2E-04: classifyLiveStates blocks both COMPLETED and NOT_PLANNED and counts UNKNOWN separately', () => {
  const classified = classifyLiveStates(
    [
      { mark: '#2521', count: 286, areas: ['plugins'] },
      { mark: '#1953', count: 2, areas: ['plugins'] },
      { mark: '#1527', count: 1, areas: ['file'] },
      { mark: '#999999', count: 1, areas: ['visual'] },
      { mark: 'new', count: 10, areas: ['audio'] },
    ],
    new Map([
      ['#2521', { state: 'OPEN', stateReason: null }],
      ['#1953', { state: 'CLOSED', stateReason: 'NOT_PLANNED' }],
      ['#1527', { state: 'CLOSED', stateReason: 'COMPLETED' }],
      ['#999999', { state: 'UNKNOWN', stateReason: null }],
    ]),
  );
  assert.equal(classified.openIssues, 1);
  assert.equal(classified.closedIssues, 2);
  assert.equal(classified.closedScenarios, 3);
  assert.equal(classified.unknownIssues, 1);
});

test('E2E-04: queryGithubIssueStates retries transient errors and maps missing issues to UNKNOWN without throwing', () => {
  const warnings = [];
  const partialErr = Object.assign(new Error('gh graphql error: Could not resolve to an Issue'), {
    stdout: JSON.stringify({
      data: { repository: { i2074: { number: 2074, state: 'OPEN', stateReason: null }, i999999: null } },
    }),
  });
  const resPartial = queryGithubIssueStates(['#2074', '#999999'], {
    runGh: () => {
      throw partialErr;
    },
    onWarn: (m) => warnings.push(m),
    sleepMs: () => {},
  });
  assert.equal(warnings.length, 1);
  assert.deepEqual(resPartial.get('#2074'), { state: 'OPEN', stateReason: null });
  assert.deepEqual(resPartial.get('#999999'), { state: 'UNKNOWN', stateReason: null });

  // Transient 502 error recovers on retry
  let calls = 0;
  const resRetry = queryGithubIssueStates(['#2521'], {
    runGh: () => {
      calls++;
      if (calls === 1) throw new Error('HTTP 502 Bad Gateway');
      return JSON.stringify({ data: { repository: { i2521: { number: 2521, state: 'OPEN', stateReason: null } } } });
    },
    onWarn: () => {},
    sleepMs: () => {},
  });
  assert.equal(calls, 2);
  assert.deepEqual(resRetry.get('#2521'), { state: 'OPEN', stateReason: null });

  const resHardErr = queryGithubIssueStates(['#2074'], {
    runGh: () => {
      throw new Error('network down');
    },
    onWarn: () => {},
    sleepMs: () => {},
  });
  assert.deepEqual(resHardErr.get('#2074'), { state: 'UNKNOWN', stateReason: null });
  assert.ok(scanExpectFailMarks(path.join(ROOT, 'tools/e2e/scenarios')).totalFiles > 0);
});
