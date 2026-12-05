import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  app,
  BRIDGE_CONFIG,
  handleScheduled,
  inspectCommitChecksForRecheck,
  inspectIssueComments,
  inspectNeedsOwner,
  inspectRunSignal,
  isIssueUnblocked,
  isKillSwitchEnabled,
  isLeafTask,
  isTrustedIssueAuthor,
  matchRules,
  parseAgentIssueNumber,
  pemToPkcs8,
  RULES,
  signAppJwt,
  sweepUnblocked,
  verifySignature,
} from '../pm-work/project-bridge/src/index.ts';
import { BRIDGE_BOT_LOGIN } from '../tools/harness-v2/constants.mjs';
import {
  BRIDGE_CI_FAILURE_RE,
  BRIDGE_LLM_SENDBACK_MARKER,
  BRIDGE_MERGE_CONFLICT_MARKER,
  BRIDGE_RETRY_MARKER,
  BRIDGE_RUN_MARKER,
  BRIDGE_SENDBACK_MARKER,
  BRIDGE_UNBLOCKED_RETRY_MARKER,
  candidates,
  isTriggerSuperseded,
  isTrustedIssueUser,
  parseTriggerComment,
  reason,
} from '../tools/select-targets.mjs';
import {
  DECOMPOSE_REQUEST_MARKER,
  LLM_REVIEW_CHANGES_REQUESTED_MARKER,
  PRIMARY_REVIEW_FAILURE_THRESHOLD,
  UNBLOCKED_RETRY_MARKER,
  countFailedAttempts,
  extractReviewFeedback,
  routeTask,
} from '../tools/harness-v2/model-router.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, '..');
const bridgeDir = path.join(repo, 'pm-work', 'project-bridge');

function signBody(secret, body) {
  return `sha256=${crypto.createHmac('sha256', secret).update(body).digest('hex')}`;
}

