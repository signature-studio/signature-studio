// spec/harness/llm-review.test.mjs
// Behavioral tests for tools/harness/llm-review.mjs, run-llm-review.sh, and submit-review.sh:
// Verifies H-01 strict findings array validation, chunking/merging, prior review extraction,
// and GHS-15 exit-0 separation on REQUEST_CHANGES verdicts.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { REVIEW_BOT_LOGIN } from '../../tools/harness/constants.mjs';
import {
  buildContextualDiff,
  collapseLargeDeletedFiles,
  extractPriorBlockingReviews,
  mergeChunkVerdicts,
  splitDiffChunks,
  validateReviewVerdict,
} from '../../tools/harness/llm-review.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO = resolve(HERE, '..', '..');
const LLM_REVIEW_MJS = join(REPO, 'tools', 'harness', 'llm-review.mjs');
const RUN_LLM_REVIEW_SH = join(REPO, 'tools', 'harness', 'run-llm-review.sh');
const SUBMIT_REVIEW_SH = join(REPO, 'tools', 'harness', 'submit-review.sh');

test('H-01 strict findings array validation rejects missing/non-array/malformed findings fail-closed', () => {
  assert.equal(validateReviewVerdict({ verdict: 'APPROVE', summary: 'ok' }).ok, false);
  assert.equal(validateReviewVerdict({ verdict: 'APPROVE', summary: 'ok', findings: 'none' }).ok, false);
  assert.equal(validateReviewVerdict({ verdict: 'APPROVE', summary: 'ok', findings: ['bad string'] }).ok, false);
  assert.equal(
    validateReviewVerdict({
      verdict: 'APPROVE',
      summary: 'ok',
      findings: [{ severity: 'unknown', file: 'a.ts', message: 'msg' }],
    }).ok,
    false,
  );
  assert.equal(
    validateReviewVerdict({
      verdict: 'APPROVE',
      summary: 'ok',
      findings: [{ severity: 'blocking', file: 'a.ts', message: '' }],
    }).ok,
    false,
  );

  // Valid blocking finding forces APPROVE -> REQUEST_CHANGES fail-closed
  const forced = validateReviewVerdict({
    verdict: 'APPROVE',
    summary: 'looks mostly fine',
    findings: [{ severity: 'blocking', file: 'app/src/main.ts', message: 'null deref on boot' }],
  });
  assert.equal(forced.ok, true);
  assert.equal(forced.verdict, 'REQUEST_CHANGES');
  assert.equal(forced.blockingCount, 1);

  // Valid APPROVE with nit only stays APPROVE
  const approved = validateReviewVerdict({
    verdict: 'APPROVE',
    summary: 'clean change',
    findings: [{ severity: 'nit', file: 'app/src/main.ts', message: 'minor naming note' }],
  });
  assert.equal(approved.ok, true);
  assert.equal(approved.verdict, 'APPROVE');
  assert.equal(approved.blockingCount, 0);
});

test('splitDiffChunks and mergeChunkVerdicts preserve all hunks and aggregate blocking verdicts', () => {
  const diff = [
    'diff --git a/a.ts b/a.ts\n--- a/a.ts\n+++ b/a.ts\n@@ -1 +1 @@\n+const a = 1;\n',
    'diff --git a/b.ts b/b.ts\n--- a/b.ts\n+++ b/b.ts\n@@ -1 +1 @@\n+const b = 2;\n',
  ].join('');
  const chunks = splitDiffChunks(diff, 90);
  assert.equal(chunks.length, 2);
  assert.ok(chunks[0].includes('a.ts'));
  assert.ok(chunks[1].includes('b.ts'));

  const merged = mergeChunkVerdicts([
    { ok: true, verdict: 'APPROVE', summary: 'chunk 1 ok', findings: [] },
    {
      ok: true,
      verdict: 'REQUEST_CHANGES',
      summary: 'chunk 2 bug',
      findings: [{ severity: 'blocking', file: 'b.ts', message: 'broken invariant' }],
    },
  ]);
  assert.equal(merged.ok, true);
  assert.equal(merged.verdict, 'REQUEST_CHANGES');
  assert.equal(merged.blockingCount, 1);
});

