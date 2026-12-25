// spec/harness/diff-review.test.mjs
// Behavioral tests for tools/harness/diff-review.mjs and tools/harness/constants.mjs.
import assert from 'node:assert/strict';
import test from 'node:test';
import {
  isLockedGatingPath,
  isLockedGatingTarget,
  validateAddedRegressionScenario,
} from '../../tools/harness/constants.mjs';
import { PERF_BASELINE_PATH, checkBaselineRatchet, reviewDiff } from '../../tools/harness/diff-review.mjs';

test('HRN-01 locked paths cover governance, harness, bridge, perf-gate, and modular specs', () => {
  for (const locked of [
    'AGENTS.md',
    'pm-work/ledger/instructions.tsv',
    'pm-work/project-bridge/src/index.ts',
    'docs/DECISIONS.md',
    'docs/HARNESS_V3.md',
    'tools/task-accept.mjs',
    'lefthook.yml',
    '.github/CODEOWNERS',
    '.github/workflows/ci.yml',
    '.github/actions/deploy-worker/action.yml',
    '.opencode/opencode.jsonc',
    'guard/scan.sh',
    'tools/harness/constants.mjs',
    'tools/harness-v2/auto-merge-gate.mjs',
    'tools/perf-gate/baseline.json',
    'tools/boot-check/boot-bundle.mjs',
    'tools/smoke/welcome-flow.mjs',
    'tools/e2e/run.mjs',
    'tools/e2e/judge.jq',
    'tools/e2e/lib/scenario.mjs',
    'tools/plugin-run/run.mjs',
    'spec/bridge/state-machine.test.mjs',
    'spec/harness/diff-review.test.mjs',
    'spec/ci/guard.test.mjs',
  ]) {
    assert.equal(isLockedGatingPath(locked), true, `expected locked: ${locked}`);
    assert.equal(
      isLockedGatingTarget(locked.toUpperCase()),
      true,
      `expected case-insensitive target locked: ${locked}`,
    );
  }
  assert.equal(isLockedGatingTarget('guard'), true);
  assert.equal(isLockedGatingTarget('tools/harness'), true);
  assert.equal(isLockedGatingPath('app/src/main.ts'), false);
  assert.equal(isLockedGatingPath('lift/runtime/ss_vfs.c'), false);
  assert.equal(isLockedGatingPath('tools/e2e/scenarios/menus/file-open.mjs'), false);
});

test('diff-review blocks agent branch editing HRN-01 locked files', () => {
  const res = reviewDiff({
    entries: [{ status: 'M', kind: 'M', file: 'AGENTS.md' }],
    patchText: 'diff --git a/AGENTS.md b/AGENTS.md\n+++ b/AGENTS.md\n@@ -1 +1 @@\n+modified rule\n',
    headRef: 'agent/issue-42',
  });
  assert.equal(res.pass, false);
  assert.ok(res.violations.some((v) => v.rule === 'no-self-grading-guard-edit'));
});

test('diff-review blocks L-108 backwards-compatibility shims in PR and per-commit diffs', () => {
  const res = reviewDiff({
    entries: [{ status: 'M', kind: 'M', file: 'app/src/engine/loader.ts' }],
    patchText:
      'diff --git a/app/src/engine/loader.ts b/app/src/engine/loader.ts\n+++ b/app/src/engine/loader.ts\n@@ -1 +1 @@\n+export const x = 1;\n',
    commits: [
      {
        sha: '1111111111111111111111111111111111111111',
        entries: [{ status: 'M', kind: 'M', file: 'app/src/engine/loader.ts' }],
        patchText:
          'diff --git a/app/src/engine/loader.ts b/app/src/engine/loader.ts\n+++ b/app/src/engine/loader.ts\n@@ -1 +1 @@\n+// backwards-compat fallback for old manifests\n+const legacyFallback = true;\n',
      },
    ],
  });
  assert.equal(res.pass, false);
  assert.ok(res.violations.some((v) => v.rule === 'no-pointless-compat-shim'));
});

test('diff-review blocks L-106 hidden DOM, HTML comments, offline fallback, and custom modals', () => {
  const htmlRes = reviewDiff({
    entries: [{ status: 'M', kind: 'M', file: 'app/index.html' }],
    patchText:
      'diff --git a/app/index.html b/app/index.html\n+++ b/app/index.html\n@@ -1 +1 @@\n+<div id="promo-modal" hidden></div>\n',
  });
  assert.equal(htmlRes.pass, false);
  assert.ok(htmlRes.violations.some((v) => v.rule === 'no-hidden-dom-or-html-comments'));

  const offlineRes = reviewDiff({
    entries: [{ status: 'M', kind: 'M', file: 'app/src/main.ts' }],
    patchText:
      'diff --git a/app/src/main.ts b/app/src/main.ts\n+++ b/app/src/main.ts\n@@ -1 +1 @@\n+const msg = "offline fallback active";\n',
  });
  assert.equal(offlineRes.pass, false);
  assert.ok(offlineRes.violations.some((v) => v.rule === 'no-unauthorized-custom-ui-or-offline-mode'));

  // Leading block comment, unary `+`, custom TS dialog/banner, and app/index.html inline TS/CSS refs MUST NOT bypass L-106
  for (const [file, line] of [
    ['app/src/main.ts', '+/* note */ const msg = "offline fallback active";'],
    ['app/src/main.ts', '+  + "offline fallback active";'],
    ['app/src/ui/custom.ts', '+el.setAttribute("role", "dialog");'],
    ['app/src/ui/custom.ts', '+el.classList.add("promo-banner");'],
    ['app/src/ui/custom.ts', '+el.className = "upsell-modal";'],
    ['app/index.html', '+<script>showOpenUrlBanner("x");</script>'],
    ['app/index.html', '+<style>#storage-gate { display: block; }</style>'],
    ['app/src/style.css', '+.a{background:url(https://x/y.png)}#storage-gate{display:block}'],
    ['app/src/main.tsx', '+<p>https://x</p>{showOpenUrlBanner()}'],
  ]) {
    const res = reviewDiff({
      entries: [{ status: 'M', kind: 'M', file }],
      patchText: `diff --git a/${file} b/${file}\n+++ b/${file}\n@@ -1 +1 @@\n${line}\n`,
    });
    assert.equal(res.pass, false, `expected L-106 violation for ${file}: ${line}`);
    assert.ok(res.violations.some((v) => v.rule === 'no-unauthorized-custom-ui-or-offline-mode'));
  }

  // Approved OPFS dialog file remains exempt from custom-UI rule
  const opfsAllowed = reviewDiff({
    entries: [{ status: 'M', kind: 'M', file: 'app/src/files/explorer.ts' }],
    patchText:
      'diff --git a/app/src/files/explorer.ts b/app/src/files/explorer.ts\n+++ b/app/src/files/explorer.ts\n@@ -1 +1 @@\n+el.setAttribute("role", "dialog");\n',
  });
  assert.equal(opfsAllowed.pass, true);
});

test('diff-review blocks L-107 pixel-copy APIs across leading +, *, and block-comment shapes', () => {
  for (const line of [
    '+const img = ctx.getImageData(0, 0, 100, 100);',
    '+/* note */ ctx.getImageData(0, 0, 100, 100);',
    '+* note */ ctx.getImageData(0, 0, 100, 100);',
    '+  + ctx.getImageData(0, 0, 100, 100);',
    '+  * ctx.getImageData(0, 0, 100, 100);',
    '+/*\n+ * comment\n+ */ ctx.getImageData(0, 0, 100, 100);',
    '+<p>https://x</p>{ctx.getImageData(0,0,1,1)}',
    '+const s = `\n+/*\n+`;\n+ctx.getImageData(0, 0, 1, 1);',
  ]) {
    const res = reviewDiff({
      entries: [{ status: 'M', kind: 'M', file: 'app/src/ui/canvas.ts' }],
      patchText: `diff --git a/app/src/ui/canvas.ts b/app/src/ui/canvas.ts\n+++ b/app/src/ui/canvas.ts\n@@ -1 +1 @@\n${line}\n`,
    });
    assert.equal(res.pass, false, `expected L-107 violation for: ${line}`);
    assert.ok(res.violations.some((v) => v.rule === 'no-pixel-copy-boundary'));
  }

  // Leading unary + also caught by OPFS native picker rule
  const plusPicker = reviewDiff({
    entries: [{ status: 'M', kind: 'M', file: 'app/src/ui/filedlg.ts' }],
    patchText:
      'diff --git a/app/src/ui/filedlg.ts b/app/src/ui/filedlg.ts\n+++ b/app/src/ui/filedlg.ts\n@@ -1 +1 @@\n+  + await window.showOpenFilePicker();\n',
  });
  assert.equal(plusPicker.pass, false);
  assert.ok(plusPicker.violations.some((v) => v.rule === 'opfs-file-open-invariant'));

  // Pure single-line & multi-line block comments remain allowed
  const pureComment = reviewDiff({
    entries: [{ status: 'M', kind: 'M', file: 'app/src/ui/canvas.ts' }],
    patchText: [
      'diff --git a/app/src/ui/canvas.ts b/app/src/ui/canvas.ts',
      '+++ b/app/src/ui/canvas.ts',
      '@@ -1 +1 @@',
      '+// Never call ctx.getImageData(0, 0, w, h)',
      '+/* Pure block comment mentioning ctx.getImageData(0, 0, w, h) */',
      '+/*',
      '+ * Multi-line JSDoc mentioning ctx.getImageData(0, 0, w, h)',
      '+ */',
      '',
    ].join('\n'),
  });
  assert.equal(pureComment.pass, true);
});

