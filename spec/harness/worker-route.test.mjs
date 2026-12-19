import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  EXTERNAL_EXTRA_GROUPS,
  buildBudgetNote,
  buildWorkerRoute,
  detectExternalGroups,
  detectLayer,
  stripNonGoalsSections,
} from '../../tools/harness/worker/route.mjs';

const HERE = fileURLToPath(new URL('.', import.meta.url));
const ROOT = resolve(HERE, '../..');
const ROUTE_CLI = resolve(ROOT, 'tools/harness/worker/route.mjs');

test('stripNonGoalsSections strips EN/JA non-goals and invariants while preserving fenced code blocks', () => {
  const body = [
    '## Goal',
    'Update app/src/foo.ts cleanly.',
    '```md',
    '## Non-Goals',
    'lift/crates/ss-build stays visible inside code fence.',
    '```',
    '## Non-Goals & Invariants ###',
    'Do not touch lift/runtime/ss_audio.c or FabFilter Pro-Q 3.',
    '### Sub-item under Non-Goals',
    'Still ignored: lift/crates/ss-wasmgen',
    '## Acceptance',
    'Verify app/index.html.',
    '## 3. 対象外および制約',
    'Ignore Softube Saturation Knob and lift/plugins/.',
  ].join('\n');

  const stripped = stripNonGoalsSections(body);
  assert.match(stripped, /Update app\/src\/foo\.ts/);
  assert.match(stripped, /stays visible inside code fence/);
  assert.match(stripped, /Verify app\/index\.html/);
  assert.doesNotMatch(stripped, /ss_audio\.c/);
  assert.doesNotMatch(stripped, /FabFilter/);
  assert.doesNotMatch(stripped, /ss-wasmgen/);
  assert.doesNotMatch(stripped, /Softube/);
  assert.doesNotMatch(stripped, /lift\/plugins/);
});

test('detectLayer classifies engine, app, and harness tasks accurately and ignores Non-Goals', () => {
  assert.equal(detectLayer({ labels: [{ name: 'lift' }], title: 'Fix UI', body: '' }), 'engine');
  assert.equal(detectLayer({ labels: ['audio'], title: 'Audio glitch', body: '' }), 'engine');
  assert.equal(detectLayer({ title: 'Update lift/crates/ss-build/src/main.rs', body: '' }), 'engine');
  assert.equal(detectLayer({ title: 'Fix ss_vst_bridge.c crash', body: '' }), 'engine');
  assert.equal(detectLayer({ title: 'Add entry to ci/external-extra.tsv', body: '' }), 'engine');
  assert.equal(detectLayer({ labels: ['ui'], title: 'Fix layout', body: '' }), 'app');
  assert.equal(detectLayer({ title: 'Fix app/src/main.ts startup', body: '' }), 'app');
  assert.equal(detectLayer({ title: 'Fix app/index.html title', body: '' }), 'app');
  assert.equal(detectLayer({ title: 'Refactor docs', body: 'Update README' }), 'harness');

  // Engine takes precedence when both engine and app match
  assert.equal(detectLayer({ labels: ['ui', 'runtime'], title: 'Both', body: '' }), 'engine');

  // Mentions strictly inside Non-Goals/対象外 must not trigger engine/app layer
  assert.equal(
    detectLayer({
      title: 'Update app/src/ui.ts',
      body: '## Non-Goals\nDo not modify lift/runtime/ss_audio.c or ss-build.',
    }),
    'app',
  );
  assert.equal(
    detectLayer({
      title: 'Docs cleanup',
      body: '## 対象外と不変条件\nDo not change app/src/main.ts or lift/crates/.',
    }),
    'harness',
  );
});

test('detectExternalGroups identifies each external-extra cache group and ignores Non-Goals', () => {
  assert.deepEqual(EXTERNAL_EXTRA_GROUPS, ['small', 'massive-xl', 'kilohearts', 'bundles', 'softube']);
  assert.deepEqual(detectExternalGroups({ title: 'Fix Valhalla Supermassive preset load' }), ['small']);
  assert.deepEqual(detectExternalGroups({ title: 'Lift Chroma VST3 via Fruity Wrapper', body: 'Chroma.vst3.zip' }), [
    'small',
  ]);
  assert.deepEqual(detectExternalGroups({ title: '内蔵エフェクト Razer Chroma を 1 wasm で届ける' }), []);
  assert.deepEqual(detectExternalGroups({ title: 'Support Massive XL wavetable' }), ['massive-xl']);
  assert.deepEqual(detectExternalGroups({ title: 'Fix Phase Plant / Kilohearts snapins' }), ['kilohearts']);
  assert.deepEqual(detectExternalGroups({ title: 'FabFilter Pro-Q 3 resize fix' }), ['bundles']);
  assert.deepEqual(detectExternalGroups({ title: 'u-he Satin tape plugin' }), ['bundles']);
  assert.deepEqual(detectExternalGroups({ title: 'A.O.M. Invisible Limiter gain' }), ['bundles']);
  assert.deepEqual(detectExternalGroups({ title: 'Softube Saturation Knob UI' }), ['softube']);
  assert.deepEqual(
    detectExternalGroups({
      title: 'Test external-extra/softube and external-extra/small',
      body: '## Non-Goals\nDo not test FabFilter or Kilohearts.',
    }),
    ['small', 'softube'],
  );
  assert.deepEqual(detectExternalGroups({ title: 'Plain app task', body: 'No external plugins.' }), []);
});