test('extractPriorBlockingReviews keeps prior oc-pm CHANGES_REQUESTED and resets after APPROVED', () => {
  const reviews = [
    {
      user: { type: 'Bot', login: REVIEW_BOT_LOGIN },
      commit_id: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
      state: 'CHANGES_REQUESTED',
      submitted_at: '2026-12-17T01:00:00Z',
      body: '<!-- harness-v3:llm-review:aaaaaaaaaaaa -->\nOld issue',
    },
    {
      user: { type: 'Bot', login: REVIEW_BOT_LOGIN },
      commit_id: 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
      state: 'APPROVED',
      submitted_at: '2026-12-17T02:00:00Z',
      body: 'ok',
    },
    {
      user: { type: 'Bot', login: REVIEW_BOT_LOGIN },
      commit_id: 'cccccccccccccccccccccccccccccccccccccccc',
      state: 'CHANGES_REQUESTED',
      submitted_at: '2026-12-17T03:00:00Z',
      body: '<!-- harness-v3:llm-review:cccccccccccc -->\nLatest blocker\n### Non-Blocking Notes\nignore nit',
    },
  ];
  const prior = extractPriorBlockingReviews(reviews, {
    currentHeadSha: 'dddddddddddddddddddddddddddddddddddddddd',
  });
  assert.equal(prior.length, 1);
  assert.equal(prior[0].commitId, 'cccccccccccccccccccccccccccccccccccccccc');
  assert.ok(prior[0].body.includes('Latest blocker'));
  assert.ok(!prior[0].body.includes('ignore nit'));
});

test('collapseLargeDeletedFiles omits >4KiB pure-deleted bodies while preserving headers, small deletions, and modified hunks', () => {
  const smallDel = [
    'diff --git a/small.ts b/small.ts',
    'deleted file mode 100644',
    'index 1111111..0000000',
    '--- a/small.ts',
    '+++ /dev/null',
    '@@ -1,2 +0,0 @@',
    '-export const a = 1;',
    '-export const b = 2;',
    '',
  ].join('\n');
  const hugeLines = Array.from({ length: 200 }, (_, i) => `-deleted line ${i} ${'x'.repeat(30)}`).join('\n');
  const hugeDel = [
    'diff --git a/pm-work/findings/huge.md b/pm-work/findings/huge.md',
    'deleted file mode 100644',
    'index 2222222..0000000',
    '--- a/pm-work/findings/huge.md',
    '+++ /dev/null',
    '@@ -1,200 +0,0 @@',
    hugeLines,
    '',
  ].join('\n');
  const modifiedWithSpoof = [
    'diff --git a/app/src/a.ts b/app/src/a.ts',
    'index 3333333..4444444 100644',
    '--- a/app/src/a.ts',
    '+++ b/app/src/a.ts',
    '@@ -1,3 +1,6 @@',
    '+const spoof = `',
    '+deleted file mode 100644',
    '++++ /dev/null',
    `+${'y'.repeat(5000)}`,
    '+`;',
    '',
  ].join('\n');

  const collapsed = collapseLargeDeletedFiles(`${smallDel}${hugeDel}${modifiedWithSpoof}`);
  // Small deleted file stays verbatim
  assert.ok(collapsed.includes('-export const a = 1;'));
  // Oversized pure deleted file keeps header + omission marker, drops 200-line body
  assert.ok(collapsed.includes('diff --git a/pm-work/findings/huge.md b/pm-work/findings/huge.md'));
  assert.ok(collapsed.includes('deleted file mode 100644'));
  assert.ok(collapsed.includes('pure deleted file body omitted: 200 lines'));
  assert.ok(!collapsed.includes('-deleted line 150'));
  // Modified file containing spoofed deleted-header strings inside hunk stays 100% verbatim
  assert.ok(collapsed.includes('y'.repeat(5000)));

  // buildContextualDiff fits in single chunk when huge pure deletion collapses
  const built = buildContextualDiff('origin/main', 'FETCH_HEAD', {
    maxChars: 10000,
    runGit: () => `${smallDel}${hugeDel}${modifiedWithSpoof}`,
  });
  assert.equal(built.mode, 'function-context');
  assert.equal(built.withinSingleChunk, true);
});