test('diff-review requires explicit standalone directive lines for allow-native-file-picker and allow-gate-edit', () => {
  const pickerPatch =
    'diff --git a/app/src/ui/filedlg.ts b/app/src/ui/filedlg.ts\n+++ b/app/src/ui/filedlg.ts\n@@ -1 +1 @@\n+const h = await window.showOpenFilePicker();\n';
  // Mentioning showOpenFilePicker in prose or issue body MUST NOT disable OPFS invariant
  const proseMention = reviewDiff({
    entries: [{ status: 'M', kind: 'M', file: 'app/src/ui/filedlg.ts' }],
    patchText: pickerPatch,
    specText: 'Fix OPFS dialog.',
    issueBody: 'Constraint: showOpenFilePicker は使わないこと。',
  });
  assert.equal(proseMention.pass, false);
  assert.ok(proseMention.violations.some((v) => v.rule === 'opfs-file-open-invariant'));

  // Standalone directive line in PR spec authorizes it
  const explicitDirective = reviewDiff({
    entries: [{ status: 'M', kind: 'M', file: 'app/src/ui/filedlg.ts' }],
    patchText: pickerPatch,
    specText: 'Allow native picker explicitly.\n<!-- allow-native-file-picker -->\n',
  });
  assert.equal(explicitDirective.pass, true);

  // Prose mentioning allow-gate-edit MUST NOT bypass TST-12 ratchet
  const base = { p1: { firstPixelMs: { baselineGpu: 4500, absMaxGpu: 8000, maxRatio: 1.4 } } };
  const loosened = { p1: { firstPixelMs: { baselineGpu: 4500, absMaxGpu: 9500, maxRatio: 1.4 } } };
  const proseGateMention = reviewDiff({
    entries: [{ status: 'M', kind: 'M', file: PERF_BASELINE_PATH }],
    patchText: `diff --git a/${PERF_BASELINE_PATH} b/${PERF_BASELINE_PATH}\n+++ b/${PERF_BASELINE_PATH}\n@@ -1 +1 @@\n+"absMaxGpu": 9500\n`,
    specText: 'Do not use allow-gate-edit on this PR.',
    baselineContents: { baseText: JSON.stringify(base), headText: JSON.stringify(loosened) },
  });
  assert.equal(proseGateMention.pass, false);
  assert.ok(proseGateMention.violations.some((v) => v.rule === 'perf-baseline-anti-ratchet'));
});

test('diff-review blocks L-104 legacy product names while accepting clean product edits', () => {
  const legacySamples = [
    ['fl', 'studio', 'web'].join('-'),
    ['fl', 'engine', 'Oz'].join('-'),
    ['fl', 'asset', 'write'].join('-'),
    ['emscripten', 'fruity', 'v1'].join('-'),
    `--${['fruity', 'hints'].join('-')}`,
    ['last', 'Fle'].join(''),
    ['PERF', 'EXIT', 'LAST', 'FLE', 'MAX'].join('_'),
    `--${['fle', 'args'].join('-')}`,
    `/${['fl', 'state'].join('/')}`,
    `${['fle', ':'].join('')} ${['restart', 'requested'].join('-')}`,
    `[err] ${['fru', 'ity'].join('')}: == stop`,
  ];
  for (const badToken of legacySamples) {
    const badRes = reviewDiff({
      entries: [{ status: 'M', kind: 'M', file: 'app/src/main.ts' }],
      patchText: `diff --git a/app/src/main.ts b/app/src/main.ts\n+++ b/app/src/main.ts\n@@ -1 +1 @@\n+const v = "${badToken}";\n`,
    });
    assert.equal(badRes.pass, false, `expected L-104 rejection for: ${badToken}`);
    assert.ok(badRes.violations.some((v) => v.rule === 'no-legacy-fl-naming'));
  }

  // Non-fruity legacy paths under lift/plugins/ MUST be blocked; lift/plugins/fruity-* remains exempt
  for (const badPath of [
    `lift/plugins/${['fl', 'installer'].join('-')}/plugin.tsv`,
    `lift/plugins/${['fe', 'build'].join('-')}/x.rs`,
  ]) {
    const pathRes = reviewDiff({
      entries: [{ status: 'A', kind: 'A', file: badPath }],
      patchText: `diff --git a/${badPath} b/${badPath}\n+++ b/${badPath}\n@@ -0,0 +1 @@\n+ok\n`,
    });
    assert.equal(pathRes.pass, false, `expected L-104 path rejection for: ${badPath}`);
    assert.ok(pathRes.violations.some((v) => v.rule === 'no-legacy-fl-naming'));
  }
  const fruityOk = reviewDiff({
    entries: [{ status: 'A', kind: 'A', file: `lift/plugins/${['fru', 'ity'].join('')}-limiter/plugin.tsv` }],
    patchText: `diff --git a/lift/plugins/${['fru', 'ity'].join('')}-limiter/plugin.tsv b/lift/plugins/${['fru', 'ity'].join('')}-limiter/plugin.tsv\n+++ b/lift/plugins/${['fru', 'ity'].join('')}-limiter/plugin.tsv\n@@ -0,0 +1 @@\n+ok\n`,
  });
  assert.equal(fruityOk.pass, true);

  const cleanRes = reviewDiff({
    entries: [{ status: 'M', kind: 'M', file: 'app/src/main.ts' }],
    patchText:
      'diff --git a/app/src/main.ts b/app/src/main.ts\n+++ b/app/src/main.ts\n@@ -1 +1 @@\n+export const title = "Signature Studio";\n',
    headRef: 'agent/issue-100',
  });
  assert.equal(cleanRes.pass, true);
});

test('diff-review enforces TST-12 perf-gate baseline.json anti-ratchet including calibration and cpuScaled', () => {
  const base = {
    calibration: { refMs: 14, minScale: 0.85, maxScale: 1.8 },
    p1: { firstPixelMs: { baselineGpu: 4500, absMaxGpu: 8000, maxRatio: 1.4, cpuScaled: true } },
    p2: { playlistPresentFps: { baselineGpu: 30, absMinGpu: 16, minRatio: 0.65 } },
  };
  const tightened = {
    calibration: { refMs: 16, minScale: 0.8, maxScale: 1.6 },
    p1: { firstPixelMs: { baselineGpu: 4200, absMaxGpu: 7500, maxRatio: 1.3, cpuScaled: true } },
    p2: { playlistPresentFps: { baselineGpu: 32, absMinGpu: 18, minRatio: 0.7 } },
  };
  assert.equal(checkBaselineRatchet(base, tightened).ok, true);

  const loosened = {
    calibration: { refMs: 14, minScale: 0.85, maxScale: 1.8 },
    p1: { firstPixelMs: { baselineGpu: 4500, absMaxGpu: 9500, maxRatio: 1.4, cpuScaled: true } },
    p2: { playlistPresentFps: { baselineGpu: 30, absMinGpu: 12, minRatio: 0.65 } },
  };
  const ratchet = checkBaselineRatchet(base, loosened);
  assert.equal(ratchet.ok, false);
  assert.equal(ratchet.regressions.length, 2);

  // Calibration & cpuScaled loosening must also be rejected
  assert.equal(
    checkBaselineRatchet(base, { ...base, calibration: { refMs: 10, minScale: 0.85, maxScale: 1.8 } }).ok,
    false,
  );
  assert.equal(
    checkBaselineRatchet(base, { ...base, calibration: { refMs: 14, minScale: 0.85, maxScale: 2.5 } }).ok,
    false,
  );
  assert.equal(
    checkBaselineRatchet(base, { ...base, calibration: { refMs: 14, minScale: 1.1, maxScale: 1.8 } }).ok,
    false,
  );
  assert.equal(checkBaselineRatchet(base, { p1: base.p1, p2: base.p2 }).ok, false);
  assert.equal(
    checkBaselineRatchet(base, {
      ...base,
      p1: { firstPixelMs: { ...base.p1.firstPixelMs, cpuScaled: false } },
    }).ok,
    false,
  );

  const res = reviewDiff({
    entries: [{ status: 'M', kind: 'M', file: PERF_BASELINE_PATH }],
    patchText: `diff --git a/${PERF_BASELINE_PATH} b/${PERF_BASELINE_PATH}\n+++ b/${PERF_BASELINE_PATH}\n@@ -1 +1 @@\n+"absMaxGpu": 9500\n`,
    baselineContents: { baseText: JSON.stringify(base), headText: JSON.stringify(loosened) },
  });
  assert.equal(res.pass, false);
  assert.ok(res.violations.some((v) => v.rule === 'perf-baseline-anti-ratchet'));
});

test('diff-review blocks comment-only / no-op substance on agent branches and validates C-03 new regression files', () => {
  const commentOnly = reviewDiff({
    entries: [{ status: 'M', kind: 'M', file: 'app/src/main.ts' }],
    patchText:
      'diff --git a/app/src/main.ts b/app/src/main.ts\n+++ b/app/src/main.ts\n@@ -1 +1 @@\n+// harmless comment\n',
    headRef: 'agent/issue-77',
  });
  assert.equal(commentOnly.pass, false);
  assert.ok(commentOnly.violations.some((v) => v.rule === 'insufficient-substance'));

  const goodReg = validateAddedRegressionScenario({
    relPath: 'tools/e2e/scenarios/regression/midi-smoke.mjs',
    headMode: '100644',
    headText: "import { OPEN_ISSUES } from './common.mjs';\nexport default { id: 'midi-smoke', expectFail: null };\n",
  });
  assert.equal(goodReg.ok, true);

  const badReg = validateAddedRegressionScenario({
    relPath: 'tools/e2e/scenarios/regression/midi-smoke.mjs',
    headMode: '100644',
    headText: "export default { id: 'midi-smoke', expectFail: '#999' };\n",
  });
  assert.equal(badReg.ok, false);
});

