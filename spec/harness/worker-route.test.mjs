import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { isolatedEnv } from './_isolated-home.mjs';

import {
  EXTERNAL_EXTRA_GROUPS,
  buildBudgetNote,
  buildWorkerRoute,
  detectCommittedExternalGroups,
  detectExternalGroups,
  detectLayer,
  stripNonGoalsSections,
} from '../../tools/harness/worker/route.mjs';

const HERE = fileURLToPath(new URL('.', import.meta.url));
const ROOT = resolve(HERE, '../..');
const ROUTE_CLI = resolve(ROOT, 'tools/harness/worker/route.mjs');
const NEEDED_GROUPS_SH = resolve(ROOT, '.github/actions/setup-external-extra/needed-groups.sh');
const MANIFEST_GROUPS_SH = resolve(ROOT, '.github/actions/setup-external-extra/manifest-groups.sh');
const PLUGIN_TSV_HEADER = 'key\tguest\trole\tsha256\tsize\thook\targs\tomit\n';
const EXT_PLUGINS_HEADER =
  '名前\t提供元の zip\t形式\tPE の相対パス\t大きさ\tSizeOfImage\timport の DLL\tAVX 系の mnemonic の数\tlift の見込み\tsha256\n';

function makeSyntheticRepo(
  baseDir,
  {
    extraManifest = readFileSync(join(ROOT, 'ci/external-extra.tsv'), 'utf8'),
    coreInstallers = readFileSync(join(ROOT, 'ci/external-installers.txt'), 'utf8'),
    extPlugins = readFileSync(join(ROOT, 'inputs/external-plugins.tsv'), 'utf8'),
    plugins = {},
  } = {},
) {
  mkdirSync(join(baseDir, 'ci'), { recursive: true });
  mkdirSync(join(baseDir, 'inputs'), { recursive: true });
  mkdirSync(join(baseDir, 'lift/plugins'), { recursive: true });
  if (extraManifest !== null) writeFileSync(join(baseDir, 'ci/external-extra.tsv'), extraManifest);
  if (coreInstallers !== null) writeFileSync(join(baseDir, 'ci/external-installers.txt'), coreInstallers);
  if (extPlugins !== null) writeFileSync(join(baseDir, 'inputs/external-plugins.tsv'), extPlugins);
  for (const [slug, content] of Object.entries(plugins)) {
    const dir = join(baseDir, 'lift/plugins', slug);
    mkdirSync(dir, { recursive: true });
    if (content !== null) writeFileSync(join(dir, 'plugin.tsv'), content);
  }
  return baseDir;
}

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
  const liveCommitted = detectCommittedExternalGroups(ROOT);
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
  assert.deepEqual(
    rSlow.externalGroups,
    EXTERNAL_EXTRA_GROUPS.filter((g) => g === 'kilohearts' || liveCommitted.includes(g)),
  );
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