test('GHS-15: llm-review.mjs, run-llm-review.sh, and submit-review.sh exit 0 on REQUEST_CHANGES verdict', () => {
  const work = mkdtempSync(join(tmpdir(), 'v3-llm-review-'));
  try {
    const sha = '1234567890abcdef1234567890abcdef12345678';
    const rawFile = join(work, 'raw.txt');
    writeFileSync(
      rawFile,
      '```json\n{"verdict":"REQUEST_CHANGES","summary":"Found bug","findings":[{"severity":"blocking","file":"app/src/a.ts","message":"fix null check"}]}\n```\n',
    );
    const parseRes = spawnSync(process.execPath, [LLM_REVIEW_MJS, 'parse', rawFile, sha, 'provider/model'], {
      encoding: 'utf8',
    });
    assert.equal(parseRes.status, 0, `parse must exit 0 on REQUEST_CHANGES (stderr: ${parseRes.stderr})`);
    const parsed = JSON.parse(parseRes.stdout);
    assert.equal(parsed.verdict, 'REQUEST_CHANGES');

    // Malformed output must STILL fail closed (exit 1)
    const badFile = join(work, 'bad.txt');
    writeFileSync(badFile, 'not valid json at all');
    const badRes = spawnSync(process.execPath, [LLM_REVIEW_MJS, 'parse', badFile, sha, 'provider/model'], {
      encoding: 'utf8',
    });
    assert.equal(badRes.status, 1);

    // End-to-end test of run-llm-review.sh with fake opencode returning REQUEST_CHANGES
    const runnerTemp = join(work, 'rt');
    const chunksDir = join(runnerTemp, 'chunks');
    const fakeBin = join(work, 'bin');
    const trustedMain = join(work, 'main');
    mkdirSync(chunksDir, { recursive: true });
    mkdirSync(fakeBin, { recursive: true });
    mkdirSync(trustedMain, { recursive: true });
    writeFileSync(join(trustedMain, 'AGENTS.md'), '# Rules\n');
    writeFileSync(join(chunksDir, 'chunk-000.patch'), 'diff --git a/a.ts b/a.ts\n+const x = 1;\n');
    writeFileSync(join(chunksDir, 'manifest.json'), JSON.stringify({ count: 1 }));
    writeFileSync(
      join(runnerTemp, 'pr.json'),
      JSON.stringify({
        number: 7,
        title: 'Test',
        body: '',
        base: { ref: 'main' },
        head: { ref: 'agent/issue-7', sha },
      }),
    );
    writeFileSync(join(runnerTemp, 'prior-reviews.json'), '[]');
    writeFileSync(join(runnerTemp, 'diff-stat.txt'), 'a.ts | 1 +\n');
    writeFileSync(join(runnerTemp, 'commits.txt'), '1234567 fix\n');
    const ghOutput = join(work, 'gh-output.txt');
    writeFileSync(ghOutput, '');

    const fakeOpenCode = join(fakeBin, 'opencode');
    writeFileSync(
      fakeOpenCode,
      '#!/usr/bin/env bash\ncat >/dev/null\ncat <<\'EOF\'\n```json\n{"verdict":"REQUEST_CHANGES","summary":"Needs fix","findings":[{"severity":"blocking","file":"a.ts","message":"missing guard"}]}\n```\nEOF\n',
    );
    chmodSync(fakeOpenCode, 0o755);

    const runRes = spawnSync('bash', [RUN_LLM_REVIEW_SH], {
      cwd: work,
      encoding: 'utf8',
      env: {
        ...process.env,
        HEAD_SHA: sha,
        OPENCODE_MODEL: 'provider/model',
        RUNNER_TEMP: runnerTemp,
        TRUSTED_MAIN: trustedMain,
        OPENCODE_BIN: fakeOpenCode,
        GITHUB_OUTPUT: ghOutput,
      },
    });
    assert.equal(runRes.status, 0, `run-llm-review.sh must exit 0 on REQUEST_CHANGES: ${runRes.stderr}`);
    const outText = readFileSync(ghOutput, 'utf8');
    assert.match(outText, /parsed=true/);
    assert.match(outText, /verdict=REQUEST_CHANGES/);

    // End-to-end test of submit-review.sh with fake gh verifying native REQUEST_CHANGES review exits 0
    const ghLog = join(work, 'gh-calls.log');
    const fakeGh = join(fakeBin, 'gh');
    writeFileSync(fakeGh, `#!/usr/bin/env bash\necho "$*" >> "${ghLog}"\nexit 0\n`);
    chmodSync(fakeGh, 0o755);
    const submitOut = join(work, 'submit-out.txt');
    writeFileSync(submitOut, '');

    const subRes = spawnSync('bash', [SUBMIT_REVIEW_SH], {
      cwd: work,
      encoding: 'utf8',
      env: {
        ...process.env,
        PATH: `${fakeBin}:${process.env.PATH}`,
        GH_REPO: 'signature-studio/signature-studio',
        PR_NUMBER: '7',
        HEAD_SHA: sha,
        RUNNER_TEMP: runnerTemp,
        REVIEW_IN: join(runnerTemp, 'review-out'),
        SKIP_MINT_APP_TOKEN: '1',
        SUBMIT_REVIEW_RETRY_DELAYS: '0 0 0 0',
        GITHUB_OUTPUT: submitOut,
      },
    });
    assert.equal(subRes.status, 0, `submit-review.sh must exit 0 on REQUEST_CHANGES: ${subRes.stderr}`);
    assert.match(readFileSync(submitOut, 'utf8'), /event=REQUEST_CHANGES/);
    assert.match(readFileSync(ghLog, 'utf8'), /pulls\/7\/reviews/);
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
});