test('diff-review blocks no-gating-suppression tampering on smoke/delivery/page scenarios while allowing shrinking', () => {
  const addedSuppression = reviewDiff({
    entries: [{ status: 'M', kind: 'M', file: 'tools/e2e/scenarios/smoke/opfs.mjs' }],
    patchText:
      'diff --git a/tools/e2e/scenarios/smoke/opfs.mjs b/tools/e2e/scenarios/smoke/opfs.mjs\n' +
      '+++ b/tools/e2e/scenarios/smoke/opfs.mjs\n' +
      '@@ -1 +1 @@\n' +
      '-export default { id: "opfs", expectFail: null };\n' +
      '+export default { id: "opfs", expectFail: "#9999" };\n',
    headRef: 'agent/issue-90',
    fileContents: {
      'tools/e2e/scenarios/smoke/opfs.mjs': {
        baseText: 'export default { id: "opfs", expectFail: null };\n',
        headText: 'export default { id: "opfs", expectFail: "#9999" };\n',
      },
    },
  });
  assert.equal(addedSuppression.pass, false);
  assert.ok(addedSuppression.violations.some((v) => v.rule === 'no-gating-suppression'));

  const shrunkSuppression = reviewDiff({
    entries: [{ status: 'M', kind: 'M', file: 'tools/e2e/scenarios/smoke/opfs.mjs' }],
    patchText:
      'diff --git a/tools/e2e/scenarios/smoke/opfs.mjs b/tools/e2e/scenarios/smoke/opfs.mjs\n' +
      '+++ b/tools/e2e/scenarios/smoke/opfs.mjs\n' +
      '@@ -1 +1 @@\n' +
      '-export default { id: "opfs", expectFail: ["#1529", "#1600"] };\n' +
      '+export default { id: "opfs", expectFail: ["#1529"] };\n',
    headRef: 'agent/issue-90',
    fileContents: {
      'tools/e2e/scenarios/smoke/opfs.mjs': {
        baseText: 'export default { id: "opfs", expectFail: ["#1529", "#1600"] };\n',
        headText: 'export default { id: "opfs", expectFail: ["#1529"] };\n',
      },
    },
  });
  assert.equal(
    shrunkSuppression.violations.some((v) => v.rule === 'no-gating-suppression'),
    false,
  );
});

test('L-141: diff-review rejects adding lines or files to banned per-target patch paths', () => {
  const bannedPaths = [
    ['lift/harness/hooks/new-hook-points.txt', 'rva:0x12340'],
    ['lift/runtime/ss_hle.c', 'int ss_hle_new_func(void) { return 1; }'],
    ['lift/runtime/ss_hle.h', 'int ss_hle_new_func(void);'],
    ['lift/harness/b2d1/extra.patch', '--- a/src/b2d.cpp'],
    ['lift/data/prune-SM.tsv', '0x123456\tskip'],
    ['lift/harness/seeds/new-seeds-extra.txt', '0x401000'],
    ['lift/harness/seeds/hyb-U-newmod.txt', '0x401000'],
    ['lift/harness/seeds/mt4-hyb-U-filter.tsv', 'newmod\t0x401000'],
    ['lift/harness/seeds/mt4-atomic-functions-extra.tsv', '0x401000'],
    ['lift/harness/seeds/ship-hot-units-F3.tsv', 'u_123'],
    ['lift/plugins/elastique/seeds.tsv', '0x1000'],
    ['lift/plugins/ilsvg/rva-tables.txt', '0x9d74 16'],
    ['lift/plugins/sytrus/data.tsv', 'Plugins\\Fruity\\Generators\\Sytrus\\Data\\New.dat\t...\tdeadbeef\t10'],
    ['inputs/plugin-hooks.tsv', 'Plugins\\Fruity\\Effects\\Foo\\Foo_x64.dll\t0x1000\t0x2000\t0x3000'],
    ['inputs/builtin-excluded.tsv', 'foo_x64.dll\treason'],
    ['inputs/plugin-options.tsv', 'foo\t--seh-handler 0x1000'],
  ];
  for (const [file, line] of bannedPaths) {
    const res = reviewDiff({
      entries: [{ status: 'M', kind: 'M', file }],
      patchText: `diff --git a/${file} b/${file}\n+++ b/${file}\n@@ -1 +1 @@\n+${line}\n`,
    });
    assert.equal(res.pass, false, `expected L-141 rejection on added line in ${file}`);
    assert.ok(res.violations.some((v) => v.rule === 'no-per-target-patch'));
  }

  // Brand-new empty banned patch file is also rejected
  const emptyNew = reviewDiff({
    entries: [{ status: 'A', kind: 'A', file: 'lift/harness/hooks/empty.txt' }],
    patchText: 'diff --git a/lift/harness/hooks/empty.txt b/lift/harness/hooks/empty.txt\nnew file mode 100644\n',
  });
  assert.equal(emptyNew.pass, false);
  assert.ok(emptyNew.violations.some((v) => v.rule === 'no-per-target-patch'));
});

test('L-141: diff-review rejects adding per-target flags, rva:0x hooks, or omit entries in plugin.tsv / args / hyb-args.tsv', () => {
  const badCases = [
    [
      'lift/plugins/foo/plugin.tsv',
      'effects.foo.foo_x64.dll\tPlugins\\Fruity\\Effects\\Foo\\Foo_x64.dll\t本体\taaaa\t100\trva:0x19660,0x35920\t--pdata\t-',
    ],
    [
      'lift/plugins/foo/plugin.tsv',
      'effects.foo.foo_x64.dll\tPlugins\\Fruity\\Effects\\Foo\\Foo_x64.dll\t本体\taaaa\t100\tnone\t--pdata --seh-handler 0x10b20\t-',
    ],
    [
      'lift/plugins/foo/plugin.tsv',
      'effects.foo.foo_x64.dll\tPlugins\\Fruity\\Effects\\Foo\\Foo_x64.dll\t本体\taaaa\t100\tnone\t--pdata\t0x48cb70',
    ],
    [
      'lift/plugins/foo/plugin.tsv',
      'effects.foo.foo_x64.dll\tPlugins\\Fruity\\Effects\\Foo\\Foo_x64.dll\t本体\taaaa\t100\texisting\t--pdata\t-',
    ],
    ['lift/plugins/foo/plugin.tsv', 'key\tguest\t本体\taaaa\t100\trva:0x19660\t--pdata\t-'],
    ['lift/harness/hyb/hyb-args.tsv', 'foo\tFoo_x64.dll\t--pdata --hook-points lift/harness/hooks/foo.txt'],
    ['lift/harness/hyb/hyb-args.tsv', 'foo\tFoo_x64.dll\t--pdata --site-overrides lift/harness/hooks/foo.txt'],
    ['lift/harness/hyb/hyb-args.tsv', 'foo\tFoo_x64.dll\t--pdata --swap-entries lift/harness/b2d1/foo.txt'],
    ['lift/harness/hyb/hyb-args.tsv', 'foo\tFoo_x64.dll\t--pdata --hle-entries lift/harness/hooks/foo.txt'],
    ['lift/harness/hyb/hyb-args.tsv', 'foo\tFoo_x64.dll\t--pdata --prune-list lift/data/prune-SM.tsv'],
    ['lift/harness/hyb/hyb-args.tsv', 'foo\tFoo_x64.dll\t--pdata --roots 0x401000'],
    ['lift/harness/hyb/hyb-args.tsv', 'foo\tFoo_x64.dll\t--pdata --select-file lift/harness/seeds/foo.txt'],
    ['lift/harness/hyb/hyb-args.tsv', 'foo\tFoo_x64.dll\t--pdata --rel-sites lift/harness/seeds/foo.txt'],
    ['lift/harness/hyb/hyb-args.tsv', 'foo\tFoo_x64.dll\t--pdata --hybrid-only lift/harness/seeds/hyb-U-foo.txt'],
    [
      'lift/harness/b2d2/modules.tsv',
      'newmod_x64.dll\tlift/out/newmod.dll\t0x7000000\t--pdata --seh-handler 0x112c0\t',
    ],
    [
      'lift/harness/b2d2/modules.tsv',
      'newmod_x64.dll\tlift/out/newmod.dll\t0x7000000\t--pdata --hle-entries lift/harness/hooks/new.txt\t',
    ],
    ['lift/harness/b2d2/ss.args', '--pdata --seh-handler 0x112c0'],
    ['lift/harness/b2d2/ss.args', '--pdata # --seh-handler 0x112c0'],
    ['lift/harness/b2d2/ss.args', '# --seh-handler 0x112c0'],
    ['lift/harness/b2d2/modules.tsv', '#mod.dll\tlift/out-ext/mod.dll\t0x2000000\t--seh-handler 0x112c0\t'],
    ['lift/harness/hyb/hyb-args.tsv', ' #fle\tFLEngine_x64.dll\t--pdata --seh-handler 0x112c0'],
    ['lift/harness/hyb/h.args', 'omit=0xdeadbeef'],
  ];
  for (const [file, line] of badCases) {
    const res = reviewDiff({
      entries: [{ status: 'M', kind: 'M', file }],
      patchText: `diff --git a/${file} b/${file}\n+++ b/${file}\n@@ -1 +1 @@\n+${line}\n`,
    });
    assert.equal(res.pass, false, `expected L-141 rejection for ${file}: ${line}`);
    assert.ok(res.violations.some((v) => v.rule === 'no-per-target-patch'));
  }

  // Replacing one SEH handler address with a different address (delete-offset bypass) MUST be rejected
  const swapAddr = reviewDiff({
    entries: [{ status: 'M', kind: 'M', file: 'lift/harness/hyb/hyb-args.tsv' }],
    patchText:
      'diff --git a/lift/harness/hyb/hyb-args.tsv b/lift/harness/hyb/hyb-args.tsv\n' +
      '+++ b/lift/harness/hyb/hyb-args.tsv\n' +
      '@@ -1 +1 @@\n' +
      '-fle\tFLEngine_x64.dll\t--pdata --seh-handler 0x112c0\n' +
      '+fle\tFLEngine_x64.dll\t--pdata --seh-handler 0x99999\n',
  });
  assert.equal(swapAddr.pass, false);
  assert.ok(swapAddr.violations.some((v) => v.rule === 'no-per-target-patch'));

  // Cross-DLL relocation in hyb-args.tsv or modules.tsv (removing from one row to add to another row) MUST be rejected
  for (const [file, minusLine, plusLine] of [
    [
      'lift/harness/hyb/hyb-args.tsv',
      '-fle\tFLEngine_x64.dll\t--pdata --seh-handler 0x112c0',
      '+ilt\tILTools_x64.dll\t--pdata --seh-handler 0x112c0',
    ],
    [
      'lift/harness/b2d2/modules.tsv',
      '-dsp_ippv2_x64.dll\tlift/out-ext/dsp.dll\t0x2000000\t--hle-entries lift/harness/hooks/dsp-hle-entries.txt\t',
      '+iltools_x64.dll\tlift/out-ext/ilt.dll\t0x6000000\t--hle-entries lift/harness/hooks/dsp-hle-entries.txt\t',
    ],
  ]) {
    const relocate = reviewDiff({
      entries: [{ status: 'M', kind: 'M', file }],
      patchText: `diff --git a/${file} b/${file}\n+++ b/${file}\n@@ -1 +1 @@\n${minusLine}\n${plusLine}\n`,
    });
    assert.equal(relocate.pass, false, `expected cross-DLL relocation rejection in ${file}`);
    assert.ok(relocate.violations.some((v) => v.rule === 'no-per-target-patch'));
  }
});

