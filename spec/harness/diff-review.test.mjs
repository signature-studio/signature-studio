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
});

test('diff-review blocks L-107 pixel-copy APIs in app/src/', () => {
  const res = reviewDiff({
    entries: [{ status: 'M', kind: 'M', file: 'app/src/ui/canvas.ts' }],
    patchText:
      'diff --git a/app/src/ui/canvas.ts b/app/src/ui/canvas.ts\n+++ b/app/src/ui/canvas.ts\n@@ -1 +1 @@\n+const img = ctx.getImageData(0, 0, 100, 100);\n',
  });
  assert.equal(res.pass, false);
  assert.ok(res.violations.some((v) => v.rule === 'no-pixel-copy-boundary'));
});

test('diff-review blocks L-104 legacy product names while accepting clean product edits', () => {
  const badToken = ['fl', 'studio', 'web'].join('-');
  const badRes = reviewDiff({
    entries: [{ status: 'M', kind: 'M', file: 'app/src/main.ts' }],
    patchText: `diff --git a/app/src/main.ts b/app/src/main.ts\n+++ b/app/src/main.ts\n@@ -1 +1 @@\n+const app = "${badToken}";\n`,
  });
  assert.equal(badRes.pass, false);
  assert.ok(badRes.violations.some((v) => v.rule === 'no-legacy-fl-naming'));

  const cleanRes = reviewDiff({
    entries: [{ status: 'M', kind: 'M', file: 'app/src/main.ts' }],
    patchText:
      'diff --git a/app/src/main.ts b/app/src/main.ts\n+++ b/app/src/main.ts\n@@ -1 +1 @@\n+export const title = "Signature Studio";\n',
    headRef: 'agent/issue-100',
  });
  assert.equal(cleanRes.pass, true);
});

test('diff-review enforces TST-12 perf-gate baseline.json anti-ratchet', () => {
  const base = {
    p1: { firstPixelMs: { baselineGpu: 4500, absMaxGpu: 8000, maxRatio: 1.4 } },
    p2: { playlistPresentFps: { baselineGpu: 30, absMinGpu: 16, minRatio: 0.65 } },
  };
  const tightened = {
    p1: { firstPixelMs: { baselineGpu: 4200, absMaxGpu: 7500, maxRatio: 1.3 } },
    p2: { playlistPresentFps: { baselineGpu: 32, absMinGpu: 18, minRatio: 0.7 } },
  };
  assert.equal(checkBaselineRatchet(base, tightened).ok, true);

  const loosened = {
    p1: { firstPixelMs: { baselineGpu: 4500, absMaxGpu: 9500, maxRatio: 1.4 } },
    p2: { playlistPresentFps: { baselineGpu: 30, absMinGpu: 12, minRatio: 0.65 } },
  };
  const ratchet = checkBaselineRatchet(base, loosened);
  assert.equal(ratchet.ok, false);
  assert.equal(ratchet.regressions.length, 2);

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
