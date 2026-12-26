// spec/harness/llm-review.test.mjs
// Behavioral tests for tools/harness/llm-review.mjs, run-llm-review.sh, and submit-review.sh:
// Verifies H-01 strict findings array validation, chunking/merging, prior review extraction,
// and GHS-15 exit-0 separation on REQUEST_CHANGES verdicts.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { isolatedEnv } from './_isolated-home.mjs';
import { REVIEW_BOT_LOGIN } from '../../tools/harness/constants.mjs';
import {
  buildContextualDiff,
  buildReviewPrompt,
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
  // Modified file containing spoofed deleted-header strings inside hunk stays 100% verbatim (non-vacuous line checks)
  assert.ok(collapsed.includes('+deleted file mode 100644'), 'spoofed +deleted file mode line must survive verbatim');
  assert.ok(collapsed.includes('++++ /dev/null'), 'spoofed ++++ /dev/null line must survive verbatim');
  assert.ok(collapsed.includes('y'.repeat(5000)));

  // buildContextualDiff keeps >4KiB deleted file verbatim when the uncollapsed diff already fits within maxChars
  const rawCombined = `${smallDel}${hugeDel}${modifiedWithSpoof}`;
  const uncollapsedFits = buildContextualDiff('origin/main', 'FETCH_HEAD', {
    maxChars: rawCombined.length + 500,
    runGit: () => rawCombined,
  });
  assert.equal(uncollapsedFits.mode, 'function-context');
  assert.equal(uncollapsedFits.withinSingleChunk, true);
  assert.ok(uncollapsedFits.diff.includes('-deleted line 150'), 'must keep verbatim deleted body when diff fits limit');

  // buildContextualDiff collapses >4KiB pure deletion ONLY when raw diff exceeds maxChars
  const built = buildContextualDiff('origin/main', 'FETCH_HEAD', {
    maxChars: 10000,
    runGit: () => rawCombined,
  });
  assert.equal(built.mode, 'function-context');
  assert.equal(built.withinSingleChunk, true);
  assert.ok(built.diff.includes('pure deleted file body omitted: 200 lines'));
  const v3Prompt = buildReviewPrompt({
    agentsMd: '# AGENTS',
    pr: {
      number: 1,
      title: 'Bulk delete',
      body: '',
      head: { ref: 'cleanup', sha: 'a'.repeat(40) },
      base: { ref: 'main' },
    },
    diffStat: 'pm-work/findings/huge.md | 200 ---',
    diffPatch: built.diff,
    chunkIndex: 1,
    chunkTotal: 2,
  });
  assert.match(v3Prompt, /pure-deleted file bodies may be summarized to headers and line counts/);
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

    // Malformed output must STILL fail closed (exit 1) with diagnostic summary
    const badFile = join(work, 'bad.txt');
    writeFileSync(badFile, 'not valid json at all');
    const badRes = spawnSync(process.execPath, [LLM_REVIEW_MJS, 'parse', badFile, sha, 'provider/model'], {
      encoding: 'utf8',
    });
    assert.equal(badRes.status, 1);
    assert.match(badRes.stderr, /raw bytes=/);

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
    const opAttempts = join(work, 'opencode-attempts.txt');
    writeFileSync(opAttempts, '0');
    writeFileSync(
      fakeOpenCode,
      `#!/usr/bin/env bash
cat >/dev/null
n=$(cat "${opAttempts}"); n=$((n + 1)); echo "$n" > "${opAttempts}"
if [ "$n" -eq 1 ]; then
  echo "transient CLI error on attempt 1" >&2
  exit 1
fi
cat <<'EOF'
\`\`\`json
{"verdict":"REQUEST_CHANGES","summary":"Needs fix","findings":[{"severity":"blocking","file":"a.ts","message":"missing guard"}]}
\`\`\`
EOF
`,
    );
    chmodSync(fakeOpenCode, 0o755);

    const fakeHome = join(work, 'home');
    const sentinelShare = join(fakeHome, '.local', 'share', 'opencode', 'keep.txt');
    const sentinelCfg = join(fakeHome, '.config', 'opencode', 'keep.json');
    mkdirSync(dirname(sentinelShare), { recursive: true });
    mkdirSync(dirname(sentinelCfg), { recursive: true });
    writeFileSync(sentinelShare, 'preserve-share\n');
    writeFileSync(sentinelCfg, '{}');

    const runRes = spawnSync('bash', [RUN_LLM_REVIEW_SH], {
      cwd: work,
      encoding: 'utf8',
      env: isolatedEnv({
        HOME: fakeHome,
        HEAD_SHA: sha,
        OPENCODE_MODEL: 'provider/model',
        RUNNER_TEMP: runnerTemp,
        TRUSTED_MAIN: trustedMain,
        OPENCODE_BIN: fakeOpenCode,
        GITHUB_OUTPUT: ghOutput,
      }),
    });
    assert.equal(
      runRes.status,
      0,
      `run-llm-review.sh must retry attempt 1 CLI error and exit 0 on REQUEST_CHANGES: ${runRes.stderr}`,
    );
    assert.equal(existsSync(sentinelShare), true, 'run-llm-review.sh must never delete $HOME/.local/share/opencode');
    assert.equal(existsSync(sentinelCfg), true, 'run-llm-review.sh must never delete $HOME/.config/opencode');
    assert.equal(readFileSync(opAttempts, 'utf8').trim(), '2', 'run-llm-review.sh must retry attempt 1 CLI failure');
    const outText = readFileSync(ghOutput, 'utf8');
    assert.match(outText, /parsed=true/);
    assert.match(outText, /verdict=REQUEST_CHANGES/);

    // End-to-end test of submit-review.sh with fake gh verifying native REQUEST_CHANGES review + linked-Issue
    // marker comment both succeed AND script exits 0 (GHS-15)
    writeFileSync(join(runnerTemp, 'review-out', 'linked.txt'), '42\n');
    const ghLog = join(work, 'gh-calls.log');
    const fakeGh = join(fakeBin, 'gh');
    writeFileSync(fakeGh, `#!/usr/bin/env bash\necho "$*" >> "${ghLog}"\nexit 0\n`);
    chmodSync(fakeGh, 0o755);
    const submitOut = join(work, 'submit-out.txt');
    writeFileSync(submitOut, '');

    const subRes = spawnSync('bash', [SUBMIT_REVIEW_SH], {
      cwd: work,
      encoding: 'utf8',
      env: isolatedEnv({
        HOME: fakeHome,
        GITHUB_ACTIONS: '',
        PATH: `${fakeBin}:${process.env.PATH}`,
        GH_REPO: 'signature-studio/signature-studio',
        PR_NUMBER: '7',
        HEAD_SHA: sha,
        RUNNER_TEMP: runnerTemp,
        REVIEW_IN: join(runnerTemp, 'review-out'),
        SKIP_MINT_APP_TOKEN: '1',
        SUBMIT_REVIEW_RETRY_DELAYS: '0 0 0 0',
        GITHUB_OUTPUT: submitOut,
      }),
    });
    assert.equal(subRes.status, 0, `submit-review.sh must exit 0 on REQUEST_CHANGES: ${subRes.stderr}`);
    assert.match(readFileSync(submitOut, 'utf8'), /event=REQUEST_CHANGES/);
    const ghLogText = readFileSync(ghLog, 'utf8');
    assert.match(ghLogText, /pulls\/7\/reviews/);
    assert.match(ghLogText, /issues\/42\/comments/);
    assert.match(ghLogText, /<!-- harness-v3:llm-review:changes-requested -->/);

    // Verify retry idempotency on linked-Issue comment: attempt 1 fails POST, attempt 2 finds comment via ?since= and exits 0 without double-posting
    const retryLog = join(work, 'gh-retry.log');
    const retryCountFile = join(work, 'comment-post-count.txt');
    writeFileSync(retryCountFile, '0');
    const fakeGhRetry = join(fakeBin, 'gh');
    writeFileSync(
      fakeGhRetry,
      [
        '#!/usr/bin/env bash',
        `echo "$*" >> "${retryLog}"`,
        'if [[ "$*" == *"issues/42/comments?since="* ]]; then',
        `  printf '[{"user":{"type":"Bot","login":"oc-pm-for-signature-studio[bot]"},"body":"<!-- harness-v3:llm-review:changes-requested --> Automated LLM Code Review requested changes on PR #7 (${sha.slice(0, 12)}): Needs fix","created_at":"2099-01-01T00:00:00Z"}]\\n'`,
        '  exit 0',
        'fi',
        'if [[ "$*" == *"-X POST repos/signature-studio/signature-studio/issues/42/comments"* ]]; then',
        `  c=$(cat "${retryCountFile}"); c=$((c + 1)); echo "$c" > "${retryCountFile}"`,
        '  exit 1',
        'fi',
        'exit 0',
        '',
      ].join('\n'),
    );
    chmodSync(fakeGhRetry, 0o755);
    const retryRes = spawnSync('bash', [SUBMIT_REVIEW_SH], {
      cwd: work,
      encoding: 'utf8',
      env: isolatedEnv({
        HOME: fakeHome,
        GITHUB_ACTIONS: '',
        PATH: `${fakeBin}:${process.env.PATH}`,
        GH_REPO: 'signature-studio/signature-studio',
        PR_NUMBER: '7',
        HEAD_SHA: sha,
        RUNNER_TEMP: runnerTemp,
        REVIEW_IN: join(runnerTemp, 'review-out'),
        SKIP_MINT_APP_TOKEN: '1',
        SUBMIT_REVIEW_RETRY_DELAYS: '0 0 0 0',
        GITHUB_OUTPUT: submitOut,
      }),
    });
    assert.equal(retryRes.status, 0, `submit-review.sh retry idempotency failed: ${retryRes.stderr}`);
    assert.equal(
      readFileSync(retryCountFile, 'utf8').trim(),
      '1',
      'must NOT double-post after ?since= detects comment',
    );
    assert.match(readFileSync(retryLog, 'utf8'), /issues\/42\/comments\?since=/);
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
});