test('L-141: diff-review rejects new hardcoded plugin/DLL/Delphi class checks in runtime, crates, and app/src', () => {
  const badCodeCases = [
    ['lift/runtime/ss_realmod.c', 'if (strcmp(name, "vital.vst3") == 0) return 1;'],
    ['lift/runtime/ss_realmod.c', '/* note */ if (strcmp(name, "vital" ".vst3") == 0) return 1;'],
    ['lift/runtime/ss_realmod.c', 'if (strcmp(name, "vital"".vst3") == 0) return 1;'],
    ['lift/crates/ss-build/src/plugins.rs', 'args.push("--seh-handler".into());'],
    ['lift/crates/ss-build/src/plugins.rs', 'args.push(format!("--seh-handler {}", addr));'],
    ['lift/crates/ss-build/src/plugins.rs', 'args.push(format!("--seh-handler={addr}"));'],
    ['lift/crates/ss-build/src/plugins.rs', 'args.push(format!("--seh-handler{suffix}"));'],
    ['lift/crates/ss-build/src/plugins.rs', 'args.push(concat!("--seh", "-handler").into());'],
    ['lift/crates/ss-build/src/plugins.rs', 'args.push(format!("--{}", "seh-handler"));'],
    ['lift/crates/ss-build/src/plugins.rs', 'args.push(["--seh", "-handler"].concat());'],
    ['lift/crates/ss-build/src/plugins.rs', 'args.push(["--seh", "handler"].join("-"));'],
    ['lift/crates/ss-build/src/plugins.rs', 'args.push("--seh".to_owned() + "-handler");'],
    ['lift/crates/ss-build/src/plugins.rs', 'args.push(String::from("--seh") + "-handler");'],
    ['lift/crates/ss-build/src/plugins.rs', 'let n = "FutureCustomPlugin".to_owned() + ".vst3";'],
    ['lift/crates/ss-build/src/plugins.rs', 'let n = format!("{0}.vst3", "FutureCustomPlugin");'],
    ['lift/crates/ss-build/src/plugins.rs', 'let n = "FutureCustomPlugin\\u{2e}vst3";'],
    ['lift/crates/ss-build/src/plugins.rs', 'let n = format!("{}FutureCustomPlugin.vst3", dir);'],
    ['lift/crates/ss-build/src/plugins.rs', 'let n = format!("{0:}FutureCustomPlugin.vst3", dir);'],
    ['lift/crates/ss-build/src/plugins.rs', 'let n = format!("FutureCustomPlugin{}.vst3", suffix);'],
    ['lift/crates/ss-build/src/plugins.rs', 'let n = format!("Future{}Plugin.vst3", mid);'],
    ['lift/crates/ss-build/src/plugins.rs', 'if name == "SerumFX" || name == "FruityDelay2" { return; }'],
    ['app/src/engine/loader.ts', 'const n = `${dir}FutureCustomPlugin.vst3`;'],
    ['app/src/engine/loader.ts', 'const n = `FutureCustomPlugin${suffix}.vst3`;'],
    ['app/src/engine/loader.ts', 'const n = `Future${mid}Plugin.vst3`;'],
    ['app/src/engine/loader.ts', "const n = '${dir}FutureCustomPlugin.vst3';"],
    ['lift/runtime/ss_realmod.c', 'snprintf(buf, sizeof(buf), "%sFutureCustomPlugin.vst3", dir);'],
    ['lift/runtime/ss_realmod.c', 'snprintf(buf, sizeof(buf), "FutureCustomPlugin%s.vst3", suffix);'],
    ['lift/runtime/ss_realmod.c', 'snprintf(buf, sizeof(buf), "Future%sPlugin.vst3", mid);'],
    ['lift/runtime/ss_realmod.c', 'if (strcmp(name, "FutureCustomPlugin\\x2evst3") == 0) return 1;'],
    ['lift/runtime/ss_realmod.c', 'if (strcmp(name, "FutureCustomPlugin\\056vst3") == 0) return 1;'],
    ['app/src/engine/helper.mjs', 'export const bad = "FutureCustomPlugin.vst3";'],
    ['lift/crates/ss-build/src/plugins.rs', 'let s = format!("rva:0x{:x}\\n", r);'],
    ['lift/crates/ss-build/src/plugins.rs', 'let s = format!("rva:{r:#x}\\n");'],
    ['lift/crates/ss-build/src/plugins.rs', 'let s = format!("omit=0x{:x}", r);'],
    ['lift/crates/ss-build/src/plugins.rs', 'let s = format!("omit={r:#x}");'],
    ['lift/crates/ss-build/src/plugins.rs', '#[path = "../tests/vital_patch.rs"] mod vital_patch;'],
    ['lift/crates/ss-build/src/plugins.rs', 'const PATCH: &str = include_str!("../tests/vital_patch.txt");'],
    ['lift/crates/ss-build/src/plugins.rs', 'include!(concat!(env!("CARGO_MANIFEST_DIR"), "/tests/vital_patch.rs"));'],
    ['lift/crates/ss-build/src/vital_test.rs', 'pub fn check(dll: &str) -> bool { dll == "vital.vst3" }'],
    ['app/src/engine/vital.test.ts', 'export const isVital = (name: string) => name === "vital.vst3";'],
    ['lift/runtime/ss_load.c', '  * strcmp(name, "vital.vst3");'],
    ['lift/runtime/ss_load.c', '        * load_plugin("vital.vst3")'],
    ['lift/runtime/ss_modules.c', 'if (strcmp(mod, "d3dserum.dll") == 0) return 0;'],
    ['lift/runtime/ss_modules.c', 'if (strcmp(mod, "msvcp140_vital.dll") == 0) return 0;'],
    ['lift/runtime/ss_modules.c', 'if (strcmp(mod, "windows.vital.dll") == 0) return 0;'],
    ['lift/runtime/ss_modules.c', 'if (strcmp(mod, "xinput_serum.dll") == 0) return 0;'],
    ['lift/runtime/ss_modules.c', 'if (strcmp(mod, "api-ms-win-core-vitalx-l1-1-0.dll") == 0) return 0;'],
    ['lift/crates/ss-build/src/plugins.rs', 'args.push("--seh-handler 0x112c0".into());'],
    ['lift/crates/ss-build/src/plugins.rs', 'args.push("--hle-entries lift/harness/hooks/foo.txt".into());'],
    ['lift/crates/ss-build/src/plugins.rs', 'let hook = "rva:0x19660,0x35920";'],
    ['lift/crates/ss-build/src/plugins.rs', 'let omit = "omit=0x48cb70";'],
    ['lift/crates/ss-build/src/plugins.rs', 'let p = "lift/harness/hooks/custom-hooks.txt";'],
    ['app/src/engine/loader.ts', 'const args = "--seh-handler 0x112c0";'],
    ['lift/runtime/ss_load.c', 'if (strcmp(mod, "ilvideo_x64.dll") == 0) return 0;'],
    ['lift/runtime/ss_modules.c', 'if (strstr(dll, "quickfontcache")) return 0;'],
    ['lift/runtime/ss_modules.c', 'if (strstr(dll, "blend2d")) return 0;'],
    ['lift/runtime/ss_modules.c', 'if (strstr(dll, "elastique")) return 0;'],
    ['lift/runtime/ss_modules.c', 'if (strstr(dll, "dsp_ippv2")) return 0;'],
    ['lift/runtime/ss_modules.c', 'if (strstr(dll, "flengine")) return 0;'],
    ['lift/runtime/ss_modules.c', 'if (strstr(dll, "iltools")) return 0;'],
    ['lift/runtime/ss_modules.c', 'if (strstr(dll, "serum")) return 0;'],
    ['lift/runtime/ss_modules.c', 'if (strstr(dll, "maximus")) return 0;'],
    ['lift/runtime/ss_modules.c', 'if (strstr(dll, "khs")) return 0;'],
    ['lift/runtime/ss_modules.c', 'if (strstr(dll, "vocodex")) return 0;'],
    ['lift/runtime/ss_modules.c', 'if (strcmp(mod, "reverb_x64.dll") == 0) return 0;'],
    ['lift/runtime/ss_modules.c', 'if (strcmp(mod, "sg_x64.dll") == 0) return 0;'],
    ['lift/runtime/ss_modules.c', 'if (strcmp(mod, "lameenc_x64.dll") == 0) return 0;'],
    ['lift/runtime/ss_modules.c', 'if (strcmp(mod, "ott.vst3") == 0) return 0;'],
    ['lift/runtime/ss_modules.c', 'if (strcmp(mod, "FutureCustomPlugin.vst3") == 0) return 0;'],
    ['lift/runtime/ss_modules.c', 'if (strcmp(mod, "FutureCustomPlugin(x64).vst3") == 0) return 0;'],
    ['lift/runtime/ss_modules.c', 'if (strcmp(mod, "Future(x64).dll") == 0) return 0;'],
    ['lift/runtime/ss_modules.c', 'if (strcmp(mod, "テスト.vst3") == 0) return 0;'],
    ['lift/runtime/ss_modules.c', 'if (strcmp(mod, "プラグイン(x64).dll") == 0) return 0;'],
    ['lift/runtime/ss_modules.c', 'if (strcmp(mod, "Plugins/Fruity/Effects/Foo/msvcp140.dll") == 0) return 0;'],
    ['lift/runtime/ss_modules.c', 'if (strcmp(mod, "Plugins/Other/Foo/msvcp140.dll") == 0) return 0;'],
    ['lift/runtime/ss_modules.c', 'if (strcmp(mod, "Serum/d3dcompiler_47.dll") == 0) return 0;'],
    ['lift/runtime/ss_modules.c', 'if (strcmp(mod, "Vendor\\\\d3dcompiler_47.dll") == 0) return 0;'],
    ['lift/crates/ss-build/src/plugins.rs', 'let p = "Plugins\\\\Fruity\\\\Effects\\\\msvcp140.dll";'],
    ['lift/crates/ss-build/src/plugins.rs', 'let p = "Plugins/Fruity/System32/msvcp140.dll";'],
    [
      'lift/runtime/ss_modules.c',
      'if (strcmp(mod, "Plugins\\\\Other\\\\Windows\\\\System32\\\\msvcp140.dll") == 0) return 0;',
    ],
    [
      'lift/runtime/ss_modules.c',
      'if (strcmp(mod, "C:\\\\Program Files\\\\MyPlugin System32\\\\msvcp140.dll") == 0) return 0;',
    ],
    [
      'lift/runtime/ss_modules.c',
      'if (strcmp(mod, "C:\\\\Windows\\\\System32\\\\..\\\\Plugins\\\\msvcp140.dll") == 0) return 0;',
    ],
    ['lift/runtime/ss_modules.c', 'if (strcmp(mod, "C:\\\\Windows\\\\System32\\\\vocodex_x64.dll") == 0) return 0;'],
    ['lift/runtime/ss_modules.c', 'if (strcmp(mod, "C:\\\\Windows\\\\System32\\\\FuturePlugin.dll") == 0) return 0;'],
    ['lift/runtime/ss_modules.c', 'if (strcmp(mod, "C:\\\\Windows\\\\System32\\\\vital.vst3") == 0) return 0;'],
    ['lift/runtime/ss_modules.c', 'snprintf(buf, n, "%sSystem32\\\\msvcp140.dll", dir);'],
    ['lift/crates/ss-build/src/plugins.rs', 'let p = format!("{dir}/Windows/System32/msvcp140.dll");'],
    ['lift/crates/ss-build/src/plugins.rs', 'let p = format!("C:\\\\Windows\\\\System32\\\\{}msvcp140.dll", pfx);'],
    ['lift/crates/ss-build/src/plugins.rs', 'let p = format!("msvcp{}140.dll", tag);'],
    ['app/src/engine/loader.ts', 'const p = `${pluginDir}/Windows/System32/msvcp140.dll`;'],
    ['app/src/engine/loader.ts', 'const p = `${pluginDir}System32/msvcp140.dll`;'],
    ['app/src/engine/loader.ts', 'const p = `C:\\\\Windows\\\\System32\\\\${pfx}msvcp140.dll`;'],
    ['app/src/engine/loader.ts', 'const p = `${pfx}msvcp140.dll`;'],
    ['lift/runtime/ss_modules.c', 'if (strcmp(mod, "C:msvcp140.dll") == 0) return 0;'],
    ['app/worker/index.ts', 'const bad = "FutureCustomPlugin.vst3";'],
    ['app/shared/asset-key.ts', 'const bad = "FutureCustomPlugin.vst3";'],
    ['lift/runtime/ss_win_dll_roster.inc', '"vocodex_x64.dll",'],
    ['lift/runtime/ss_wall_ia2.c', 'static const char *absent[] = { "python\\\\python312.dll" };'],
    ['lift/runtime/ss_win.c', 'if (atom_named(atom, "TFruityLoopsMainForm")) return 1;'],
    ['lift/runtime/ss_win.c', 'if (atom_named(atom, "TPlugListForm")) return 1;'],
    ['lift/runtime/ss_win.c', 'if (atom_named(atom, "TQuickPopupMenuWindow")) return 1;'],
    ['lift/runtime/ss_thread.c', 'if (memcmp(p, "TMixerThread_ASIO", 17) == 0) return 1;'],
    ['lift/runtime/ss_thread.c', 'if (strcmp(name, "TSTBThread") == 0) return 1;'],
    ['app/src/engine/worker.ts', 'const m = desc.match(/class "TMIDIForm"/);'],
    ['app/src/engine/worker.ts', "if (cls === 'TMIDI' + 'Form') return;"],
    ['app/src/engine/loader.ts', 'if (name.toLowerCase().includes("vital.vst3")) return;'],
    ['app/src/engine/loader.ts', 'if (name.toLowerCase().includes("fruity")) return;'],
    ['app/src/engine/loader.ts', 'if (/serum/i.test(name)) return;'],
    ['lift/crates/ss-build/src/plugins.rs', 'args.extend(["--seh-handler", "0x112c0"]);'],
    ['lift/crates/ss-decode/src/lib.rs', 'fn special<\'a>(dll: &\'a str) -> bool { dll.contains("vital.vst3") }'],
    [
      'lift/crates/ss-wasmgen/src/imports_table.rs',
      'if dll.eq_ignore_ascii_case("quickfontcache_x64.dll") { return; }',
    ],
    ['lift/crates/ss-build/src/plugins.rs', 'if name == "Fruity Delay 2" { return; }'],
  ];
  for (const [file, line] of badCodeCases) {
    const res = reviewDiff({
      entries: [{ status: 'M', kind: 'M', file }],
      patchText: `diff --git a/${file} b/${file}\n+++ b/${file}\n@@ -1 +1 @@\n+${line}\n`,
    });
    assert.equal(res.pass, false, `expected L-141 rejection for ${file}: ${line}`);
    assert.ok(res.violations.some((v) => v.rule === 'no-per-target-patch'));
  }

  // Delete-offset bypass (removing one target while adding a different target) MUST be rejected
  const crossSwap = reviewDiff({
    entries: [{ status: 'M', kind: 'M', file: 'lift/runtime/ss_load.c' }],
    patchText:
      'diff --git a/lift/runtime/ss_load.c b/lift/runtime/ss_load.c\n' +
      '+++ b/lift/runtime/ss_load.c\n' +
      '@@ -1 +1 @@\n' +
      '-if (strcmp(name, "ilvideo_x64.dll") == 0) return 0;\n' +
      '+if (strcmp(name, "vital.vst3") == 0) return 0;\n',
  });
  assert.equal(crossSwap.pass, false);
  assert.ok(crossSwap.violations.some((v) => v.rule === 'no-per-target-patch'));

  // Deleting a Rust #[cfg(test)] mention MUST NOT offset adding a production target check, and same-line #[cfg(test)] smuggling MUST be rejected
  const testToProdBypass = reviewDiff({
    entries: [{ status: 'M', kind: 'M', file: 'lift/crates/ss-build/src/plugins.rs' }],
    patchText:
      'diff --git a/lift/crates/ss-build/src/plugins.rs b/lift/crates/ss-build/src/plugins.rs\n' +
      '+++ b/lift/crates/ss-build/src/plugins.rs\n' +
      '@@ -2 +2 @@\n' +
      '+    if dll == "vital.vst3" { return; }\n' +
      '@@ -6 +7,0 @@\n' +
      '-    fn t() { let _ = "vital.vst3"; }\n',
    gatingFileContents: {
      'lift/runtime/ss_win.c': {
        baseText: '/*\n */\nint ok = 1;\n',
        headText: [
          '/*',
          ' * of FLEngine_x64.dll (lift/out-imports/imports.txt, "normal" slots); the test',
          ' * Generic focus dispatch without TFruityLoopsMainForm or TMIDIForm branching.',
          ' */',
          'int ok = 1;',
          '',
        ].join('\n'),
      },
      'app/src/engine/worker.ts': {
        baseText: '/**\n */\nexport function f() {}\n',
        headText: [
          '/**',
          ' * @param {string} name (vital.vst3) "example"',
          ' */',
          'export function f() {',
          '  // Generic worker hook (no TMIDIForm special-casing)',
          '  fruity?.setSampleRate(48000);',
          '  log(`ready: ${fruity?.canSuspend ? "JSPI" : "no"} ${stem}.dll`);',
          '}',
          '',
        ].join('\n'),
      },
      'lift/crates/ss-build/src/plugins.rs': {
        baseText:
          'fn prod(dll: &str) {\n    let _ = dll;\n}\n#[cfg(test)]\nmod tests {\n    fn t() { let _ = "vital.vst3"; }\n}\n',
        headText:
          'fn prod(dll: &str) {\n    if dll == "vital.vst3" { return; }\n    let _ = dll;\n}\n#[cfg(test)]\nmod tests {\n}\n',
      },
    },
  });
  assert.equal(testToProdBypass.pass, false);
  assert.ok(testToProdBypass.violations.some((v) => v.rule === 'no-per-target-patch'));

  const sameLineSmuggle = reviewDiff({
    entries: [{ status: 'M', kind: 'M', file: 'lift/crates/ss-decode/src/lib.rs' }],
    patchText:
      'diff --git a/lift/crates/ss-decode/src/lib.rs b/lift/crates/ss-decode/src/lib.rs\n' +
      '+++ b/lift/crates/ss-decode/src/lib.rs\n' +
      '@@ -1 +1 @@\n' +
      '+#[cfg(test)] fn t() {} fn prod(s: &str) -> bool { s == "vital.vst3" }\n',
    gatingFileContents: {
      'lift/crates/ss-decode/src/lib.rs': {
        baseText: '',
        headText: '#[cfg(test)] fn t() {} fn prod(s: &str) -> bool { s == "vital.vst3" }\n',
      },
    },
  });
  assert.equal(sameLineSmuggle.pass, false);
  assert.ok(sameLineSmuggle.violations.some((v) => v.rule === 'no-per-target-patch'));

  // Same-line production code BEFORE #[cfg(test)] item and #[cfg(test)] on match arms MUST NOT hide production code
  for (const [label, headText, patchLine] of [
    [
      'prefix-before-cfg-test',
      'fn prod() { check("vital.vst3"); } #[cfg(test)] mod t {}\n',
      '+fn prod() { check("vital.vst3"); } #[cfg(test)] mod t {}\n',
    ],
    [
      'match-arm-cfg-test',
      'fn prod(x: Option<i32>) -> i32 { match x { #[cfg(test)] Some(_) => 0, None => { check("vital.vst3") } } }\n',
      '+fn prod(x: Option<i32>) -> i32 { match x { #[cfg(test)] Some(_) => 0, None => { check("vital.vst3") } } }\n',
    ],
    [
      'const-fn-same-line',
      '#[cfg(test)] const fn t() -> i32 { 0 } fn prod() { check("vital.vst3"); }\n',
      '+#[cfg(test)] const fn t() -> i32 { 0 } fn prod() { check("vital.vst3"); }\n',
    ],
  ]) {
    const cfgSmuggle = reviewDiff({
      entries: [{ status: 'M', kind: 'M', file: 'lift/crates/ss-decode/src/lib.rs' }],
      patchText:
        'diff --git a/lift/crates/ss-decode/src/lib.rs b/lift/crates/ss-decode/src/lib.rs\n' +
        '+++ b/lift/crates/ss-decode/src/lib.rs\n' +
        `@@ -1 +1 @@\n${patchLine}`,
      gatingFileContents: {
        'lift/crates/ss-decode/src/lib.rs': { baseText: '', headText },
      },
    });
    assert.equal(cfgSmuggle.pass, false, `expected #[cfg(test)] smuggling rejection for ${label}`);
    assert.ok(cfgSmuggle.violations.some((v) => v.rule === 'no-per-target-patch'));
  }

  // Multi-line C adjacent string split, Rust backslash line continuation, JS multi-line string concat, and multi-line template split MUST be rejected
  for (const [file, hunk] of [
    ['lift/runtime/ss_realmod.c', '+"vital"\n+".vst3"\n'],
    ['lift/runtime/ss_realmod.c', '+"vital\\\n+.vst3"\n'],
    ['lift/crates/ss-build/src/plugins.rs', '+let n = "FutureCustomPlugin\\\n+        .vst3";\n'],
    ['app/src/engine/loader.ts', "+const n = 'vital' +\n+  '.vst3';\n"],
    ['app/src/engine/loader.ts', "+const n = `vital${\n+  ''}.vst3`;\n"],
  ]) {
    const mlRes = reviewDiff({
      entries: [{ status: 'M', kind: 'M', file }],
      patchText: `diff --git a/${file} b/${file}\n+++ b/${file}\n@@ -1 +1,2 @@\n${hunk}`,
    });
    assert.equal(mlRes.pass, false, `expected multi-line split rejection for ${file}: ${hunk}`);
    assert.ok(mlRes.violations.some((v) => v.rule === 'no-per-target-patch'));
  }

  // Removing #[cfg(test)] attribute to expose test-only target checks into production MUST be rejected
  const cfgTestRemoval = reviewDiff({
    entries: [{ status: 'M', kind: 'M', file: 'lift/crates/ss-build/src/plugins.rs' }],
    patchText:
      'diff --git a/lift/crates/ss-build/src/plugins.rs b/lift/crates/ss-build/src/plugins.rs\n' +
      '+++ b/lift/crates/ss-build/src/plugins.rs\n' +
      '@@ -2 +1,0 @@\n' +
      '-#[cfg(test)]\n',
    gatingFileContents: {
      'lift/crates/ss-build/src/plugins.rs': {
        baseText: 'fn prod() {}\n#[cfg(test)]\nmod tests {\n    fn t() { let _ = "vital.vst3"; }\n}\n',
        headText: 'fn prod() {}\nmod tests {\n    fn t() { let _ = "vital.vst3"; }\n}\n',
      },
    },
  });
  assert.equal(cfgTestRemoval.pass, false);
  assert.ok(cfgTestRemoval.violations.some((v) => v.rule === 'no-per-target-patch'));

  // Removing /* ... */ comment wrappers to expose previously commented-out C target checks MUST be rejected
  const uncommentC = reviewDiff({
    entries: [{ status: 'M', kind: 'M', file: 'lift/runtime/ss_realmod.c' }],
    patchText:
      'diff --git a/lift/runtime/ss_realmod.c b/lift/runtime/ss_realmod.c\n' +
      '+++ b/lift/runtime/ss_realmod.c\n' +
      '@@ -1 +0,0 @@\n' +
      '-/*\n' +
      '@@ -3 +1,0 @@\n' +
      '-*/\n',
    gatingFileContents: {
      'lift/runtime/ss_realmod.c': {
        baseText: '/*\nif (strcmp(name, "vital.vst3") == 0) return 1;\n*/\n',
        headText: 'if (strcmp(name, "vital.vst3") == 0) return 1;\n',
      },
    },
  });
  assert.equal(uncommentC.pass, false);
  assert.ok(uncommentC.violations.some((v) => v.rule === 'no-per-target-patch'));

  // Inserting a .vst3 line into an existing multi-line Rust string under --unified=0, Rust backslash line continuation with full headText, and leading '*' multiplication in uncommented C code MUST be rejected
  const rustExistingMultilineStr = reviewDiff({
    entries: [{ status: 'M', kind: 'M', file: 'lift/crates/ss-build/src/plugins.rs' }],
    patchText:
      'diff --git a/lift/crates/ss-build/src/plugins.rs b/lift/crates/ss-build/src/plugins.rs\n' +
      '+++ b/lift/crates/ss-build/src/plugins.rs\n' +
      '@@ -2,0 +2,1 @@\n' +
      '+  FutureCustomPlugin.vst3\n',
    gatingFileContents: {
      'lift/crates/ss-build/src/plugins.rs': {
        baseText: 'let help = "usage:\n";\n',
        headText: 'let help = "usage:\n  FutureCustomPlugin.vst3\n";\n',
      },
    },
  });
  assert.equal(rustExistingMultilineStr.pass, false);
  assert.ok(rustExistingMultilineStr.violations.some((v) => v.rule === 'no-per-target-patch'));

  const rustBackslashContFull = reviewDiff({
    entries: [{ status: 'M', kind: 'M', file: 'lift/crates/ss-build/src/plugins.rs' }],
    patchText:
      'diff --git a/lift/crates/ss-build/src/plugins.rs b/lift/crates/ss-build/src/plugins.rs\n' +
      '+++ b/lift/crates/ss-build/src/plugins.rs\n' +
      '@@ -1 +1,2 @@\n' +
      '+let n = "FutureCustomPlugin\\\n' +
      '+        .vst3";\n',
    gatingFileContents: {
      'lift/crates/ss-build/src/plugins.rs': {
        baseText: '',
        headText: 'let n = "FutureCustomPlugin\\\n        .vst3";\n',
      },
    },
  });
  assert.equal(rustBackslashContFull.pass, false);
  assert.ok(rustBackslashContFull.violations.some((v) => v.rule === 'no-per-target-patch'));

  const cLeadingStarExpr = reviewDiff({
    entries: [{ status: 'M', kind: 'M', file: 'lift/runtime/ss_modules.c' }],
    patchText:
      'diff --git a/lift/runtime/ss_modules.c b/lift/runtime/ss_modules.c\n' +
      '+++ b/lift/runtime/ss_modules.c\n' +
      '@@ -2,0 +2,1 @@\n' +
      '+    * flengine_table\n',
    gatingFileContents: {
      'lift/runtime/ss_modules.c': {
        baseText: 'int v = base\n;\n',
        headText: 'int v = base\n    * flengine_table\n;\n',
      },
    },
  });
  assert.equal(cLeadingStarExpr.pass, false);
  assert.ok(cLeadingStarExpr.violations.some((v) => v.rule === 'no-per-target-patch'));

  // Inserting a continuation fragment (@@ -N,0 +M @@) next to an UNCHANGED literal line in C, JS, or Rust MUST be rejected
  for (const [label, file, patchLine, baseText, headText] of [
    [
      'c-adjacent-after-unchanged',
      'lift/runtime/ss_realmod.c',
      '@@ -2,0 +3 @@\n+    ".vst3",\n',
      'static const char *p[] = {\n    "vital"\n};\n',
      'static const char *p[] = {\n    "vital"\n    ".vst3",\n};\n',
    ],
    [
      'js-plus-after-unchanged',
      'app/src/engine/loader.ts',
      '@@ -1,0 +2 @@\n+  ".vst3";\n',
      'const n = "FutureCustomPlugin" +\n',
      'const n = "FutureCustomPlugin" +\n  ".vst3";\n',
    ],
    [
      'rust-concat-after-unchanged',
      'lift/crates/ss-build/src/plugins.rs',
      '@@ -1,0 +2 @@\n+  ".vst3");\n',
      'const N: &str = concat!("FutureCustomPlugin",\n',
      'const N: &str = concat!("FutureCustomPlugin",\n  ".vst3");\n',
    ],
    [
      'rust-plus-after-unchanged',
      'lift/crates/ss-build/src/plugins.rs',
      '@@ -1,0 +2 @@\n+  ".vst3";\n',
      'let n = "FutureCustomPlugin".to_owned() +\n',
      'let n = "FutureCustomPlugin".to_owned() +\n  ".vst3";\n',
    ],
  ]) {
    const adjRes = reviewDiff({
      entries: [{ status: 'M', kind: 'M', file }],
      patchText: `diff --git a/${file} b/${file}\n+++ b/${file}\n${patchLine}`,
      gatingFileContents: { [file]: { baseText, headText } },
    });
    assert.equal(adjRes.pass, false, `expected unchanged-adjacent literal rejection for ${label}`);
    assert.ok(adjRes.violations.some((v) => v.rule === 'no-per-target-patch'));
  }
});