test('project-bridge structure: single source file, zero comments, top-level RULES array, persisted logs & traces', () => {
  const srcFiles = fs.readdirSync(path.join(bridgeDir, 'src'));
  assert.deepEqual(srcFiles, ['index.ts']);

  const src = fs.readFileSync(path.join(bridgeDir, 'src', 'index.ts'), 'utf8');
  const withoutUrls = src.replace(/https?:\/\/[^\s'"]+/g, '');
  assert.doesNotMatch(withoutUrls, /\/\/|\/\*|\*\//, 'src/index.ts must contain zero comments');
  assert.doesNotMatch(src, /\/collaborators\//, 'L-111: src/index.ts must not call Administration-gated /collaborators/ endpoints');
  assert.doesNotMatch(src, /KILL_SWITCH_KV\??\.(put|delete)\b/, 'KILL_SWITCH_KV must be strictly read-only in Worker code');
  assert.doesNotMatch(src, /["']\/sweep["']/, 'POST /sweep manual ignition endpoint must not exist');
  assert.deepEqual(BRIDGE_CONFIG.trustedOperatorLogins, ['pycabbage']);
  assert.deepEqual([BRIDGE_CONFIG.maxConcurrentWorkers, BRIDGE_CONFIG.maxCiFailureRetries, BRIDGE_CONFIG.maxUnmergedPrRequeues, BRIDGE_CONFIG.maxUnfinishedStarts, BRIDGE_CONFIG.breakerMarker, BRIDGE_CONFIG.maxLaunchesPerSweep, BRIDGE_CONFIG.prReviewRerunCooldownMs], [undefined, undefined, undefined, undefined, undefined, 20, 120_000]);
  assert.ok(src.indexOf('export const RULES') < src.indexOf('export const app'), 'RULES must be declared at top of file');
  assert.equal(RULES.length, 17);

  const wranglerRaw = fs.readFileSync(path.join(bridgeDir, 'wrangler.jsonc'), 'utf8');
  const wranglerWithoutCron = wranglerRaw.replace(/"\*\/2 \* \* \* \*"/g, '""');
  assert.doesNotMatch(wranglerWithoutCron, /\/\/|\/\*|\*\//, 'wrangler.jsonc must contain zero comments');
  assert.doesNotMatch(wranglerRaw, /(?:^|[^0-9A-Za-z])[0-9a-fA-F]{32}(?:$|[^0-9A-Za-z])/, 'wrangler.jsonc must not embed 32-hex Cloudflare IDs');
  const wrangler = JSON.parse(wranglerRaw.replace(/,(\s*[}\]])/g, '$1'));
  assert.equal(wrangler.name, 'signature-studio-project-bridge');
  assert.equal(wrangler.main, 'src/index.ts');
  assert.equal(wrangler.account_id, undefined, 'must not hardcode Cloudflare account_id');
  assert.deepEqual(wrangler.kv_namespaces, [{ binding: 'KILL_SWITCH_KV' }]);
  assert.deepEqual(wrangler.triggers, { crons: ['*/2 * * * *'] });
  assert.equal(wrangler.observability.enabled, true);
  assert.equal(wrangler.observability.logs.enabled, true);
  assert.equal(wrangler.observability.logs.invocation_logs, true);
  assert.equal(wrangler.observability.logs.persist, true);
  assert.equal(wrangler.observability.traces.enabled, true);
  assert.equal(wrangler.observability.traces.persist, true);
});

test('project-bridge crypto: verifies HMAC-SHA256 webhook signatures and signs RS256 JWT for PKCS#1 & PKCS#8 PEMs', async () => {
  const secret = 'test-webhook-secret-value';
  const payload = JSON.stringify({ action: 'edited' });
  const goodSig = signBody(secret, payload);
  assert.equal(await verifySignature(secret, payload, goodSig), true);
  assert.equal(await verifySignature(secret, payload, 'sha256=' + '0'.repeat(64)), false);
  assert.equal(await verifySignature(secret, payload, undefined), false);
  assert.equal(await verifySignature('', payload, goodSig), false);

  for (const format of ['pkcs1', 'pkcs8']) {
    const { privateKey, publicKey } = crypto.generateKeyPairSync('rsa', {
      modulusLength: 2048,
      privateKeyEncoding: { type: format, format: 'pem' },
      publicKeyEncoding: { type: 'spki', format: 'pem' },
    });
    assert.ok(pemToPkcs8(privateKey).byteLength > 100);
    const jwt = await signAppJwt('123456', privateKey.replace(/\n/g, '\\n'), 1700000000);
    const parts = jwt.split('.');
    assert.equal(parts.length, 3);
    const verifier = crypto.createVerify('RSA-SHA256');
    verifier.update(`${parts[0]}.${parts[1]}`);
    assert.equal(verifier.verify(publicKey, Buffer.from(parts[2], 'base64url')), true, `JWT verify failed for ${format}`);
  }
});

test('project-bridge rules: Ready starts, In progress/comment sends back, finish moves to In review, zero loops', () => {
  const readyEdit = {
    action: 'edited',
    sender: { login: 'pycabbage', type: 'User' },
    projects_v2_item: {
      project_node_id: BRIDGE_CONFIG.projectId,
      content_type: 'Issue',
      content_node_id: 'I_test',
      archived_at: null,
    },
    changes: {
      field_value: {
        field_node_id: BRIDGE_CONFIG.statusFieldId,
        from: { id: BRIDGE_CONFIG.statusOptions.Backlog },
        to: { id: BRIDGE_CONFIG.statusOptions.Ready },
      },
    },
  };
  assert.deepEqual(matchRules('projects_v2_item', readyEdit).map((r) => r.name), ['project-ready-start']);

  const humanSendback = structuredClone(readyEdit);
  humanSendback.changes.field_value.from.id = BRIDGE_CONFIG.statusOptions['In review'];
  humanSendback.changes.field_value.to.id = BRIDGE_CONFIG.statusOptions['In progress'];
  assert.deepEqual(matchRules('projects_v2_item', humanSendback).map((r) => r.name), ['project-in-progress-sendback']);

  const botSelfUpdate = structuredClone(humanSendback);
  botSelfUpdate.sender = { login: BRIDGE_CONFIG.botLogin, type: 'Bot' };
  assert.deepEqual(matchRules('projects_v2_item', botSelfUpdate), [], 'bot self status updates must never loop');

  const humanComment = {
    action: 'created',
    repository: { full_name: 'signature-studio/signature-studio' },
    sender: { login: 'pycabbage', type: 'User' },
    issue: { number: 1597, node_id: 'I_1597', state: 'open' },
    comment: {
      body: 'ここを修正してください',
      user: { login: 'pycabbage', type: 'User' },
      author_association: 'CONTRIBUTOR',
    },
  };
  for (const assoc of ['OWNER', 'MEMBER', 'COLLABORATOR', 'CONTRIBUTOR', 'NONE']) {
    const ev = structuredClone(humanComment);
    ev.comment.author_association = assoc;
    assert.deepEqual(
      matchRules('issue_comment', ev).map((r) => r.name),
      ['issue-comment-sendback'],
      `trusted operator comment with author_association=${assoc} must match Rule 3`,
    );
  }

  for (const assoc of ['OWNER', 'MEMBER', 'COLLABORATOR', 'CONTRIBUTOR', 'NONE']) {
    const untrustedComment = structuredClone(humanComment);
    untrustedComment.sender = { login: 'untrusted-member', type: 'User' };
    untrustedComment.comment.user = { login: 'untrusted-member', type: 'User' };
    untrustedComment.comment.author_association = assoc;
    assert.deepEqual(
      matchRules('issue_comment', untrustedComment),
      [],
      `untrusted user comment with author_association=${assoc} must not trigger Rule 3`,
    );
  }

  const mismatchedCommentAuthor = structuredClone(humanComment);
  mismatchedCommentAuthor.comment.user = { login: 'untrusted-member', type: 'User' };
  assert.deepEqual(matchRules('issue_comment', mismatchedCommentAuthor), []);

  const mismatchedCommentSender = structuredClone(humanComment);
  mismatchedCommentSender.sender = { login: 'untrusted-member', type: 'User' };
  assert.deepEqual(matchRules('issue_comment', mismatchedCommentSender), []);

  const missingCommentUser = structuredClone(humanComment);
  delete missingCommentUser.comment.user;
  assert.deepEqual(matchRules('issue_comment', missingCommentUser), []);

  const botCommentUser = structuredClone(humanComment);
  botCommentUser.comment.user = { login: 'pycabbage', type: 'Bot' };
  assert.deepEqual(matchRules('issue_comment', botCommentUser), []);

  const botCommentSender = structuredClone(humanComment);
  botCommentSender.sender = { login: 'pycabbage', type: 'Bot' };
  assert.deepEqual(matchRules('issue_comment', botCommentSender), []);

  const llmReviewComment = {
    action: 'created',
    repository: { full_name: 'signature-studio/signature-studio' },
    sender: { login: BRIDGE_CONFIG.reviewBotLogin, type: 'Bot' },
    issue: { number: 1597, node_id: 'I_1597', state: 'open' },
    comment: {
      body: `${BRIDGE_CONFIG.llmReviewMarker} Automated LLM Code Review requested changes on PR #1608: fix bug`,
      author_association: 'NONE',
    },
  };
  assert.deepEqual(matchRules('issue_comment', llmReviewComment).map((r) => r.name), ['llm-review-sendback']);

  const llmReviewOtherComment = structuredClone(llmReviewComment);
  llmReviewOtherComment.comment.body = 'Informational comment without marker';
  assert.deepEqual(matchRules('issue_comment', llmReviewOtherComment), []);

  const llmReviewOtherBot = structuredClone(llmReviewComment);
  llmReviewOtherBot.sender = { login: 'other-bot[bot]', type: 'Bot' };
  assert.deepEqual(matchRules('issue_comment', llmReviewOtherBot), []);

  const llmReviewOnPr = structuredClone(llmReviewComment);
  llmReviewOnPr.issue.pull_request = { url: 'https://api.github.com/repos/x/y/pulls/1' };
  assert.deepEqual(matchRules('issue_comment', llmReviewOnPr), []);

  const startedComment = {
    action: 'created',
    repository: { full_name: 'signature-studio/signature-studio' },
    sender: { login: BRIDGE_CONFIG.workerBotLogin, type: 'Bot' },
    issue: { number: 1597, node_id: 'I_1597', state: 'open' },
    comment: { body: `${BRIDGE_CONFIG.startedMarker} Worker started`, author_association: 'NONE' },
  };
  assert.deepEqual(matchRules('issue_comment', startedComment).map((r) => r.name), ['agent-started-in-progress']);

  const finishedComment = structuredClone(startedComment);
  finishedComment.comment.body = '<!-- harness-v2:attempt:pr-opened tier=primary --> PR opened';
  assert.deepEqual(matchRules('issue_comment', finishedComment).map((r) => r.name), ['agent-finished-in-review']);

  const failedComment = structuredClone(startedComment);
  failedComment.comment.body = '<!-- harness-v2:attempt:failed tier=primary stage=agent --> Pipeline blocked';
  assert.deepEqual(
    matchRules('issue_comment', failedComment).map((r) => r.name),
    ['agent-finished-in-review', 'agent-failed-auto-retry'],
  );

  const closedIssue = {
    action: 'closed',
    repository: { full_name: 'signature-studio/signature-studio' },
    issue: { number: 1596, node_id: 'I_1596', state: 'closed' },
  };
  const closedRules = matchRules('issues', closedIssue);
  assert.deepEqual(closedRules.map((r) => r.name), ['issue-closed-unblock-ready']);
  assert.deepEqual(
    closedRules[0].run.map((a) => a.kind),
    ['set-status', 'unblock-ready', 'sweep-unblocked'],
  );
  assert.equal(closedRules[0].run[0].status, 'Done');

  const otherRepo = structuredClone(closedIssue);
  otherRepo.repository.full_name = 'signature-studio/other-repo';
  assert.deepEqual(matchRules('issues', otherRepo), []);

  const dependabotSha = 'a'.repeat(40);
  const dependabotPrOpen = {
    action: 'opened',
    repository: { full_name: 'signature-studio/signature-studio' },
    pull_request: {
      number: 1584,
      state: 'open',
      draft: false,
      user: { login: BRIDGE_CONFIG.dependabotLogin },
      head: {
        ref: 'dependabot/github_actions/actions/download-artifact-8.0.2',
        sha: dependabotSha,
        repo: { id: 1, full_name: 'signature-studio/signature-studio' },
      },
      base: {
        ref: 'main',
        repo: { id: 1, full_name: 'signature-studio/signature-studio' },
      },
    },
  };
  for (const act of ['opened', 'synchronize', 'reopened', 'ready_for_review']) {
    const ev = structuredClone(dependabotPrOpen);
    ev.action = act;
    assert.deepEqual(matchRules('pull_request', ev).map((r) => r.name), ['dependabot-pr-open-sync']);
  }

  const dependabotDraft = structuredClone(dependabotPrOpen);
  dependabotDraft.pull_request.draft = true;
  assert.deepEqual(matchRules('pull_request', dependabotDraft), []);

  const dependabotClosed = structuredClone(dependabotPrOpen);
  dependabotClosed.pull_request.state = 'closed';
  assert.deepEqual(matchRules('pull_request', dependabotClosed), []);

  const dependabotFork = structuredClone(dependabotPrOpen);
  dependabotFork.pull_request.head.repo.full_name = 'attacker/signature-studio';
  assert.deepEqual(matchRules('pull_request', dependabotFork), []);

  const nonDependabotAuthor = structuredClone(dependabotPrOpen);
  nonDependabotAuthor.pull_request.user.login = 'pycabbage';
  assert.deepEqual(matchRules('pull_request', nonDependabotAuthor), []);

  const nonDependabotBranch = structuredClone(dependabotPrOpen);
  nonDependabotBranch.pull_request.head.ref = 'feat/bump';
  assert.deepEqual(matchRules('pull_request', nonDependabotBranch), []);

  const nonMainBase = structuredClone(dependabotPrOpen);
  nonMainBase.pull_request.base.ref = 'release';
  assert.deepEqual(matchRules('pull_request', nonMainBase), []);

  const otherRepoPr = structuredClone(dependabotPrOpen);
  otherRepoPr.pull_request.base.repo.full_name = 'signature-studio/other';
  assert.deepEqual(matchRules('pull_request', otherRepoPr), []);

  const checkSuiteOk = {
    action: 'completed',
    repository: { full_name: 'signature-studio/signature-studio' },
    check_suite: {
      app: { slug: 'github-actions' },
      conclusion: 'success',
      head_branch: 'dependabot/npm_and_yarn/app/vite-8.4.0',
      head_sha: dependabotSha,
      pull_requests: [],
    },
  };
  assert.deepEqual(matchRules('check_suite', checkSuiteOk).map((r) => r.name), ['dependabot-check-suite-recheck']);

  const checkSuiteCodeqlDep = structuredClone(checkSuiteOk);
  checkSuiteCodeqlDep.check_suite.app.slug = 'github-advanced-security';
  assert.deepEqual(
    matchRules('check_suite', checkSuiteCodeqlDep).map((r) => r.name),
    ['dependabot-check-suite-recheck'],
  );

  for (const badConclusion of ['failure', 'cancelled', 'skipped', 'neutral']) {
    const badCs = structuredClone(checkSuiteOk);
    badCs.check_suite.conclusion = badConclusion;
    assert.deepEqual(matchRules('check_suite', badCs), []);
  }
  const checkSuiteMain = structuredClone(checkSuiteOk);
  checkSuiteMain.check_suite.head_branch = 'main';
  assert.deepEqual(matchRules('check_suite', checkSuiteMain), []);

  const checkSuiteRequested = structuredClone(checkSuiteOk);
  checkSuiteRequested.action = 'requested';
  assert.deepEqual(matchRules('check_suite', checkSuiteRequested), []);

  const checkSuiteOtherRepo = structuredClone(checkSuiteOk);
  checkSuiteOtherRepo.repository.full_name = 'signature-studio/other';
  assert.deepEqual(matchRules('check_suite', checkSuiteOtherRepo), []);

  const checkSuiteMissingRepo = structuredClone(checkSuiteOk);
  delete checkSuiteMissingRepo.repository;
  assert.deepEqual(matchRules('check_suite', checkSuiteMissingRepo), []);

  const checkSuiteOtherApp = structuredClone(checkSuiteOk);
  checkSuiteOtherApp.check_suite.app.slug = 'oc-worker-for-signature-studio';
  assert.deepEqual(matchRules('check_suite', checkSuiteOtherApp), []);

  const checkSuiteMissingAppSlug = structuredClone(checkSuiteOk);
  delete checkSuiteMissingAppSlug.check_suite.app.slug;
  assert.deepEqual(matchRules('check_suite', checkSuiteMissingAppSlug), []);

  const checkSuiteMissingApp = structuredClone(checkSuiteOk);
  delete checkSuiteMissingApp.check_suite.app;
  assert.deepEqual(matchRules('check_suite', checkSuiteMissingApp), []);

  const openedTask = {
    action: 'opened',
    repository: { full_name: 'signature-studio/signature-studio' },
    sender: { login: 'pycabbage', type: 'User' },
    issue: {
      number: 1630,
      node_id: 'I_1630',
      state: 'open',
      author_association: 'CONTRIBUTOR',
      user: { login: 'pycabbage', type: 'User' },
      type: { name: 'Task' },
    },
  };
  for (const act of ['opened', 'typed', 'reopened']) {
    for (const assoc of ['OWNER', 'MEMBER', 'COLLABORATOR', 'CONTRIBUTOR', 'NONE']) {
      const ev = structuredClone(openedTask);
      ev.action = act;
      ev.issue.author_association = assoc;
      assert.deepEqual(
        matchRules('issues', ev).map((r) => r.name),
        ['issue-opened-autostart'],
        `trusted operator with author_association=${assoc} on ${act} must match Rule 10`,
      );
    }
    for (const assoc of ['OWNER', 'MEMBER', 'COLLABORATOR', 'CONTRIBUTOR', 'NONE']) {
      const untrustedEv = structuredClone(openedTask);
      untrustedEv.action = act;
      untrustedEv.sender = { login: 'readonly-member', type: 'User' };
      untrustedEv.issue.user = { login: 'readonly-member', type: 'User' };
      untrustedEv.issue.author_association = assoc;
      assert.deepEqual(
        matchRules('issues', untrustedEv),
        [],
        `untrusted user with author_association=${assoc} on ${act} must not match Rule 10`,
      );
    }
    const untyped = structuredClone(openedTask);
    untyped.action = act;
    untyped.issue.type = null;
    assert.deepEqual(matchRules('issues', untyped), [], `null issue.type on ${act} must not match Rule 10`);

    const bugTyped = structuredClone(openedTask);
    bugTyped.action = act;
    bugTyped.issue.type = { name: 'Bug' };
    assert.deepEqual(matchRules('issues', bugTyped), [], `non-Task issue.type on ${act} must not match Rule 10`);

    const ghostUser = structuredClone(openedTask);
    ghostUser.action = act;
    ghostUser.sender = { login: 'ghost-404', type: 'User' };
    ghostUser.issue.user = { login: 'ghost-404', type: 'User' };
    assert.deepEqual(matchRules('issues', ghostUser), [], `unknown/404 user on ${act} must not match Rule 10`);

    const triageTyper = structuredClone(openedTask);
    triageTyper.action = act;
    triageTyper.issue.author_association = 'OWNER';
    triageTyper.sender = { login: 'triage-collab', type: 'User' };
    assert.deepEqual(matchRules('issues', triageTyper), [], `untrusted sender on ${act} must not match Rule 10`);

    const readonlyAuthor = structuredClone(openedTask);
    readonlyAuthor.action = act;
    readonlyAuthor.issue.user = { login: 'readonly-member', type: 'User' };
    assert.deepEqual(matchRules('issues', readonlyAuthor), [], `untrusted issue author on ${act} must not match Rule 10`);

    const missingIssueUser = structuredClone(openedTask);
    missingIssueUser.action = act;
    delete missingIssueUser.issue.user;
    assert.deepEqual(matchRules('issues', missingIssueUser), [], `missing issue.user on ${act} must not match Rule 10`);

    const botIssueUser = structuredClone(openedTask);
    botIssueUser.action = act;
    botIssueUser.issue.user = { login: 'pycabbage', type: 'Bot' };
    assert.deepEqual(matchRules('issues', botIssueUser), [], `Bot issue.user on ${act} must not match Rule 10`);

    const botSpoofSender = structuredClone(openedTask);
    botSpoofSender.action = act;
    botSpoofSender.sender = { login: 'pycabbage', type: 'Bot' };
    assert.deepEqual(matchRules('issues', botSpoofSender), [], `Bot sender on ${act} must not match Rule 10`);
  }

  const labeledTask = structuredClone(openedTask);
  labeledTask.action = 'labeled';
  assert.deepEqual(matchRules('issues', labeledTask), []);

  const openedByWorker = structuredClone(openedTask);
  openedByWorker.sender = { login: BRIDGE_CONFIG.workerBotLogin, type: 'Bot' };
  openedByWorker.issue.author_association = 'NONE';
  assert.deepEqual(matchRules('issues', openedByWorker), [], 'pm-triage worker bot must not race Rule 10');

  const typedByWorker = structuredClone(openedTask);
  typedByWorker.action = 'typed';
  typedByWorker.sender = { login: BRIDGE_CONFIG.workerBotLogin, type: 'Bot' };
  assert.deepEqual(matchRules('issues', typedByWorker), []);

  const openedByOtherBot = structuredClone(openedTask);
  openedByOtherBot.sender = { login: 'other-bot[bot]', type: 'Bot' };
  assert.deepEqual(matchRules('issues', openedByOtherBot), []);

  const openedClosedState = structuredClone(openedTask);
  openedClosedState.issue.state = 'closed';
  assert.deepEqual(matchRules('issues', openedClosedState), []);

  const openedMissingRepo = structuredClone(openedTask);
  delete openedMissingRepo.repository;
  assert.deepEqual(matchRules('issues', openedMissingRepo), []);

  const prRepo = { id: 1, full_name: REPO };
  const prDeq = { action: 'dequeued', reason: 'MERGE_CONFLICT', repository: { full_name: REPO }, pull_request: { number: 1640, state: 'open', merged: false, head: { ref: 'agent/issue-1597', sha: dependabotSha, repo: prRepo }, base: { ref: 'main', repo: prRepo } } };
  assert.deepEqual(matchRules('pull_request', prDeq).map((r) => r.name), ['agent-pr-dequeued-recovery']);
  for (const fn of [(p) => { p.reason = 'MANUAL'; }, (p) => { p.pull_request.merged = true; }, (p) => { p.pull_request.state = 'closed'; }, (p) => { p.pull_request.head.repo.full_name = 'attacker/signature-studio'; }]) {
    const p = structuredClone(prDeq);
    fn(p);
    assert.deepEqual(matchRules('pull_request', p), []);
  }
  const prCls = Object.assign(structuredClone(prDeq), { action: 'closed' });
  prCls.pull_request.state = 'closed';
  assert.deepEqual(matchRules('pull_request', prCls).map((r) => r.name), ['agent-pr-closed-unmerged-recovery']);
  const prMrg = structuredClone(prCls);
  prMrg.pull_request.merged = true;
  assert.deepEqual(matchRules('pull_request', prMrg), []);

  const ciFail = { action: 'completed', repository: { full_name: REPO }, check_suite: { id: 777, app: { slug: 'github-actions' }, conclusion: 'failure', head_branch: 'agent/issue-1597', head_sha: dependabotSha, pull_requests: [] } };
  assert.deepEqual(matchRules('check_suite', ciFail).map((r) => r.name), ['agent-ci-failure-recovery']);
  for (const slug of ['github-actions', 'github-advanced-security']) {
    for (const conc of ['failure', 'timed_out', 'action_required', 'startup_failure']) {
      for (const br of ['agent/issue-1597', 'refs/pull/1640/head']) {
        const ev = structuredClone(ciFail);
        ev.check_suite.app.slug = slug;
        ev.check_suite.conclusion = conc;
        ev.check_suite.head_branch = br;
        assert.deepEqual(matchRules('check_suite', ev).map((r) => r.name), ['agent-ci-failure-recovery']);
      }
    }
  }
  const ciOk = structuredClone(ciFail);
  ciOk.check_suite.conclusion = 'success';
  assert.deepEqual(matchRules('check_suite', ciOk), []);
  const codeqlOk = structuredClone(ciOk);
  codeqlOk.check_suite.app.slug = 'github-advanced-security';
  assert.deepEqual(matchRules('check_suite', codeqlOk).map((r) => r.name), ['agent-codeql-automerge-recheck']);
  const restackComment = structuredClone(startedComment);
  restackComment.comment.body = '<!-- harness-v2:restack-conflict pr=#1640 --> restack conflict';
  assert.deepEqual(matchRules('issue_comment', restackComment).map((r) => r.name), ['agent-restack-conflict-recovery']);
  assert.deepEqual(matchRules('push', { ref: 'refs/heads/main', repository: { full_name: REPO } }).map((r) => r.name), ['main-push-sweep']);
  assert.deepEqual(matchRules('push', { ref: 'refs/heads/agent/issue-1597', repository: { full_name: REPO } }), []);
});

test('project-bridge L-039 autostart & unblock-ready: immediate unblocked launch, fail-closed guards, and comment-failure rollback', async () => {
  const makeNode = ({
    id,
    number,
    state = 'OPEN',
    author = { __typename: 'User', login: 'pycabbage' },
    repoName = 'signature-studio/signature-studio',
    type = 'Task',
    subIssues = 0,
    labels = [],
    labelsHasNext = false,
    blockedBy = [],
    blockedHasNext = false,
    status = 'Backlog',
    isArchived = false,
    projectId = BRIDGE_CONFIG.projectId,
    itemsHasNext = false,
    comments = [],
    commentsHasPrev = false,
  }) => ({
    id,
    number,
    state,
    author,
    repository: { nameWithOwner: repoName },
    issueType: type ? { name: type } : null,
    subIssues: { totalCount: subIssues },
    labels: { pageInfo: { hasNextPage: labelsHasNext, endCursor: null }, nodes: labels },
    blockedBy: { pageInfo: { hasNextPage: blockedHasNext, endCursor: null }, nodes: blockedBy },
    projectItems: {
      pageInfo: { hasNextPage: itemsHasNext, endCursor: null },
      nodes:
        status === null
          ? []
          : [
              {
                isArchived,
                project: { id: projectId },
                fieldValueByName: { optionId: BRIDGE_CONFIG.statusOptions[status] },
              },
            ],
    },
    comments: { pageInfo: { hasPreviousPage: commentsHasPrev, startCursor: null }, nodes: comments },
  });

  // Unit tests for isIssueUnblocked
  assert.equal(isIssueUnblocked(makeNode({ id: 'I_1', number: 1, blockedBy: [] })), true);
  assert.equal(isIssueUnblocked(makeNode({ id: 'I_2', number: 2, blockedBy: [{ state: 'CLOSED' }] })), true);
  assert.equal(isIssueUnblocked(makeNode({ id: 'I_3', number: 3, blockedBy: [{ state: 'OPEN' }] })), false);
  assert.equal(isIssueUnblocked(makeNode({ id: 'I_4', number: 4, blockedBy: [null] })), false);
  assert.equal(isIssueUnblocked(makeNode({ id: 'I_5', number: 5, blockedHasNext: true })), false);

  // Unit tests for inspectRunSignal
  assert.equal(inspectRunSignal(makeNode({ id: 'I_10', number: 10, comments: [] })), 'none');
  assert.equal(
    inspectRunSignal(
      makeNode({
        id: 'I_11',
        number: 11,
        comments: [
          {
            author: { __typename: 'Bot', login: 'oc-bridge-for-signature-studio' },
            body: BRIDGE_CONFIG.runMarker,
          },
        ],
      }),
    ),
    'already-triggered',
  );
  assert.equal(
    inspectRunSignal(
      makeNode({
        id: 'I_12',
        number: 12,
        comments: [
          {
            author: { __typename: 'Bot', login: BRIDGE_CONFIG.botLogin },
            body: BRIDGE_CONFIG.sendbackMarker,
          },
        ],
      }),
    ),
    'already-triggered',
  );
  assert.equal(
    inspectRunSignal(
      makeNode({
        id: 'I_13',
        number: 13,
        comments: [
          {
            author: { __typename: 'Bot', login: 'oc-worker-for-signature-studio' },
            body: `${BRIDGE_CONFIG.startedMarker} started`,
          },
        ],
      }),
    ),
    'already-triggered',
  );
  assert.equal(
    inspectRunSignal(
      makeNode({
        id: 'I_14',
        number: 14,
        comments: [
          {
            author: { __typename: 'Bot', login: BRIDGE_CONFIG.workerBotLogin },
            body: '<!-- harness-v2:attempt:pr-opened tier=primary --> PR',
          },
        ],
      }),
    ),
    'already-triggered',
  );
  assert.equal(
    inspectRunSignal(
      makeNode({
        id: 'I_15',
        number: 15,
        comments: [
          { author: { __typename: 'User', login: 'pycabbage' }, body: BRIDGE_CONFIG.runMarker },
          { author: { __typename: 'User', login: 'oc-bridge-for-signature-studio' }, body: BRIDGE_CONFIG.runMarker },
          { author: { login: 'oc-bridge-for-signature-studio' }, body: BRIDGE_CONFIG.runMarker },
          { author: { __typename: 'User', login: 'stranger' }, body: `${BRIDGE_CONFIG.startedMarker} spoofed` },
          { author: { __typename: 'Bot', login: 'other-bot' }, body: BRIDGE_CONFIG.runMarker },
          { author: null, body: BRIDGE_CONFIG.runMarker },
          { author: { __typename: 'Bot', login: 'oc-bridge-for-signature-studio' }, body: 'non-marker note' },
        ],
      }),
    ),
    'none',
  );
  assert.equal(inspectRunSignal(makeNode({ id: 'I_16', number: 16, commentsHasPrev: true })), 'unverified-comments');
  assert.equal(inspectRunSignal(makeNode({ id: 'I_16b', number: 16, comments: [null] })), 'unverified-comments');
  assert.equal(
    inspectRunSignal(
      makeNode({
        id: 'I_16c',
        number: 16,
        comments: [
          null,
          { author: { __typename: 'Bot', login: 'oc-bridge-for-signature-studio' }, body: BRIDGE_CONFIG.runMarker },
        ],
      }),
    ),
    'already-triggered',
  );
  assert.equal(inspectRunSignal({ id: 'I_17', number: 17 }), 'unverified-comments');
  assert.equal(
    inspectRunSignal({ id: 'I_18', number: 18, comments: { pageInfo: { hasPreviousPage: false }, nodes: null } }),
    'unverified-comments',
  );

  const { privateKey } = crypto.generateKeyPairSync('rsa', {
    modulusLength: 2048,
    privateKeyEncoding: { type: 'pkcs1', format: 'pem' },
    publicKeyEncoding: { type: 'spki', format: 'pem' },
  });
  const env = {
    GITHUB_APP_ID: '999999',
    GITHUB_APP_INSTALLATION_ID: '888888',
    GITHUB_APP_PRIVATE_KEY: privateKey,
    GITHUB_WEBHOOK_SECRET: 'l039-secret-hook',
    KILL_SWITCH_KV: { get: async () => 'off' },
  };
  const sendWebhook = async (event, payload) => {
    const body = JSON.stringify(payload);
    const res = await app.request(
      '/webhook',
      {
        method: 'POST',
        body,
        headers: {
          'x-github-event': event,
          'x-hub-signature-256': signBody(env.GITHUB_WEBHOOK_SECRET, body),
        },
      },
      env,
    );
    const text = await res.text();
    let json = null;
    try {
      json = JSON.parse(text);
    } catch {
      json = null;
    }
    return { status: res.status, json, text };
  };

  const origFetch = globalThis.fetch;
  try {
    const calls = [];

    // 1. issues:closed -> unblock-ready promotes unblocked Backlog Task (#1605), triggers unblocked Ready Task (#1602),
    // and skips still-blocked/non-Task/archived/truncated/other-repo/In-progress/In-review/Done dependents
    const downstreamNodes = {
      I_1605: makeNode({ id: 'I_1605', number: 1605, status: 'Backlog', blockedBy: [{ state: 'CLOSED' }] }),
      I_1602: makeNode({ id: 'I_1602', number: 1602, status: 'Ready', blockedBy: [{ state: 'CLOSED' }] }),
      I_1603: makeNode({ id: 'I_1603', number: 1603, status: 'Backlog', blockedBy: [{ state: 'CLOSED' }, { state: 'OPEN' }] }),
      I_1604: makeNode({ id: 'I_1604', number: 1604, status: 'Backlog', blockedHasNext: true }),
      I_1607: makeNode({ id: 'I_1607', number: 1607, status: 'Backlog', type: 'Bug' }),
      I_1608: makeNode({ id: 'I_1608', number: 1608, status: 'Backlog', isArchived: true }),
      I_1609: makeNode({ id: 'I_1609', number: 1609, status: 'Backlog', itemsHasNext: true }),
      I_1610: makeNode({ id: 'I_1610', number: 1610, status: 'Backlog', repoName: 'other/repo' }),
      I_1611: makeNode({ id: 'I_1611', number: 1611, status: 'In progress' }),
      I_1612: makeNode({ id: 'I_1612', number: 1612, status: 'In review' }),
      I_1613: makeNode({ id: 'I_1613', number: 1613, status: 'Done' }),
    };
    globalThis.fetch = async (url, init) => {
      const u = String(url);
      const reqBody = init?.body ? JSON.parse(String(init.body)) : undefined;
      calls.push({ url: u, method: init?.method ?? 'GET', body: reqBody });
      if (u.endsWith('/access_tokens')) return Response.json({ token: 'ghs_unblock_token' });
      if (u.includes('/dependencies/blocking')) {
        return Response.json(
          Object.values(downstreamNodes).map((n) => ({ number: n.number, node_id: n.id, state: 'open' })),
        );
      }
      if (u.endsWith('/graphql')) {
        const q = String(reqBody?.query ?? '');
        if (q.includes('issues(states: OPEN')) return gJson({ repository: { issues: gPage([]) } });
        if (q.includes('pullRequests(states: OPEN')) return gJson({ repository: { pullRequests: gPage([]) } });
        if (q.includes('node(id: $id)')) {
          return Response.json({ data: { node: downstreamNodes[reqBody.variables.id] ?? null } });
        }
        if (q.includes('addProjectV2ItemById')) {
          return Response.json({ data: { addProjectV2ItemById: { item: { id: `PVTI_${reqBody.variables.content}` } } } });
        }
        if (q.includes('updateProjectV2ItemFieldValue')) {
          return Response.json({ data: { updateProjectV2ItemFieldValue: { projectV2Item: { id: reqBody.variables.item } } } });
        }
      }
      return Response.json({ id: 1 });
    };
    const closedRes = await sendWebhook('issues', {
      action: 'closed',
      repository: { full_name: 'signature-studio/signature-studio' },
      issue: { number: 1596, node_id: 'I_1596', state: 'closed' },
    });
    assert.equal(closedRes.status, 200);
    assert.equal(closedRes.json.results[0].actions.length, 3);
    assert.deepEqual(closedRes.json.results[0].actions[1].promoted, [1605]);
    assert.deepEqual(closedRes.json.results[0].actions[1].triggered, [1605, 1602]);
    const commentUrls = calls.filter((c) => c.method === 'POST' && c.url.includes('/comments')).map((c) => c.url);
    assert.equal(commentUrls.length, 2);
    assert.ok(commentUrls.some((u) => u.endsWith('/issues/1605/comments')));
    assert.ok(commentUrls.some((u) => u.endsWith('/issues/1602/comments')));
    const statusUpdates = calls.filter(
      (c) => c.url.endsWith('/graphql') && String(c.body?.query ?? '').includes('updateProjectV2ItemFieldValue'),
    );
    assert.deepEqual(
      statusUpdates.map((c) => ({ item: c.body.variables.item, option: c.body.variables.option })),
      [
        { item: 'PVTI_I_1596', option: BRIDGE_CONFIG.statusOptions.Done },
        { item: 'PVTI_I_1605', option: BRIDGE_CONFIG.statusOptions.Ready },
      ],
    );

    // 1b. issues:closed isolates per-dependent failures: failing #1605 reverts to Backlog (and surfaces rollbackError if revert fails)
    // while subsequent unblocked Backlog dependent #1615 STILL gets promoted and triggered (returns HTTP 500 with errors)
    const siblingBacklog = makeNode({ id: 'I_1615', number: 1615, status: 'Backlog', blockedBy: [{ state: 'CLOSED' }] });
    for (const rollbackFails of [false, true]) {
      calls.length = 0;
      globalThis.fetch = async (url, init) => {
        const u = String(url);
        const reqBody = init?.body ? JSON.parse(String(init.body)) : undefined;
        calls.push({ url: u, method: init?.method ?? 'GET', body: reqBody });
        if (u.endsWith('/access_tokens')) return Response.json({ token: 'ghs_unblock_token' });
        if (u.includes('/dependencies/blocking')) {
          return Response.json([
            { number: 1605, node_id: 'I_1605', state: 'open' },
            { number: 1615, node_id: 'I_1615', state: 'open' },
          ]);
        }
        if (u.endsWith('/issues/1605/comments')) {
          return new Response('server error', { status: 502 });
        }
        if (u.endsWith('/graphql')) {
          const q = String(reqBody?.query ?? '');
          if (q.includes('issues(states: OPEN')) return gJson({ repository: { issues: gPage([]) } });
          if (q.includes('pullRequests(states: OPEN')) return gJson({ repository: { pullRequests: gPage([]) } });
          if (q.includes('node(id: $id)')) {
            return Response.json({
              data: { node: reqBody.variables.id === 'I_1615' ? siblingBacklog : downstreamNodes.I_1605 },
            });
          }
          if (q.includes('addProjectV2ItemById')) {
            return Response.json({ data: { addProjectV2ItemById: { item: { id: `PVTI_${reqBody.variables.content}` } } } });
          }
          if (q.includes('updateProjectV2ItemFieldValue')) {
            if (
              rollbackFails &&
              reqBody.variables.item === 'PVTI_I_1605' &&
              reqBody.variables.option === BRIDGE_CONFIG.statusOptions.Backlog
            ) {
              return new Response('rollback error', { status: 503 });
            }
            return Response.json({ data: { updateProjectV2ItemFieldValue: { projectV2Item: { id: reqBody.variables.item } } } });
          }
        }
        return Response.json({ id: 1 });
      };
      const revertUnblockRes = await sendWebhook('issues', {
        action: 'closed',
        repository: { full_name: 'signature-studio/signature-studio' },
        issue: { number: 1596, node_id: 'I_1596', state: 'closed' },
      });
      assert.equal(revertUnblockRes.status, 500);
      assert.equal(revertUnblockRes.json.ok, false);
      const unblockAct = revertUnblockRes.json.results[0].actions[1];
      assert.deepEqual(unblockAct.promoted, [1615]);
      assert.deepEqual(unblockAct.triggered, [1615]);
      assert.equal(unblockAct.errors.length, 1);
      assert.equal(unblockAct.errors[0].issue, 1605);
      assert.match(unblockAct.errors[0].error, /502/);
      if (rollbackFails) {
        assert.match(unblockAct.errors[0].rollbackError, /503/);
      } else {
        assert.equal(unblockAct.errors[0].rollbackError, undefined);
      }
      const revertOptions = calls
        .filter(
          (c) =>
            c.url.endsWith('/graphql') &&
            String(c.body?.query ?? '').includes('updateProjectV2ItemFieldValue') &&
            c.body?.variables?.item === 'PVTI_I_1605',
        )
        .map((c) => c.body.variables.option);
      assert.deepEqual(revertOptions, [BRIDGE_CONFIG.statusOptions.Ready, BRIDGE_CONFIG.statusOptions.Backlog]);
      assert.equal(calls.some((c) => c.method === 'POST' && c.url.endsWith('/issues/1615/comments')), true);
    }

    // 1c. /webhook isolates per-action errors: if set-status Done fails on issues:closed, unblock-ready STILL runs and promotes #1605
    calls.length = 0;
    globalThis.fetch = async (url, init) => {
      const u = String(url);
      const reqBody = init?.body ? JSON.parse(String(init.body)) : undefined;
      calls.push({ url: u, method: init?.method ?? 'GET', body: reqBody });
      if (u.endsWith('/access_tokens')) return Response.json({ token: 'ghs_iso_token' });
      if (u.includes('/dependencies/blocking')) {
        return Response.json([{ number: 1605, node_id: 'I_1605', state: 'open' }]);
      }
      if (u.endsWith('/graphql')) {
        const q = String(reqBody?.query ?? '');
        if (q.includes('issues(states: OPEN')) return gJson({ repository: { issues: gPage([]) } });
        if (q.includes('pullRequests(states: OPEN')) return gJson({ repository: { pullRequests: gPage([]) } });
        if (q.includes('addProjectV2ItemById') && reqBody.variables.content === 'I_1596') {
          return new Response('transient gql error', { status: 502 });
        }
        if (q.includes('node(id: $id)')) return Response.json({ data: { node: downstreamNodes.I_1605 } });
        if (q.includes('addProjectV2ItemById')) {
          return Response.json({ data: { addProjectV2ItemById: { item: { id: `PVTI_${reqBody.variables.content}` } } } });
        }
        if (q.includes('updateProjectV2ItemFieldValue')) {
          return Response.json({ data: { updateProjectV2ItemFieldValue: { projectV2Item: { id: reqBody.variables.item } } } });
        }
      }
      return Response.json({ id: 1 });
    };
    const setStatusFailRes = await sendWebhook('issues', {
      action: 'closed',
      repository: { full_name: 'signature-studio/signature-studio' },
      issue: { number: 1596, node_id: 'I_1596', state: 'closed' },
    });
    assert.equal(setStatusFailRes.status, 500);
    assert.equal(setStatusFailRes.json.ok, false);
    assert.match(setStatusFailRes.json.results[0].actions[0].error, /502/);
    assert.deepEqual(setStatusFailRes.json.results[0].actions[1].promoted, [1605]);
    assert.deepEqual(setStatusFailRes.json.results[0].actions[1].triggered, [1605]);
    assert.equal(calls.some((c) => c.method === 'POST' && c.url.endsWith('/issues/1605/comments')), true);

    // 2. issues:opened & issues:typed (with issue.type.name === 'Task') -> autostart-opened-issue (L-039 & L-111)
    // (least-privilege: ZERO /collaborators/ API calls; authorized fail-closed at matchRules via
    // BRIDGE_CONFIG.trustedOperatorLogins for both sender.login and issue.user.login + non-Bot sender/author +
    // Task (independent of author_association because private org membership delivers CONTRIBUTOR in webhooks);
    // untrusted users even with OWNER/MEMBER/COLLABORATOR, 404 users, triage typers, read-only authors,
    // missing issue.user, and Bot senders/authors are rejected before token minting with 0 fetches;
    // unblocked -> Ready+comment per L-039; blocked -> Backlog with post-write re-check promoting to Ready if blocker
    // closed before Backlog landed; GraphQL Bot __typename + login dedupe with distinct 'already-triggered' vs
    // fail-closed 'unverified-comments' reasons; human/non-Bot spoofed markers do NOT suppress;
    // non-Task/already-Ready/archived/truncated-items -> skipped; comment POST failure reverts Ready -> Backlog)
    const rejectedWebhooks = [
      { name: 'reject-untrusted-owner-opened', action: 'opened', assoc: 'OWNER', sender: { login: 'untrusted-owner', type: 'User' }, author: { login: 'untrusted-owner', type: 'User' } },
      { name: 'reject-untrusted-owner-typed', action: 'typed', assoc: 'OWNER', sender: { login: 'untrusted-owner', type: 'User' }, author: { login: 'untrusted-owner', type: 'User' } },
      { name: 'reject-untrusted-collaborator-opened', action: 'opened', assoc: 'COLLABORATOR', sender: { login: 'external-collab', type: 'User' }, author: { login: 'external-collab', type: 'User' } },
      { name: 'reject-untrusted-collaborator-typed', action: 'typed', assoc: 'COLLABORATOR', sender: { login: 'external-collab', type: 'User' }, author: { login: 'external-collab', type: 'User' } },
      { name: 'reject-none-opened', action: 'opened', assoc: 'NONE', sender: { login: 'external-user', type: 'User' }, author: { login: 'external-user', type: 'User' } },
      { name: 'reject-none-typed', action: 'typed', assoc: 'NONE', sender: { login: 'external-user', type: 'User' }, author: { login: 'external-user', type: 'User' } },
      { name: 'reject-readonly-member-opened', action: 'opened', assoc: 'MEMBER', sender: { login: 'readonly-member', type: 'User' }, author: { login: 'readonly-member', type: 'User' } },
      { name: 'reject-readonly-member-typed', action: 'typed', assoc: 'MEMBER', sender: { login: 'readonly-member', type: 'User' }, author: { login: 'readonly-member', type: 'User' } },
      { name: 'reject-404-user', action: 'opened', assoc: 'MEMBER', sender: { login: 'ghost-404', type: 'User' }, author: { login: 'ghost-404', type: 'User' } },
      { name: 'reject-triage-typer', action: 'typed', assoc: 'OWNER', sender: { login: 'triage-collab', type: 'User' }, author: { login: 'pycabbage', type: 'User' } },
      { name: 'reject-typed-readonly-author', action: 'typed', assoc: 'MEMBER', sender: { login: 'pycabbage', type: 'User' }, author: { login: 'readonly-member', type: 'User' } },
      { name: 'reject-missing-issue-user', action: 'typed', assoc: 'MEMBER', sender: { login: 'pycabbage', type: 'User' }, author: null },
      { name: 'reject-empty-sender-login', action: 'typed', assoc: 'MEMBER', sender: { login: '', type: 'User' }, author: { login: '', type: 'User' } },
      { name: 'reject-bot-issue-user', action: 'typed', assoc: 'MEMBER', sender: { login: 'pycabbage', type: 'User' }, author: { login: 'pycabbage', type: 'Bot' } },
      { name: 'reject-bot-sender', action: 'opened', assoc: 'CONTRIBUTOR', sender: { login: 'pycabbage', type: 'Bot' }, author: { login: 'pycabbage', type: 'User' } },
    ];
    for (const { name, action, assoc, sender, author } of rejectedWebhooks) {
      calls.length = 0;
      globalThis.fetch = async (url, init) => {
        calls.push({ url: String(url), method: init?.method ?? 'GET' });
        throw new Error(`Unexpected fetch for rejected ${name}: ${String(url)}`);
      };
      const rejRes = await sendWebhook('issues', {
        action,
        repository: { full_name: 'signature-studio/signature-studio' },
        sender,
        issue: {
          number: 1630,
          node_id: 'I_1630',
          state: 'open',
          author_association: assoc,
          type: { name: 'Task' },
          ...(author !== null ? { user: author } : {}),
        },
      });
      assert.equal(rejRes.status, 200, `${name} should return 200 unmatched`);
      assert.deepEqual(rejRes.json, { ok: true, matched: [] }, `${name} must not match Rule 10`);
      assert.equal(calls.length, 0, `${name} must make zero HTTP requests`);
    }

    const autostartScenarios = [
      {
        name: 'autostart-ready-contributor-opened',
        action: 'opened',
        assoc: 'CONTRIBUTOR',
        sender: 'pycabbage',
        author: 'pycabbage',
        node: makeNode({ id: 'I_1630', number: 1630, status: null }),
      },
      {
        name: 'autostart-ready-contributor-typed',
        action: 'typed',
        assoc: 'CONTRIBUTOR',
        sender: 'pycabbage',
        author: 'pycabbage',
        node: makeNode({ id: 'I_1630', number: 1630, status: null }),
      },
      {
        name: 'autostart-ready',
        action: 'opened',
        assoc: 'MEMBER',
        sender: 'pycabbage',
        author: 'pycabbage',
        node: makeNode({ id: 'I_1630', number: 1630, status: null }),
      },
      {
        name: 'autostart-ready-owner',
        action: 'opened',
        assoc: 'OWNER',
        sender: 'pycabbage',
        author: 'pycabbage',
        node: makeNode({ id: 'I_1630', number: 1630, status: null }),
      },
      {
        name: 'autostart-typed-ready',
        action: 'typed',
        assoc: 'OWNER',
        sender: 'pycabbage',
        author: 'pycabbage',
        node: makeNode({ id: 'I_1630', number: 1630, status: null }),
      },
      {
        name: 'autostart-typed-from-backlog',
        action: 'typed',
        assoc: 'MEMBER',
        sender: 'pycabbage',
        author: 'pycabbage',
        node: makeNode({ id: 'I_1630', number: 1630, status: 'Backlog' }),
      },
      {
        name: 'autostart-human-spoof-not-suppressed',
        action: 'typed',
        assoc: 'MEMBER',
        sender: 'pycabbage',
        author: 'pycabbage',
        node: makeNode({
          id: 'I_1630',
          number: 1630,
          status: 'Backlog',
          comments: [
            { author: { __typename: 'User', login: 'pycabbage' }, body: BRIDGE_CONFIG.runMarker },
            { author: { __typename: 'User', login: 'oc-bridge-for-signature-studio' }, body: BRIDGE_CONFIG.runMarker },
            { author: { __typename: 'User', login: 'external-user' }, body: `${BRIDGE_CONFIG.startedMarker} fake` },
          ],
        }),
      },
      {
        name: 'skip-already-triggered-bridge-graphql',
        action: 'typed',
        assoc: 'MEMBER',
        sender: 'pycabbage',
        author: 'pycabbage',
        node: makeNode({
          id: 'I_1630',
          number: 1630,
          status: 'Backlog',
          comments: [
            { author: { __typename: 'Bot', login: 'oc-bridge-for-signature-studio' }, body: BRIDGE_CONFIG.runMarker },
          ],
        }),
      },
      {
        name: 'skip-already-triggered-bridge-bot',
        action: 'typed',
        assoc: 'MEMBER',
        sender: 'pycabbage',
        author: 'pycabbage',
        node: makeNode({
          id: 'I_1630',
          number: 1630,
          status: 'Backlog',
          comments: [{ author: { __typename: 'Bot', login: BRIDGE_CONFIG.botLogin }, body: BRIDGE_CONFIG.sendbackMarker }],
        }),
      },
      {
        name: 'skip-already-triggered-worker-graphql',
        action: 'typed',
        assoc: 'MEMBER',
        sender: 'pycabbage',
        author: 'pycabbage',
        node: makeNode({
          id: 'I_1630',
          number: 1630,
          status: 'Backlog',
          comments: [
            {
              author: { __typename: 'Bot', login: 'oc-worker-for-signature-studio' },
              body: `${BRIDGE_CONFIG.startedMarker} started`,
            },
          ],
        }),
      },
      {
        name: 'skip-already-triggered-worker-bot',
        action: 'typed',
        assoc: 'MEMBER',
        sender: 'pycabbage',
        author: 'pycabbage',
        node: makeNode({
          id: 'I_1630',
          number: 1630,
          status: 'Backlog',
          comments: [
            {
              author: { __typename: 'Bot', login: BRIDGE_CONFIG.workerBotLogin },
              body: '<!-- harness-v2:attempt:pr-opened tier=primary --> PR',
            },
          ],
        }),
      },
      {
        name: 'skip-truncated-comments',
        action: 'typed',
        assoc: 'MEMBER',
        sender: 'pycabbage',
        author: 'pycabbage',
        node: makeNode({ id: 'I_1630', number: 1630, status: 'Backlog', commentsHasPrev: true }),
      },
      {
        name: 'skip-null-comment-node',
        action: 'typed',
        assoc: 'MEMBER',
        sender: 'pycabbage',
        author: 'pycabbage',
        node: makeNode({ id: 'I_1630', number: 1630, status: 'Backlog', comments: [null] }),
      },
      {
        name: 'queue-backlog-blocked',
        action: 'typed',
        assoc: 'MEMBER',
        sender: 'pycabbage',
        author: 'pycabbage',
        node: makeNode({ id: 'I_1630', number: 1630, blockedBy: [{ state: 'OPEN' }], status: null }),
      },
      {
        name: 'backlog-recheck-promotes',
        action: 'typed',
        assoc: 'MEMBER',
        sender: 'pycabbage',
        author: 'pycabbage',
        node: makeNode({ id: 'I_1630', number: 1630, blockedBy: [{ state: 'OPEN' }], status: null }),
      },
      {
        name: 'backlog-recheck-already-ready',
        action: 'typed',
        assoc: 'MEMBER',
        sender: 'pycabbage',
        author: 'pycabbage',
        node: makeNode({ id: 'I_1630', number: 1630, blockedBy: [{ state: 'OPEN' }], status: null }),
      },
      {
        name: 'backlog-recheck-already-triggered',
        action: 'typed',
        assoc: 'MEMBER',
        sender: 'pycabbage',
        author: 'pycabbage',
        node: makeNode({ id: 'I_1630', number: 1630, blockedBy: [{ state: 'OPEN' }], status: null }),
      },
      {
        name: 'backlog-recheck-unverified-comments',
        action: 'typed',
        assoc: 'MEMBER',
        sender: 'pycabbage',
        author: 'pycabbage',
        node: makeNode({ id: 'I_1630', number: 1630, blockedBy: [{ state: 'OPEN' }], status: null }),
      },
      {
        name: 'skip-non-task',
        action: 'typed',
        assoc: 'MEMBER',
        sender: 'pycabbage',
        author: 'pycabbage',
        node: makeNode({ id: 'I_1630', number: 1630, type: 'Bug', status: null }),
      },
      {
        name: 'skip-parent-task',
        action: 'typed',
        assoc: 'MEMBER',
        sender: 'pycabbage',
        author: 'pycabbage',
        node: makeNode({ id: 'I_1630', number: 1630, subIssues: 2, status: null }),
      },
      {
        name: 'skip-already-ready-opened',
        action: 'opened',
        assoc: 'MEMBER',
        sender: 'pycabbage',
        author: 'pycabbage',
        node: makeNode({ id: 'I_1630', number: 1630, status: 'Ready' }),
      },
      { name: 'autostart-typed-already-ready', action: 'typed', assoc: 'MEMBER', sender: 'pycabbage', author: 'pycabbage', node: makeNode({ id: 'I_1630', number: 1630, status: 'Ready' }) },
      ...[
        ['reopen-from-done-autostarts', 'Done', [botCmt('2026-12-01T00:00:00Z', B_BOT, BC.runMarker), botCmt('2026-12-01T00:15:00Z', W_BOT, '<!-- harness-v2:attempt:pr-opened tier=primary --> PR')]],
        ['reopen-skip-open-pr', 'Done', []],
        ['reopen-skip-in-review', 'In review', []],
        ['reopen-multiple-prior-starts-autostarts', 'Done', [botCmt('2026-12-01T00:00:00Z', B_BOT, BC.runMarker), botCmt('2026-12-01T03:00:00Z', B_BOT, BC.runMarker)]],
      ].map(([name, status, comments]) => ({ name, action: 'reopened', assoc: 'CONTRIBUTOR', sender: 'pycabbage', author: 'pycabbage', node: makeNode({ id: 'I_1630', number: 1630, status, comments }) })),
      {
        name: 'skip-archived',
        action: 'typed',
        assoc: 'MEMBER',
        sender: 'pycabbage',
        author: 'pycabbage',
        node: makeNode({ id: 'I_1630', number: 1630, status: 'Backlog', isArchived: true }),
      },
      {
        name: 'skip-truncated-items',
        action: 'typed',
        assoc: 'MEMBER',
        sender: 'pycabbage',
        author: 'pycabbage',
        node: makeNode({ id: 'I_1630', number: 1630, status: null, itemsHasNext: true }),
      },
      {
        name: 'comment-fail-reverts',
        action: 'typed',
        assoc: 'MEMBER',
        sender: 'pycabbage',
        author: 'pycabbage',
        node: makeNode({ id: 'I_1630', number: 1630, status: null }),
      },
      { name: 'autostart-typed-already-ready-comment-fail', action: 'typed', assoc: 'MEMBER', sender: 'pycabbage', author: 'pycabbage', node: makeNode({ id: 'I_1630', number: 1630, status: 'Ready' }) },
    ];
    for (const { name: scenario, action, assoc, sender, author, node: issueNode } of autostartScenarios) {
      calls.length = 0;
      let nodeQueryCount = 0;
      globalThis.fetch = async (url, init) => {
        const u = String(url);
        const reqBody = init?.body ? JSON.parse(String(init.body)) : undefined;
        calls.push({ url: u, method: init?.method ?? 'GET', body: reqBody });
        if (u.endsWith('/access_tokens')) return Response.json({ token: 'ghs_open_token' });
        if (u.includes('/pulls?state=open')) {
          return Response.json(scenario === 'reopen-skip-open-pr' ? [{ number: 1640, state: 'open', head: { ref: 'agent/issue-1630', repo: { full_name: REPO } } }] : []);
        }
        if (u.includes('/collaborators/')) {
          return new Response('Must have push access to view repository collaborators', { status: 403 });
        }
        if ((scenario === 'comment-fail-reverts' || scenario === 'autostart-typed-already-ready-comment-fail') && u.endsWith('/issues/1630/comments')) {
          return new Response('upstream error', { status: 503 });
        }
        if (u.endsWith('/graphql')) {
          const q = String(reqBody?.query ?? '');
          if (q.includes('node(id: $id)')) {
            nodeQueryCount++;
            if (nodeQueryCount > 1 && scenario === 'backlog-recheck-promotes') {
              return Response.json({
                data: { node: makeNode({ id: 'I_1630', number: 1630, blockedBy: [{ state: 'CLOSED' }], status: 'Backlog' }) },
              });
            }
            if (nodeQueryCount > 1 && scenario === 'backlog-recheck-already-ready') {
              return Response.json({
                data: { node: makeNode({ id: 'I_1630', number: 1630, blockedBy: [{ state: 'CLOSED' }], status: 'Ready' }) },
              });
            }
            if (nodeQueryCount > 1 && scenario === 'backlog-recheck-already-triggered') {
              return Response.json({
                data: {
                  node: makeNode({
                    id: 'I_1630',
                    number: 1630,
                    blockedBy: [{ state: 'CLOSED' }],
                    status: 'Backlog',
                    comments: [
                      {
                        author: { __typename: 'Bot', login: 'oc-bridge-for-signature-studio' },
                        body: BRIDGE_CONFIG.runMarker,
                      },
                    ],
                  }),
                },
              });
            }
            if (nodeQueryCount > 1 && scenario === 'backlog-recheck-unverified-comments') {
              return Response.json({
                data: {
                  node: makeNode({
                    id: 'I_1630',
                    number: 1630,
                    blockedBy: [{ state: 'CLOSED' }],
                    status: 'Backlog',
                    commentsHasPrev: true,
                  }),
                },
              });
            }
            if (nodeQueryCount > 1 && scenario === 'queue-backlog-blocked') {
              return Response.json({
                data: { node: makeNode({ id: 'I_1630', number: 1630, blockedBy: [{ state: 'OPEN' }], status: 'Backlog' }) },
              });
            }
            return Response.json({ data: { node: issueNode } });
          }
          if (q.includes('addProjectV2ItemById')) {
            return Response.json({ data: { addProjectV2ItemById: { item: { id: 'PVTI_1630' } } } });
          }
          if (q.includes('updateProjectV2ItemFieldValue')) {
            return Response.json({ data: { updateProjectV2ItemFieldValue: { projectV2Item: { id: 'PVTI_1630' } } } });
          }
        }
        return Response.json({ id: 1 });
      };
      const issuePayload = {
        number: 1630,
        node_id: 'I_1630',
        state: 'open',
        author_association: assoc,
        type: { name: 'Task' },
        ...(author !== null ? { user: { login: author, type: 'User' } } : {}),
      };
      const openRes = await sendWebhook('issues', {
        action,
        repository: { full_name: 'signature-studio/signature-studio' },
        sender: { login: sender, type: 'User' },
        issue: issuePayload,
      });
      const collaboratorCalls = calls.filter((c) => c.url.includes('/collaborators/'));
      assert.equal(collaboratorCalls.length, 0, `L-111: ${scenario} must make zero /collaborators/ HTTP requests`);
      const commentPosted = calls.find((c) => c.method === 'POST' && c.url.endsWith('/issues/1630/comments'));
      const statusMutations = calls
        .filter((c) => c.url.endsWith('/graphql') && String(c.body?.query ?? '').includes('updateProjectV2ItemFieldValue'))
        .map((c) => c.body.variables.option);
      if (scenario === 'comment-fail-reverts' || scenario === 'autostart-typed-already-ready-comment-fail') {
        assert.equal(openRes.status, 500);
        assert.equal(openRes.json.ok, false);
        const failAct = openRes.json.results[0].actions[0];
        assert.equal(failAct.status, scenario === 'comment-fail-reverts' ? 'Backlog' : 'Ready');
        assert.equal(failAct.triggered, false);
        assert.match(failAct.error, /503/);
        assert.deepEqual(statusMutations, scenario === 'comment-fail-reverts' ? [BRIDGE_CONFIG.statusOptions.Ready, BRIDGE_CONFIG.statusOptions.Backlog] : []);
        continue;
      }
      assert.equal(openRes.status, 200);
      const act = openRes.json.results[0].actions[0];
      if (
        scenario === 'autostart-ready-contributor-opened' ||
        scenario === 'autostart-ready-contributor-typed' ||
        scenario === 'autostart-ready' ||
        scenario === 'autostart-ready-owner' ||
        scenario === 'autostart-typed-ready' ||
        scenario === 'autostart-typed-from-backlog' ||
        scenario === 'autostart-human-spoof-not-suppressed' ||
        scenario === 'reopen-from-done-autostarts' ||
        scenario === 'reopen-multiple-prior-starts-autostarts'
      ) {
        assert.equal(act.status, 'Ready');
        assert.equal(act.triggered, true);
        assert.deepEqual(statusMutations, [BRIDGE_CONFIG.statusOptions.Ready]);
        assert.equal(commentPosted?.body?.body, BRIDGE_CONFIG.runMarker);
      } else if (scenario === 'autostart-typed-already-ready') {
        assert.equal(act.status, 'Ready');
        assert.equal(act.triggered, true);
        assert.deepEqual(statusMutations, []);
        assert.equal(commentPosted?.body?.body, BRIDGE_CONFIG.runMarker);
      } else if (scenario === 'backlog-recheck-promotes') {
        assert.equal(act.status, 'Ready');
        assert.equal(act.triggered, true);
        assert.deepEqual(statusMutations, [BRIDGE_CONFIG.statusOptions.Backlog, BRIDGE_CONFIG.statusOptions.Ready]);
        assert.equal(commentPosted?.body?.body, BRIDGE_CONFIG.runMarker);
      } else if (
        scenario === 'queue-backlog-blocked' ||
        scenario === 'backlog-recheck-already-ready' ||
        scenario === 'backlog-recheck-already-triggered' ||
        scenario === 'backlog-recheck-unverified-comments'
      ) {
        assert.equal(act.status, 'Backlog');
        assert.equal(act.triggered, false);
        assert.deepEqual(statusMutations, [BRIDGE_CONFIG.statusOptions.Backlog]);
        assert.equal(commentPosted, undefined);
      } else if (scenario.startsWith('skip-already-triggered-')) {
        assert.equal(act.skipped, true);
        assert.equal(act.reason, 'already-triggered');
        assert.deepEqual(statusMutations, []);
        assert.equal(commentPosted, undefined);
      } else if (scenario === 'skip-truncated-comments' || scenario === 'skip-null-comment-node') {
        assert.equal(act.skipped, true);
        assert.equal(act.reason, 'unverified-comments');
        assert.deepEqual(statusMutations, []);
        assert.equal(commentPosted, undefined);
      } else if (scenario === 'reopen-skip-open-pr') {
        assert.deepEqual([act.skipped, act.reason, statusMutations.length, commentPosted], [true, 'open-agent-pr', 0, undefined]);
      } else if (scenario === 'reopen-skip-in-review') {
        assert.deepEqual([act.skipped, act.status, statusMutations.length, commentPosted], [true, BRIDGE_CONFIG.statusOptions['In review'], 0, undefined]);
      } else {
        assert.equal(act.skipped, true);
        assert.deepEqual(statusMutations, []);
        assert.equal(commentPosted, undefined);
      }
    }
  } finally {
    globalThis.fetch = origFetch;
  }
});

test('project-bridge HTTP app: /health, fail-closed 401, ping, and end-to-end sendback dispatch', async () => {
  const { privateKey } = crypto.generateKeyPairSync('rsa', {
    modulusLength: 2048,
    privateKeyEncoding: { type: 'pkcs1', format: 'pem' },
    publicKeyEncoding: { type: 'spki', format: 'pem' },
  });
  const env = {
    GITHUB_APP_ID: '999999',
    GITHUB_APP_INSTALLATION_ID: '888888',
    GITHUB_APP_PRIVATE_KEY: privateKey,
    GITHUB_WEBHOOK_SECRET: 'super-secret-hook',
    KILL_SWITCH_KV: { get: async () => 'off' },
  };

  const health = await app.request('/health', {}, env);
  assert.equal(health.status, 200);
  assert.equal((await health.json()).ok, true);

  const badReq = await app.request('/webhook', { method: 'POST', body: '{}' }, env);
  assert.equal(badReq.status, 401);

  const pingBody = JSON.stringify({ zen: 'ok' });
  const ping = await app.request(
    '/webhook',
    {
      method: 'POST',
      body: pingBody,
      headers: { 'x-github-event': 'ping', 'x-hub-signature-256': signBody(env.GITHUB_WEBHOOK_SECRET, pingBody) },
    },
    env,
  );
  assert.equal(ping.status, 200);
  assert.equal((await ping.json()).pong, true);

  const calls = [];
  const origFetch = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    const reqBody = init?.body ? JSON.parse(String(init.body)) : undefined;
    calls.push({ url: String(url), method: init?.method ?? 'GET', body: reqBody });
    if (String(url).endsWith('/access_tokens')) return Response.json({ token: 'ghs_test_token' });
    if (String(url).endsWith('/graphql')) {
      const q = String(reqBody?.query ?? '');
      if (q.includes('comments(last:')) {
        return Response.json({ data: { node: mkBridgeNode({ number: 1597, status: 'In review' }) } });
      }
      if (q.includes('projectItems')) {
        return Response.json({
          data: {
            node: {
              projectItems: {
                nodes: [
                  {
                    project: { id: BRIDGE_CONFIG.projectId },
                    fieldValueByName: { optionId: BRIDGE_CONFIG.statusOptions['In review'] },
                  },
                ],
              },
            },
          },
        });
      }
      if (q.includes('addProjectV2ItemById')) {
        return Response.json({ data: { addProjectV2ItemById: { item: { id: 'PVTI_item1' } } } });
      }
      return Response.json({ data: { updateProjectV2ItemFieldValue: { projectV2Item: { id: 'PVTI_item1' } } } });
    }
    return Response.json({ id: 1 });
  };
  try {
    const commentBody = JSON.stringify({
      action: 'created',
      repository: { full_name: 'signature-studio/signature-studio' },
      sender: { login: 'pycabbage', type: 'User' },
      issue: { number: 1597, node_id: 'I_1597', state: 'open' },
      comment: {
        body: 'レイアウト崩れを修正して',
        user: { login: 'pycabbage', type: 'User' },
        author_association: 'CONTRIBUTOR',
      },
    });
    const res = await app.request(
      '/webhook',
      {
        method: 'POST',
        body: commentBody,
        headers: {
          'x-github-event': 'issue_comment',
          'x-hub-signature-256': signBody(env.GITHUB_WEBHOOK_SECRET, commentBody),
        },
      },
      env,
    );
    assert.equal(res.status, 200);
    const json = await res.json();
    assert.equal(json.ok, true);
    assert.equal(json.results[0].rule, 'issue-comment-sendback');
    assert.equal(json.results[0].actions[0].status, 'In progress');
    const postComment = calls.find((c) => c.url.endsWith('/issues/1597/comments'));
    assert.equal(postComment.body.body, BRIDGE_CONFIG.sendbackMarker);

    for (const [label, sender, commentUser, assoc] of [
      ['untrusted-owner', { login: 'stranger', type: 'User' }, { login: 'stranger', type: 'User' }, 'OWNER'],
      ['untrusted-member', { login: 'readonly-member', type: 'User' }, { login: 'readonly-member', type: 'User' }, 'MEMBER'],
      ['untrusted-collaborator', { login: 'external-collab', type: 'User' }, { login: 'external-collab', type: 'User' }, 'COLLABORATOR'],
      ['bot-comment-user', { login: 'pycabbage', type: 'User' }, { login: 'pycabbage', type: 'Bot' }, 'OWNER'],
      ['bot-sender', { login: 'pycabbage', type: 'Bot' }, { login: 'pycabbage', type: 'User' }, 'CONTRIBUTOR'],
      ['missing-comment-user', { login: 'pycabbage', type: 'User' }, null, 'OWNER'],
    ]) {
      calls.length = 0;
      const rejCommentBody = JSON.stringify({
        action: 'created',
        repository: { full_name: 'signature-studio/signature-studio' },
        sender,
        issue: { number: 1597, node_id: 'I_1597', state: 'open' },
        comment: {
          body: 'Unauthorized sendback attempt',
          author_association: assoc,
          ...(commentUser !== null ? { user: commentUser } : {}),
        },
      });
      const rejCommentRes = await app.request(
        '/webhook',
        {
          method: 'POST',
          body: rejCommentBody,
          headers: {
            'x-github-event': 'issue_comment',
            'x-hub-signature-256': signBody(env.GITHUB_WEBHOOK_SECRET, rejCommentBody),
          },
        },
        env,
      );
      assert.equal(rejCommentRes.status, 200, `${label} should return 200 unmatched`);
      assert.deepEqual(await rejCommentRes.json(), { ok: true, matched: [] }, `${label} must not trigger Rule 3`);
      assert.equal(calls.length, 0, `${label} must make zero HTTP requests`);
    }

    calls.length = 0;
    const llmCommentBody = JSON.stringify({
      action: 'created',
      repository: { full_name: 'signature-studio/signature-studio' },
      sender: { login: BRIDGE_CONFIG.reviewBotLogin, type: 'Bot' },
      issue: { number: 1597, node_id: 'I_1597', state: 'open' },
      comment: {
        body: `${BRIDGE_CONFIG.llmReviewMarker} Automated LLM Code Review requested changes on PR #1608`,
        author_association: 'NONE',
      },
    });
    const llmRes = await app.request(
      '/webhook',
      {
        method: 'POST',
        body: llmCommentBody,
        headers: {
          'x-github-event': 'issue_comment',
          'x-hub-signature-256': signBody(env.GITHUB_WEBHOOK_SECRET, llmCommentBody),
        },
      },
      env,
    );
    assert.equal(llmRes.status, 200);
    const llmJson = await llmRes.json();
    assert.equal(llmJson.ok, true);
    assert.equal(llmJson.results[0].rule, 'llm-review-sendback');
    assert.equal(llmJson.results[0].actions[0].status, 'In progress');
    const llmPostComment = calls.find((c) => c.url.endsWith('/issues/1597/comments'));
    assert.equal(llmPostComment.body.body, BRIDGE_CONFIG.llmSendbackMarker);

    const depSha = 'b'.repeat(40);
    calls.length = 0;
    const depPrBody = JSON.stringify({
      action: 'opened',
      repository: { full_name: 'signature-studio/signature-studio' },
      pull_request: {
        number: 1620,
        state: 'open',
        draft: false,
        user: { login: BRIDGE_CONFIG.dependabotLogin },
        head: {
          ref: 'dependabot/npm_and_yarn/app/vite-8.4.0',
          sha: depSha,
          repo: { id: 10, full_name: 'signature-studio/signature-studio' },
        },
        base: {
          ref: 'main',
          repo: { id: 10, full_name: 'signature-studio/signature-studio' },
        },
      },
    });
    const depPrRes = await app.request(
      '/webhook',
      {
        method: 'POST',
        body: depPrBody,
        headers: {
          'x-github-event': 'pull_request',
          'x-hub-signature-256': signBody(env.GITHUB_WEBHOOK_SECRET, depPrBody),
        },
      },
      env,
    );
    assert.equal(depPrRes.status, 200);
    const depPrJson = await depPrRes.json();
    assert.equal(depPrJson.results[0].rule, 'dependabot-pr-open-sync');
    assert.equal(calls.some((c) => c.url.endsWith('/graphql')), false);
    const depRunComment = calls.find((c) => c.url.endsWith('/issues/1620/comments'));
    assert.equal(depRunComment.body.body, `<!-- project-bridge:dependabot:run ${depSha} -->`);
  } finally {
    globalThis.fetch = origFetch;
  }

  const csSha = 'c'.repeat(40);
  const fullPrPayload = {
    number: 1621,
    state: 'open',
    draft: false,
    user: { login: BRIDGE_CONFIG.dependabotLogin },
    head: {
      ref: 'dependabot/github_actions/actions/download-artifact-8.0.2',
      sha: csSha,
      repo: { id: 10, full_name: 'signature-studio/signature-studio' },
    },
    base: {
      ref: 'main',
      repo: { id: 10, full_name: 'signature-studio/signature-studio' },
    },
  };

  for (const mode of ['minimal-pr-list', 'empty-pr-list', 'invalid-pr-skipped']) {
    const csCalls = [];
    globalThis.fetch = async (url, init) => {
      const u = String(url);
      const reqBody = init?.body ? JSON.parse(String(init.body)) : undefined;
      csCalls.push({ url: u, method: init?.method ?? 'GET', body: reqBody });
      if (u.endsWith('/access_tokens')) return Response.json({ token: 'ghs_cs_token' });
      if (u.endsWith('/pulls/1621')) {
        if (mode === 'invalid-pr-skipped') {
          return Response.json({ ...fullPrPayload, state: 'closed' });
        }
        return Response.json(fullPrPayload);
      }
      if (u.includes(`/commits/${csSha}/pulls`)) {
        return Response.json([fullPrPayload]);
      }
      return Response.json({ id: 1 });
    };
    try {
      const csBody = JSON.stringify({
        action: 'completed',
        repository: { full_name: 'signature-studio/signature-studio' },
        check_suite: {
          app: { slug: 'github-actions' },
          conclusion: 'success',
          head_branch: 'dependabot/github_actions/actions/download-artifact-8.0.2',
          head_sha: csSha,
          pull_requests:
            mode === 'empty-pr-list'
              ? []
              : [
                  {
                    id: 1,
                    number: 1621,
                    url: 'https://api.github.com/repos/signature-studio/signature-studio/pulls/1621',
                    head: { ref: 'dependabot/github_actions/actions/download-artifact-8.0.2', sha: csSha, repo: { id: 10, name: 'signature-studio' } },
                    base: { ref: 'main', sha: 'd'.repeat(40), repo: { id: 10, name: 'signature-studio' } },
                  },
                ],
        },
      });
      const csRes = await app.request(
        '/webhook',
        {
          method: 'POST',
          body: csBody,
          headers: {
            'x-github-event': 'check_suite',
            'x-hub-signature-256': signBody(env.GITHUB_WEBHOOK_SECRET, csBody),
          },
        },
        env,
      );
      assert.equal(csRes.status, 200);
      const csJson = await csRes.json();
      assert.equal(csJson.results[0].rule, 'dependabot-check-suite-recheck');
      const posted = csCalls.filter((c) => c.method === 'POST' && c.url.endsWith('/issues/1621/comments'));
      if (mode === 'invalid-pr-skipped') {
        assert.equal(csJson.results[0].actions[0].skipped, true);
        assert.equal(posted.length, 0);
      } else {
        assert.deepEqual(csJson.results[0].actions[0].triggered, [1621]);
        assert.equal(posted.length, 1);
        assert.equal(posted[0].body.body, `<!-- project-bridge:dependabot:recheck ${csSha} -->`);
      }
    } finally {
      globalThis.fetch = origFetch;
    }
  }
});

test('select-targets & model-router: /retry abolished, Bridge bot triggers only, send-back resets failure streak & passes feedback', () => {
  assert.deepEqual(
    parseTriggerComment({ user: { type: 'User', login: 'pycabbage' }, body: '/retry' }),
    { ok: false, sendback: false },
    '/retry must be abolished',
  );
  assert.deepEqual(
    parseTriggerComment({ user: { type: 'Bot', login: BRIDGE_BOT_LOGIN }, body: BRIDGE_RUN_MARKER }),
    { ok: true, sendback: false },
  );
  assert.deepEqual(
    parseTriggerComment({ user: { type: 'Bot', login: BRIDGE_BOT_LOGIN }, body: BRIDGE_SENDBACK_MARKER }),
    { ok: true, sendback: true },
  );
  assert.deepEqual(
    parseTriggerComment({ user: { type: 'Bot', login: BRIDGE_BOT_LOGIN }, body: BRIDGE_LLM_SENDBACK_MARKER }),
    { ok: true, sendback: true },
  );
  const validCiSha = 'a1b2c3d4e5f60718293a4b5c6d7e8f9012345678';
  assert.match(`<!-- project-bridge:run:ci-failure sha=${validCiSha} -->`, BRIDGE_CI_FAILURE_RE);
  for (const body of [BRIDGE_RETRY_MARKER, BRIDGE_MERGE_CONFLICT_MARKER, BRIDGE_UNBLOCKED_RETRY_MARKER, `<!-- project-bridge:run:ci-failure sha=${validCiSha} -->`]) {
    assert.deepEqual(parseTriggerComment({ user: { type: 'Bot', login: BRIDGE_BOT_LOGIN }, body }), { ok: true, sendback: true });
  }
  assert.deepEqual(parseTriggerComment({ user: { type: 'User', login: BRIDGE_BOT_LOGIN }, body: BRIDGE_UNBLOCKED_RETRY_MARKER }), { ok: false, sendback: false });
  assert.equal(BRIDGE_UNBLOCKED_RETRY_MARKER, UNBLOCKED_RETRY_MARKER);
  assert.equal(BRIDGE_UNBLOCKED_RETRY_MARKER, BRIDGE_CONFIG.unblockedRetryMarker);
  assert.deepEqual(parseTriggerComment({ user: { type: 'Bot', login: BRIDGE_BOT_LOGIN }, body: '<!-- project-bridge:run:ci-failure sha=deadbeef -->' }), { ok: false, sendback: false });
  assert.deepEqual(parseTriggerComment({ user: { type: 'User', login: BRIDGE_BOT_LOGIN }, body: BRIDGE_RETRY_MARKER }), { ok: false, sendback: false });
  assert.deepEqual(
    candidates('issue_comment', {
      issue: { number: 1597 },
      sender: { login: 'pycabbage', type: 'User' },
      comment: { user: { login: 'pycabbage', type: 'User' }, body: '/retry' },
    }),
    { numbers: [], sendback: false },
  );
  assert.deepEqual(
    candidates('issue_comment', {
      issue: { number: 1597 },
      sender: { login: BRIDGE_BOT_LOGIN, type: 'Bot' },
      comment: { user: { login: BRIDGE_BOT_LOGIN, type: 'Bot' }, body: BRIDGE_SENDBACK_MARKER },
    }),
    { numbers: [1597], sendback: true },
  );
  assert.deepEqual(
    candidates('issue_comment', {
      issue: { number: 1597 },
      sender: { login: BRIDGE_BOT_LOGIN, type: 'Bot' },
      comment: { user: { login: BRIDGE_BOT_LOGIN, type: 'Bot' }, body: BRIDGE_LLM_SENDBACK_MARKER },
    }),
    { numbers: [1597], sendback: true },
  );
  assert.equal(reason({ state: 'open', type: { name: 'Task' }, labels: [] }, { openBlockers: 0, subIssues: 0 }), '');
  assert.match(reason({ state: 'open', type: { name: 'Task' }, labels: [] }, { openBlockers: 1, subIssues: 0 }), /blocked by/);
  assert.deepEqual([isTrustedIssueUser({ type: 'User', login: 'pycabbage' }), isTrustedIssueUser({ type: 'Bot', login: BC.workerBotLogin }), isTrustedIssueUser({ type: 'User', login: 'external' }), isTrustedIssueUser(null)], [true, true, false, false]);
  assert.deepEqual([
    isTriggerSuperseded([{ id: 100, user: { type: 'Bot', login: BRIDGE_BOT_LOGIN }, body: BRIDGE_RUN_MARKER }, { id: 101, user: { type: 'User', login: 'pycabbage' }, body: 'note' }], 100),
    isTriggerSuperseded([{ id: 100, user: { type: 'Bot', login: BRIDGE_BOT_LOGIN }, body: BRIDGE_SENDBACK_MARKER }, { id: 101, user: { type: 'Bot', login: BC.workerBotLogin }, body: '<!-- harness-v2:attempt:pr-opened tier=primary --> done' }], 100),
    isTriggerSuperseded([{ id: 100, user: { type: 'Bot', login: BRIDGE_BOT_LOGIN }, body: BRIDGE_RUN_MARKER }, { id: 101, user: { type: 'Bot', login: BRIDGE_BOT_LOGIN }, body: '<!-- project-bridge:run:unknown -->' }], 100),
    isTriggerSuperseded([{ id: 100, user: { type: 'Bot', login: BRIDGE_BOT_LOGIN }, body: BRIDGE_RUN_MARKER }, { id: 102, user: { type: 'Bot', login: BRIDGE_BOT_LOGIN }, body: BRIDGE_RUN_MARKER }], 100),
    isTriggerSuperseded([{ id: 100, user: { type: 'Bot', login: BRIDGE_BOT_LOGIN }, body: BRIDGE_RUN_MARKER }, { id: 103, user: { type: 'Bot', login: BC.workerBotLogin }, body: '<!-- harness-v2:status:in-progress --> run' }], 100),
  ], [false, false, false, true, true]);
  assert.match(reason({ state: 'open', type: { name: 'Task' }, user: { type: 'User', login: 'external' }, labels: [] }, { openBlockers: 0, subIssues: 0 }), /信頼済み/);
  assert.match(reason({ state: 'open', type: { name: 'Task' }, labels: [] }, { openBlockers: 0, subIssues: 0, superseded: true }), /置き換え/);
  assert.match(reason({ state: 'open', type: { name: 'Task' }, labels: [] }, { openBlockers: 0, subIssues: 0, openAgentPrs: 1, sendback: false }), /open/);
  assert.equal(reason({ state: 'open', type: { name: 'Task' }, labels: [] }, { openBlockers: 0, subIssues: 0, openAgentPrs: 1, sendback: true }), '');

  const models = { primary: 'console-test/primary-model', slow: 'console-openrouter/openai/gpt-6.2-sol' };
  const llmBounce1 = [
    { user: { type: 'Bot', login: BRIDGE_CONFIG.workerBotLogin }, body: '<!-- harness-v2:attempt:pr-opened tier=primary --> PR opened' },
    {
      user: { type: 'Bot', login: BRIDGE_CONFIG.reviewBotLogin },
      body: `${LLM_REVIEW_CHANGES_REQUESTED_MARKER} Automated LLM Code Review requested changes on PR #1608 (1111111aaaaa): add test`,
    },
    { user: { type: 'Bot', login: BRIDGE_BOT_LOGIN }, body: BRIDGE_LLM_SENDBACK_MARKER },
  ];
  assert.equal(countFailedAttempts(llmBounce1), 1);
  const llmRetry = routeTask({
    issue: { title: 'Fix DPI', labels: [] },
    comments: llmBounce1,
    models,
  });
  assert.equal(llmRetry.action, 'run');
  assert.equal(llmRetry.tier, 'primary');
  assert.equal(llmRetry.model, models.primary);

  const b = (login, body) => ({ user: { type: 'Bot', login }, body }), rt = (comments) => routeTask({ issue: { title: 'F', labels: [] }, comments, models });
  const pr = (t) => b(BRIDGE_CONFIG.workerBotLogin, `<!-- harness-v2:attempt:pr-opened tier=${t} --> P`), rv = (s) => b(BRIDGE_CONFIG.reviewBotLogin, `${LLM_REVIEW_CHANGES_REQUESTED_MARKER} #1608 (${s}): f`), sb = (m) => b(BRIDGE_BOT_LOGIN, m);
  const bnc = [...llmBounce1, ...Array.from({ length: PRIMARY_REVIEW_FAILURE_THRESHOLD - 1 }, (_, i) => [pr('primary'), rv(`${String(i + 2).repeat(7)}bbbbb`), sb(BRIDGE_LLM_SENDBACK_MARKER)]).flat()];
  const sR = rt(bnc), postS = [...bnc, pr('slow'), rv('9999999ccccc'), sb(BRIDGE_LLM_SENDBACK_MARKER)], pR = rt(postS);
  const cont = [...postS, b(BRIDGE_CONFIG.workerBotLogin, `${DECOMPOSE_REQUEST_MARKER} g`), pr('primary'), rv('1111111ddddd'), sb(BRIDGE_LLM_SENDBACK_MARKER)], cR = rt(cont);
  assert.deepEqual([countFailedAttempts(bnc), sR.action, sR.tier, sR.model, countFailedAttempts(postS), pR.action, pR.tier, pR.model, pR.requestDecompose, cR.action, cR.tier, cR.requestDecompose], [PRIMARY_REVIEW_FAILURE_THRESHOLD, 'run', 'slow', models.slow, PRIMARY_REVIEW_FAILURE_THRESHOLD + 1, 'run', 'primary', models.primary, true, 'run', 'primary', false]);
  const resetAfterSlow = [...cont, sb(BRIDGE_SENDBACK_MARKER)];
  assert.equal(countFailedAttempts(resetAfterSlow), 0);
  const routedAfterSlow = routeTask({
    issue: { title: 'Fix DPI', labels: [] },
    comments: resetAfterSlow,
    models,
  });
  assert.equal(routedAfterSlow.action, 'run');
  assert.equal(routedAfterSlow.tier, 'primary');
  assert.equal(routedAfterSlow.model, models.primary);

  const commentsAfterSendback = [
    { user: { type: 'Bot', login: BRIDGE_CONFIG.workerBotLogin }, body: '<!-- harness-v2:attempt:failed tier=primary stage=agent --> fail 1' },
    { user: { type: 'Bot', login: BRIDGE_CONFIG.workerBotLogin }, body: '<!-- harness-v2:attempt:failed tier=primary stage=judge --> fail 2' },
    { user: { type: 'Bot', login: BRIDGE_CONFIG.workerBotLogin }, body: '<!-- harness-v2:attempt:failed tier=slow stage=judge --> fail 3' },
    { user: { type: 'User', login: 'pycabbage' }, author_association: 'CONTRIBUTOR', body: 'DPI 計算の式を修正してください', created_at: '2026-12-01T16:00:00Z' },
    { user: { type: 'Bot', login: BRIDGE_BOT_LOGIN }, body: BRIDGE_SENDBACK_MARKER },
  ];
  assert.equal(countFailedAttempts(commentsAfterSendback), 0);
  const routed = routeTask({
    issue: { title: 'Fix DPI', labels: [] },
    comments: commentsAfterSendback,
    models,
  });
  assert.equal(routed.action, 'run');
  assert.equal(routed.tier, 'primary');
  assert.equal(routed.model, models.primary);
  const feedback = extractReviewFeedback(commentsAfterSendback);
  assert.equal(feedback.length, 1);
  assert.equal(feedback[0].author, 'pycabbage');
  assert.match(feedback[0].excerpt, /DPI/);
});


const REPO = 'signature-studio/signature-studio';
const W_BOT = 'oc-worker-for-signature-studio';
const B_BOT = 'oc-bridge-for-signature-studio';
const botCmt = (createdAt, login, body) => ({ createdAt, author: { __typename: 'Bot', login }, body });

const mkBridgeNode = ({ number = 1597, type = 'Task', author = { __typename: 'User', login: 'pycabbage' }, subIssues = 0, status = 'Backlog', blockedBy = [], blockedHasNext = false, blockedCursor = null, labels = [], labelsHasNext = false, labelsCursor = null, comments = [], commentsHasPrev = false, commentsCursor = null, isArchived = false } = {}) => ({
  id: `I_${number}`,
  number,
  state: 'OPEN',
  author,
  repository: { nameWithOwner: REPO },
  issueType: type ? { name: type } : null,
  subIssues: { totalCount: subIssues },
  labels: { pageInfo: { hasNextPage: labelsHasNext, endCursor: labelsCursor }, nodes: labels },
  blockedBy: { pageInfo: { hasNextPage: blockedHasNext, endCursor: blockedCursor }, nodes: blockedBy },
  projectItems: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: status === null ? [] : [{ isArchived, project: { id: BRIDGE_CONFIG.projectId }, fieldValueByName: { optionId: BRIDGE_CONFIG.statusOptions[status] } }] },
  comments: { pageInfo: { hasPreviousPage: commentsHasPrev, startCursor: commentsCursor }, nodes: comments },
});

const mkSignedWebhook = (env) => async (event, payload) => {
  const body = JSON.stringify(payload);
  const res = await app.request('/webhook', { method: 'POST', body, headers: { 'x-github-event': event, 'x-hub-signature-256': signBody(env.GITHUB_WEBHOOK_SECRET, body) } }, env);
  return { status: res.status, json: await res.json() };
};

const BC = BRIDGE_CONFIG;
const acts = (r, i = 0) => r.json.results[i].actions;
const gPage = (nodes, hasNextPage = false, endCursor = null) => ({ pageInfo: { hasNextPage, endCursor }, nodes });
const gJson = (data) => Response.json({ data });
const emptySweepGql = (q) => (q.includes('issues(states: OPEN') ? gJson({ repository: { issues: gPage([]) } }) : q.includes('pullRequests(states: OPEN') ? gJson({ repository: { pullRequests: gPage([]) } }) : undefined);
const postedCmt = (calls, n = 1597) => calls.find((c) => c.method === 'POST' && c.url.endsWith(`/issues/${n}/comments`));
const mkCmtEv = (sender, body, extra = {}) => ({ action: 'created', repository: { full_name: REPO }, sender, issue: { number: 1597, node_id: 'I_1597', state: 'open' }, comment: { body, ...extra } });
const mkPrEv = (action, ref = 'agent/issue-1597', state = action === 'closed' ? 'closed' : 'open') => ({ action, repository: { full_name: REPO }, pull_request: { number: 1640, state, merged: false, head: { ref, repo: { full_name: REPO } }, base: { ref: 'main', repo: { full_name: REPO } } } });
const mkBridgeFetch = (calls, handlers = {}) => async (url, init) => {
  const u = String(url);
  const reqBody = init?.body ? JSON.parse(String(init.body)) : undefined;
  calls.push({ url: u, method: init?.method ?? 'GET', body: reqBody });
  const restRes = handlers.rest?.(u, reqBody);
  if (restRes !== undefined) return restRes;
  if (u.endsWith('/access_tokens')) return Response.json({ token: 'ghs_test' });
  if (u.includes('/pulls?state=open')) return Response.json([]);
  if (u.endsWith('/graphql')) {
    const q = String(reqBody?.query ?? '');
    const gqlRes = handlers.graphql?.(q, reqBody?.variables ?? {});
    if (gqlRes !== undefined) return gqlRes;
    if (q.includes('addProjectV2ItemById')) return gJson({ addProjectV2ItemById: { item: { id: `PVTI_${reqBody.variables.content}` } } });
    if (q.includes('updateProjectV2ItemFieldValue')) return gJson({ updateProjectV2ItemFieldValue: { projectV2Item: { id: reqBody.variables.item } } });
  }
  return Response.json({ id: 1 });
};

const { privateKey: sharedBridgeTestKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048, privateKeyEncoding: { type: 'pkcs1', format: 'pem' }, publicKeyEncoding: { type: 'spki', format: 'pem' } });
const mkTestEnv = (secret, kvGet = async () => 'off') => ({ GITHUB_APP_ID: '999999', GITHUB_APP_INSTALLATION_ID: '888888', GITHUB_APP_PRIVATE_KEY: sharedBridgeTestKey, GITHUB_WEBHOOK_SECRET: secret, KILL_SWITCH_KV: { get: kvGet } });

test('project-bridge kill-switch KV: read-only GET /kill-switch, no POST /sweep, passive-only webhooks, and 0-fetch scheduled()', async () => {
  let kvValue = 'on';
  const kvReads = [];
  const makeEnv = () => mkTestEnv('ks-secret-hook', async (k) => (kvReads.push(k), kvValue));

  for (const [val, exp] of [['on', true], [' ON \n', true], ['onn', true], ['1', true], ['', true], ['off', false], [' OFF ', false], [null, false]]) {
    kvValue = val;
    assert.equal(await isKillSwitchEnabled(makeEnv()), exp);
  }
  assert.equal(await isKillSwitchEnabled({}), true);
  assert.equal(await isKillSwitchEnabled({ KILL_SWITCH_KV: { get: async () => { throw new Error('kv down'); } } }), true);
  assert.ok(kvReads.every((k) => k === 'agent_kill_switch'));

  kvValue = 'on';
  const ksOn = await app.request('/kill-switch', {}, makeEnv());
  assert.deepEqual([ksOn.status, ksOn.headers.get('cache-control'), await ksOn.json()], [200, 'no-store', { enabled: true }]);
  kvValue = 'off';
  assert.deepEqual(await (await app.request('/kill-switch', {}, makeEnv())).json(), { enabled: false });
  assert.equal((await app.request('/sweep', { method: 'POST' }, makeEnv())).status, 404);

  const origFetch = globalThis.fetch;
  try {
    const calls = [];
    globalThis.fetch = mkBridgeFetch(calls, {
      graphql: (q) =>
        q.includes('issue(number: $number)')
          ? gJson({ repository: { issue: mkBridgeNode({ number: 1596, status: 'In progress' }) } })
          : q.includes('node(id: $id)')
            ? gJson({ node: mkBridgeNode({ number: 1597, status: 'In progress' }) })
            : emptySweepGql(q),
    });

    kvValue = 'on';
    const schedSkipped = await handleScheduled({ cron: '*/2 * * * *' }, makeEnv());
    assert.deepEqual([schedSkipped.killSwitch, schedSkipped.skipped, calls.length], [true, true, 0]);

    const sendKs = (e, p) => mkSignedWebhook(makeEnv())(e, p);
    const pushRes = await sendKs('push', { ref: 'refs/heads/main', repository: { full_name: REPO } });
    assert.deepEqual([pushRes.status, pushRes.json.killSwitch, acts(pushRes)[0].reason, calls.length], [200, true, 'kill-switch', 0]);

    const closedRes = await sendKs('issues', { action: 'closed', repository: { full_name: REPO }, issue: { number: 1597, node_id: 'I_1597', state: 'closed' } });
    assert.deepEqual(acts(closedRes).map((a) => a.status ?? a.reason ?? a.kind), ['Done', 'unblock-ready', 'kill-switch']);
    assert.deepEqual([acts(closedRes)[1].triggered, calls.some((c) => c.url.includes('/comments'))], [[], false]);

    calls.length = 0;
    const failedRes = await sendKs('issue_comment', mkCmtEv({ login: BC.workerBotLogin, type: 'Bot' }, '<!-- harness-v2:attempt:failed tier=primary stage=agent --> fail', { created_at: '2026-12-03T12:00:00Z' }));
    assert.deepEqual([acts(failedRes)[0].status, acts(failedRes, 1)[0].reason, calls.some((c) => c.url.includes('/comments'))], ['Ready', 'kill-switch', false]);

    calls.length = 0;
    const prOpenedRes = await sendKs('issue_comment', mkCmtEv({ login: BC.workerBotLogin, type: 'Bot' }, '<!-- harness-v2:attempt:pr-opened pr=#99 --> opened', { created_at: '2026-12-03T12:01:00Z' }));
    assert.deepEqual([acts(prOpenedRes)[0].status, acts(prOpenedRes)[1].reason, calls.some((c) => c.url.includes('/comments'))], ['In review', 'no-pending-llm-review', false]);

    // Wave 7: Kill-switch attempt:failed preserves Ready even WITH an open PR; null/needs-owner stay In review; blocked In progress moves to Backlog; blocked Backlog stays Backlog
    for (const [label, issueNode, openPrs, exp] of [
      ['open-pr-preserves-ready', mkBridgeNode({ number: 1597, status: 'In progress' }), [{ number: 500, state: 'open', head: { ref: 'agent/issue-1597', repo: { full_name: REPO } } }], 'Ready'],
      ['null-issue-stays-in-review', null, [], 'In review'],
      ['needs-owner-stays-in-review', mkBridgeNode({ number: 1597, status: 'In progress', labels: [{ name: 'needs-owner' }] }), [], 'In review'],
      ['blocked-in-progress-to-backlog', mkBridgeNode({ number: 1597, status: 'In progress', blockedBy: [{ state: 'OPEN' }] }), [], 'Backlog'],
      ['blocked-in-progress-open-pr-stays-in-review', mkBridgeNode({ number: 1597, status: 'In progress', blockedBy: [{ state: 'OPEN' }] }), [{ number: 500, state: 'open', head: { ref: 'agent/issue-1597', repo: { full_name: REPO } } }], 'In review'],
      ['blocked-backlog-preserved', mkBridgeNode({ number: 1597, status: 'Backlog', blockedBy: [{ state: 'OPEN' }] }), [], 'blocked-backlog'],
    ]) {
      const c = [];
      globalThis.fetch = mkBridgeFetch(c, {
        rest: (u) => (u.includes('/pulls?state=open') ? Response.json(openPrs) : undefined),
        graphql: (q) => (q.includes('node(id: $id)') ? gJson({ node: issueNode }) : undefined),
      });
      const r = await sendKs('issue_comment', mkCmtEv({ login: BC.workerBotLogin, type: 'Bot' }, '<!-- harness-v2:attempt:failed tier=primary stage=agent --> fail', { created_at: '2026-12-03T12:02:00Z' }));
      assert.deepEqual([acts(r)[0].reason ?? acts(r)[0].status, acts(r, 1)[0].reason, c.some((x) => x.url.includes('/comments'))], [exp, 'kill-switch', false], label);
    }

    globalThis.fetch = mkBridgeFetch(calls, {
      graphql: (q) =>
        q.includes('issue(number: $number)')
          ? gJson({ repository: { issue: mkBridgeNode({ number: 1596, status: 'In progress' }) } })
          : q.includes('node(id: $id)')
            ? gJson({ node: mkBridgeNode({ number: 1597, status: 'In progress' }) })
            : emptySweepGql(q),
    });

    calls.length = 0;
    const unmergedPr = mkPrEv('closed', 'agent/issue-1596', 'closed');
    assert.deepEqual(acts(await sendKs('pull_request', unmergedPr)).map((a) => a.status ?? a.reason), ['Backlog', 'kill-switch']);
    assert.equal(calls.some((c) => c.url.includes('/comments')), false);

    kvValue = 'off';
    const schedRan = await handleScheduled({ cron: '*/2 * * * *' }, makeEnv());
    assert.deepEqual([schedRan.scheduled, schedRan.sweep.kind], [true, 'sweep-unblocked']);
    calls.length = 0;
    assert.deepEqual(acts(await sendKs('pull_request', unmergedPr)).map((a) => a.status ?? a.kind), ['Backlog', 'sweep-unblocked']);
    assert.equal(postedCmt(calls, 1596)?.body?.body, BC.requeueMarker);
  } finally {
    globalThis.fetch = origFetch;
  }
});

test('project-bridge L-115/L-117 sweepUnblocked: uncapped Backlog/Ready ignition, >100 pagination, maxLaunchesPerSweep=20, zero timer re-poke', async () => {
  const nowMs = Date.parse('2026-12-03T15:00:00Z');
  const minsAgo = (m) => new Date(nowMs - m * 60 * 1000).toISOString();
  const mkN = mkBridgeNode;

  assert.equal(parseAgentIssueNumber('agent/issue-1596'), 1596);
  for (const bad of ['agent/issue-0', 'agent/issue-1596-extra', 'dependabot/npm/vite']) assert.equal(parseAgentIssueNumber(bad), null);
  assert.deepEqual([isLeafTask(mkN({ number: 1, subIssues: 0 })), isLeafTask(mkN({ number: 1, subIssues: 1 })), inspectNeedsOwner(mkN({ number: 1, labels: [{ name: 'needs-owner' }] })), inspectNeedsOwner(mkN({ number: 1, labelsHasNext: true }))], [true, false, 'needs-owner', 'unverified-labels']);
  assert.deepEqual([
    isTrustedIssueAuthor(mkN({ number: 1, author: { __typename: 'User', login: 'pycabbage' } })),
    isTrustedIssueAuthor(mkN({ number: 1, author: { __typename: 'Bot', login: W_BOT } })),
    isTrustedIssueAuthor(mkN({ number: 1, author: { __typename: 'User', login: 'external' } })),
    isTrustedIssueAuthor(mkN({ number: 1, author: { __typename: 'User', login: W_BOT } })),
    isTrustedIssueAuthor(mkN({ number: 1, author: { __typename: 'Bot', login: 'other-bot' } })),
    isTrustedIssueAuthor(mkN({ number: 1, author: null })),
  ], [true, true, false, false, false, false]);

  const bts = inspectIssueComments(mkN({ number: 99, comments: [botCmt(minsAgo(300), B_BOT, BC.runMarker), botCmt(minsAgo(150), B_BOT, BC.sendbackMarker)] }), nowMs);
  assert.deepEqual([bts.inFlightLease, bts.leaseActive], [false, true]);

  const page1 = [
    mkN({ number: 1596, status: 'In progress', comments: [botCmt(minsAgo(1440), 'other-legacy-bot', 'legacy')] }),
    mkN({ number: 1597, status: 'In progress', comments: [botCmt(minsAgo(30), W_BOT, `${BC.startedMarker} run`)] }),
    mkN({ number: 1598, status: 'In progress', comments: [botCmt(minsAgo(135), W_BOT, `${BC.startedMarker} crash`)] }),
    mkN({ number: 1599, status: 'In review', comments: [botCmt(minsAgo(120), W_BOT, '<!-- harness-v2:attempt:pr-opened tier=primary --> PR')] }),
    mkN({ number: 1600, subIssues: 2, status: 'Backlog' }),
    mkN({ number: 1601, status: 'Backlog', blockedBy: [{ state: 'CLOSED' }], blockedHasNext: true, blockedCursor: 'blk_p2' }),
    mkN({ number: 1602, status: 'Backlog', labels: [{ name: 'ui' }], labelsHasNext: true, labelsCursor: 'lbl_p2' }),
  ];
  const page2 = [
    mkN({ number: 1603, status: 'Backlog', comments: [{ createdAt: minsAgo(200), author: { __typename: 'User', login: 'stranger' }, body: 'note' }], commentsHasPrev: true, commentsCursor: 'cmt_prev' }),
    mkN({ number: 1604, status: 'Ready' }),
    mkN({ number: 1605, status: 'Backlog', author: { __typename: 'Bot', login: W_BOT } }),
    mkN({ number: 1606, status: null }),
    mkN({ number: 1607, status: 'Backlog' }),
    mkN({ number: 1608, status: 'Ready', comments: [botCmt(minsAgo(200), B_BOT, BC.runMarker)] }),
    mkN({ number: 1609, status: 'Backlog', author: { __typename: 'User', login: 'external-attacker' } }),
  ];
  const lean = (a) => a.map(({ id, number, state, author, repository, issueType, subIssues, projectItems }) => ({ id, number, state, author, repository, issueType, subIssues, projectItems }));
  const fullById = new Map([...page1, ...page2].map((n) => [n.id, n]));
  const hydratedIds = [];

  const origFetch = globalThis.fetch;
  const calls = [];
  globalThis.fetch = mkBridgeFetch(calls, {
    graphql: (q, v) => {
      if (q.includes('issues(states: OPEN')) return gJson({ repository: { issues: v.after ? gPage(lean(page2)) : gPage(lean(page1), true, 'iss_p2') } });
      if (q.includes('pullRequests(states: OPEN')) return gJson({ repository: { pullRequests: v.after ? gPage([{ number: 501, headRefName: 'agent/issue-1597', headRepository: { nameWithOwner: 'attacker/fork' } }]) : gPage([{ number: 500, headRefName: 'agent/issue-1599', headRepository: { nameWithOwner: REPO } }], true, 'pr_p2') } });
      if (q.includes('nodes(ids: $ids)')) return (hydratedIds.push(...v.ids), gJson({ nodes: v.ids.map((id) => fullById.get(id) ?? null) }));
      if (q.includes('updateProjectV2ItemFieldValue')) {
        const id = String(v.item).replace(/^PVTI_/, '');
        const nd = fullById.get(id);
        if (nd?.projectItems?.nodes?.[0]) nd.projectItems.nodes[0].fieldValueByName.optionId = v.option;
        return gJson({ updateProjectV2ItemFieldValue: { projectV2Item: { id: v.item } } });
      }
      if (q.includes('node(id: $id)') && q.includes('comments(last: 100)')) return gJson({ node: fullById.get(v.id) ?? null });
      if (q.includes('blockedBy(first: 50, after: $after)')) return gJson({ node: { blockedBy: gPage([{ state: 'OPEN' }]) } });
      if (q.includes('labels(first: 50, after: $after)')) return gJson({ node: { labels: gPage([{ name: 'needs-owner' }]) } });
      if (q.includes('comments(last: 100, before: $before)')) return gJson({ node: { comments: { pageInfo: { hasPreviousPage: false, startCursor: null }, nodes: [botCmt(minsAgo(300), W_BOT, '<!-- harness-v2:pm-decomposed prereq=#1700 --> split')] } } });
    },
  });
  try {
    const res = await sweepUnblocked('ghs_sweep_token', { nowMs });
    assert.deepEqual([res.activeCount, res.maxLaunchesPerSweep, res.maxConcurrent, res.eligibleCount, res.promoted, res.triggered, res.inProgressIssues, res.expiredReadyRuns, res.healed, res.halted], [4, 20, undefined, 3, [1605, 1607], [1604, 1605, 1607], [1596, 1597, 1598], [1608], undefined, undefined]);
    for (const skippedNum of [1596, 1597, 1598, 1599, 1606, 1608, 1609]) {
      assert.equal(calls.some((c) => c.url.endsWith(`/issues/${skippedNum}/comments`)), false, `#${skippedNum} must not be triggered`);
    }
    for (const skipHydrateId of ['I_1596', 'I_1597', 'I_1598', 'I_1599', 'I_1600', 'I_1606', 'I_1609']) {
      assert.ok(!hydratedIds.includes(skipHydrateId), `${skipHydrateId} must not be hydrated during sweep`);
    }

    // >100 issues & PRs (3 pages each): zero truncation, capped by maxLaunchesPerSweep=20
    const sIss = [...Array.from({ length: 80 }, (_, i) => mkN({ number: 2000 + i, status: 'In progress' })), ...Array.from({ length: 5 }, (_, i) => mkN({ number: 2080 + i, status: 'In review' })), ...Array.from({ length: 25 }, (_, i) => mkN({ number: 2100 + i, status: 'Backlog' }))];
    const sPrs = Array.from({ length: 105 }, (_, i) => ({ number: 5000 + i, headRefName: `agent/issue-${i < 80 ? 2000 + i : 3000 + i}`, headRepository: { nameWithOwner: REPO } }));
    const sById = new Map(sIss.map((n) => [n.id, n])), sCalls = [];
    const pg = (a, c, p) => { const o = c ? Number(String(c).slice(p.length)) : 0; return gPage(a.slice(o, o + 50), o + 50 < a.length, o + 50 < a.length ? `${p}${o + 50}` : null); };
    globalThis.fetch = mkBridgeFetch(sCalls, { graphql: (q, v) => (q.includes('issues(states: OPEN') ? gJson({ repository: { issues: pg(lean(sIss), v.after, 'i_') } }) : q.includes('pullRequests(states: OPEN') ? gJson({ repository: { pullRequests: pg(sPrs, v.after, 'p_') } }) : q.includes('nodes(ids: $ids)') ? gJson({ nodes: v.ids.map((id) => sById.get(id) ?? null) }) : q.includes('updateProjectV2ItemFieldValue') ? ((sById.get(String(v.item).replace(/^PVTI_/, ''))?.projectItems?.nodes?.[0] && (sById.get(String(v.item).replace(/^PVTI_/, '')).projectItems.nodes[0].fieldValueByName.optionId = v.option)), gJson({ updateProjectV2ItemFieldValue: { projectV2Item: { id: v.item } } })) : q.includes('node(id: $id)') ? gJson({ node: sById.get(v.id) ?? null }) : undefined) });
    const sR = await sweepUnblocked('ghs_sweep_scale', { nowMs });
    assert.deepEqual([sR.openTasks, sR.activeCount, sR.maxLaunchesPerSweep, sR.eligibleCount, sR.triggered, sCalls.some((c) => c.url.endsWith('/issues/2120/comments') || c.url.endsWith('/issues/2000/comments'))], [110, 105, 20, 25, Array.from({ length: 20 }, (_, i) => 2100 + i), false]);

    const concCalls = [];
    const concNode = mkN({ number: 1620, status: 'Backlog' });
    globalThis.fetch = mkBridgeFetch(concCalls, {
      graphql: (q, v) => {
        if (q.includes('issues(states: OPEN')) return gJson({ repository: { issues: gPage(lean([concNode])) } });
        if (q.includes('pullRequests(states: OPEN')) return gJson({ repository: { pullRequests: gPage([]) } });
        if (q.includes('nodes(ids: $ids)')) return gJson({ nodes: [concNode] });
        if (q.includes('node(id: $id)')) return gJson({ node: mkN({ number: 1620, status: 'Ready', comments: [botCmt(minsAgo(1), B_BOT, BC.runMarker)] }) });
      },
    });
    const concRes = await sweepUnblocked('ghs_sweep_token', { nowMs });
    assert.deepEqual([concRes.triggered, concCalls.some((c) => c.url.includes('/comments')), concCalls.filter((c) => String(c.body?.query ?? '').includes('updateProjectV2ItemFieldValue')).length], [[], false, 1]);
    globalThis.fetch = mkBridgeFetch([], { graphql: (q) => (q.includes('issues(states: OPEN') ? gJson({ repository: { issues: gPage([]) } }) : gJson({ repository: { pullRequests: gPage([], true, 'next_cur') } })) });
    const trunc = await sweepUnblocked('ghs_sweep_token', { nowMs });
    assert.deepEqual([trunc.skipped, trunc.reason], [true, 'truncated-snapshot']);
  } finally {
    globalThis.fetch = origFetch;
  }
});

test('project-bridge L-115 + L-117 event-driven unblocked-retry: non-halting pm-decomposed prerequisite close ignites once, resets cleanly, and never fires on timer sweep', async () => {
  const nowMs = Date.parse('2026-12-04T15:00:00Z');
  const minsAgo = (m) => new Date(nowMs - m * 60 * 1000).toISOString();
  const decompCmt = botCmt(minsAgo(85), W_BOT, '<!-- harness-v2:pm-decomposed prereq=#1700 --> Prerequisite Task #1700 filed.');
  const spoofDecompUser = { createdAt: minsAgo(85), author: { __typename: 'User', login: 'pycabbage' }, body: '<!-- harness-v2:pm-decomposed prereq=#1700 --> spoof' };
  const spoofDecompBot = botCmt(minsAgo(85), 'other-bot', '<!-- harness-v2:pm-decomposed prereq=#1700 --> spoof');

  assert.equal(inspectIssueComments(mkBridgeNode({ number: 1599, comments: [decompCmt] }), nowMs).hasPmDecomposed, true);
  assert.equal(inspectIssueComments(mkBridgeNode({ number: 1599, comments: [spoofDecompUser, spoofDecompBot] }), nowMs).hasPmDecomposed, false);
  const afterUnblocked = inspectIssueComments(
    mkBridgeNode({ number: 1599, comments: [decompCmt, botCmt(minsAgo(20), B_BOT, BC.unblockedRetryMarker)] }),
    nowMs,
  );
  assert.deepEqual([afterUnblocked.hasPmDecomposed, afterUnblocked.inFlightLease], [false, true]);

  const origFetch = globalThis.fetch;
  try {
    // 1. Timer sweepUnblocked() NEVER wakes a pm-decomposed task (strictly event-driven per L-115)
    const timerNode = mkBridgeNode({ number: 1599, status: 'Backlog', blockedBy: [{ state: 'CLOSED' }], comments: [decompCmt] });
    const timerCalls = [];
    globalThis.fetch = mkBridgeFetch(timerCalls, {
      graphql: (q) => {
        if (q.includes('issues(states: OPEN')) return gJson({ repository: { issues: gPage([timerNode]) } });
        if (q.includes('pullRequests(states: OPEN')) return gJson({ repository: { pullRequests: gPage([]) } });
        if (q.includes('nodes(ids: $ids)')) return gJson({ nodes: [timerNode] });
      },
    });
    const timerRes = await sweepUnblocked('ghs_sweep_token', { nowMs });
    assert.deepEqual([timerRes.triggered, timerCalls.some((c) => c.url.includes('/comments'))], [[], false]);

    // 2. Event-driven issues:closed on prerequisite #1700 promotes #1599 Backlog -> Ready and posts unblocked-retry (even with open PR),
    //    and ignites plain unblocked #1605 with runMarker, while skipping in-flight #1609!
    const sendWebhook = mkSignedWebhook(mkTestEnv('unblock-decomp-secret'));
    const decompReady = mkBridgeNode({ number: 1599, status: 'Backlog', blockedBy: [{ state: 'CLOSED' }], comments: [decompCmt] });
    const plainReady = mkBridgeNode({ number: 1605, status: 'Backlog', blockedBy: [{ state: 'CLOSED' }], comments: [] });
    const inFlight = mkBridgeNode({ number: 1609, status: 'Backlog', blockedBy: [{ state: 'CLOSED' }], comments: [decompCmt, botCmt(new Date(Date.now() - 20 * 60 * 1000).toISOString(), B_BOT, BC.unblockedRetryMarker)] });
    const wc = (m, b) => botCmt(minsAgo(m), W_BOT, b), pO = wc(30, `${BC.attemptPrOpenedPrefix} tier=primary --> P`), fB = `${BC.attemptFailedPrefix} tier=primary stage=judge --> f`, rC = botCmt(minsAgo(15), 'oc-pm-for-signature-studio', `${BC.llmReviewMarker} #1616 (1111111aaaa): x`), kC = wc(12, '<!-- harness-v2:restack-conflict pr=#121 --> c'), sC = wc(10, `${BC.startedMarker} r`), U = BC.unblockedRetryMarker;
    const mkIr = (number, comments, status = 'In review') => mkBridgeNode({ number, status, blockedBy: [{ state: 'CLOSED' }], comments });
    const inRevD = mkIr(1612, [decompCmt]), ns = [1612, 1613, 1614, 1615, 1616, 1617, 1618, 1619, 1620, 1621];
    const byId = new Map([decompReady, plainReady, inFlight, inRevD, mkIr(1613, []), mkIr(1614, [decompCmt, pO]), mkIr(1615, [decompCmt, pO, wc(20, fB)]), mkIr(1616, [decompCmt, pO, rC]), mkIr(1617, [sC, decompCmt], 'In progress'), mkIr(1618, [decompCmt, pO], 'Backlog'), mkIr(1619, [decompCmt, pO], 'Backlog'), mkIr(1620, [decompCmt, pO]), mkIr(1621, [decompCmt, pO, kC])].map((n) => [n.id, n]));
    const evCalls = [];
    globalThis.fetch = mkBridgeFetch(evCalls, {
      rest: (u) => {
        if (u.includes('/blocking')) return Response.json([1599, 1605, 1609, ...ns].map((n) => ({ number: n, node_id: `I_${n}`, state: 'open' })));
        const pm = /agent%2Fissue-(161[45689]|162[01])/.exec(u);
        if (pm) { const n = Number(pm[1]); return Response.json([{ number: n - 1500, state: 'open', head: { ref: `agent/issue-${n}`, sha: String(n % 10).repeat(40), repo: { full_name: REPO } } }]); }
        if (/\/pulls\/120$/.test(u)) return Response.json({ number: 120, mergeable: false, mergeable_state: 'dirty' });
        if (/\/pulls\/11[489]$/.test(u)) return Response.json({ number: 114, mergeable: true, mergeable_state: 'clean' });
        if (u.includes('/check-runs')) return Response.json({ check_runs: [u.includes('9'.repeat(40)) ? { name: 'Tier-0', status: 'completed', conclusion: 'failure' } : { name: 'Tier-0', status: 'in_progress', conclusion: null }] });
      },
      graphql: (q, v) => (q.includes('node(id: $id)') ? gJson({ node: byId.get(v.id) ?? null }) : emptySweepGql(q)),
    });
    const evRes = await sendWebhook('issues', { action: 'closed', repository: { full_name: REPO }, issue: { number: 1700, node_id: 'I_1700', state: 'closed' } });
    assert.deepEqual([evRes.status, acts(evRes)[1].promoted, acts(evRes)[1].triggered], [200, [1599, 1605, 1612, 1615, 1616, 1619, 1620, 1621], [1599, 1605, 1612, 1615, 1616, 1619, 1620, 1621]]);
    assert.deepEqual([1599, 1605, 1609, ...ns].map((n) => postedCmt(evCalls, n)?.body?.body), [U, BC.runMarker, undefined, U, undefined, undefined, U, U, undefined, undefined, U, U, U]);
    const rbCalls = [], finNode = mkIr(1617, [sC, decompCmt, wc(1, fB)]);
    globalThis.fetch = mkBridgeFetch(rbCalls, {
      rest: (u) => (u.includes('/blocking') ? Response.json([{ number: 1612, node_id: 'I_1612', state: 'open' }]) : u.includes('/1612/comments') ? new Response('e', { status: 502 }) : undefined),
      graphql: (q, v) => (q.includes('node(id: $id)') ? gJson({ node: v.id === 'I_1617' ? finNode : inRevD }) : emptySweepGql(q)),
    });
    const rbRes = await sendWebhook('issues', { action: 'closed', repository: { full_name: REPO }, issue: { number: 1700, node_id: 'I_1700', state: 'closed' } });
    assert.deepEqual([rbRes.status, rbRes.json.results[0].actions[1].errors[0].issue, rbCalls.filter((c) => c.body?.variables?.item === 'PVTI_I_1612' && c.body?.variables?.option).map((c) => c.body.variables.option)], [500, 1612, [BC.statusOptions.Ready, BC.statusOptions['In review']]]);
    const finRes = await sendWebhook('issue_comment', { action: 'created', repository: { full_name: REPO }, sender: { login: BC.workerBotLogin, type: 'Bot' }, issue: { number: 1617, node_id: 'I_1617', state: 'open', user: { login: 'pycabbage', type: 'User' }, type: { name: 'Task' } }, comment: { created_at: minsAgo(1), user: { login: BC.workerBotLogin, type: 'Bot' }, body: fB } });
    assert.deepEqual([finRes.status, postedCmt(rbCalls, 1617)?.body?.body], [200, BC.retryMarker]);
  } finally {
    globalThis.fetch = origFetch;
  }
});

test('project-bridge Invariant 2 stall elimination: attempt:failed auto-retry, llm-review In-progress race, dequeued conflict, CI failure recovery, and Rule 1 untyped skip', async () => {
  const sendWebhook = mkSignedWebhook(mkTestEnv('inv2-secret'));
  const nowIso = new Date().toISOString();
  const agoIso = (m) => new Date(Date.now() - m * 60 * 1000).toISOString();
  const failM = '<!-- harness-v2:attempt:failed tier=primary stage=agent -->';
  const prM = '<!-- harness-v2:attempt:pr-opened tier=primary -->';
  const origFetch = globalThis.fetch;
  try {
    for (const [mode, cmts, ok] of [
      ['normal', [botCmt(agoIso(15), W_BOT, `${BC.startedMarker} a1`), botCmt(nowIso, W_BOT, `${failM} f`)], true],
      ['graphql-lag', [botCmt(agoIso(15), W_BOT, `${BC.startedMarker} a1`)], true],
      ['attempt2-graphql-lag', [botCmt(agoIso(30), W_BOT, `${failM} a1`), botCmt(agoIso(29), B_BOT, BC.retryMarker), botCmt(agoIso(28), W_BOT, `${BC.startedMarker} a2`)], true],
      ['already-retried', [botCmt(agoIso(2), W_BOT, `${failM} f`), botCmt(agoIso(1), B_BOT, BC.retryMarker)], false],
    ]) {
      const calls = [];
      globalThis.fetch = mkBridgeFetch(calls, { graphql: (q) => (q.includes('node(id: $id)') ? gJson({ node: mkBridgeNode({ status: 'In review', comments: cmts }) }) : undefined) });
      const res = await sendWebhook('issue_comment', mkCmtEv({ login: BC.workerBotLogin, type: 'Bot' }, `${failM} Pipeline blocked`, { created_at: mode === 'already-retried' ? agoIso(2) : nowIso }));
      assert.equal(ok ? acts(res, 1)[0].triggered : acts(res, 1)[0].skipped, true, mode);
      assert.equal(postedCmt(calls)?.body?.body, ok ? BC.retryMarker : undefined, mode);
    }

    const [liveSha, staleSha] = ['a'.repeat(40), 'b'.repeat(40)];
    for (const [mode, cmts, isHuman, sha, status, extraNode, expectReason] of [
      ['llm-in-progress-finished', [botCmt(agoIso(20), W_BOT, `${BC.startedMarker} a1`), botCmt(agoIso(10), W_BOT, `${prM} PR`)], false, liveSha, 'In progress', {}, null],
      ['llm-in-flight-skip', [botCmt(agoIso(10), W_BOT, `${BC.startedMarker} live`)], false, liveSha, 'In progress', {}, 'in-flight-lease'],
      ['llm-stale-sha-skip', [botCmt(agoIso(20), W_BOT, `${BC.startedMarker} a1`), botCmt(agoIso(10), W_BOT, `${prM} PR`)], false, staleSha, 'In progress', {}, 'stale-review-sha'],
      ['human-in-progress-in-flight-skip', [botCmt(agoIso(10), W_BOT, `${BC.startedMarker} live`)], true, liveSha, 'In progress', {}, 'in-flight-lease'],
      ['human-in-progress-unverified-skip', [], true, liveSha, 'In progress', { commentsHasPrev: true }, 'unverified-comments'],
      ['human-in-progress-orphaned-sendback', [botCmt(agoIso(150), W_BOT, `${BC.startedMarker} stale`)], true, liveSha, 'In progress', {}, null],
      ['human-in-review-breaker-sendback', [botCmt(agoIso(10), W_BOT, `${prM} PR`)], true, liveSha, 'In review', {}, null],
      ['human-backlog-skip', [], true, liveSha, 'Backlog', {}, null],
      ['human-ready-skip', [], true, liveSha, 'Ready', {}, null],
    ]) {
      const calls = [];
      globalThis.fetch = mkBridgeFetch(calls, {
        rest: (u) => (u.endsWith('/pulls/1640') ? Response.json({ number: 1640, state: 'open', head: { sha: liveSha, repo: { full_name: REPO } } }) : undefined),
        graphql: (q) => (q.includes('comments(last:') ? gJson({ node: mkBridgeNode({ status, comments: cmts, ...extraNode }) }) : undefined),
      });
      const res = await sendWebhook('issue_comment', isHuman ? mkCmtEv({ login: 'pycabbage', type: 'User' }, 'human note', { user: { login: 'pycabbage', type: 'User' } }) : mkCmtEv({ login: BC.reviewBotLogin, type: 'Bot' }, `${BC.llmReviewMarker} PR #1640 (${sha.slice(0, 12)}): fix`));
      const posted = postedCmt(calls);
      const expectSent = mode === 'llm-in-progress-finished' || mode === 'human-in-progress-orphaned-sendback' || mode === 'human-in-review-breaker-sendback';
      assert.equal(Boolean(posted), expectSent, mode);
      assert.equal(
        expectSent ? posted.body.body : acts(res)[0].skipped,
        mode === 'llm-in-progress-finished' ? BC.llmSendbackMarker : expectSent ? BC.sendbackMarker : true,
        mode,
      );
      if (expectReason !== null) assert.equal(acts(res)[0].reason, expectReason, mode);
    }

    globalThis.fetch = mkBridgeFetch([], { graphql: (q) => (q.includes('issue(number: $number)') ? gJson({ repository: { issue: mkBridgeNode({ number: 1597, status: 'In progress', comments: [botCmt(agoIso(10), W_BOT, `${BC.startedMarker} live`)] }) } }) : emptySweepGql(q)) });
    const reqA = acts(await sendWebhook('pull_request', mkPrEv('closed')))[0];
    assert.deepEqual([reqA.skipped, reqA.reason], [true, 'in-flight-lease']);

    // L-117: closing an unmerged PR always requeues to Backlog cleanly (zero cap/halt)
    const reqC = [];
    globalThis.fetch = mkBridgeFetch(reqC, { graphql: (q) => (q.includes('issue(number: $number)') ? gJson({ repository: { issue: mkBridgeNode({ number: 1597, status: 'In review', comments: Array.from({ length: 5 }, (_, i) => botCmt(agoIso(100 - i * 15), B_BOT, BC.requeueMarker)) }) } }) : emptySweepGql(q)) });
    const reqU = acts(await sendWebhook('pull_request', mkPrEv('closed')))[0];
    assert.deepEqual([reqU.status, reqU.halted, postedCmt(reqC)?.body?.body], ['Backlog', undefined, BC.requeueMarker]);

    for (const [mode, cmts] of [
      ['recover', [botCmt(agoIso(25), W_BOT, `${BC.startedMarker} a1`), botCmt(agoIso(15), W_BOT, `${prM} PR`)]],
      ['cooldown-5m', [botCmt(agoIso(3), B_BOT, BC.mergeConflictMarker), botCmt(agoIso(2), W_BOT, `${prM} PR`)]],
      ['in-flight', [botCmt(agoIso(10), W_BOT, `${BC.startedMarker} run`)]],
    ]) {
      const calls = [];
      globalThis.fetch = mkBridgeFetch(calls, { graphql: (q) => (q.includes('issue(number: $number)') ? gJson({ repository: { issue: mkBridgeNode({ status: 'In review', comments: cmts }) } }) : undefined) });
      const res = await sendWebhook('pull_request', mkPrEv('dequeued'));
      const posted = postedCmt(calls);
      assert.equal(Boolean(posted), mode === 'recover', mode);
      assert.equal(mode === 'recover' ? posted.body.body : acts(res)[0].skipped, mode === 'recover' ? BC.mergeConflictMarker : true, mode);
    }

    const [sha1, sha2, sha3] = ['1'.repeat(40), '2'.repeat(40), '3'.repeat(40)];
    const ciM = (s) => `<!-- project-bridge:run:ci-failure sha=${s} -->`;
    const cr = (name, conclusion = 'failure') => ({ name, conclusion });
    const ciRuns = {
      llm: [cr('LLM Code Review'), cr('Submit LLM Review Verdict')],
      prev: [cr('Deploy PR Worker Preview (app-only, no production R2 writes)')],
      amg: [cr('Auto-Merge Gate (app-ci)')],
      t0: [cr('Tier-0 Fast Gate (<3m, App Build + Guards + Diff Review)')],
    };
    const R_BOT = 'oc-pm-for-signature-studio';
    const manyCi = Array.from({ length: 10 }, (_, i) => botCmt(agoIso(120 - i * 5), B_BOT, ciM(`${(i + 4).toString(16)}`.repeat(40))));
    for (const [mode, sha, cmts, runs, prSha, expectKind] of [
      ['trigger-ci-fail', sha1, [botCmt(agoIso(15), W_BOT, `${prM} PR`)], ciRuns.t0, sha1, 'ci'],
      ['already-retried-sha', sha1, [botCmt(agoIso(20), B_BOT, ciM(sha1)), botCmt(agoIso(10), W_BOT, `${prM} PR`)], ciRuns.t0, sha1, 'skip'],
      ['unlimited-new-sha-retries', sha3, [...manyCi, botCmt(agoIso(10), W_BOT, `${prM} PR`)], ciRuns.t0, sha3, 'ci'],
      ['cross-sha-limit-llm-review-handled', sha3, [...manyCi, botCmt(agoIso(10), W_BOT, `${prM} PR`), botCmt(agoIso(8), R_BOT, `${BC.llmReviewMarker} PR #1640 (${sha3.slice(0, 12)}): fix`)], ciRuns.t0, sha3, 'skip'],
      ['llm-review-only-skip', sha1, [botCmt(agoIso(15), W_BOT, `${prM} PR`), botCmt(agoIso(12), R_BOT, `${BC.llmReviewMarker} PR #1640 (${sha1.slice(0, 12)}): fix`)], ciRuns.llm, sha1, 'skip'],
      ['preview-deploy-only-skip', sha1, [botCmt(agoIso(15), W_BOT, `${prM} PR`)], ciRuns.prev, sha1, 'skip'],
      ['auto-merge-gate-only-skip', sha1, [botCmt(agoIso(15), W_BOT, `${prM} PR`)], ciRuns.amg, sha1, 'skip'],
      ['stale-pr-sha-skip', sha1, [botCmt(agoIso(15), W_BOT, `${prM} PR`)], ciRuns.t0, sha2, 'skip'],
    ]) {
      const calls = [];
      globalThis.fetch = mkBridgeFetch(calls, {
        rest: (u) => (u.includes(`/commits/${sha}/pulls`) ? Response.json([{ number: 1640, state: 'open', draft: false, head: { ref: 'agent/issue-1597', sha: prSha, repo: { id: 1, full_name: REPO } }, base: { ref: 'main', repo: { id: 1, full_name: REPO } } }]) : u.includes('/check-suites/888/check-runs') ? Response.json({ check_runs: runs }) : undefined),
        graphql: (q) => (q.includes('issue(number: $number)') ? gJson({ repository: { issue: mkBridgeNode({ status: 'In review', comments: cmts }) } }) : undefined),
      });
      const res = await sendWebhook('check_suite', { action: 'completed', repository: { full_name: REPO }, check_suite: { id: 888, app: { slug: 'github-actions' }, conclusion: 'failure', head_branch: 'agent/issue-1597', head_sha: sha, pull_requests: [] } });
      const posted = postedCmt(calls);
      if (expectKind === 'ci') {
        assert.equal(posted?.body?.body, ciM(sha), mode);
      } else {
        assert.equal(posted, undefined, mode);
        assert.equal(acts(res)[0].skipped, true, mode);
        if (mode === 'cross-sha-limit-llm-review-handled') assert.equal(acts(res)[0].reason, 'llm-review-handled', mode);
      }
    }

    const raceCalls = [];
    const wave = [1605, 1610, 1611, 1612, 1613, 1614, 1615].map((n) => mkBridgeNode({ number: n, status: 'Backlog' }));
    const waveById = new Map(wave.map((n) => [n.id, n]));
    globalThis.fetch = mkBridgeFetch(raceCalls, {
      rest: (u) => (u.includes('/dependencies/blocking') ? Response.json([{ number: 1605, node_id: 'I_1605', state: 'open' }]) : undefined),
      graphql: (q, v) => {
        if (q.includes('updateProjectV2ItemFieldValue')) {
          const nd = waveById.get(String(v.item).replace(/^PVTI_/, ''));
          if (nd?.projectItems?.nodes?.[0]) nd.projectItems.nodes[0].fieldValueByName.optionId = v.option;
          return gJson({ updateProjectV2ItemFieldValue: { projectV2Item: { id: v.item } } });
        }
        return q.includes('node(id: $id)') ? gJson({ node: waveById.get(v.id) ?? null }) : q.includes('nodes(ids: $ids)') ? gJson({ nodes: v.ids.map((id) => waveById.get(id) ?? null) }) : q.includes('issues(states: OPEN') ? gJson({ repository: { issues: gPage(wave) } }) : emptySweepGql(q);
      },
    });
    const raceRes = await sendWebhook('issues', { action: 'closed', repository: { full_name: REPO }, issue: { number: 1596, node_id: 'I_1596', state: 'closed' } });
    assert.deepEqual([raceRes.status, acts(raceRes)[1].triggered, acts(raceRes)[2].activeCount, acts(raceRes)[2].triggered, raceCalls.filter((c) => c.method === 'POST' && c.url.endsWith('/issues/1605/comments')).length], [200, [1605], 1, [1610, 1611, 1612, 1613, 1614, 1615], 1]);

    const r1Calls = [];
    globalThis.fetch = mkBridgeFetch(r1Calls, { graphql: () => gJson({ node: mkBridgeNode({ number: 1650, type: null, status: 'Ready' }) }) });
    const r1Res = await sendWebhook('projects_v2_item', { action: 'edited', sender: { login: 'pycabbage', type: 'User' }, projects_v2_item: { project_node_id: BC.projectId, content_type: 'Issue', content_node_id: 'I_1650', archived_at: null }, changes: { field_value: { field_node_id: BC.statusFieldId, from: { id: BC.statusOptions.Backlog }, to: { id: BC.statusOptions.Ready } } } });
    assert.deepEqual([acts(r1Res)[0].skipped, r1Calls.some((c) => c.url.includes('/comments'))], [true, false]);
  } finally {
    globalThis.fetch = origFetch;
  }
});

test('project-bridge Wave 2B event-chain hardening: CodeQL safety net, 5 CI dead-ends, Lamport handshake, restack-conflict, Rule 1/3/5/8 guards, parallel reads', async () => {
  const sendWebhook = mkSignedWebhook(mkTestEnv('wave2b-secret'));
  const sendKsOn = mkSignedWebhook(mkTestEnv('wave2b-ks-secret', async () => 'on'));
  const nowIso = new Date().toISOString();
  const agoIso = (m) => new Date(Date.now() - m * 60 * 1000).toISOString();
  const prM = '<!-- harness-v2:attempt:pr-opened tier=primary -->';
  const R_BOT = 'oc-pm-for-signature-studio';
  const shaA = 'a'.repeat(40);
  const shaB = 'b'.repeat(40);
  const origFetch = globalThis.fetch;

  try {
    // 1. P0-2 + Wave 4B L-111: CodeQL-last safety net on linked Issue #N after paginated commit check-runs quiet guard
    assert.ok(BC.nonBlockingCheckPrefixes.includes('Auto-Merge Gate'));
    const ok = (id, name, conclusion = 'success', status = 'completed') => ({ id, name, status, conclusion });
    assert.deepEqual([
      inspectCommitChecksForRecheck([]),
      inspectCommitChecksForRecheck([ok(1, 'LLM Code Review', 'failure'), ok(2, 'LLM Code Review'), ok(3, 'Tier-0 Fast Gate'), ok(4, 'CodeQL'), ok(5, 'Auto-Merge Gate (app-ci)', 'failure'), ok(6, 'Deploy PR Worker Preview', null, 'in_progress'), ok(7, 'Tier-1 E2E (${{ matrix.shard }})', 'cancelled')]),
      inspectCommitChecksForRecheck([ok(1, 'Tier-0 Fast Gate', null, 'in_progress'), ok(2, 'CodeQL')]),
      inspectCommitChecksForRecheck([ok(1, 'Tier-0 Fast Gate', 'failure'), ok(2, 'CodeQL')]),
    ], ['checks-pending', 'ready', 'checks-pending', 'checks-failing']);
    const okC = [ok(10, 'Tier-0 Fast Gate'), ok(11, 'LLM Code Review'), ok(12, 'CodeQL'), ok(13, 'Auto-Merge Gate (app-ci)', 'failure')];
    const okP1 = Array.from({ length: 100 }, (_, i) => ok(i + 1, `C${i}`));
    const rPr = { number: 1640, state: 'open', draft: false, auto_merge: null, head: { ref: 'agent/issue-1597', sha: shaA, repo: { id: 1, full_name: REPO } }, base: { ref: 'main', repo: { id: 1, full_name: REPO } } };
    const rMk = `<!-- project-bridge:auto-merge:recheck pr=#1640 sha=${shaA} -->`;
    for (const [mode, prData, checkRunPages, issueComments, rawPrs, expectPosted, expectReason] of [
      ['paginated-post', rPr, [okP1, okC], [{ user: { login: 'pycabbage', type: 'User' }, body: rMk }], [], true, null],
      ['early-pending', rPr, [[...okC, ok(20, 'Tier-1 E2E', null, 'in_progress')]], [], [], false, 'checks-pending'],
      ['failing-check', rPr, [[...okC, ok(21, 'Tier-1 Perf Gate', 'failure')]], [], [], false, 'checks-failing'],
      ['non-array-runs', rPr, [{ unexpected: true }], [], [], false, 'unverified-check-runs'],
      ['dedupe', rPr, [okC], [{ user: { login: BC.botLogin, type: 'Bot' }, body: rMk }], [{ number: 1640, head: { ref: 'agent/issue-1597', sha: shaA, repo: { id: 1 } }, base: { ref: 'main', repo: { id: 1 } } }], false, 'already-rechecked'],
      ['armed', { ...rPr, auto_merge: { merge_method: 'merge' } }, [okC], [], [], false, 'auto-merge-armed'],
      ['stacked', { ...rPr, base: { ref: 'agent/issue-1596', repo: { id: 1, full_name: REPO } } }, [okC], [], [], false, 'no-matching-pr'],
      ['non-array-cmts', rPr, [okC], { unexpected: true }, [], false, 'unverified-issue-comments'],
    ]) {
      const calls = [];
      globalThis.fetch = mkBridgeFetch(calls, {
        rest: (u) => {
          if (u.includes(`/commits/${shaA}/check-runs`)) { const p = checkRunPages[Number((/[?&]page=(\d+)/.exec(u) ?? [, '1'])[1]) - 1] ?? []; return Response.json(Array.isArray(p) ? { check_runs: p } : p); }
          if (u.includes(`/commits/${shaA}/pulls`)) return Response.json([{ ...prData, auto_merge: undefined }]);
          if (u.endsWith('/pulls/1640')) return Response.json(prData);
          if (u.includes('/issues/1597/comments?')) return Response.json(issueComments);
        },
      });
      const res = await sendWebhook('check_suite', { action: 'completed', repository: { full_name: REPO }, check_suite: { id: 901, app: { slug: 'github-advanced-security' }, conclusion: 'success', head_branch: 'agent/issue-1597', head_sha: shaA, pull_requests: rawPrs } });
      assert.deepEqual([res.status, res.json.results[0].rule, postedCmt(calls, 1640)], [200, 'agent-codeql-automerge-recheck', undefined], mode);
      const posted = postedCmt(calls, 1597);
      assert.deepEqual(expectPosted ? [posted?.body?.body, calls.some((c) => c.method === 'GET' && c.url.endsWith('/pulls/1640'))] : [posted, acts(res)[0].skipped, acts(res)[0].reason], expectPosted ? [rMk, true] : [undefined, true, expectReason], mode);
      if (mode === 'early-pending') assert.equal(calls.some((c) => c.url.includes('/pulls/')), false);
    }
    const ksCodeqlCalls = [];
    globalThis.fetch = mkBridgeFetch(ksCodeqlCalls, {
      rest: (u) => {
        if (u.includes(`/commits/${shaA}/check-runs`)) return Response.json({ check_runs: okC });
        if (u.includes(`/commits/${shaA}/pulls`)) return Response.json([rPr]);
        if (u.endsWith('/pulls/1640')) return Response.json(rPr);
        if (u.includes('/issues/1597/comments?')) return Response.json([]);
        if (u.includes('/pulls/1640/reviews')) return Response.json([{ user: { login: BC.reviewBotLogin, type: 'Bot' }, state: 'APPROVED', commit_id: shaA }]);
      },
      graphql: (q) => (q.includes('issue(number: $number)') ? gJson({ repository: { issue: mkBridgeNode({ status: 'In review' }) } }) : undefined),
    });
    const ksCodeqlRes = await sendKsOn('check_suite', {
      action: 'completed',
      repository: { full_name: REPO },
      check_suite: { id: 902, app: { slug: 'github-advanced-security' }, conclusion: 'success', head_branch: 'agent/issue-1597', head_sha: shaA, pull_requests: [] },
    });
    assert.deepEqual([ksCodeqlRes.json.killSwitch, acts(ksCodeqlRes)[0].status, acts(ksCodeqlRes)[0].killSwitchPreserved, postedCmt(ksCodeqlCalls, 1597)], [true, 'Ready', true, undefined]);

    // Dependabot check_suite success on github-advanced-security + partial rawPrs fallback
    const depCalls = [];
    const depPr = { number: 1645, state: 'open', draft: false, user: { login: BC.dependabotLogin }, head: { ref: 'dependabot/npm/vite', sha: shaA, repo: { id: 1, full_name: REPO } }, base: { ref: 'main', repo: { id: 1, full_name: REPO } } };
    globalThis.fetch = mkBridgeFetch(depCalls, {
      rest: (u) => (u.includes(`/commits/${shaA}/pulls`) ? Response.json([depPr]) : undefined),
    });
    const depRes = await sendWebhook('check_suite', {
      action: 'completed',
      repository: { full_name: REPO },
      check_suite: { id: 903, app: { slug: 'github-advanced-security' }, conclusion: 'success', head_branch: 'dependabot/npm/vite', head_sha: shaA, pull_requests: [{ number: 1645 }] },
    });
    assert.deepEqual([depRes.json.results[0].rule, postedCmt(depCalls, 1645)?.body?.body], ['dependabot-check-suite-recheck', `<!-- project-bridge:dependabot:recheck ${shaA} -->`]);

    // 2. P0-3: CodeQL / Analyze (refs/pull/) / timed_out / partial rawPrs / pr-review crash 1x rerun & 2nd-crash breaker
    const agentPr = { number: 1640, state: 'open', draft: false, head: { ref: 'agent/issue-1597', sha: shaA, repo: { id: 1, full_name: REPO } }, base: { ref: 'main', repo: { id: 1, full_name: REPO } } };
    for (const [mode, slug, conclusion, headBranch, rawPrs, runs, prObj, expectCi] of [
      ['codeql-ghas-failure', 'github-advanced-security', 'failure', 'agent/issue-1597', [{ number: 999, head: { ref: 'other', sha: shaA, repo: { id: 1 } }, base: { ref: 'main', repo: { id: 1 } } }], [{ name: 'CodeQL', conclusion: 'failure' }], agentPr, true],
      ['codeql-analyze-refs-pull-failure', 'github-actions', 'failure', 'refs/pull/1640/head', [], [{ name: 'Analyze (javascript-typescript)', conclusion: 'failure' }], agentPr, true],
      ['non-agent-refs-pull-skipped', 'github-actions', 'failure', 'refs/pull/1641/head', [], [{ name: 'Analyze (rust)', conclusion: 'failure' }], { ...agentPr, number: 1641, head: { ...agentPr.head, ref: 'harness/manual-pr' } }, false],
      ['timed-out-tier1-failure', 'github-actions', 'timed_out', 'agent/issue-1597', [], [{ name: 'Tier-1 E2E', conclusion: 'timed_out' }], agentPr, true],
      ['startup-failure-triggers', 'github-actions', 'startup_failure', 'agent/issue-1597', [], [{ name: 'Tier-0 Fast Gate', conclusion: 'startup_failure' }], agentPr, true],
    ]) {
      const calls = [];
      globalThis.fetch = mkBridgeFetch(calls, {
        rest: (u) => {
          if (u.includes(`/commits/${shaA}/pulls`)) return Response.json([prObj]);
          if (u.includes('/check-suites/910/check-runs')) return Response.json({ check_runs: runs });
        },
        graphql: (q) => (q.includes('issue(number: $number)') ? gJson({ repository: { issue: mkBridgeNode({ status: 'In review', comments: [botCmt(agoIso(15), W_BOT, `${prM} PR`)] }) } }) : undefined),
      });
      const res = await sendWebhook('check_suite', {
        action: 'completed',
        repository: { full_name: REPO },
        check_suite: { id: 910, app: { slug }, conclusion, head_branch: headBranch, head_sha: shaA, pull_requests: rawPrs },
      });
      const posted = postedCmt(calls, 1597);
      assert.equal(Boolean(posted), expectCi, mode);
      if (expectCi) assert.equal(posted.body.body, `<!-- project-bridge:run:ci-failure sha=${shaA} -->`, mode);
      else assert.equal(acts(res)[0].skipped, true, mode);
    }

    // P0-3 + Wave 4B: pr-review crash rerun on linked Issue #N with 120s cooldown (zero PR POSTs, never halts)
    const rrMk = `<!-- project-bridge:pr-review:rerun pr=#1640 sha=${shaA} -->`;
    const rrI = inspectIssueComments(mkBridgeNode({ comments: [botCmt(agoIso(5), B_BOT, rrMk)] }));
    assert.deepEqual([rrI.latestPrReviewRerunMs.has(`1640:${shaA}`), rrI.hasAnyRunSignal, rrI.leaseActive, rrI.inFlightLease, inspectIssueComments(mkBridgeNode({ comments: [botCmt(agoIso(10), B_BOT, rrMk), botCmt(agoIso(5), B_BOT, BC.sendbackMarker)] })).latestPrReviewRerunMs.size], [true, false, false, false, 0]);
    const rev = (sha) => ({ user: { login: BC.reviewBotLogin, type: 'Bot' }, state: 'CHANGES_REQUESTED', commit_id: sha });
    for (const [m, reviews, extraC, expectRun, expectSkip] of [
      ['review-present', [rev(shaA)], [], false, 'llm-review-handled'],
      ['non-array-rev', { unexpected: true }, [], false, 'unverified-reviews'],
      ['first-rerun', [rev(shaB)], [{ createdAt: agoIso(0.5), author: { __typename: 'User', login: 'pycabbage' }, body: rrMk }], true, null],
      ['cooldown-skip', [], [botCmt(agoIso(1), B_BOT, rrMk)], false, 'pr-review-rerun-cooldown'],
      ['after-cooldown', [], [botCmt(agoIso(3), B_BOT, rrMk)], true, null],
    ]) {
      const calls = [];
      globalThis.fetch = mkBridgeFetch(calls, {
        rest: (u) => (u.includes(`/commits/${shaA}/pulls`) ? Response.json([agentPr]) : u.includes('/check-suites/911/check-runs') ? Response.json({ check_runs: [{ name: 'LLM Code Review', conclusion: 'failure' }] }) : u.includes('/pulls/1640/reviews') ? Response.json(reviews) : undefined),
        graphql: (q) => (q.includes('issue(number: $number)') ? gJson({ repository: { issue: mkBridgeNode({ status: 'In review', comments: [botCmt(agoIso(15), W_BOT, `${prM} PR`), ...extraC] }) } }) : undefined),
      });
      const res = await sendWebhook('check_suite', { action: 'completed', repository: { full_name: REPO }, check_suite: { id: 911, app: { slug: 'github-actions' }, conclusion: 'failure', head_branch: 'agent/issue-1597', head_sha: shaA, pull_requests: [] } });
      assert.deepEqual([postedCmt(calls, 1640), ...(expectRun ? [postedCmt(calls, 1597)?.body?.body, acts(res)[0].prReviewRerun] : [postedCmt(calls, 1597), acts(res)[0].skipped, acts(res)[0].reason])], [undefined, ...(expectRun ? [rrMk, true] : [undefined, true, expectSkip])], m);
    }

    // 3. P0-4: Lamport two-writer handshake on agent-finished-in-review (attempt:pr-opened)
    for (const [mode, cmts, prOverride, openPrs, expectFlush, expectReason] of [
      ['no-pending-review', [botCmt(agoIso(10), W_BOT, `${BC.startedMarker} s`), botCmt(nowIso, W_BOT, `${prM} PR`)], {}, [], false, 'no-pending-llm-review'],
      ['pending-review-flushes', [botCmt(agoIso(10), W_BOT, `${BC.startedMarker} s`), botCmt(agoIso(2), R_BOT, `${BC.llmReviewMarker} PR #1640 (${shaA.slice(0, 12)}): fix`), botCmt(nowIso, W_BOT, `${prM} PR`)], {}, [], true, null],
      ['pending-review-graphql-lag-flushes', [botCmt(agoIso(10), W_BOT, `${BC.startedMarker} s`), botCmt(agoIso(2), R_BOT, `${BC.llmReviewMarker} PR #1640 (${shaA.slice(0, 12)}): fix`)], {}, [], true, null],
      ['pending-review-stale-sha-skips', [botCmt(agoIso(10), W_BOT, `${BC.startedMarker} s`), botCmt(agoIso(2), R_BOT, `${BC.llmReviewMarker} PR #1640 (${shaB.slice(0, 12)}): old`), botCmt(nowIso, W_BOT, `${prM} PR`)], {}, [], false, 'stale-review-sha'],
      ['pending-review-draft-pr-skips', [botCmt(agoIso(10), W_BOT, `${BC.startedMarker} s`), botCmt(agoIso(2), R_BOT, `${BC.llmReviewMarker} PR #1640 (${shaA.slice(0, 12)}): fix`), botCmt(nowIso, W_BOT, `${prM} PR`)], { draft: true }, [], false, 'stale-review-sha'],
      ['pending-review-wrong-branch-skips', [botCmt(agoIso(10), W_BOT, `${BC.startedMarker} s`), botCmt(agoIso(2), R_BOT, `${BC.llmReviewMarker} PR #1640 (${shaA.slice(0, 12)}): fix`), botCmt(nowIso, W_BOT, `${prM} PR`)], { head: { ...agentPr.head, ref: 'agent/issue-9999' } }, [], false, 'stale-review-sha'],
      ['already-sent-back-skips', [botCmt(agoIso(10), W_BOT, `${BC.startedMarker} s`), botCmt(agoIso(5), R_BOT, `${BC.llmReviewMarker} PR #1640 (${shaA.slice(0, 12)}): fix`), botCmt(agoIso(4), B_BOT, BC.llmSendbackMarker), botCmt(nowIso, W_BOT, `${prM} PR`)], {}, [], false, 'no-pending-llm-review'],
      ['review-before-started-skips', [botCmt(agoIso(20), R_BOT, `${BC.llmReviewMarker} PR #1640 (${shaA.slice(0, 12)}): old`), botCmt(agoIso(10), W_BOT, `${BC.startedMarker} s`), botCmt(nowIso, W_BOT, `${prM} PR`)], {}, [], false, 'no-pending-llm-review'],
      ['pending-review-no-sha-checks-open-pr', [botCmt(agoIso(10), W_BOT, `${BC.startedMarker} s`), botCmt(agoIso(2), R_BOT, `${BC.llmReviewMarker} fix`), botCmt(nowIso, W_BOT, `${prM} PR`)], {}, [agentPr], true, null],
      ['pending-review-no-sha-no-open-pr-skips', [botCmt(agoIso(10), W_BOT, `${BC.startedMarker} s`), botCmt(agoIso(2), R_BOT, `${BC.llmReviewMarker} fix`), botCmt(nowIso, W_BOT, `${prM} PR`)], {}, [], false, 'no-open-agent-pr'],
    ]) {
      const calls = [];
      globalThis.fetch = mkBridgeFetch(calls, {
        rest: (u) => {
          if (u.endsWith('/pulls/1640')) return Response.json({ ...agentPr, ...prOverride });
          if (u.includes('/pulls?state=open')) return Response.json(openPrs);
        },
        graphql: (q) => (q.includes('node(id: $id)') ? gJson({ node: mkBridgeNode({ status: 'In review', comments: cmts }) }) : undefined),
      });
      const res = await sendWebhook('issue_comment', mkCmtEv({ login: BC.workerBotLogin, type: 'Bot' }, `${prM} PR opened`, { created_at: nowIso }));
      assert.equal(acts(res)[0].status, 'In review', mode);
      const posted = postedCmt(calls, 1597);
      assert.equal(Boolean(posted), expectFlush, mode);
      if (expectFlush) {
        assert.equal(posted.body.body, BC.llmSendbackMarker, mode);
        assert.deepEqual([acts(res)[1].triggered, acts(res)[1].status], [true, 'In progress'], mode);
      } else {
        assert.deepEqual([acts(res)[1].skipped, acts(res)[1].reason], [true, expectReason], mode);
      }
    }
    const ksPrOpenCalls = [];
    globalThis.fetch = mkBridgeFetch(ksPrOpenCalls, {
      rest: (u) => (u.endsWith('/pulls/1640') ? Response.json(agentPr) : undefined),
      graphql: (q) => (q.includes('node(id: $id)') ? gJson({ node: mkBridgeNode({ status: 'In review', comments: [botCmt(agoIso(10), W_BOT, `${BC.startedMarker} s`), botCmt(agoIso(2), R_BOT, `${BC.llmReviewMarker} PR #1640 (${shaA.slice(0, 12)}): fix`), botCmt(nowIso, W_BOT, `${prM} PR`)] }) }) : undefined),
    });
    const ksPrOpenRes = await sendKsOn('issue_comment', mkCmtEv({ login: BC.workerBotLogin, type: 'Bot' }, `${prM} PR opened`, { created_at: nowIso }));
    assert.deepEqual([acts(ksPrOpenRes)[0].status, acts(ksPrOpenRes)[1].status, acts(ksPrOpenRes)[1].killSwitchPreserved, ksPrOpenCalls.some((c) => c.method === 'POST' && c.url.includes('/comments'))], ['In review', 'Ready', true, false]);

    // 4. P1-1 part 1: MANUAL dequeue ignored (0 fetches)
    const manualDeqCalls = [];
    globalThis.fetch = mkBridgeFetch(manualDeqCalls);
    const manualDeqRes = await sendWebhook('pull_request', { ...mkPrEv('dequeued'), reason: 'MANUAL' });
    assert.deepEqual([manualDeqRes.json.matched, manualDeqCalls.length], [[], 0]);

    // 5. P1-3 part 2: restack-conflict comment recovery
    for (const [mode, prObj, cmts, expectTriggered, expectReason] of [
      ['restack-triggers', agentPr, [botCmt(agoIso(20), W_BOT, `${prM} PR`)], true, null],
      ['restack-stale-pr', { ...agentPr, state: 'closed' }, [botCmt(agoIso(20), W_BOT, `${prM} PR`)], false, 'stale-restack-pr'],
      ['restack-in-flight', agentPr, [botCmt(agoIso(5), W_BOT, `${BC.startedMarker} live`)], false, 'in-flight-lease'],
      ['restack-cooldown', agentPr, [botCmt(agoIso(2), B_BOT, BC.mergeConflictMarker), botCmt(agoIso(1), W_BOT, `${prM} PR`)], false, 'merge-conflict-cooldown'],
    ]) {
      const calls = [];
      globalThis.fetch = mkBridgeFetch(calls, {
        rest: (u) => (u.endsWith('/pulls/1640') ? Response.json(prObj) : undefined),
        graphql: (q) => (q.includes('node(id: $id)') ? gJson({ node: mkBridgeNode({ status: 'In review', comments: cmts }) }) : undefined),
      });
      const res = await sendWebhook('issue_comment', mkCmtEv({ login: BC.workerBotLogin, type: 'Bot' }, '<!-- harness-v2:restack-conflict pr=#1640 --> Rebase conflict'));
      const posted = postedCmt(calls, 1597);
      assert.equal(Boolean(posted), expectTriggered, mode);
      if (expectTriggered) assert.equal(posted.body.body, BC.mergeConflictMarker, mode);
      else assert.deepEqual([acts(res)[0].skipped, acts(res)[0].reason], [true, expectReason], mode);
    }
    const ksRestackCalls = [];
    globalThis.fetch = mkBridgeFetch(ksRestackCalls, {
      rest: (u) => (u.endsWith('/pulls/1640') ? Response.json(agentPr) : undefined),
      graphql: (q) => (q.includes('node(id: $id)') ? gJson({ node: mkBridgeNode({ status: 'In review', comments: [botCmt(agoIso(20), W_BOT, `${prM} PR`)] }) }) : undefined),
    });
    const ksRestackRes = await sendKsOn('issue_comment', mkCmtEv({ login: BC.workerBotLogin, type: 'Bot' }, '<!-- harness-v2:restack-conflict pr=#1640 --> Rebase conflict'));
    assert.deepEqual([ksRestackRes.json.killSwitch, acts(ksRestackRes)[0].status, acts(ksRestackRes)[0].killSwitchPreserved, postedCmt(ksRestackCalls, 1597)], [true, 'Ready', true, undefined]);

    // 6. P1-4: Rule 1 (project-ready-start) open-agent-pr guard; Rule 8 open-agent-pr guard (non-decomposed vs pm-decomposed)
    const r1Ev = { action: 'edited', sender: { login: 'pycabbage', type: 'User' }, projects_v2_item: { project_node_id: BC.projectId, content_type: 'Issue', content_node_id: 'I_1597', archived_at: null }, changes: { field_value: { field_node_id: BC.statusFieldId, from: { id: BC.statusOptions.Backlog }, to: { id: BC.statusOptions.Ready } } } };
    for (const [mode, cmts, openPrs, expectReason] of [
      ['rule1-in-flight-skip', [botCmt(agoIso(10), W_BOT, `${BC.startedMarker} run`)], [], 'in-flight-lease'],
      ['rule1-open-pr-skip', [], [agentPr], 'open-agent-pr'],
    ]) {
      const calls = [];
      globalThis.fetch = mkBridgeFetch(calls, {
        rest: (u) => (u.includes('/pulls?state=open') ? Response.json(openPrs) : undefined),
        graphql: (q) => (q.includes('node(id: $id)') ? gJson({ node: mkBridgeNode({ status: 'Ready', comments: cmts }) }) : undefined),
      });
      const res = await sendWebhook('projects_v2_item', r1Ev);
      assert.deepEqual([acts(res)[0].skipped, acts(res)[0].reason, postedCmt(calls, 1597)], [true, expectReason, undefined], mode);
    }

    // Rule 8 unblock-ready: skips non-decomposed with open PR (#1605), still triggers pm-decomposed needing recovery with open PR (#1606),
    // and preserves deterministic order across out-of-order parallel reads (#1607, #1608)
    const u1605 = mkBridgeNode({ number: 1605, status: 'Backlog', blockedBy: [{ state: 'CLOSED' }] });
    const u1606 = mkBridgeNode({ number: 1606, status: 'Backlog', blockedBy: [{ state: 'CLOSED' }], comments: [botCmt(agoIso(26), W_BOT, `${BC.attemptFailedPrefix} tier=primary stage=judge --> fail`), botCmt(agoIso(25), W_BOT, '<!-- harness-v2:pm-decomposed prereq=#1700 --> split')] });
    const u1607 = mkBridgeNode({ number: 1607, status: 'Backlog', blockedBy: [{ state: 'CLOSED' }] });
    const u1608 = mkBridgeNode({ number: 1608, status: 'Backlog', blockedBy: [{ state: 'CLOSED' }] });
    const uById = new Map([u1605, u1606, u1607, u1608].map((n) => [n.id, n]));
    const uCalls = [];
    globalThis.fetch = async (url, init) => {
      const u = String(url);
      const reqBody = init?.body ? JSON.parse(String(init.body)) : undefined;
      if (u.endsWith('/graphql') && String(reqBody?.query ?? '').includes('node(id: $id)')) {
        const delayMs = reqBody.variables.id === 'I_1607' ? 25 : reqBody.variables.id === 'I_1608' ? 5 : 0;
        if (delayMs > 0) await new Promise((r) => setTimeout(r, delayMs));
      }
      return mkBridgeFetch(uCalls, {
        rest: (ru) => {
          if (ru.includes('/dependencies/blocking')) {
            return Response.json([1605, 1606, 1607, 1608].map((n) => ({ number: n, node_id: `I_${n}`, state: 'open' })));
          }
          if (ru.includes('/pulls?state=open') && ru.includes('agent%2Fissue-1605')) {
            return Response.json([{ number: 1705, state: 'open', head: { ref: 'agent/issue-1605', repo: { full_name: REPO } } }]);
          }
          if (ru.includes('/pulls?state=open') && ru.includes('agent%2Fissue-1606')) {
            return Response.json([{ number: 1706, state: 'open', head: { ref: 'agent/issue-1606', repo: { full_name: REPO } } }]);
          }
        },
        graphql: (q, v) => (q.includes('node(id: $id)') ? gJson({ node: uById.get(v.id) ?? null }) : emptySweepGql(q)),
      })(url, init);
    };
    const uRes = await sendWebhook('issues', { action: 'closed', repository: { full_name: REPO }, issue: { number: 1700, node_id: 'I_1700', state: 'closed' } });
    assert.deepEqual(acts(uRes)[1].triggered, [1606, 1607, 1608], 'must skip non-decomposed open-PR #1605 and keep deterministic order despite inverted read delays');
    assert.equal(postedCmt(uCalls, 1605), undefined);
    assert.equal(postedCmt(uCalls, 1606)?.body?.body, BC.unblockedRetryMarker);
    assert.equal(postedCmt(uCalls, 1607)?.body?.body, BC.runMarker);
    assert.equal(postedCmt(uCalls, 1608)?.body?.body, BC.runMarker);

    // 7. P2-1: Rule 5 (agent-started-in-progress) out-of-order status clobber guard
    for (const [mode, cmts, createdAt, expectSet] of [
      ['in-order-started', [botCmt(agoIso(1), W_BOT, `${BC.startedMarker} run`)], agoIso(1), true],
      ['graphql-lag-newer-than-prior-finish', [botCmt(agoIso(30), W_BOT, `${prM} prev`)], nowIso, true],
      ['out-of-order-after-pr-opened', [botCmt(agoIso(5), W_BOT, `${BC.startedMarker} run`), botCmt(agoIso(1), W_BOT, `${prM} done`)], agoIso(5), false],
      ['out-of-order-same-second-finish', [botCmt(nowIso, W_BOT, `${BC.startedMarker} run`), botCmt(nowIso, W_BOT, '<!-- harness-v2:attempt:failed tier=primary stage=agent --> fail')], nowIso, false],
      ['out-of-order-missing-created-at', [botCmt(agoIso(5), W_BOT, `${BC.startedMarker} run`), botCmt(agoIso(1), W_BOT, `${prM} done`)], undefined, false],
    ]) {
      const calls = [];
      globalThis.fetch = mkBridgeFetch(calls, {
        graphql: (q) => (q.includes('node(id: $id)') ? gJson({ node: mkBridgeNode({ status: 'In review', comments: cmts }) }) : undefined),
      });
      const res = await sendWebhook('issue_comment', mkCmtEv({ login: BC.workerBotLogin, type: 'Bot' }, `${BC.startedMarker} Worker started`, createdAt ? { created_at: createdAt } : {}));
      const didMutate = calls.some((c) => String(c.body?.query ?? '').includes('updateProjectV2ItemFieldValue'));
      assert.equal(didMutate, expectSet, mode);
      if (expectSet) assert.equal(acts(res)[0].status, 'In progress', mode);
      else assert.deepEqual([acts(res)[0].skipped, acts(res)[0].reason], [true, 'stale-in-progress'], mode);
    }

    // Parallelized sweepUnblocked preserves deterministic ascending issue order despite inverted fetch delays
    const s1610 = mkBridgeNode({ number: 1610, status: 'Backlog' });
    const s1611 = mkBridgeNode({ number: 1611, status: 'Backlog' });
    const sById = new Map([s1610, s1611].map((n) => [n.id, n]));
    const sCalls = [];
    globalThis.fetch = async (url, init) => {
      const u = String(url);
      const reqBody = init?.body ? JSON.parse(String(init.body)) : undefined;
      if (u.endsWith('/graphql') && String(reqBody?.query ?? '').includes('node(id: $id)')) {
        const delayMs = reqBody.variables.id === 'I_1610' ? 25 : 5;
        await new Promise((r) => setTimeout(r, delayMs));
      }
      return mkBridgeFetch(sCalls, {
        graphql: (q, v) => {
          if (q.includes('issues(states: OPEN')) return gJson({ repository: { issues: gPage([s1610, s1611]) } });
          if (q.includes('pullRequests(states: OPEN')) return gJson({ repository: { pullRequests: gPage([]) } });
          if (q.includes('nodes(ids: $ids)')) return gJson({ nodes: v.ids.map((id) => sById.get(id) ?? null) });
          if (q.includes('updateProjectV2ItemFieldValue')) {
            const nd = sById.get(String(v.item).replace(/^PVTI_/, ''));
            if (nd?.projectItems?.nodes?.[0]) nd.projectItems.nodes[0].fieldValueByName.optionId = v.option;
            return gJson({ updateProjectV2ItemFieldValue: { projectV2Item: { id: v.item } } });
          }
          if (q.includes('node(id: $id)')) return gJson({ node: sById.get(v.id) ?? null });
        },
      })(url, init);
    };
    const sRes = await sweepUnblocked('ghs_sweep_parallel');
    assert.deepEqual([sRes.promoted, sRes.triggered], [[1610, 1611], [1610, 1611]]);

    // 8. agent-finished-in-review preserves blocked Backlog (pm-triage race) while moving unblocked/In-progress to In review
    for (const [m, st, blk, skip] of [['blocked-backlog', 'Backlog', [{ state: 'OPEN' }], true], ['unblocked-backlog', 'Backlog', [{ state: 'CLOSED' }], false], ['blocked-in-prog', 'In progress', [{ state: 'OPEN' }], false]]) {
      const c = [];
      globalThis.fetch = mkBridgeFetch(c, { graphql: (q) => (q.includes('node(id: $id)') ? gJson({ node: mkBridgeNode({ number: 1597, status: st, blockedBy: blk }) }) : undefined) });
      const r = await sendWebhook('issue_comment', mkCmtEv({ login: BC.workerBotLogin, type: 'Bot' }, `${prM} PR`, { created_at: nowIso }));
      assert.deepEqual([c.some((x) => String(x.body?.query ?? '').includes('updateProjectV2ItemFieldValue')), skip ? acts(r)[0].reason : acts(r)[0].status], [!skip, skip ? 'blocked-backlog' : 'In review'], m);
    }
  } finally {
    globalThis.fetch = origFetch;
  }
});

test('project-bridge Wave 7: complete kill-switch resumability (passive Ready preservation + post-OFF sweepUnblocked open-PR & no-PR resumption, L-115 strict)', async () => {
  const nowMs = Date.parse('2026-12-06T02:00:00Z');
  const agoIso = (m) => new Date(nowMs - m * 60_000).toISOString();
  const shaA = 'a'.repeat(40);
  const shaB = 'b'.repeat(40);
  const R_BOT = BC.reviewBotLogin.replace(/\[bot\]$/, '');
  const prM = `${BC.attemptPrOpenedPrefix} pr=#1640 -->`;
  const failM = `${BC.attemptFailedPrefix} tier=primary stage=judge -->`;
  const rMk = `<!-- project-bridge:auto-merge:recheck pr=#1640 sha=${shaA} -->`;
  const rrMk = `<!-- project-bridge:pr-review:rerun pr=#1640 sha=${shaA} -->`;
  const userCmt = (at, login, body) => ({ createdAt: at, author: { __typename: 'User', login }, body });

  // 1. inspectIssueComments: human sendback, restack-conflict, auto-merge:recheck, and unretried attempt failure trap #3
  const iHuman = inspectIssueComments(mkBridgeNode({ comments: [botCmt(agoIso(20), W_BOT, `${prM} PR`), userCmt(agoIso(5), 'pycabbage', 'fix please')] }), nowMs);
  assert.deepEqual([iHuman.hasPendingHumanSendback, iHuman.hasUnretriedAttemptFailure], [true, false]);
  const iHumanUntrusted = inspectIssueComments(mkBridgeNode({ comments: [botCmt(agoIso(20), W_BOT, `${prM} PR`), userCmt(agoIso(5), 'external', 'fix')] }), nowMs);
  assert.equal(iHumanUntrusted.hasPendingHumanSendback, false);
  const iBrandNewHuman = inspectIssueComments(mkBridgeNode({ comments: [userCmt(agoIso(5), 'pycabbage', 'initial note')] }), nowMs);
  assert.equal(iBrandNewHuman.hasPendingHumanSendback, false);
  const iOrphanHuman = inspectIssueComments(mkBridgeNode({ comments: [botCmt(agoIso(200), W_BOT, `${BC.startedMarker} s`), userCmt(agoIso(5), 'pycabbage', 'retry')] }), nowMs);
  assert.equal(iOrphanHuman.hasPendingHumanSendback, true);
  const iClearedHuman = inspectIssueComments(mkBridgeNode({ comments: [botCmt(agoIso(20), W_BOT, `${prM} PR`), userCmt(agoIso(10), 'pycabbage', 'fix'), botCmt(agoIso(5), B_BOT, BC.sendbackMarker)] }), nowMs);
  assert.equal(iClearedHuman.hasPendingHumanSendback, false);
  const iRestack = inspectIssueComments(mkBridgeNode({ comments: [botCmt(agoIso(10), W_BOT, '<!-- harness-v2:restack-conflict pr=#1670 --> dirty'), botCmt(agoIso(8), B_BOT, rMk)] }), nowMs);
  assert.deepEqual([iRestack.pendingRestackConflict, iRestack.autoMergeRecheckKeys.has(`1640:${shaA}`)], [{ prNumber: 1670 }, true]);
  const iRestackCleared = inspectIssueComments(mkBridgeNode({ comments: [botCmt(agoIso(10), W_BOT, '<!-- harness-v2:restack-conflict pr=#1670 --> dirty'), botCmt(agoIso(5), W_BOT, `${prM} new`)] }), nowMs);
  assert.equal(iRestackCleared.pendingRestackConflict, null);
  const iFailThenPr = inspectIssueComments(mkBridgeNode({ comments: [botCmt(agoIso(20), W_BOT, `${failM} fail`), botCmt(agoIso(10), W_BOT, `${prM} recovered`)] }), nowMs);
  assert.equal(iFailThenPr.hasUnretriedAttemptFailure, false, 'later attempt:pr-opened must NOT be treated as unretried failure');
  const iFailUnretried = inspectIssueComments(mkBridgeNode({ comments: [botCmt(agoIso(20), W_BOT, `${BC.startedMarker} s`), botCmt(agoIso(10), W_BOT, `${failM} fail`)] }), nowMs);
  assert.equal(iFailUnretried.hasUnretriedAttemptFailure, true);
  const sameSecIso = agoIso(10);
  const iSameSecFail = inspectIssueComments(mkBridgeNode({ comments: [botCmt(sameSecIso, W_BOT, `${BC.startedMarker} s`), botCmt(sameSecIso, W_BOT, `${failM} infra`)] }), nowMs);
  assert.equal(iSameSecFail.hasUnretriedAttemptFailure, true, 'same-second startedMarker + attempt:failed must still count as unretried failure');
  const iSameSecRecovered = inspectIssueComments(mkBridgeNode({ comments: [botCmt(sameSecIso, W_BOT, `${failM} fail`), botCmt(sameSecIso, W_BOT, `${prM} recovered`)] }), nowMs);
  assert.equal(iSameSecRecovered.hasUnretriedAttemptFailure, false, 'same-second attempt:failed + attempt:pr-opened must clear unretried failure');
  const iFailRetried = inspectIssueComments(mkBridgeNode({ comments: [botCmt(agoIso(20), W_BOT, `${failM} fail`), botCmt(agoIso(15), B_BOT, BC.retryMarker)] }), nowMs);
  assert.equal(iFailRetried.hasUnretriedAttemptFailure, false);

  const origFetch = globalThis.fetch;
  const sendKsOn = mkSignedWebhook(mkTestEnv('wave7-ks', async () => 'on'));
  const agentPr = (num, issueNum, sha = shaA, extra = {}) => ({
    number: num,
    state: 'open',
    draft: false,
    auto_merge: null,
    mergeable: true,
    mergeable_state: 'clean',
    head: { ref: `agent/issue-${issueNum}`, sha, repo: { id: 1, full_name: REPO } },
    base: { ref: 'main', repo: { id: 1, full_name: REPO } },
    ...extra,
  });
  const okCheck = (id, name, conclusion = 'success', status = 'completed') => ({ id, name, status, conclusion });
  const revBot = (state, sha = shaA) => ({ user: { login: BC.reviewBotLogin, type: 'Bot' }, state, commit_id: sha });
  const hasAnyCommentPost = (calls) => calls.some((c) => c.method === 'POST' && c.url.includes('/comments'));
  const hasStatusUpdate = (calls) => calls.some((c) => String(c.body?.query ?? '').includes('updateProjectV2ItemFieldValue'));

  try {
    // 2. Passive killSwitch === true preservation across ALL 8 rules (ZERO comment POSTs) + zero-fetch on non-passive rules
    for (const [label, event, payload, setup, check] of [
      [
        'flush-pending-llm-sendback-preserves-ready-zero-comments-no-in-progress',
        'issue_comment',
        mkCmtEv({ login: BC.workerBotLogin, type: 'Bot' }, `${prM} PR opened`, { created_at: agoIso(0) }),
        {
          rest: (u) => (u.endsWith('/pulls/1640') ? Response.json(agentPr(1640, 1597)) : undefined),
          graphql: (q) => (q.includes('node(id: $id)') ? gJson({ node: mkBridgeNode({ status: 'In review', comments: [botCmt(agoIso(10), W_BOT, `${BC.startedMarker} s`), botCmt(agoIso(2), R_BOT, `${BC.llmReviewMarker} PR #1640 (${shaA.slice(0, 12)}): fix`), botCmt(agoIso(0), W_BOT, `${prM} PR`)] }) }) : undefined),
        },
        (res, calls) => {
          const writes = calls.filter((c) => String(c.body?.query ?? '').includes('updateProjectV2ItemFieldValue')).map((c) => c.body.variables.option);
          assert.deepEqual([acts(res)[0].status, acts(res)[1].status, acts(res)[1].killSwitchPreserved, hasAnyCommentPost(calls), writes.includes(BC.statusOptions['In progress']), writes.at(-1)], ['In review', 'Ready', true, false, false, BC.statusOptions.Ready]);
        },
      ],
      [
        'llm-review-sendback-preserves-ready',
        'issue_comment',
        mkCmtEv({ login: BC.reviewBotLogin, type: 'Bot' }, `${BC.llmReviewMarker} PR #1640 (${shaA.slice(0, 12)}): fix`),
        { rest: (u) => (u.endsWith('/pulls/1640') ? Response.json(agentPr(1640, 1597)) : undefined), graphql: (q) => (q.includes('node(id: $id)') ? gJson({ node: mkBridgeNode({ status: 'In review' }) }) : undefined) },
        (res, calls) => assert.deepEqual([acts(res)[0].status, acts(res)[0].killSwitchPreserved, hasAnyCommentPost(calls), hasStatusUpdate(calls)], ['Ready', true, false, true]),
      ],
      [
        'human-sendback-unblocked-preserves-ready',
        'issue_comment',
        mkCmtEv({ login: 'pycabbage', type: 'User' }, 'please adjust', { user: { login: 'pycabbage', type: 'User' } }),
        { graphql: (q) => (q.includes('node(id: $id)') ? gJson({ node: mkBridgeNode({ status: 'In review' }) }) : undefined) },
        (res, calls) => assert.deepEqual([acts(res)[0].status, acts(res)[0].killSwitchPreserved, hasAnyCommentPost(calls)], ['Ready', true, false]),
      ],
      [
        'human-sendback-blocked-refused',
        'issue_comment',
        mkCmtEv({ login: 'pycabbage', type: 'User' }, 'please adjust', { user: { login: 'pycabbage', type: 'User' } }),
        { graphql: (q) => (q.includes('node(id: $id)') ? gJson({ node: mkBridgeNode({ status: 'In review', blockedBy: [{ state: 'OPEN' }] }) }) : undefined) },
        (res, calls) => assert.deepEqual([acts(res)[0].skipped, acts(res)[0].reason, hasAnyCommentPost(calls), hasStatusUpdate(calls)], [true, 'blocked', false, false]),
      ],
      [
        'ci-failure-preserves-ready',
        'check_suite',
        { action: 'completed', repository: { full_name: REPO }, check_suite: { id: 920, app: { slug: 'github-actions' }, conclusion: 'failure', head_branch: 'agent/issue-1597', head_sha: shaA, pull_requests: [] } },
        {
          rest: (u) => (u.includes(`/commits/${shaA}/pulls`) ? Response.json([agentPr(1640, 1597)]) : u.includes('/check-suites/920/check-runs') ? Response.json({ check_runs: [okCheck(1, 'Tier-1 E2E', 'failure')] }) : undefined),
          graphql: (q) => (q.includes('issue(number: $number)') ? gJson({ repository: { issue: mkBridgeNode({ status: 'In review' }) } }) : undefined),
        },
        (res, calls) => assert.deepEqual([acts(res)[0].status, acts(res)[0].killSwitchPreserved, hasAnyCommentPost(calls)], ['Ready', true, false]),
      ],
      [
        'ci-failure-llm-review-only-preserves-ready',
        'check_suite',
        { action: 'completed', repository: { full_name: REPO }, check_suite: { id: 921, app: { slug: 'github-actions' }, conclusion: 'failure', head_branch: 'agent/issue-1597', head_sha: shaA, pull_requests: [] } },
        {
          rest: (u) => (u.includes(`/commits/${shaA}/pulls`) ? Response.json([agentPr(1640, 1597)]) : u.includes('/check-suites/921/check-runs') ? Response.json({ check_runs: [okCheck(1, 'LLM Code Review', 'failure')] }) : u.includes('/pulls/1640/reviews') ? Response.json([]) : undefined),
          graphql: (q) => (q.includes('issue(number: $number)') ? gJson({ repository: { issue: mkBridgeNode({ status: 'In review' }) } }) : undefined),
        },
        (res, calls) => assert.deepEqual([acts(res)[0].status, acts(res)[0].prReviewRerun, acts(res)[0].killSwitchPreserved, hasAnyCommentPost(calls)], ['Ready', true, true, false]),
      ],
      [
        'dequeued-open-preserves-ready',
        'pull_request',
        mkPrEv('dequeued', 'agent/issue-1597', 'open'),
        { graphql: (q) => (q.includes('issue(number: $number)') ? gJson({ repository: { issue: mkBridgeNode({ status: 'In review' }) } }) : undefined) },
        (res, calls) => assert.deepEqual([acts(res)[0].status, acts(res)[0].killSwitchPreserved, hasAnyCommentPost(calls)], ['Ready', true, false]),
      ],
      [
        'dequeued-draft-skipped',
        'pull_request',
        { ...mkPrEv('dequeued', 'agent/issue-1597', 'open'), pull_request: { ...mkPrEv('dequeued', 'agent/issue-1597', 'open').pull_request, draft: true } },
        {},
        (res, calls) => assert.deepEqual([acts(res)[0].skipped, acts(res)[0].reason, hasAnyCommentPost(calls)], [true, 'stale-dequeued-pr', false]),
      ],
      [
        'recheck-not-approved-skips',
        'check_suite',
        { action: 'completed', repository: { full_name: REPO }, check_suite: { id: 922, app: { slug: 'github-advanced-security' }, conclusion: 'success', head_branch: 'agent/issue-1597', head_sha: shaA, pull_requests: [] } },
        {
          rest: (u) => (u.includes(`/commits/${shaA}/check-runs`) ? Response.json({ check_runs: [okCheck(1, 'CodeQL')] }) : u.includes(`/commits/${shaA}/pulls`) ? Response.json([agentPr(1640, 1597)]) : u.endsWith('/pulls/1640') ? Response.json(agentPr(1640, 1597)) : u.includes('/issues/1597/comments?') ? Response.json([]) : u.includes('/pulls/1640/reviews') ? Response.json([revBot('APPROVED'), revBot('CHANGES_REQUESTED')]) : undefined),
          graphql: (q) => (q.includes('issue(number: $number)') ? gJson({ repository: { issue: mkBridgeNode({ status: 'In review' }) } }) : undefined),
        },
        (res, calls) => assert.deepEqual([acts(res)[0].skipped, acts(res)[0].reason, hasAnyCommentPost(calls), hasStatusUpdate(calls)], [true, 'not-approved', false, false]),
      ],
      [
        'unblock-ready-passively-promotes-zero-comments',
        'issues',
        { action: 'closed', repository: { full_name: REPO }, issue: { number: 1700, node_id: 'I_1700', state: 'closed' } },
        {
          rest: (u) => (u.includes('/dependencies/blocking') ? Response.json([{ number: 1605, node_id: 'I_1605', state: 'open' }]) : undefined),
          graphql: (q) => (q.includes('node(id: $id)') ? gJson({ node: mkBridgeNode({ number: 1605, status: 'Backlog', blockedBy: [{ state: 'CLOSED' }] }) }) : undefined),
        },
        (res, calls) => assert.deepEqual([acts(res)[1].promoted, acts(res)[1].triggered, acts(res)[2].reason, hasAnyCommentPost(calls)], [[1605], [], 'kill-switch', false]),
      ],
      [
        'autostart-reopened-passively-ready',
        'issues',
        { action: 'reopened', repository: { full_name: REPO }, sender: { login: 'pycabbage', type: 'User' }, issue: { number: 1680, node_id: 'I_1680', state: 'open', type: { name: 'Task' }, user: { login: 'pycabbage', type: 'User' } } },
        { graphql: (q) => (q.includes('node(id: $id)') ? gJson({ node: mkBridgeNode({ number: 1680, status: 'Done' }) }) : undefined) },
        (res, calls) => assert.deepEqual([acts(res)[0].status, acts(res)[0].triggered, acts(res)[0].killSwitchPreserved, hasAnyCommentPost(calls)], ['Ready', false, true, false]),
      ],
      [
        'autostart-blocked-recheck-race-zero-comments',
        'issues',
        { action: 'opened', repository: { full_name: REPO }, sender: { login: 'pycabbage', type: 'User' }, issue: { number: 1681, node_id: 'I_1681', state: 'open', type: { name: 'Task' }, user: { login: 'pycabbage', type: 'User' } } },
        (() => {
          let reads = 0;
          return {
            graphql: (q) => {
              if (!q.includes('node(id: $id)')) return undefined;
              reads++;
              return gJson({ node: mkBridgeNode({ number: 1681, status: reads === 1 ? null : 'Backlog', blockedBy: reads === 1 ? [{ state: 'OPEN' }] : [{ state: 'CLOSED' }] }) });
            },
          };
        })(),
        (res, calls) => assert.deepEqual([acts(res)[0].status, acts(res)[0].triggered, acts(res)[0].killSwitchPreserved, hasAnyCommentPost(calls)], ['Ready', false, true, false]),
      ],
      [
        'non-passive-dependabot-zero-fetch-kill-switch',
        'pull_request',
        { action: 'opened', repository: { full_name: REPO }, pull_request: { number: 1690, state: 'open', draft: false, user: { login: BC.dependabotLogin }, head: { ref: 'dependabot/npm/vite', sha: shaA, repo: { full_name: REPO } }, base: { ref: 'main', repo: { full_name: REPO } } } },
        {},
        (res, calls) => assert.deepEqual([acts(res)[0].reason, calls.length], ['kill-switch', 0]),
      ],
    ]) {
      const calls = [];
      globalThis.fetch = mkBridgeFetch(calls, setup);
      const res = await sendKsOn(event, payload);
      check(res, calls);
    }

    // Explicit already-ready no-op check (recover-merge-conflict on Ready issue makes 0 status mutation writes)
    {
      const calls = [];
      globalThis.fetch = mkBridgeFetch(calls, {
        rest: (u) => (u.endsWith('/pulls/1640') ? Response.json(agentPr(1640, 1597)) : undefined),
        graphql: (q) => (q.includes('node(id: $id)') ? gJson({ node: mkBridgeNode({ status: 'Ready' }) }) : undefined),
      });
      const res = await sendKsOn('issue_comment', mkCmtEv({ login: BC.workerBotLogin, type: 'Bot' }, '<!-- harness-v2:restack-conflict pr=#1640 --> dirty'));
      assert.deepEqual([acts(res)[0].reason, acts(res)[0].killSwitchPreserved, hasStatusUpdate(calls), hasAnyCommentPost(calls)], ['already-ready', true, false, false]);
    }

    // 3. Post-OFF sweepUnblocked: L-115 strict (In review / In progress untouched), no-PR exact markers, and ALL open-PR branches (a)-(h)
    const nodes = [
      // L-115: In review (with & without PR) and In progress MUST NEVER be touched
      mkBridgeNode({ number: 1701, status: 'In review', comments: [botCmt(agoIso(15), W_BOT, `${failM} old`)] }),
      mkBridgeNode({ number: 1702, status: 'In progress', comments: [botCmt(agoIso(15), W_BOT, `${BC.startedMarker} live`)] }),
      // No-PR exact markers
      mkBridgeNode({ number: 1703, status: 'Ready', blockedBy: [{ state: 'CLOSED' }], comments: [botCmt(agoIso(20), W_BOT, '<!-- harness-v2:pm-decomposed prereq=#999 --> split')] }),
      mkBridgeNode({ number: 1704, status: 'Ready', comments: [botCmt(agoIso(20), W_BOT, `${failM} fail`), userCmt(agoIso(5), 'pycabbage', 'try again')] }),
      mkBridgeNode({ number: 1705, status: 'Ready', comments: [botCmt(agoIso(20), W_BOT, `${BC.startedMarker} s`), botCmt(agoIso(10), W_BOT, `${failM} fail`)] }),
      mkBridgeNode({ number: 1706, status: 'Backlog' }),
      // No-PR pm-decomposed without closed blocker -> MUST skip
      mkBridgeNode({ number: 1707, status: 'Ready', comments: [botCmt(agoIso(20), W_BOT, '<!-- harness-v2:pm-decomposed prereq=#999 --> split')] }),
      // Open-PR Ready branches (a)-(h) + draft PR skip
      mkBridgeNode({ number: 1710, status: 'Ready', blockedBy: [{ state: 'CLOSED' }], comments: [botCmt(agoIso(25), W_BOT, `${failM} fail`), botCmt(agoIso(20), W_BOT, '<!-- harness-v2:pm-decomposed prereq=#999 --> split')] }),
      mkBridgeNode({ number: 1711, status: 'Ready', blockedBy: [{ state: 'CLOSED' }], comments: [botCmt(agoIso(25), W_BOT, `${prM} ok`), botCmt(agoIso(20), W_BOT, '<!-- harness-v2:pm-decomposed prereq=#999 --> split')] }),
      mkBridgeNode({ number: 1712, status: 'Ready', comments: [botCmt(agoIso(20), W_BOT, `${prM} ok`), userCmt(agoIso(5), 'pycabbage', 'human fix')] }),
      mkBridgeNode({ number: 1713, status: 'Ready', comments: [botCmt(agoIso(20), W_BOT, `${prM} ok`), botCmt(agoIso(5), R_BOT, `${BC.llmReviewMarker} PR #1813 (${shaA.slice(0, 12)}): fix`)] }),
      mkBridgeNode({ number: 1714, status: 'Ready', comments: [botCmt(agoIso(20), W_BOT, `${BC.startedMarker} s`), botCmt(agoIso(10), W_BOT, `${failM} fail`)] }),
      mkBridgeNode({ number: 1715, status: 'Ready', comments: [botCmt(agoIso(20), W_BOT, `${prM} ok`)] }),
      mkBridgeNode({ number: 1716, status: 'Ready', comments: [botCmt(agoIso(20), W_BOT, `${prM} ok`)] }),
      mkBridgeNode({ number: 1717, status: 'Ready', comments: [botCmt(agoIso(20), W_BOT, `${prM} ok`)] }),
      mkBridgeNode({ number: 1718, status: 'Ready', comments: [botCmt(agoIso(20), W_BOT, `${prM} ok`)] }),
      mkBridgeNode({ number: 1719, status: 'Ready', comments: [botCmt(agoIso(20), W_BOT, `${prM} ok`)] }),
      mkBridgeNode({ number: 1720, status: 'Ready', comments: [botCmt(agoIso(20), W_BOT, `${prM} ok`)] }),
      mkBridgeNode({ number: 1721, status: 'Ready', comments: [botCmt(agoIso(20), W_BOT, `${prM} ok`)] }),
    ];
    const nodeById = new Map(nodes.map((n) => [n.id, n]));
    const sweepPrs = [
      { number: 1810, isDraft: false, headRefName: 'agent/issue-1710', headRefOid: shaA, baseRefName: 'main', mergeable: 'MERGEABLE', mergeStateStatus: 'CLEAN', autoMergeRequest: null, mergeQueueEntry: null, headRepository: { nameWithOwner: REPO } },
      { number: 1811, isDraft: false, headRefName: 'agent/issue-1711', headRefOid: shaB, baseRefName: 'main', mergeable: 'MERGEABLE', mergeStateStatus: 'CLEAN', autoMergeRequest: null, mergeQueueEntry: null, headRepository: { nameWithOwner: REPO } },
      { number: 1812, isDraft: false, headRefName: 'agent/issue-1712', headRefOid: shaA, baseRefName: 'main', mergeable: 'MERGEABLE', mergeStateStatus: 'CLEAN', autoMergeRequest: null, mergeQueueEntry: null, headRepository: { nameWithOwner: REPO } },
      { number: 1813, isDraft: false, headRefName: 'agent/issue-1713', headRefOid: shaA, baseRefName: 'main', mergeable: 'MERGEABLE', mergeStateStatus: 'CLEAN', autoMergeRequest: null, mergeQueueEntry: null, headRepository: { nameWithOwner: REPO } },
      { number: 1814, isDraft: false, headRefName: 'agent/issue-1714', headRefOid: shaA, baseRefName: 'main', mergeable: 'MERGEABLE', mergeStateStatus: 'CLEAN', autoMergeRequest: null, mergeQueueEntry: null, headRepository: { nameWithOwner: REPO } },
      { number: 1815, isDraft: false, headRefName: 'agent/issue-1715', headRefOid: shaA, baseRefName: 'main', mergeable: 'CONFLICTING', mergeStateStatus: 'DIRTY', autoMergeRequest: { enabledAt: agoIso(10) }, mergeQueueEntry: null, headRepository: { nameWithOwner: REPO } },
      { number: 1816, isDraft: false, headRefName: 'agent/issue-1716', headRefOid: shaA, baseRefName: 'main', mergeable: 'MERGEABLE', mergeStateStatus: 'CLEAN', autoMergeRequest: null, mergeQueueEntry: null, headRepository: { nameWithOwner: REPO } },
      { number: 1817, isDraft: false, headRefName: 'agent/issue-1717', headRefOid: shaA, baseRefName: 'main', mergeable: 'MERGEABLE', mergeStateStatus: 'CLEAN', autoMergeRequest: null, mergeQueueEntry: null, headRepository: { nameWithOwner: REPO } },
      { number: 1818, isDraft: false, headRefName: 'agent/issue-1718', headRefOid: shaA, baseRefName: 'main', mergeable: 'MERGEABLE', mergeStateStatus: 'BEHIND', autoMergeRequest: null, mergeQueueEntry: null, headRepository: { nameWithOwner: REPO } },
      { number: 1819, isDraft: false, headRefName: 'agent/issue-1719', headRefOid: shaA, baseRefName: 'main', mergeable: 'MERGEABLE', mergeStateStatus: 'CLEAN', autoMergeRequest: null, mergeQueueEntry: { id: 'MQE_1' }, headRepository: { nameWithOwner: REPO } },
      { number: 1820, isDraft: false, headRefName: 'agent/issue-1720', headRefOid: shaA, baseRefName: 'main', mergeable: 'MERGEABLE', mergeStateStatus: 'CLEAN', autoMergeRequest: null, mergeQueueEntry: null, headRepository: { nameWithOwner: REPO } },
      { number: 1821, isDraft: true, headRefName: 'agent/issue-1721', headRefOid: shaA, baseRefName: 'main', mergeable: 'CONFLICTING', mergeStateStatus: 'DIRTY', autoMergeRequest: null, mergeQueueEntry: null, headRepository: { nameWithOwner: REPO } },
    ];
    const sha1816 = 'c'.repeat(40);
    const sha1817 = 'd'.repeat(40);
    const sha1818 = 'e'.repeat(40);
    const sha1819 = 'f'.repeat(40);
    const sha1820 = '1'.repeat(40);
    const restPrByNum = new Map([
      [1810, agentPr(1810, 1710, shaA)],
      [1811, agentPr(1811, 1711, shaB)],
      [1812, agentPr(1812, 1712, shaA)],
      [1813, agentPr(1813, 1713, shaA)],
      [1814, agentPr(1814, 1714, shaA)],
      [1815, agentPr(1815, 1715, shaA, { mergeable: false, mergeable_state: 'dirty', auto_merge: { enabled_by: { login: BC.workerBotLogin } } })],
      [1816, agentPr(1816, 1716, sha1816)],
      [1817, agentPr(1817, 1717, sha1817)],
      [1818, agentPr(1818, 1718, sha1818, { mergeable: true, mergeable_state: 'behind' })],
      [1819, agentPr(1819, 1719, sha1819)],
      [1820, agentPr(1820, 1720, sha1820)],
    ]);
    const sweepCalls = [];
    globalThis.fetch = mkBridgeFetch(sweepCalls, {
      rest: (u) => {
        const prM2 = /\/pulls\/(\d+)$/.exec(u);
        if (prM2) return Response.json(restPrByNum.get(Number(prM2[1])) ?? {});
        if (u.includes(`/commits/${shaB}/check-runs`)) return Response.json({ check_runs: [okCheck(1, 'Tier-0')] });
        if (u.includes(`/commits/${sha1816}/check-runs`)) return Response.json({ check_runs: [okCheck(1, 'LLM Code Review', 'failure')] });
        if (u.includes(`/commits/${sha1817}/check-runs`)) return Response.json({ check_runs: [okCheck(1, 'Tier-1 E2E', 'failure')] });
        if (u.includes(`/commits/${sha1818}/check-runs`)) return Response.json({ check_runs: [okCheck(1, 'Tier-0'), okCheck(2, 'CodeQL')] });
        if (u.includes(`/commits/${sha1819}/check-runs`)) return Response.json({ check_runs: [okCheck(1, 'Tier-0'), okCheck(2, 'CodeQL')] });
        if (u.includes(`/commits/${sha1820}/check-runs`)) return Response.json({ check_runs: [okCheck(1, 'Tier-1 E2E', null, 'in_progress')] });
        if (u.includes('/pulls/1816/reviews')) return Response.json([]);
        if (u.includes('/pulls/1818/reviews')) return Response.json([revBot('CHANGES_REQUESTED', sha1818), revBot('APPROVED', sha1818)]);
        if (u.includes('/pulls/1819/reviews')) return Response.json([revBot('APPROVED', sha1819)]);
      },
      graphql: (q, v) => {
        if (q.includes('issues(states: OPEN')) return gJson({ repository: { issues: { pageInfo: { hasNextPage: false, endCursor: null }, nodes } } });
        if (q.includes('pullRequests(states: OPEN')) return gJson({ repository: { pullRequests: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: sweepPrs } } });
        if (q.includes('nodes(ids: $ids)')) return gJson({ nodes: (v.ids ?? []).map((id) => nodeById.get(id) ?? null) });
        if (q.includes('node(id: $id)')) {
          const n = nodeById.get(v.id);
          return gJson({ node: n?.number === 1706 ? { ...n, projectItems: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [{ isArchived: false, project: { id: BC.projectId }, fieldValueByName: { optionId: BC.statusOptions.Ready } }] } } : n ?? null });
        }
      },
    });
    const sw = await sweepUnblocked('ghs_wave7_sweep', { nowMs });
    assert.deepEqual(sw.promoted, [1706]);
    assert.deepEqual(sw.triggered, [1703, 1704, 1705, 1706, 1710, 1712, 1713, 1714, 1715, 1716, 1717, 1718]);
    assert.deepEqual(sw.settled, [1711, 1719]);
    assert.equal(postedCmt(sweepCalls, 1701), undefined, 'L-115: In review never swept');
    assert.equal(postedCmt(sweepCalls, 1702), undefined, 'L-115: In progress never swept');
    assert.equal(postedCmt(sweepCalls, 1707), undefined, 'pm-decomposed without closed blocker skipped');
    assert.equal(postedCmt(sweepCalls, 1720), undefined, 'checks-pending stays Ready without settling');
    assert.equal(postedCmt(sweepCalls, 1721), undefined, 'draft PR skipped');
    assert.equal(postedCmt(sweepCalls, 1703)?.body?.body, BC.unblockedRetryMarker);
    assert.equal(postedCmt(sweepCalls, 1704)?.body?.body, BC.sendbackMarker);
    assert.equal(postedCmt(sweepCalls, 1705)?.body?.body, BC.retryMarker);
    assert.equal(postedCmt(sweepCalls, 1706)?.body?.body, BC.runMarker);
    assert.equal(postedCmt(sweepCalls, 1710)?.body?.body, BC.unblockedRetryMarker);
    assert.equal(postedCmt(sweepCalls, 1711), undefined, 'healthy decomposed PR settles to In review with 0 comments');
    assert.equal(postedCmt(sweepCalls, 1712)?.body?.body, BC.sendbackMarker);
    assert.equal(postedCmt(sweepCalls, 1713)?.body?.body, BC.llmSendbackMarker);
    assert.equal(postedCmt(sweepCalls, 1714)?.body?.body, BC.retryMarker);
    assert.equal(postedCmt(sweepCalls, 1715)?.body?.body, BC.mergeConflictMarker);
    assert.equal(postedCmt(sweepCalls, 1716)?.body?.body, `<!-- project-bridge:pr-review:rerun pr=#1816 sha=${sha1816} -->`);
    assert.equal(postedCmt(sweepCalls, 1717)?.body?.body, `<!-- project-bridge:run:ci-failure sha=${sha1817} -->`);
    assert.equal(postedCmt(sweepCalls, 1718)?.body?.body, `<!-- project-bridge:auto-merge:recheck pr=#1818 sha=${sha1818} -->`, 'clean BEHIND PR rechecks auto-merge, never merge-conflict');
    assert.equal(postedCmt(sweepCalls, 1719), undefined, 'already-queued PR settles to In review with 0 comments');
    assert.equal(sweepCalls.some((c) => c.url.includes(`/commits/${shaA}/check-runs`)), false, 'lazy subrequests: branches (a)-(e) never fetch check-runs');

    // 4. Combined maxLaunchesPerSweep cap across no-PR + open-PR candidates & postIssueEventAndSettle rollback on comment error
    const capRes = await sweepUnblocked('ghs_wave7_cap', { nowMs, maxLaunchesPerSweep: 3 });
    assert.deepEqual(capRes.triggered, [1703, 1704, 1705]);

    const rbCalls = [];
    const rbNode = mkBridgeNode({ number: 1730, status: 'Ready', comments: [botCmt(agoIso(20), W_BOT, `${prM} ok`)] });
    const rbPr = { number: 1830, isDraft: false, headRefName: 'agent/issue-1730', headRefOid: sha1818, baseRefName: 'main', mergeable: 'MERGEABLE', mergeStateStatus: 'CLEAN', autoMergeRequest: null, mergeQueueEntry: null, headRepository: { nameWithOwner: REPO } };
    globalThis.fetch = mkBridgeFetch(rbCalls, {
      rest: (u) => {
        if (u.endsWith('/pulls/1830')) return Response.json(agentPr(1830, 1730, sha1818));
        if (u.includes(`/commits/${sha1818}/check-runs`)) return Response.json({ check_runs: [okCheck(1, 'Tier-0'), okCheck(2, 'CodeQL')] });
        if (u.includes('/pulls/1830/reviews')) return Response.json([revBot('APPROVED', sha1818)]);
        if (u.endsWith('/issues/1730/comments')) return new Response('502 err', { status: 502 });
      },
      graphql: (q) => {
        if (q.includes('issues(states: OPEN')) return gJson({ repository: { issues: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [rbNode] } } });
        if (q.includes('pullRequests(states: OPEN')) return gJson({ repository: { pullRequests: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [rbPr] } } });
        if (q.includes('nodes(ids: $ids)')) return gJson({ nodes: [rbNode] });
        if (q.includes('node(id: $id)')) return gJson({ node: rbNode });
      },
    });
    const rbRes = await sweepUnblocked('ghs_wave7_rb', { nowMs });
    const statusWrites = rbCalls.filter((c) => String(c.body?.query ?? '').includes('updateProjectV2ItemFieldValue')).map((c) => c.body.variables.option);
    assert.deepEqual([rbRes.triggered, rbRes.errors?.length, statusWrites], [[], 1, [BC.statusOptions['In review'], BC.statusOptions.Ready]], 'failed recheck comment rolls back In review -> Ready');

    // 5. Verifier regression cases: orphaned In-progress human sendback (no-PR + open-PR), decomposed human sendback override, and auto_merge + mergeable: null stays Ready
    const shaUnk = '2'.repeat(40);
    const regNodes = [
      mkBridgeNode({ number: 1740, status: 'Ready', comments: [botCmt(agoIso(200), W_BOT, `${BC.startedMarker} orphan`), userCmt(agoIso(5), 'pycabbage', 'resume no-pr')] }),
      mkBridgeNode({ number: 1741, status: 'Ready', comments: [botCmt(agoIso(200), W_BOT, `${BC.startedMarker} orphan`), userCmt(agoIso(5), 'pycabbage', 'resume open-pr')] }),
      mkBridgeNode({ number: 1742, status: 'Ready', comments: [botCmt(agoIso(20), W_BOT, '<!-- harness-v2:pm-decomposed prereq=#999 --> split'), botCmt(agoIso(15), W_BOT, `${prM} ok`), userCmt(agoIso(5), 'pycabbage', 'override decomposed')] }),
      mkBridgeNode({ number: 1743, status: 'Ready', comments: [botCmt(agoIso(20), W_BOT, `${prM} ok`)] }),
    ];
    const regById = new Map(regNodes.map((n) => [n.id, n]));
    const regSweepPrs = [
      { number: 1841, isDraft: false, headRefName: 'agent/issue-1741', headRefOid: shaA, baseRefName: 'main', mergeable: 'MERGEABLE', mergeStateStatus: 'CLEAN', autoMergeRequest: null, mergeQueueEntry: null, headRepository: { nameWithOwner: REPO } },
      { number: 1842, isDraft: false, headRefName: 'agent/issue-1742', headRefOid: shaA, baseRefName: 'main', mergeable: 'MERGEABLE', mergeStateStatus: 'CLEAN', autoMergeRequest: null, mergeQueueEntry: null, headRepository: { nameWithOwner: REPO } },
      { number: 1843, isDraft: false, headRefName: 'agent/issue-1743', headRefOid: shaUnk, baseRefName: 'main', mergeable: 'UNKNOWN', mergeStateStatus: 'UNKNOWN', autoMergeRequest: { enabledAt: agoIso(10) }, mergeQueueEntry: null, headRepository: { nameWithOwner: REPO } },
    ];
    const regCalls = [];
    globalThis.fetch = mkBridgeFetch(regCalls, {
      rest: (u) => {
        if (u.endsWith('/pulls/1841')) return Response.json(agentPr(1841, 1741, shaA));
        if (u.endsWith('/pulls/1842')) return Response.json(agentPr(1842, 1742, shaA));
        if (u.endsWith('/pulls/1843')) return Response.json(agentPr(1843, 1743, shaUnk, { auto_merge: { enabled_by: { login: BC.workerBotLogin } }, mergeable: null, mergeable_state: 'unknown' }));
        if (u.includes(`/commits/${shaUnk}/check-runs`)) return Response.json({ check_runs: [okCheck(1, 'Tier-0'), okCheck(2, 'CodeQL')] });
      },
      graphql: (q, v) => {
        if (q.includes('issues(states: OPEN')) return gJson({ repository: { issues: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: regNodes } } });
        if (q.includes('pullRequests(states: OPEN')) return gJson({ repository: { pullRequests: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: regSweepPrs } } });
        if (q.includes('nodes(ids: $ids)')) return gJson({ nodes: (v.ids ?? []).map((id) => regById.get(id) ?? null) });
        if (q.includes('node(id: $id)')) return gJson({ node: regById.get(v.id) ?? null });
      },
    });
    const regRes = await sweepUnblocked('ghs_wave7_reg', { nowMs });
    assert.deepEqual(regRes.triggered, [1740, 1741, 1742]);
    assert.equal(regRes.settled, undefined, 'auto_merge + mergeable: null (not queued) must stay Ready without settling');
    assert.equal(regRes.expiredReadyRuns, undefined, 'orphaned In progress with pending human sendback must launch instead of expiring');
    for (const num of [1740, 1741, 1742]) assert.equal(postedCmt(regCalls, num)?.body?.body, BC.sendbackMarker);
    assert.equal(postedCmt(regCalls, 1743), undefined);

    // 6. Starvation prevention + restack-conflict cleared by attempt:pr-opened end-to-end pinning
    const shaPend = '3'.repeat(40);
    const shaClean = '4'.repeat(40);
    const shaFail = '5'.repeat(40);
    const starvNodes = [
      mkBridgeNode({ number: 1750, status: 'Ready', comments: [botCmt(agoIso(20), W_BOT, `${prM} ok`)] }),
      mkBridgeNode({ number: 1751, status: 'Ready', blockedBy: [{ state: 'CLOSED' }], comments: [botCmt(agoIso(30), W_BOT, '<!-- harness-v2:pm-decomposed prereq=#999 --> split'), botCmt(agoIso(25), W_BOT, '<!-- harness-v2:restack-conflict pr=#1851 --> dirty'), botCmt(agoIso(20), W_BOT, `${prM} resolved`)] }),
      mkBridgeNode({ number: 1752, status: 'Ready', comments: [botCmt(agoIso(20), W_BOT, `${prM} ok`)] }),
      mkBridgeNode({ number: 1753, status: 'Backlog' }),
      mkBridgeNode({ number: 1754, status: 'Ready', comments: [botCmt(agoIso(20), W_BOT, `${prM} ok`)] }),
      mkBridgeNode({ number: 1755, status: 'Backlog' }),
    ];
    const starvById = new Map(starvNodes.map((n) => [n.id, n]));
    const starvSweepPrs = [
      { number: 1850, isDraft: false, headRefName: 'agent/issue-1750', headRefOid: shaPend, baseRefName: 'main', mergeable: 'MERGEABLE', mergeStateStatus: 'CLEAN', autoMergeRequest: null, mergeQueueEntry: null, headRepository: { nameWithOwner: REPO } },
      { number: 1851, isDraft: false, headRefName: 'agent/issue-1751', headRefOid: shaClean, baseRefName: 'main', mergeable: 'MERGEABLE', mergeStateStatus: 'CLEAN', autoMergeRequest: null, mergeQueueEntry: null, headRepository: { nameWithOwner: REPO } },
      { number: 1852, isDraft: false, headRefName: 'agent/issue-1752', headRefOid: shaPend, baseRefName: 'main', mergeable: 'MERGEABLE', mergeStateStatus: 'CLEAN', autoMergeRequest: null, mergeQueueEntry: null, headRepository: { nameWithOwner: REPO } },
      { number: 1854, isDraft: false, headRefName: 'agent/issue-1754', headRefOid: shaFail, baseRefName: 'main', mergeable: 'MERGEABLE', mergeStateStatus: 'CLEAN', autoMergeRequest: null, mergeQueueEntry: null, headRepository: { nameWithOwner: REPO } },
    ];
    const starvCalls = [];
    globalThis.fetch = mkBridgeFetch(starvCalls, {
      rest: (u) => {
        if (u.endsWith('/pulls/1850')) return Response.json(agentPr(1850, 1750, shaPend));
        if (u.endsWith('/pulls/1851')) return Response.json(agentPr(1851, 1751, shaClean));
        if (u.endsWith('/pulls/1852')) return Response.json(agentPr(1852, 1752, shaPend));
        if (u.endsWith('/pulls/1854')) return Response.json(agentPr(1854, 1754, shaFail));
        if (u.includes(`/commits/${shaPend}/check-runs`)) return Response.json({ check_runs: [okCheck(1, 'Tier-1 E2E', null, 'in_progress')] });
        if (u.includes(`/commits/${shaClean}/check-runs`)) return Response.json({ check_runs: [okCheck(1, 'Tier-0')] });
        if (u.includes(`/commits/${shaFail}/check-runs`)) return Response.json({ check_runs: [okCheck(1, 'Tier-1 E2E', 'failure')] });
      },
      graphql: (q, v) => {
        if (q.includes('issues(states: OPEN')) return gJson({ repository: { issues: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: starvNodes } } });
        if (q.includes('pullRequests(states: OPEN')) return gJson({ repository: { pullRequests: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: starvSweepPrs } } });
        if (q.includes('nodes(ids: $ids)')) return gJson({ nodes: (v.ids ?? []).map((id) => starvById.get(id) ?? null) });
        if (q.includes('node(id: $id)')) {
          const n = starvById.get(v.id);
          return gJson({ node: n?.number === 1753 ? { ...n, projectItems: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [{ isArchived: false, project: { id: BC.projectId }, fieldValueByName: { optionId: BC.statusOptions.Ready } }] } } : n ?? null });
        }
      },
    });
    const starvRes = await sweepUnblocked('ghs_wave7_starv', { nowMs, maxLaunchesPerSweep: 2 });
    assert.deepEqual(starvRes.settled, [1751], 'restack-conflict cleared by later attempt:pr-opened must settle healthy decomposed PR to In review');
    assert.deepEqual(starvRes.promoted, [1753]);
    assert.deepEqual(starvRes.triggered, [1753, 1754], 'checks-pending and settle-only PRs must NOT starve later launches while maxLaunchesPerSweep=2 still caps #1755');
    assert.equal(postedCmt(starvCalls, 1751), undefined);
    assert.equal(postedCmt(starvCalls, 1753)?.body?.body, BC.runMarker);
    assert.equal(postedCmt(starvCalls, 1754)?.body?.body, `<!-- project-bridge:run:ci-failure sha=${shaFail} -->`);
    assert.equal(postedCmt(starvCalls, 1755), undefined, 'launch cap strictly respected at 2');
  } finally {
    globalThis.fetch = origFetch;
  }
});