test('buildReviewPrompt preserves all V2 mandatory audit policy clauses', () => {
  const prompt = buildReviewPrompt({
    agentsMd: '# AGENTS',
    decisionsMd: '# DECISIONS',
    pr: {
      number: 100,
      title: 'Fix audio clamp',
      body: 'Closes #100',
      head: { ref: 'agent/issue-100', sha: 'a'.repeat(40) },
      base: { ref: 'main' },
    },
    issue: { number: 100, title: 'Fix audio clamp', body: 'Clamp audio output' },
    diffStat: 'app/src/a.ts | 2 +-',
    diffPatch: 'diff --git a/app/src/a.ts b/app/src/a.ts\n+const x = 1;\n',
    chunkIndex: 1,
    chunkTotal: 2,
  });
  assert.match(prompt, /local workspace is checked out at the trusted base branch/);
  assert.match(
    prompt,
    /Scope & Non-Goals: reject unrequested feature deletion, OPFS bypasses, fake metrics, or test\/gate weakening/,
  );
  assert.match(prompt, /workflow_run, workflow_dispatch, workflow_call, schedule, or pull_request_target/);
  assert.match(prompt, /advisory fail-fast hint from the single-user worker VM/);
  assert.match(prompt, /Prior-Round Continuity & Blocking Discipline/);
  assert.match(prompt, /Base-Branch Code Verification Against Stale Findings/);
  assert.match(prompt, /Use "REQUEST_CHANGES" ONLY for concrete correctness, security, invariant, or policy defects/);
});
