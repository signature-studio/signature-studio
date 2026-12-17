// spec/harness/dependabot-pr.test.mjs
// Behavioral tests for tools/harness/dependabot-pr.mjs (L-110 / L-128 fail-closed Dependabot & PR-review triggers).
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { isDependabotAllowedFiles, isDependabotPr } from '../../tools/harness/auto-merge-gate.mjs';
import { BRIDGE_BOT_LOGIN, DEPENDABOT_LOGIN, WORKER_BOT_LOGIN } from '../../tools/harness/constants.mjs';
import {
  DEPENDABOT_RUN_RE,
  extractDependabotEventTrigger,
  extractPrReviewEventTrigger,
  parseDependabotTriggerComment,
  parsePrReviewTriggerComment,
  validateDependabotPrPayload,
  validatePrReviewCommentPayload,
} from '../../tools/harness/dependabot-pr.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, '..', '..');
const DEPENDABOT_PR_CLI = path.join(REPO_ROOT, 'tools', 'harness', 'dependabot-pr.mjs');

const REPO = 'signature-studio/signature-studio';
const HEAD_SHA = 'abcdef0123456789abcdef0123456789abcdef01';
const OTHER_SHA = '1'.repeat(40);

function makeDepPr(overrides = {}) {
  return {
    number: 1584,
    state: 'open',
    draft: false,
    changed_files: 2,
    user: { login: DEPENDABOT_LOGIN, type: 'Bot' },
    head: {
      ref: 'dependabot/npm_and_yarn/app/vite-6.0.0',
      sha: HEAD_SHA,
      repo: { full_name: REPO },
    },
    base: { ref: 'main', repo: { full_name: REPO } },
    labels: [],
    ...overrides,
  };
}

function makeWorkerPr(overrides = {}) {
  return {
    number: 1601,
    state: 'open',
    draft: false,
    user: { login: WORKER_BOT_LOGIN, type: 'Bot' },
    head: { ref: 'agent/issue-420', sha: HEAD_SHA, repo: { full_name: REPO } },
    base: { ref: 'main', repo: { full_name: REPO } },
    ...overrides,
  };
}

test('dependabot-pr: enforces Dependabot identity, path allowlist, and signed bridge marker parsing', () => {
  const depPr = makeDepPr();
  assert.equal(isDependabotPr(depPr), true);
  assert.equal(isDependabotPr({ ...depPr, head: { ...depPr.head, repo: { full_name: 'fork/repo' } } }), false);
  assert.equal(isDependabotPr({ ...depPr, head: { ...depPr.head, ref: 'feat/bump' } }), false);
  assert.equal(isDependabotPr({ ...depPr, base: { ...depPr.base, ref: 'dev' } }), false);
  assert.equal(isDependabotPr({ ...depPr, user: { login: 'pycabbage' } }), false);

  assert.equal(
    isDependabotAllowedFiles([
      'app/package.json',
      'app/package-lock.json',
      'lift/Cargo.toml',
      'lift/Cargo.lock',
      'lift/crates/ss-interp/Cargo.toml',
      'lift/crates/ss-interp/Cargo.lock',
    ]),
    true,
  );
  for (const badFiles of [
    [],
    ['lift/../Cargo.toml'],
    ['.github/workflows/pr-review.yml'],
    ['.github/actions/setup-r2/action.yml'],
    ['tools/harness/mint-app-token.sh'],
    ['ci/artifacts.lock'],
    ['app/src/main.ts'],
    [{ filename: 'app/package.json', status: 'removed' }],
    [{ filename: 'app/package.json', previous_filename: 'app/src/main.ts', status: 'renamed' }],
  ]) {
    assert.equal(isDependabotAllowedFiles(badFiles), false, `expected rejected files: ${JSON.stringify(badFiles)}`);
  }

  assert.match(`<!-- project-bridge:dependabot:run ${HEAD_SHA} -->`, DEPENDABOT_RUN_RE);
  assert.deepEqual(
    parseDependabotTriggerComment({
      user: { login: BRIDGE_BOT_LOGIN },
      body: `  <!-- project-bridge:dependabot:run ${HEAD_SHA.toUpperCase()} -->\n`,
    }),
    { ok: true, mode: 'run', headSha: HEAD_SHA },
  );
  assert.deepEqual(
    parseDependabotTriggerComment({
      user: { login: BRIDGE_BOT_LOGIN },
      body: `<!-- project-bridge:dependabot:recheck ${HEAD_SHA} source=dequeued -->`,
    }),
    { ok: true, mode: 'recheck', headSha: HEAD_SHA },
  );
  assert.equal(
    parseDependabotTriggerComment({
      user: { login: 'pycabbage' },
      body: `<!-- project-bridge:dependabot:run ${HEAD_SHA} -->`,
    }).ok,
    false,
  );
});

