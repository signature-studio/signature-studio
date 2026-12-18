import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { BRIDGE_BOT_LOGIN, DEPENDABOT_LOGIN, REVIEW_BOT_LOGIN, WORKER_BOT_LOGIN } from '../tools/harness/constants.mjs';
import { isWorkerAgentPull } from '../tools/select-targets.mjs';
import { isWorkerBotPullAuthor, resolveBaseBranch } from '../tools/harness/resolve-base-branch.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, '..');
const REPO = 'signature-studio/signature-studio';
const WORKER_USER = { login: WORKER_BOT_LOGIN, type: 'Bot' };
const WORKER_SHORT = WORKER_BOT_LOGIN.replace(/\[bot\]$/, '');

test('H-07 select-targets: isWorkerAgentPull and CLI enforce verified worker bot author + same-repo head/base', () => {
  const mkPr = (overrides = {}) => ({
    number: 1700,
    state: 'open',
    draft: false,
    user: WORKER_USER,
    head: { ref: 'agent/issue-1604', repo: { full_name: REPO } },
    base: { ref: 'main', repo: { full_name: REPO } },
    ...overrides,
  });

  assert.equal(isWorkerAgentPull(mkPr(), REPO, 1604), true);
  assert.equal(isWorkerAgentPull(mkPr({ draft: true }), REPO, 1604), true);
  assert.equal(isWorkerAgentPull(mkPr(), REPO.toUpperCase(), 1604), true);

  for (const [label, pr] of [
    ['human-operator', mkPr({ user: { login: 'pycabbage', type: 'User' } })],
    ['worker-login-wrong-type', mkPr({ user: { login: WORKER_BOT_LOGIN, type: 'User' } })],
    ['worker-short-rest-login', mkPr({ user: { login: WORKER_SHORT, type: 'Bot' } })],
    ['bridge-bot', mkPr({ user: { login: BRIDGE_BOT_LOGIN, type: 'Bot' } })],
    ['review-bot', mkPr({ user: { login: REVIEW_BOT_LOGIN, type: 'Bot' } })],
    ['dependabot', mkPr({ user: { login: DEPENDABOT_LOGIN, type: 'Bot' } })],
    ['missing-user', mkPr({ user: undefined })],
    ['null-user', mkPr({ user: null })],
    ['closed-pr', mkPr({ state: 'closed' })],
    ['wrong-issue-ref', mkPr({ head: { ref: 'agent/issue-9999', repo: { full_name: REPO } } })],
    ['fork-head-repo', mkPr({ head: { ref: 'agent/issue-1604', repo: { full_name: 'attacker/signature-studio' } } })],
    ['mismatched-base-repo', mkPr({ base: { ref: 'main', repo: { full_name: 'attacker/signature-studio' } } })],
    ['missing-base-repo', mkPr({ base: { ref: 'main' } })],
  ]) {
    assert.equal(isWorkerAgentPull(pr, REPO, 1604), false, `isWorkerAgentPull must reject ${label}`);
  }

  // End-to-end CLI verification with mocked `gh`
  const tmp = fs.mkdtempSync(path.join(repoRoot, '.tmp-worker-pr-auth-select-'));
  try {
    const binDir = path.join(tmp, 'bin');
    fs.mkdirSync(binDir, { recursive: true });
    const mockGh = path.join(binDir, 'gh');
    const eventPath = path.join(tmp, 'event.json');
    const v3Dispatch =
      '<!-- harness-v3:dispatch {"target":"worker","issue":1604,"attempt":1,"model_tier":"primary","reason":"opened","idempotency_key":"worker:1604:1"} -->';
    fs.writeFileSync(
      eventPath,
      JSON.stringify({
        issue: { number: 1604 },
        comment: {
          id: 500,
          created_at: '2026-12-15T10:00:00Z',
          user: { login: BRIDGE_BOT_LOGIN, type: 'Bot' },
          body: v3Dispatch,
        },
      }),
    );
    fs.writeFileSync(
      mockGh,
      `#!/usr/bin/env bash
set -eu
case "$*" in
  *"/issues/1604 "*) printf '{"number":1604,"state":"open","pull_request":null,"type":{"name":"Task"},"user":{"login":"pycabbage","type":"User"},"labels":[]}\\n' ;;
  *"dependencies/blocked_by"*) printf '[]\\n' ;;
  *"/sub_issues"*) printf '[]\\n' ;;
  *"/issues/1604/comments"*) printf '[[{"id":500,"user":{"login":"${BRIDGE_BOT_LOGIN}","type":"Bot"},"body":%s}]]\\n' '${JSON.stringify(v3Dispatch)}' ;;
  *"/pulls?state=open"*) printf '%s\\n' "$MOCK_PULLS_JSON" ;;
  *) printf '[]\\n' ;;
esac
`,
      { mode: 0o755 },
    );

    const runSelect = (pulls) =>
      spawnSync(process.execPath, [path.join(repoRoot, 'tools/select-targets.mjs'), 'select'], {
        encoding: 'utf8',
        env: {
          PATH: `${binDir}:${process.env.PATH}`,
          GH_REPO: REPO,
          GITHUB_EVENT_NAME: 'issue_comment',
          GITHUB_EVENT_PATH: eventPath,
          MOCK_PULLS_JSON: JSON.stringify(pulls),
        },
      });

    // Spoofed human PR on agent/issue-1604 must NOT block worker selection
    const spoofRes = runSelect([mkPr({ user: { login: 'pycabbage', type: 'User' } })]);
    assert.equal(spoofRes.status, 0, spoofRes.stderr);
    assert.deepEqual(JSON.parse(spoofRes.stdout).targets, [1604]);

    // Spoofed missing-user PR must NOT block worker selection
    const missingUserRes = runSelect([mkPr({ user: undefined })]);
    assert.equal(missingUserRes.status, 0, missingUserRes.stderr);
    assert.deepEqual(JSON.parse(missingUserRes.stdout).targets, [1604]);

    // Genuine worker bot PR on agent/issue-1604 MUST block duplicate plain run selection
    const genuineRes = runSelect([mkPr()]);
    assert.equal(genuineRes.status, 0, genuineRes.stderr);
    assert.deepEqual(JSON.parse(genuineRes.stdout).targets, []);

    // Operator reset (e.g. after cr_pingpong halt) with open worker PR MUST allow resuming agent/issue-1604
    const resetDispatch =
      '<!-- harness-v3:dispatch {"target":"worker","issue":1604,"attempt":1,"model_tier":"primary","reason":"operator-reset","idempotency_key":"worker:1604:2"} -->';
    const resetEventPath = path.join(tmp, 'event-reset.json');
    fs.writeFileSync(
      resetEventPath,
      JSON.stringify({
        issue: { number: 1604 },
        comment: {
          id: 501,
          created_at: '2026-12-15T10:05:00Z',
          user: { login: BRIDGE_BOT_LOGIN, type: 'Bot' },
          body: resetDispatch,
        },
      }),
    );
    const resetRes = spawnSync(process.execPath, [path.join(repoRoot, 'tools/select-targets.mjs'), 'select'], {
      encoding: 'utf8',
      env: {
        PATH: `${binDir}:${process.env.PATH}`,
        GH_REPO: REPO,
        GITHUB_EVENT_NAME: 'issue_comment',
        GITHUB_EVENT_PATH: resetEventPath,
        MOCK_PULLS_JSON: JSON.stringify([mkPr()]),
      },
    });
    assert.equal(resetRes.status, 0, resetRes.stderr);
    assert.deepEqual(JSON.parse(resetRes.stdout).targets, [1604]);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('H-07 resolve-base-branch: stacks on parent agent/issue-<P> ONLY when authored by verified worker bot', () => {
  const mkParentPr = (overrides = {}) => ({
    number: 1700,
    state: 'open',
    draft: false,
    user: WORKER_USER,
    head: { ref: 'agent/issue-1599', repo: { full_name: REPO } },
    base: { ref: 'main', repo: { full_name: REPO } },
    ...overrides,
  });

  assert.equal(isWorkerBotPullAuthor(mkParentPr()), true);
  const stacked = resolveBaseBranch({
    issueNumber: 1604,
    repo: REPO,
    blockers: [{ number: 1599, state: 'open' }],
    openPrs: [mkParentPr()],
  });
  assert.equal(stacked.baseBranch, 'agent/issue-1599');
  assert.equal(stacked.parentPr, 1700);

  for (const [label, user] of [
    ['human-operator', { login: 'pycabbage', type: 'User' }],
    ['worker-login-wrong-type', { login: WORKER_BOT_LOGIN, type: 'User' }],
    ['worker-short-rest-login', { login: WORKER_SHORT, type: 'Bot' }],
    ['bridge-bot', { login: BRIDGE_BOT_LOGIN, type: 'Bot' }],
    ['review-bot', { login: REVIEW_BOT_LOGIN, type: 'Bot' }],
    ['dependabot', { login: DEPENDABOT_LOGIN, type: 'Bot' }],
    ['missing-user', undefined],
    ['null-user', null],
  ]) {
    const spoofPr = mkParentPr({ user });
    assert.equal(isWorkerBotPullAuthor(spoofPr), false, `isWorkerBotPullAuthor must reject ${label}`);
    const res = resolveBaseBranch({
      issueNumber: 1604,
      repo: REPO,
      blockers: [{ number: 1599, state: 'open' }],
      openPrs: [spoofPr],
    });
    assert.equal(res.baseBranch, 'main', `resolveBaseBranch must ignore spoofed parent PR (${label})`);
    assert.equal(res.parentPr, null, `resolveBaseBranch parentPr must be null for spoofed PR (${label})`);
  }

  // End-to-end CLI verification with mocked `gh`
  const tmp = fs.mkdtempSync(path.join(repoRoot, '.tmp-worker-pr-auth-rbb-'));
  try {
    const binDir = path.join(tmp, 'bin');
    fs.mkdirSync(binDir, { recursive: true });
    const mockGh = path.join(binDir, 'gh');
    fs.writeFileSync(
      mockGh,
      `#!/usr/bin/env bash
set -eu
case "$*" in
  *dependencies/blocked_by*) printf '[[{"number":1599,"state":"open"}]]\\n' ;;
  *pulls\\?state=open*) printf '[%s]\\n' "$MOCK_PULLS_JSON" ;;
  *) printf '[]\\n' ;;
esac
`,
      { mode: 0o755 },
    );

    const runCli = (pulls) =>
      spawnSync(process.execPath, [path.join(repoRoot, 'tools/harness/resolve-base-branch.mjs'), '1604', '--json'], {
        encoding: 'utf8',
        env: {
          PATH: `${binDir}:${process.env.PATH}`,
          GH_REPO: REPO,
          MOCK_PULLS_JSON: JSON.stringify(pulls),
        },
      });

    const spoofCli = runCli([mkParentPr({ user: { login: 'pycabbage', type: 'User' } })]);
    assert.equal(spoofCli.status, 0, spoofCli.stderr);
    assert.equal(JSON.parse(spoofCli.stdout).baseBranch, 'main');

    const missingUserCli = runCli([mkParentPr({ user: undefined })]);
    assert.equal(missingUserCli.status, 0, missingUserCli.stderr);
    assert.equal(JSON.parse(missingUserCli.stdout).baseBranch, 'main');

    const workerCli = runCli([mkParentPr()]);
    assert.equal(workerCli.status, 0, workerCli.stderr);
    assert.equal(JSON.parse(workerCli.stdout).baseBranch, 'agent/issue-1599');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
