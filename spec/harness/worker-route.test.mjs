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

test('detectLayer prevents ss-Oz bundle misses on diagnostic/E2E tasks (#2677/#2683/#2626/#2606/#2574)', () => {
  // #2677 pattern: mentions lift/runtime/ss_webview2.c in background, forbids editing app/ & lift/, E2E-only accept
  const issue2677 = {
    title: 'Theme 画面の #05070a の箱の出所を記録する診断を足す（診断のみ・#2338 の前提）',
    body: [
      '## 前提',
      '- 箱の候補は `lift/runtime/ss_webview2.c` の K_PUT_RECT と `lift/runtime/ss_win.c` にある。',
      '## 要件',
      '1. 製品コード（`app/`・`lift/`）を変えない。診断のみとし、判定はしない。',
      '```accept',
      'node tools/e2e/run.mjs --only visual/theme-box-owner-probe',
      '```',
    ].join('\n'),
  };
  assert.equal(detectLayer(issue2677), 'harness');

  // #2643 / #2660 / #2676 / #2683 / #2698 / #2644 / #2626 / #2606 / #2574 / EN prohibition variants
  for (const [line, expectedLayer] of [
    ['製品コード（`app/`・`lift/`）と feature 表は変えない。', 'harness'],
    ['製品コード（app/・lift/・Worker）は変更しない。', 'harness'],
    ['app/ と lift/ のコードは変更しない。', 'harness'],
    ['製品コード（`app/`・`lift/`）、既存シナリオ、`tools/e2e/features/*.tsv`、`expectFail` を変えない。', 'harness'],
    ['製品コード（`lift/runtime/`・`app/src/`）、`tools/e2e/lib/` は変更しない。', 'app'],
    ['製品コード（`app/`・`lift/runtime/`）、golden、`expectFail` は変更しない。', 'harness'],
    ['製品コード（`lift/runtime/`・`app/src/`）は変更しない。', 'app'],
    ['Do not modify app/ or lift/.', 'harness'],
    ['Do not touch product code (app/ or lift/runtime/).', 'harness'],
  ]) {
    const issue = {
      title: 'E2E diagnostic probe',
      body: `## 前提\n\`lift/runtime/ss_win.c\` のログを読む。\n## 要件\n${line}\n\`\`\`accept\nnode tools/e2e/run.mjs --only visual/probe\n\`\`\``,
    };
    assert.equal(detectLayer(issue), expectedLayer, `expected ${expectedLayer} for: ${line}`);
  }

  // App task mentioning lift/ prohibition preserves app layer (non-engine)
  assert.equal(
    detectLayer({
      title: 'Fix UI startup',
      body: 'app/src/main.ts を直す。\n製品コード（lift/）は変えない。',
    }),
    'app',
  );

  // Guards that MUST stay engine:
  // 1) Engine label overrides prose negation
  assert.equal(
    detectLayer({
      labels: ['runtime'],
      title: 'Probe',
      body: 'Do not modify lift/.\n```accept\nnode tools/e2e/run.mjs --only visual/probe\n```',
    }),
    'engine',
  );
  // 2) accept invoking ss-build or cargo overrides prose negation
  assert.equal(
    detectLayer({
      title: 'Probe',
      body: 'Do not modify lift/.\n```accept\ncargo test --locked --manifest-path lift/Cargo.toml -p ss-build\n```',
    }),
    'engine',
  );
  // 3) Subpath-only negation (lift/harness/...) must NOT suppress engine layer
  assert.equal(
    detectLayer({
      title: 'Fix runtime',
      body: 'Do not modify lift/harness/b2d1/foo.c; update lift/runtime/ss_win.c instead.',
    }),
    'engine',
  );
  // 4) Clause-separated, sub-object, exception-scoped, or sub-item negation must NOT suppress engine layer
  for (const body of [
    'lift/ を直し、設定は変えない。',
    'lift/ の既存テストは変更しない。\nlift/runtime/ss_win.c を直す。',
    '1. `lift/runtime/ss_win.c` の K_PUT_RECT を直す。\n2. 製品コード（`app/`・`lift/`）の既存テストは変えない。\n```accept\nnode tools/e2e/run.mjs --only visual/probe\n```',
    'lift/runtime/ss_win.c の K_PUT_RECT を直す。\n製品コード（`lift/`）は公開 API を変えない。\n```accept\nnode tools/e2e/run.mjs --only visual/probe\n```',
    'lift/runtime/ss_win.c の K_PUT_RECT を直す。\n製品コード（`lift/`）、公開 API を変えない。\n```accept\nnode tools/e2e/run.mjs --only visual/probe\n```',
    '1. lift/runtime/ss_win.c の K_PUT_RECT を直す。\n2. 製品コード（`lift/`）は変えない（`lift/runtime/ss_win.c` を除く）。\n```accept\nnode tools/e2e/run.mjs --only visual/probe\n```',
    'Fix lift/runtime/ss_win.c. Do not modify lift/. Exception: lift/runtime/ss_win.c.\n```accept\nnode tools/e2e/run.mjs --only visual/probe\n```',
    '## 前提\nBackground.\n## 要件\n1. lift/runtime/ss_win.c を直す。\n2. 製品コード（`app/`・`lift/`）は変えない（`lift/runtime/ss_win.c` を除く）。',
    'lift/runtime/ss_win.c の K_PUT_RECT を直す。\n製品コード（`lift/`）は外部仕様を変えない。',
    'lift/runtime/ss_win.c の K_PUT_RECT を直す。\n製品コード（`lift/`）は表示の色を変えない。',
    'lift/runtime/ss_win.c の K_PUT_RECT を直す。\nDo not modify existing tests in lift/.\n```accept\nnode tools/e2e/run.mjs --only visual/probe\n```',
    '製品コード（`app/`・`lift/`）を変更するが、設定は変えない。',
    'Do not modify lift/ tests.\nFix lift/runtime/ss_win.c.',
  ]) {
    assert.equal(detectLayer({ title: 'Fix runtime', body }), 'engine', `expected engine for: ${body}`);
  }
  // 5) Negation inside fenced code block must NOT suppress engine layer (title has no lift/ mention)
  assert.equal(
    detectLayer({
      title: 'Investigate runtime window crash',
      body: '## 背景\nInvestigate lift/runtime/ss_win.c failure.\n```md\nDo not modify lift/.\n```',
    }),
    'engine',
  );
  // 6) All HRN-14 bundle-cache-key.sh non-lift input classes route to engine (even if lift/ is banned)
  for (const body of [
    'ci/external-extra.tsv に行を追加。lift/ は変えない。\n```accept\nnode tools/e2e/run.mjs --only plugins/probe\n```',
    'Update ci/versions.env LLVM pin.',
    'Update ./ci/versions.env LLVM pin.',
    'Update inputs/p3-profile.tsv thresholds.',
    'Update ./inputs/p3-profile.baseline.json.',
    'Edit files under `ci/` and `inputs/`.',
    'Update app/src/bundle/pack.ts manifest schema.',
    'Fix app/scripts/extract-installer.mjs hash check.',
    'Fix tools/external-inputs/extract.mjs zip check.',
    'Update tools/plugin-layout/build.mjs.',
    'Fix tools/installer-files.mjs parser.',
    'Fix tools/place-plugin-dlls.mjs strict check.',
    'Update .github/workflows/ci.yml engine cache step.',
    'Update .github/actions/setup-engine-assets/action.yml.',
    'Update tools/harness/run-engine-gates.sh.',
    'Update tools/harness/extract-resources.sh.',
    'Update tools/harness/bundle-cache-key.sh.',
    'Update tools/harness/verify-engine-bundle.sh.',
  ]) {
    assert.equal(detectLayer({ title: 'Engine input change', body }), 'engine', `expected engine for: ${body}`);
  }
  // 6b) Nested paths (spec/ci/, tests/inputs/) and prose ("user inputs/outputs", "ci/cd") must stay harness
  for (const body of [
    'node --test spec/ci/worker-route.test.mjs spec/harness/worker-route.test.mjs',
    'Update spec/ci/foo.test.mjs only.',
    'Validate user inputs/outputs cleanly.',
    'Document user inputs/outputs.',
    'Document ci/cd pipeline conventions.',
    'Update tests/inputs/sample.tsv fixture.',
    'Update spec/tools/external-inputs/foo.test.mjs.',
    'Update docs/app/scripts/notes.md.',
    'Avoid ../ci/versions.env relative parent references.',
  ]) {
    assert.equal(detectLayer({ title: 'Harness-only task', body }), 'harness', `expected harness for: ${body}`);
  }
  // 7) Product-code prohibition whose parenthesized scope omits lift/ (e.g. "製品コード（app/）は変えない") keeps engine
  assert.equal(
    detectLayer({
      title: 'Fix theme box rendering',
      body: '1. lift/runtime/ss_webview2.c の K_PUT_RECT を直す。\n2. 製品コード（app/）は変えない。\n```accept\nnode tools/e2e/run.mjs --only visual/theme-box\n```',
    }),
    'engine',
  );
  // 8) Scope-limiting phrasing ("の他のファイルは変えない" / "except lift/" / "other files") stays engine
  for (const text of [
    '1. lift/runtime/ss_win.c のみ直す。\n2. 製品コード（`app/`・`lift/`）の他のファイルは変えない。\n```accept\nnode tools/e2e/run.mjs --only visual/probe\n```',
    'lift/ 以外は変更しない。',
    'lift/ を除き変更しない。',
    '製品コード（app/・lift/）以外は変更しない。lift/runtime/ss_win.c を直す。',
    'Do not modify other files in product code (app/ or lift/). Fix lift/runtime/ss_win.c.',
    'Do not modify anything except lift/.',
    'Do not modify files outside lift/.',
  ]) {
    assert.equal(detectLayer({ title: 'Scoped engine change', body: text }), 'engine', `expected engine for: ${text}`);
  }
  // 9) Unbounded ss_*.c pattern preserves matching ss_*.cpp / ss_*.cc engine sources
  assert.equal(detectLayer({ title: 'Fix ss_b2d.cpp crash', body: '' }), 'engine');

  // Real engine tasks (#2242 OTT / #2680 runtime diagnostic) stay engine
  const ott2242 = {
    title: 'OTT VST3 slice',
    body: [
      'Update `lift/plugins/ott/plugin.tsv` and `lift/crates/ss-build/src/plugins.rs`.',
      '```accept',
      'cargo test --locked --manifest-path lift/Cargo.toml -p ss-build && lift/target/release/ss-build extract && lift/target/release/ss-build engine && lift/target/release/ss-build bundle && node tools/plugin-run/run.mjs lift/out-app/bundle/raw/ss-Oz ott',
      '```',
    ].join('\n'),
  };
  assert.equal(detectLayer(ott2242), 'engine');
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
