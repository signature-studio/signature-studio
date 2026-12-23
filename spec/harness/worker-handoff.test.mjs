// spec/harness/worker-handoff.test.mjs
// Behavioral tests for tools/harness/worker-handoff.mjs:
// Verifies Tier-1 crash retention, [err] Tier-2 classification, benign telemetry filtering,
// tier-ordered char-cap eviction, section-aware Blocking Findings review excerpts,
// LLM review mirror comments, failed-attempt summary extraction, and CLI verbs.
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { BRIDGE_BOT_LOGIN, REVIEW_BOT_LOGIN, WORKER_BOT_LOGIN } from '../../tools/harness/constants.mjs';
import { readEndpoint } from '../../tools/harness/read-endpoint.mjs';
import {
  LLM_REVIEW_CHANGES_REQUESTED_MARKER,
  analyzeMergeConflictHistory,
  buildHandoffMarkdown,
  buildWorkerOpenCodeConfig,
  extractActiveCodeQlBlocked,
  extractFailedSummaries,
  extractFailureLogExcerpt,
  extractJudgeDiagnostics,
  extractReviewFeedback,
  formatAttemptFailureExcerpt,
  formatFailingCheckRuns,
  formatPrReviewExcerpt,
  inspectPrReviewVerdicts,
  isCiRerunEligible,
  isCleanMergeEligible,
  isUpToDateMergeConflictRecovery,
  normalizeFailureSignature,
  parseBridgeWorkerDispatch,
  selectFailingActionJobIds,
  shouldGenerateHandoff,
  signBridgePayload,
} from '../../tools/harness/worker-handoff.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, '..', '..');
const CLI_PATH = path.join(REPO, 'tools', 'harness', 'worker-handoff.mjs');
const PREPARE_BRANCH_SH = path.join(REPO, 'tools', 'harness', 'prepare-worker-branch.sh');
const FORMAT_PR_BODY_SH = path.join(REPO, 'tools', 'harness', 'format-pr-body.sh');

const GIT_ENV = {
  ...process.env,
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_TERMINAL_PROMPT: '0',
};

function runGit(cwd, args, opts = {}) {
  return execFileSync('git', ['-c', 'commit.gpgsign=false', '-c', 'tag.gpgsign=false', ...args], {
    ...(cwd ? { cwd } : {}),
    env: GIT_ENV,
    ...opts,
  });
}

test('worker-handoff: buildWorkerOpenCodeConfig loads Tier-2 policies and fails closed on missing slow model', () => {
  // opencode-v3.jsonc must parse with strict JSON.parse after stripping // comment lines only (zero trailing commas)
  const rawJsonc = fs.readFileSync(path.join(REPO, 'tools', 'harness', 'opencode-v3.jsonc'), 'utf8');
  const strictParsed = JSON.parse(rawJsonc.replace(/^\s*\/\/.*$/gm, ''));
  assert.ok(Array.isArray(strictParsed.policies) && strictParsed.policies.length > 0);

  const cfg = buildWorkerOpenCodeConfig('primary', { primary: 'console-test/primary-model' });
  assert.equal(cfg.model, 'console-test/primary-model');
  assert.ok(Array.isArray(cfg.policies) && cfg.policies.length > 0);
  assert.equal(cfg.agents.worker.model, 'console-test/primary-model');

  assert.throws(
    () => buildWorkerOpenCodeConfig('slow', { primary: 'console-test/primary-model', slow: '' }),
    /OPENCODE_MODEL_SLOW/,
  );
  assert.throws(
    () => buildWorkerOpenCodeConfig('invalid', { primary: 'console-test/primary-model' }),
    /invalid worker model tier/,
  );
});

test('worker-handoff: extractJudgeDiagnostics preserves Tier-1 crash addresses and never lets [err] chatter evict Tier-1', () => {
  const errFlood = Array.from({ length: 40 }, (_, i) => `[err] benign chatter line #${i + 1}`);
  const benignLines = [
    '[err] handle 0x1234 lid 1 class "TFruityForm"',
    '[err] surface of top-level window lid 1: 1920x1080',
    '[err] filedlg: THE SELECTION WAS GIVEN BY THE HARNESS',
    '[err] fle: act1-net #1\tGET /ok -> HTTP 200',
    '[err] fle: display-change: thread 1 holds 0 libc mutex(es); ok',
    '[err] fle: webview2 area: 1200 pixels given the desk colour when the surface of lid 1 was made (Issue #1483)',
    'sigengine: runtime message: first non-background pixel drawn',
    'assetA requested=true assetB requested=false',
  ];
  const log = [
    ...benignLines,
    'engine stop: plugin "sytrus" exit null stop "unmapped_read" returnAddress "0x7ff01234"',
    'sigengine: == stop: guest fault at 0x140009999',
    'sigengine: abort kind: unmapped_read',
    'sigengine: guest stack at rsp 0x0019ff00',
    'sigengine: runtime message: unhandled instruction 0x0f0b',
    ...errFlood,
    'tail line 1',
    'tail line 2',
    'tail line 3',
    'tail line 4',
  ].join('\n');

  const out = extractJudgeDiagnostics(log, { maxLines: 20, maxChars: 3200 });
  assert.match(out, /engine stop: plugin "sytrus"/);
  assert.match(out, /== stop: guest fault at 0x140009999/);
  assert.match(out, /abort kind: unmapped_read/);
  assert.match(out, /guest stack at rsp 0x0019ff00/);
  assert.match(out, /runtime message: unhandled instruction 0x0f0b/);
  assert.doesNotMatch(out, /TFruityForm|GIVEN BY THE HARNESS|HTTP 200|requested=true/);
});