test('dependabot-pr: extractDependabotEventTrigger and validateDependabotPrPayload fail closed', () => {
  const okEv = extractDependabotEventTrigger('issue_comment', {
    action: 'created',
    issue: { number: 1584, pull_request: { url: 'https://api.github.com/repos/o/r/pulls/1584' } },
    comment: { user: { login: BRIDGE_BOT_LOGIN }, body: `<!-- project-bridge:dependabot:recheck ${HEAD_SHA} -->` },
  });
  assert.deepEqual(okEv, { ok: true, mode: 'recheck', prNumber: 1584, expectedSha: HEAD_SHA });

  assert.equal(
    extractDependabotEventTrigger('pull_request', { action: 'opened', pull_request: makeDepPr() }).ok,
    false,
  );
  assert.equal(
    extractDependabotEventTrigger('issue_comment', {
      action: 'edited',
      issue: { number: 1584, pull_request: {} },
      comment: { user: { login: BRIDGE_BOT_LOGIN }, body: `<!-- project-bridge:dependabot:run ${HEAD_SHA} -->` },
    }).ok,
    false,
  );
  assert.equal(
    extractDependabotEventTrigger('issue_comment', {
      action: 'created',
      issue: { number: 1584 },
      comment: { user: { login: BRIDGE_BOT_LOGIN }, body: `<!-- project-bridge:dependabot:run ${HEAD_SHA} -->` },
    }).ok,
    false,
  );

  const okPayload = validateDependabotPrPayload({
    pr: makeDepPr({ changed_files: 2 }),
    files: ['app/package.json', 'app/package-lock.json'],
    repo: REPO,
    expectedSha: HEAD_SHA,
    mode: 'run',
    prAfter: { head: { sha: HEAD_SHA } },
  });
  assert.deepEqual(okPayload, {
    ok: true,
    mode: 'run',
    prNumber: 1584,
    headSha: HEAD_SHA,
    baseRef: 'main',
    engineChanged: false,
    appOrHarnessChanged: true,
    allowedFiles: true,
  });

  // Fail closed on head SHA race, changed_files mismatch, and out-of-allowlist files
  assert.equal(
    validateDependabotPrPayload({
      pr: makeDepPr(),
      files: ['app/package.json', 'app/package-lock.json'],
      repo: REPO,
      expectedSha: HEAD_SHA,
      prAfter: { head: { sha: OTHER_SHA } },
    }).ok,
    false,
  );
  assert.equal(
    validateDependabotPrPayload({
      pr: makeDepPr({ changed_files: 3 }),
      files: ['app/package.json', 'app/package-lock.json'],
      repo: REPO,
      expectedSha: HEAD_SHA,
    }).ok,
    false,
  );
  assert.equal(
    validateDependabotPrPayload({
      pr: makeDepPr({ changed_files: 1 }),
      files: ['.github/workflows/pr-review.yml'],
      repo: REPO,
      expectedSha: HEAD_SHA,
    }).ok,
    false,
  );
});

test('dependabot-pr: parses and validates linked-issue auto-merge:recheck and pr-review:rerun triggers', () => {
  const recheckComment = {
    user: { login: BRIDGE_BOT_LOGIN, type: 'Bot' },
    body: `<!-- project-bridge:auto-merge:recheck pr=#1601 sha=${HEAD_SHA} source=dequeued -->`,
  };
  assert.deepEqual(parsePrReviewTriggerComment(recheckComment), {
    ok: true,
    kind: 'auto-merge-recheck',
    mode: 'recheck',
    prNumber: 1601,
    headSha: HEAD_SHA,
  });
  assert.equal(
    parsePrReviewTriggerComment({ ...recheckComment, user: { login: BRIDGE_BOT_LOGIN, type: 'User' } }).ok,
    false,
  );

  const recheckEv = extractPrReviewEventTrigger('issue_comment', {
    action: 'created',
    issue: { number: 420 },
    comment: recheckComment,
  });
  assert.deepEqual(recheckEv, {
    ok: true,
    kind: 'auto-merge-recheck',
    mode: 'recheck',
    issueNumber: 420,
    prNumber: 1601,
    expectedSha: HEAD_SHA,
  });

  // Reject when PR number equals linked issue number or when comment is on PR instead of linked issue
  assert.equal(
    extractPrReviewEventTrigger('issue_comment', {
      action: 'created',
      issue: { number: 1601 },
      comment: recheckComment,
    }).ok,
    false,
  );
  assert.equal(
    extractPrReviewEventTrigger('issue_comment', {
      action: 'created',
      issue: { number: 420, pull_request: {} },
      comment: recheckComment,
    }).ok,
    false,
  );

  const validRecheck = validatePrReviewCommentPayload({
    pr: makeWorkerPr(),
    repo: REPO,
    expectedSha: HEAD_SHA,
    expectedIssueNumber: 420,
    expectedPrNumber: 1601,
    mode: 'recheck',
    kind: 'auto-merge-recheck',
  });
  assert.equal(validRecheck.ok, true);
  assert.equal(validRecheck.prNumber, 1601);

  // Stacked base ref allowed for pr-review-rerun but rejected for auto-merge-recheck
  const stackedPr = makeWorkerPr({ base: { ref: 'agent/issue-419', repo: { full_name: REPO } } });
  assert.equal(
    validatePrReviewCommentPayload({
      pr: stackedPr,
      repo: REPO,
      expectedSha: HEAD_SHA,
      expectedIssueNumber: 420,
      expectedPrNumber: 1601,
      mode: 'run',
      kind: 'pr-review-rerun',
    }).ok,
    true,
  );
  assert.equal(
    validatePrReviewCommentPayload({
      pr: stackedPr,
      repo: REPO,
      expectedSha: HEAD_SHA,
      expectedIssueNumber: 420,
      expectedPrNumber: 1601,
      mode: 'recheck',
      kind: 'auto-merge-recheck',
    }).ok,
    false,
  );

  // CLI rejects incompatible --pr/--head-sha + --pr-review combination fail-closed (exit 2)
  const badFlags = spawnSync(
    process.execPath,
    [DEPENDABOT_PR_CLI, 'resolve', '--pr', '1601', '--head-sha', HEAD_SHA, '--pr-review'],
    { encoding: 'utf8', env: { ...process.env, GH_REPO: REPO } },
  );
  assert.equal(badFlags.status, 2);
  assert.match(badFlags.stderr, /--pr-review/);
});
