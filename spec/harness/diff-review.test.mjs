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