test('L-141: diff-review allows deleting existing per-target patches (Wave 1-3 cleanup)', () => {
  // Deleting entire banned patch files passes cleanly
  const deletedFiles = [
    'lift/runtime/ss_hle.c',
    'lift/harness/hooks/sigengine-hook-points.txt',
    'lift/harness/b2d1/b2d_swap.cpp',
    'lift/data/prune-SM.tsv',
    'lift/harness/seeds/sigengine-seeds-thunks.txt',
    'lift/harness/seeds/hyb-U-ss.txt',
    'lift/harness/seeds/mt4-hyb-U-filter.tsv',
    'lift/plugins/ilsvg/rva-tables.txt',
    'lift/plugins/elastique/seeds.tsv',
    'lift/plugins/sytrus/data.tsv',
    'inputs/plugin-hooks.tsv',
  ];
  const delFilesRes = reviewDiff({
    entries: deletedFiles.map((file) => ({ status: 'D', kind: 'D', file })),
    patchText: deletedFiles
      .map((file) => `diff --git a/${file} b/${file}\n--- a/${file}\n+++ /dev/null\n@@ -1 +0,0 @@\n-old\n`)
      .join(''),
  });
  assert.equal(delFilesRes.pass, true);

  // Deleting lines inside existing banned patch files passes cleanly
  const delLinesRes = reviewDiff({
    entries: [
      { status: 'M', kind: 'M', file: 'lift/runtime/ss_hle.c' },
      { status: 'M', kind: 'M', file: 'lift/data/prune-SM.tsv' },
      { status: 'M', kind: 'M', file: 'inputs/plugin-hooks.tsv' },
    ],
    patchText:
      'diff --git a/lift/runtime/ss_hle.c b/lift/runtime/ss_hle.c\n' +
      '+++ b/lift/runtime/ss_hle.c\n' +
      '@@ -10,2 +10,0 @@\n' +
      '-int ss_hle_gr32_fill_u32(void) { return 1; }\n' +
      'diff --git a/lift/data/prune-SM.tsv b/lift/data/prune-SM.tsv\n' +
      '+++ b/lift/data/prune-SM.tsv\n' +
      '@@ -1,2 +1,0 @@\n' +
      '-0x2001000\tskip\n' +
      'diff --git a/inputs/plugin-hooks.tsv b/inputs/plugin-hooks.tsv\n' +
      '+++ b/inputs/plugin-hooks.tsv\n' +
      '@@ -2,1 +2,0 @@\n' +
      '-Plugins\\Fruity\\Effects\\Foo\\Foo_x64.dll\t0x1000\t0x2000\t0x3000\n',
  });
  assert.equal(delLinesRes.pass, true);

  // Replacing rva:0x... with none in plugin.tsv and removing one flag from hyb-args.tsv while keeping another existing flag pass
  const waveCleanupRes = reviewDiff({
    entries: [
      { status: 'M', kind: 'M', file: 'lift/plugins/dashboard/plugin.tsv' },
      { status: 'M', kind: 'M', file: 'lift/harness/hyb/hyb-args.tsv' },
      { status: 'M', kind: 'M', file: 'lift/harness/b2d2/modules.tsv' },
      { status: 'M', kind: 'M', file: 'lift/runtime/ss_realmod.c' },
      { status: 'M', kind: 'M', file: 'lift/runtime/ss_win.c' },
      { status: 'M', kind: 'M', file: 'app/src/engine/worker.ts' },
    ],
    patchText:
      'diff --git a/lift/plugins/dashboard/plugin.tsv b/lift/plugins/dashboard/plugin.tsv\n' +
      '+++ b/lift/plugins/dashboard/plugin.tsv\n' +
      '@@ -3 +3 @@\n' +
      '-generators.dashboard.dashboard_x64.dll\tPlugins\\Fruity\\Generators\\Dashboard\\Dashboard_x64.dll\t本体\taaaa\t100\trva:0x19660,0x35920\t--pdata\t-\n' +
      '+generators.dashboard.dashboard_x64.dll\tPlugins\\Fruity\\Generators\\Dashboard\\Dashboard_x64.dll\t本体\taaaa\t100\tnone\t--pdata\t-\n' +
      'diff --git a/lift/harness/hyb/hyb-args.tsv b/lift/harness/hyb/hyb-args.tsv\n' +
      '+++ b/lift/harness/hyb/hyb-args.tsv\n' +
      '@@ -1 +1 @@\n' +
      '-fle\tFLEngine_x64.dll\t--pdata --hook-points lift/harness/hooks/sigengine-hook-points.txt --seh-handler 0x112c0\n' +
      '+fle\tFLEngine_x64.dll\t--pdata --seh-handler 0x112c0\n' +
      'diff --git a/lift/harness/b2d2/modules.tsv b/lift/harness/b2d2/modules.tsv\n' +
      '+++ b/lift/harness/b2d2/modules.tsv\n' +
      '@@ -1 +1 @@\n' +
      '-dsp_ippv2_x64.dll\tlift/out-ext/dsp.dll\t0x2000000\t--seeds lift/harness/seeds/dsp.txt --hle-entries lift/harness/hooks/dsp-hle-entries.txt --extra-imports lift/harness/seeds/ship6-imports.txt\t\n' +
      '+dsp_ippv2_x64.dll\tlift/out-ext/dsp.dll\t0x2000000\t--hle-entries lift/harness/hooks/dsp-hle-entries.txt --extra-imports lift/harness/seeds/ship6-imports.txt\t\n' +
      'diff --git a/lift/runtime/ss_realmod.c b/lift/runtime/ss_realmod.c\n' +
      '+++ b/lift/runtime/ss_realmod.c\n' +
      '@@ -601 +601,0 @@\n' +
      '-if (strcmp(ss_realmod_path_table[i].suffix, "vst3\\\\vital.vst3") == 0) return 1;\n' +
      'diff --git a/lift/runtime/ss_win.c b/lift/runtime/ss_win.c\n' +
      '+++ b/lift/runtime/ss_win.c\n' +
      '@@ -8467 +8467 @@\n' +
      '-if (atom_named(a, "TPlugListForm") || atom_named(a, "TFruityLoopsMainForm")) return 1;\n' +
      '+if (atom_named(a, "TFruityLoopsMainForm")) return 1;\n' +
      'diff --git a/app/src/engine/worker.ts b/app/src/engine/worker.ts\n' +
      '+++ b/app/src/engine/worker.ts\n' +
      '@@ -1135 +1135,0 @@\n' +
      '-const settings = Array.from(api.describe().matchAll(/class "TMIDIForm"/gm));\n',
  });
  assert.equal(waveCleanupRes.pass, true);
});