test('live repo: detectCommittedExternalGroups matches needed-groups.sh and unions into engine routes only', () => {
  const manifestGroups = execFileSync('bash', [MANIFEST_GROUPS_SH, join(ROOT, 'ci/external-extra.tsv')], {
    encoding: 'utf8',
    env: isolatedEnv(),
  })
    .trim()
    .split('\n');
  assert.deepEqual(EXTERNAL_EXTRA_GROUPS, manifestGroups);

  const neededOut = execFileSync(
    'bash',
    [
      NEEDED_GROUPS_SH,
      join(ROOT, 'ci/external-extra.tsv'),
      join(ROOT, 'inputs/external-plugins.tsv'),
      join(ROOT, 'lift/plugins'),
    ],
    { encoding: 'utf8', env: isolatedEnv() },
  );
  const expectedCommitted = manifestGroups.filter((g) => {
    const key = `need_${g.replace(/-/g, '_')}`;
    return new RegExp(`^${key}=true$`, 'm').test(neededOut);
  });

  const committed = detectCommittedExternalGroups(ROOT);
  assert.deepEqual(committed, expectedCommitted);
  assert.equal(committed.includes('kilohearts'), true, 'live repo commits khs-filter -> kilohearts');

  // Engine issues with NO mention of Kilohearts (Vital, Maximus, generic lift/runtime/) MUST receive committed groups.
  for (const issue of [
    {
      title: 'Vital VST3 Stage 1 audio verification',
      body: 'Update `lift/plugins/vital/plugin.tsv` and run `ss-build extract`.',
      labels: [{ name: 'plugin-external' }],
    },
    {
      title: 'Maximus ExitProcess(0) root-cause fix',
      body: 'Investigate `lift/runtime/ss_win.c` loader behavior for `lift/plugins/maximus/plugin.tsv`.',
      labels: [{ name: 'plugin-builtin' }],
    },
    {
      title: 'Fix lift/runtime/ss_audio.c buffer wrap',
      body: 'No external plugin names mentioned here.',
    },
  ]) {
    const route = buildWorkerRoute({ issue, tier: 'primary', attempt: 1, repoRoot: ROOT });
    assert.equal(route.layer, 'engine');
    assert.deepEqual(route.externalGroups, committed);
    assert.equal(route.externalGroups.includes('kilohearts'), true);
  }

  // App and harness issues MUST NOT receive external-extra groups even when committed plugins exist on main.
  for (const [issue, expectedLayer] of [
    [{ title: 'Fix app/src/ui.ts toolbar alignment', body: 'Also display Kilohearts label in UI.' }, 'app'],
    [{ title: 'Update docs/HARNESS_V3.md', body: 'Document FabFilter and Kilohearts workflow.' }, 'harness'],
    [
      {
        title: 'E2E probe',
        body: '## Non-Goals\nDo not modify lift/ or Kilohearts.',
      },
      'harness',
    ],
  ]) {
    const route = buildWorkerRoute({ issue, tier: 'primary', attempt: 1, repoRoot: ROOT });
    assert.equal(route.layer, expectedLayer);
    assert.deepEqual(route.externalGroups, []);
  }
});