test('buildWorkerRoute validates tier/attempt and derives failedAttempts and budgetNote', () => {
  const r1 = buildWorkerRoute({
    issue: { title: 'Fix app/src/boot.ts', body: '' },
    tier: 'primary',
    attempt: 1,
    reason: 'initial',
  });
  assert.deepEqual(r1, {
    tier: 'primary',
    attempt: 1,
    failedAttempts: 0,
    layer: 'app',
    externalGroups: [],
    budgetNote: buildBudgetNote('primary', 'initial'),
    reason: 'initial',
  });

  const rSlow = buildWorkerRoute({
    issue: { title: 'Fix ss-wasmgen bug with Kilohearts', body: '' },
    tier: 'slow',
    attempt: 4,
    reason: 'retry\ninjected',
  });
  assert.equal(rSlow.tier, 'slow');
  assert.equal(rSlow.attempt, 4);
  assert.equal(rSlow.failedAttempts, 3);
  assert.equal(rSlow.layer, 'engine');
  assert.deepEqual(rSlow.externalGroups, ['kilohearts']);
  assert.match(rSlow.budgetNote, /OPENCODE_MODEL_SLOW/);
  assert.equal(rSlow.reason, 'retry injected');

  const rConflict = buildWorkerRoute({
    issue: { title: 'Update app/src/foo.ts' },
    tier: 'primary',
    attempt: 2,
    reason: 'merge-conflict',
  });
  assert.match(rConflict.budgetNote, /merge-conflict/);

  assert.throws(() => buildWorkerRoute({ tier: 'fast', attempt: 1 }), /invalid model_tier/);
  assert.throws(() => buildWorkerRoute({ tier: 'primary', attempt: 0 }), /invalid attempt/);
  assert.throws(() => buildWorkerRoute({ tier: 'primary', attempt: 100 }), /invalid attempt/);
  assert.throws(() => buildWorkerRoute({ tier: 'primary', attempt: 'abc' }), /invalid attempt/);
});

test('route.mjs CLI writes JSON stdout and GITHUB_OUTPUT entries', () => {
  const dir = mkdtempSync(join(tmpdir(), 'worker-route-test-'));
  try {
    const issuePath = join(dir, 'issue.json');
    const ghOutPath = join(dir, 'gh.out');
    writeFileSync(
      issuePath,
      JSON.stringify({
        title: 'Fix lift/runtime/ss_dsp.c with FabFilter Pro-L 2 and GClip',
        body: '## Non-Goals\nIgnore Softube.',
        labels: [{ name: 'runtime' }],
      }),
    );
    writeFileSync(ghOutPath, '');

    const stdout = execFileSync(process.execPath, [ROUTE_CLI, issuePath, '--github-output'], {
      encoding: 'utf8',
      env: {
        ...process.env,
        MODEL_TIER: 'slow',
        ATTEMPT: '3',
        DISPATCH_REASON: 'ci-failure',
        GITHUB_OUTPUT: ghOutPath,
      },
    });
    const parsed = JSON.parse(stdout);
    assert.equal(parsed.tier, 'slow');
    assert.equal(parsed.attempt, 3);
    assert.equal(parsed.failedAttempts, 2);
    assert.equal(parsed.layer, 'engine');
    assert.deepEqual(parsed.externalGroups, ['small', 'bundles']);

    const ghOut = readFileSync(ghOutPath, 'utf8');
    assert.match(ghOut, /^tier=slow$/m);
    assert.match(ghOut, /^attempt=3$/m);
    assert.match(ghOut, /^failed_attempts=2$/m);
    assert.match(ghOut, /^layer=engine$/m);
    assert.match(ghOut, /^external_groups=small,bundles$/m);
    assert.match(ghOut, /^budget=LAST-RESORT OPENCODE_MODEL_SLOW/m);

    // Fails closed on missing GITHUB_OUTPUT when --github-output is requested
    const bad = spawnSync(process.execPath, [ROUTE_CLI, issuePath, '--github-output'], {
      encoding: 'utf8',
      env: { PATH: process.env.PATH, MODEL_TIER: 'primary', ATTEMPT: '1' },
    });
    assert.notEqual(bad.status, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