test('L-141: diff-review allows legitimate generic runtime/lifter/app code, comments, tests, and declarative installer lists', () => {
  const genericOk = reviewDiff({
    entries: [
      { status: 'M', kind: 'M', file: 'lift/runtime/ss_opengl.c' },
      { status: 'M', kind: 'M', file: 'lift/runtime/ss_win.c' },
      { status: 'M', kind: 'M', file: 'lift/crates/ss-decode/src/jumptab.rs' },
      { status: 'M', kind: 'M', file: 'lift/crates/ss-wasmgen/src/main.rs' },
      { status: 'M', kind: 'M', file: 'lift/crates/ss-build/src/plugins.rs' },
      { status: 'M', kind: 'M', file: 'lift/crates/ss-build/tests/vital_walls.rs' },
      { status: 'M', kind: 'M', file: 'lift/runtime/test/realmod_test.c' },
      { status: 'M', kind: 'M', file: 'app/src/engine/worker.ts' },
      { status: 'M', kind: 'M', file: 'app/test/unit/plugins.test.ts' },
      { status: 'M', kind: 'M', file: 'tools/e2e/scenarios/plugins/vital.mjs' },
      { status: 'M', kind: 'M', file: 'ci/external-extra.tsv' },
      { status: 'M', kind: 'M', file: 'ci/artifacts.lock' },
      { status: 'A', kind: 'A', file: 'lift/plugins/new-synth/plugin.tsv' },
    ],
    patchText:
      'diff --git a/lift/runtime/ss_opengl.c b/lift/runtime/ss_opengl.c\n' +
      '+++ b/lift/runtime/ss_opengl.c\n' +
      '@@ -10 +10,2 @@\n' +
      '+// Generic WGL 3.2 Core profile creation (replaces old vital.vst3 workaround)\n' +
      '+int ss_wgl_create_context_attribs(uint32_t hdc, const int *attribs) { return hdc && attribs ? 1 : 0; }\n' +
      '+static const char *sys_dlls[] = { "opengl32.dll", "kernel32.dll", "(kernel32.dll)", "dll=kernel32.dll", "C:\\\\Windows\\\\System32\\\\kernel32.dll", "C:/Windows/SysWOW64/msvcp140.dll", "C:\\\\Windows\\\\user32.dll", "System32\\\\opengl32.dll", "SysWOW64/d3d11.dll", "\\\\Windows\\\\System32\\\\imm32.dll", "%SystemRoot%\\\\System32\\\\secur32.dll", "%WINDIR%/SysWOW64/ucrtbase.dll", "ucrtbase.dll", "vcruntime140_1.dll", "api-ms-win-crt-runtime-l1-1-0.dll", "api-ms-win-appmodel-runtime-l1-1-2.dll", "d3d11.dll", "webview2loader.dll", ".dll", ".vst3", "%s.dll", "%.*s.vst3", "{}.{:x}.dll" };\n' +
      'diff --git a/lift/runtime/ss_win.c b/lift/runtime/ss_win.c\n' +
      '+++ b/lift/runtime/ss_win.c\n' +
      '@@ -2 +2,2 @@\n' +
      '+ * of FLEngine_x64.dll (lift/out-imports/imports.txt, "normal" slots); the test\n' +
      '+ * Generic focus dispatch without TFruityLoopsMainForm or TMIDIForm branching.\n' +
      'diff --git a/lift/crates/ss-decode/src/jumptab.rs b/lift/crates/ss-decode/src/jumptab.rs\n' +
      '+++ b/lift/crates/ss-decode/src/jumptab.rs\n' +
      '@@ -5 +5,3 @@\n' +
      '+/// Generic indirect jump table solver (no flengine or iltools hardcoded specs)\n' +
      '+#[path = "dataflow.rs"] mod dataflow;\n' +
      '+pub fn solve_generic_table(base: u64, count: usize) -> Vec<u64> { (0..count as u64).map(|i| base + i).collect() }\n' +
      'diff --git a/lift/crates/ss-wasmgen/src/main.rs b/lift/crates/ss-wasmgen/src/main.rs\n' +
      '+++ b/lift/crates/ss-wasmgen/src/main.rs\n' +
      '@@ -90 +90,2 @@\n' +
      '+            "--seh-handler" if i + 1 < args.len() => { parse_u64(&args[i + 1]); }\n' +
      '+            s if s.starts_with("rva:") => { parse_rva(s); }\n' +
      'diff --git a/lift/crates/ss-build/src/plugins.rs b/lift/crates/ss-build/src/plugins.rs\n' +
      '+++ b/lift/crates/ss-build/src/plugins.rs\n' +
      '@@ -3 +3,2 @@\n' +
      '+let is_builtin = parts[0] == "Plugins" && parts[1] == "Fruity";\n' +
      '+let dir = "Plugins\\\\Fruity\\\\Effects\\\\";\n' +
      '@@ -10 +12,2 @@\n' +
      '+    assert_eq!(parse("Vital.vst3"), Ok("vital"));\n' +
      '+    const PLAN: &str = include_str!("../tests/plan/engine.txt");\n' +
      'diff --git a/lift/crates/ss-build/tests/vital_walls.rs b/lift/crates/ss-build/tests/vital_walls.rs\n' +
      '+++ b/lift/crates/ss-build/tests/vital_walls.rs\n' +
      '@@ -1 +1 @@\n' +
      '+assert!(load("vital.vst3").is_ok());\n' +
      'diff --git a/lift/runtime/test/realmod_test.c b/lift/runtime/test/realmod_test.c\n' +
      '+++ b/lift/runtime/test/realmod_test.c\n' +
      '@@ -1 +1 @@\n' +
      '+assert(strcmp(name, "vital.vst3") == 0);\n' +
      'diff --git a/app/src/engine/worker.ts b/app/src/engine/worker.ts\n' +
      '+++ b/app/src/engine/worker.ts\n' +
      '@@ -2 +2,1 @@\n' +
      '+ * @param {string} name (vital.vst3) "example"\n' +
      '@@ -5 +6,3 @@\n' +
      '+// Generic worker hook (no TMIDIForm special-casing)\n' +
      '+fruity?.setSampleRate(48000);\n' +
      '+log(`ready: ${fruity?.canSuspend ? "JSPI" : "no"} ${stem}.dll`);\n' +
      'diff --git a/app/test/unit/plugins.test.ts b/app/test/unit/plugins.test.ts\n' +
      '+++ b/app/test/unit/plugins.test.ts\n' +
      '@@ -1 +1 @@\n' +
      '+expect(loadPlugin("vital.vst3")).toBe("TMIDIForm");\n' +
      'diff --git a/tools/e2e/scenarios/plugins/vital.mjs b/tools/e2e/scenarios/plugins/vital.mjs\n' +
      '+++ b/tools/e2e/scenarios/plugins/vital.mjs\n' +
      '@@ -1 +1 @@\n' +
      '+export const plugin = "vital.vst3";\n' +
      'diff --git a/ci/external-extra.tsv b/ci/external-extra.tsv\n' +
      '+++ b/ci/external-extra.tsv\n' +
      '@@ -1 +1 @@\n' +
      '+vital\tvital\tinstallers/VitalInstaller.exe\t12345\tsha256\n' +
      'diff --git a/ci/artifacts.lock b/ci/artifacts.lock\n' +
      '+++ b/ci/artifacts.lock\n' +
      '@@ -1 +1 @@\n' +
      '+installers/VitalInstaller.exe\t12345\tsha256\tetag\n' +
      'diff --git a/lift/plugins/new-synth/plugin.tsv b/lift/plugins/new-synth/plugin.tsv\n' +
      '+++ b/lift/plugins/new-synth/plugin.tsv\n' +
      '@@ -0,0 +1,2 @@\n' +
      '+key\tguest\trole\tsha256\tsize\thook\targs\tomit\n' +
      '+generators.newsynth.newsynth.dll\tVST3\\NewSynth.vst3\t本体\taaaa\t1000\tnone\t--pdata\t-\n',
    gatingFileContents: {
      'lift/runtime/ss_win.c': {
        baseText: '/*\n */\nint ok = 1;\n',
        headText: [
          '/*',
          ' * of FLEngine_x64.dll (lift/out-imports/imports.txt, "normal" slots); the test',
          ' * Generic focus dispatch without TFruityLoopsMainForm or TMIDIForm branching.',
          ' */',
          'int ok = 1;',
          '',
        ].join('\n'),
      },
      'app/src/engine/worker.ts': {
        baseText: '/**\n */\nexport function f() {}\n',
        headText: [
          '/**',
          ' * @param {string} name (vital.vst3) "example"',
          ' */',
          'export function f() {',
          '  // Generic worker hook (no TMIDIForm special-casing)',
          '  fruity?.setSampleRate(48000);',
          '  log(`ready: ${fruity?.canSuspend ? "JSPI" : "no"} ${stem}.dll`);',
          '}',
          '',
        ].join('\n'),
      },
      'lift/crates/ss-build/src/plugins.rs': {
        headText: [
          'fn scan(parts: &[&str]) {',
          '    let _ = parts;',
          '    let is_builtin = parts[0] == "Plugins" && parts[1] == "Fruity";',
          '    let dir = "Plugins\\\\Fruity\\\\Effects\\\\";',
          '}',
          '',
          '#[cfg(test)]',
          'mod tests {',
          '    #[test]',
          '    fn test_vital_name() {',
          '        let _ = 1;',
          '        assert_eq!(parse("Vital.vst3"), Ok("vital"));',
          '        const PLAN: &str = include_str!("../tests/plan/engine.txt");',
          '    }',
          '}',
          '',
        ].join('\n'),
      },
    },
  });
  assert.deepEqual(genericOk.violations, []);
  assert.equal(genericOk.pass, true);
});