test('synthetic fixtures: 0 committed groups, custom 6th group, union+dedup ordering, and fail-closed validation', () => {
  const tmp = mkdtempSync(join(tmpdir(), 'worker-route-synth-'));
  try {
    // 1. 0 committed external-extra plugins (only built-in + core OTT/Vital from ci/external-installers.txt) -> []
    const emptyRepo = makeSyntheticRepo(join(tmp, 'empty-repo'), {
      plugins: {
        'fruity-balance':
          `${PLUGIN_TSV_HEADER}` +
          `effects.fruity-balance.dll\tPlugins\\Fruity\\Effects\\Fruity Balance\\Fruity Balance_x64.dll\t本体\t${'1'.repeat(64)}\t1024\tnone\t\t-\n`,
        ott:
          `${PLUGIN_TSV_HEADER}` +
          'effects.ott.ott.dll\tVST3\\OTT.vst3\t本体\t8965c7114506d7a74361233c418b0988ebbd0f7a59d602b9a469c83e31f6fd5a\t3244032\tnone\t--pdata\t-\n',
        vital:
          `${PLUGIN_TSV_HEADER}` +
          'generators.vital.vital.dll\tVST3\\Vital.vst3\t本体\ta622a2c99b4066cd7945a4ab9bbdd698e7632a30702f6f0a7ccbf26a56b576e1\t15571240\tnone\t--pdata\t-\n',
      },
    });
    assert.deepEqual(detectCommittedExternalGroups(emptyRepo), []);
    assert.deepEqual(
      buildWorkerRoute({ issue: { title: 'Fix lift/runtime/ss_win.c' }, repoRoot: emptyRepo }).externalGroups,
      [],
    );
    assert.deepEqual(
      buildWorkerRoute({ issue: { title: 'Fix lift/runtime/ss_win.c for GClip' }, repoRoot: emptyRepo }).externalGroups,
      ['small'],
    );

    // 2. Custom 6th group (synth-pack) committed in lift/plugins/synth-one/plugin.tsv
    const synthSha = 'b'.repeat(64);
    const extra6 = `${readFileSync(join(ROOT, 'ci/external-extra.tsv'), 'utf8')}synth-one\tsynth-pack\tinstallers/SynthOne.zip\t1234567\tSynthOne 1.0 (VST3 zip)\n`;
    const extPlugins6 = `${readFileSync(join(ROOT, 'inputs/external-plugins.tsv'), 'utf8')}SynthOne\tSynthOne.zip\tVST3\tSynthOne.vst3/Contents/x86_64-win/SynthOne.vst3\t987654\t-\tkernel32.dll\t0\t-\t${synthSha}\n`;
    const customRepo = makeSyntheticRepo(join(tmp, 'custom-repo'), {
      extraManifest: extra6,
      extPlugins: extPlugins6,
      plugins: {
        'synth-one':
          `${PLUGIN_TSV_HEADER}` +
          `generators.synth-one.synth_one.dll\tVST3\\SynthOne.vst3\t本体\t${synthSha}\t987654\tnone\t\t-\n`,
      },
    });
    assert.deepEqual(detectCommittedExternalGroups(customRepo), ['synth-pack']);
    // Engine issue with no mention -> ['synth-pack']
    assert.deepEqual(
      buildWorkerRoute({ issue: { title: 'Fix lift/runtime/ss_dsp.c' }, repoRoot: customRepo }).externalGroups,
      ['synth-pack'],
    );
    // Union + deduplication in manifest declaration order (text-matched small + text-matched synth-pack + committed synth-pack)
    assert.deepEqual(
      buildWorkerRoute({
        issue: {
          title: 'Fix lift/runtime/ss_dsp.c with Valhalla Room and external-extra/synth-pack',
          body: 'Also verify external-extra/bundles.',
        },
        repoRoot: customRepo,
      }).externalGroups,
      ['small', 'bundles', 'synth-pack'],
    );
    // App & harness routes stay clean even with custom committed group
    assert.deepEqual(
      buildWorkerRoute({ issue: { title: 'Fix app/src/main.ts for external-extra/synth-pack' }, repoRoot: customRepo })
        .externalGroups,
      [],
    );
    assert.deepEqual(
      buildWorkerRoute({ issue: { title: 'Update README for external-extra/synth-pack' }, repoRoot: customRepo })
        .externalGroups,
      [],
    );

    // 3. Multi-group union + deduplication when both committed (kilohearts + softube) and text-matched (small + kilohearts)
    const multiRepo = makeSyntheticRepo(join(tmp, 'multi-repo'), {
      plugins: {
        'khs-filter': readFileSync(join(ROOT, 'lift/plugins/khs-filter/plugin.tsv'), 'utf8'),
        'saturation-knob':
          `${PLUGIN_TSV_HEADER}` +
          'effects.saturation-knob.dll\tVST3\\Saturation Knob.vst3\t本体\t683c8a1f16f9901a94ccce45526cbe8f566baae3d9ca616353324ed9d295273e\t11574704\tnone\t\t-\n',
      },
    });
    assert.deepEqual(detectCommittedExternalGroups(multiRepo), ['kilohearts', 'softube']);
    assert.deepEqual(
      buildWorkerRoute({
        issue: { title: 'Fix lift/runtime/ss_vst.c for Kilohearts and GClip' },
        repoRoot: multiRepo,
      }).externalGroups,
      ['small', 'kilohearts', 'softube'],
    );

    // 4. Fail-closed on missing files
    assert.throws(() => detectCommittedExternalGroups(join(tmp, 'does-not-exist')), /missing repoRoot/);
    assert.throws(() => detectCommittedExternalGroups(''), /invalid repoRoot/);
    const missingExtra = makeSyntheticRepo(join(tmp, 'missing-extra'), { extraManifest: null });
    assert.throws(() => detectCommittedExternalGroups(missingExtra), /missing external-extra manifest/);
    const missingCore = makeSyntheticRepo(join(tmp, 'missing-core'), { coreInstallers: null });
    assert.throws(() => detectCommittedExternalGroups(missingCore), /missing external-installers list/);
    const missingExtPlugins = makeSyntheticRepo(join(tmp, 'missing-ext-plugins'), { extPlugins: null });
    assert.throws(() => detectCommittedExternalGroups(missingExtPlugins), /missing external-plugins manifest/);
    const missingPluginsDir = makeSyntheticRepo(join(tmp, 'missing-plugins-dir'));
    rmSync(join(missingPluginsDir, 'lift/plugins'), { recursive: true, force: true });
    assert.throws(() => detectCommittedExternalGroups(missingPluginsDir), /missing plugins directory/);

    // 5. Fail-closed on symlinks (manifest, core list, external-plugins.tsv, plugins dir, plugin dir, plugin.tsv)
    const symManifest = makeSyntheticRepo(join(tmp, 'sym-manifest'), { extraManifest: null });
    symlinkSync(join(ROOT, 'ci/external-extra.tsv'), join(symManifest, 'ci/external-extra.tsv'));
    assert.throws(() => detectCommittedExternalGroups(symManifest), /symlinked external-extra manifest/);

    const symCore = makeSyntheticRepo(join(tmp, 'sym-core'), { coreInstallers: null });
    symlinkSync(join(ROOT, 'ci/external-installers.txt'), join(symCore, 'ci/external-installers.txt'));
    assert.throws(() => detectCommittedExternalGroups(symCore), /symlinked external-installers list/);

    const symExt = makeSyntheticRepo(join(tmp, 'sym-ext'), { extPlugins: null });
    symlinkSync(join(ROOT, 'inputs/external-plugins.tsv'), join(symExt, 'inputs/external-plugins.tsv'));
    assert.throws(() => detectCommittedExternalGroups(symExt), /symlinked external-plugins manifest/);

    const symPluginTsv = makeSyntheticRepo(join(tmp, 'sym-plugin-tsv'), { plugins: { ott: null } });
    symlinkSync(join(emptyRepo, 'lift/plugins/ott/plugin.tsv'), join(symPluginTsv, 'lift/plugins/ott/plugin.tsv'));
    assert.throws(() => detectCommittedExternalGroups(symPluginTsv), /symlinked plugin\.tsv/);

    const symPluginDir = makeSyntheticRepo(join(tmp, 'sym-plugin-dir'));
    symlinkSync(join(emptyRepo, 'lift/plugins/ott'), join(symPluginDir, 'lift/plugins/ott'));
    assert.throws(() => detectCommittedExternalGroups(symPluginDir), /symlinked plugin entry/);

    // 6. Fail-closed on malformed manifests, overlap, size mismatch, and unmapped committed installer
    const badAny = makeSyntheticRepo(join(tmp, 'bad-any'), {
      extraManifest: 'foo\tany\tinstallers/Foo.zip\t1234\tFoo\n',
    });
    assert.throws(() => detectCommittedExternalGroups(badAny), /invalid group name/);

    const badDupBase = makeSyntheticRepo(join(tmp, 'bad-dup-base'), {
      extraManifest:
        'foo-a\tsmall\tinstallers/a/Same.zip\t1234\tFoo A\nfoo-b\tbundles\tinstallers/b/Same.zip\t1234\tFoo B\n',
    });
    assert.throws(() => detectCommittedExternalGroups(badDupBase), /duplicate installer basename/);

    const badOverlap = makeSyntheticRepo(join(tmp, 'bad-overlap'), {
      coreInstallers: 'installers/GClipWin64.zip\n',
    });
    assert.throws(() => detectCommittedExternalGroups(badOverlap), /appears in both/);

    const badExtHeader = makeSyntheticRepo(join(tmp, 'bad-ext-header'), {
      extPlugins: 'col1\tcol2\n',
    });
    assert.throws(() => detectCommittedExternalGroups(badExtHeader), /malformed header in external-plugins\.tsv/);

    const badSizeMismatch = makeSyntheticRepo(join(tmp, 'bad-size-mismatch'), {
      plugins: {
        'khs-filter':
          `${PLUGIN_TSV_HEADER}` +
          'effects.khs-filter.khs_filter.dll\tVST3\\kHs Filter.vst3\t本体\t1ff4a9365194e8555b6371b875292be96fa9ebadf9fea119e24e5dec3e526996\t999999\tnone\t\t-\n',
      },
    });
    assert.throws(() => detectCommittedExternalGroups(badSizeMismatch), /external binary size mismatch/);

    const unmappedSha = 'c'.repeat(64);
    const badUnmapped = makeSyntheticRepo(join(tmp, 'bad-unmapped'), {
      extPlugins: `${EXT_PLUGINS_HEADER}Rogue\tRogueInstaller.exe\tVST3\tRogue.vst3\t65536\t-\tkernel32.dll\t0\t-\t${unmappedSha}\n`,
      plugins: {
        rogue: `${PLUGIN_TSV_HEADER}effects.rogue.dll\tVST3\\Rogue.vst3\t本体\t${unmappedSha}\t65536\tnone\t\t-\n`,
      },
    });
    assert.throws(() => detectCommittedExternalGroups(badUnmapped), /maps to undeclared installer/);

    const badPluginHeader = makeSyntheticRepo(join(tmp, 'bad-plugin-header'), {
      plugins: { broken: 'not\ta\theader\n' },
    });
    assert.throws(() => detectCommittedExternalGroups(badPluginHeader), /malformed plugin\.tsv header/);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('route.mjs CLI writes JSON stdout and GITHUB_OUTPUT entries', () => {
  const dir = mkdtempSync(join(tmpdir(), 'worker-route-test-'));
  try {
    const liveCommitted = detectCommittedExternalGroups(ROOT);
    const expectedLive = EXTERNAL_EXTRA_GROUPS.filter(
      (g) => g === 'small' || g === 'bundles' || liveCommitted.includes(g),
    );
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
        ...isolatedEnv(),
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
    assert.deepEqual(parsed.externalGroups, expectedLive);
    assert.equal(parsed.externalGroups.includes('kilohearts'), true);

    const ghOut = readFileSync(ghOutPath, 'utf8');
    assert.match(ghOut, /^tier=slow$/m);
    assert.match(ghOut, /^attempt=3$/m);
    assert.match(ghOut, /^failed_attempts=2$/m);
    assert.match(ghOut, /^layer=engine$/m);
    assert.match(ghOut, new RegExp(`^external_groups=${expectedLive.join(',')}$`, 'm'));
    assert.match(ghOut, /^budget=LAST-RESORT OPENCODE_MODEL_SLOW/m);

    // --repo-root allows isolated synthetic verification via CLI
    const emptyRepo = makeSyntheticRepo(join(dir, 'empty-repo'));
    const synthOut = execFileSync(process.execPath, [ROUTE_CLI, issuePath, '--repo-root', emptyRepo], {
      encoding: 'utf8',
      env: { ...isolatedEnv(), MODEL_TIER: 'primary', ATTEMPT: '1' },
    });
    assert.deepEqual(JSON.parse(synthOut).externalGroups, ['small', 'bundles']);

    // Fails closed on malformed/missing manifest via --repo-root
    const badRepo = spawnSync(process.execPath, [ROUTE_CLI, issuePath, '--repo-root', join(dir, 'missing-repo')], {
      encoding: 'utf8',
      env: { PATH: process.env.PATH, MODEL_TIER: 'primary', ATTEMPT: '1' },
    });
    assert.notEqual(badRepo.status, 0);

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