test('worker-handoff: extractJudgeDiagnostics reserves char budget in tier order (tail -> Tier-1 -> Tier-2)', () => {
  const tier1Line = 'engine stop: plugin "harmor" exit null stop "trap" returnAddress "0x7ff0aaaa"';
  const bigErrs = Array.from({ length: 12 }, (_, i) => `[err] verbose diagnostic ${i}: ${'Z'.repeat(180)}`);
  const log = [tier1Line, ...bigErrs, 'tail-alpha', 'tail-beta', 'tail-gamma', 'tail-delta'].join('\n');

  // Tight charCap (~320 chars) would drop tier1Line under naive tail-only slicing,
  // but tier-ordered reservation MUST keep tail + tier1Line and evict Tier-2 [err] lines first!
  const out = extractJudgeDiagnostics(log, { maxLines: 30, maxChars: 320 });
  assert.ok(out.length <= 320, `expected <= 320 chars, got ${out.length}`);
  assert.match(out, /engine stop: plugin "harmor"/);
  assert.match(out, /tail-delta/);
});

test('worker-handoff: formatPrReviewExcerpt & extractReviewFeedback preserve Blocking Findings, human first-20 lines, and bot mirror fallback', () => {
  const longSummary = Array.from({ length: 45 }, (_, i) => `Summary line ${i + 1}: ${'X'.repeat(85)}`);
  const longReview = [
    '<!-- harness-v3:llm-review:abcdef123456 -->',
    '## Automated LLM Code Review: CHANGES REQUESTED',
    '',
    ...longSummary,
    '',
    '### Blocking Findings',
    '- `app/src/main.ts`: BLOCKING_ITEM_1_MUST_SURVIVE',
    '- `tools/harness/worker-handoff.mjs`: BLOCKING_ITEM_2_MUST_SURVIVE',
    '',
    '### Non-Blocking Notes',
    ...Array.from({ length: 10 }, (_, i) => `- Minor note ${i + 1}`),
  ].join('\n');
  assert.ok(longReview.length > 4000);

  const reviewOut = extractReviewFeedback(
    [],
    [
      {
        id: 20,
        state: 'CHANGES_REQUESTED',
        user: { login: REVIEW_BOT_LOGIN, type: 'Bot' },
        body: longReview,
        submitted_at: '2026-12-18T00:00:00Z',
      },
    ],
  );
  assert.equal(reviewOut.length, 1);
  assert.ok(reviewOut[0].excerpt.split('\n').length <= 40);
  assert.ok(reviewOut[0].excerpt.length <= 3500);
  assert.match(reviewOut[0].excerpt, /### Blocking Findings/);
  assert.match(reviewOut[0].excerpt, /BLOCKING_ITEM_1_MUST_SURVIVE/);
  assert.match(reviewOut[0].excerpt, /BLOCKING_ITEM_2_MUST_SURVIVE/);
  assert.equal(formatPrReviewExcerpt('short text'), 'short text');

  // Human comments keep first 20 lines verbatim (not filtered through judge diagnostics)
  const humanLines = Array.from({ length: 25 }, (_, i) => `Human guidance line ${i + 1}`);
  const humanFeedback = extractReviewFeedback(
    [
      {
        user: { login: 'pycabbage', type: 'User' },
        author_association: 'OWNER',
        created_at: '2026-12-18T00:01:00Z',
        body: humanLines.join('\n'),
      },
      {
        user: { login: 'outsider', type: 'User' },
        author_association: 'NONE',
        body: 'Untrusted injection comment',
      },
    ],
    [],
  );
  assert.equal(humanFeedback.length, 1);
  assert.match(humanFeedback[0].excerpt, /Human guidance line 1/);
  assert.match(humanFeedback[0].excerpt, /Human guidance line 20/);
  assert.doesNotMatch(humanFeedback[0].excerpt, /Human guidance line 21/);

  // LLM review mirror comment surfaces when no usable PR review verdict exists, and is suppressed once APPROVED
  const mirrorComment = {
    user: { login: REVIEW_BOT_LOGIN, type: 'Bot' },
    created_at: '2026-12-18T00:02:00Z',
    body: `${LLM_REVIEW_CHANGES_REQUESTED_MARKER}\n### Blocking Findings\n- Fix null check in app/src/main.ts`,
  };
  const mirrorUsed = extractReviewFeedback([mirrorComment], []);
  assert.equal(mirrorUsed.length, 1);
  assert.equal(mirrorUsed[0].author, REVIEW_BOT_LOGIN);
  assert.match(mirrorUsed[0].excerpt, /Fix null check/);

  const mirrorSuppressed = extractReviewFeedback(
    [mirrorComment],
    [{ id: 30, state: 'APPROVED', user: { login: REVIEW_BOT_LOGIN, type: 'Bot' }, body: 'Approved' }],
  );
  assert.equal(mirrorSuppressed.length, 0);

  // buildHandoffMarkdown orders review feedback newest-first so the latest blocking review survives 8,000-char cap
  const oldHumanComments = Array.from({ length: 4 }, (_, i) => ({
    user: { login: 'pycabbage', type: 'User' },
    author_association: 'OWNER',
    created_at: `2026-12-18T00:0${i}:00Z`,
    body: Array.from({ length: 15 }, (__, j) => `OLD_COMMENT_${i}_LINE_${j}: ${'P'.repeat(160)}`).join('\n'),
  }));
  const newestBlocking = {
    id: 99,
    state: 'CHANGES_REQUESTED',
    user: { login: REVIEW_BOT_LOGIN, type: 'Bot' },
    submitted_at: '2026-12-18T01:00:00Z',
    body: '### Blocking Findings\n- NEWEST_BLOCKING_REVIEW_MUST_SURVIVE',
  };
  const handoffNewestFirst = buildHandoffMarkdown({
    issueNumber: 42,
    attempt: 3,
    tier: 'primary',
    comments: oldHumanComments,
    prReviews: [newestBlocking],
  });
  assert.match(handoffNewestFirst, /NEWEST_BLOCKING_REVIEW_MUST_SURVIVE/);
  const newestIdx = handoffNewestFirst.indexOf('NEWEST_BLOCKING_REVIEW_MUST_SURVIVE');
  const oldestIdx = handoffNewestFirst.indexOf('OLD_COMMENT_0_LINE_0');
  if (oldestIdx >= 0) {
    assert.ok(newestIdx < oldestIdx, 'newest review must precede older comments in handoff');
  }
});

test('worker-handoff: extractFailedSummaries & formatAttemptFailureExcerpt extract V3 worker failures and feed buildHandoffMarkdown', () => {
  const comments = [
    {
      user: { login: WORKER_BOT_LOGIN, type: 'Bot' },
      created_at: '2026-12-18T00:00:00Z',
      body: [
        '<!-- harness-v3:report {"event":"worker.failed","issue":42,"attempt":1,"stage":"judge"} -->',
        'Worker attempt #1 (tier=primary) failed at stage=`judge`',
        '',
        '### diff-review.md',
        '```text',
        '## Harness V3 Independent Diff Review: PASS',
        '```',
        '',
        '### judge.txt',
        '```text',
        'engine stop: plugin "sytrus" exit null stop "fault" returnAddress "0x7ff01234"',
        'judge: FAIL expected audio output',
        '```',
      ].join('\n'),
    },
    {
      user: { login: WORKER_BOT_LOGIN, type: 'Bot' },
      created_at: '2026-12-18T00:05:00Z',
      body: '<!-- harness-v3:report {"event":"worker.pr_opened","issue":42,"attempt":2,"pr":99} -->\nOpened PR #99',
    },
    {
      user: { login: WORKER_BOT_LOGIN, type: 'Bot' },
      created_at: '2026-12-18T00:06:00Z',
      body: 'Worker attempt #3 (tier=primary) failed at stage=`judge` without structured marker',
    },
  ];
  const summaries = extractFailedSummaries(comments);
  assert.equal(summaries.length, 1);
  assert.match(summaries[0].excerpt, /engine stop: plugin "sytrus"/);
  assert.match(summaries[0].excerpt, /judge: FAIL expected audio output/);
  assert.doesNotMatch(summaries[0].excerpt, /Independent Diff Review: PASS/);

  // V2 Independent Diff Review heading is NOT treated as redundant V3 PASS (L-103/L-108 zero legacy alias)
  const v2Heading = formatAttemptFailureExcerpt(
    'Failed\n\n### diff-review.md\n```text\n## Harness V2 Independent Diff Review: PASS\n```',
  );
  assert.match(v2Heading, /### diff-review\.md/);

  const handoff = buildHandoffMarkdown({ issueNumber: 42, attempt: 2, tier: 'slow', comments });
  assert.match(handoff, /## Failure Summary from Previous Attempt[\s\S]*engine stop: plugin "sytrus"/);
  assert.match(handoff, /### Prior Failed Attempt/);
  assert.match(handoff, /## Mandatory Rules for This Attempt/);
  assert.equal(formatAttemptFailureExcerpt(''), '');

  // Output redactions: </details, AWS AKIA, JWT, and 32-hex edge URLs (using repo wrangler account_id, zero synthetic split hex) + preview check exclusion
  const { accountId } = readEndpoint(path.join(REPO, 'app', 'wrangler.jsonc'));
  const fakeAws = 'AKIA1234567890ABCDEF';
  const fakeJwt = 'eyJaaaaaaaaaaaa.eyJbbbbbbbbbbbb.cccccccccccc';
  const diag = extractJudgeDiagnostics(`boom </details> ${fakeAws} ${fakeJwt} https://${accountId}.example.com/x\n`);
  assert.doesNotMatch(diag, /<\/details>/i);
  assert.doesNotMatch(diag, /AKIA/);
  assert.doesNotMatch(diag, /eyJ/);
  assert.equal(diag.includes(accountId), false, 'must redact 32-hex edge URL without leaking account id');
  assert.match(diag, /\[REDACTED_TOKEN\]/);
  assert.match(diag, /\[REDACTED_URL\]/);

  const previewOut = formatFailingCheckRuns([
    { id: 1, name: 'Deploy PR Worker Preview', status: 'completed', conclusion: 'failure' },
    {
      id: 2,
      name: 'Tier-0 Fast Gate',
      status: 'completed',
      conclusion: 'failure',
      details_url: 'https://evil.example/x',
    },
  ]);
  assert.doesNotMatch(previewOut, /Deploy PR Worker Preview/);
  assert.doesNotMatch(previewOut, /evil\.example/);
});

test('worker-handoff: CI helpers, signatures, HMAC signing, and CLI verbs execute cleanly', () => {
  const sig1 = normalizeFailureSignature('judge', 'FAIL at /tmp/abc/test.mjs:12:4 sha=0123456789abcdef');
  const sig2 = normalizeFailureSignature('judge', 'FAIL at /tmp/xyz/test.mjs:99:1 sha=fedcba9876543210');
  assert.equal(sig1, sig2);
  assert.match(signBridgePayload('{"ok":true}', 'secret'), /^sha256=[0-9a-f]{64}$/);

  const runs = [
    {
      id: 1,
      name: 'Tier-0 Fast Gate',
      status: 'completed',
      conclusion: 'failure',
      details_url: 'https://github.com/signature-studio/signature-studio/actions/runs/100/job/777',
      output: { title: 'Unit test failed', summary: '1 assertion failed' },
    },
    {
      id: 2,
      name: 'Auto-Merge Gate',
      status: 'completed',
      conclusion: 'failure',
      details_url: 'https://github.com/signature-studio/signature-studio/actions/runs/100/job/888',
    },
  ];
  assert.deepEqual(selectFailingActionJobIds(runs), [{ id: '777', name: 'Tier-0 Fast Gate' }]);

  // Wave 16 parity: BOM + Actions meta-group/action-input filtering, rustfmt Diff in, oxfmt/oxlint, trailing exit tail, and custom groups
  const wave16RealLog = [
    '\uFEFF2026-12-06T18:49:47.157Z ##[group]Runner Image Provisioner',
    '2026-12-06T18:49:47.158Z Hosted Compute Agent',
    '2026-12-06T18:49:47.159Z ##[endgroup]',
    '2026-12-06T18:49:55.402Z ##[group]Run runs-on/cache/restore@v5.0.7',
    '2026-12-06T18:49:55.403Z with:',
    '2026-12-06T18:49:55.406Z   fail-on-cache-miss: false',
    '2026-12-06T18:49:55.410Z ##[endgroup]',
    '2026-12-06T18:49:59.074Z ##[group]Run bash tools/harness/run-engine-pre.sh',
    '2026-12-06T18:49:59.075Z bash tools/harness/run-engine-pre.sh || echo FAIL',
    '2026-12-06T18:49:59.078Z shell: /usr/bin/bash --noprofile --norc -e -o pipefail {0}',
    '2026-12-06T18:49:59.079Z ##[endgroup]',
    '2026-12-06T18:50:03.549Z Diff in /home/runner/work/signature-studio/signature-studio/lift/crates/ss-wasmgen/src/hybrid.rs:815:',
    '2026-12-06T18:50:03.550Z -            return Err(format!("bad {}", dst.display()));',
    '2026-12-06T18:50:03.914Z ##[error]Process completed with exit code 1.',
    '2026-12-06T18:50:03.915Z ##[end-action id=__self_2.__run;outcome=failure]',
    '2026-12-06T18:50:03.931Z Post job cleanup.',
    '2026-12-06T18:50:04.000Z post-cleanup noise',
  ].join('\n');
  const fmtExcerpt = extractFailureLogExcerpt(wave16RealLog);
  assert.match(fmtExcerpt, /Diff in .*hybrid\.rs:815:/);
  assert.match(fmtExcerpt, /Process completed with exit code 1\./);
  assert.equal(fmtExcerpt.includes('fail-on-cache-miss'), false);
  assert.equal(fmtExcerpt.includes('Hosted Compute Agent'), false);
  assert.equal(fmtExcerpt.includes('##[end-action'), false);
  assert.equal(fmtExcerpt.includes('post-cleanup noise'), false);

  const oxfmtLog = [
    '2026-12-06T18:49:55.000Z fail-on-cache-miss: false',
    '2026-12-06T18:49:55.001Z fail_fast: false',
    ...Array.from({ length: 20 }, (_, i) => `2026-12-06T18:49:56.${String(i).padStart(3, '0')}Z step progress ${i}`),
    '2026-12-06T18:50:01.000Z Format issues found in above 2 files.',
    '2026-12-06T18:50:01.001Z ##[error]Process completed with exit code 1.',
  ].join('\n');
  const oxfmtExcerpt = extractFailureLogExcerpt(oxfmtLog);
  assert.match(oxfmtExcerpt, /Format issues found in above 2 files\./);
  assert.equal(oxfmtExcerpt.includes('fail-on-cache-miss'), false);

  const oxlintLog = [
    '2026-12-06T18:50:00.000Z ok step 1',
    '2026-12-06T18:50:01.000Z × eslint(no-unused-vars): unused binding x',
    '2026-12-06T18:50:01.001Z Found 1 warning and 0 errors.',
    '2026-12-06T18:50:01.002Z ##[error]Process completed with exit code 1.',
  ].join('\n');
  assert.match(extractFailureLogExcerpt(oxlintLog), /Found 1 warning and 0 errors\./);

  // Earlier concrete failure MUST NOT drop trailing unrecognized failure + exit marker before Process completed with exit code 1
  const staleHitThenRealTail = [
    '2026-12-06T18:49:50.000Z FAIL  smoke/a.mjs',
    ...Array.from({ length: 25 }, (_, i) => `2026-12-06T18:49:51.${String(i).padStart(3, '0')}Z compiling unit ${i}`),
    '2026-12-06T18:50:02.000Z custom-verifier mismatch on manifest entry foo.wasm',
    '2026-12-06T18:50:02.001Z expected sha256 deadbeef, got cafebabe',
    '2026-12-06T18:50:02.002Z ##[error]Process completed with exit code 1.',
  ].join('\n');
  const tailExcerpt = extractFailureLogExcerpt(staleHitThenRealTail, { maxLines: 14, maxChars: 950 });
  assert.match(tailExcerpt, /custom-verifier mismatch on manifest entry foo\.wasm/);
  assert.match(tailExcerpt, /expected sha256 deadbeef, got cafebabe/);
  assert.match(tailExcerpt, /Process completed with exit code 1\./);

  // Custom ##[group]Run ... without with:/shell: preserves real test output inside group
  const customGroupLog = [
    '2026-12-06T18:50:00.000Z ##[group]Run E2E custom suite',
    '2026-12-06T18:50:01.000Z ok false smoke/custom 1200ms',
    '2026-12-06T18:50:02.000Z ##[endgroup]',
    '2026-12-06T18:50:03.000Z ##[error]Process completed with exit code 1.',
  ].join('\n');
  assert.match(extractFailureLogExcerpt(customGroupLog), /ok false smoke\/custom 1200ms/);

  const formatted = formatFailingCheckRuns(runs, { prNum: 42, jobLogs: new Map([['777', 'SyntaxError: boom\n']]) });
  assert.match(formatted, /Tier-0 Fast Gate/);
  assert.match(formatted, /SyntaxError: boom/);

  // CLI verbs end-to-end check
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ss-v3-handoff-cli-'));
  try {
    const cfgPath = path.join(tmp, 'opencode.json');
    const cfgRes = spawnSync(process.execPath, [CLI_PATH, 'write-worker-config', 'primary', cfgPath], {
      encoding: 'utf8',
      env: { ...process.env, OPENCODE_MODEL: 'console-test/primary-model' },
    });
    assert.equal(cfgRes.status, 0, cfgRes.stderr);
    assert.equal(JSON.parse(fs.readFileSync(cfgPath, 'utf8')).model, 'console-test/primary-model');

    const judgeFile = path.join(tmp, 'judge.txt');
    fs.writeFileSync(judgeFile, 'engine stop: plugin "sytrus" exit null stop "fault" returnAddress "0x7ff01234"\n');
    const diagRes = spawnSync(process.execPath, [CLI_PATH, 'extract-judge-diag', judgeFile, '10', '500'], {
      encoding: 'utf8',
    });
    assert.equal(diagRes.status, 0, diagRes.stderr);
    assert.match(diagRes.stdout, /engine stop: plugin "sytrus"/);

    // extract-judge-diag MUST refuse symlinks (empty output) and bound reads to the last 512 KiB
    const judgeLink = path.join(tmp, 'judge-link.txt');
    fs.symlinkSync(judgeFile, judgeLink);
    const linkRes = spawnSync(process.execPath, [CLI_PATH, 'extract-judge-diag', judgeLink, '10', '500'], {
      encoding: 'utf8',
    });
    assert.equal(linkRes.status, 0, linkRes.stderr);
    assert.equal(linkRes.stdout, '');

    const bigJudge = path.join(tmp, 'big-judge.txt');
    const fillerLine = `${'noise '.repeat(16)}\n`;
    const filler = fillerLine.repeat(6500);
    assert.ok(Buffer.byteLength(filler, 'utf8') > 550000);
    fs.writeFileSync(
      bigJudge,
      `engine stop: plugin "early-should-be-skipped" exit null stop "old"\n${filler}engine stop: plugin "late-tail-must-survive" exit null stop "trap"\n`,
    );
    const bigRes = spawnSync(process.execPath, [CLI_PATH, 'extract-judge-diag', bigJudge, '15', '1000'], {
      encoding: 'utf8',
    });
    assert.equal(bigRes.status, 0, bigRes.stderr);
    assert.match(bigRes.stdout, /late-tail-must-survive/);
    assert.doesNotMatch(bigRes.stdout, /early-should-be-skipped/);

    // Explicit missing non-empty file paths MUST fail closed (non-zero exit) across CLI verbs
    const missingFile = path.join(tmp, 'does-not-exist.json');
    for (const args of [
      [CLI_PATH, 'check-clean-merge', missingFile],
      [CLI_PATH, 'handoff', '42', '2', 'primary', missingFile],
      [CLI_PATH, 'failure-sig', 'judge', missingFile],
    ]) {
      const failRes = spawnSync(process.execPath, args, { encoding: 'utf8' });
      assert.equal(failRes.status, 1, `expected fail-closed exit 1 for ${args.join(' ')}`);
    }

    const commentsFile = path.join(tmp, 'comments.json');
    const reviewsFile = path.join(tmp, 'reviews.json');
    fs.writeFileSync(
      commentsFile,
      JSON.stringify([
        {
          user: { login: WORKER_BOT_LOGIN, type: 'Bot' },
          created_at: '2026-12-18T00:00:00Z',
          body: '<!-- harness-v3:report {"event":"worker.failed","issue":42,"attempt":1,"stage":"judge"} -->\nWorker attempt #1 failed at stage=`judge`\nengine stop: plugin "sytrus"',
        },
      ]),
    );
    fs.writeFileSync(
      reviewsFile,
      JSON.stringify([
        {
          id: 50,
          state: 'CHANGES_REQUESTED',
          user: { login: REVIEW_BOT_LOGIN, type: 'Bot' },
          submitted_at: '2026-12-18T00:01:00Z',
          body: '### Blocking Findings\n- Fix review finding alpha',
        },
      ]),
    );
    // Canonical V2 arg order: handoff ISSUE ATTEMPT TIER commentsFile reviewsFile
    const handoffRes = spawnSync(
      process.execPath,
      [CLI_PATH, 'handoff', '42', '2', 'primary', commentsFile, reviewsFile],
      {
        encoding: 'utf8',
      },
    );
    assert.equal(handoffRes.status, 0, handoffRes.stderr);
    assert.match(handoffRes.stdout, /Structured Handoff — Issue #42/);
    assert.match(handoffRes.stdout, /engine stop: plugin "sytrus"/);
    assert.match(handoffRes.stdout, /Fix review finding alpha/);

    // format-pr-body.sh includes verbatim single-user worker VM untrusted-output caveat on exit 0
    const acceptLog = path.join(tmp, 'accept.log');
    fs.writeFileSync(acceptLog, 'accept_command: npm --prefix app test\n---\nall passed\n---\naccept_exit_code: 0\n');
    const prBodyRes = spawnSync('bash', [FORMAT_PR_BODY_SH, '42', 'main', acceptLog], { encoding: 'utf8' });
    assert.equal(prBodyRes.status, 0, prBodyRes.stderr);
    assert.match(prBodyRes.stdout, /<!-- runner-accept-verified -->/);
    assert.match(
      prBodyRes.stdout,
      /Best-effort fail-fast check recorded in the single-user worker VM after opencode exited \(not an isolated trust boundary/,
    );
    assert.match(prBodyRes.stdout, /stdout\/stderr below is \*\*untrusted output\*\*/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('worker-handoff & prepare-worker-branch.sh: fail-closed metadata gating and V3 merge-recovery predicates', () => {
  const HEAD_SHA = 'a'.repeat(40);
  const OTHER_SHA = 'b'.repeat(40);
  const makeDispatchComment = (reason, attempt = 1) => ({
    user: { login: BRIDGE_BOT_LOGIN, type: 'Bot' },
    body: `<!-- harness-v3:dispatch ${JSON.stringify({ target: 'worker', issue: 42, attempt, model_tier: 'primary', reason, idempotency_key: `worker:42:${attempt}` })} -->\nBridge V3 dispatch.`,
  });
  const conflictComment = makeDispatchComment('merge-conflict', 2);
  const changesReqReview = {
    id: 10,
    state: 'CHANGES_REQUESTED',
    commit_id: HEAD_SHA,
    user: { login: REVIEW_BOT_LOGIN, type: 'Bot' },
    body: '### Blocking Findings\n- Fix null check',
  };
  const approvedReview = {
    id: 11,
    state: 'APPROVED',
    commit_id: HEAD_SHA,
    user: { login: REVIEW_BOT_LOGIN, type: 'Bot' },
    body: 'Looks good',
  };
  const failingCheck = [{ id: 1, name: 'Tier-0 Fast Gate', status: 'completed', conclusion: 'failure' }];

  // Predicate unit tests (V3 harness-v3:dispatch contract; legacy project-bridge:run* ignored per L-103)
  assert.equal(parseBridgeWorkerDispatch(conflictComment.body)?.reason, 'merge-conflict');
  assert.equal(parseBridgeWorkerDispatch('<!-- project-bridge:run:merge-conflict -->'), null);
  assert.deepEqual(
    analyzeMergeConflictHistory([
      { user: { login: BRIDGE_BOT_LOGIN, type: 'Bot' }, body: '<!-- project-bridge:run:merge-conflict -->' },
    ]),
    { conflictRetries: 0, activeMergeConflict: false, mergeConflictCycle: false },
  );
  assert.deepEqual(analyzeMergeConflictHistory([conflictComment]), {
    conflictRetries: 1,
    activeMergeConflict: true,
    mergeConflictCycle: true,
  });
  assert.deepEqual(analyzeMergeConflictHistory([conflictComment, makeDispatchComment('worker-agent', 3)]), {
    conflictRetries: 1,
    activeMergeConflict: false,
    mergeConflictCycle: true,
  });
  assert.deepEqual(analyzeMergeConflictHistory([conflictComment, makeDispatchComment('operator-sendback', 3)]), {
    conflictRetries: 0,
    activeMergeConflict: false,
    mergeConflictCycle: false,
  });
  assert.deepEqual(analyzeMergeConflictHistory([conflictComment, makeDispatchComment('ci-failure', 3)]), {
    conflictRetries: 1,
    activeMergeConflict: false,
    mergeConflictCycle: false,
  });
  assert.deepEqual(analyzeMergeConflictHistory([conflictComment, makeDispatchComment('review-sendback', 3)]), {
    conflictRetries: 1,
    activeMergeConflict: false,
    mergeConflictCycle: false,
  });
  assert.equal(isCleanMergeEligible([conflictComment], [], []), true);
  assert.equal(isCleanMergeEligible([conflictComment, conflictComment], [], []), false);
  assert.equal(isCleanMergeEligible([conflictComment], [changesReqReview], []), false);
  assert.equal(isCleanMergeEligible([conflictComment], [], failingCheck), false);
  assert.equal(
    isCleanMergeEligible(
      [
        conflictComment,
        { user: { login: 'pycabbage', type: 'User' }, author_association: 'OWNER', body: 'Please fix' },
      ],
      [],
      [],
    ),
    false,
  );
  assert.deepEqual(inspectPrReviewVerdicts([approvedReview], HEAD_SHA), {
    hasApproved: true,
    hasPendingChangesRequested: false,
  });
  assert.equal(isUpToDateMergeConflictRecovery([conflictComment], [approvedReview], [], HEAD_SHA), true);
  assert.equal(isUpToDateMergeConflictRecovery([conflictComment], [approvedReview], [], OTHER_SHA), false);
  assert.equal(isUpToDateMergeConflictRecovery([conflictComment], [changesReqReview], [], HEAD_SHA), false);
  assert.equal(isCiRerunEligible([], [approvedReview], failingCheck), true);
  assert.equal(isCiRerunEligible([], [changesReqReview], failingCheck), false);
  assert.equal(shouldGenerateHandoff([], [changesReqReview]), true);

  // Shell integration tests for tools/harness/prepare-worker-branch.sh
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ss-v3-prep-branch-'));
  try {
    const bareDir = path.join(tmp, 'remote.git');
    const workDir = path.join(tmp, 'work');
    const binDir = path.join(tmp, 'bin');
    fs.mkdirSync(binDir, { recursive: true });
    runGit(null, ['init', '--bare', bareDir], { stdio: 'ignore' });
    runGit(null, ['clone', bareDir, workDir], { stdio: 'ignore' });
    const gitIn = (args) => runGit(workDir, args, { encoding: 'utf8' }).trim();
    gitIn(['config', 'user.name', 'Test']);
    gitIn(['config', 'user.email', 'test@example.com']);
    gitIn(['config', 'commit.gpgsign', 'false']);
    gitIn(['config', 'tag.gpgsign', 'false']);
    gitIn(['checkout', '-b', 'main']);
    fs.writeFileSync(path.join(workDir, 'base.txt'), 'base v1\n');
    gitIn(['add', 'base.txt']);
    gitIn(['commit', '-m', 'init main']);
    gitIn(['push', '-u', 'origin', 'main']);

    // Create worker branch agent/issue-42 with a clean non-conflicting change, then advance main
    gitIn(['checkout', '-b', 'agent/issue-42']);
    fs.writeFileSync(path.join(workDir, 'feature.txt'), 'feature v1\n');
    gitIn(['add', 'feature.txt']);
    gitIn(['commit', '-m', 'worker change']);
    const workerSha = gitIn(['rev-parse', 'HEAD']);
    gitIn(['push', '-u', 'origin', 'agent/issue-42']);

    gitIn(['checkout', 'main']);
    fs.writeFileSync(path.join(workDir, 'other.txt'), 'main advance\n');
    gitIn(['add', 'other.txt']);
    gitIn(['commit', '-m', 'advance main']);
    gitIn(['push', 'origin', 'main']);

    const runScenario = (name, ghBehavior) => {
      const scTmp = path.join(tmp, `rt-${name}`);
      fs.mkdirSync(scTmp, { recursive: true });
      const ghOut = path.join(scTmp, 'gh.out');
      fs.writeFileSync(ghOut, '');
      const cfgPath = path.join(scTmp, 'gh-cfg.json');
      fs.writeFileSync(cfgPath, JSON.stringify(ghBehavior));
      const ghBin = path.join(binDir, 'gh');
      fs.writeFileSync(
        ghBin,
        `#!/usr/bin/env node
const fs = require('node:fs');
const cfg = JSON.parse(fs.readFileSync(${JSON.stringify(cfgPath)}, 'utf8'));
const args = process.argv.slice(2);
if (args[0] === 'auth' && args[1] === 'git-credential') process.exit(0);
if (args[0] === 'pr' && args[1] === 'list') {
  if (cfg.failPrList) { process.stderr.write('HTTP 502\\n'); process.exit(1); }
  process.stdout.write(cfg.prListOut || '');
  process.exit(0);
}
if (args[0] === 'api') {
  const ep = args[args.length - 1];
  if (ep.includes('/issues/42/comments')) {
    if (cfg.failComments) { process.stderr.write('HTTP 502\\n'); process.exit(1); }
    process.stdout.write(JSON.stringify(cfg.comments || []) + '\\n');
    process.exit(0);
  }
  if (ep.includes('/pulls/901/reviews')) {
    if (cfg.failReviews) { process.stderr.write('HTTP 502\\n'); process.exit(1); }
    process.stdout.write(JSON.stringify(cfg.reviews || []) + '\\n');
    process.exit(0);
  }
  if (ep.includes('/check-runs')) {
    if (cfg.failChecks) { process.stderr.write('HTTP 502\\n'); process.exit(1); }
    process.stdout.write(JSON.stringify({ check_runs: cfg.checkRuns || [] }) + '\\n');
    process.exit(0);
  }
}
process.exit(0);
`,
        { mode: 0o755 },
      );
      fs.rmSync(path.join(workDir, '.handoff.md'), { force: true });
      const res = spawnSync('bash', [PREPARE_BRANCH_SH, '42', 'main', 'primary', '0'], {
        cwd: workDir,
        encoding: 'utf8',
        env: {
          ...GIT_ENV,
          PATH: `${binDir}:${process.env.PATH}`,
          GH_REPO: 'signature-studio/signature-studio',
          RUNNER_TEMP: scTmp,
          GITHUB_OUTPUT: ghOut,
        },
      });
      assert.equal(res.status, 0, `${name} failed: ${res.stderr}`);
      const outMap = Object.fromEntries(
        fs
          .readFileSync(ghOut, 'utf8')
          .trim()
          .split('\n')
          .filter(Boolean)
          .map((l) => l.split('=')),
      );
      const handoff = fs.existsSync(path.join(workDir, '.handoff.md'))
        ? fs.readFileSync(path.join(workDir, '.handoff.md'), 'utf8')
        : null;
      return { outMap, handoff, stderr: res.stderr };
    };

    // Case 1: Transient GitHub reviews API error fails closed (clean_merge=false, allow_unchanged_pr_diff=false)
    const apiErr = runScenario('api-err', {
      prListOut: `901\t${workerSha}\n`,
      comments: [conflictComment],
      failReviews: true,
    });
    assert.equal(apiErr.outMap.clean_merge, 'false');
    assert.equal(apiErr.outMap.allow_unchanged_pr_diff, 'false');
    assert.match(apiErr.stderr, /failed to fetch reviews/);

    // Case 2: Pending CHANGES_REQUESTED review during clean merge forces clean_merge=false and writes .handoff.md
    const pendingReview = runScenario('pending-review', {
      prListOut: `901\t${workerSha}\n`,
      comments: [conflictComment],
      reviews: [{ ...changesReqReview, commit_id: workerSha }],
      checkRuns: [],
    });
    assert.equal(pendingReview.outMap.clean_merge, 'false');
    assert.ok(pendingReview.handoff, 'expected .handoff.md carrying pending review feedback');
    assert.match(pendingReview.handoff, /Fix null check/);

    // Case 3: Genuine clean merge-conflict recovery with no pending feedback/checks sets clean_merge=true
    const cleanOk = runScenario('clean-ok', {
      prListOut: `901\t${workerSha}\n`,
      comments: [conflictComment],
      reviews: [],
      checkRuns: [],
    });
    assert.equal(cleanOk.outMap.clean_merge, 'true');
    assert.equal(cleanOk.outMap.allow_unchanged_pr_diff, 'false');
    assert.equal(cleanOk.handoff, null);

    // Case 4: Already up-to-date branch + APPROVED on HEAD sets allow_unchanged_pr_diff=true and clean_merge=false
    gitIn(['push', 'origin', 'agent/issue-42']);
    const upToDateSha = gitIn(['rev-parse', 'origin/agent/issue-42']);
    const upToDate = runScenario('up-to-date', {
      prListOut: `901\t${upToDateSha}\n`,
      comments: [conflictComment],
      reviews: [{ ...approvedReview, commit_id: upToDateSha }],
      checkRuns: [],
    });
    assert.equal(upToDate.outMap.clean_merge, 'false');
    assert.equal(upToDate.outMap.allow_unchanged_pr_diff, 'true');
    assert.ok(upToDate.handoff);
    assert.match(upToDate.handoff, /merge_group/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('worker-handoff: active harness-v3:codeql-blocked comment triggers handoff, blocks clean-merge/ci-rerun shortcuts, and clears after newer worker.pr_opened', () => {
  const sha = '9'.repeat(40);
  const prOpenedComment = {
    user: { login: WORKER_BOT_LOGIN, type: 'Bot' },
    created_at: '2026-12-19T15:00:00Z',
    body: '<!-- harness-v3:report {"event":"worker.pr_opened","issue":2174,"attempt":1,"pr":2559} -->\nOpened PR #2559.',
  };
  const codeQlComment = {
    user: { login: WORKER_BOT_LOGIN, type: 'Bot' },
    created_at: '2026-12-19T15:48:30Z',
    body: [
      `<!-- harness-v3:codeql-blocked pr=#2559 sha=${sha} -->`,
      'PR #2559 (`agent/issue-2174`) is `BLOCKED` by GitHub CodeQL ruleset.',
      '',
      'Blocking CodeQL alerts:',
      '- `tools/e2e/scenarios/file/export-mp3.mjs:50` — **Improper code sanitization** (`js/bad-code-sanitization`, alert #280)',
    ].join('\n'),
  };
  const comments = [prOpenedComment, codeQlComment];

  const active = extractActiveCodeQlBlocked(comments);
  assert.ok(active);
  assert.equal(active.prNumber, 2559);
  assert.equal(active.headSha, sha);
  assert.equal(shouldGenerateHandoff(comments, []), true);
  assert.equal(isCleanMergeEligible(comments, [], []), false);
  assert.equal(isUpToDateMergeConflictRecovery(comments, [], [], sha), false);
  assert.equal(
    isCiRerunEligible(comments, [], [{ name: 'Tier-1 E2E (smoke-dpr1)', status: 'completed', conclusion: 'failure' }]),
    false,
  );

  const md = buildHandoffMarkdown({ issueNumber: 2174, attempt: 2, tier: 'primary', reason: 'ci-failure', comments });
  assert.match(md, /## Failure Summary from Previous Attempt\nPR #2559/);
  assert.match(md, /js\/bad-code-sanitization/);
  assert.match(md, /### CodeQL Ruleset Block on PR #2559/);

  // Newer worker.pr_opened clears the prior CodeQL block, and headSha scoping ignores stale-SHA markers
  const newSha = 'a'.repeat(40);
  const afterFix = [
    ...comments,
    {
      user: { login: WORKER_BOT_LOGIN, type: 'Bot' },
      created_at: '2026-12-19T17:22:00Z',
      body: '<!-- harness-v3:report {"event":"worker.pr_opened","issue":2174,"attempt":2,"pr":2559} -->\nUpdated PR #2559.',
    },
  ];
  assert.equal(extractActiveCodeQlBlocked(afterFix), null);
  assert.equal(extractActiveCodeQlBlocked(comments, newSha), null);

  // CodeQL alert text is sanitized before entering .handoff.md (redacts secrets/tokens; built at runtime to avoid literal token)
  const fakePat = `${'ghp'}_${'A'.repeat(36)}`;
  const dirtyCodeQl = [
    {
      user: { login: WORKER_BOT_LOGIN, type: 'Bot' },
      created_at: '2026-12-19T17:30:00Z',
      body: `<!-- harness-v3:codeql-blocked pr=#2559 sha=${newSha} -->\nAlert echo: ${fakePat}`,
    },
  ];
  const sanitized = extractActiveCodeQlBlocked(dirtyCodeQl, newSha);
  assert.ok(sanitized);
  assert.equal(sanitized.excerpt.includes(fakePat), false);
  assert.match(sanitized.excerpt, /\[REDACTED_TOKEN\]/);
});
