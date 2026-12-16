import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import { registerHooks } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === 'cloudflare:workers') return { url: 'cloudflare:workers', shortCircuit: true };
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    if (url === 'cloudflare:workers') {
      return {
        format: 'module',
        shortCircuit: true,
        source: 'export class WorkerEntrypoint { constructor(ctx, env) { this.ctx = ctx; this.env = env; } }',
      };
    }
    return nextLoad(url, context);
  },
});

const {
  app,
  BRIDGE_CONFIG,
  bridgeRuntime,
  CLIENT_ERROR_KINDS,
  ClientErrorBridge,
  computeClientErrorFingerprint,
  detectPrScope,
  extractClientErrorFingerprint,
  GH_RETRY_DELAYS_MS,
  handleClientErrorReport,
  handleScheduled,
  inspectCommitChecksForRecheck,
  inspectIssueComments,
  inspectNeedsOwner,
  inspectRunSignal,
  isDependabotAllowedPullFiles,
  isIssueUnblocked,
  isKillSwitchEnabled,
  isLeafTask,
  isTransientGitHubError,
  isTrustedIssueAuthor,
  isWorkerBotGraphqlAuthor,
  isWorkerBotRestUser,
  MAX_MQ_RECHECK_PER_SHA,
  MAX_RESUME_TICKS,
  matchRules,
  parseAgentIssueNumber,
  parseClientErrorVerdict,
  pemToPkcs8,
  ProjectStatusUpdateError,
  readKillSwitchResumeState,
  reconcileKillSwitchResume,
  recoverDeadInProgressWorkers,
  requiredChecksForScope,
  RULES,
  sanitizeClientErrorPayload,
  setProjectStatus,
  signAppJwt,
  sweepUnblocked,
  updateClientErrorStatsBlock,
  verifySignature,
  WEBHOOK_WAIT_UNTIL_RETRY_DELAYS_MS,
} = await import('../pm-work/project-bridge/src/index.ts');
import { BRIDGE_BOT_LOGIN } from '../tools/harness-v2/constants.mjs';
import {
  APP_E2E_CHECKS,
  CHECK_BUILD_ENGINE,
  CHECK_LLM_REVIEW,
  CHECK_TIER0,
  ENGINE_E2E_CHECKS,
  LLM_REVIEW_CHECK_NAMES,
  detectPrScope as gateDetectPrScope,
  requiredChecksForScope as gateRequiredChecksForScope,
} from '../tools/harness-v2/auto-merge-gate.mjs';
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

const defaultBridgeSleep = bridgeRuntime.sleep;
before(() => {
  bridgeRuntime.sleep = async () => {};
});
after(() => {
  bridgeRuntime.sleep = defaultBridgeSleep;
});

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
  assert.equal(RULES.length, 21);

  const wranglerRaw = fs.readFileSync(path.join(bridgeDir, 'wrangler.jsonc'), 'utf8');
  const wranglerWithoutCron = wranglerRaw.replace(/"\*\/2 \* \* \* \*"/g, '""');
  assert.doesNotMatch(wranglerWithoutCron, /\/\/|\/\*|\*\//, 'wrangler.jsonc must contain zero comments');
  assert.doesNotMatch(wranglerRaw, /(?:^|[^0-9A-Za-z])[0-9a-fA-F]{32}(?:$|[^0-9A-Za-z])/, 'wrangler.jsonc must not embed 32-hex Cloudflare IDs');
  const wrangler = JSON.parse(wranglerRaw.replace(/,(\s*[}\]])/g, '$1'));
  assert.equal(wrangler.name, 'signature-studio-project-bridge');
  assert.equal(wrangler.main, 'src/index.ts');
  assert.equal(wrangler.account_id, undefined, 'must not hardcode Cloudflare account_id');
  assert.deepEqual(wrangler.kv_namespaces, [{ binding: 'KILL_SWITCH_KV' }, { binding: 'BRIDGE_STATE_KV' }]);
  assert.equal(BRIDGE_CONFIG.killSwitchResumeStateKey, 'kill_switch_resume_v1');
  assert.deepEqual(BRIDGE_CONFIG.llmReviewCheckNames, ['LLM Code Review', 'Submit LLM Review Verdict', 'resolve']);
  assert.deepEqual(BRIDGE_CONFIG.llmReviewCheckNames, [...LLM_REVIEW_CHECK_NAMES]);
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

  const checkSuiteCodeqlNeutral = structuredClone(checkSuiteCodeqlDep);
  checkSuiteCodeqlNeutral.check_suite.conclusion = 'neutral';
  assert.deepEqual(
    matchRules('check_suite', checkSuiteCodeqlNeutral).map((r) => r.name),
    ['dependabot-codeql-neutral-recheck'],
  );

  for (const failConclusion of ['failure', 'cancelled']) {
    const failCs = structuredClone(checkSuiteOk);
    failCs.check_suite.conclusion = failConclusion;
    assert.deepEqual(
      matchRules('check_suite', failCs).map((r) => r.name),
      ['dependabot-check-suite-failure-disarm'],
    );
  }
  for (const badConclusion of ['skipped', 'neutral']) {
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
  const prDeq = { action: 'dequeued', reason: 'MERGE_CONFLICT', repository: { full_name: REPO }, pull_request: { number: 1640, state: 'open', merged: false, user: { login: BRIDGE_CONFIG.workerBotLogin, type: 'Bot' }, head: { ref: 'agent/issue-1597', sha: dependabotSha, repo: prRepo }, base: { ref: 'main', repo: prRepo } } };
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
    for (const conc of ['failure', 'timed_out', 'action_required', 'startup_failure', 'cancelled', 'stale']) {
      for (const br of ['agent/issue-1597', 'refs/pull/1640/head', 'refs/pull/1640/merge']) {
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
  for (const slug of ['github-actions', 'github-advanced-security']) {
    for (const br of ['agent/issue-1597', 'refs/pull/1640/head', 'refs/pull/1640/merge']) {
      const ev = structuredClone(ciOk);
      ev.check_suite.app.slug = slug;
      ev.check_suite.head_branch = br;
      assert.deepEqual(matchRules('check_suite', ev).map((r) => r.name), ['agent-codeql-automerge-recheck']);
    }
  }
  const mainOk = structuredClone(ciOk);
  mainOk.check_suite.head_branch = 'main';
  assert.deepEqual(matchRules('check_suite', mainOk), []);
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
      if (/\/issues\/\d+$/.test(u) && (init?.method ?? 'GET') === 'GET') {
        return Response.json({ number: Number(u.slice(u.lastIndexOf('/') + 1)), state: 'closed' });
      }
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
        if (/\/issues\/\d+$/.test(u) && (init?.method ?? 'GET') === 'GET') {
          return Response.json({ number: Number(u.slice(u.lastIndexOf('/') + 1)), state: 'closed' });
        }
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
      assert.deepEqual(
        revertOptions,
        rollbackFails
          ? [
              BRIDGE_CONFIG.statusOptions.Ready,
              BRIDGE_CONFIG.statusOptions.Backlog,
              BRIDGE_CONFIG.statusOptions.Backlog,
              BRIDGE_CONFIG.statusOptions.Backlog,
              BRIDGE_CONFIG.statusOptions.Backlog,
            ]
          : [BRIDGE_CONFIG.statusOptions.Ready, BRIDGE_CONFIG.statusOptions.Backlog],
      );
      assert.equal(calls.some((c) => c.method === 'POST' && c.url.endsWith('/issues/1615/comments')), true);
    }

    // 1c. /webhook isolates per-action errors: if set-status Done fails on issues:closed, unblock-ready STILL runs and promotes #1605
    calls.length = 0;
    globalThis.fetch = async (url, init) => {
      const u = String(url);
      const reqBody = init?.body ? JSON.parse(String(init.body)) : undefined;
      calls.push({ url: u, method: init?.method ?? 'GET', body: reqBody });
      if (u.endsWith('/access_tokens')) return Response.json({ token: 'ghs_iso_token' });
      if (/\/issues\/\d+$/.test(u) && (init?.method ?? 'GET') === 'GET') {
        return Response.json({ number: Number(u.slice(u.lastIndexOf('/') + 1)), state: 'closed' });
      }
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
          return Response.json(scenario === 'reopen-skip-open-pr' ? [{ number: 1640, state: 'open', user: { login: BRIDGE_CONFIG.workerBotLogin, type: 'Bot' }, head: { ref: 'agent/issue-1630', repo: { full_name: REPO } }, base: { ref: 'main', repo: { full_name: REPO } } }] : []);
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
    const u = String(url);
    if (u.endsWith('/access_tokens')) return Response.json({ token: 'ghs_test_token' });
    if (u.includes('/pulls/1620/files')) {
      return Response.json([{ filename: 'app/package.json' }, { filename: 'app/package-lock.json' }]);
    }
    if (u.includes('/issues/1620/comments?')) return Response.json([]);
    if (u.endsWith('/graphql')) {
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
    auto_merge: null,
    user: { login: BRIDGE_CONFIG.dependabotLogin },
    head: {
      ref: 'dependabot/npm_and_yarn/app/vite-8.4.1',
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
      if (u.includes(`/commits/${csSha}/check-runs`)) {
        return Response.json({
          check_runs: [
            { id: 1, name: CHECK_TIER0, status: 'completed', conclusion: 'success' },
            { id: 2, name: 'CodeQL', status: 'completed', conclusion: 'neutral' },
          ],
        });
      }
      if (u.includes('/pulls/1621/files')) {
        return Response.json([{ filename: 'app/package.json' }, { filename: 'app/package-lock.json' }]);
      }
      if (u.includes('/pulls/1621/reviews')) {
        return Response.json([
          { user: { type: 'Bot', login: BRIDGE_CONFIG.reviewBotLogin }, state: 'APPROVED', commit_id: csSha, submitted_at: '2026-12-13T00:00:00Z' },
        ]);
      }
      if (u.includes('/issues/1621/comments?')) {
        return Response.json([]);
      }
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
          head_branch: 'dependabot/npm_and_yarn/app/vite-8.4.1',
          head_sha: csSha,
          pull_requests:
            mode === 'empty-pr-list'
              ? []
              : [
                  {
                    id: 1,
                    number: 1621,
                    url: 'https://api.github.com/repos/signature-studio/signature-studio/pulls/1621',
                    head: { ref: 'dependabot/npm_and_yarn/app/vite-8.4.1', sha: csSha, repo: { id: 10, name: 'signature-studio' } },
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

const mkBridgeNode = ({ number = 1597, state = 'OPEN', type = 'Task', author = { __typename: 'User', login: 'pycabbage' }, subIssues = 0, status = 'Backlog', blockedBy = [], blockedHasNext = false, blockedCursor = null, labels = [], labelsHasNext = false, labelsCursor = null, comments = [], commentsHasPrev = false, commentsCursor = null, isArchived = false } = {}) => ({
  id: `I_${number}`,
  number,
  state,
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
const W_USER = { login: BC.workerBotLogin, type: 'Bot' };
const W_GQL_AUTHOR = { __typename: 'Bot', login: W_BOT };
const acts = (r, i = 0) => r.json.results[i].actions;
const gPage = (nodes, hasNextPage = false, endCursor = null) => ({ pageInfo: { hasNextPage, endCursor }, nodes });
const gJson = (data) => Response.json({ data });
const emptySweepGql = (q) => (q.includes('issues(states: OPEN') ? gJson({ repository: { issues: gPage([]) } }) : q.includes('pullRequests(states: OPEN') ? gJson({ repository: { pullRequests: gPage([]) } }) : undefined);
const postedCmt = (calls, n = 1597) => calls.find((c) => c.method === 'POST' && c.url.endsWith(`/issues/${n}/comments`));
const mkCmtEv = (sender, body, extra = {}) => ({ action: 'created', repository: { full_name: REPO }, sender, issue: { number: 1597, node_id: 'I_1597', state: 'open' }, comment: { body, ...extra } });
const mkPrEv = (action, ref = 'agent/issue-1597', state = action === 'closed' ? 'closed' : 'open') => ({ action, repository: { full_name: REPO }, pull_request: { number: 1640, state, merged: false, user: W_USER, head: { ref, repo: { full_name: REPO } }, base: { ref: 'main', repo: { full_name: REPO } } } });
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
      rest: (u) => (u.endsWith('/issues/1597') ? Response.json({ number: 1597, state: 'closed' }) : undefined),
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
    assert.deepEqual(acts(closedRes).map((a) => a.status ?? a.reason), ['Done', 'kill-switch', 'kill-switch']);
    assert.equal(calls.some((c) => c.url.includes('/comments')), false);

    calls.length = 0;
    const failedRes = await sendKs('issue_comment', mkCmtEv({ login: BC.workerBotLogin, type: 'Bot' }, '<!-- harness-v2:attempt:failed tier=primary stage=agent --> fail', { created_at: '2026-12-03T12:00:00Z' }));
    assert.deepEqual([acts(failedRes)[0].status, acts(failedRes, 1)[0].reason, calls.some((c) => c.url.includes('/comments'))], ['Ready', 'kill-switch', false]);

    calls.length = 0;
    const prOpenedRes = await sendKs('issue_comment', mkCmtEv({ login: BC.workerBotLogin, type: 'Bot' }, '<!-- harness-v2:attempt:pr-opened pr=#99 --> opened', { created_at: '2026-12-03T12:01:00Z' }));
    assert.deepEqual([acts(prOpenedRes)[0].status, acts(prOpenedRes)[1].reason, calls.some((c) => c.url.includes('/comments'))], ['In review', 'kill-switch', false]);

    // Kill-switch attempt:failed with an open PR or null node stays In review; blocked In progress moves to Backlog; blocked Backlog stays Backlog
    for (const [label, issueNode, openPrs, exp] of [
      ['open-pr-stays-in-review', mkBridgeNode({ number: 1597, status: 'In progress' }), [{ number: 500, state: 'open', user: W_USER, head: { ref: 'agent/issue-1597', repo: { full_name: REPO } }, base: { ref: 'main', repo: { full_name: REPO } } }], 'In review'],
      ['null-issue-stays-in-review', null, [], 'In review'],
      ['blocked-in-progress-to-backlog', mkBridgeNode({ number: 1597, status: 'In progress', blockedBy: [{ state: 'OPEN' }] }), [], 'Backlog'],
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
      rest: (u) => (u.endsWith('/issues/1597') ? Response.json({ number: 1597, state: 'closed' }) : undefined),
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
      if (q.includes('pullRequests(states: OPEN')) return gJson({ repository: { pullRequests: v.after ? gPage([{ number: 501, headRefName: 'agent/issue-1597', headRepository: { nameWithOwner: 'attacker/fork' }, author: W_GQL_AUTHOR }]) : gPage([{ number: 500, headRefName: 'agent/issue-1599', headRepository: { nameWithOwner: REPO }, author: W_GQL_AUTHOR }], true, 'pr_p2') } });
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
    const sPrs = Array.from({ length: 105 }, (_, i) => ({ number: 5000 + i, headRefName: `agent/issue-${i < 80 ? 2000 + i : 3000 + i}`, headRepository: { nameWithOwner: REPO }, author: W_GQL_AUTHOR }));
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
    const wc = (m, b) => botCmt(minsAgo(m), W_BOT, b), pO = wc(30, `${BC.attemptPrOpenedPrefix} tier=primary --> P`), fB = `${BC.attemptFailedPrefix} tier=primary stage=judge --> f`, rC = botCmt(minsAgo(15), 'oc-pm-for-signature-studio', `${BC.llmReviewMarker} #1616 (1111111aaaa): x`), kC = wc(12, '<!-- harness-v2:restack-conflict pr=#121 --> c'), sC = botCmt(new Date(Date.now() - 10 * 60 * 1000).toISOString(), W_BOT, `${BC.startedMarker} r`), staleStartC = wc(150, `${BC.startedMarker} stale`), U = BC.unblockedRetryMarker;
    const mkIr = (number, comments, status = 'In review') => mkBridgeNode({ number, status, blockedBy: [{ state: 'CLOSED' }], comments });
    const inRevD = mkIr(1612, [decompCmt]), ns = [1612, 1613, 1614, 1615, 1616, 1617, 1618, 1619, 1620, 1621, 1622];
    const byId = new Map([decompReady, plainReady, inFlight, inRevD, mkIr(1613, []), mkIr(1614, [decompCmt, pO]), mkIr(1615, [decompCmt, pO, wc(20, fB)]), mkIr(1616, [decompCmt, pO, rC]), mkIr(1617, [sC, decompCmt], 'In progress'), mkIr(1618, [decompCmt, pO], 'Backlog'), mkIr(1619, [decompCmt, pO], 'Backlog'), mkIr(1620, [decompCmt, pO]), mkIr(1621, [decompCmt, pO, kC]), mkIr(1622, [staleStartC, decompCmt], 'In progress')].map((n) => [n.id, n]));
    const evCalls = [];
    globalThis.fetch = mkBridgeFetch(evCalls, {
      rest: (u) => {
        if (u.endsWith('/issues/1700')) return Response.json({ number: 1700, state: 'closed' });
        if (u.includes('/blocking')) return Response.json([1599, 1605, 1609, ...ns].map((n) => ({ number: n, node_id: `I_${n}`, state: 'open' })));
        const pm = /agent%2Fissue-(161[45689]|162[01])/.exec(u);
        if (pm) { const n = Number(pm[1]); return Response.json([{ number: n - 1500, state: 'open', user: W_USER, head: { ref: `agent/issue-${n}`, sha: String(n % 10).repeat(40), repo: { full_name: REPO } }, base: { ref: 'main', repo: { full_name: REPO } } }]); }
        if (/\/pulls\/120$/.test(u)) return Response.json({ number: 120, state: 'open', user: W_USER, mergeable: false, mergeable_state: 'dirty' });
        if (/\/pulls\/11[489]$/.test(u)) return Response.json({ number: 114, state: 'open', user: W_USER, mergeable: true, mergeable_state: 'clean' });
        if (u.includes('/check-runs')) return Response.json({ check_runs: [u.includes('9'.repeat(40)) ? { name: 'Tier-0', status: 'completed', conclusion: 'failure' } : { name: 'Tier-0', status: 'in_progress', conclusion: null }] });
      },
      graphql: (q, v) => (q.includes('node(id: $id)') ? gJson({ node: byId.get(v.id) ?? null }) : emptySweepGql(q)),
    });
    const evRes = await sendWebhook('issues', { action: 'closed', repository: { full_name: REPO }, issue: { number: 1700, node_id: 'I_1700', state: 'closed' } });
    assert.deepEqual([evRes.status, acts(evRes)[1].promoted, acts(evRes)[1].triggered], [200, [1599, 1605, 1612, 1615, 1616, 1619, 1620, 1621], [1599, 1605, 1612, 1615, 1616, 1619, 1620, 1621]]);
    assert.deepEqual([1599, 1605, 1609, ...ns].map((n) => postedCmt(evCalls, n)?.body?.body), [U, BC.runMarker, undefined, U, undefined, undefined, U, U, undefined, undefined, U, U, U, undefined]);
    const rbCalls = [], finNode = mkIr(1617, [sC, decompCmt, wc(1, fB)]);
    globalThis.fetch = mkBridgeFetch(rbCalls, {
      rest: (u) => (u.endsWith('/issues/1700') ? Response.json({ number: 1700, state: 'closed' }) : u.includes('/blocking') ? Response.json([{ number: 1612, node_id: 'I_1612', state: 'open' }]) : u.includes('/1612/comments') ? new Response('e', { status: 502 }) : undefined),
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
        rest: (u) => (u.endsWith('/pulls/1640') ? Response.json({ number: 1640, state: 'open', draft: false, user: W_USER, head: { ref: 'agent/issue-1597', sha: liveSha, repo: { full_name: REPO } }, base: { ref: 'main', repo: { full_name: REPO } } }) : undefined),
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
      globalThis.fetch = mkBridgeFetch(calls, {
        rest: (u) =>
          u.endsWith('/pulls/1640')
            ? Response.json({
                number: 1640,
                state: 'open',
                merged: false,
                draft: false,
                user: W_USER,
                mergeable: false,
                mergeable_state: 'dirty',
                head: { ref: 'agent/issue-1597', sha: 'a'.repeat(40), repo: { full_name: REPO } },
                base: { ref: 'main', repo: { full_name: REPO } },
              })
            : undefined,
        graphql: (q) => (q.includes('issue(number: $number)') ? gJson({ repository: { issue: mkBridgeNode({ status: 'In review', comments: cmts }) } }) : undefined),
      });
      const res = await sendWebhook('pull_request', mkPrEv('dequeued'));
      const posted = postedCmt(calls);
      assert.equal(Boolean(posted), mode === 'recover', mode);
      assert.equal(mode === 'recover' ? posted.body.body : acts(res)[0].skipped, mode === 'recover' ? BC.mergeConflictMarker : true, mode);
    }

    const [sha1, sha2, sha3] = ['1'.repeat(40), '2'.repeat(40), '3'.repeat(40)];
    const ciM = (s) => `<!-- project-bridge:run:ci-failure sha=${s} -->`;
    const cr = (name, conclusion = 'failure') => ({ name, conclusion, app: { slug: 'github-actions' } });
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
      ['cross-sha-limit-llm-review-handled', sha3, [...manyCi, botCmt(agoIso(10), W_BOT, `${prM} PR`), botCmt(agoIso(8), R_BOT, `${BC.llmReviewMarker} PR #1640 (${sha3.slice(0, 12)}): fix`), botCmt(agoIso(7), B_BOT, BC.llmSendbackMarker), botCmt(agoIso(6), W_BOT, `${prM} PR`)], ciRuns.t0, sha3, 'skip'],
      ['unhandled-pending-llm-review-launches-sendback', sha3, [...manyCi, botCmt(agoIso(10), W_BOT, `${prM} PR`), botCmt(agoIso(8), R_BOT, `${BC.llmReviewMarker} PR #1640 (${sha3.slice(0, 12)}): fix`)], ciRuns.t0, sha3, 'llm-sendback'],
      ['llm-review-only-skip', sha1, [botCmt(agoIso(15), W_BOT, `${prM} PR`), botCmt(agoIso(12), R_BOT, `${BC.llmReviewMarker} PR #1640 (${sha1.slice(0, 12)}): fix`), botCmt(agoIso(11), B_BOT, BC.llmSendbackMarker), botCmt(agoIso(10), W_BOT, `${prM} PR`)], ciRuns.llm, sha1, 'skip'],
      ['llm-review-only-unhandled-launches-sendback', sha1, [botCmt(agoIso(15), W_BOT, `${prM} PR`), botCmt(agoIso(12), R_BOT, `${BC.llmReviewMarker} PR #1640 (${sha1.slice(0, 12)}): fix`)], ciRuns.llm, sha1, 'llm-sendback'],
      ['preview-deploy-only-skip', sha1, [botCmt(agoIso(15), W_BOT, `${prM} PR`)], ciRuns.prev, sha1, 'skip'],
      ['auto-merge-gate-only-skip', sha1, [botCmt(agoIso(15), W_BOT, `${prM} PR`)], ciRuns.amg, sha1, 'skip'],
      ['stale-pr-sha-skip', sha1, [botCmt(agoIso(15), W_BOT, `${prM} PR`)], ciRuns.t0, sha2, 'skip'],
    ]) {
      const calls = [];
      globalThis.fetch = mkBridgeFetch(calls, {
        rest: (u) => (u.includes(`/commits/${sha}/pulls`) ? Response.json([{ number: 1640, state: 'open', draft: false, user: W_USER, head: { ref: 'agent/issue-1597', sha: prSha, repo: { id: 1, full_name: REPO } }, base: { ref: 'main', repo: { id: 1, full_name: REPO } } }]) : u.includes('/check-suites/888/check-runs') ? Response.json({ check_runs: runs }) : undefined),
        graphql: (q) => (q.includes('issue(number: $number)') ? gJson({ repository: { issue: mkBridgeNode({ status: 'In review', comments: cmts }) } }) : undefined),
      });
      const res = await sendWebhook('check_suite', { action: 'completed', repository: { full_name: REPO }, check_suite: { id: 888, app: { slug: 'github-actions' }, conclusion: 'failure', head_branch: 'agent/issue-1597', head_sha: sha, pull_requests: [] } });
      const posted = postedCmt(calls);
      if (expectKind === 'ci') {
        assert.equal(posted?.body?.body, ciM(sha), mode);
      } else if (expectKind === 'llm-sendback') {
        assert.equal(posted?.body?.body, BC.llmSendbackMarker, mode);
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
      rest: (u) => (u.endsWith('/issues/1596') ? Response.json({ number: 1596, state: 'closed' }) : u.includes('/dependencies/blocking') ? Response.json([{ number: 1605, node_id: 'I_1605', state: 'open' }]) : undefined),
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
    const okC = [ok(10, CHECK_TIER0), ok(11, 'LLM Code Review'), ok(12, 'CodeQL'), ok(13, 'Auto-Merge Gate (app-ci)', 'failure')];
    const okP1 = Array.from({ length: 100 }, (_, i) => ok(i + 1, `C${i}`));
    const rPr = { number: 1640, state: 'open', draft: false, auto_merge: null, user: W_USER, head: { ref: 'agent/issue-1597', sha: shaA, repo: { id: 1, full_name: REPO } }, base: { ref: 'main', repo: { id: 1, full_name: REPO } } };
    const rMk = `<!-- project-bridge:auto-merge:recheck pr=#1640 sha=${shaA} -->`;
    for (const [mode, prData, checkRunPages, issueComments, rawPrs, expectPosted, expectReason] of [
      ['paginated-post', rPr, [okP1, okC], [{ user: { login: 'pycabbage', type: 'User' }, body: rMk }], [], true, null],
      ['early-pending', rPr, [[...okC, ok(20, 'Tier-1 E2E', null, 'in_progress')]], [], [], false, 'checks-pending'],
      ['failing-check', rPr, [[...okC, ok(21, 'Tier-1 Perf Gate', 'failure')]], [], [], false, 'checks-failing'],
      ['non-array-runs', rPr, [{ unexpected: true }], [], [], false, 'unverified-check-runs'],
      ['dedupe', rPr, [okC], [{ user: { login: BC.botLogin, type: 'Bot' }, body: rMk }], [{ number: 1640, head: { ref: 'agent/issue-1597', sha: shaA, repo: { id: 1 } }, base: { ref: 'main', repo: { id: 1 } } }], false, 'auto-merge-recheck-cooldown'],
      ['after-cooldown', rPr, [okC], [{ created_at: agoIso(3), user: { login: BC.botLogin, type: 'Bot' }, body: rMk }], [{ number: 1640, head: { ref: 'agent/issue-1597', sha: shaA, repo: { id: 1 } }, base: { ref: 'main', repo: { id: 1 } } }], true, null],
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
          if (u.includes('/pulls/1640/files?')) return Response.json([{ filename: 'README.md' }]);
          if (u.includes('/pulls/1640/reviews')) return Response.json([{ user: { type: 'Bot', login: BC.reviewBotLogin }, state: 'APPROVED', commit_id: shaA }]);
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
    globalThis.fetch = mkBridgeFetch(ksCodeqlCalls);
    const ksCodeqlRes = await sendKsOn('check_suite', {
      action: 'completed',
      repository: { full_name: REPO },
      check_suite: { id: 902, app: { slug: 'github-advanced-security' }, conclusion: 'success', head_branch: 'agent/issue-1597', head_sha: shaA, pull_requests: [] },
    });
    assert.deepEqual([ksCodeqlRes.json.killSwitch, acts(ksCodeqlRes)[0].reason, ksCodeqlCalls.length], [true, 'kill-switch', 0]);

    // Dependabot check_suite success/neutral on github-advanced-security + partial rawPrs fallback (with Wave 34 allowlist + oc-pm APPROVED + checks ready guards)
    for (const [conclusion, expectedRule] of [
      ['success', 'dependabot-check-suite-recheck'],
      ['neutral', 'dependabot-codeql-neutral-recheck'],
    ]) {
      const depCalls = [];
      const depPr = { number: 1645, state: 'open', draft: false, auto_merge: null, user: { login: BC.dependabotLogin }, head: { ref: 'dependabot/npm/vite', sha: shaA, repo: { id: 1, full_name: REPO } }, base: { ref: 'main', repo: { id: 1, full_name: REPO } } };
      globalThis.fetch = mkBridgeFetch(depCalls, {
        rest: (u) => {
          if (u.includes(`/commits/${shaA}/check-runs`)) return Response.json({ check_runs: [{ id: 1, name: CHECK_TIER0, status: 'completed', conclusion: 'success' }, { id: 2, name: 'CodeQL', status: 'completed', conclusion }] });
          if (u.includes(`/commits/${shaA}/pulls`)) return Response.json([depPr]);
          if (u.endsWith('/pulls/1645')) return Response.json(depPr);
          if (u.includes('/pulls/1645/files')) return Response.json([{ filename: 'app/package.json' }, { filename: 'app/package-lock.json' }]);
          if (u.includes('/pulls/1645/reviews')) return Response.json([{ user: { type: 'Bot', login: BC.reviewBotLogin }, state: 'APPROVED', commit_id: shaA, submitted_at: agoIso(5) }]);
          if (u.includes('/issues/1645/comments?')) return Response.json([]);
        },
      });
      const depRes = await sendWebhook('check_suite', {
        action: 'completed',
        repository: { full_name: REPO },
        check_suite: { id: 903, app: { slug: 'github-advanced-security' }, conclusion, head_branch: 'dependabot/npm/vite', head_sha: shaA, pull_requests: [{ number: 1645 }] },
      });
      assert.deepEqual([depRes.json.results[0].rule, postedCmt(depCalls, 1645)?.body?.body], [expectedRule, `<!-- project-bridge:dependabot:recheck ${shaA} -->`], conclusion);
    }

    // 2. P0-3: CodeQL / Analyze (refs/pull/) / timed_out / partial rawPrs / pr-review crash 1x rerun & 2nd-crash breaker
    const agentPr = { number: 1640, state: 'open', draft: false, user: W_USER, head: { ref: 'agent/issue-1597', sha: shaA, repo: { id: 1, full_name: REPO } }, base: { ref: 'main', repo: { id: 1, full_name: REPO } } };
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
    const rev = (sha, state = 'CHANGES_REQUESTED', submittedAt = agoIso(10)) => ({ user: { login: BC.reviewBotLogin, type: 'Bot' }, state, commit_id: sha, submitted_at: submittedAt });
    for (const [m, reviews, extraC, expectKind, expectSkip] of [
      ['review-present-handled', [rev(shaA, 'CHANGES_REQUESTED', agoIso(12))], [botCmt(agoIso(10), B_BOT, BC.llmSendbackMarker), botCmt(agoIso(8), W_BOT, `${prM} PR`)], 'skip', 'llm-review-handled'],
      ['review-present-unhandled-sendback', [rev(shaA, 'CHANGES_REQUESTED', agoIso(10))], [], 'llm-sendback', null],
      ['review-approved-automerge-recheck', [rev(shaA, 'APPROVED', agoIso(10))], [], 'recheck', null],
      ['non-array-rev', { unexpected: true }, [], 'skip', 'unverified-reviews'],
      ['first-rerun', [rev(shaB)], [{ createdAt: agoIso(0.5), author: { __typename: 'User', login: 'pycabbage' }, body: rrMk }], 'rerun', null],
      ['cooldown-skip', [], [botCmt(agoIso(1), B_BOT, rrMk)], 'skip', 'pr-review-rerun-cooldown'],
      ['after-cooldown', [], [botCmt(agoIso(3), B_BOT, rrMk)], 'rerun', null],
    ]) {
      const calls = [];
      globalThis.fetch = mkBridgeFetch(calls, {
        rest: (u) => {
          if (u.includes(`/commits/${shaA}/pulls`)) return Response.json([{ ...agentPr, auto_merge: null }]);
          if (u.includes('/check-suites/911/check-runs')) return Response.json({ check_runs: [{ name: 'LLM Code Review', conclusion: 'failure', app: { slug: 'github-actions' } }] });
          if (u.includes('/pulls/1640/reviews')) return Response.json(reviews);
          if (u.includes('/pulls/1640/files?')) return Response.json([{ filename: 'README.md' }]);
          if (u.includes(`/commits/${shaA}/check-runs`)) return Response.json({ check_runs: [ok(1, CHECK_TIER0), { ...ok(2, 'LLM Code Review', 'failure'), app: { slug: 'github-actions' } }] });
        },
        graphql: (q) => (q.includes('issue(number: $number)') ? gJson({ repository: { issue: mkBridgeNode({ status: 'In review', comments: [botCmt(agoIso(15), W_BOT, `${prM} PR`), ...extraC] }) } }) : undefined),
      });
      const res = await sendWebhook('check_suite', { action: 'completed', repository: { full_name: REPO }, check_suite: { id: 911, app: { slug: 'github-actions' }, conclusion: 'failure', head_branch: 'agent/issue-1597', head_sha: shaA, pull_requests: [] } });
      assert.equal(postedCmt(calls, 1640), undefined, m);
      if (expectKind === 'rerun') {
        assert.deepEqual([postedCmt(calls, 1597)?.body?.body, acts(res)[0].prReviewRerun], [rrMk, true], m);
      } else if (expectKind === 'llm-sendback') {
        assert.deepEqual([postedCmt(calls, 1597)?.body?.body, acts(res)[0].triggered], [BC.llmSendbackMarker, true], m);
      } else if (expectKind === 'recheck') {
        assert.deepEqual([postedCmt(calls, 1597)?.body?.body, acts(res)[0].autoMergeRecheck], [rMk, true], m);
      } else {
        assert.deepEqual([postedCmt(calls, 1597), acts(res)[0].skipped, acts(res)[0].reason], [undefined, true, expectSkip], m);
      }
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
    globalThis.fetch = mkBridgeFetch(ksPrOpenCalls);
    const ksPrOpenRes = await sendKsOn('issue_comment', mkCmtEv({ login: BC.workerBotLogin, type: 'Bot' }, `${prM} PR opened`, { created_at: nowIso }));
    assert.deepEqual([acts(ksPrOpenRes)[0].status, acts(ksPrOpenRes)[1].reason, ksPrOpenCalls.some((c) => c.url.includes('/comments'))], ['In review', 'kill-switch', false]);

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
    globalThis.fetch = mkBridgeFetch(ksRestackCalls);
    const ksRestackRes = await sendKsOn('issue_comment', mkCmtEv({ login: BC.workerBotLogin, type: 'Bot' }, '<!-- harness-v2:restack-conflict pr=#1640 --> Rebase conflict'));
    assert.deepEqual([ksRestackRes.json.killSwitch, acts(ksRestackRes)[0].reason, ksRestackCalls.length], [true, 'kill-switch', 0]);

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
          if (ru.endsWith('/issues/1700')) return Response.json({ number: 1700, state: 'closed' });
          if (ru.includes('/dependencies/blocking')) {
            return Response.json([1605, 1606, 1607, 1608].map((n) => ({ number: n, node_id: `I_${n}`, state: 'open' })));
          }
          if (ru.includes('/pulls?state=open') && ru.includes('agent%2Fissue-1605')) {
            return Response.json([{ number: 1705, state: 'open', user: W_USER, head: { ref: 'agent/issue-1605', repo: { full_name: REPO } }, base: { ref: 'main', repo: { full_name: REPO } } }]);
          }
          if (ru.includes('/pulls?state=open') && ru.includes('agent%2Fissue-1606')) {
            return Response.json([{ number: 1706, state: 'open', user: W_USER, head: { ref: 'agent/issue-1606', repo: { full_name: REPO } }, base: { ref: 'main', repo: { full_name: REPO } } }]);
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


test('project-bridge Wave 22 L-119 edge-triggered kill-switch resume via BRIDGE_STATE_KV', async () => {
  const nowMs = Date.parse('2026-12-08T03:00:00Z');
  const minsAgo = (m) => new Date(nowMs - m * 60 * 1000).toISOString();
  const R_BOT = 'oc-pm-for-signature-studio';
  const sha = (ch) => ch.repeat(40);
  const mkStateKv = (initial = null) => {
    const store = new Map();
    if (initial !== null) store.set(BC.killSwitchResumeStateKey, typeof initial === 'string' ? initial : JSON.stringify(initial));
    const puts = [];
    const gets = [];
    return {
      store,
      puts,
      gets,
      kv: {
        get: async (k) => (gets.push(k), store.get(k) ?? null),
        put: async (k, v) => {
          puts.push({ k, v: JSON.parse(v) });
          store.set(k, v);
        },
      },
    };
  };

  // Unit tests for readKillSwitchResumeState & extended inspectIssueComments
  assert.equal(await readKillSwitchResumeState({}), null);
  assert.equal(await readKillSwitchResumeState({ BRIDGE_STATE_KV: { get: async () => 'not-json' } }), null);
  assert.equal(await readKillSwitchResumeState({ BRIDGE_STATE_KV: { get: async () => '{"lastSeen":"maybe"}' } }), null);
  assert.equal(await readKillSwitchResumeState({ BRIDGE_STATE_KV: { get: async () => { throw new Error('kv down'); } } }), null);

  const cmtInspect = inspectIssueComments(
    mkBridgeNode({
      number: 1702,
      comments: [
        botCmt(minsAgo(40), B_BOT, `<!-- project-bridge:run:ci-failure sha=${sha('a')} -->`),
        botCmt(minsAgo(39), W_BOT, `${BC.startedMarker} run`),
        botCmt(minsAgo(35), R_BOT, `${BC.llmReviewMarker} PR #1704 (${sha('a').slice(0, 12)}): fix`),
        botCmt(minsAgo(30), W_BOT, `${BC.attemptFailedPrefix} tier=primary stage=judge --> fail`),
      ],
    }),
    nowMs,
  );
  assert.deepEqual(
    [cmtInspect.hasUnhandledAttemptFailed, cmtInspect.latestBridgeRunAt, cmtInspect.pendingLlmReview?.prNumber, cmtInspect.inFlightLease],
    [true, Date.parse(minsAgo(40)), 1704, false],
  );
  const retryCleared = inspectIssueComments(
    mkBridgeNode({
      number: 1599,
      comments: [
        botCmt(minsAgo(200), W_BOT, `${BC.attemptFailedPrefix} tier=primary stage=agent --> fail`),
        botCmt(minsAgo(5), B_BOT, BC.retryMarker),
      ],
    }),
    nowMs,
  );
  assert.equal(retryCleared.hasUnhandledAttemptFailed, false);
  const restackInspect = inspectIssueComments(
    mkBridgeNode({
      number: 1705,
      comments: [
        botCmt(minsAgo(30), W_BOT, `${BC.startedMarker} run`),
        botCmt(minsAgo(20), W_BOT, '<!-- harness-v2:restack-conflict pr=#1706 --> conflict at birth'),
        botCmt(minsAgo(18), W_BOT, `${BC.attemptPrOpenedPrefix} tier=primary --> PR`),
      ],
    }),
    nowMs,
  );
  assert.deepEqual(
    [restackInspect.hasPendingRestackConflict, restackInspect.pendingRestackConflictPr, restackInspect.inFlightLease],
    [true, 1706, false],
  );
  const amRecheckInspect = inspectIssueComments(
    mkBridgeNode({
      number: 1706,
      comments: [botCmt(minsAgo(5), B_BOT, `${BC.autoMergeRecheckPrefix}pr=#1706 sha=${sha('b')} -->`)],
    }),
    nowMs,
  );
  assert.equal(amRecheckInspect.latestAutoMergeRecheckMs.get(`1706:${sha('b')}`), Date.parse(minsAgo(5)));

  const mkGqlPr = ({
    number,
    issue,
    shaVal,
    isDraft = false,
    baseRefName = 'main',
    mergeable = 'MERGEABLE',
    mergeStateStatus = 'BLOCKED',
    autoMergeRequest = null,
    reviews = [],
    reviewsHasNext = false,
    checks = [],
    checksHasNext = false,
    omitRollup = false,
  }) => ({
    number,
    isDraft,
    headRefName: `agent/issue-${issue}`,
    headRefOid: shaVal,
    baseRefName,
    headRepository: { nameWithOwner: REPO },
    mergeable,
    mergeStateStatus,
    autoMergeRequest,
    author: W_GQL_AUTHOR,
    reviews: { pageInfo: { hasNextPage: reviewsHasNext, hasPreviousPage: false }, nodes: reviews },
    commits: {
      nodes: [
        {
          commit: {
            statusCheckRollup: omitRollup
              ? null
              : {
                  contexts: {
                    pageInfo: { hasNextPage: checksHasNext },
                    nodes: checks.map((c) => ({ __typename: 'CheckRun', ...c })),
                  },
                },
          },
        },
      ],
    },
  });

  const mkNodeWithItemId = (opts) => {
    const n = mkBridgeNode(opts);
    if (n.projectItems.nodes[0]) n.projectItems.nodes[0].id = `PVTI_I_${opts.number}`;
    return n;
  };
  const lean = (a) => a.map(({ id, number, state, author, repository, issueType, subIssues, projectItems }) => ({ id, number, state, author, repository, issueType, subIssues, projectItems }));

  const origFetch = globalThis.fetch;
  try {
    // 1. Kill-switch ON marks BRIDGE_STATE_KV once (dedupes redundant writes); passive-only webhook does not write; non-passive drop writes
    let ksVal = 'on';
    const state1 = mkStateKv();
    const env1 = () => ({ ...mkTestEnv('l119-secret', async () => ksVal), BRIDGE_STATE_KV: state1.kv });
    const calls = [];
    globalThis.fetch = mkBridgeFetch(calls, {
      rest: (u) => (u.endsWith('/issues/1597') ? Response.json({ number: 1597, state: 'closed' }) : undefined),
      graphql: (q) => (q.includes('node(id: $id)') ? gJson({ node: mkBridgeNode({ number: 1597, status: 'In review' }) }) : emptySweepGql(q)),
    });
    const passiveOnlyRes = await mkSignedWebhook(env1())('issue_comment', mkCmtEv({ login: BC.workerBotLogin, type: 'Bot' }, `${BC.startedMarker} started`, { created_at: minsAgo(1) }));
    assert.equal(passiveOnlyRes.status, 200);
    assert.equal(state1.puts.length, 0, 'passive-only webhook must not mark resumePending');

    await handleScheduled({ cron: '*/2 * * * *' }, env1(), { nowMs });
    assert.equal(state1.puts.length, 1);
    assert.deepEqual([state1.puts[0].v.lastSeen, state1.puts[0].v.resumePending, state1.puts[0].v.resumeTicks], ['on', true, 0]);
    await handleScheduled({ cron: '*/2 * * * *' }, env1(), { nowMs: nowMs + 60_000 });
    assert.equal(state1.puts.length, 1, 'second killSwitch=on tick must skip redundant KV write');

    const stateHook = mkStateKv({ lastSeen: 'off', resumePending: false, updatedAt: minsAgo(60) });
    const envHook = { ...mkTestEnv('l119-hook', async () => 'on'), BRIDGE_STATE_KV: stateHook.kv };
    const dropRes = await mkSignedWebhook(envHook)('issue_comment', mkCmtEv({ login: BC.reviewBotLogin, type: 'Bot' }, `${BC.llmReviewMarker} PR #1640 (${sha('a').slice(0, 12)}): fix`));
    assert.deepEqual([dropRes.json.killSwitch, stateHook.puts.length, stateHook.puts[0].v.resumePending], [true, 1, true]);
    await mkSignedWebhook(envHook)('issues', { action: 'closed', repository: { full_name: REPO }, issue: { number: 1597, node_id: 'I_1597', state: 'closed' } });
    assert.equal(stateHook.puts.length, 1, 'subsequent webhook drop while already on+pending must skip redundant KV write');

    // 2. Steady-state killSwitch=off with resumePending=false NEVER scans In review or runs reconcileKillSwitchResume (L-115)
    ksVal = 'off';
    const steadyState = mkStateKv({ lastSeen: 'off', resumePending: false, updatedAt: minsAgo(10) });
    const steadyCalls = [];
    const steadyInRev = mkNodeWithItemId({ number: 1800, status: 'In review', comments: [botCmt(minsAgo(30), W_BOT, `${BC.attemptFailedPrefix} tier=primary stage=agent --> f`)] });
    globalThis.fetch = mkBridgeFetch(steadyCalls, {
      graphql: (q) => (q.includes('issues(states: OPEN') ? gJson({ repository: { issues: gPage(lean([steadyInRev])) } }) : q.includes('pullRequests(states: OPEN') ? gJson({ repository: { pullRequests: gPage([]) } }) : undefined),
    });
    const steadyRes = await handleScheduled({ cron: '*/2 * * * *' }, { ...mkTestEnv('l119-steady', async () => 'off'), BRIDGE_STATE_KV: steadyState.kv }, { nowMs });
    assert.equal(steadyRes.resume, undefined, 'steady-state off must not run kill-switch resume');
    assert.equal(steadyCalls.some((c) => c.url.includes('/comments')), false);
    assert.equal(steadyState.puts.length, 0);

    // 3. Full on -> off resume: sweepUnblocked runs FIRST, then reconcileKillSwitchResume handles ALL Case A & Case B scenarios while strictly respecting L-115 guards
    const prSha = (n) => String(n % 10).repeat(40);
    const resumeIssues = [
      // Unstarted Backlog: handled FIRST by sweepUnblocked (not starved, not double-triggered!)
      mkNodeWithItemId({ number: 2001, status: 'Backlog' }),
      // Strict L-115 / L-119 guards: #2002 (>180m dropped attempt:failed) is strictly ignored by L-119 reconcileKillSwitchResume and recovered ONLY by L-130 Layer 4c dead-worker recovery; #2023 (<=180m) and #2003..#2009 MUST NEVER BE TOUCHED by either
      mkNodeWithItemId({ number: 2002, status: 'In progress', comments: [botCmt(minsAgo(200), W_BOT, `${BC.attemptFailedPrefix} tier=primary stage=agent --> f`)] }),
      mkNodeWithItemId({ number: 2023, status: 'In progress', comments: [botCmt(minsAgo(180), W_BOT, `${BC.attemptFailedPrefix} tier=primary stage=agent --> live-180m`)] }),
      mkNodeWithItemId({ number: 2003, status: 'In review', type: 'Bug', comments: [botCmt(minsAgo(30), W_BOT, `${BC.attemptFailedPrefix} tier=primary stage=agent --> f`)] }),
      mkNodeWithItemId({ number: 2004, status: 'In review', author: { __typename: 'User', login: 'external' }, comments: [botCmt(minsAgo(30), W_BOT, `${BC.attemptFailedPrefix} tier=primary stage=agent --> f`)] }),
      mkNodeWithItemId({ number: 2005, status: 'In review', subIssues: 1, comments: [botCmt(minsAgo(30), W_BOT, `${BC.attemptFailedPrefix} tier=primary stage=agent --> f`)] }),
      mkNodeWithItemId({ number: 2006, status: 'In review', blockedBy: [{ state: 'OPEN' }], comments: [botCmt(minsAgo(30), W_BOT, `${BC.attemptFailedPrefix} tier=primary stage=agent --> f`)] }),
      mkNodeWithItemId({ number: 2007, status: 'In review', labels: [{ name: 'needs-owner' }], comments: [botCmt(minsAgo(30), W_BOT, `${BC.attemptFailedPrefix} tier=primary stage=agent --> f`)] }),
      mkNodeWithItemId({ number: 2008, status: 'In review', comments: [botCmt(minsAgo(10), W_BOT, `${BC.startedMarker} live`)] }),
      mkNodeWithItemId({ number: 2009, status: 'In review', comments: [botCmt(minsAgo(30), W_BOT, `${BC.attemptFailedPrefix} tier=primary stage=agent --> f`)] }), // has draft PR only -> skip
      // Case A.1: GraphQL CONFLICTING/DIRTY -> merge-conflict
      mkNodeWithItemId({ number: 2010, status: 'In review', comments: [botCmt(minsAgo(60), W_BOT, `${BC.attemptPrOpenedPrefix} tier=primary --> P`)] }),
      // Case A.1: GraphQL UNKNOWN -> REST warm returns dirty -> merge-conflict
      mkNodeWithItemId({ number: 2011, status: 'In review', comments: [botCmt(minsAgo(60), W_BOT, `${BC.attemptPrOpenedPrefix} tier=primary --> P`)] }),
      // Case A.2: pendingLlmReview comment -> llm-sendback
      mkNodeWithItemId({ number: 2012, status: 'In review', comments: [botCmt(minsAgo(60), W_BOT, `${BC.attemptPrOpenedPrefix} tier=primary --> P`), botCmt(minsAgo(50), R_BOT, `${BC.llmReviewMarker} PR #3012 (${prSha(2012).slice(0, 12)}): fix`)] }),
      // Case A.2: un-commented CHANGES_REQUESTED review via REST fallback (reviews.hasNextPage=true) -> llm-sendback
      mkNodeWithItemId({ number: 2013, status: 'In review', comments: [botCmt(minsAgo(70), B_BOT, BC.runMarker), botCmt(minsAgo(60), W_BOT, `${BC.attemptPrOpenedPrefix} tier=primary --> P`)] }),
      // Case A.3: Open PR + unhandled attempt:failed (like #1702 without matching review comment) -> retry
      mkNodeWithItemId({ number: 2014, status: 'In review', comments: [botCmt(minsAgo(60), B_BOT, BC.runMarker), botCmt(minsAgo(40), W_BOT, `${BC.attemptFailedPrefix} tier=primary stage=judge --> fail`)] }),
      // Case A.4a: Only pr-review check (resolve) failed + no review verdict -> pr-review:rerun
      mkNodeWithItemId({ number: 2015, status: 'In review', comments: [botCmt(minsAgo(60), W_BOT, `${BC.attemptPrOpenedPrefix} tier=primary --> P`)] }),
      // Case A.4b: Blocking check CANCELLED (ignoring cancelled matrix placeholder) via REST fallback (empty rollup) -> ci-failure
      mkNodeWithItemId({ number: 2016, status: 'In review', comments: [botCmt(minsAgo(60), W_BOT, `${BC.attemptPrOpenedPrefix} tier=primary --> P`)] }),
      // Case A.4c: oc-pm APPROVED superseding stale failed LLM Code Review + pre-pause (>120s) failed recheck + main base + autoMergeRequest null -> auto-merge:recheck (Nit 2 cooldown)
      mkNodeWithItemId({ number: 2017, status: 'In review', comments: [botCmt(minsAgo(60), W_BOT, `${BC.attemptPrOpenedPrefix} tier=primary --> P`), botCmt(minsAgo(10), B_BOT, `${BC.autoMergeRecheckPrefix}pr=#3017 sha=${prSha(2017)} -->`)] }),
      // Case A.4 skip: blocking check still IN_PROGRESS -> skip
      mkNodeWithItemId({ number: 2018, status: 'In review', comments: [botCmt(minsAgo(60), W_BOT, `${BC.attemptPrOpenedPrefix} tier=primary --> P`)] }),
      // Case B.1: No open PR + pm-decomposed unblocked in Backlog -> Ready + unblocked-retry
      mkNodeWithItemId({ number: 2019, status: 'Backlog', blockedBy: [{ state: 'CLOSED' }], comments: [botCmt(minsAgo(80), W_BOT, '<!-- harness-v2:pm-decomposed prereq=#999 --> split')] }),
      // Case B.2: No open PR + In review with expired bridge:run (no attempt:failed, nothing to review) -> In progress + retry
      mkNodeWithItemId({ number: 2020, status: 'In review', comments: [botCmt(minsAgo(200), B_BOT, BC.runMarker)] }),
      // Case B.2: No open PR + unhandled attempt:failed in In review -> In progress + retry
      mkNodeWithItemId({ number: 2021, status: 'In review', comments: [botCmt(minsAgo(90), W_BOT, `${BC.attemptFailedPrefix} tier=primary stage=agent --> fail`)] }),
      // Case B.1 already Ready: pm-decomposed in Ready -> post unblocked-retry without redundant Ready mutation
      mkNodeWithItemId({ number: 2022, status: 'Ready', blockedBy: [{ state: 'CLOSED' }], comments: [botCmt(minsAgo(80), W_BOT, '<!-- harness-v2:pm-decomposed prereq=#999 --> split')] }),
    ];
    const resumePrs = [
      mkGqlPr({ number: 3009, issue: 2009, shaVal: prSha(2009), isDraft: true }),
      mkGqlPr({ number: 3010, issue: 2010, shaVal: prSha(2010), mergeable: 'CONFLICTING', mergeStateStatus: 'DIRTY' }),
      mkGqlPr({ number: 3011, issue: 2011, shaVal: prSha(2011), mergeable: 'UNKNOWN', mergeStateStatus: 'UNKNOWN' }),
      mkGqlPr({ number: 3012, issue: 2012, shaVal: prSha(2012) }),
      mkGqlPr({ number: 3013, issue: 2013, shaVal: prSha(2013), reviewsHasNext: true }),
      mkGqlPr({ number: 3014, issue: 2014, shaVal: prSha(2014) }),
      mkGqlPr({ number: 3015, issue: 2015, shaVal: prSha(2015), checks: [{ databaseId: 1, name: CHECK_TIER0, status: 'COMPLETED', conclusion: 'SUCCESS', checkSuite: { app: { slug: 'github-actions' } } }, { databaseId: 2, name: 'resolve', status: 'COMPLETED', conclusion: 'FAILURE', checkSuite: { app: { slug: 'github-actions' } } }] }),
      mkGqlPr({ number: 3016, issue: 2016, shaVal: prSha(2016), omitRollup: true }),
      mkGqlPr({ number: 3017, issue: 2017, shaVal: prSha(2017), reviews: [{ author: { __typename: 'Bot', login: R_BOT }, state: 'APPROVED', commit: { oid: prSha(2017).toUpperCase() }, submittedAt: minsAgo(40) }], checks: [{ databaseId: 1, name: CHECK_TIER0, status: 'COMPLETED', conclusion: 'SUCCESS' }, { databaseId: 2, name: 'LLM Code Review', status: 'COMPLETED', conclusion: 'FAILURE', checkSuite: { app: { slug: 'github-actions' } } }, { databaseId: 3, name: 'CodeQL', status: 'COMPLETED', conclusion: 'SUCCESS' }] }),
      mkGqlPr({ number: 3018, issue: 2018, shaVal: prSha(2018), checks: [{ databaseId: 1, name: CHECK_TIER0, status: 'IN_PROGRESS', conclusion: null }, { databaseId: 2, name: 'Build Engine', status: 'COMPLETED', conclusion: 'FAILURE' }] }),
    ];
    const resumeById = new Map(resumeIssues.map((n) => [n.id, n]));
    const rCalls = [];
    const rKv = mkStateKv({ lastSeen: 'on', resumePending: true, updatedAt: minsAgo(30) });
    globalThis.fetch = mkBridgeFetch(rCalls, {
      rest: (u) => {
        if (u.endsWith('/pulls/3011')) return Response.json({ number: 3011, state: 'open', draft: false, user: W_USER, mergeable: false, mergeable_state: 'dirty', head: { ref: 'agent/issue-2011', sha: prSha(2011), repo: { full_name: REPO } }, base: { ref: 'main', repo: { full_name: REPO } } });
        if (u.includes('/pulls/3013/reviews')) return Response.json([{ user: { type: 'Bot', login: BC.reviewBotLogin }, state: 'CHANGES_REQUESTED', commit_id: prSha(2013), submitted_at: minsAgo(45) }]);
        if (u.includes('/pulls/3017/files?')) return Response.json([{ filename: 'README.md' }]);
        if (u.includes(`/commits/${prSha(2016)}/check-runs`)) return Response.json({ check_runs: [{ id: 1, name: CHECK_TIER0, status: 'completed', conclusion: 'cancelled' }, { id: 2, name: 'Tier-1 E2E (${{ matrix.shard }})', status: 'completed', conclusion: 'cancelled' }] });
      },
      graphql: (q, v) => {
        if (q.includes('issues(states: OPEN')) return gJson({ repository: { issues: gPage(lean(resumeIssues)) } });
        if (q.includes('pullRequests(states: OPEN')) return gJson({ repository: { pullRequests: gPage(resumePrs) } });
        if (q.includes('nodes(ids: $ids)')) return gJson({ nodes: v.ids.map((id) => resumeById.get(id) ?? null) });
        if (q.includes('updateProjectV2ItemFieldValue')) {
          const nd = resumeById.get(String(v.item).replace(/^PVTI_/, ''));
          if (nd?.projectItems?.nodes?.[0]) nd.projectItems.nodes[0].fieldValueByName.optionId = v.option;
          return gJson({ updateProjectV2ItemFieldValue: { projectV2Item: { id: v.item } } });
        }
        if (q.includes('node(id: $id)')) return gJson({ node: resumeById.get(v.id) ?? null });
      },
    });
    const rOut = await handleScheduled({ cron: '*/2 * * * *' }, { ...mkTestEnv('l119-run', async () => 'off'), BRIDGE_STATE_KV: rKv.kv }, { nowMs });
    assert.deepEqual(rOut.sweep.triggered, [2001]);
    assert.deepEqual(rOut.resume.triggered, [2010, 2011, 2012, 2013, 2014, 2015, 2016, 2017, 2019, 2020, 2021, 2022]);
    assert.deepEqual(rOut.deadWorkerRecovery.recovered, [2002], 'L-130 Layer 4c recovers >180m dropped attempt:failed #2002 while L-119 resume strictly skips In progress');
    assert.deepEqual([rOut.resume.remainingResumable, rOut.resume.completed, rOut.resume.resumePending], [0, true, false]);
    assert.deepEqual(rKv.puts.at(-1)?.v, { lastSeen: 'off', resumePending: false, resumeTicks: 0, updatedAt: new Date(nowMs).toISOString() });
    // Verify exact comment posted per issue & zero touches on guarded issues
    const postedBy = (n) => postedCmt(rCalls, n)?.body?.body;
    assert.equal(postedBy(2001), BC.runMarker);
    assert.equal(postedBy(2002), BC.deadWorkerRecoveryMarker, 'Layer 4c inverted expectation: >180m dropped attempt:failed #2002 recovers via deadWorkerRecoveryMarker');
    for (const untouched of [2003, 2004, 2005, 2006, 2007, 2008, 2009, 2018, 2023]) {
      assert.equal(postedBy(untouched), undefined, `#${untouched} must not be touched`);
    }
    assert.equal(postedBy(2010), BC.mergeConflictMarker);
    assert.equal(postedBy(2011), BC.mergeConflictMarker);
    assert.equal(postedBy(2012), BC.llmSendbackMarker);
    assert.equal(postedBy(2013), BC.llmSendbackMarker);
    assert.equal(postedBy(2014), BC.retryMarker);
    assert.equal(postedBy(2015), `${BC.prReviewRerunPrefix}pr=#3015 sha=${prSha(2015)} -->`);
    assert.equal(postedBy(2016), `${BC.ciFailurePrefix}sha=${prSha(2016)} -->`);
    assert.equal(postedBy(2017), `${BC.autoMergeRecheckPrefix}pr=#3017 sha=${prSha(2017)} -->`);
    assert.equal(postedBy(2019), BC.unblockedRetryMarker);
    assert.equal(postedBy(2020), BC.retryMarker);
    assert.equal(postedBy(2021), BC.retryMarker);
    assert.equal(postedBy(2022), BC.unblockedRetryMarker);
    // Verify #2015, #2017, #2022 did NOT issue unnecessary Project status updates
    for (const noStatusMut of ['PVTI_I_2015', 'PVTI_I_2017', 'PVTI_I_2022']) {
      assert.equal(
        rCalls.some((c) => String(c.body?.query ?? '').includes('updateProjectV2ItemFieldValue') && c.body?.variables?.item === noStatusMut),
        false,
        `${noStatusMut} must not mutate Project status`,
      );
    }
    // Verify subrequest efficiency (<50 subrequests for full tick with 13 launches!)
    assert.ok(rCalls.length < 50, `expected <50 subrequests, got ${rCalls.length}`);

    // 4. >60 items full GraphQL pagination + multi-tick 20-launch cap: keeps resumePending=true until remainingResumable===0
    const manyNodes = Array.from({ length: 65 }, (_, i) =>
      mkNodeWithItemId({
        number: 4000 + i,
        status: 'In review',
        comments: i < 25 ? [botCmt(minsAgo(60), W_BOT, `${BC.attemptFailedPrefix} tier=primary stage=agent --> f`)] : [botCmt(minsAgo(60), W_BOT, `${BC.attemptPrOpenedPrefix} tier=primary --> P`)],
      }),
    );
    const manyPrs = Array.from({ length: 40 }, (_, i) =>
      mkGqlPr({
        number: 5025 + i,
        issue: 4025 + i,
        shaVal: prSha(4025 + i),
        checks: [{ databaseId: 1, name: 'Tier-0 Fast Gate', status: 'IN_PROGRESS', conclusion: null }],
      }),
    );
    const manyById = new Map(manyNodes.map((n) => [n.id, n]));
    const multiKv = mkStateKv({ lastSeen: 'on', resumePending: true, updatedAt: minsAgo(20) });
    const envMulti = { ...mkTestEnv('l119-multi', async () => 'off'), BRIDGE_STATE_KV: multiKv.kv };
    const tickCalls = [];
    const pg50 = (a, c) => {
      const o = c ? Number(String(c).slice(2)) : 0;
      return gPage(a.slice(o, o + 50), o + 50 < a.length, o + 50 < a.length ? `p_${o + 50}` : null);
    };
    globalThis.fetch = mkBridgeFetch(tickCalls, {
      graphql: (q, v) => {
        if (q.includes('issues(states: OPEN')) return gJson({ repository: { issues: pg50(lean(manyNodes), v.after) } });
        if (q.includes('pullRequests(states: OPEN')) return gJson({ repository: { pullRequests: gPage(manyPrs) } });
        if (q.includes('nodes(ids: $ids)')) return gJson({ nodes: v.ids.map((id) => manyById.get(id) ?? null) });
        if (q.includes('updateProjectV2ItemFieldValue')) {
          const nd = manyById.get(String(v.item).replace(/^PVTI_/, ''));
          if (nd?.projectItems?.nodes?.[0]) nd.projectItems.nodes[0].fieldValueByName.optionId = v.option;
          return gJson({ updateProjectV2ItemFieldValue: { projectV2Item: { id: v.item } } });
        }
      },
    });
    const tick1 = await handleScheduled({ cron: '*/2 * * * *' }, envMulti, { nowMs });
    assert.deepEqual([tick1.resume.triggered.length > 0 && tick1.resume.triggered.length <= 20, tick1.resume.remainingResumable > 0, tick1.resume.resumePending, tick1.resume.resumeTicks, multiKv.puts.length], [true, true, true, 1, 1]);
    assert.deepEqual([multiKv.puts[0].v.lastSeen, multiKv.puts[0].v.resumePending, multiKv.puts[0].v.resumeTicks], ['off', true, 1]);
    assert.ok(tickCalls.length <= 40, `tick1 subrequests must stay <=40, got ${tickCalls.length}`);

    tickCalls.length = 0;
    const tick2 = await handleScheduled({ cron: '*/2 * * * *' }, envMulti, { nowMs: nowMs + 120_000 });
    assert.deepEqual([tick1.resume.triggered.length + tick2.resume.triggered.length, tick2.resume.remainingResumable, tick2.resume.resumePending, multiKv.puts.length], [25, 0, false, 2]);
    assert.ok(tickCalls.length <= 40, `tick2 subrequests must stay <=40, got ${tickCalls.length}`);
    assert.deepEqual([multiKv.puts[1].v.lastSeen, multiKv.puts[1].v.resumePending, multiKv.puts[1].v.resumeTicks], ['off', false, 0]);

    // Tick 3: steady-state off -> no resume
    tickCalls.length = 0;
    const tick3 = await handleScheduled({ cron: '*/2 * * * *' }, envMulti, { nowMs: nowMs + 240_000 });
    assert.equal(tick3.resume, undefined);

    // 4b. BLOCKER 3 + MAX_RESUME_TICKS hard cap: Tight subrequest budget stops cleanly BEFORE launchWithStatus (zero orphaned In progress), increments resumeTicks, and clears resumePending=false at tick 10 even if budgetExhausted persists
    const tightNodes = Array.from({ length: 4 }, (_, i) =>
      mkNodeWithItemId({ number: 4400 + i, status: 'In review', comments: [botCmt(minsAgo(30), W_BOT, `${BC.attemptFailedPrefix} tier=primary stage=agent --> f`)] }),
    );
    const tightById = new Map(tightNodes.map((n) => [n.id, n]));
    const tightKv = mkStateKv({ lastSeen: 'on', resumePending: true, resumeTicks: 0, updatedAt: minsAgo(10) });
    const tightCalls = [];
    globalThis.fetch = mkBridgeFetch(tightCalls, {
      graphql: (q, v) => {
        if (q.includes('issues(states: OPEN')) return gJson({ repository: { issues: gPage(lean(tightNodes)) } });
        if (q.includes('pullRequests(states: OPEN')) return gJson({ repository: { pullRequests: gPage([]) } });
        if (q.includes('nodes(ids: $ids)')) return gJson({ nodes: v.ids.map((id) => tightById.get(id) ?? null) });
        if (q.includes('updateProjectV2ItemFieldValue')) return gJson({ updateProjectV2ItemFieldValue: { projectV2Item: { id: v.item } } });
      },
    });
    const tightTick = await handleScheduled({ cron: '*/2 * * * *' }, { ...mkTestEnv('l119-tight', async () => 'off'), BRIDGE_STATE_KV: tightKv.kv }, { nowMs, maxSubrequests: 9 });
    const statusMuts = tightCalls.filter((c) => String(c.body?.query ?? '').includes('updateProjectV2ItemFieldValue')).length;
    const cmtPosts = tightCalls.filter((c) => c.method === 'POST' && c.url.includes('/comments')).length;
    assert.deepEqual([tightTick.resume.triggered, tightTick.resume.budgetExhausted, tightTick.resume.resumePending, tightTick.resume.resumeTicks, statusMuts, cmtPosts, tightKv.puts.at(-1)?.v.resumeTicks], [[4400], true, true, 1, 1, 1, 1]);
    assert.ok(tightCalls.length <= 9, `tight budget must cap HTTP subrequests <=9, got ${tightCalls.length}`);

    const capKv = mkStateKv({ lastSeen: 'off', resumePending: true, resumeTicks: 9, updatedAt: minsAgo(2) });
    const capTick = await handleScheduled({ cron: '*/2 * * * *' }, { ...mkTestEnv('l119-cap', async () => 'off'), BRIDGE_STATE_KV: capKv.kv }, { nowMs, maxSubrequests: 9 });
    assert.deepEqual([capTick.resume.budgetExhausted, capTick.resume.resumeTicks, capTick.resume.maxResumeTicksReached, capTick.resume.unprocessedCount > 0, capTick.resume.resumePending, capKv.puts.at(-1)?.v.resumePending, capKv.puts.at(-1)?.v.resumeTicks], [true, 10, true, true, false, false, 0]);

    // 4c. Bounded MAX_RESUME_TICKS retry on per-item errors (mergeable-unknown, truncated-reviews, postComment 502): keeps resumePending=true with remainingResumable=3 on tick 1, clears cleanly at tick 10 with maxResumeTicksReached=true & unprocessedCount=3
    const unkNode = mkNodeWithItemId({ number: 4450, status: 'In review', comments: [botCmt(minsAgo(30), W_BOT, `${BC.attemptPrOpenedPrefix} tier=primary --> P`)] });
    const unkPr = mkGqlPr({ number: 5450, issue: 4450, shaVal: prSha(4450), mergeable: 'UNKNOWN', mergeStateStatus: 'UNKNOWN', checks: [{ databaseId: 1, name: 'Tier-0 Fast Gate', status: 'COMPLETED', conclusion: 'SUCCESS' }] });
    const truncRevNode = mkNodeWithItemId({ number: 4451, status: 'In review', comments: [botCmt(minsAgo(30), W_BOT, `${BC.attemptPrOpenedPrefix} tier=primary --> P`)] });
    const truncRevPr = mkGqlPr({ number: 5451, issue: 4451, shaVal: prSha(4451), reviewsHasNext: true });
    const errPostNode = mkNodeWithItemId({ number: 4500, status: 'In review', comments: [botCmt(minsAgo(30), W_BOT, `${BC.attemptFailedPrefix} tier=primary stage=agent --> f`)] });
    const errMap = new Map([unkNode, truncRevNode, errPostNode].map((n) => [n.id, n]));
    const errKv = mkStateKv({ lastSeen: 'on', resumePending: true, resumeTicks: 0, updatedAt: minsAgo(10) });
    globalThis.fetch = mkBridgeFetch([], {
      rest: (u) => {
        if (u.endsWith('/pulls/5450')) return Response.json({ number: 5450, state: 'open', draft: false, user: W_USER, mergeable: null, mergeable_state: 'unknown', head: { ref: 'agent/issue-4450', sha: prSha(4450), repo: { full_name: REPO } }, base: { ref: 'main', repo: { full_name: REPO } } });
        if (u.includes('/pulls/5451/reviews')) return Response.json({ unexpected: true });
        if (u.endsWith('/issues/4500/comments')) return new Response('err', { status: 502 });
      },
      graphql: (q, v) => (q.includes('issues(states: OPEN') ? gJson({ repository: { issues: gPage(lean([unkNode, truncRevNode, errPostNode])) } }) : q.includes('pullRequests(states: OPEN') ? gJson({ repository: { pullRequests: gPage([unkPr, truncRevPr]) } }) : q.includes('nodes(ids: $ids)') ? gJson({ nodes: v.ids.map((id) => errMap.get(id) ?? null) }) : undefined),
    });
    const errTick = await handleScheduled({ cron: '*/2 * * * *' }, { ...mkTestEnv('l119-err', async () => 'off'), BRIDGE_STATE_KV: errKv.kv }, { nowMs });
    assert.deepEqual(
      [errTick.resume.completed, errTick.resume.remainingResumable, errTick.resume.resumePending, errTick.resume.resumeTicks, errTick.resume.errors.map((e) => e.issue), errKv.puts.at(-1)?.v.resumePending, errKv.puts.at(-1)?.v.resumeTicks],
      [false, 3, true, 1, [4450, 4451, 4500], true, 1],
    );
    const errCapKv = mkStateKv({ lastSeen: 'off', resumePending: true, resumeTicks: 9, updatedAt: minsAgo(2) });
    const errCapTick = await handleScheduled({ cron: '*/2 * * * *' }, { ...mkTestEnv('l119-err-cap', async () => 'off'), BRIDGE_STATE_KV: errCapKv.kv }, { nowMs });
    assert.deepEqual(
      [errCapTick.resume.completed, errCapTick.resume.remainingResumable, errCapTick.resume.maxResumeTicksReached, errCapTick.resume.unprocessedCount, errCapTick.resume.resumePending, errCapTick.resume.resumeTicks, errCapKv.puts.at(-1)?.v.resumePending, errCapKv.puts.at(-1)?.v.resumeTicks],
      [false, 3, true, 3, false, 10, false, 0],
    );

    // 4d. Cooldown deferrals (auto-merge:recheck, merge-conflict with attempt:failed, pr-review:rerun) count as remainingResumable (NOT errors), keep resumePending=true, and launch once cooldown expires
    const coolNode = mkNodeWithItemId({ number: 4460, status: 'In review', comments: [botCmt(minsAgo(60), W_BOT, `${BC.attemptPrOpenedPrefix} tier=primary --> P`), botCmt(minsAgo(1), B_BOT, `${BC.autoMergeRecheckPrefix}pr=#5460 sha=${prSha(4460)} -->`)] });
    const coolPr = mkGqlPr({ number: 5460, issue: 4460, shaVal: prSha(4460), reviews: [{ author: { __typename: 'Bot', login: R_BOT }, state: 'APPROVED', commit: { oid: prSha(4460) }, submittedAt: minsAgo(30) }], checks: [{ databaseId: 1, name: CHECK_TIER0, status: 'COMPLETED', conclusion: 'SUCCESS' }, { databaseId: 2, name: 'CodeQL', status: 'COMPLETED', conclusion: 'SUCCESS' }] });
    const coolCalls = [];
    globalThis.fetch = mkBridgeFetch(coolCalls, {
      rest: (u) => (u.includes('/pulls/5460/files?') ? Response.json([{ filename: 'README.md' }]) : undefined),
      graphql: (q) => (q.includes('issues(states: OPEN') ? gJson({ repository: { issues: gPage(lean([coolNode])) } }) : q.includes('pullRequests(states: OPEN') ? gJson({ repository: { pullRequests: gPage([coolPr]) } }) : q.includes('nodes(ids: $ids)') ? gJson({ nodes: [coolNode] }) : undefined),
    });
    const coolRes = await reconcileKillSwitchResume('ghs_tok', nowMs);
    assert.deepEqual(
      [coolRes.triggered, coolRes.completed, coolRes.remainingResumable, coolRes.deferredIssues, coolRes.errors, coolCalls.some((c) => c.url.includes('/comments'))],
      [[], false, 1, [{ issue: 4460, reason: 'auto-merge-recheck-cooldown' }], undefined, false],
    );
    coolCalls.length = 0;
    const coolAfter = await reconcileKillSwitchResume('ghs_tok', nowMs + 120_000);
    assert.deepEqual([coolAfter.triggered, coolAfter.completed, coolAfter.remainingResumable, postedCmt(coolCalls, 4460)?.body?.body], [[4460], true, 0, `${BC.autoMergeRecheckPrefix}pr=#5460 sha=${prSha(4460)} -->`]);

    const mcNode = mkNodeWithItemId({ number: 4461, status: 'In review', comments: [botCmt(minsAgo(2), B_BOT, BC.mergeConflictMarker), botCmt(minsAgo(1), W_BOT, `${BC.attemptFailedPrefix} tier=primary stage=agent --> f`)] });
    const mcPr = mkGqlPr({ number: 5461, issue: 4461, shaVal: prSha(4461), mergeable: 'CONFLICTING', mergeStateStatus: 'DIRTY' });
    const rrNode = mkNodeWithItemId({ number: 4462, status: 'In review', comments: [botCmt(minsAgo(30), W_BOT, `${BC.attemptPrOpenedPrefix} tier=primary --> P`), botCmt(minsAgo(1), B_BOT, `${BC.prReviewRerunPrefix}pr=#5462 sha=${prSha(4462)} -->`)] });
    const rrPr = mkGqlPr({ number: 5462, issue: 4462, shaVal: prSha(4462), checks: [{ databaseId: 1, name: 'Tier-0 Fast Gate', status: 'COMPLETED', conclusion: 'SUCCESS' }, { databaseId: 2, name: 'LLM Code Review', status: 'COMPLETED', conclusion: 'FAILURE', checkSuite: { app: { slug: 'github-actions' } } }] });
    const cdById = new Map([mcNode, rrNode].map((n) => [n.id, n]));
    const cdKv = mkStateKv({ lastSeen: 'on', resumePending: true, resumeTicks: 0, updatedAt: minsAgo(10) });
    const cdEnv = { ...mkTestEnv('l119-cd', async () => 'off'), BRIDGE_STATE_KV: cdKv.kv };
    const cdCalls = [];
    globalThis.fetch = mkBridgeFetch(cdCalls, {
      graphql: (q, v) => (q.includes('issues(states: OPEN') ? gJson({ repository: { issues: gPage(lean([mcNode, rrNode])) } }) : q.includes('pullRequests(states: OPEN') ? gJson({ repository: { pullRequests: gPage([mcPr, rrPr]) } }) : q.includes('nodes(ids: $ids)') ? gJson({ nodes: v.ids.map((id) => cdById.get(id) ?? null) }) : undefined),
    });
    const cdTick1 = await handleScheduled({ cron: '*/2 * * * *' }, cdEnv, { nowMs });
    assert.deepEqual(
      [cdTick1.resume.triggered, cdTick1.resume.remainingResumable, cdTick1.resume.completed, cdTick1.resume.resumePending, cdTick1.resume.resumeTicks, cdTick1.resume.deferredIssues, cdTick1.resume.errors, cdKv.puts.at(-1)?.v.resumePending],
      [[], 2, false, true, 1, [{ issue: 4461, reason: 'merge-conflict-cooldown' }, { issue: 4462, reason: 'pr-review-rerun-cooldown' }], undefined, true],
    );
    cdCalls.length = 0;
    const cdTick2 = await handleScheduled({ cron: '*/2 * * * *' }, cdEnv, { nowMs: nowMs + 5 * 60 * 1000 });
    assert.deepEqual(
      [cdTick2.resume.triggered, cdTick2.resume.remainingResumable, cdTick2.resume.completed, cdTick2.resume.resumePending, postedCmt(cdCalls, 4461)?.body?.body, postedCmt(cdCalls, 4462)?.body?.body, cdKv.puts.at(-1)?.v.resumePending],
      [[4461, 4462], 0, true, false, BC.mergeConflictMarker, `${BC.prReviewRerunPrefix}pr=#5462 sha=${prSha(4462)} -->`, false],
    );

    // 4e. Subrequest budget strictly enforced before projectItems pagination & before REST fallbacks inside evaluateResumeCandidate
    const pgNode = mkNodeWithItemId({ number: 4470, status: 'In review', comments: [botCmt(minsAgo(30), W_BOT, `${BC.attemptFailedPrefix} tier=primary stage=agent --> f`)] });
    pgNode.projectItems = { pageInfo: { hasNextPage: true, endCursor: 'p2' }, nodes: [] };
    const pgCalls = [];
    globalThis.fetch = mkBridgeFetch(pgCalls, {
      graphql: (q) => (q.includes('issues(states: OPEN') ? gJson({ repository: { issues: gPage(lean([pgNode])) } }) : q.includes('pullRequests(states: OPEN') ? gJson({ repository: { pullRequests: gPage([]) } }) : undefined),
    });
    const pgRes = await reconcileKillSwitchResume('ghs_tok', nowMs, { maxSubrequests: 6 });
    assert.deepEqual(
      [pgRes.budgetExhausted, pgRes.remainingResumable > 0, pgCalls.some((c) => String(c.body?.query ?? '').includes('projectItems(first: 20, after: $after)')), pgCalls.length <= 6],
      [true, true, false, true],
    );

    const fbNode = mkNodeWithItemId({ number: 4471, status: 'In review', comments: [botCmt(minsAgo(30), W_BOT, `${BC.attemptPrOpenedPrefix} tier=primary --> P`)] });
    const fbPr = mkGqlPr({ number: 5471, issue: 4471, shaVal: prSha(4471), mergeable: 'UNKNOWN', mergeStateStatus: 'UNKNOWN', reviewsHasNext: true });
    const fbCalls = [];
    globalThis.fetch = mkBridgeFetch(fbCalls, {
      rest: (u) => {
        if (u.endsWith('/pulls/5471')) return Response.json({ number: 5471, state: 'open', draft: false, user: W_USER, mergeable: true, mergeable_state: 'clean', head: { ref: 'agent/issue-4471', sha: prSha(4471), repo: { full_name: REPO } }, base: { ref: 'main', repo: { full_name: REPO } } });
      },
      graphql: (q) => (q.includes('issues(states: OPEN') ? gJson({ repository: { issues: gPage(lean([fbNode])) } }) : q.includes('pullRequests(states: OPEN') ? gJson({ repository: { pullRequests: gPage([fbPr]) } }) : q.includes('nodes(ids: $ids)') ? gJson({ nodes: [fbNode] }) : undefined),
    });
    const fbRes = await reconcileKillSwitchResume('ghs_tok', nowMs, { maxSubrequests: 7 });
    assert.deepEqual(
      [fbRes.budgetExhausted, fbRes.remainingResumable, fbCalls.some((c) => c.url.includes('/reviews')), fbCalls.length <= 7],
      [true, 1, false, true],
    );

    // 5. projectItems.pageInfo.hasNextPage=true with Project #3 already present in nodes is NOT silently skipped
    const multiProjNode = mkNodeWithItemId({ number: 4550, status: 'In review', comments: [botCmt(minsAgo(30), W_BOT, `${BC.attemptFailedPrefix} tier=primary stage=agent --> f`)] });
    multiProjNode.projectItems.pageInfo = { hasNextPage: true, endCursor: null };
    const multiProjCalls = [];
    globalThis.fetch = mkBridgeFetch(multiProjCalls, {
      graphql: (q) => (q.includes('issues(states: OPEN') ? gJson({ repository: { issues: gPage(lean([multiProjNode])) } }) : q.includes('pullRequests(states: OPEN') ? gJson({ repository: { pullRequests: gPage([]) } }) : q.includes('nodes(ids: $ids)') ? gJson({ nodes: [multiProjNode] }) : undefined),
    });
    const multiProjRes = await reconcileKillSwitchResume('ghs_tok', nowMs);
    assert.deepEqual([multiProjRes.triggered, multiProjRes.completed, postedCmt(multiProjCalls, 4550)?.body?.body], [[4550], true, BC.retryMarker]);

    // 6. Anti-starvation: busy Backlog sweepUnblocked caps launches (<=10) & preserves >=18 subrequests so reconcileKillSwitchResume makes progress on the SAME tick; explicit 0 launch budget defers cleanly
    const busyBacklog = Array.from({ length: 12 }, (_, i) => mkNodeWithItemId({ number: 4600 + i, status: 'Backlog' }));
    const busyResume = Array.from({ length: 3 }, (_, i) =>
      mkNodeWithItemId({ number: 4700 + i, status: 'In review', comments: [botCmt(minsAgo(30), W_BOT, `${BC.attemptFailedPrefix} tier=primary stage=agent --> f`)] }),
    );
    const busyAll = [...busyBacklog, ...busyResume];
    const busyById = new Map(busyAll.map((n) => [n.id, n]));
    const busyKv = mkStateKv({ lastSeen: 'on', resumePending: true, resumeTicks: 0, updatedAt: minsAgo(10) });
    const busyCalls = [];
    globalThis.fetch = mkBridgeFetch(busyCalls, {
      graphql: (q, v) => {
        if (q.includes('issues(states: OPEN')) return gJson({ repository: { issues: gPage(lean(busyAll)) } });
        if (q.includes('pullRequests(states: OPEN')) return gJson({ repository: { pullRequests: gPage([]) } });
        if (q.includes('nodes(ids: $ids)')) return gJson({ nodes: v.ids.map((id) => busyById.get(id) ?? null) });
        if (q.includes('updateProjectV2ItemFieldValue')) {
          const nd = busyById.get(String(v.item).replace(/^PVTI_/, ''));
          if (nd?.projectItems?.nodes?.[0]) nd.projectItems.nodes[0].fieldValueByName.optionId = v.option;
          return gJson({ updateProjectV2ItemFieldValue: { projectV2Item: { id: v.item } } });
        }
        if (q.includes('node(id: $id)')) return gJson({ node: busyById.get(v.id) ?? null });
      },
    });
    const busyTick = await handleScheduled({ cron: '*/2 * * * *' }, { ...mkTestEnv('l119-busy', async () => 'off'), BRIDGE_STATE_KV: busyKv.kv }, { nowMs });
    assert.ok(busyTick.sweep.triggered.length > 0 && busyTick.sweep.triggered.length <= 10, `sweep must make bounded progress (<=10), got ${busyTick.sweep.triggered.length}`);
    assert.deepEqual([busyTick.resume.triggered, busyTick.resume.completed, busyTick.resume.resumePending, busyKv.puts.at(-1)?.v.resumePending], [[4700, 4701, 4702], true, false, false]);
    assert.ok(busyCalls.length <= 40, `busy resume tick must stay <=40 subrequests, got ${busyCalls.length}`);

    const zeroKv = mkStateKv({ lastSeen: 'on', resumePending: true, resumeTicks: 0, updatedAt: minsAgo(10) });
    const zeroTick = await handleScheduled({ cron: '*/2 * * * *' }, { ...mkTestEnv('l119-zero', async () => 'off'), BRIDGE_STATE_KV: zeroKv.kv }, { nowMs, maxLaunchesPerSweep: 0 });
    assert.deepEqual([zeroTick.resume.deferred, zeroTick.resume.reason, zeroTick.resume.resumePending, zeroTick.resume.resumeTicks, zeroKv.puts.at(-1)?.v.resumeTicks], [true, 'launch-budget-exhausted', true, 1, 1]);

    // 6b. Multi-page Backlog candidate stops hydrating at minRemainingSubrequests (18) during resumePending=true, never blows MAX_SCHEDULED_SUBREQUESTS=40, leaves room for reconcileKillSwitchResume, and runs finishResumeTick cleanly
    const mpInRev = [
      mkNodeWithItemId({ number: 4500, status: 'In review', comments: [botCmt(minsAgo(30), W_BOT, `${BC.attemptFailedPrefix} tier=primary stage=agent --> f`)] }),
      ...Array.from({ length: 14 }, (_, i) => mkNodeWithItemId({ number: 4501 + i, status: 'In review', comments: [botCmt(minsAgo(30), W_BOT, `${BC.attemptPrOpenedPrefix} tier=primary --> P`)] })),
    ];
    const mpPrs = Array.from({ length: 14 }, (_, i) =>
      mkGqlPr({ number: 5501 + i, issue: 4501 + i, shaVal: prSha(4501 + i), checks: [{ databaseId: 1, name: 'Tier-0 Fast Gate', status: 'IN_PROGRESS', conclusion: null }] }),
    );
    const mpBacklog = mkNodeWithItemId({ number: 4650, status: 'Backlog' });
    mpBacklog.blockedBy = { pageInfo: { hasNextPage: true, endCursor: 'b_1' }, nodes: [{ state: 'CLOSED' }] };
    mpBacklog.comments = { pageInfo: { hasPreviousPage: true, startCursor: 'c_1' }, nodes: [] };
    const mpAll = [...mpInRev, mpBacklog];
    const mpById = new Map(mpAll.map((n) => [n.id, n]));
    const mpKv = mkStateKv({ lastSeen: 'on', resumePending: true, resumeTicks: 0, updatedAt: minsAgo(10) });
    const mpCalls = [];
    let mpSweepCounter = { used: 1 };
    globalThis.fetch = mkBridgeFetch(mpCalls, {
      graphql: (q, v) => {
        if (q.includes('issues(states: OPEN')) return gJson({ repository: { issues: gPage(lean(mpAll)) } });
        if (q.includes('pullRequests(states: OPEN')) return gJson({ repository: { pullRequests: gPage(mpPrs) } });
        if (q.includes('nodes(ids: $ids)')) return gJson({ nodes: v.ids.map((id) => mpById.get(id) ?? null) });
        if (q.includes('blockedBy(first: 50, after: $after)')) {
          const n = Number(String(v.after).slice(2));
          return gJson({ node: { blockedBy: { pageInfo: { hasNextPage: n < 15, endCursor: n < 15 ? `b_${n + 1}` : null }, nodes: [{ state: 'CLOSED' }] } } });
        }
        if (q.includes('comments(last: 100, before: $before)')) {
          const n = Number(String(v.before).slice(2));
          return gJson({ node: { comments: { pageInfo: { hasPreviousPage: n < 15, startCursor: n < 15 ? `c_${n + 1}` : null }, nodes: [] } } });
        }
      },
    });
    const mpDirectSweep = await sweepUnblocked('ghs_tok', {
      nowMs,
      maxLaunchesPerSweep: 10,
      maxSubrequests: 40,
      minRemainingSubrequests: 18,
      prefetchedIssues: { nodes: lean(mpAll), truncated: false },
      prefetchedPrs: { openPrIssues: new Set(), truncated: false },
      subrequestCounter: mpSweepCounter,
    });
    assert.deepEqual([mpDirectSweep.triggered, 40 - mpSweepCounter.used >= 18], [[], true]);
    mpCalls.length = 0;
    const mpTick = await handleScheduled({ cron: '*/2 * * * *' }, { ...mkTestEnv('l119-mp', async () => 'off'), BRIDGE_STATE_KV: mpKv.kv }, { nowMs });
    assert.deepEqual(
      [mpTick.sweep.triggered, mpTick.resume.triggered, mpTick.resume.budgetExhausted, mpTick.resume.resumePending, mpTick.resume.resumeTicks, mpKv.puts.at(-1)?.v.resumeTicks],
      [[], [4500], true, true, 1, 1],
    );
    assert.ok(mpCalls.length <= 40, `multi-page backlog during resume must stay <=40 subrequests, got ${mpCalls.length}`);

    // 7. Per-candidate & per-batch exception isolation: throwing setProjectStatus (launchWithStatus), hydrateIssueConnections, or ISSUE_BATCH_DETAILS_QUERY logs in errors[], does NOT starve subsequent tickets, counts toward remainingResumable (retrying up to MAX_RESUME_TICKS), and clears cleanly at tick 10 with unprocessedCount
    const isoNodes = [
      mkNodeWithItemId({ number: 2001, status: 'In review', comments: [botCmt(minsAgo(30), W_BOT, `${BC.attemptFailedPrefix} tier=primary stage=agent --> f`)] }),
      mkNodeWithItemId({ number: 2002, status: 'In review', comments: [botCmt(minsAgo(30), W_BOT, `${BC.attemptFailedPrefix} tier=primary stage=agent --> f`)] }),
      (() => {
        const n = mkNodeWithItemId({ number: 2003, status: 'In review', comments: [botCmt(minsAgo(30), W_BOT, `${BC.attemptFailedPrefix} tier=primary stage=agent --> f`)] });
        n.comments.pageInfo = { hasPreviousPage: true, startCursor: 'cur_2003' };
        return n;
      })(),
      mkNodeWithItemId({ number: 2004, status: 'In review', comments: [botCmt(minsAgo(30), W_BOT, `${BC.attemptFailedPrefix} tier=primary stage=agent --> f`)] }),
    ];
    const isoById = new Map(isoNodes.map((n) => [n.id, n]));
    const isoKv = mkStateKv({ lastSeen: 'on', resumePending: true, resumeTicks: 0, updatedAt: minsAgo(10) });
    globalThis.fetch = mkBridgeFetch([], {
      graphql: (q, v) => {
        if (q.includes('issues(states: OPEN')) return gJson({ repository: { issues: gPage(lean(isoNodes)) } });
        if (q.includes('pullRequests(states: OPEN')) return gJson({ repository: { pullRequests: gPage([]) } });
        if (q.includes('nodes(ids: $ids)')) return gJson({ nodes: v.ids.map((id) => isoById.get(id) ?? null) });
        if (q.includes('comments(last: 100, before: $before)') && v.id === 'I_2003') return new Response('hydrate boom', { status: 502 });
        if (q.includes('updateProjectV2ItemFieldValue') && v.item === 'PVTI_I_2001') return new Response('status boom', { status: 502 });
      },
    });
    const isoTick = await handleScheduled({ cron: '*/2 * * * *' }, { ...mkTestEnv('l119-iso', async () => 'off'), BRIDGE_STATE_KV: isoKv.kv }, { nowMs });
    assert.deepEqual(
      [isoTick.resume.triggered, isoTick.resume.errors.map((e) => e.issue).sort((a, b) => a - b), isoTick.resume.remainingResumable, isoTick.resume.completed, isoTick.resume.resumePending, isoTick.resume.resumeTicks, isoKv.puts.at(-1)?.v.resumePending],
      [[2002, 2004], [2001, 2003], 2, false, true, 1, true],
    );
    const isoCapKv = mkStateKv({ lastSeen: 'off', resumePending: true, resumeTicks: 9, updatedAt: minsAgo(2) });
    const isoCapTick = await handleScheduled({ cron: '*/2 * * * *' }, { ...mkTestEnv('l119-iso-cap', async () => 'off'), BRIDGE_STATE_KV: isoCapKv.kv }, { nowMs });
    assert.deepEqual(
      [isoCapTick.resume.maxResumeTicksReached, isoCapTick.resume.unprocessedCount, isoCapTick.resume.resumePending, isoCapKv.puts.at(-1)?.v.resumePending],
      [true, 2, false, false],
    );

    const batchNodes = Array.from({ length: 16 }, (_, i) =>
      mkNodeWithItemId({ number: 6001 + i, status: 'In review', comments: [botCmt(minsAgo(30), W_BOT, `${BC.attemptFailedPrefix} tier=primary stage=agent --> f`)] }),
    );
    const batchById = new Map(batchNodes.map((n) => [n.id, n]));
    const batchKv = mkStateKv({ lastSeen: 'on', resumePending: true, resumeTicks: 0, updatedAt: minsAgo(10) });
    globalThis.fetch = mkBridgeFetch([], {
      graphql: (q, v) => {
        if (q.includes('issues(states: OPEN')) return gJson({ repository: { issues: gPage(lean(batchNodes)) } });
        if (q.includes('pullRequests(states: OPEN')) return gJson({ repository: { pullRequests: gPage([]) } });
        if (q.includes('nodes(ids: $ids)')) {
          if (v.ids.includes('I_6001')) return new Response('batch 1 boom', { status: 502 });
          return gJson({ nodes: v.ids.map((id) => batchById.get(id) ?? null) });
        }
      },
    });
    const batchTick = await handleScheduled({ cron: '*/2 * * * *' }, { ...mkTestEnv('l119-batch', async () => 'off'), BRIDGE_STATE_KV: batchKv.kv }, { nowMs });
    assert.deepEqual(
      [batchTick.resume.triggered, batchTick.resume.errors.length, batchTick.resume.errors[0].issue, batchTick.resume.remainingResumable, batchTick.resume.completed, batchTick.resume.resumePending, batchTick.resume.resumeTicks, batchKv.puts.at(-1)?.v.resumePending],
      [[6016], 15, 6001, 15, false, true, 1, true],
    );

    // 8. Top-level throw during resume still runs finishResumeTick, logs error, increments resumeTicks, and clears resumePending=false at MAX_RESUME_TICKS (10) with unprocessedCount
    const topKv1 = mkStateKv({ lastSeen: 'on', resumePending: true, resumeTicks: 0, updatedAt: minsAgo(10) });
    globalThis.fetch = mkBridgeFetch([], {
      graphql: (q) => (q.includes('pullRequests(states: OPEN') ? new Response('snapshot boom', { status: 502 }) : gJson({ repository: { issues: gPage([]) } })),
    });
    const topTick1 = await handleScheduled({ cron: '*/2 * * * *' }, { ...mkTestEnv('l119-top1', async () => 'off'), BRIDGE_STATE_KV: topKv1.kv }, { nowMs });
    assert.equal(typeof topTick1.resume.error, 'string');
    assert.deepEqual([topTick1.resume.resumePending, topTick1.resume.resumeTicks, topKv1.puts.at(-1)?.v.resumePending, topKv1.puts.at(-1)?.v.resumeTicks], [true, 1, true, 1]);

    const topKvCap = mkStateKv({ lastSeen: 'off', resumePending: true, resumeTicks: 9, updatedAt: minsAgo(2) });
    const topTickCap = await handleScheduled({ cron: '*/2 * * * *' }, { ...mkTestEnv('l119-top10', async () => 'off'), BRIDGE_STATE_KV: topKvCap.kv }, { nowMs });
    assert.equal(typeof topTickCap.resume.error, 'string');
    assert.deepEqual([topTickCap.resume.maxResumeTicksReached, topTickCap.resume.unprocessedCount, topTickCap.resume.resumePending, topTickCap.resume.resumeTicks, topKvCap.puts.at(-1)?.v.resumePending, topKvCap.puts.at(-1)?.v.resumeTicks], [true, 1, false, 10, false, 0]);

    // 9. ALL llmReviewCheckNames fail closed when appSlug is missing or non-github-actions in reconcileKillSwitchResume
    const rsvNodes = [
      mkNodeWithItemId({ number: 4750, status: 'In review', comments: [botCmt(minsAgo(30), W_BOT, `${BC.attemptPrOpenedPrefix} tier=primary --> P`)] }),
      mkNodeWithItemId({ number: 4751, status: 'In review', comments: [botCmt(minsAgo(30), W_BOT, `${BC.attemptPrOpenedPrefix} tier=primary --> P`)] }),
      mkNodeWithItemId({ number: 4752, status: 'In review', comments: [botCmt(minsAgo(30), W_BOT, `${BC.attemptPrOpenedPrefix} tier=primary --> P`)] }),
      mkNodeWithItemId({ number: 4753, status: 'In review', comments: [botCmt(minsAgo(30), W_BOT, `${BC.attemptPrOpenedPrefix} tier=primary --> P`)] }),
    ];
    const rsvPrs = [
      mkGqlPr({ number: 5750, issue: 4750, shaVal: prSha(4750), checks: [{ databaseId: 1, name: 'Tier-0 Fast Gate', status: 'COMPLETED', conclusion: 'SUCCESS', checkSuite: { app: { slug: 'github-actions' } } }, { databaseId: 2, name: 'resolve', status: 'COMPLETED', conclusion: 'FAILURE', checkSuite: { app: { slug: 'third-party-ci' } } }] }),
      mkGqlPr({ number: 5751, issue: 4751, shaVal: prSha(4751), checks: [{ databaseId: 1, name: 'Tier-0 Fast Gate', status: 'COMPLETED', conclusion: 'SUCCESS', checkSuite: { app: { slug: 'github-actions' } } }, { databaseId: 2, name: 'resolve', status: 'COMPLETED', conclusion: 'FAILURE', checkSuite: { app: { slug: 'github-actions' } } }] }),
      mkGqlPr({ number: 5752, issue: 4752, shaVal: prSha(4752), checks: [{ databaseId: 1, name: 'Tier-0 Fast Gate', status: 'COMPLETED', conclusion: 'SUCCESS' }, { databaseId: 2, name: 'resolve', status: 'COMPLETED', conclusion: 'FAILURE' }] }),
      mkGqlPr({ number: 5753, issue: 4753, shaVal: prSha(4753), checks: [{ databaseId: 1, name: 'Tier-0 Fast Gate', status: 'COMPLETED', conclusion: 'SUCCESS', checkSuite: { app: { slug: 'github-actions' } } }, { databaseId: 2, name: 'LLM Code Review', status: 'COMPLETED', conclusion: 'FAILURE', checkSuite: { app: { slug: 'third-party-ci' } } }] }),
    ];
    const rsvById = new Map(rsvNodes.map((n) => [n.id, n]));
    const rsvCalls = [];
    globalThis.fetch = mkBridgeFetch(rsvCalls, {
      graphql: (q, v) => (q.includes('issues(states: OPEN') ? gJson({ repository: { issues: gPage(lean(rsvNodes)) } }) : q.includes('pullRequests(states: OPEN') ? gJson({ repository: { pullRequests: gPage(rsvPrs) } }) : q.includes('nodes(ids: $ids)') ? gJson({ nodes: v.ids.map((id) => rsvById.get(id) ?? null) }) : undefined),
    });
    const rsvRes = await reconcileKillSwitchResume('ghs_tok', nowMs);
    assert.deepEqual(
      [rsvRes.triggered, postedCmt(rsvCalls, 4750)?.body?.body, postedCmt(rsvCalls, 4751)?.body?.body, postedCmt(rsvCalls, 4752)?.body?.body, postedCmt(rsvCalls, 4753)?.body?.body],
      [[4750, 4751, 4752, 4753], `${BC.ciFailurePrefix}sha=${prSha(4750)} -->`, `${BC.prReviewRerunPrefix}pr=#5751 sha=${prSha(4751)} -->`, `${BC.ciFailurePrefix}sha=${prSha(4752)} -->`, `${BC.ciFailurePrefix}sha=${prSha(4753)} -->`],
    );

    // 10. Unbound BRIDGE_STATE_KV emits structured bridge-state-kv-unbound error on both killSwitch=on and killSwitch=off scheduled ticks
    const errLogs = [];
    const origErr = console.error;
    console.error = (...args) => errLogs.push(args.join(' '));
    try {
      globalThis.fetch = mkBridgeFetch([], { graphql: emptySweepGql });
      await handleScheduled({ cron: '*/2 * * * *' }, mkTestEnv('l119-unbound-on', async () => 'on'), { nowMs });
      await handleScheduled({ cron: '*/2 * * * *' }, mkTestEnv('l119-unbound-off', async () => 'off'), { nowMs });
    } finally {
      console.error = origErr;
    }
    const unboundLogs = errLogs.filter((l) => l === JSON.stringify({ level: 'error', kind: 'bridge-state-kv-unbound' }));
    assert.equal(unboundLogs.length, 2, 'must emit exactly one bridge-state-kv-unbound log per unbound tick');

    // Direct export smoke check on truncated snapshot
    globalThis.fetch = mkBridgeFetch([], { graphql: (q) => (q.includes('issues(states: OPEN') ? gJson({ repository: { issues: gPage([], true, 'next') } }) : gJson({ repository: { pullRequests: gPage([]) } })) });
    const truncRes = await reconcileKillSwitchResume('ghs_tok', nowMs);
    assert.deepEqual([truncRes.skipped, truncRes.reason, truncRes.completed], [true, 'truncated-snapshot', false]);
  } finally {
    globalThis.fetch = origFetch;
  }
});

test('project-bridge Wave 22 normal-operation event-chain fixes: N1-A, N2-A..D, N3-A..F, N5-A', async () => {
  const sendWebhook = mkSignedWebhook(mkTestEnv('wave22-normal-secret'));
  const nowIso = new Date().toISOString();
  const agoIso = (m) => new Date(Date.now() - m * 60 * 1000).toISOString();
  const prM = '<!-- harness-v2:attempt:pr-opened tier=primary -->';
  const shaA = 'a'.repeat(40);
  const ok = (id, name, conclusion = 'success', status = 'completed') => ({ id, name, status, conclusion });
  const agentPr = { number: 1640, state: 'open', draft: false, auto_merge: null, user: W_USER, head: { ref: 'agent/issue-1597', sha: shaA, repo: { id: 1, full_name: REPO } }, base: { ref: 'main', repo: { id: 1, full_name: REPO } } };
  const origFetch = globalThis.fetch;

  try {
    // 1. N2-D + BLOCKER 1: inspectCommitChecksForRecheck supersedes completed failed/cancelled LLM review checks when APPROVED (failing closed for ALL llmReviewCheckNames unless app.slug === github-actions), keeps pending review/Auto-Merge Gate checks pending
    const ghApp = { app: { slug: 'github-actions' } };
    assert.deepEqual(
      [
        inspectCommitChecksForRecheck([ok(1, 'Tier-0 Fast Gate'), { ...ok(2, 'LLM Code Review', 'failure'), ...ghApp }, { ...ok(3, 'Submit LLM Review Verdict', 'cancelled'), ...ghApp }, { ...ok(4, 'resolve', 'failure'), ...ghApp }], { ocPmApprovedOnHead: false }),
        inspectCommitChecksForRecheck([ok(1, 'Tier-0 Fast Gate'), { ...ok(2, 'LLM Code Review', 'failure'), ...ghApp }, { ...ok(3, 'Submit LLM Review Verdict', 'cancelled'), ...ghApp }, { ...ok(4, 'resolve', 'failure'), ...ghApp }], { ocPmApprovedOnHead: true }),
        inspectCommitChecksForRecheck([ok(1, 'Tier-0 Fast Gate'), { ...ok(2, 'resolve', 'failure'), app: { slug: 'third-party-ci' } }], { ocPmApprovedOnHead: true }),
        inspectCommitChecksForRecheck([ok(1, 'Tier-0 Fast Gate'), ok(2, 'resolve', 'failure')], { ocPmApprovedOnHead: true }),
        inspectCommitChecksForRecheck([ok(1, 'Tier-0 Fast Gate'), { ...ok(2, 'LLM Code Review', 'failure'), app: { slug: 'third-party-ci' } }], { ocPmApprovedOnHead: true }),
        inspectCommitChecksForRecheck([ok(1, 'Tier-0 Fast Gate'), ok(2, 'LLM Code Review', 'failure')], { ocPmApprovedOnHead: true }),
        inspectCommitChecksForRecheck([ok(1, 'Tier-0 Fast Gate'), { ...ok(2, 'LLM Code Review', null, 'in_progress'), ...ghApp }], { ocPmApprovedOnHead: true }),
        inspectCommitChecksForRecheck([ok(1, 'Tier-0 Fast Gate'), ok(2, 'CodeQL'), ok(3, 'Auto-Merge Gate (app-ci)', null, 'in_progress')], { ocPmApprovedOnHead: true }),
        inspectCommitChecksForRecheck([ok(1, 'Tier-0 Fast Gate', 'failure'), { ...ok(2, 'LLM Code Review', 'failure'), ...ghApp }], { ocPmApprovedOnHead: true }),
      ],
      ['checks-failing', 'ready', 'checks-failing', 'checks-failing', 'checks-failing', 'checks-failing', 'checks-pending', 'checks-pending', 'checks-failing'],
    );

    // 2. N2-D + N3-E/F + BLOCKER 1: recheck-agent-auto-merge requires completed CodeQL on github-actions, always verifies oc-pm APPROVED, and waits while Auto-Merge Gate is pending
    const approvedRev = [{ user: { type: 'Bot', login: BC.reviewBotLogin }, state: 'APPROVED', commit_id: shaA }];
    const recheckMk = `${BC.autoMergeRecheckPrefix}pr=#1640 sha=${shaA} -->`;
    for (const [mode, slug, branch, runs, reviews, expectPosted, expectReason] of [
      ['gh-actions-refs-pull-merge-approved-supersedes-llm-fail', 'github-actions', 'refs/pull/1640/merge', [ok(1, CHECK_TIER0), ok(2, 'CodeQL'), { ...ok(3, 'LLM Code Review', 'failure'), ...ghApp }], approvedRev, true, null],
      ['gh-actions-refs-pull-head-unapproved-llm-fail-skips', 'github-actions', 'refs/pull/1640/head', [ok(1, CHECK_TIER0), ok(2, 'CodeQL'), { ...ok(3, 'LLM Code Review', 'failure'), ...ghApp }], [], false, 'checks-failing'],
      ['gh-actions-agent-branch-all-green-with-codeql-and-approved', 'github-actions', 'agent/issue-1597', [ok(1, CHECK_TIER0), ok(2, 'Analyze (javascript-typescript)'), ok(3, 'LLM Code Review')], approvedRev, true, null],
      ['gh-actions-premature-without-codeql-skips', 'github-actions', 'agent/issue-1597', [ok(1, CHECK_TIER0), ok(2, 'LLM Code Review')], approvedRev, false, 'codeql-pending'],
      ['gh-actions-green-without-oc-pm-approved-skips', 'github-actions', 'agent/issue-1597', [ok(1, CHECK_TIER0), ok(2, 'CodeQL'), ok(3, 'LLM Code Review')], [], false, 'review-not-approved'],
      ['ghas-auto-merge-gate-pending-skips', 'github-advanced-security', 'agent/issue-1597', [ok(1, CHECK_TIER0), ok(2, 'CodeQL'), ok(3, 'Auto-Merge Gate (app-ci)', null, 'in_progress')], approvedRev, false, 'checks-pending'],
    ]) {
      const calls = [];
      globalThis.fetch = mkBridgeFetch(calls, {
        rest: (u) => {
          if (u.includes(`/commits/${shaA}/check-runs`)) return Response.json({ check_runs: runs });
          if (u.includes(`/commits/${shaA}/pulls`)) return Response.json([{ ...agentPr, auto_merge: undefined }]);
          if (u.endsWith('/pulls/1640')) return Response.json(agentPr);
          if (u.includes('/pulls/1640/files?')) return Response.json([{ filename: 'README.md' }]);
          if (u.includes('/pulls/1640/reviews')) return Response.json(reviews);
          if (u.includes('/issues/1597/comments?')) return Response.json([]);
        },
      });
      const res = await sendWebhook('check_suite', { action: 'completed', repository: { full_name: REPO }, check_suite: { id: 950, app: { slug }, conclusion: 'success', head_branch: branch, head_sha: shaA, pull_requests: [] } });
      if (expectPosted) {
        assert.equal(postedCmt(calls, 1597)?.body?.body, recheckMk, mode);
      } else {
        assert.deepEqual([postedCmt(calls, 1597), acts(res)[0].skipped, acts(res)[0].reason], [undefined, true, expectReason], mode);
      }
    }

    // 3. N2-C / N3-D + BLOCKER 2: recover-ci-failure handles cancelled/stale + empty cancelled suite + same-SHA concurrency supersession + latestCheckRuns dedupe + matrix placeholder skip + resolve-only rerun
    for (const [mode, conclusion, branch, suiteRuns, commitRuns, expectBody, expectReason] of [
      ['cancelled-blocking-triggers-ci-failure', 'cancelled', 'refs/pull/1640/merge', [ok(1, 'Tier-0 Fast Gate', 'cancelled'), ok(2, 'Tier-1 E2E (${{ matrix.shard }})', 'cancelled')], [ok(1, 'Tier-0 Fast Gate', 'cancelled'), ok(2, 'Tier-1 E2E (${{ matrix.shard }})', 'cancelled')], `${BC.ciFailurePrefix}sha=${shaA} -->`, null],
      ['stale-blocking-triggers-ci-failure', 'stale', 'agent/issue-1597', [ok(1, 'Build Engine', 'stale')], [ok(1, 'Build Engine', 'stale')], `${BC.ciFailurePrefix}sha=${shaA} -->`, null],
      ['empty-cancelled-suite-skips', 'cancelled', 'agent/issue-1597', [], [], undefined, 'no-fatal-check-runs'],
      ['cancelled-superseded-by-in-progress-same-sha-skips', 'cancelled', 'agent/issue-1597', [ok(1, 'Tier-0 Fast Gate', 'cancelled')], [ok(1, 'Tier-0 Fast Gate', 'cancelled'), ok(2, 'Tier-0 Fast Gate', null, 'in_progress')], undefined, 'checks-pending'],
      ['cancelled-superseded-by-success-same-sha-skips', 'cancelled', 'agent/issue-1597', [ok(1, 'Tier-0 Fast Gate', 'cancelled')], [ok(1, 'Tier-0 Fast Gate', 'cancelled'), ok(2, 'Tier-0 Fast Gate', 'success')], undefined, 'superseded-by-newer-run'],
      ['latest-check-runs-dedupes-superseded-failure', 'failure', 'agent/issue-1597', [ok(1, 'Tier-0 Fast Gate', 'failure'), ok(2, 'Tier-0 Fast Gate', 'success')], [], undefined, 'no-fatal-check-runs'],
      ['cancelled-matrix-placeholder-only-skips', 'cancelled', 'agent/issue-1597', [ok(1, 'Tier-1 E2E (${{ matrix.shard }})', 'cancelled')], [], undefined, 'no-fatal-check-runs'],
      ['pending-blocking-check-waits', 'cancelled', 'agent/issue-1597', [ok(1, 'Tier-0 Fast Gate', 'cancelled'), ok(2, 'Build Engine', null, 'in_progress')], [], undefined, 'checks-pending'],
      ['resolve-only-failure-triggers-pr-review-rerun', 'failure', 'agent/issue-1597', [{ ...ok(1, 'resolve', 'failure'), app: { slug: 'github-actions' } }], [], `${BC.prReviewRerunPrefix}pr=#1640 sha=${shaA} -->`, null],
      ['non-gh-actions-resolve-triggers-ci-failure', 'failure', 'agent/issue-1597', [{ ...ok(1, 'resolve', 'failure'), app: { slug: 'third-party-ci' } }], [], `${BC.ciFailurePrefix}sha=${shaA} -->`, null],
      ['missing-app-resolve-triggers-ci-failure', 'failure', 'agent/issue-1597', [ok(1, 'resolve', 'failure')], [], `${BC.ciFailurePrefix}sha=${shaA} -->`, null],
      ['non-gh-actions-llm-review-triggers-ci-failure', 'failure', 'agent/issue-1597', [{ ...ok(1, 'LLM Code Review', 'failure'), app: { slug: 'third-party-ci' } }], [], `${BC.ciFailurePrefix}sha=${shaA} -->`, null],
    ]) {
      const calls = [];
      globalThis.fetch = mkBridgeFetch(calls, {
        rest: (u) => {
          if (u.includes(`/commits/${shaA}/pulls`)) return Response.json([agentPr]);
          if (u.includes('/check-suites/951/check-runs')) return Response.json({ check_runs: suiteRuns });
          if (u.includes(`/commits/${shaA}/check-runs`)) return Response.json({ check_runs: commitRuns });
          if (u.includes('/pulls/1640/reviews')) return Response.json([]);
        },
        graphql: (q) => (q.includes('issue(number: $number)') ? gJson({ repository: { issue: mkBridgeNode({ status: 'In review', comments: [botCmt(agoIso(15), W_BOT, `${prM} PR`)] }) } }) : undefined),
      });
      const res = await sendWebhook('check_suite', { action: 'completed', repository: { full_name: REPO }, check_suite: { id: 951, app: { slug: 'github-actions' }, conclusion, head_branch: branch, head_sha: shaA, pull_requests: [] } });
      assert.equal(postedCmt(calls, 1597)?.body?.body, expectBody, mode);
      if (expectReason) assert.deepEqual([acts(res)[0].skipped, acts(res)[0].reason], [true, expectReason], mode);
    }

    // 4. N5-A: Auto-Merge Gate failure (alone or alongside non-blocking Deploy PR Worker Preview) triggers cooldown-gated auto-merge:recheck when main + unarmed + APPROVED + checks ready
    for (const [mode, suiteRuns, extraCmts, autoMerge, expectPosted, expectReason] of [
      ['amg-fail-triggers-recheck', [ok(1, 'Auto-Merge Gate (app-ci)', 'failure')], [], null, true, null],
      ['amg-plus-preview-fail-triggers-recheck', [ok(1, 'Auto-Merge Gate (app-ci)', 'failure'), ok(2, 'Deploy PR Worker Preview (app-only, no production R2 writes)', 'failure')], [], null, true, null],
      ['amg-fail-cooldown-skips', [ok(1, 'Auto-Merge Gate (app-ci)', 'failure')], [botCmt(agoIso(1), B_BOT, recheckMk)], null, false, 'auto-merge-recheck-cooldown'],
      ['amg-fail-after-cooldown-triggers', [ok(1, 'Auto-Merge Gate (app-ci)', 'failure')], [botCmt(agoIso(3), B_BOT, recheckMk)], null, true, null],
      ['amg-fail-armed-skips', [ok(1, 'Auto-Merge Gate (app-ci)', 'failure')], [], { merge_method: 'merge' }, false, 'non-blocking-or-llm-review'],
    ]) {
      const calls = [];
      globalThis.fetch = mkBridgeFetch(calls, {
        rest: (u) => {
          if (u.includes(`/commits/${shaA}/pulls`)) return Response.json([{ ...agentPr, auto_merge: undefined }]);
          if (u.endsWith('/pulls/1640')) return Response.json({ ...agentPr, auto_merge: autoMerge });
          if (u.includes('/check-suites/952/check-runs')) return Response.json({ check_runs: suiteRuns });
          if (u.includes(`/commits/${shaA}/check-runs`)) return Response.json({ check_runs: [ok(1, CHECK_TIER0), ok(2, 'LLM Code Review'), ...suiteRuns.map((r, i) => ({ ...r, id: i + 3 }))] });
          if (u.includes('/pulls/1640/files?')) return Response.json([{ filename: 'README.md' }]);
          if (u.includes('/pulls/1640/reviews')) return Response.json([{ user: { type: 'Bot', login: BC.reviewBotLogin }, state: 'APPROVED', commit_id: shaA }]);
        },
        graphql: (q) => (q.includes('issue(number: $number)') ? gJson({ repository: { issue: mkBridgeNode({ status: 'In review', comments: [botCmt(agoIso(15), W_BOT, `${prM} PR`), ...extraCmts] }) } }) : undefined),
      });
      const res = await sendWebhook('check_suite', { action: 'completed', repository: { full_name: REPO }, check_suite: { id: 952, app: { slug: 'github-actions' }, conclusion: 'failure', head_branch: 'agent/issue-1597', head_sha: shaA, pull_requests: [] } });
      if (expectPosted) {
        assert.deepEqual([postedCmt(calls, 1597)?.body?.body, acts(res)[0].autoMergeRecheck], [recheckMk, true], mode);
      } else {
        assert.deepEqual([postedCmt(calls, 1597), acts(res)[0].skipped, acts(res)[0].reason], [undefined, true, expectReason], mode);
      }
    }

    // 5. N3-A: Comprehensive flush-pending-llm-sendback on attempt:pr-opened (restack-conflict, dirty PR, fast-failed CI, fast-failed pr-review)
    for (const [mode, cmts, prDetails, checkRuns, expectBody] of [
      ['flush-pending-restack-conflict', [botCmt(agoIso(10), W_BOT, `${BC.startedMarker} s`), botCmt(agoIso(2), W_BOT, '<!-- harness-v2:restack-conflict pr=#1640 --> conflict'), botCmt(nowIso, W_BOT, `${prM} PR`)], agentPr, [], BC.mergeConflictMarker],
      ['flush-dirty-pr-via-rest', [botCmt(agoIso(10), W_BOT, `${BC.startedMarker} s`), botCmt(nowIso, W_BOT, `${prM} PR`)], { ...agentPr, mergeable: false, mergeable_state: 'dirty' }, [], BC.mergeConflictMarker],
      ['flush-fast-failed-ci', [botCmt(agoIso(10), W_BOT, `${BC.startedMarker} s`), botCmt(nowIso, W_BOT, `${prM} PR`)], { ...agentPr, mergeable: true, mergeable_state: 'clean' }, [ok(1, 'Tier-0 Fast Gate', 'failure')], `${BC.ciFailurePrefix}sha=${shaA} -->`],
      ['flush-fast-failed-pr-review', [botCmt(agoIso(10), W_BOT, `${BC.startedMarker} s`), botCmt(nowIso, W_BOT, `${prM} PR`)], { ...agentPr, mergeable: true, mergeable_state: 'clean' }, [ok(1, 'Tier-0 Fast Gate'), { ...ok(2, 'LLM Code Review', 'failure'), ...ghApp }], `${BC.prReviewRerunPrefix}pr=#1640 sha=${shaA} -->`],
      ['flush-fast-failed-non-gh-actions-llm-review', [botCmt(agoIso(10), W_BOT, `${BC.startedMarker} s`), botCmt(nowIso, W_BOT, `${prM} PR`)], { ...agentPr, mergeable: true, mergeable_state: 'clean' }, [ok(1, 'Tier-0 Fast Gate'), { ...ok(2, 'LLM Code Review', 'failure'), app: { slug: 'third-party-ci' } }], `${BC.ciFailurePrefix}sha=${shaA} -->`],
      ['flush-fast-failed-non-gh-actions-resolve', [botCmt(agoIso(10), W_BOT, `${BC.startedMarker} s`), botCmt(nowIso, W_BOT, `${prM} PR`)], { ...agentPr, mergeable: true, mergeable_state: 'clean' }, [ok(1, 'Tier-0 Fast Gate'), { ...ok(2, 'resolve', 'failure'), app: { slug: 'third-party-ci' } }], `${BC.ciFailurePrefix}sha=${shaA} -->`],
      ['flush-fast-failed-missing-app-resolve', [botCmt(agoIso(10), W_BOT, `${BC.startedMarker} s`), botCmt(nowIso, W_BOT, `${prM} PR`)], { ...agentPr, mergeable: true, mergeable_state: 'clean' }, [ok(1, 'Tier-0 Fast Gate'), ok(2, 'resolve', 'failure')], `${BC.ciFailurePrefix}sha=${shaA} -->`],
      ['flush-in-progress-ci-waits', [botCmt(agoIso(10), W_BOT, `${BC.startedMarker} s`), botCmt(nowIso, W_BOT, `${prM} PR`)], { ...agentPr, mergeable: true, mergeable_state: 'clean' }, [ok(1, 'Tier-0 Fast Gate', null, 'in_progress')], undefined],
    ]) {
      const calls = [];
      globalThis.fetch = mkBridgeFetch(calls, {
        rest: (u) => {
          if (u.includes('/pulls?state=open')) return Response.json([{ ...agentPr }]);
          if (u.endsWith('/pulls/1640')) return Response.json(prDetails);
          if (u.includes(`/commits/${shaA}/check-runs`)) return Response.json({ check_runs: checkRuns });
          if (u.includes('/pulls/1640/reviews')) return Response.json([]);
        },
        graphql: (q) => (q.includes('node(id: $id)') ? gJson({ node: mkBridgeNode({ status: 'In review', comments: cmts }) }) : undefined),
      });
      await sendWebhook('issue_comment', mkCmtEv({ login: BC.workerBotLogin, type: 'Bot' }, `${prM} PR opened`, { created_at: nowIso }));
      assert.equal(postedCmt(calls, 1597)?.body?.body, expectBody, mode);
    }

    // 6. N2-A: llm-review-sendback allows Ready+openPR and defeats GraphQL replication lag via REST comment check
    for (const [mode, status, gqlCmts, restCmts, openPrs, expectPosted, expectReason] of [
      ['ready-with-open-pr-allowed', 'Ready', [botCmt(agoIso(15), W_BOT, `${prM} PR`)], [], [agentPr], true, null],
      ['ready-without-open-pr-skipped', 'Ready', [botCmt(agoIso(15), W_BOT, `${prM} PR`)], [], [], false, null],
      ['graphql-lag-defeated-by-rest', 'In progress', [botCmt(agoIso(10), W_BOT, `${BC.startedMarker} live`)], [{ created_at: agoIso(10), user: { type: 'Bot', login: BC.workerBotLogin }, body: `${BC.startedMarker} live` }, { created_at: agoIso(0.1), user: { type: 'Bot', login: BC.workerBotLogin }, body: `${prM} PR` }], [agentPr], true, null],
      ['rest-confirms-in-flight-skips', 'In progress', [botCmt(agoIso(10), W_BOT, `${BC.startedMarker} live`)], [{ created_at: agoIso(10), user: { type: 'Bot', login: BC.workerBotLogin }, body: `${BC.startedMarker} live` }], [agentPr], false, 'in-flight-lease'],
    ]) {
      const calls = [];
      globalThis.fetch = mkBridgeFetch(calls, {
        rest: (u) => {
          if (u.includes('/pulls?state=open')) return Response.json(openPrs);
          if (u.endsWith('/pulls/1640')) return Response.json(agentPr);
          if (u.includes('/issues/1597/comments?')) return Response.json(restCmts);
        },
        graphql: (q) => (q.includes('node(id: $id)') ? gJson({ node: mkBridgeNode({ status, comments: gqlCmts }) }) : undefined),
      });
      const res = await sendWebhook('issue_comment', mkCmtEv({ login: BC.reviewBotLogin, type: 'Bot' }, `${BC.llmReviewMarker} PR #1640 (${shaA.slice(0, 12)}): fix`));
      assert.equal(postedCmt(calls, 1597)?.body?.body, expectPosted ? BC.llmSendbackMarker : undefined, mode);
      if (expectReason) assert.equal(acts(res)[0].reason, expectReason, mode);
    }

    // 7. N1-A: Rule 2 (project-in-progress-sendback) enforces isLeafTask && isTrustedIssueAuthor && isIssueUnblocked while permitting open PRs
    const r2Ev = { action: 'edited', sender: { login: 'pycabbage', type: 'User' }, projects_v2_item: { project_node_id: BC.projectId, content_type: 'Issue', content_node_id: 'I_1597', archived_at: null }, changes: { field_value: { field_node_id: BC.statusFieldId, from: { id: BC.statusOptions['In review'] }, to: { id: BC.statusOptions['In progress'] } } } };
    for (const [mode, nodeOpts, expectSent] of [
      ['eligible-open-pr-allowed', { status: 'In progress' }, true],
      ['blocked-task-skipped', { status: 'In progress', blockedBy: [{ state: 'OPEN' }] }, false],
      ['parent-task-skipped', { status: 'In progress', subIssues: 1 }, false],
      ['non-task-skipped', { status: 'In progress', type: 'Bug' }, false],
      ['untrusted-author-skipped', { status: 'In progress', author: { __typename: 'User', login: 'external' } }, false],
    ]) {
      const calls = [];
      globalThis.fetch = mkBridgeFetch(calls, {
        rest: (u) => (u.includes('/pulls?state=open') ? Response.json([agentPr]) : undefined),
        graphql: (q) => (q.includes('node(id: $id)') ? gJson({ node: mkBridgeNode(nodeOpts) }) : undefined),
      });
      const res = await sendWebhook('projects_v2_item', r2Ev);
      assert.equal(postedCmt(calls, 1597)?.body?.body, expectSent ? BC.sendbackMarker : undefined, mode);
      if (!expectSent) assert.equal(acts(res)[0].skipped, true, mode);
    }
  } finally {
    globalThis.fetch = origFetch;
  }
});

test('project-bridge Wave 23 L-120 Dependabot PR resume in reconcileKillSwitchResume', async () => {
  const nowMs = Date.parse('2026-12-08T01:00:00Z');
  const minsAgo = (m) => new Date(nowMs - m * 60 * 1000).toISOString();
  const R_BOT = 'oc-pm-for-signature-studio';
  const prSha = (n) => String(n % 10).repeat(40);
  const mkStateKv = (initial = null) => {
    const store = new Map();
    if (initial !== null) store.set(BC.killSwitchResumeStateKey, JSON.stringify(initial));
    const puts = [];
    return {
      puts,
      kv: {
        get: async (k) => store.get(k) ?? null,
        put: async (k, v) => {
          puts.push({ k, v: JSON.parse(v) });
          store.set(k, v);
        },
      },
    };
  };
  const mkDepPr = ({
    number,
    shaVal = prSha(number),
    isDraft = false,
    baseRefName = 'main',
    headRefName = `dependabot/npm_and_yarn/app/pkg-${number}`,
    headRepo = REPO,
    autoMergeRequest = null,
    author = { __typename: 'Bot', login: 'dependabot' },
    reviews = [],
    reviewsHasNext = false,
    checks = [],
    checksHasNext = false,
    omitRollup = false,
  }) => ({
    number,
    isDraft,
    headRefName,
    headRefOid: shaVal,
    baseRefName,
    headRepository: { nameWithOwner: headRepo },
    mergeable: 'MERGEABLE',
    mergeStateStatus: 'BLOCKED',
    autoMergeRequest,
    author,
    reviews: { pageInfo: { hasNextPage: reviewsHasNext, hasPreviousPage: false }, nodes: reviews },
    commits: {
      nodes: [
        {
          commit: {
            statusCheckRollup: omitRollup
              ? null
              : {
                  contexts: {
                    pageInfo: { hasNextPage: checksHasNext },
                    nodes: checks.map((c) => ({ __typename: 'CheckRun', ...c })),
                  },
                },
          },
        },
      ],
    },
  });
  const bridgeRestCmt = (body, createdAt = minsAgo(20)) => ({
    created_at: createdAt,
    user: { type: 'Bot', login: BC.botLogin },
    body,
  });

  const origFetch = globalThis.fetch;
  try {
    // 1. End-to-end on -> off resume: triggers 0-comment same-repo Dependabot PRs (sorted ascending, Bot login with or without [bot], uppercase SHA normalized, ignores spoofed user run marker), skips all invalid/filtered PRs, and clears resumePending=false with ZERO extra GraphQL queries
    const prs1 = [
      mkDepPr({ number: 1715, shaVal: prSha(1715).toUpperCase(), author: { __typename: 'Bot', login: 'dependabot[bot]' } }),
      mkDepPr({ number: 1713 }),
      mkDepPr({ number: 1714 }), // has spoofed User run comment -> must still post real bridge run marker
      // Must be skipped by filter:
      mkDepPr({ number: 1720, isDraft: true }),
      mkDepPr({ number: 1721, headRepo: 'attacker/signature-studio' }),
      mkDepPr({ number: 1722, baseRefName: 'release' }),
      mkDepPr({ number: 1723, headRefName: 'feature/not-dependabot' }),
      mkDepPr({ number: 1724, autoMergeRequest: { enabledAt: minsAgo(5) } }),
      mkDepPr({ number: 1725, author: { __typename: 'User', login: 'dependabot' } }),
      mkDepPr({ number: 1726, author: { __typename: 'User', login: 'dependabot[bot]' } }),
      mkDepPr({ number: 1727, author: { login: 'dependabot' } }),
      mkDepPr({ number: 1728, author: { __typename: 'Bot', login: 'renovate' } }),
      // Already triggered without APPROVED+green checks -> inspected but no post:
      mkDepPr({ number: 1729 }),
      mkDepPr({
        number: 1730,
        reviews: [{ author: { __typename: 'Bot', login: R_BOT }, state: 'CHANGES_REQUESTED', commit: { oid: prSha(1730) }, submittedAt: minsAgo(10) }],
        checks: [{ databaseId: 1, name: 'Tier-0 Fast Gate', status: 'COMPLETED', conclusion: 'SUCCESS' }],
      }),
      mkDepPr({
        number: 1731,
        reviews: [{ author: { __typename: 'Bot', login: R_BOT }, state: 'APPROVED', commit: { oid: 'f'.repeat(40) }, submittedAt: minsAgo(10) }],
        checks: [{ databaseId: 1, name: 'Tier-0 Fast Gate', status: 'COMPLETED', conclusion: 'SUCCESS' }],
      }),
      mkDepPr({
        number: 1732,
        reviews: [{ author: { __typename: 'Bot', login: R_BOT }, state: 'APPROVED', commit: { oid: prSha(1732) }, submittedAt: minsAgo(10) }],
        checks: [{ databaseId: 1, name: 'Tier-0 Fast Gate', status: 'IN_PROGRESS', conclusion: null }],
      }),
      mkDepPr({
        number: 1733,
        reviews: [{ author: { __typename: 'Bot', login: R_BOT }, state: 'APPROVED', commit: { oid: prSha(1733) }, submittedAt: minsAgo(10) }],
        checks: [{ databaseId: 1, name: 'Tier-0 Fast Gate', status: 'COMPLETED', conclusion: 'FAILURE' }],
      }),
    ];
    const comments1 = {
      1713: [],
      1714: [{ created_at: minsAgo(10), user: { type: 'User', login: 'attacker' }, body: `${BC.dependabotRunPrefix}${prSha(1714)} -->` }],
      1715: [],
      1729: [bridgeRestCmt(`${BC.dependabotRunPrefix}${prSha(1729)} -->`)],
      1730: [bridgeRestCmt(`${BC.dependabotRunPrefix}${prSha(1730)} -->`)],
      1731: [bridgeRestCmt(`${BC.dependabotRunPrefix}${prSha(1731)} -->`)],
      1732: [bridgeRestCmt(`${BC.dependabotRunPrefix}${prSha(1732)} -->`)],
      1733: [bridgeRestCmt(`${BC.dependabotRunPrefix}${prSha(1733)} -->`)],
    };
    const calls1 = [];
    const kv1 = mkStateKv({ lastSeen: 'on', resumePending: true, resumeTicks: 0, updatedAt: minsAgo(30) });
    globalThis.fetch = mkBridgeFetch(calls1, {
      rest: (u) => {
        if (/\/pulls\/\d+\/files\?/.test(u)) return Response.json([{ filename: 'app/package.json' }, { filename: 'app/package-lock.json' }]);
        const m = /\/issues\/(\d+)\/comments\?/.exec(u);
        if (m) return Response.json(comments1[Number(m[1])] ?? []);
      },
      graphql: (q) => {
        if (q.includes('issues(states: OPEN')) return gJson({ repository: { issues: gPage([]) } });
        if (q.includes('pullRequests(states: OPEN')) return gJson({ repository: { pullRequests: gPage(prs1) } });
      },
    });
    const out1 = await handleScheduled({ cron: '*/2 * * * *' }, { ...mkTestEnv('l120-run', async () => 'off'), BRIDGE_STATE_KV: kv1.kv }, { nowMs });
    assert.deepEqual(out1.sweep.dependabotTriggered, [1713, 1714, 1715]);
    assert.deepEqual(out1.resume.triggered, []);
    assert.deepEqual(out1.resume.actions, []);
    assert.deepEqual([out1.resume.inspected, out1.resume.remainingResumable, out1.resume.completed, out1.resume.resumePending, kv1.puts.at(-1)?.v.resumePending], [5, 0, true, false, false]);
    for (const num of [1713, 1714, 1715]) {
      const posts = calls1.filter((c) => c.method === 'POST' && c.url.endsWith(`/issues/${num}/comments`));
      assert.equal(posts.length, 1, `PR #${num} must receive exactly 1 dependabot:run comment (zero double-post)`);
      assert.equal(posts[0]?.body?.body, `${BC.dependabotRunPrefix}${prSha(num)} -->`);
      comments1[num] = [bridgeRestCmt(`${BC.dependabotRunPrefix}${prSha(num)} -->`)];
    }
    for (const skipped of [1720, 1721, 1722, 1723, 1724, 1725, 1726, 1727, 1728, 1729, 1730, 1731, 1732, 1733]) {
      assert.equal(postedCmt(calls1, skipped), undefined, `PR #${skipped} must not receive a comment`);
    }
    const gqlCalls1 = calls1.filter((c) => c.url.endsWith('/graphql'));
    assert.equal(gqlCalls1.length, 2, 'must reuse prefetched GraphQL snapshot with zero extra GraphQL calls');
    assert.ok(gqlCalls1.some((c) => String(c.body?.query ?? '').includes('author { __typename login }')), 'RECONCILE_PRS_QUERY must select author { __typename login }');
    // Steady-state off tick after resume clears must NOT re-wake already-started Dependabot PRs (L-115 / L-128)
    calls1.length = 0;
    const steady1 = await handleScheduled({ cron: '*/2 * * * *' }, { ...mkTestEnv('l120-steady', async () => 'off'), BRIDGE_STATE_KV: kv1.kv }, { nowMs: nowMs + 120_000 });
    assert.equal(steady1.resume, undefined);
    assert.equal(calls1.some((c) => c.method === 'POST' && c.url.includes('/comments')), false);

    // 2. Case 2 (hasRunForHead + oc-pm APPROVED + green checks): posts dependabot:recheck (inline GraphQL & REST fallbacks), enforces 120s cooldown, AND enforces L-110 guard (failed LLM Code Review check must NEVER pass for Dependabot)
    const prs2 = [
      // Inline GraphQL APPROVED + green checks -> posts dependabot:recheck
      mkDepPr({
        number: 1740,
        reviews: [{ author: { __typename: 'Bot', login: R_BOT }, state: 'APPROVED', commit: { oid: prSha(1740) }, submittedAt: minsAgo(25) }],
        checks: [
          { databaseId: 1, name: CHECK_TIER0, status: 'COMPLETED', conclusion: 'SUCCESS', checkSuite: { app: { slug: 'github-actions' } } },
          { databaseId: 2, name: 'LLM Code Review', status: 'COMPLETED', conclusion: 'SUCCESS', checkSuite: { app: { slug: 'github-actions' } } },
          { databaseId: 3, name: 'CodeQL', status: 'COMPLETED', conclusion: 'SUCCESS' },
        ],
      }),
      // REST fallbacks (reviewsHasNext=true, omitRollup=true) -> posts dependabot:recheck
      mkDepPr({ number: 1741, reviewsHasNext: true, omitRollup: true }),
      // Within 120s cooldown -> deferredIssues with reason dependabot-recheck-cooldown, remainingResumable=1
      mkDepPr({
        number: 1742,
        reviews: [{ author: { __typename: 'Bot', login: R_BOT }, state: 'APPROVED', commit: { oid: prSha(1742) }, submittedAt: minsAgo(20) }],
        checks: [
          { databaseId: 1, name: CHECK_TIER0, status: 'COMPLETED', conclusion: 'SUCCESS' },
          { databaseId: 2, name: 'LLM Code Review', status: 'COMPLETED', conclusion: 'SUCCESS', checkSuite: { app: { slug: 'github-actions' } } },
        ],
      }),
      // L-110 guard: oc-pm APPROVED on head, but completed FAILED LLM Code Review (github-actions) -> MUST NOT post dependabot:recheck!
      mkDepPr({
        number: 1743,
        reviews: [{ author: { __typename: 'Bot', login: R_BOT }, state: 'APPROVED', commit: { oid: prSha(1743) }, submittedAt: minsAgo(20) }],
        checks: [
          { databaseId: 1, name: 'Tier-0 Fast Gate', status: 'COMPLETED', conclusion: 'SUCCESS', checkSuite: { app: { slug: 'github-actions' } } },
          { databaseId: 2, name: 'LLM Code Review', status: 'COMPLETED', conclusion: 'FAILURE', checkSuite: { app: { slug: 'github-actions' } } },
          { databaseId: 3, name: 'CodeQL', status: 'COMPLETED', conclusion: 'SUCCESS' },
        ],
      }),
      // L-110 guard: completed FAILED resolve check (github-actions) despite oc-pm APPROVED -> MUST NOT post dependabot:recheck!
      mkDepPr({
        number: 1744,
        reviews: [{ author: { __typename: 'Bot', login: R_BOT }, state: 'APPROVED', commit: { oid: prSha(1744) }, submittedAt: minsAgo(20) }],
        checks: [
          { databaseId: 1, name: 'Tier-0 Fast Gate', status: 'COMPLETED', conclusion: 'SUCCESS', checkSuite: { app: { slug: 'github-actions' } } },
          { databaseId: 2, name: 'resolve', status: 'COMPLETED', conclusion: 'FAILURE', checkSuite: { app: { slug: 'github-actions' } } },
        ],
      }),
    ];
    const comments2 = {
      1740: [bridgeRestCmt(`${BC.dependabotRunPrefix}${prSha(1740)} -->`), bridgeRestCmt(`${BC.dependabotRecheckPrefix}${prSha(1740)} -->`, minsAgo(5))],
      1741: [bridgeRestCmt(`${BC.dependabotRunPrefix}${prSha(1741)} -->`)],
      1742: [bridgeRestCmt(`${BC.dependabotRunPrefix}${prSha(1742)} -->`), bridgeRestCmt(`${BC.dependabotRecheckPrefix}${prSha(1742)} -->`, minsAgo(1))],
      1743: [bridgeRestCmt(`${BC.dependabotRunPrefix}${prSha(1743)} -->`)],
      1744: [bridgeRestCmt(`${BC.dependabotRunPrefix}${prSha(1744)} -->`)],
    };
    const calls2 = [];
    globalThis.fetch = mkBridgeFetch(calls2, {
      rest: (u) => {
        if (/\/pulls\/\d+\/files\?/.test(u)) return Response.json([{ filename: 'app/package.json' }]);
        const m = /\/issues\/(\d+)\/comments\?/.exec(u);
        if (m) return Response.json(comments2[Number(m[1])] ?? []);
        if (u.includes('/pulls/1741/reviews')) return Response.json([{ user: { type: 'Bot', login: BC.reviewBotLogin }, state: 'APPROVED', commit_id: prSha(1741), submitted_at: minsAgo(15) }]);
        if (u.includes(`/commits/${prSha(1741)}/check-runs`)) return Response.json({ check_runs: [{ id: 1, name: CHECK_TIER0, status: 'completed', conclusion: 'success' }, { id: 2, name: 'LLM Code Review', status: 'completed', conclusion: 'success', app: { slug: 'github-actions' } }] });
      },
      graphql: (q) => (q.includes('issues(states: OPEN') ? gJson({ repository: { issues: gPage([]) } }) : gJson({ repository: { pullRequests: gPage(prs2) } })),
    });
    const res2 = await reconcileKillSwitchResume('ghs_tok', nowMs);
    assert.deepEqual(res2.triggered, [1740, 1741]);
    assert.deepEqual(res2.actions, [
      { pr: 1740, sha: prSha(1740), reason: 'dependabot-recheck' },
      { pr: 1741, sha: prSha(1741), reason: 'dependabot-recheck' },
    ]);
    assert.deepEqual(
      [res2.inspected, res2.remainingResumable, res2.completed, res2.deferredIssues, res2.errors],
      [5, 1, false, [{ issue: 1742, reason: 'dependabot-recheck-cooldown' }], undefined],
    );
    assert.equal(postedCmt(calls2, 1740)?.body?.body, `${BC.dependabotRecheckPrefix}${prSha(1740)} -->`);
    assert.equal(postedCmt(calls2, 1741)?.body?.body, `${BC.dependabotRecheckPrefix}${prSha(1741)} -->`);
    assert.equal(postedCmt(calls2, 1742), undefined);
    assert.equal(postedCmt(calls2, 1743), undefined, 'L-110: failed LLM Code Review must never pass for Dependabot');
    assert.equal(postedCmt(calls2, 1744), undefined, 'L-110: failed resolve check must never pass for Dependabot');
    // After 120s cooldown elapses, PR #1742 posts dependabot:recheck
    calls2.length = 0;
    const res2After = await reconcileKillSwitchResume('ghs_tok', nowMs + 120_000, {
      prefetchedIssues: { nodes: [], truncated: false },
      prefetchedPrs: { nodes: [prs2[2]], truncated: false },
    });
    assert.deepEqual([res2After.triggered, res2After.completed, res2After.remainingResumable, postedCmt(calls2, 1742)?.body?.body], [[1742], true, 0, `${BC.dependabotRecheckPrefix}${prSha(1742)} -->`]);

    // 3. Subrequest budget enforcement during Dependabot PR comment pagination (shouldStop caps strictly within MAX_SCHEDULED_SUBREQUESTS=40)
    const fullPage = Array.from({ length: 100 }, (_, i) => ({ created_at: minsAgo(30), user: { type: 'User', login: `u${i}` }, body: 'chatter' }));
    const budgetPrs = Array.from({ length: 8 }, (_, i) => mkDepPr({ number: 1750 + i }));
    const budgetCalls = [];
    const budgetKv = mkStateKv({ lastSeen: 'on', resumePending: true, resumeTicks: 0, updatedAt: minsAgo(10) });
    globalThis.fetch = mkBridgeFetch(budgetCalls, {
      rest: (u) => {
        if (/\/pulls\/\d+\/files\?/.test(u)) return Response.json([{ filename: 'app/package.json' }]);
        if (/\/issues\/1750\/comments\?/.test(u)) return Response.json(fullPage); // 100 items per page -> forces multi-page comment pagination
        if (/\/issues\/175\d\/comments\?/.test(u)) return Response.json(fullPage);
      },
      graphql: (q) => (q.includes('issues(states: OPEN') ? gJson({ repository: { issues: gPage([]) } }) : gJson({ repository: { pullRequests: gPage(budgetPrs) } })),
    });
    const budgetTick = await handleScheduled({ cron: '*/2 * * * *' }, { ...mkTestEnv('l120-budget', async () => 'off'), BRIDGE_STATE_KV: budgetKv.kv }, { nowMs });
    assert.ok(budgetCalls.length <= 40, `scheduled tick must stay <=40 subrequests, got ${budgetCalls.length}`);
    assert.deepEqual([budgetTick.resume.budgetExhausted, budgetTick.resume.remainingResumable > 0, budgetTick.resume.completed, budgetTick.resume.resumePending], [true, true, false, true]);

    // Tight maxSubrequests=7 stops comment pagination cleanly on shouldStop with zero errors
    const tightCalls = [];
    globalThis.fetch = mkBridgeFetch(tightCalls, {
      rest: (u) => {
        if (/\/pulls\/\d+\/files\?/.test(u)) return Response.json([{ filename: 'app/package.json' }]);
        if (/\/issues\/1750\/comments\?/.test(u)) return Response.json(fullPage);
      },
      graphql: (q) => (q.includes('issues(states: OPEN') ? gJson({ repository: { issues: gPage([]) } }) : gJson({ repository: { pullRequests: gPage([budgetPrs[0]]) } })),
    });
    const tightRes = await reconcileKillSwitchResume('ghs_tok', nowMs, { maxSubrequests: 7 });
    assert.ok(tightCalls.length <= 7, `tight budget must stay <=7 subrequests, got ${tightCalls.length}`);
    assert.deepEqual([tightRes.budgetExhausted, tightRes.remainingResumable, tightRes.completed, tightRes.errors], [true, 1, false, undefined]);

    // 4. Per-PR postComment & comment-fetch error isolation + non-budget truncated-dependabot-comments isolation + launchLimit cap
    const errPrs = [mkDepPr({ number: 1760 }), mkDepPr({ number: 1761 }), mkDepPr({ number: 1762 }), mkDepPr({ number: 1763 })];
    const errCalls = [];
    globalThis.fetch = mkBridgeFetch(errCalls, {
      rest: (u) => {
        if (/\/pulls\/\d+\/files\?/.test(u)) return Response.json([{ filename: 'app/package.json' }]);
        if (u.includes('/issues/1760/comments?')) return new Response('fetch boom', { status: 502 });
        if (u.includes('/issues/1761/comments?')) return Response.json({ notAnArray: true });
        if (u.includes('/issues/1762/comments?')) return Response.json([]);
        if (u.endsWith('/issues/1762/comments')) return new Response('post boom', { status: 502 });
        if (u.includes('/issues/1763/comments?')) return Response.json([]);
      },
      graphql: (q) => (q.includes('issues(states: OPEN') ? gJson({ repository: { issues: gPage([]) } }) : gJson({ repository: { pullRequests: gPage(errPrs) } })),
    });
    const errRes = await reconcileKillSwitchResume('ghs_tok', nowMs);
    assert.deepEqual(
      [errRes.triggered, errRes.errors.map((e) => e.issue), errRes.errors[1].error, errRes.remainingResumable, errRes.completed, postedCmt(errCalls, 1763)?.body?.body],
      [[1763], [1760, 1761, 1762], 'truncated-dependabot-comments', 3, false, `${BC.dependabotRunPrefix}${prSha(1763)} -->`],
    );

    const capCalls = [];
    globalThis.fetch = mkBridgeFetch(capCalls, {
      rest: (u) => {
        if (/\/pulls\/\d+\/files\?/.test(u)) return Response.json([{ filename: 'app/package.json' }]);
        if (/\/issues\/176\d\/comments\?/.test(u)) return Response.json([]);
      },
      graphql: (q) => (q.includes('issues(states: OPEN') ? gJson({ repository: { issues: gPage([]) } }) : gJson({ repository: { pullRequests: gPage([errPrs[0], errPrs[1]]) } })),
    });
    const capRes = await reconcileKillSwitchResume('ghs_tok', nowMs, { maxLaunches: 1 });
    assert.deepEqual([capRes.triggered, capRes.remainingResumable, capRes.completed], [[1760], 1, false]);

    // 5. Case 2 fallback error/truncation/budget isolation (reviews, check-runs, and dependabot:recheck postComment 502)
    const fbPrs = [
      mkDepPr({ number: 1770, reviewsHasNext: true }), // reviews fetch throws
      mkDepPr({ number: 1771, reviewsHasNext: true }), // reviews returns non-array (truncated)
      mkDepPr({ number: 1772, reviews: [{ author: { __typename: 'Bot', login: R_BOT }, state: 'APPROVED', commit: { oid: prSha(1772) }, submittedAt: minsAgo(15) }], omitRollup: true }), // check-runs fetch throws
      mkDepPr({ number: 1773, reviews: [{ author: { __typename: 'Bot', login: R_BOT }, state: 'APPROVED', commit: { oid: prSha(1773) }, submittedAt: minsAgo(15) }], omitRollup: true }), // check-runs returns non-array (truncated)
      mkDepPr({
        number: 1774,
        reviews: [{ author: { __typename: 'Bot', login: R_BOT }, state: 'APPROVED', commit: { oid: prSha(1774) }, submittedAt: minsAgo(15) }],
        checks: [{ databaseId: 1, name: CHECK_TIER0, status: 'COMPLETED', conclusion: 'SUCCESS' }],
      }), // recheck postComment throws 502
      mkDepPr({
        number: 1775,
        reviews: [{ author: { __typename: 'Bot', login: R_BOT }, state: 'APPROVED', commit: { oid: prSha(1775) }, submittedAt: minsAgo(15) }],
        checks: [{ databaseId: 1, name: CHECK_TIER0, status: 'COMPLETED', conclusion: 'SUCCESS' }],
      }), // succeeds despite earlier PR errors
    ];
    const fbCalls = [];
    globalThis.fetch = mkBridgeFetch(fbCalls, {
      rest: (u) => {
        if (/\/pulls\/\d+\/files\?/.test(u)) return Response.json([{ filename: 'app/package.json' }]);
        const m = /\/issues\/(\d+)\/comments\?/.exec(u);
        if (m) return Response.json([bridgeRestCmt(`${BC.dependabotRunPrefix}${prSha(Number(m[1]))} -->`)]);
        if (u.includes('/pulls/1770/reviews')) return new Response('reviews boom', { status: 502 });
        if (u.includes('/pulls/1771/reviews')) return Response.json({ bad: true });
        if (u.includes(`/commits/${prSha(1772)}/check-runs`)) return new Response('checks boom', { status: 502 });
        if (u.includes(`/commits/${prSha(1773)}/check-runs`)) return Response.json({ check_runs: 'bad' });
        if (u.endsWith('/issues/1774/comments')) return new Response('recheck post boom', { status: 502 });
      },
      graphql: (q) => (q.includes('issues(states: OPEN') ? gJson({ repository: { issues: gPage([]) } }) : gJson({ repository: { pullRequests: gPage(fbPrs) } })),
    });
    const fbRes = await reconcileKillSwitchResume('ghs_tok', nowMs);
    assert.deepEqual(
      [
        fbRes.triggered,
        fbRes.errors.map((e) => e.issue),
        fbRes.errors[1].error,
        fbRes.errors[3].error,
        fbRes.remainingResumable,
        fbRes.completed,
        postedCmt(fbCalls, 1775)?.body?.body,
      ],
      [
        [1775],
        [1770, 1771, 1772, 1773, 1774],
        'truncated-dependabot-reviews',
        'truncated-dependabot-check-runs',
        5,
        false,
        `${BC.dependabotRecheckPrefix}${prSha(1775)} -->`,
      ],
    );
  } finally {
    globalThis.fetch = origFetch;
  }
});

test('project-bridge Wave 26a: P1-5 smart dequeued auto-merge re-arm + cooldown, P1-6 499/5xx transient retry, P2-7 closed-issue orphan PR guard & Done preservation', async () => {
  const sendWebhook = mkSignedWebhook(mkTestEnv('wave26a-secret'));
  const sendKsOn = mkSignedWebhook(mkTestEnv('wave26a-ks-secret', async () => 'on'));
  const nowIso = new Date().toISOString();
  const agoIso = (m) => new Date(Date.now() - m * 60 * 1000).toISOString();
  const sha = 'a'.repeat(40);
  const prM = `${BC.attemptPrOpenedPrefix} tier=primary --> PR`;
  const failM = `${BC.attemptFailedPrefix} tier=primary stage=agent --> fail`;
  const okRun = (id, name, conclusion = 'success', status = 'completed') => ({ id, name, status, conclusion });
  const greenRuns = [okRun(1, CHECK_TIER0), okRun(2, 'LLM Code Review'), okRun(3, 'CodeQL')];
  const approvedRev = [{ user: { type: 'Bot', login: BC.reviewBotLogin }, state: 'APPROVED', commit_id: sha, submitted_at: agoIso(10) }];
  const changesRev = [{ user: { type: 'Bot', login: BC.reviewBotLogin }, state: 'CHANGES_REQUESTED', commit_id: sha, submitted_at: agoIso(10) }];
  const recheckMk = `${BC.autoMergeRecheckPrefix}pr=#1788 sha=${sha} -->`;
  const deqRecheckMk = `${BC.autoMergeRecheckPrefix}pr=#1788 sha=${sha} source=dequeued -->`;
  const cleanPr = {
    number: 1788,
    state: 'open',
    merged: false,
    draft: false,
    user: W_USER,
    mergeable: true,
    mergeable_state: 'clean',
    auto_merge: null,
    head: { ref: 'agent/issue-1597', sha, repo: { full_name: REPO } },
    base: { ref: 'main', repo: { full_name: REPO } },
  };
  const deqEv = (reason = 'CHECKS_FAILED') => ({
    action: 'dequeued',
    reason,
    repository: { full_name: REPO },
    pull_request: {
      number: 1788,
      state: 'open',
      merged: false,
      user: W_USER,
      head: { ref: 'agent/issue-1597', sha, repo: { full_name: REPO } },
      base: { ref: 'main', repo: { full_name: REPO } },
    },
  });
  const origFetch = globalThis.fetch;

  try {
    // 1. P1-5: pull_request.dequeued inspects live PR mergeability, oc-pm review, check-runs, and commit status
    for (const [mode, prData, reviews, runs, commitStatus, extraCmts, reason, expectBody, expectReason] of [
      ['clean-approved-green-rearms-auto-merge', cleanPr, approvedRev, greenRuns, { state: 'pending', total_count: 0 }, [], 'CHECKS_FAILED', deqRecheckMk, null],
      ['mergeable-blocked-approved-green-rearms', { ...cleanPr, mergeable: 'MERGEABLE', mergeable_state: null, mergeStateStatus: 'BLOCKED' }, approvedRev, greenRuns, { state: 'success', total_count: 1 }, [], 'TIMEOUT', deqRecheckMk, null],
      ['non-dequeue-recheck-within-120s-still-rearms-1st-dequeue', cleanPr, approvedRev, greenRuns, { state: 'pending', total_count: 0 }, [botCmt(agoIso(1), B_BOT, recheckMk)], 'CHECKS_FAILED', deqRecheckMk, null],
      ['non-dequeue-recheck-after-120s-allows-1st-dequeue-rearm', cleanPr, approvedRev, greenRuns, { state: 'pending', total_count: 0 }, [botCmt(agoIso(3), B_BOT, recheckMk)], 'CHECKS_FAILED', deqRecheckMk, null],
      ['dequeued-same-sha-within-120s-cooldown-skips', cleanPr, approvedRev, greenRuns, { state: 'pending', total_count: 0 }, [botCmt(agoIso(1), B_BOT, deqRecheckMk)], 'CHECKS_FAILED', undefined, 'auto-merge-recheck-cooldown'],
      ['dequeued-same-sha-escalates-merge-conflict', cleanPr, approvedRev, greenRuns, { state: 'pending', total_count: 0 }, [botCmt(agoIso(3), B_BOT, deqRecheckMk)], 'CHECKS_FAILED', BC.mergeConflictMarker, null],
      ['dequeued-same-sha-escalation-respects-mc-cooldown', cleanPr, approvedRev, greenRuns, { state: 'pending', total_count: 0 }, [botCmt(agoIso(4), B_BOT, deqRecheckMk), botCmt(agoIso(2), B_BOT, BC.mergeConflictMarker), botCmt(agoIso(1), W_BOT, prM)], 'CHECKS_FAILED', undefined, 'merge-conflict-cooldown'],
      ['clean-failing-head-check-skips', cleanPr, approvedRev, [...greenRuns, okRun(4, 'Tier-1 E2E', 'failure')], { state: 'pending', total_count: 0 }, [], 'CHECKS_FAILED', undefined, 'checks-failing'],
      ['clean-failing-commit-status-skips', cleanPr, approvedRev, greenRuns, { state: 'failure', total_count: 1 }, [], 'CHECKS_FAILED', undefined, 'checks-failing'],
      ['clean-pending-head-check-skips', cleanPr, approvedRev, [...greenRuns, okRun(4, 'Tier-1 E2E', null, 'in_progress')], { state: 'pending', total_count: 0 }, [], 'CHECKS_FAILED', undefined, 'checks-pending'],
      ['clean-changes-requested-skips', cleanPr, changesRev, greenRuns, { state: 'pending', total_count: 0 }, [], 'CHECKS_FAILED', undefined, 'review-changes-requested'],
      ['clean-unapproved-skips', cleanPr, [], greenRuns, { state: 'pending', total_count: 0 }, [], 'CHECKS_FAILED', undefined, 'review-not-approved'],
      ['clean-already-armed-skips', { ...cleanPr, auto_merge: { merge_method: 'merge' } }, approvedRev, greenRuns, { state: 'pending', total_count: 0 }, [], 'CHECKS_FAILED', undefined, 'auto-merge-armed'],
      ['conflicting-dirty-posts-merge-conflict', { ...cleanPr, mergeable: false, mergeable_state: 'dirty' }, approvedRev, greenRuns, { state: 'pending', total_count: 0 }, [], 'MERGE_CONFLICT', BC.mergeConflictMarker, null],
      ['conflicting-graphql-posts-merge-conflict', { ...cleanPr, mergeable: 'CONFLICTING', mergeable_state: null, mergeStateStatus: 'DIRTY' }, approvedRev, greenRuns, { state: 'pending', total_count: 0 }, [], 'MERGE_CONFLICT', BC.mergeConflictMarker, null],
    ]) {
      const calls = [];
      globalThis.fetch = mkBridgeFetch(calls, {
        rest: (u) => {
          if (u.endsWith('/pulls/1788')) return Response.json(prData);
          if (u.includes('/pulls/1788/files?')) return Response.json([{ filename: 'README.md' }]);
          if (u.includes('/pulls/1788/reviews')) return Response.json(reviews);
          if (u.includes(`/commits/${sha}/check-runs`)) return Response.json({ check_runs: runs });
          if (u.endsWith(`/commits/${sha}/status`)) return Response.json(commitStatus);
        },
        graphql: (q) =>
          q.includes('issue(number: $number)')
            ? gJson({ repository: { issue: mkBridgeNode({ status: 'In review', comments: [botCmt(agoIso(15), W_BOT, prM), ...extraCmts] }) } })
            : undefined,
      });
      const res = await sendWebhook('pull_request', deqEv(reason));
      assert.equal(res.status, 200, mode);
      const posted = postedCmt(calls, 1597);
      assert.equal(posted?.body?.body, expectBody, mode);
      if (expectBody === deqRecheckMk) {
        assert.equal(acts(res)[0].autoMergeRecheck, true, mode);
        assert.equal(
          calls.some((c) => c.url.endsWith('/graphql') && String(c.body?.query ?? '').includes('updateProjectV2ItemFieldValue')),
          false,
          `${mode} must keep issue in In review (zero In progress transition)`,
        );
      } else if (expectReason) {
        assert.deepEqual([acts(res)[0].skipped, acts(res)[0].reason], [true, expectReason], mode);
      }
    }

    // UNKNOWN mergeability on 1st GET settles on 2nd GET (DIRTY -> merge-conflict; still UNKNOWN + APPROVED + green -> auto-merge:recheck)
    for (const [mode, secondPr, expectBody] of [
      ['unknown-settles-dirty', { ...cleanPr, mergeable: false, mergeable_state: 'dirty' }, BC.mergeConflictMarker],
      ['unknown-stays-unknown-rearms-recheck', { ...cleanPr, mergeable: null, mergeable_state: 'unknown' }, deqRecheckMk],
    ]) {
      const calls = [];
      let prGets = 0;
      globalThis.fetch = mkBridgeFetch(calls, {
        rest: (u) => {
          if (u.endsWith('/pulls/1788')) {
            prGets++;
            return Response.json(prGets === 1 ? { ...cleanPr, mergeable: null, mergeable_state: 'unknown' } : secondPr);
          }
          if (u.includes('/pulls/1788/reviews')) return Response.json(approvedRev);
          if (u.includes('/pulls/1788/files?')) return Response.json([{ filename: 'README.md' }]);
          if (u.includes(`/commits/${sha}/check-runs`)) return Response.json({ check_runs: greenRuns });
          if (u.endsWith(`/commits/${sha}/status`)) return Response.json({ state: 'pending', total_count: 0 });
        },
        graphql: (q) =>
          q.includes('issue(number: $number)')
            ? gJson({ repository: { issue: mkBridgeNode({ status: 'In review', comments: [botCmt(agoIso(15), W_BOT, prM)] }) } })
            : undefined,
      });
      await sendWebhook('pull_request', deqEv('CHECKS_FAILED'));
      assert.equal(prGets, 2, mode);
      assert.equal(postedCmt(calls, 1597)?.body?.body, expectBody, mode);
    }

    // recover-ci-failure (approved LLM-review-only failure) also uses 120s cooldown instead of permanent per-SHA dedupe
    const ciRecheckCalls = [];
    globalThis.fetch = mkBridgeFetch(ciRecheckCalls, {
      rest: (u) => {
        if (u.includes(`/commits/${sha}/pulls`)) return Response.json([cleanPr]);
        if (u.includes('/check-suites/960/check-runs')) {
          return Response.json({ check_runs: [{ name: 'LLM Code Review', conclusion: 'failure', app: { slug: 'github-actions' } }] });
        }
        if (u.includes('/pulls/1788/reviews')) return Response.json(approvedRev);
        if (u.includes('/pulls/1788/files?')) return Response.json([{ filename: 'README.md' }]);
        if (u.includes(`/commits/${sha}/check-runs`)) {
          return Response.json({ check_runs: [okRun(1, CHECK_TIER0), { ...okRun(2, 'LLM Code Review', 'failure'), app: { slug: 'github-actions' } }] });
        }
      },
      graphql: (q) =>
        q.includes('issue(number: $number)')
          ? gJson({ repository: { issue: mkBridgeNode({ status: 'In review', comments: [botCmt(agoIso(15), W_BOT, prM), botCmt(agoIso(3), B_BOT, recheckMk)] }) } })
          : undefined,
    });
    const ciRecheckRes = await sendWebhook('check_suite', {
      action: 'completed',
      repository: { full_name: REPO },
      check_suite: { id: 960, app: { slug: 'github-actions' }, conclusion: 'failure', head_branch: 'agent/issue-1597', head_sha: sha, pull_requests: [] },
    });
    assert.deepEqual([ciRecheckRes.status, acts(ciRecheckRes)[0].autoMergeRecheck, postedCmt(ciRecheckCalls, 1597)?.body?.body], [200, true, recheckMk]);

    // 2. P1-6: Transient HTTP 499/500/502/503/504 & fetch network errors retry up to 2x (3 attempts total)
    // For POST comments, postComment verifies via GET /comments?since=... before retrying (NEVER blind-retries POST)
    let tokenTries = 0;
    let gqlTries = 0;
    let postTries = 0;
    let verifyGets = 0;
    const retryCalls = [];
    globalThis.fetch = async (url, init) => {
      const u = String(url);
      const reqBody = init?.body ? JSON.parse(String(init.body)) : undefined;
      retryCalls.push({ url: u, method: init?.method ?? 'GET', body: reqBody });
      if (u.endsWith('/access_tokens')) {
        tokenTries++;
        if (tokenTries === 1) return new Response('client closed request', { status: 499 });
        return Response.json({ token: 'ghs_retry_ok' });
      }
      if (u.endsWith('/graphql')) {
        const q = String(reqBody?.query ?? '');
        if (q.includes('node(id: $id)')) {
          gqlTries++;
          if (gqlTries === 1) return new Response('bad gateway', { status: 502 });
          if (gqlTries === 2) return new Response('gateway timeout', { status: 504 });
          return gJson({ node: mkBridgeNode({ status: 'In review', comments: [botCmt(agoIso(10), W_BOT, `${BC.startedMarker} s`), botCmt(nowIso, W_BOT, failM)] }) });
        }
        if (q.includes('addProjectV2ItemById')) return gJson({ addProjectV2ItemById: { item: { id: 'PVTI_I_1597' } } });
        if (q.includes('updateProjectV2ItemFieldValue')) return gJson({ updateProjectV2ItemFieldValue: { projectV2Item: { id: 'PVTI_I_1597' } } });
      }
      if (u.includes('/issues/1597/comments?since=')) {
        verifyGets++;
        return Response.json([]);
      }
      if (u.endsWith('/issues/1597/comments') && init?.method === 'POST') {
        postTries++;
        if (postTries === 1) return new Response('closed', { status: 499 });
        if (postTries === 2) throw new TypeError('network connection reset');
        return Response.json({ id: 99 });
      }
      return Response.json({ id: 1 });
    };
    const retryRes = await sendWebhook(
      'issue_comment',
      mkCmtEv({ login: BC.workerBotLogin, type: 'Bot' }, failM, { created_at: nowIso }),
    );
    assert.deepEqual(
      [retryRes.status, retryRes.json.ok, tokenTries, gqlTries, postTries, verifyGets, acts(retryRes, 1)[0].triggered, acts(retryRes, 1)[0].status],
      [200, true, 2, 4, 3, 2, true, 'In progress'],
    );

    // postComment idempotency: if attempt 1 landed on GitHub before 502/network reset, GET ?since= detects it and makes ZERO duplicate POSTs
    let dedupePostTries = 0;
    globalThis.fetch = mkBridgeFetch([], {
      rest: (u, b) => {
        if (u.includes('/issues/1597/comments?since=')) {
          return Response.json([{ id: 777, created_at: new Date().toISOString(), user: { type: 'Bot', login: BC.botLogin }, body: BC.retryMarker }]);
        }
        if (u.endsWith('/issues/1597/comments') && b !== undefined) {
          dedupePostTries++;
          return new Response('bad gateway after commit', { status: 502 });
        }
      },
      graphql: (q) =>
        q.includes('node(id: $id)')
          ? gJson({ node: mkBridgeNode({ status: 'In review', comments: [botCmt(agoIso(10), W_BOT, `${BC.startedMarker} s`), botCmt(nowIso, W_BOT, failM)] }) })
          : undefined,
    });
    const dedupePostRes = await sendWebhook(
      'issue_comment',
      mkCmtEv({ login: BC.workerBotLogin, type: 'Bot' }, failM, { created_at: nowIso }),
    );
    assert.deepEqual(
      [dedupePostRes.status, dedupePostRes.json.ok, dedupePostTries, acts(dedupePostRes, 1)[0].triggered, acts(dedupePostRes, 1)[0].status],
      [200, true, 1, true, 'In progress'],
    );

    // postComment fail-closed: if verification GET fails after transient POST 502, NEVER blindly re-POST (rolls back In progress -> In review, HTTP 500)
    let unverifiedPostTries = 0;
    globalThis.fetch = mkBridgeFetch([], {
      rest: (u, b) => {
        if (u.includes('/issues/1597/comments?since=')) return new Response('get boom', { status: 502 });
        if (u.endsWith('/issues/1597/comments') && b !== undefined) {
          unverifiedPostTries++;
          return new Response('post boom', { status: 502 });
        }
      },
      graphql: (q) =>
        q.includes('node(id: $id)')
          ? gJson({ node: mkBridgeNode({ status: 'In review', comments: [botCmt(agoIso(10), W_BOT, `${BC.startedMarker} s`), botCmt(nowIso, W_BOT, failM)] }) })
          : undefined,
    });
    const unverifiedPostRes = await sendWebhook(
      'issue_comment',
      mkCmtEv({ login: BC.workerBotLogin, type: 'Bot' }, failM, { created_at: nowIso }),
    );
    assert.deepEqual(
      [unverifiedPostRes.status, unverifiedPostRes.json.ok, unverifiedPostTries, acts(unverifiedPostRes, 1)[0].triggered, acts(unverifiedPostRes, 1)[0].status],
      [500, false, 1, false, 'In review'],
    );

    // mintInstallationToken permanent 503 returns clean structured JSON HTTP 500 after 4 attempts
    let mintFailTries = 0;
    globalThis.fetch = async (url) => {
      if (String(url).endsWith('/access_tokens')) {
        mintFailTries++;
        return new Response('unavailable', { status: 503 });
      }
      return Response.json({});
    };
    const mintFailRes = await sendWebhook(
      'issue_comment',
      mkCmtEv({ login: BC.workerBotLogin, type: 'Bot' }, failM, { created_at: nowIso }),
    );
    assert.deepEqual([mintFailRes.status, mintFailRes.json.ok, mintFailTries], [500, false, 4]);

    // Non-transient HTTP 422 fails fast in 1 attempt (0 retries), and sendback-if-in-review rolls back cleanly via launchWithStatus
    let nonTransientTries = 0;
    const sbCalls = [];
    globalThis.fetch = mkBridgeFetch(sbCalls, {
      rest: (u) => {
        if (u.endsWith('/issues/1597/comments')) {
          nonTransientTries++;
          return new Response('validation failed', { status: 422 });
        }
      },
      graphql: (q) => (q.includes('node(id: $id)') ? gJson({ node: mkBridgeNode({ status: 'In review' }) }) : undefined),
    });
    const sbFailRes = await sendWebhook(
      'issue_comment',
      mkCmtEv({ login: 'pycabbage', type: 'User' }, 'please fix', { user: { login: 'pycabbage', type: 'User' } }),
    );
    assert.deepEqual([sbFailRes.status, sbFailRes.json.ok, nonTransientTries, acts(sbFailRes)[0].triggered, acts(sbFailRes)[0].status], [500, false, 1, false, 'In review']);

    // 3. P2-7: pull_request.opened / reopened closed-issue orphan PR guard & pull_request.closed / set-status Done preservation
    const openedAgentPrEv = mkPrEv('opened', 'agent/issue-1663', 'open');
    openedAgentPrEv.pull_request.number = 1798;
    assert.deepEqual(matchRules('pull_request', openedAgentPrEv).map((r) => r.name), ['agent-pr-opened-closed-issue-guard']);
    assert.deepEqual(matchRules('pull_request', { ...openedAgentPrEv, action: 'reopened' }).map((r) => r.name), ['agent-pr-opened-closed-issue-guard']);
    assert.deepEqual(matchRules('pull_request', { ...openedAgentPrEv, pull_request: { ...openedAgentPrEv.pull_request, head: { ...openedAgentPrEv.pull_request.head, repo: { full_name: 'attacker/signature-studio' } } } }), []);

    // Open linked issue -> skipped, PR stays open
    const openGuardCalls = [];
    globalThis.fetch = mkBridgeFetch(openGuardCalls, {
      graphql: (q) => (q.includes('issue(number: $number)') ? gJson({ repository: { issue: mkBridgeNode({ number: 1663, state: 'OPEN', status: 'In review' }) } }) : undefined),
    });
    const openGuardRes = await sendWebhook('pull_request', openedAgentPrEv);
    assert.deepEqual([openGuardRes.status, acts(openGuardRes)[0].skipped, acts(openGuardRes)[0].reason, openGuardCalls.some((c) => c.method === 'PATCH')], [200, true, 'issue-open', false]);

    // Closed linked issue (status In review) -> posts explanatory comment on PR, closes PR via PATCH, sets Project #3 Status to Done
    const closedGuardCalls = [];
    globalThis.fetch = mkBridgeFetch(closedGuardCalls, {
      rest: (u) =>
        u.endsWith('/pulls/1798')
          ? Response.json({
              number: 1798,
              state: 'open',
              merged: false,
              user: W_USER,
              head: { ref: 'agent/issue-1663', sha, repo: { full_name: REPO } },
              base: { ref: 'main', repo: { full_name: REPO } },
            })
          : undefined,
      graphql: (q) => (q.includes('issue(number: $number)') ? gJson({ repository: { issue: mkBridgeNode({ number: 1663, state: 'CLOSED', status: 'In review' }) } }) : undefined),
    });
    const closedGuardRes = await sendWebhook('pull_request', openedAgentPrEv);
    const patchPr = closedGuardCalls.find((c) => c.method === 'PATCH' && c.url.endsWith('/pulls/1798'));
    const statusUpdate = closedGuardCalls.find((c) => c.url.endsWith('/graphql') && String(c.body?.query ?? '').includes('updateProjectV2ItemFieldValue'));
    assert.deepEqual(
      [closedGuardRes.status, acts(closedGuardRes)[0].closedPr, acts(closedGuardRes)[0].status, patchPr?.body?.state, statusUpdate?.body?.variables?.option],
      [200, true, 'Done', 'closed', BC.statusOptions.Done],
    );
    assert.match(postedCmt(closedGuardCalls, 1798)?.body?.body ?? '', /Closing orphan PR #1798.*#1663 is already closed/);

    // Closed linked issue NOT in Project #3 (or truncated projectItems) closes orphan PR without adding it to Project #3
    for (const [mode, issueNode, expectedReason] of [
      ['unlinked-closed-issue', mkBridgeNode({ number: 1663, state: 'CLOSED', status: null }), 'not-in-project'],
      ['truncated-project-items', { ...mkBridgeNode({ number: 1663, state: 'CLOSED', status: null }), projectItems: { pageInfo: { hasNextPage: true, endCursor: 'cur_x' }, nodes: [] } }, 'truncated-project-items'],
    ]) {
      const c = [];
      globalThis.fetch = mkBridgeFetch(c, {
        rest: (u) =>
          u.endsWith('/pulls/1798')
            ? Response.json({
                number: 1798,
                state: 'open',
                merged: false,
                user: W_USER,
                head: { ref: 'agent/issue-1663', sha, repo: { full_name: REPO } },
                base: { ref: 'main', repo: { full_name: REPO } },
              })
            : undefined,
        graphql: (q) =>
          q.includes('issue(number: $number)')
            ? gJson({ repository: { issue: issueNode } })
            : q.includes('projectItems(first: 20, after: $after)')
              ? gJson({ node: { projectItems: { pageInfo: { hasNextPage: true, endCursor: null }, nodes: [] } } })
              : undefined,
      });
      const r = await sendWebhook('pull_request', openedAgentPrEv);
      assert.deepEqual(
        [
          r.status,
          acts(r)[0].closedPr,
          acts(r)[0].statusSkippedReason,
          c.some((x) => x.url.endsWith('/graphql') && /addProjectV2ItemById|updateProjectV2ItemFieldValue/.test(String(x.body?.query ?? ''))),
        ],
        [200, true, expectedReason, false],
        mode,
      );
    }

    // Under kill-switch ON, agent-pr-opened-closed-issue-guard still passively closes orphan PR (no PR comment) and enforces Done
    const ksClosedCalls = [];
    globalThis.fetch = mkBridgeFetch(ksClosedCalls, {
      rest: (u) =>
        u.endsWith('/pulls/1798')
          ? Response.json({
              number: 1798,
              state: 'open',
              merged: false,
              user: W_USER,
              head: { ref: 'agent/issue-1663', sha, repo: { full_name: REPO } },
              base: { ref: 'main', repo: { full_name: REPO } },
            })
          : undefined,
      graphql: (q) => (q.includes('issue(number: $number)') ? gJson({ repository: { issue: mkBridgeNode({ number: 1663, state: 'CLOSED', status: 'In review' }) } }) : undefined),
    });
    const ksClosedRes = await sendKsOn('pull_request', openedAgentPrEv);
    assert.deepEqual(
      [ksClosedRes.status, acts(ksClosedRes)[0].closedPr, acts(ksClosedRes)[0].status, postedCmt(ksClosedCalls, 1798), ksClosedCalls.some((c) => c.method === 'PATCH' && c.url.endsWith('/pulls/1798'))],
      [200, true, 'Done', undefined, true],
    );

    // pull_request.closed (unmerged) for a CLOSED issue keeps it in Done (repairs In review -> Done; never Backlog or requeueMarker)
    const closedPrEv = mkPrEv('closed', 'agent/issue-1663', 'closed');
    const closedPrCalls = [];
    globalThis.fetch = mkBridgeFetch(closedPrCalls, {
      graphql: (q) =>
        q.includes('issue(number: $number)')
          ? gJson({ repository: { issue: mkBridgeNode({ number: 1663, state: 'CLOSED', status: 'In review' }) } })
          : emptySweepGql(q),
    });
    const closedPrRes = await sendWebhook('pull_request', closedPrEv);
    assert.deepEqual([acts(closedPrRes)[0].status, acts(closedPrRes)[0].reason, postedCmt(closedPrCalls, 1663)], ['Done', 'issue-closed', undefined]);

    // Racing set-status (agent-started-in-progress / agent-finished-in-review) never overwrites Done when GraphQL shows issue CLOSED
    for (const [label, body] of [
      ['started-race', `${BC.startedMarker} run`],
      ['finished-race', prM],
    ]) {
      const c = [];
      globalThis.fetch = mkBridgeFetch(c, {
        graphql: (q) => (q.includes('node(id: $id)') ? gJson({ node: mkBridgeNode({ number: 1663, state: 'CLOSED', status: 'Done' }) }) : undefined),
      });
      const r = await sendWebhook('issue_comment', mkCmtEv({ login: BC.workerBotLogin, type: 'Bot' }, body, { created_at: nowIso }));
      assert.deepEqual(
        [acts(r)[0].skipped, acts(r)[0].reason, c.some((x) => x.url.endsWith('/graphql') && String(x.body?.query ?? '').includes('updateProjectV2ItemFieldValue'))],
        [true, 'issue-closed', false],
        label,
      );
    }
  } finally {
    globalThis.fetch = origFetch;
  }
});

test('project-bridge Wave 27a: recover-ci-failure checks-pending settle retry & terminal-failure fallback, ?since= REST comments (>1,000 comments), and >2,100-comment GraphQL tail verification', async () => {
  const sendWebhook = mkSignedWebhook(mkTestEnv('wave27a-secret'));
  const nowMs = Date.now();
  const agoIso = (m) => new Date(nowMs - m * 60_000).toISOString();
  const sha = 'c'.repeat(40);
  const prM = `${BC.attemptPrOpenedPrefix} tier=primary --> PR`;
  const failM = `${BC.attemptFailedPrefix} tier=primary stage=judge --> fail`;
  const recheckMk = `${BC.autoMergeRecheckPrefix}pr=#1722 sha=${sha} -->`;
  const agentPr = {
    number: 1722,
    state: 'open',
    merged: false,
    draft: false,
    user: W_USER,
    auto_merge: null,
    head: { ref: 'agent/issue-1599', sha, repo: { full_name: REPO } },
    base: { ref: 'main', repo: { full_name: REPO } },
  };
  const okRun = (id, name, conclusion = 'success', status = 'completed') => ({
    id,
    name,
    status,
    conclusion,
    app: { slug: 'github-actions' },
  });
  const origFetch = globalThis.fetch;

  try {
    // 1. recover-ci-failure: transient checks-pending read-replica lag resolves on settle retry #1 (only 2 check-runs fetches)
    let settleReads = 0;
    const settleCalls = [];
    globalThis.fetch = mkBridgeFetch(settleCalls, {
      rest: (u) => {
        if (u.includes(`/commits/${sha}/pulls`)) return Response.json([agentPr]);
        if (u.includes('/check-suites/970/check-runs')) {
          settleReads++;
          if (settleReads === 1) {
            return Response.json({ check_runs: [okRun(1, 'Tier-1 E2E (smoke-dpr1)', 'failure'), okRun(2, 'Build Engine', null, 'in_progress')] });
          }
          return Response.json({ check_runs: [okRun(1, 'Tier-1 E2E (smoke-dpr1)', 'failure'), okRun(2, 'Build Engine', 'success')] });
        }
      },
      graphql: (q) =>
        q.includes('issue(number: $number)')
          ? gJson({ repository: { issue: mkBridgeNode({ number: 1599, status: 'In review', comments: [botCmt(agoIso(15), W_BOT, prM)] }) } })
          : undefined,
    });
    const settleRes = await sendWebhook('check_suite', {
      action: 'completed',
      repository: { full_name: REPO },
      check_suite: { id: 970, app: { slug: 'github-actions' }, conclusion: 'failure', head_branch: 'agent/issue-1599', head_sha: sha, pull_requests: [] },
    });
    assert.deepEqual(
      [settleRes.status, settleReads, postedCmt(settleCalls, 1599)?.body?.body],
      [200, 2, `${BC.ciFailurePrefix}sha=${sha} -->`],
    );

    // 2. recover-ci-failure: terminal failure suite (#1726/#1838 incident) with persistent lagging sibling check + completed blocking failure proceeds after 2 settle retries (does NOT skip as checks-pending)
    let lagReads = 0;
    const lagCalls = [];
    globalThis.fetch = mkBridgeFetch(lagCalls, {
      rest: (u) => {
        if (u.includes(`/commits/${sha}/pulls`)) return Response.json([agentPr]);
        if (u.includes('/check-suites/971/check-runs')) {
          lagReads++;
          return Response.json({
            check_runs: [
              okRun(1, 'Tier-1 E2E (smoke-dpr1)', 'failure'),
              okRun(2, 'Merge Gate (engine-build)', 'failure'),
              okRun(3, 'Auto-Merge Gate (engine-build)', 'skipped'),
              okRun(4, 'Build Engine', null, 'in_progress'),
            ],
          });
        }
      },
      graphql: (q) =>
        q.includes('issue(number: $number)')
          ? gJson({ repository: { issue: mkBridgeNode({ number: 1599, status: 'In review', comments: [botCmt(agoIso(15), W_BOT, prM)] }) } })
          : undefined,
    });
    const lagRes = await sendWebhook('check_suite', {
      action: 'completed',
      repository: { full_name: REPO },
      check_suite: { id: 971, app: { slug: 'github-actions' }, conclusion: 'failure', head_branch: 'agent/issue-1599', head_sha: sha, pull_requests: [] },
    });
    assert.deepEqual(
      [lagRes.status, lagReads, postedCmt(lagCalls, 1599)?.body?.body],
      [200, 3, `${BC.ciFailurePrefix}sha=${sha} -->`],
    );

    // 3. recover-ci-failure: terminal failure suite with ZERO completed blocking failures (all pending) STILL fails closed as checks-pending
    let allPendingReads = 0;
    const allPendingCalls = [];
    globalThis.fetch = mkBridgeFetch(allPendingCalls, {
      rest: (u) => {
        if (u.includes(`/commits/${sha}/pulls`)) return Response.json([agentPr]);
        if (u.includes('/check-suites/972/check-runs')) {
          allPendingReads++;
          return Response.json({
            check_runs: [okRun(1, 'Tier-1 E2E (smoke-dpr1)', null, 'in_progress'), okRun(2, 'Build Engine', null, 'queued')],
          });
        }
      },
    });
    const allPendingRes = await sendWebhook('check_suite', {
      action: 'completed',
      repository: { full_name: REPO },
      check_suite: { id: 972, app: { slug: 'github-actions' }, conclusion: 'failure', head_branch: 'agent/issue-1599', head_sha: sha, pull_requests: [] },
    });
    assert.deepEqual(
      [allPendingRes.status, allPendingReads, acts(allPendingRes)[0].skipped, acts(allPendingRes)[0].reason, postedCmt(allPendingCalls, 1599)],
      [200, 3, true, 'checks-pending', undefined],
    );

    // 4. sendback-if-in-review & recheck-agent-auto-merge use ?since= REST comment check on >1,000-comment issues (1 REST call, never truncating at MAX_REST_PAGES=10)
    const sb1000Calls = [];
    globalThis.fetch = mkBridgeFetch(sb1000Calls, {
      rest: (u) => {
        if (u.endsWith('/pulls/1722')) return Response.json(agentPr);
        if (u.includes('/issues/1599/comments?')) {
          assert.match(u, /[?&]since=/, 'sendback-if-in-review MUST pass ?since= to avoid 1,000-comment REST cliff');
          assert.match(u, /[?&]per_page=100/, 'sendback-if-in-review MUST request per_page=100');
          return Response.json([
            { created_at: agoIso(10), user: { type: 'Bot', login: BC.workerBotLogin }, body: `${BC.startedMarker} run` },
            { created_at: agoIso(5), user: { type: 'Bot', login: BC.workerBotLogin }, body: prM },
          ]);
        }
      },
      graphql: (q) =>
        q.includes('node(id: $id)')
          ? gJson({
              node: mkBridgeNode({
                number: 1599,
                status: 'In progress',
                comments: [
                  botCmt(agoIso(200), W_BOT, failM),
                  botCmt(agoIso(10), W_BOT, `${BC.startedMarker} stale-gql`),
                ],
                commentsHasPrev: true,
                commentsCursor: 'cur_2400',
              }),
            })
          : undefined,
    });
    const sb1000Res = await sendWebhook(
      'issue_comment',
      {
        ...mkCmtEv({ login: BC.reviewBotLogin, type: 'Bot' }, `${BC.llmReviewMarker} PR #1722 (${sha.slice(0, 12)}): fix`),
        issue: { number: 1599, node_id: 'I_1599', state: 'open' },
      },
    );
    const sbRestGets = sb1000Calls.filter((c) => c.method === 'GET' && c.url.includes('/issues/1599/comments?'));
    const sbGqlPages = sb1000Calls.filter((c) => c.url.endsWith('/graphql') && String(c.body?.query ?? '').includes('comments(last: 100, before: $before)'));
    assert.deepEqual(
      [sb1000Res.status, sbRestGets.length, sbGqlPages.length, postedCmt(sb1000Calls, 1599)?.body?.body],
      [200, 1, 0, BC.llmSendbackMarker],
    );

    const rc1000Calls = [];
    globalThis.fetch = mkBridgeFetch(rc1000Calls, {
      rest: (u) => {
        if (u.includes(`/commits/${sha}/check-runs`)) return Response.json({ check_runs: [okRun(1, CHECK_TIER0), okRun(2, 'CodeQL')] });
        if (u.includes(`/commits/${sha}/pulls`)) return Response.json([{ ...agentPr, auto_merge: undefined }]);
        if (u.endsWith('/pulls/1722')) return Response.json(agentPr);
        if (u.includes('/pulls/1722/files?')) return Response.json([{ filename: 'README.md' }]);
        if (u.includes('/pulls/1722/reviews')) return Response.json([{ user: { type: 'Bot', login: BC.reviewBotLogin }, state: 'APPROVED', commit_id: sha }]);
        if (u.includes('/issues/1599/comments?')) {
          assert.match(u, /[?&]since=/, 'recheck-agent-auto-merge MUST pass ?since= to avoid 1,000-comment REST cliff');
          return Response.json([]);
        }
      },
    });
    const rc1000Res = await sendWebhook('check_suite', {
      action: 'completed',
      repository: { full_name: REPO },
      check_suite: { id: 973, app: { slug: 'github-advanced-security' }, conclusion: 'success', head_branch: 'agent/issue-1599', head_sha: sha, pull_requests: [] },
    });
    const rcRestGets = rc1000Calls.filter((c) => c.method === 'GET' && c.url.includes('/issues/1599/comments?'));
    assert.deepEqual(
      [rc1000Res.status, rcRestGets.length, postedCmt(rc1000Calls, 1599)?.body?.body],
      [200, 1, recheckMk],
    );

    // 5. >2,100-comment GraphQL tail verification:
    // (a) inspectIssueComments unit invariants for tailVerified & pmDecomposedVerified
    const tailOk = inspectIssueComments(
      mkBridgeNode({
        number: 1599,
        comments: [botCmt(agoIso(200), W_BOT, failM), botCmt(agoIso(5), W_BOT, prM)],
        commentsHasPrev: true,
        commentsCursor: 'c_2400',
      }),
      nowMs,
    );
    assert.deepEqual([tailOk.verified, tailOk.tailVerified, tailOk.pmDecomposedVerified], [false, true, false]);

    const tailWithPmDecomposedOnly = inspectIssueComments(
      mkBridgeNode({
        number: 1599,
        comments: [botCmt(agoIso(200), W_BOT, '<!-- harness-v2:pm-decomposed prereq=#1700 --> split')],
        commentsHasPrev: true,
        commentsCursor: 'c_2400',
      }),
      nowMs,
    );
    assert.deepEqual(
      [tailWithPmDecomposedOnly.tailVerified, tailWithPmDecomposedOnly.pmDecomposedVerified, tailWithPmDecomposedOnly.hasPmDecomposed],
      [true, false, true],
      'pm-decomposed alone without a lifecycle boundary must not bypass lifecycle resolution',
    );

    const tailWithSendback = inspectIssueComments(
      mkBridgeNode({
        number: 1599,
        comments: [botCmt(agoIso(200), B_BOT, BC.sendbackMarker), botCmt(agoIso(180), W_BOT, failM)],
        commentsHasPrev: true,
        commentsCursor: 'c_2400',
      }),
      nowMs,
    );
    assert.deepEqual([tailWithSendback.verified, tailWithSendback.tailVerified, tailWithSendback.pmDecomposedVerified, tailWithSendback.hasPmDecomposed], [false, true, true, false]);

    const tailTooShort = inspectIssueComments(
      mkBridgeNode({
        number: 1599,
        comments: [botCmt(agoIso(30), W_BOT, prM)],
        commentsHasPrev: true,
        commentsCursor: 'c_2400',
      }),
      nowMs,
    );
    assert.deepEqual([tailTooShort.verified, tailTooShort.tailVerified, tailTooShort.pmDecomposedVerified], [false, false, false]);

    const tailWithNull = inspectIssueComments(
      mkBridgeNode({
        number: 1599,
        comments: [null, botCmt(agoIso(250), W_BOT, prM)],
        commentsHasPrev: true,
        commentsCursor: 'c_2400',
      }),
      nowMs,
    );
    assert.deepEqual([tailWithNull.verified, tailWithNull.tailVerified, tailWithNull.hasNullNode], [false, false, true]);

    // (b) 2,500-comment issue with burst tail on lease-only sendback-if-in-review (page 1 spans 30m < 130m, page 2 extends to 220m >= 130m, 23 older pages remain) -> walks ONLY 1 extra GraphQL page and recovers cleanly!
    let burstPagesFetched = 0;
    const burstCalls = [];
    globalThis.fetch = mkBridgeFetch(burstCalls, {
      rest: (u) => {
        if (u.endsWith('/pulls/1722')) return Response.json(agentPr);
      },
      graphql: (q, v) => {
        if (q.includes('node(id: $id)') && q.includes('comments(last: 100)')) {
          return gJson({
            node: mkBridgeNode({
              number: 1599,
              status: 'In review',
              comments: [botCmt(agoIso(30), W_BOT, `${BC.startedMarker} s`), botCmt(agoIso(5), W_BOT, prM)],
              commentsHasPrev: true,
              commentsCursor: 'c_2400',
            }),
          });
        }
        if (q.includes('comments(last: 100, before: $before)')) {
          burstPagesFetched++;
          assert.equal(v.before, 'c_2400');
          return gJson({
            node: {
              comments: {
                pageInfo: { hasPreviousPage: true, startCursor: 'c_2300' },
                nodes: [botCmt(agoIso(220), W_BOT, failM)],
              },
            },
          });
        }
      },
    });
    const burstRes = await sendWebhook('issue_comment', {
      ...mkCmtEv({ login: BC.reviewBotLogin, type: 'Bot' }, `${BC.llmReviewMarker} PR #1722 (${sha.slice(0, 12)}): fix`),
      issue: { number: 1599, node_id: 'I_1599', state: 'open' },
    });
    assert.deepEqual(
      [burstRes.status, burstPagesFetched, postedCmt(burstCalls, 1599)?.body?.body],
      [200, 1, BC.llmSendbackMarker],
    );

    // (c) Persistent dedupe regression (>100 comments): old ci-failure SHA marker beyond the 100-comment tail boundary MUST still be loaded and honored (no duplicate ci-failure dispatch)
    let oldCiPagesFetched = 0;
    const oldCiCalls = [];
    globalThis.fetch = mkBridgeFetch(oldCiCalls, {
      rest: (u) => {
        if (u.includes(`/commits/${sha}/pulls`)) return Response.json([agentPr]);
        if (u.includes('/check-suites/975/check-runs')) {
          return Response.json({ check_runs: [okRun(1, 'Tier-1 E2E (smoke-dpr1)', 'failure')] });
        }
      },
      graphql: (q, v) => {
        if (q.includes('issue(number: $number)')) {
          return gJson({
            repository: {
              issue: mkBridgeNode({
                number: 1599,
                status: 'In review',
                comments: [
                  { createdAt: agoIso(200), author: { __typename: 'User', login: 'pycabbage' }, body: 'discussion 1' },
                  botCmt(agoIso(5), W_BOT, prM),
                ],
                commentsHasPrev: true,
                commentsCursor: 'c_old_ci',
              }),
            },
          });
        }
        if (q.includes('comments(last: 100, before: $before)')) {
          oldCiPagesFetched++;
          assert.equal(v.before, 'c_old_ci');
          return gJson({
            node: {
              comments: {
                pageInfo: { hasPreviousPage: false, startCursor: null },
                nodes: [botCmt(agoIso(400), B_BOT, `${BC.ciFailurePrefix}sha=${sha} -->`)],
              },
            },
          });
        }
      },
    });
    const oldCiRes = await sendWebhook('check_suite', {
      action: 'completed',
      repository: { full_name: REPO },
      check_suite: { id: 975, app: { slug: 'github-actions' }, conclusion: 'failure', head_branch: 'agent/issue-1599', head_sha: sha, pull_requests: [] },
    });
    assert.deepEqual(
      [oldCiRes.status, oldCiPagesFetched, acts(oldCiRes)[0].skipped, acts(oldCiRes)[0].reason, postedCmt(oldCiCalls, 1599)],
      [200, 1, true, 'already-retried-sha', undefined],
    );

    // (d) Persistent kill-switch resume regression (>100 comments): old unhandled attempt:failed marker beyond the 100-comment tail boundary MUST still be loaded and retried (L-119)
    let oldResumePagesFetched = 0;
    const oldResumeCalls = [];
    const oldResumeNode = mkBridgeNode({
      number: 1599,
      status: 'In review',
      comments: [{ createdAt: agoIso(200), author: { __typename: 'User', login: 'pycabbage' }, body: 'recent note' }],
      commentsHasPrev: true,
      commentsCursor: 'c_old_resume',
    });
    globalThis.fetch = mkBridgeFetch(oldResumeCalls, {
      graphql: (q, v) => {
        if (q.includes('issues(states: OPEN')) return gJson({ repository: { issues: gPage([oldResumeNode]) } });
        if (q.includes('pullRequests(states: OPEN')) return gJson({ repository: { pullRequests: gPage([]) } });
        if (q.includes('nodes(ids: $ids)')) return gJson({ nodes: [oldResumeNode] });
        if (q.includes('comments(last: 100, before: $before)')) {
          oldResumePagesFetched++;
          assert.equal(v.before, 'c_old_resume');
          return gJson({
            node: {
              comments: {
                pageInfo: { hasPreviousPage: false, startCursor: null },
                nodes: [botCmt(agoIso(400), W_BOT, failM)],
              },
            },
          });
        }
      },
    });
    const oldResumeRes = await reconcileKillSwitchResume('ghs_resume_tok', nowMs);
    assert.deepEqual(
      [oldResumePagesFetched, oldResumeRes.triggered, postedCmt(oldResumeCalls, 1599)?.body?.body],
      [1, [1599], BC.retryMarker],
    );
  } finally {
    globalThis.fetch = origFetch;
  }
});

test('project-bridge Wave 28a: pull_request.dequeued same-SHA escalation breaks infinite MQ spin loop (including >1,000-comment issues)', async () => {
  assert.equal(MAX_MQ_RECHECK_PER_SHA, 1);
  const sendWebhook = mkSignedWebhook(mkTestEnv('wave28a-secret'));
  const nowMs = Date.now();
  const agoIso = (m) => new Date(nowMs - m * 60 * 1000).toISOString();
  const sha1 = '1'.repeat(40);
  const sha2 = '2'.repeat(40);
  const prM = `${BC.attemptPrOpenedPrefix} tier=primary --> PR`;
  const ciRecheckMk = (s) => `${BC.autoMergeRecheckPrefix}pr=#1839 sha=${s} -->`;
  const deqRecheckMk = (s) => `${BC.autoMergeRecheckPrefix}pr=#1839 sha=${s} source=dequeued -->`;
  const okRun = (id, name, conclusion = 'success', status = 'completed') => ({ id, name, status, conclusion });
  const greenRuns = [okRun(1, CHECK_TIER0), okRun(2, 'LLM Code Review'), okRun(3, 'CodeQL')];
  const approvedRev = (s) => [{ user: { type: 'Bot', login: BC.reviewBotLogin }, state: 'APPROVED', commit_id: s, submitted_at: agoIso(20) }];
  const mkPr = (s, extra = {}) => ({
    number: 1839,
    state: 'open',
    merged: false,
    draft: false,
    user: W_USER,
    mergeable: true,
    mergeable_state: 'clean',
    auto_merge: null,
    head: { ref: 'agent/issue-1838', sha: s, repo: { full_name: REPO } },
    base: { ref: 'main', repo: { full_name: REPO } },
    ...extra,
  });
  const mkDeqEv = (s, reason = 'CHECKS_FAILED') => ({
    action: 'dequeued',
    reason,
    repository: { full_name: REPO },
    pull_request: {
      number: 1839,
      state: 'open',
      merged: false,
      user: W_USER,
      head: { ref: 'agent/issue-1838', sha: s, repo: { full_name: REPO } },
      base: { ref: 'main', repo: { full_name: REPO } },
    },
  });
  const hasStatusMutation = (calls, optionId) =>
    calls.some(
      (c) =>
        c.url.endsWith('/graphql') &&
        String(c.body?.query ?? '').includes('updateProjectV2ItemFieldValue') &&
        c.body?.variables?.option === optionId,
    );
  const origFetch = globalThis.fetch;

  try {
    // Unit check: inspectIssueComments counts ONLY source=dequeued markers in dequeuedAutoMergeRecheckCount (ignoring non-dequeue CI/CodeQL/reconcile markers while updating latestAutoMergeRecheckMs for all) and resets on sendback
    const counted = inspectIssueComments(
      mkBridgeNode({
        number: 1838,
        comments: [
          botCmt(agoIso(50), B_BOT, ciRecheckMk(sha1)),
          botCmt(agoIso(40), B_BOT, deqRecheckMk(sha1)),
          botCmt(agoIso(20), B_BOT, deqRecheckMk(sha1)),
          botCmt(agoIso(15), B_BOT, ciRecheckMk(sha2)),
          botCmt(agoIso(10), B_BOT, deqRecheckMk(sha2)),
        ],
      }),
      nowMs,
    );
    assert.equal(counted.dequeuedAutoMergeRecheckCount.get(`1839:${sha1}`), 2);
    assert.equal(counted.dequeuedAutoMergeRecheckCount.get(`1839:${sha2}`), 1);
    assert.equal(counted.latestAutoMergeRecheckMs.has(`1839:${sha1}`), true);
    assert.equal(counted.latestDequeuedAutoMergeRecheckMs.has(`1839:${sha1}`), true);
    const nonDeqOnly = inspectIssueComments(
      mkBridgeNode({
        number: 1838,
        comments: [botCmt(agoIso(30), B_BOT, ciRecheckMk(sha1))],
      }),
      nowMs,
    );
    assert.equal(nonDeqOnly.dequeuedAutoMergeRecheckCount.get(`1839:${sha1}`), undefined);
    assert.equal(nonDeqOnly.latestDequeuedAutoMergeRecheckMs.get(`1839:${sha1}`), undefined);
    assert.equal(nonDeqOnly.latestAutoMergeRecheckMs.has(`1839:${sha1}`), true);
    const resetAfterSendback = inspectIssueComments(
      mkBridgeNode({
        number: 1838,
        comments: [botCmt(agoIso(40), B_BOT, deqRecheckMk(sha1)), botCmt(agoIso(10), B_BOT, BC.sendbackMarker)],
      }),
      nowMs,
    );
    assert.equal(resetAfterSendback.dequeuedAutoMergeRecheckCount.get(`1839:${sha1}`), undefined);
    assert.equal(resetAfterSendback.latestDequeuedAutoMergeRecheckMs.get(`1839:${sha1}`), undefined);

    // Test 1: 1st pull_request.dequeued (CHECKS_FAILED) on MERGEABLE + APPROVED + green PR checks -> posts source=dequeued auto-merge:recheck (no In progress, no merge-conflict)
    {
      const calls = [];
      globalThis.fetch = mkBridgeFetch(calls, {
        rest: (u) => {
          if (u.endsWith('/pulls/1839')) return Response.json(mkPr(sha1));
          if (u.includes('/pulls/1839/files?')) return Response.json([{ filename: 'README.md' }]);
          if (u.includes('/pulls/1839/reviews')) return Response.json(approvedRev(sha1));
          if (u.includes(`/commits/${sha1}/check-runs`)) return Response.json({ check_runs: greenRuns });
          if (u.endsWith(`/commits/${sha1}/status`)) return Response.json({ state: 'pending', total_count: 0 });
        },
        graphql: (q) =>
          q.includes('issue(number: $number)')
            ? gJson({ repository: { issue: mkBridgeNode({ number: 1838, status: 'In review', comments: [botCmt(agoIso(30), W_BOT, prM)] }) } })
            : undefined,
      });
      const res = await sendWebhook('pull_request', mkDeqEv(sha1));
      assert.equal(res.status, 200);
      assert.equal(postedCmt(calls, 1838)?.body?.body, deqRecheckMk(sha1));
      assert.equal(acts(res)[0].autoMergeRecheck, true);
      assert.equal(hasStatusMutation(calls, BC.statusOptions['In progress']), false);
    }

    // Test 1b (oc-pm blocking + non-blocking regressions): prior non-dequeue CI/CodeQL auto-merge:recheck (even <120s ago!) MUST NOT block or consume the 1st-dequeue fast re-arm; duplicate dequeued within 120s of source=dequeued dedupes via cooldown; 2nd dequeue after 120s escalates!
    for (const [step, extraCmts, expectBody, expectInProgress, expectSkipReason] of [
      ['ci-recheck-before-1st-dequeue-still-rearms', [botCmt(agoIso(33), B_BOT, ciRecheckMk(sha1))], deqRecheckMk(sha1), false, null],
      ['ci-recheck-within-120s-does-not-strand-1st-dequeue', [botCmt(agoIso(1), B_BOT, ciRecheckMk(sha1))], deqRecheckMk(sha1), false, null],
      ['duplicate-dequeued-within-120s-skips-via-cooldown', [botCmt(agoIso(33), B_BOT, ciRecheckMk(sha1)), botCmt(agoIso(1), B_BOT, deqRecheckMk(sha1))], undefined, false, 'auto-merge-recheck-cooldown'],
      ['ci-recheck-plus-1st-dequeued-escalates-on-2nd', [botCmt(agoIso(33), B_BOT, ciRecheckMk(sha1)), botCmt(agoIso(6), B_BOT, deqRecheckMk(sha1))], BC.mergeConflictMarker, true, null],
    ]) {
      const calls = [];
      globalThis.fetch = mkBridgeFetch(calls, {
        rest: (u) => {
          if (u.endsWith('/pulls/1839')) return Response.json(mkPr(sha1));
          if (u.includes('/pulls/1839/files?')) return Response.json([{ filename: 'README.md' }]);
          if (u.includes('/pulls/1839/reviews')) return Response.json(approvedRev(sha1));
          if (u.includes(`/commits/${sha1}/check-runs`)) return Response.json({ check_runs: greenRuns });
          if (u.endsWith(`/commits/${sha1}/status`)) return Response.json({ state: 'pending', total_count: 0 });
        },
        graphql: (q) =>
          q.includes('issue(number: $number)')
            ? gJson({
                repository: {
                  issue: mkBridgeNode({
                    number: 1838,
                    status: 'In review',
                    comments: [botCmt(agoIso(40), W_BOT, prM), ...extraCmts],
                  }),
                },
              })
            : undefined,
      });
      const res = await sendWebhook('pull_request', mkDeqEv(sha1));
      assert.equal(res.status, 200, step);
      assert.equal(postedCmt(calls, 1838)?.body?.body, expectBody, step);
      assert.equal(hasStatusMutation(calls, BC.statusOptions['In progress']), expectInProgress, step);
      if (expectSkipReason) {
        assert.deepEqual([acts(res)[0].skipped, acts(res)[0].reason], [true, expectSkipReason], step);
      }
    }

    // Test 2: 2nd pull_request.dequeued (CHECKS_FAILED) on exact same headSha (1 prior source=dequeued auto-merge:recheck) -> escalates to merge-conflict + In progress
    {
      const calls = [];
      globalThis.fetch = mkBridgeFetch(calls, {
        rest: (u) => {
          if (u.endsWith('/pulls/1839')) return Response.json(mkPr(sha1));
          if (u.includes('/pulls/1839/files?')) return Response.json([{ filename: 'README.md' }]);
          if (u.includes('/pulls/1839/reviews')) return Response.json(approvedRev(sha1));
          if (u.includes(`/commits/${sha1}/check-runs`)) return Response.json({ check_runs: greenRuns });
          if (u.endsWith(`/commits/${sha1}/status`)) return Response.json({ state: 'pending', total_count: 0 });
        },
        graphql: (q) =>
          q.includes('issue(number: $number)')
            ? gJson({
                repository: {
                  issue: mkBridgeNode({
                    number: 1838,
                    status: 'In review',
                    comments: [botCmt(agoIso(30), W_BOT, prM), botCmt(agoIso(6), B_BOT, deqRecheckMk(sha1))],
                  }),
                },
              })
            : undefined,
      });
      const res = await sendWebhook('pull_request', mkDeqEv(sha1));
      assert.equal(res.status, 200);
      assert.equal(postedCmt(calls, 1838)?.body?.body, BC.mergeConflictMarker);
      assert.deepEqual(
        [acts(res)[0].triggered, acts(res)[0].status, acts(res)[0].sha, acts(res)[0].mqSameShaEscalation],
        [true, 'In progress', sha1, true],
      );
      assert.equal(hasStatusMutation(calls, BC.statusOptions['In progress']), true);
    }

    // Test 3: After a NEW headSha (sha2) is pushed, 1st pull_request.dequeued on sha2 posts source=dequeued auto-merge:recheck cleanly even with sha1's prior recheck in comments; 2nd dequeue on sha2 escalates
    for (const [step, extraCmts, expectBody, expectInProgress] of [
      ['new-sha-1st-dequeue-rearms', [botCmt(agoIso(40), B_BOT, deqRecheckMk(sha1)), botCmt(agoIso(30), B_BOT, BC.mergeConflictMarker), botCmt(agoIso(15), W_BOT, prM)], deqRecheckMk(sha2), false],
      ['new-sha-2nd-dequeue-escalates', [botCmt(agoIso(40), B_BOT, deqRecheckMk(sha1)), botCmt(agoIso(30), B_BOT, BC.mergeConflictMarker), botCmt(agoIso(15), W_BOT, prM), botCmt(agoIso(5), B_BOT, deqRecheckMk(sha2))], BC.mergeConflictMarker, true],
    ]) {
      const calls = [];
      globalThis.fetch = mkBridgeFetch(calls, {
        rest: (u) => {
          if (u.endsWith('/pulls/1839')) return Response.json(mkPr(sha2));
          if (u.includes('/pulls/1839/files?')) return Response.json([{ filename: 'README.md' }]);
          if (u.includes('/pulls/1839/reviews')) return Response.json(approvedRev(sha2));
          if (u.includes(`/commits/${sha2}/check-runs`)) return Response.json({ check_runs: greenRuns });
          if (u.endsWith(`/commits/${sha2}/status`)) return Response.json({ state: 'pending', total_count: 0 });
        },
        graphql: (q) =>
          q.includes('issue(number: $number)')
            ? gJson({ repository: { issue: mkBridgeNode({ number: 1838, status: 'In review', comments: extraCmts }) } })
            : undefined,
      });
      const res = await sendWebhook('pull_request', mkDeqEv(sha2));
      assert.equal(res.status, 200, step);
      assert.equal(postedCmt(calls, 1838)?.body?.body, expectBody, step);
      assert.equal(hasStatusMutation(calls, BC.statusOptions['In progress']), expectInProgress, step);
    }

    // Test 4: >1,000-comment issues (zero 10-page REST cliff!)
    // (4a) Prior source=dequeued recheck for sha1 in GraphQL last:100 tail on >1,000-comment issue -> escalates immediately with 0 REST comment calls and 0 extra GraphQL pages
    {
      const calls = [];
      let extraGqlPages = 0;
      globalThis.fetch = mkBridgeFetch(calls, {
        rest: (u) => {
          if (u.endsWith('/pulls/1839')) return Response.json(mkPr(sha1));
          if (u.includes('/pulls/1839/files?')) return Response.json([{ filename: 'README.md' }]);
          if (u.includes('/pulls/1839/reviews')) return Response.json(approvedRev(sha1));
          if (u.includes(`/commits/${sha1}/check-runs`)) return Response.json({ check_runs: greenRuns });
          if (u.endsWith(`/commits/${sha1}/status`)) return Response.json({ state: 'pending', total_count: 0 });
          if (u.includes('/issues/1838/comments') && !u.endsWith('/comments')) throw new Error(`unexpected REST comment fetch: ${u}`);
        },
        graphql: (q) => {
          if (q.includes('issue(number: $number)')) {
            return gJson({
              repository: {
                issue: mkBridgeNode({
                  number: 1838,
                  status: 'In review',
                  comments: [botCmt(agoIso(200), W_BOT, prM), botCmt(agoIso(8), B_BOT, deqRecheckMk(sha1))],
                  commentsHasPrev: true,
                  commentsCursor: 'c_1400',
                }),
              },
            });
          }
          if (q.includes('comments(last: 100, before: $before)')) {
            extraGqlPages++;
          }
        },
      });
      const res = await sendWebhook('pull_request', mkDeqEv(sha1));
      assert.deepEqual([res.status, extraGqlPages, postedCmt(calls, 1838)?.body?.body, acts(res)[0].mqSameShaEscalation], [200, 0, BC.mergeConflictMarker, true]);
      assert.equal(calls.some((c) => c.method === 'GET' && c.url.includes('/issues/1838/comments')), false);
    }

    // (4b) >1,000-comment issue with burst (>100 comments in last 3h) pushing 5h-old same-SHA source=dequeued recheck outside GraphQL tail -> uses ?since= (24h window, no 10-page REST cliff) and escalates to merge-conflict
    {
      const calls = [];
      globalThis.fetch = mkBridgeFetch(calls, {
        rest: (u) => {
          if (u.endsWith('/pulls/1839')) return Response.json(mkPr(sha1));
          if (u.includes('/pulls/1839/files?')) return Response.json([{ filename: 'README.md' }]);
          if (u.includes('/pulls/1839/reviews')) return Response.json(approvedRev(sha1));
          if (u.includes(`/commits/${sha1}/check-runs`)) return Response.json({ check_runs: greenRuns });
          if (u.endsWith(`/commits/${sha1}/status`)) return Response.json({ state: 'pending', total_count: 0 });
          if (u.includes('/issues/1838/comments?since=')) {
            return Response.json([
              { id: 1395, created_at: agoIso(300), user: { login: BC.botLogin, type: 'Bot' }, body: deqRecheckMk(sha1) },
              { id: 1500, created_at: agoIso(10), user: { login: 'pycabbage', type: 'User' }, body: 'recent note' },
            ]);
          }
          if (u.includes('/issues/1838/comments?per_page=100')) {
            throw new Error('must NOT call un-scoped full REST comments pagination');
          }
        },
        graphql: (q) =>
          q.includes('issue(number: $number)')
            ? gJson({
                repository: {
                  issue: mkBridgeNode({
                    number: 1838,
                    status: 'In review',
                    comments: [
                      { createdAt: agoIso(180), author: { __typename: 'User', login: 'pycabbage' }, body: 'burst start' },
                      botCmt(agoIso(10), W_BOT, prM),
                    ],
                    commentsHasPrev: true,
                    commentsCursor: 'c_1400',
                  }),
                },
              })
            : undefined,
      });
      const res = await sendWebhook('pull_request', mkDeqEv(sha1));
      assert.deepEqual([res.status, postedCmt(calls, 1838)?.body?.body, acts(res)[0].mqSameShaEscalation], [200, BC.mergeConflictMarker, true]);
      const sinceGets = calls.filter((c) => c.method === 'GET' && c.url.includes('/issues/1838/comments?since='));
      assert.equal(sinceGets.length, 1);
    }

    // (4c) >1,000-comment issue on 1st dequeue where GraphQL tail already spans >=24h -> posts source=dequeued auto-merge:recheck with 0 REST comment calls
    {
      const calls = [];
      globalThis.fetch = mkBridgeFetch(calls, {
        rest: (u) => {
          if (u.endsWith('/pulls/1839')) return Response.json(mkPr(sha1));
          if (u.includes('/pulls/1839/files?')) return Response.json([{ filename: 'README.md' }]);
          if (u.includes('/pulls/1839/reviews')) return Response.json(approvedRev(sha1));
          if (u.includes(`/commits/${sha1}/check-runs`)) return Response.json({ check_runs: greenRuns });
          if (u.endsWith(`/commits/${sha1}/status`)) return Response.json({ state: 'pending', total_count: 0 });
        },
        graphql: (q) =>
          q.includes('issue(number: $number)')
            ? gJson({
                repository: {
                  issue: mkBridgeNode({
                    number: 1838,
                    status: 'In review',
                    comments: [
                      { createdAt: agoIso(30 * 60), author: { __typename: 'User', login: 'pycabbage' }, body: 'old tail boundary' },
                      botCmt(agoIso(15), W_BOT, prM),
                    ],
                    commentsHasPrev: true,
                    commentsCursor: 'c_1400',
                  }),
                },
              })
            : undefined,
      });
      const res = await sendWebhook('pull_request', mkDeqEv(sha1));
      assert.deepEqual([res.status, postedCmt(calls, 1838)?.body?.body, acts(res)[0].autoMergeRecheck], [200, deqRecheckMk(sha1), true]);
      assert.equal(calls.some((c) => c.method === 'GET' && c.url.includes('/issues/1838/comments')), false);
    }

    // (4d) >1,000-comment issue on 1st dequeue with short (<24h) GraphQL tail -> checks ?since= (returns []) and posts source=dequeued auto-merge:recheck cleanly
    {
      const calls = [];
      globalThis.fetch = mkBridgeFetch(calls, {
        rest: (u) => {
          if (u.endsWith('/pulls/1839')) return Response.json(mkPr(sha1));
          if (u.includes('/pulls/1839/files?')) return Response.json([{ filename: 'README.md' }]);
          if (u.includes('/pulls/1839/reviews')) return Response.json(approvedRev(sha1));
          if (u.includes(`/commits/${sha1}/check-runs`)) return Response.json({ check_runs: greenRuns });
          if (u.endsWith(`/commits/${sha1}/status`)) return Response.json({ state: 'pending', total_count: 0 });
          if (u.includes('/issues/1838/comments?since=')) return Response.json([]);
        },
        graphql: (q) =>
          q.includes('issue(number: $number)')
            ? gJson({
                repository: {
                  issue: mkBridgeNode({
                    number: 1838,
                    status: 'In review',
                    comments: [botCmt(agoIso(180), W_BOT, prM)],
                    commentsHasPrev: true,
                    commentsCursor: 'c_1400',
                  }),
                },
              })
            : undefined,
      });
      const res = await sendWebhook('pull_request', mkDeqEv(sha1));
      assert.deepEqual([res.status, postedCmt(calls, 1838)?.body?.body, acts(res)[0].autoMergeRecheck], [200, deqRecheckMk(sha1), true]);
      assert.equal(calls.filter((c) => c.method === 'GET' && c.url.includes('/issues/1838/comments?since=')).length, 1);
    }
  } finally {
    globalThis.fetch = origFetch;
  }
});

test('project-bridge Wave 31: HTTP 200 transient GraphQL & truncated JSON retries, existingItemId/same-delivery skip, and bounded event-driven waitUntil webhook retry', async () => {
  assert.deepEqual([...GH_RETRY_DELAYS_MS], [250, 750, 1500]);
  assert.deepEqual([...WEBHOOK_WAIT_UNTIL_RETRY_DELAYS_MS], [15_000, 30_000, 60_000]);
  await defaultBridgeSleep(1);

  const origFetch = globalThis.fetch;
  const origSleep = bridgeRuntime.sleep;
  const sleeps = [];
  let waitUntilGate = null;
  bridgeRuntime.sleep = async (ms) => {
    sleeps.push(ms);
    if (ms === WEBHOOK_WAIT_UNTIL_RETRY_DELAYS_MS[0] && waitUntilGate) {
      await waitUntilGate;
    }
  };
  const armWaitUntilGate = () => {
    let release;
    waitUntilGate = new Promise((resolve) => {
      release = resolve;
    });
    return () => {
      waitUntilGate = null;
      release();
    };
  };

  const mkCtx = () => {
    const pending = [];
    return {
      pending,
      ctx: {
        waitUntil: (p) => pending.push(p),
        passThroughOnException: () => {},
      },
    };
  };
  const sendWithCtx = async (env, event, payload, ctx) => {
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
      ctx,
    );
    return { status: res.status, json: await res.json() };
  };

  const nowIso = new Date().toISOString();
  const agoIso = (m) => new Date(Date.now() - m * 60_000).toISOString();
  const failM = `${BC.attemptFailedPrefix} tier=primary stage=judge --> fail`;
  const prM = `${BC.attemptPrOpenedPrefix} tier=primary --> PR`;
  const sha = 'd'.repeat(40);
  const mkNodeWithItemId = (opts = {}) => {
    const node = mkBridgeNode(opts);
    if (node.projectItems.nodes.length > 0) {
      node.projectItems.nodes[0].id = opts.itemId ?? `PVTI_I_${node.number}`;
    }
    return node;
  };

  try {
    const env = mkTestEnv('wave31-secret');

    // 1. ghGraphql retries HTTP 200 transient GraphQL errors ("Something went wrong...", partial data) and truncated JSON (SyntaxError) with [250, 750, 1500]ms delays
    {
      sleeps.length = 0;
      let gqlReadTries = 0;
      let gqlMutTries = 0;
      const calls = [];
      globalThis.fetch = mkBridgeFetch(calls, {
        graphql: (q) => {
          if (q.includes('node(id: $id)')) {
            gqlReadTries++;
            if (gqlReadTries === 1) {
              return Response.json({
                errors: [{ message: 'Something went wrong while executing your query on 2026-12-11T21:56:00Z. Please include `326B`.' }],
              });
            }
            if (gqlReadTries === 2) {
              return new Response('{"data":{"node":', { status: 200, headers: { 'content-type': 'application/json' } });
            }
            return gJson({
              node: mkNodeWithItemId({
                number: 1807,
                status: 'In review',
                comments: [botCmt(agoIso(10), W_BOT, `${BC.startedMarker} s`), botCmt(nowIso, W_BOT, failM)],
              }),
            });
          }
          if (q.includes('updateProjectV2ItemFieldValue')) {
            gqlMutTries++;
            if (gqlMutTries === 1) {
              return Response.json({
                data: { updateProjectV2ItemFieldValue: null },
                errors: [{ message: 'Internal server error; Please try again' }],
              });
            }
            return gJson({ updateProjectV2ItemFieldValue: { projectV2Item: { id: 'PVTI_I_1807' } } });
          }
          return undefined;
        },
      });
      const res = await sendWithCtx(
        env,
        'issue_comment',
        { ...mkCmtEv({ login: BC.workerBotLogin, type: 'Bot' }, failM, { created_at: nowIso }), issue: { number: 1807, node_id: 'I_1807', state: 'open' } },
        mkCtx().ctx,
      );
      assert.equal(res.status, 200);
      assert.equal(res.json.ok, true);
      assert.equal(gqlReadTries, 4, 'set-status retried twice (3 calls) + auto-retry-failed succeeded (1 call)');
      assert.equal(gqlMutTries, 3, 'set-status retried once (2 calls, never skipped on cross-delivery read) + auto-retry-failed (1 call)');
      assert.equal(postedCmt(calls, 1807)?.body?.body, BC.retryMarker);
      assert.equal(sleeps.length, 3);
      assert.ok(sleeps[0] >= 250 && sleeps[0] < 350, `1st retry delay should be ~250ms, got ${sleeps[0]}`);
      assert.ok(sleeps[1] >= 750 && sleeps[1] < 850, `2nd retry delay should be ~750ms, got ${sleeps[1]}`);
      assert.ok(sleeps[2] >= 250 && sleeps[2] < 350, `mutation 1st retry delay should be ~250ms, got ${sleeps[2]}`);
      assert.equal(
        calls.some((c) => c.url.endsWith('/graphql') && String(c.body?.query ?? '').includes('addProjectV2ItemById')),
        false,
        'existingItemId from fetchIssueDetails must eliminate redundant addProjectV2ItemById mutations',
      );
    }

    // 2. ghGraphql fails fast (1 attempt, 0 retries) on permanent GraphQL errors and mixed transient+permanent errors; permanent errors NEVER schedule waitUntil
    for (const [label, errorsPayload] of [
      ['permanent-not-found', { errors: [{ message: "Could not resolve to a node with the global id of 'I_999'." }] }],
      ['mixed-transient-and-permanent', { errors: [{ message: 'Internal server error' }, { message: "Field 'bogus' doesn't exist" }] }],
    ]) {
      sleeps.length = 0;
      let tries = 0;
      const { pending, ctx } = mkCtx();
      globalThis.fetch = mkBridgeFetch([], {
        graphql: (q) => {
          if (q.includes('node(id: $id)')) {
            tries++;
            return Response.json(errorsPayload);
          }
          return undefined;
        },
      });
      const res = await sendWithCtx(
        env,
        'issue_comment',
        mkCmtEv({ login: 'pycabbage', type: 'User' }, 'please fix', { user: { login: 'pycabbage', type: 'User' } }),
        ctx,
      );
      assert.deepEqual([res.status, res.json.ok, tries, sleeps.length, pending.length, res.json.retryScheduled], [500, false, 1, 0, 0, undefined], label);
    }

    // 3. ghRest retries truncated JSON (SyntaxError) on allowRetry=true (access_tokens & GET); postComment deduplicates truncated JSON POST via GET ?since=
    {
      sleeps.length = 0;
      let tokenTries = 0;
      let postTries = 0;
      let getVerifyTries = 0;
      globalThis.fetch = async (url, init) => {
        const u = String(url);
        const reqBody = init?.body ? JSON.parse(String(init.body)) : undefined;
        if (u.endsWith('/access_tokens')) {
          tokenTries++;
          if (tokenTries === 1) return new Response('{"token":', { status: 200 });
          return Response.json({ token: 'ghs_trunc_ok' });
        }
        if (u.endsWith('/graphql')) {
          const q = String(reqBody?.query ?? '');
          if (q.includes('node(id: $id)')) {
            return gJson({
              node: mkNodeWithItemId({
                number: 1807,
                status: 'In progress',
                comments: [botCmt(agoIso(10), W_BOT, `${BC.startedMarker} s`), botCmt(nowIso, W_BOT, failM)],
              }),
            });
          }
          if (q.includes('updateProjectV2ItemFieldValue')) {
            return gJson({ updateProjectV2ItemFieldValue: { projectV2Item: { id: 'PVTI_I_1807' } } });
          }
        }
        if (u.endsWith('/issues/1807/comments') && init?.method === 'POST') {
          postTries++;
          return new Response('{"id":7636', { status: 200 });
        }
        if (u.includes('/issues/1807/comments?since=')) {
          getVerifyTries++;
          if (getVerifyTries === 1) return new Response('[{"id":', { status: 200 });
          return Response.json([{ id: 7636131103, created_at: new Date().toISOString(), user: { type: 'Bot', login: BC.botLogin }, body: BC.retryMarker }]);
        }
        return Response.json({});
      };
      const res = await sendWithCtx(
        env,
        'issue_comment',
        { ...mkCmtEv({ login: BC.workerBotLogin, type: 'Bot' }, failM, { created_at: nowIso }), issue: { number: 1807, node_id: 'I_1807', state: 'open' } },
        mkCtx().ctx,
      );
      assert.deepEqual([res.status, res.json.ok, tokenTries, postTries, getVerifyTries, acts(res, 1)[0].triggered], [200, true, 2, 1, 2, true]);
    }

    // 4a. Cross-delivery read-replica lag safety: a fresh webhook reading stale "In review" from GraphQL MUST NOT skip updateProjectV2ItemFieldValue (only same-delivery writtenStatuses skips)
    {
      const calls = [];
      const writtenOptions = [];
      let addItems = 0;
      globalThis.fetch = mkBridgeFetch(calls, {
        graphql: (q, v) => {
          if (q.includes('node(id: $id)')) {
            return gJson({
              node: mkNodeWithItemId({
                number: 1829,
                status: 'In review',
                comments: [botCmt(agoIso(10), W_BOT, `${BC.startedMarker} s`), botCmt(nowIso, W_BOT, prM)],
              }),
            });
          }
          if (q.includes('addProjectV2ItemById')) {
            addItems++;
            return gJson({ addProjectV2ItemById: { item: { id: 'PVTI_I_1829' } } });
          }
          if (q.includes('updateProjectV2ItemFieldValue')) {
            writtenOptions.push(v.option);
            return gJson({ updateProjectV2ItemFieldValue: { projectV2Item: { id: v.item } } });
          }
          return undefined;
        },
      });
      const res = await sendWithCtx(
        env,
        'issue_comment',
        { ...mkCmtEv({ login: BC.workerBotLogin, type: 'Bot' }, prM, { created_at: nowIso }), issue: { number: 1829, node_id: 'I_1829', state: 'open' } },
        mkCtx().ctx,
      );
      assert.equal(res.status, 200);
      assert.equal(addItems, 0, 'existingItemId still skips redundant addProjectV2ItemById');
      assert.deepEqual(writtenOptions, [BC.statusOptions['In review']], 'cross-delivery stale GraphQL read MUST still write updateProjectV2ItemFieldValue unconditionally');
    }

    // 4b. Same-delivery authoritative skip & rollback: when THIS delivery already wrote "In progress" and postComment fails with 422, rollback In progress -> In progress skips redundant mutation; and Rule 1 -> Rule 2 still writes both statuses despite stale replica
    {
      const calls = [];
      const writtenOptions = [];
      globalThis.fetch = mkBridgeFetch(calls, {
        rest: (u, b) => (u.endsWith('/issues/1597/comments') && b !== undefined ? new Response('unprocessable', { status: 422 }) : undefined),
        graphql: (q, v) => {
          if (q.includes('node(id: $id)')) {
            return gJson({ node: mkNodeWithItemId({ status: 'In progress' }) });
          }
          if (q.includes('updateProjectV2ItemFieldValue')) {
            writtenOptions.push(v.option);
            return gJson({ updateProjectV2ItemFieldValue: { projectV2Item: { id: v.item } } });
          }
          return undefined;
        },
      });
      const res = await sendWithCtx(
        env,
        'issue_comment',
        mkCmtEv({ login: 'pycabbage', type: 'User' }, 'please fix', { user: { login: 'pycabbage', type: 'User' } }),
        mkCtx().ctx,
      );
      assert.equal(res.status, 500);
      assert.deepEqual(
        writtenOptions,
        [BC.statusOptions['In progress']],
        'same-delivery rollback In progress -> In progress skips redundant second updateProjectV2ItemFieldValue',
      );
      assert.equal(calls.some((c) => c.url.endsWith('/graphql') && String(c.body?.query ?? '').includes('addProjectV2ItemById')), false);
    }
    {
      const calls = [];
      const writtenOptions = [];
      globalThis.fetch = mkBridgeFetch(calls, {
        graphql: (q, v) => {
          if (q.includes('node(id: $id)')) {
            return gJson({
              node: mkNodeWithItemId({
                number: 1829,
                status: 'In progress',
                comments: [botCmt(agoIso(10), W_BOT, `${BC.startedMarker} s`), botCmt(nowIso, W_BOT, failM)],
              }),
            });
          }
          if (q.includes('updateProjectV2ItemFieldValue')) {
            writtenOptions.push(v.option);
            return gJson({ updateProjectV2ItemFieldValue: { projectV2Item: { id: v.item } } });
          }
          return undefined;
        },
      });
      const res = await sendWithCtx(
        env,
        'issue_comment',
        { ...mkCmtEv({ login: BC.workerBotLogin, type: 'Bot' }, failM, { created_at: nowIso }), issue: { number: 1829, node_id: 'I_1829', state: 'open' } },
        mkCtx().ctx,
      );
      assert.equal(res.status, 200);
      assert.deepEqual(writtenOptions, [BC.statusOptions['In review'], BC.statusOptions['In progress']]);
      assert.equal(calls.some((c) => c.url.endsWith('/graphql') && String(c.body?.query ?? '').includes('addProjectV2ItemById')), false);
      assert.equal(postedCmt(calls, 1829)?.body?.body, BC.retryMarker);
    }

    // 4c. Exact #1807/#1829 transient outage on updateProjectV2ItemFieldValue: existingItemId eliminates addProjectV2ItemById, sync retries use [250, 750, 1500]ms, and waitUntil recovers auto-retry-failed at +15s
    {
      sleeps.length = 0;
      const calls = [];
      let outageActive = true;
      let statusUpdates = 0;
      let addItems = 0;
      globalThis.fetch = mkBridgeFetch(calls, {
        rest: (u, b) => (u.includes('/comments?since=') && b === undefined ? Response.json([]) : undefined),
        graphql: (q, v) => {
          if (q.includes('node(id: $id)')) {
            return gJson({
              node: mkNodeWithItemId({
                number: 1829,
                status: 'In progress',
                comments: [botCmt(agoIso(10), W_BOT, `${BC.startedMarker} s`), botCmt(nowIso, W_BOT, failM)],
              }),
            });
          }
          if (q.includes('addProjectV2ItemById')) {
            addItems++;
            return Response.json({ errors: [{ message: 'Something went wrong while executing your query' }] });
          }
          if (q.includes('updateProjectV2ItemFieldValue')) {
            statusUpdates++;
            if (outageActive) {
              return Response.json({ errors: [{ message: 'Something went wrong while executing your query' }] });
            }
            return gJson({ updateProjectV2ItemFieldValue: { projectV2Item: { id: v.item } } });
          }
          return undefined;
        },
      });
      const { pending, ctx } = mkCtx();
      const releaseRetry = armWaitUntilGate();
      const res = await sendWithCtx(
        env,
        'issue_comment',
        { ...mkCmtEv({ login: BC.workerBotLogin, type: 'Bot' }, failM, { created_at: nowIso }), issue: { number: 1829, node_id: 'I_1829', state: 'open' } },
        ctx,
      );
      assert.equal(addItems, 0, 'existingItemId must avoid addProjectV2ItemById on both set-status and auto-retry-failed');
      assert.equal(statusUpdates, 8, 'set-status (4x) + auto-retry-failed (4x) both attempted updateProjectV2ItemFieldValue unconditionally');
      assert.deepEqual([res.status, res.json.ok, res.json.retryScheduled, pending.length], [500, false, true, 1]);
      outageActive = false;
      releaseRetry();
      await Promise.all(pending);
      assert.equal(postedCmt(calls, 1829)?.body?.body, BC.retryMarker, 'waitUntil recovered auto-retry-failed cleanly after outage');
    }

    // 5. ExistingItemId + no-op skip across flush-pending-llm-sendback & recover-ci-failure
    {
      const calls = [];
      globalThis.fetch = mkBridgeFetch(calls, {
        rest: (u) => {
          if (u.includes(`/commits/${sha}/pulls`)) {
            return Response.json([
              {
                number: 1868,
                state: 'open',
                merged: false,
                draft: false,
                user: W_USER,
                head: { ref: 'agent/issue-1807', sha, repo: { full_name: REPO } },
                base: { ref: 'main', repo: { full_name: REPO } },
              },
            ]);
          }
          if (u.includes('/check-suites/991/check-runs')) {
            return Response.json({ check_runs: [{ id: 1, name: 'Tier-0 Fast Gate', status: 'completed', conclusion: 'failure', app: { slug: 'github-actions' } }] });
          }
        },
        graphql: (q) =>
          q.includes('issue(number: $number)')
            ? gJson({
                repository: {
                  issue: mkNodeWithItemId({ number: 1807, status: 'In review', comments: [botCmt(agoIso(15), W_BOT, prM)] }),
                },
              })
            : undefined,
      });
      const ciRes = await sendWithCtx(
        env,
        'check_suite',
        {
          action: 'completed',
          repository: { full_name: REPO },
          check_suite: { id: 991, app: { slug: 'github-actions' }, conclusion: 'failure', head_branch: 'agent/issue-1807', head_sha: sha, pull_requests: [] },
        },
        mkCtx().ctx,
      );
      assert.equal(ciRes.status, 200);
      assert.equal(postedCmt(calls, 1807)?.body?.body, `${BC.ciFailurePrefix}sha=${sha} -->`);
      assert.equal(calls.some((c) => c.url.endsWith('/graphql') && String(c.body?.query ?? '').includes('addProjectV2ItemById')), false);
      assert.equal(calls.filter((c) => c.url.endsWith('/graphql') && String(c.body?.query ?? '').includes('updateProjectV2ItemFieldValue')).length, 1);
    }

    // 6. Bounded single waitUntil retry on transient non-passive webhook failure (#1807/#1829 recovery at +15s, re-runs ONLY failed non-passive action)
    {
      sleeps.length = 0;
      const calls = [];
      let outageActive = true;
      globalThis.fetch = mkBridgeFetch(calls, {
        rest: (u, b) => (u.includes('/comments?since=') && b === undefined ? Response.json([]) : undefined),
        graphql: (q) => {
          if (q.includes('node(id: $id)')) {
            return gJson({
              node: mkNodeWithItemId({
                number: 1807,
                status: 'In review',
                comments: [botCmt(agoIso(10), W_BOT, `${BC.startedMarker} s`), botCmt(nowIso, W_BOT, failM)],
              }),
            });
          }
          if (q.includes('updateProjectV2ItemFieldValue')) {
            if (outageActive) {
              return Response.json({ errors: [{ message: 'Something went wrong while executing your query on 2026-12-11T21:56:02Z.' }] });
            }
            return gJson({ updateProjectV2ItemFieldValue: { projectV2Item: { id: 'PVTI_I_1807' } } });
          }
          return undefined;
        },
      });
      const { pending, ctx } = mkCtx();
      const releaseRetry = armWaitUntilGate();
      const initialRes = await sendWithCtx(
        env,
        'issue_comment',
        { ...mkCmtEv({ login: BC.workerBotLogin, type: 'Bot' }, failM, { created_at: nowIso }), issue: { number: 1807, node_id: 'I_1807', state: 'open' } },
        ctx,
      );
      assert.deepEqual([initialRes.status, initialRes.json.ok, initialRes.json.retryScheduled, pending.length], [500, false, true, 1]);
      assert.equal(postedCmt(calls, 1807), undefined, 'initial attempt failed before posting retry comment');

      outageActive = false;
      releaseRetry();
      await Promise.all(pending);
      assert.equal(pending.length, 1, 'waitUntil must schedule strictly ONE bounded retry');
      assert.ok(sleeps.includes(WEBHOOK_WAIT_UNTIL_RETRY_DELAYS_MS[0]), 'waitUntil retry must sleep 15s');
      assert.equal(postedCmt(calls, 1807)?.body?.body, BC.retryMarker, 'waitUntil retry recovered and posted retry comment');
    }

    // 7. Bounded waitUntil retry NEVER loops when outage persists past +15s
    {
      sleeps.length = 0;
      const { pending, ctx } = mkCtx();
      globalThis.fetch = mkBridgeFetch([], {
        graphql: (q) => {
          if (q.includes('node(id: $id)')) {
            return gJson({
              node: mkNodeWithItemId({
                number: 1807,
                status: 'In review',
                comments: [botCmt(agoIso(10), W_BOT, `${BC.startedMarker} s`), botCmt(nowIso, W_BOT, failM)],
              }),
            });
          }
          if (q.includes('updateProjectV2ItemFieldValue')) {
            return new Response('still down', { status: 503 });
          }
          return undefined;
        },
      });
      const res = await sendWithCtx(
        env,
        'issue_comment',
        { ...mkCmtEv({ login: BC.workerBotLogin, type: 'Bot' }, failM, { created_at: nowIso }), issue: { number: 1807, node_id: 'I_1807', state: 'open' } },
        ctx,
      );
      assert.equal(pending.length, 1);
      await Promise.all(pending);
      assert.equal(pending.length, 1, 'persistent failure inside waitUntil must NOT schedule a 2nd waitUntil');
      assert.equal(res.status, 500);
    }

    // 8. Permanent 4xx (HTTP 422 on postComment or HTTP 401 on mintInstallationToken) NEVER schedules waitUntil; transient 503 on mintInstallationToken DOES schedule ONE waitUntil retry
    {
      const { pending: p422, ctx: ctx422 } = mkCtx();
      globalThis.fetch = mkBridgeFetch([], {
        rest: (u, b) => (u.endsWith('/issues/1597/comments') && b !== undefined ? new Response('unprocessable', { status: 422 }) : undefined),
        graphql: (q) => (q.includes('node(id: $id)') ? gJson({ node: mkNodeWithItemId({ status: 'In review' }) }) : undefined),
      });
      const r422 = await sendWithCtx(
        env,
        'issue_comment',
        mkCmtEv({ login: 'pycabbage', type: 'User' }, 'please fix', { user: { login: 'pycabbage', type: 'User' } }),
        ctx422,
      );
      assert.deepEqual([r422.status, r422.json.retryScheduled, p422.length], [500, undefined, 0], 'permanent 422 must NEVER schedule waitUntil');

      const { pending: p401, ctx: ctx401 } = mkCtx();
      globalThis.fetch = async (url) => (String(url).endsWith('/access_tokens') ? new Response('bad jwt', { status: 401 }) : Response.json({}));
      const r401 = await sendWithCtx(
        env,
        'issue_comment',
        mkCmtEv({ login: 'pycabbage', type: 'User' }, 'please fix', { user: { login: 'pycabbage', type: 'User' } }),
        ctx401,
      );
      assert.deepEqual([r401.status, r401.json.retryScheduled, p401.length], [500, undefined, 0], 'permanent 401 on token mint must NEVER schedule waitUntil');

      let mintDown = true;
      const mintRetryCalls = [];
      const { pending: p503, ctx: ctx503 } = mkCtx();
      const releaseMintRetry = armWaitUntilGate();
      globalThis.fetch = mkBridgeFetch(mintRetryCalls, {
        rest: (u) => (u.endsWith('/access_tokens') && mintDown ? new Response('unavailable', { status: 503 }) : undefined),
        graphql: (q) => (q.includes('node(id: $id)') ? gJson({ node: mkNodeWithItemId({ status: 'In review' }) }) : undefined),
      });
      const r503 = await sendWithCtx(
        env,
        'issue_comment',
        mkCmtEv({ login: 'pycabbage', type: 'User' }, 'please fix', { user: { login: 'pycabbage', type: 'User' } }),
        ctx503,
      );
      assert.deepEqual([r503.status, r503.json.retryScheduled, p503.length], [500, true, 1]);
      mintDown = false;
      releaseMintRetry();
      await Promise.all(p503);
      assert.equal(postedCmt(mintRetryCalls, 1597)?.body?.body, BC.sendbackMarker, 'transient mint 503 recovered inside waitUntil');
    }

    // 9. Kill-switch flipped ON before waitUntil retry fires aborts retry cleanly and marks BRIDGE_STATE_KV resumePending
    {
      let ks = 'off';
      const kvStore = new Map();
      const ksEnv = {
        ...mkTestEnv('wave31-ks-secret', async () => ks),
        BRIDGE_STATE_KV: {
          get: async (k) => kvStore.get(k) ?? null,
          put: async (k, v) => {
            kvStore.set(k, v);
          },
        },
      };
      const calls = [];
      globalThis.fetch = mkBridgeFetch(calls, {
        rest: (u, b) => (u.endsWith('/issues/1597/comments') && b !== undefined ? new Response('boom', { status: 503 }) : undefined),
        graphql: (q) => (q.includes('node(id: $id)') ? gJson({ node: mkNodeWithItemId({ status: 'In review' }) }) : undefined),
      });
      const { pending, ctx } = mkCtx();
      const releaseKsRetry = armWaitUntilGate();
      const r = await sendWithCtx(
        ksEnv,
        'issue_comment',
        mkCmtEv({ login: 'pycabbage', type: 'User' }, 'please fix', { user: { login: 'pycabbage', type: 'User' } }),
        ctx,
      );
      assert.equal(pending.length, 1);
      assert.equal(r.status, 500);
      const callsBefore = calls.length;
      ks = 'on';
      releaseKsRetry();
      await Promise.all(pending);
      assert.equal(calls.length, callsBefore, 'kill-switch ON must prevent any GitHub API calls during waitUntil retry');
      const resumeRaw = kvStore.get(BC.killSwitchResumeStateKey);
      assert.ok(resumeRaw && JSON.parse(resumeRaw).resumePending === true, 'kill-switch ON during waitUntil must mark resumePending=true');
    }

    // 10. H-03: Passive-only webhook transient failure DOES schedule bounded waitUntil retry and returns HTTP 500
    {
      sleeps.length = 0;
      const calls = [];
      let outage = true;
      const { pending, ctx } = mkCtx();
      const releasePassiveRetry = armWaitUntilGate();
      globalThis.fetch = mkBridgeFetch(calls, {
        graphql: (q, v) => {
          if (q.includes('node(id: $id)')) {
            if (outage) return new Response('boom', { status: 503 });
            return gJson({
              node: mkNodeWithItemId({
                number: 1597,
                status: 'Ready',
                comments: [botCmt(nowIso, W_BOT, `${BC.startedMarker} started`)],
              }),
            });
          }
          if (q.includes('updateProjectV2ItemFieldValue')) {
            return gJson({ updateProjectV2ItemFieldValue: { projectV2Item: { id: v.item } } });
          }
          return undefined;
        },
      });
      const r = await sendWithCtx(
        env,
        'issue_comment',
        mkCmtEv({ login: BC.workerBotLogin, type: 'Bot' }, `${BC.startedMarker} started`, { created_at: nowIso }),
        ctx,
      );
      assert.deepEqual([r.status, r.json.ok, r.json.retryScheduled, pending.length], [500, false, true, 1]);
      outage = false;
      releasePassiveRetry();
      await Promise.all(pending);
      assert.equal(
        calls.some(
          (c) =>
            c.url.endsWith('/graphql') &&
            String(c.body?.query ?? '').includes('updateProjectV2ItemFieldValue') &&
            c.body?.variables?.option === BC.statusOptions['In progress'],
        ),
        true,
        'H-03: passive set-status must recover inside waitUntil',
      );
    }

    // 11. isTransientGitHubError matches concrete network/transport errors only, rejecting programming TypeErrors and broad deterministic non-network Errors
    {
      assert.equal(isTransientGitHubError(new TypeError("Cannot read properties of undefined (reading 'foo')")), false);
      assert.equal(isTransientGitHubError(new TypeError('x is not a function')), false);
      assert.equal(isTransientGitHubError(new Error('timeout config invalid')), false);
      assert.equal(isTransientGitHubError(new Error('abort controller missing')), false);
      assert.equal(isTransientGitHubError(new Error('invalid tls certificate path')), false);
      assert.equal(isTransientGitHubError(new Error('dns label syntax error')), false);
      assert.equal(isTransientGitHubError(new TypeError('fetch failed')), true);
      assert.equal(isTransientGitHubError(new TypeError('Failed to fetch')), true);
      assert.equal(isTransientGitHubError(new TypeError('NetworkError when attempting to fetch resource')), true);
      assert.equal(isTransientGitHubError(new Error('Network connection lost.')), true);
      assert.equal(isTransientGitHubError(new TypeError('network connection reset')), true);
      assert.equal(isTransientGitHubError(new TypeError('TLS handshake failed')), true);
      assert.equal(isTransientGitHubError(new Error('DNS lookup failed')), true);
      assert.equal(isTransientGitHubError(new Error('getaddrinfo EAI_AGAIN api.github.com')), true);
      assert.equal(isTransientGitHubError(new SyntaxError('Unexpected end of JSON input')), true);
      assert.equal(isTransientGitHubError(new SyntaxError('Unterminated string in JSON at position 12')), true);
      assert.equal(
        isTransientGitHubError(new SyntaxError("Expected ',' or '}' after property value in JSON at position 10")),
        true,
      );
      assert.equal(isTransientGitHubError(new SyntaxError("Unexpected token 'x'")), false);
      assert.equal(isTransientGitHubError(new SyntaxError('Unexpected identifier')), false);
      assert.equal(isTransientGitHubError(new SyntaxError('Invalid regular expression: /[/')), false);

      sleeps.length = 0;
      let tries = 0;
      const { pending, ctx } = mkCtx();
      globalThis.fetch = async (url) => {
        if (String(url).endsWith('/access_tokens')) return Response.json({ token: 'ghs_tok' });
        tries++;
        throw new TypeError("Cannot read properties of undefined (reading 'foo')");
      };
      const r = await sendWithCtx(
        env,
        'issue_comment',
        mkCmtEv({ login: 'pycabbage', type: 'User' }, 'please fix', { user: { login: 'pycabbage', type: 'User' } }),
        ctx,
      );
      assert.deepEqual([r.status, r.json.ok, r.json.retryScheduled, tries, sleeps.length, pending.length], [500, false, undefined, 1, 0, 0]);
    }

    // 12. unblock-ready partial transient failure + waitUntil retry deduplicates already-triggered downstream issues via recentlyTriggered (exact 1 comment on downstream A, recovery on downstream B)
    {
      sleeps.length = 0;
      let failB = true;
      let statusA = 'Backlog';
      let statusB = 'Backlog';
      const postedA = [];
      const postedB = [];
      const fetchedIdsPass = [];
      globalThis.fetch = async (url, init) => {
        const u = String(url);
        const reqBody = init?.body ? JSON.parse(String(init.body)) : undefined;
        if (u.endsWith('/access_tokens')) return Response.json({ token: 'ghs_unblock_retry_tok' });
        if (u.includes('/dependencies/blocking')) {
          return Response.json([
            { number: 1605, node_id: 'I_1605', state: 'open' },
            { number: 1615, node_id: 'I_1615', state: 'open' },
          ]);
        }
        if (u.endsWith('/issues/1605/comments') && init?.method === 'POST') {
          postedA.push(reqBody?.body);
          return Response.json({ id: 7701 });
        }
        if (u.endsWith('/issues/1615/comments') && init?.method === 'POST') {
          if (failB) return new Response('service unavailable', { status: 503 });
          postedB.push(reqBody?.body);
          return Response.json({ id: 7702 });
        }
        if (u.includes('/issues/1615/comments?since=')) {
          return Response.json([]);
        }
        if (u.includes('/pulls?state=open')) {
          return Response.json([]);
        }
        if (u.endsWith('/issues/1596')) {
          return Response.json({ number: 1596, state: 'closed' });
        }
        if (u.endsWith('/graphql')) {
          const q = String(reqBody?.query ?? '');
          if (q.includes('issues(states: OPEN')) return gJson({ repository: { issues: gPage([]) } });
          if (q.includes('pullRequests(states: OPEN')) return gJson({ repository: { pullRequests: gPage([]) } });
          if (q.includes('node(id: $id)')) {
            const id = reqBody?.variables?.id;
            fetchedIdsPass.push(id);
            if (id === 'I_1605') {
              return gJson({
                node: mkNodeWithItemId({ number: 1605, status: statusA, blockedBy: [{ state: 'CLOSED' }] }),
              });
            }
            if (id === 'I_1615') {
              return gJson({
                node: mkNodeWithItemId({ number: 1615, status: statusB, blockedBy: [{ state: 'CLOSED' }] }),
              });
            }
            return gJson({ node: null });
          }
          if (q.includes('addProjectV2ItemById')) {
            return gJson({ addProjectV2ItemById: { item: { id: `PVTI_${reqBody.variables.content}` } } });
          }
          if (q.includes('updateProjectV2ItemFieldValue')) {
            const item = reqBody?.variables?.item;
            const opt = reqBody?.variables?.option;
            const name = opt === BC.statusOptions.Ready ? 'Ready' : opt === BC.statusOptions.Backlog ? 'Backlog' : 'Done';
            if (item === 'PVTI_I_1605') statusA = name;
            if (item === 'PVTI_I_1615') statusB = name;
            return gJson({ updateProjectV2ItemFieldValue: { projectV2Item: { id: item } } });
          }
        }
        return Response.json({});
      };
      const { pending, ctx } = mkCtx();
      const releaseUnblockRetry = armWaitUntilGate();
      const initRes = await sendWithCtx(
        env,
        'issues',
        {
          action: 'closed',
          repository: { full_name: REPO },
          issue: { number: 1596, node_id: 'I_1596', state: 'closed' },
        },
        ctx,
      );
      assert.deepEqual([initRes.status, initRes.json.ok, initRes.json.retryScheduled, pending.length], [500, false, true, 1]);
      assert.deepEqual(postedA, [BC.runMarker], 'downstream A (#1605) succeeded on pass 1');
      assert.deepEqual(postedB, [], 'downstream B (#1615) failed transiently on pass 1');
      assert.equal(statusA, 'Ready', 'downstream A (#1605) is now Ready (which unblock-ready normally accepts without recentlyTriggered dedupe)');
      assert.equal(statusB, 'Backlog', 'downstream B (#1615) rolled back to Backlog on pass 1');

      fetchedIdsPass.length = 0;
      failB = false;
      releaseUnblockRetry();
      await Promise.all(pending);
      assert.equal(pending.length, 1, 'waitUntil must remain strictly ONE bounded retry');
      assert.deepEqual(fetchedIdsPass, ['I_1615'], 'waitUntil rerun must skip already-triggered #1605 and inspect only #1615');
      assert.deepEqual(postedA, [BC.runMarker], 'downstream A (#1605) must receive EXACTLY ONE comment across pass 1 + waitUntil retry');
      assert.deepEqual(postedB, [BC.runMarker], 'downstream B (#1615) recovered and received EXACTLY ONE comment on waitUntil retry');
      assert.equal(statusB, 'Ready', 'downstream B (#1615) promoted to Ready on waitUntil retry');
    }

    // 13. postComment pre-POST dedupe GET on waitUntil retry:
    //     (a) Pass 1 POST lands (truncated JSON) + all 4 sync GET dedupes fail -> Pass 2 pre-POST GET finds landed comment -> EXACT 1 POST total (0 duplicates)
    //     (b) Pass 1 POST returns 503 without landing + all 4 sync GET dedupes fail -> Pass 2 pre-POST GET returns missing -> Pass 2 POST lands cleanly (exact 1 comment)
    //     (c) Pass 1 POST lands + Pass 2 pre-POST GET STILL fails 4x (unverified) -> fails closed with ZERO 2nd POST
    for (const mode of ['landed-then-found', 'failed-503-then-missing', 'landed-still-unverified']) {
      sleeps.length = 0;
      let getFails = true;
      let postCalls = 0;
      let getCalls = 0;
      let statusC = 'Backlog';
      const landed = [];
      const capturedSince = [];
      const deliveryBeforeMs = Date.now();
      globalThis.fetch = async (url, init) => {
        const u = String(url);
        const reqBody = init?.body ? JSON.parse(String(init.body)) : undefined;
        if (u.endsWith('/access_tokens')) return Response.json({ token: 'ghs_dedupe_wu_tok' });
        if (u.endsWith('/issues/1596')) return Response.json({ number: 1596, state: 'closed' });
        if (u.includes('/dependencies/blocking')) {
          return Response.json([{ number: 1605, node_id: 'I_1605', state: 'open' }]);
        }
        if (u.endsWith('/issues/1605/comments') && init?.method === 'POST') {
          postCalls++;
          if (postCalls === 1 && mode !== 'failed-503-then-missing') {
            landed.push({
              id: 7801,
              created_at: new Date().toISOString(),
              user: { type: 'Bot', login: BC.botLogin },
              body: reqBody?.body,
            });
            return new Response('{"id":7801', { status: 200 });
          }
          if (postCalls === 1 && mode === 'failed-503-then-missing') {
            return new Response('service unavailable', { status: 503 });
          }
          landed.push({
            id: 7802,
            created_at: new Date().toISOString(),
            user: { type: 'Bot', login: BC.botLogin },
            body: reqBody?.body,
          });
          return Response.json({ id: 7802 });
        }
        if (u.includes('/issues/1605/comments?since=')) {
          getCalls++;
          const m = /since=([^&]+)/.exec(u);
          if (m) capturedSince.push(Date.parse(decodeURIComponent(m[1])));
          if (getFails) return new Response('get unavailable', { status: 503 });
          return Response.json(landed);
        }
        if (u.includes('/pulls?state=open')) return Response.json([]);
        if (u.endsWith('/graphql')) {
          const q = String(reqBody?.query ?? '');
          if (q.includes('issues(states: OPEN')) return gJson({ repository: { issues: gPage([]) } });
          if (q.includes('pullRequests(states: OPEN')) return gJson({ repository: { pullRequests: gPage([]) } });
          if (q.includes('node(id: $id)')) {
            return gJson({
              node: mkNodeWithItemId({ number: 1605, status: statusC, blockedBy: [{ state: 'CLOSED' }] }),
            });
          }
          if (q.includes('addProjectV2ItemById')) {
            return gJson({ addProjectV2ItemById: { item: { id: `PVTI_${reqBody.variables.content}` } } });
          }
          if (q.includes('updateProjectV2ItemFieldValue')) {
            const opt = reqBody?.variables?.option;
            if (reqBody?.variables?.item === 'PVTI_I_1605') {
              statusC = opt === BC.statusOptions.Ready ? 'Ready' : 'Backlog';
            }
            return gJson({ updateProjectV2ItemFieldValue: { projectV2Item: { id: reqBody.variables.item } } });
          }
        }
        return Response.json({});
      };
      const { pending, ctx } = mkCtx();
      const release = armWaitUntilGate();
      const res = await sendWithCtx(
        env,
        'issues',
        {
          action: 'closed',
          repository: { full_name: REPO },
          issue: { number: 1596, node_id: 'I_1596', state: 'closed' },
        },
        ctx,
      );
      assert.deepEqual([res.status, res.json.ok, res.json.retryScheduled, pending.length], [500, false, true, 1], `${mode}: pass 1`);
      assert.deepEqual([postCalls, getCalls, statusC], [1, 4, 'Backlog'], `${mode}: pass 1 ran 1 POST + 4 failed GET dedupes + rolled back`);

      if (mode !== 'landed-still-unverified') getFails = false;
      release();
      await Promise.all(pending);

      assert.ok(
        capturedSince.length >= 5 && capturedSince[4] <= deliveryBeforeMs - 9_000,
        `${mode}: pass 2 pre-POST dedupe GET must use original deliveryStartedAtMs - skew`,
      );
      if (mode === 'landed-then-found') {
        assert.deepEqual([postCalls, getCalls, landed.length, statusC], [1, 5, 1, 'Ready'], 'landed-then-found: exact 1 POST (0 duplicates) and status restored to Ready');
      } else if (mode === 'failed-503-then-missing') {
        assert.deepEqual([postCalls, getCalls, landed.length, statusC], [2, 5, 1, 'Ready'], 'failed-503-then-missing: precheck saw missing and pass 2 POST landed cleanly');
      } else {
        assert.deepEqual([postCalls, getCalls, landed.length, statusC], [1, 8, 1, 'Backlog'], 'landed-still-unverified: fails closed with ZERO 2nd POST');
      }
    }
  } finally {
    bridgeRuntime.sleep = origSleep;
    globalThis.fetch = origFetch;
  }
});

test('project-bridge Wave 34 (L-128): allowlist pre-filter, L-115 unstarted Dependabot sweep, resume budget reservation, CodeQL neutral recheck guards, and dependabot-pr-dequeued', async () => {
  const nowMs = Date.parse('2026-12-13T12:00:00Z');
  const minsAgo = (m) => new Date(nowMs - m * 60 * 1000).toISOString();
  const sha = (n) => String(n % 10).repeat(40);
  const env = mkTestEnv('wave34-secret');
  const sendHook = async (event, bodyObj) => {
    const raw = JSON.stringify(bodyObj);
    const res = await app.request(
      '/webhook',
      {
        method: 'POST',
        body: raw,
        headers: {
          'x-github-event': event,
          'x-hub-signature-256': signBody(env.GITHUB_WEBHOOK_SECRET, raw),
        },
      },
      env,
    );
    return { status: res.status, json: await res.json() };
  };
  const bridgeRestCmt = (body, createdAt = minsAgo(20)) => ({
    created_at: createdAt,
    user: { type: 'Bot', login: BC.botLogin },
    body,
  });

  // 1. isDependabotAllowedPullFiles allowlist enforcement
  assert.equal(isDependabotAllowedPullFiles([{ filename: 'app/package.json' }, { filename: 'app/package-lock.json' }]), true);
  assert.equal(isDependabotAllowedPullFiles([{ filename: 'lift/Cargo.toml' }, { filename: 'lift/crates/ss-interp/Cargo.lock' }]), true);
  assert.equal(isDependabotAllowedPullFiles([{ filename: '.github/workflows/engine-build.yml' }]), false);
  assert.equal(isDependabotAllowedPullFiles([{ filename: 'lift/../Cargo.toml' }]), false);
  assert.equal(isDependabotAllowedPullFiles([{ filename: 'app/package.json', status: 'removed' }]), false);
  assert.equal(isDependabotAllowedPullFiles([{ filename: 'app/package.json', previous_filename: 'app/src/main.ts' }]), false);
  assert.equal(isDependabotAllowedPullFiles([]), false);

  const origFetch = globalThis.fetch;
  const origSleep = bridgeRuntime.sleep;
  bridgeRuntime.sleep = async () => {};
  try {
    // 2. B6 trigger-dependabot run: skips .github/ PR cleanly AND dedupes duplicate same-SHA run
    const runCalls = [];
    const filesByPr = {
      1713: [{ filename: '.github/workflows/engine-build.yml' }, { filename: '.github/workflows/actions.lock' }],
      1715: [{ filename: 'app/package.json' }, { filename: 'app/package-lock.json' }],
    };
    const commentsByPr = {
      1713: [],
      1715: [bridgeRestCmt(`${BC.dependabotRunPrefix}${sha(5)} -->`)],
    };
    globalThis.fetch = mkBridgeFetch(runCalls, {
      rest: (u) => {
        const fm = /\/pulls\/(\d+)\/files\?/.exec(u);
        if (fm) return Response.json(filesByPr[Number(fm[1])] ?? []);
        const cm = /\/issues\/(\d+)\/comments\?/.exec(u);
        if (cm) return Response.json(commentsByPr[Number(cm[1])] ?? []);
      },
    });
    const ghRunRes = await sendHook('pull_request', {
      action: 'opened',
      repository: { full_name: REPO },
      pull_request: {
        number: 1713,
        state: 'open',
        draft: false,
        user: { login: BC.dependabotLogin },
        head: { ref: 'dependabot/github_actions/actions/download-artifact-8.0.2', sha: sha(3), repo: { full_name: REPO } },
        base: { ref: 'main', repo: { full_name: REPO } },
      },
    });
    assert.equal(ghRunRes.json.results[0].actions[0].reason, 'dependabot-disallowed-files');
    assert.equal(postedCmt(runCalls, 1713), undefined);

    const dupRunRes = await sendHook('pull_request', {
      action: 'synchronize',
      repository: { full_name: REPO },
      pull_request: {
        number: 1715,
        state: 'open',
        draft: false,
        user: { login: BC.dependabotLogin },
        head: { ref: 'dependabot/npm_and_yarn/app/wrangler-4.171.0', sha: sha(5), repo: { full_name: REPO } },
        base: { ref: 'main', repo: { full_name: REPO } },
      },
    });
    assert.equal(dupRunRes.json.results[0].actions[0].reason, 'dependabot-run-deduped');
    assert.equal(postedCmt(runCalls, 1715), undefined);

    // 3. B1 sweepUnblocked: picks up strictly unstarted allowlisted Dependabot PRs (zero extra GraphQL calls), skips .github/ & already-started/failed PRs (L-115)
    const sweepCalls = [];
    const sweepPrs = [
      { number: 1713, isDraft: false, baseRefName: 'main', headRefName: 'dependabot/github_actions/actions/download-artifact-8.0.2', headRefOid: sha(3), headRepository: { nameWithOwner: REPO }, autoMergeRequest: null, author: { __typename: 'Bot', login: 'dependabot' } },
      { number: 1715, isDraft: false, baseRefName: 'main', headRefName: 'dependabot/npm_and_yarn/app/wrangler-4.171.0', headRefOid: sha(5), headRepository: { nameWithOwner: REPO }, autoMergeRequest: null, author: { __typename: 'Bot', login: 'dependabot' } },
      { number: 1716, isDraft: false, baseRefName: 'main', headRefName: 'dependabot/npm_and_yarn/app/vite-8.4.1', headRefOid: sha(6), headRepository: { nameWithOwner: REPO }, autoMergeRequest: null, author: { __typename: 'Bot', login: 'dependabot' } },
      { number: 1717, isDraft: false, baseRefName: 'main', headRefName: 'dependabot/cargo/lift/serde-1.0', headRefOid: sha(7), headRepository: { nameWithOwner: REPO }, autoMergeRequest: null, author: { __typename: 'Bot', login: 'dependabot' } },
      { number: 1718, isDraft: false, baseRefName: 'main', headRefName: 'dependabot/npm_and_yarn/app/oxfmt-0.81.0', headRefOid: sha(8), headRepository: { nameWithOwner: REPO }, autoMergeRequest: { enabledAt: minsAgo(2) }, author: { __typename: 'Bot', login: 'dependabot' } },
    ];
    const sweepFiles = {
      1713: [{ filename: '.github/workflows/engine-build.yml' }],
      1715: [{ filename: 'app/package.json' }, { filename: 'app/package-lock.json' }],
      1716: [{ filename: 'app/package.json' }, { filename: 'app/package-lock.json' }],
      1717: [{ filename: 'lift/Cargo.toml' }, { filename: 'lift/Cargo.lock' }],
    };
    const sweepComments = {
      1715: [], // unstarted -> trigger
      1716: [bridgeRestCmt(`${BC.dependabotRunPrefix}${sha(6)} -->`)], // already started (L-115 -> NEVER re-wake!)
      1717: [{ created_at: minsAgo(5), user: { type: 'User', login: 'attacker' }, body: `${BC.dependabotRunPrefix}${sha(7)} -->` }], // spoofed user comment -> still unstarted -> trigger
    };
    globalThis.fetch = mkBridgeFetch(sweepCalls, {
      rest: (u) => {
        const fm = /\/pulls\/(\d+)\/files\?/.exec(u);
        if (fm) return Response.json(sweepFiles[Number(fm[1])] ?? []);
        const cm = /\/issues\/(\d+)\/comments\?/.exec(u);
        if (cm) return Response.json(sweepComments[Number(cm[1])] ?? []);
      },
      graphql: (q) => {
        if (q.includes('issues(states: OPEN')) return gJson({ repository: { issues: gPage([]) } });
        if (q.includes('pullRequests(states: OPEN')) return gJson({ repository: { pullRequests: gPage(sweepPrs) } });
      },
    });
    const sweepRes = await sweepUnblocked('ghs_tok', { nowMs });
    assert.deepEqual(sweepRes.dependabotTriggered, [1715, 1717]);
    assert.equal(postedCmt(sweepCalls, 1715)?.body?.body, `${BC.dependabotRunPrefix}${sha(5)} -->`);
    assert.equal(postedCmt(sweepCalls, 1717)?.body?.body, `${BC.dependabotRunPrefix}${sha(7)} -->`);
    assert.equal(postedCmt(sweepCalls, 1713), undefined, '.github/ PR must be skipped silently');
    assert.equal(postedCmt(sweepCalls, 1716), undefined, 'L-115: already-started Dependabot PR must never be re-woken');
    assert.equal(
      sweepCalls.some((c) => c.url.includes('/pulls/1716/files')),
      false,
      'hasRunForHead check must run before /pulls/{n}/files so already-started Dependabot PRs cost 1 subrequest instead of 2',
    );
    assert.equal(postedCmt(sweepCalls, 1718), undefined, 'autoMergeRequest-armed PR must be skipped');
    assert.equal(sweepCalls.filter((c) => c.url.endsWith('/graphql')).length, 2, 'zero extra GraphQL calls');

    // 3b. B1 handleScheduled direct test: BOTH steady-state scheduled() and kill-switch resume scheduled() trigger unstarted allowlisted Dependabot PRs via collectOpenDependabotPrs without double-posting or re-waking started PRs
    const mkStateKv = (initial = null) => {
      const store = new Map();
      if (initial !== null) store.set(BC.killSwitchResumeStateKey, JSON.stringify(initial));
      const puts = [];
      return {
        puts,
        kv: {
          get: async (k) => store.get(k) ?? null,
          put: async (k, v) => {
            puts.push({ k, v: JSON.parse(v) });
            store.set(k, v);
          },
        },
      };
    };
    const schedSteadyCalls = [];
    const steadyKv = mkStateKv({ lastSeen: 'off', resumePending: false, resumeTicks: 0, updatedAt: minsAgo(30) });
    globalThis.fetch = mkBridgeFetch(schedSteadyCalls, {
      rest: (u) => {
        const fm = /\/pulls\/(\d+)\/files\?/.exec(u);
        if (fm) return Response.json(sweepFiles[Number(fm[1])] ?? []);
        const cm = /\/issues\/(\d+)\/comments\?/.exec(u);
        if (cm) return Response.json(sweepComments[Number(cm[1])] ?? []);
      },
      graphql: (q) => {
        if (q.includes('issues(states: OPEN')) return gJson({ repository: { issues: gPage([]) } });
        if (q.includes('pullRequests(states: OPEN')) return gJson({ repository: { pullRequests: gPage(sweepPrs) } });
      },
    });
    const schedSteadyOut = await handleScheduled(
      { cron: '*/2 * * * *' },
      { ...mkTestEnv('wave34-sched-steady', async () => 'off'), BRIDGE_STATE_KV: steadyKv.kv },
      { nowMs },
    );
    assert.equal(schedSteadyOut.resume, undefined);
    assert.deepEqual(schedSteadyOut.sweep.dependabotTriggered, [1715, 1717]);
    assert.equal(postedCmt(schedSteadyCalls, 1715)?.body?.body, `${BC.dependabotRunPrefix}${sha(5)} -->`);
    assert.equal(postedCmt(schedSteadyCalls, 1717)?.body?.body, `${BC.dependabotRunPrefix}${sha(7)} -->`);
    assert.equal(postedCmt(schedSteadyCalls, 1713), undefined);
    assert.equal(postedCmt(schedSteadyCalls, 1716), undefined, 'L-115: steady-state scheduled() must never POST to already-started PR #1716');
    assert.equal(
      schedSteadyCalls.some((c) => c.method === 'POST' && c.url.endsWith('/issues/1716/comments')),
      false,
      'L-115: explicit no-POST check for already-started PR #1716 in steady-state tick',
    );

    const schedResumeCalls = [];
    const resumeKv = mkStateKv({ lastSeen: 'on', resumePending: true, resumeTicks: 0, updatedAt: minsAgo(15) });
    const schedResumePrs = sweepPrs.map((p) => ({
      ...p,
      reviews: { pageInfo: { hasNextPage: false, hasPreviousPage: false }, nodes: [] },
      commits: { nodes: [] },
    }));
    globalThis.fetch = mkBridgeFetch(schedResumeCalls, {
      rest: (u) => {
        const fm = /\/pulls\/(\d+)\/files\?/.exec(u);
        if (fm) return Response.json(sweepFiles[Number(fm[1])] ?? []);
        const cm = /\/issues\/(\d+)\/comments\?/.exec(u);
        if (cm) return Response.json(sweepComments[Number(cm[1])] ?? []);
      },
      graphql: (q) => {
        if (q.includes('issues(states: OPEN')) return gJson({ repository: { issues: gPage([]) } });
        if (q.includes('pullRequests(states: OPEN')) return gJson({ repository: { pullRequests: gPage(schedResumePrs) } });
      },
    });
    const schedResumeOut = await handleScheduled(
      { cron: '*/2 * * * *' },
      { ...mkTestEnv('wave34-sched-resume', async () => 'off'), BRIDGE_STATE_KV: resumeKv.kv },
      { nowMs, maxLaunchesPerSweep: 2 },
    );
    assert.deepEqual(schedResumeOut.sweep.dependabotTriggered, [1715], 'resume sweep must pick up unstarted Dependabot PR up to sweepMaxLaunches=1');
    assert.deepEqual(schedResumeOut.resume.triggered, [1717], 'resume phase must skip sweep-triggered #1715 and trigger remaining #1717 within remainingBudget=1');
    assert.equal(schedResumeCalls.filter((c) => c.method === 'POST' && c.url.endsWith('/issues/1715/comments')).length, 1);
    assert.equal(schedResumeCalls.filter((c) => c.method === 'POST' && c.url.endsWith('/issues/1717/comments')).length, 1);
    assert.equal(postedCmt(schedResumeCalls, 1713), undefined);
    assert.equal(postedCmt(schedResumeCalls, 1716), undefined);

    // 4. B1 reconcileKillSwitchResume: skips .github/ PR cleanly AND reserves budget for dependabotPrs despite heavy issue backlog
    const reserveCalls = [];
    const manyIssues = Array.from({ length: 20 }, (_, i) => mkBridgeNode({ number: 3000 + i, status: 'In review', comments: [botCmt(minsAgo(30), W_BOT, '<!-- harness-v2:attempt:failed tier=primary stage=agent -->')] }));
    const resumePrs = [
      { number: 1713, isDraft: false, baseRefName: 'main', headRefName: 'dependabot/github_actions/actions/download-artifact-8.0.2', headRefOid: sha(3), headRepository: { nameWithOwner: REPO }, autoMergeRequest: null, author: { __typename: 'Bot', login: 'dependabot' }, reviews: { pageInfo: { hasNextPage: false, hasPreviousPage: false }, nodes: [] }, commits: { nodes: [] } },
      { number: 1715, isDraft: false, baseRefName: 'main', headRefName: 'dependabot/npm_and_yarn/app/wrangler-4.171.0', headRefOid: sha(5), headRepository: { nameWithOwner: REPO }, autoMergeRequest: null, author: { __typename: 'Bot', login: 'dependabot' }, reviews: { pageInfo: { hasNextPage: false, hasPreviousPage: false }, nodes: [] }, commits: { nodes: [] } },
    ];
    const byId = new Map(manyIssues.map((n) => [n.id, n]));
    globalThis.fetch = mkBridgeFetch(reserveCalls, {
      rest: (u) => {
        const fm = /\/pulls\/(\d+)\/files\?/.exec(u);
        if (fm) return Response.json(Number(fm[1]) === 1713 ? [{ filename: '.github/workflows/app-ci.yml' }] : [{ filename: 'app/package.json' }]);
        if (/\/issues\/(1713|1715)\/comments\?/.test(u)) return Response.json([]);
      },
      graphql: (q, v) => {
        if (q.includes('issues(states: OPEN')) return gJson({ repository: { issues: gPage(manyIssues.map(({ id, number, state, author, repository, issueType, subIssues, projectItems }) => ({ id, number, state, author, repository, issueType, subIssues, projectItems }))) } });
        if (q.includes('pullRequests(states: OPEN')) return gJson({ repository: { pullRequests: gPage(resumePrs) } });
        if (q.includes('nodes(ids: $ids)')) return gJson({ nodes: v.ids.map((id) => byId.get(id) ?? null) });
        if (q.includes('updateProjectV2ItemFieldValue')) return gJson({ updateProjectV2ItemFieldValue: { projectV2Item: { id: v.item } } });
      },
    });
    const reserveRes = await reconcileKillSwitchResume('ghs_tok', nowMs, { maxSubrequests: 18 });
    assert.ok(reserveRes.triggered.includes(1715), 'reserved budget must trigger Dependabot PR #1715 even when issue backlog hits issue budget');
    assert.equal(postedCmt(reserveCalls, 1713), undefined, '.github/ PR #1713 must be skipped silently');
    assert.equal(reserveRes.errors, undefined);
    assert.ok(reserveCalls.length <= 18, `must stay within maxSubrequests=18, got ${reserveCalls.length}`);

    // 5. B6 dependabot-check-suite-recheck: CodeQL neutral passes all guards; rejects auto_merge armed, unapproved, failed LLM Code Review (L-110), .github/, and <120s cooldown
    const mkRecheckMock = ({
      prOverrides = {},
      files = [{ filename: 'app/package.json' }],
      reviews = [{ user: { type: 'Bot', login: BC.reviewBotLogin }, state: 'APPROVED', commit_id: sha(5), submitted_at: minsAgo(10) }],
      checkRuns = [
        { id: 1, name: CHECK_TIER0, status: 'completed', conclusion: 'success', app: { slug: 'github-actions' } },
        { id: 2, name: 'CodeQL', status: 'completed', conclusion: 'neutral', app: { slug: 'github-advanced-security' } },
      ],
      comments = [],
    } = {}) => {
      const calls = [];
      const prObj = {
        number: 1715,
        state: 'open',
        draft: false,
        auto_merge: null,
        user: { login: BC.dependabotLogin },
        head: { ref: 'dependabot/npm_and_yarn/app/wrangler-4.171.0', sha: sha(5), repo: { id: 1, full_name: REPO } },
        base: { ref: 'main', repo: { id: 1, full_name: REPO } },
        ...prOverrides,
      };
      globalThis.fetch = mkBridgeFetch(calls, {
        rest: (u) => {
          if (u.includes(`/commits/${sha(5)}/check-runs`)) return Response.json({ check_runs: checkRuns });
          if (u.endsWith('/pulls/1715')) return Response.json(prObj);
          if (u.includes(`/commits/${sha(5)}/pulls`)) return Response.json([prObj]);
          if (u.includes('/pulls/1715/files')) return Response.json(files);
          if (u.includes('/pulls/1715/reviews')) return Response.json(reviews);
          if (u.includes('/issues/1715/comments?')) return Response.json(comments);
        },
      });
      return calls;
    };
    const csPayload = {
      action: 'completed',
      repository: { full_name: REPO },
      check_suite: {
        id: 1001,
        app: { slug: 'github-advanced-security' },
        conclusion: 'neutral',
        head_branch: 'dependabot/npm_and_yarn/app/wrangler-4.171.0',
        head_sha: sha(5),
        pull_requests: [{ number: 1715 }],
      },
    };
    for (const [label, cfg, expectPosted, expectReason] of [
      ['codeql-neutral-ready', {}, true, null],
      ['auto-merge-armed', { prOverrides: { auto_merge: { enabled_by: { login: 'bot' } } } }, false, 'auto-merge-armed'],
      ['disallowed-github-files', { files: [{ filename: '.github/workflows/app-ci.yml' }] }, false, 'dependabot-disallowed-files'],
      ['unapproved-no-oc-pm', { reviews: [] }, false, 'review-not-approved'],
      ['l110-failed-llm-review-blocked', { checkRuns: [{ id: 1, name: 'Tier-0 Fast Gate', status: 'completed', conclusion: 'success' }, { id: 2, name: 'LLM Code Review', status: 'completed', conclusion: 'failure', app: { slug: 'github-actions' } }] }, false, 'checks-failing'],
      ['within-120s-cooldown', { comments: [bridgeRestCmt(`${BC.dependabotRecheckPrefix}${sha(5)} -->`, new Date(Date.now() - 30_000).toISOString())] }, false, 'dependabot-recheck-cooldown'],
      ['within-120s-cooldown-from-dequeued', { comments: [bridgeRestCmt(`${BC.dependabotRecheckPrefix}${sha(5)} source=dequeued -->`, new Date(Date.now() - 30_000).toISOString())] }, false, 'dependabot-recheck-cooldown'],
    ]) {
      const c = mkRecheckMock(cfg);
      const r = await sendHook('check_suite', csPayload);
      assert.equal(Boolean(postedCmt(c, 1715)), expectPosted, label);
      if (expectPosted) {
        assert.equal(postedCmt(c, 1715)?.body?.body, `${BC.dependabotRecheckPrefix}${sha(5)} -->`, label);
      } else {
        assert.equal(r.json.results[0].actions[0].reason, expectReason, label);
      }
    }

    // 6. B5 dependabot-pr-dequeued: skips MANUAL & DIRTY (await native rebase), gates non-conflict recheck on allowlist + oc-pm APPROVED + checks ready + 120s cooldown on source=dequeued (L-117 non-halting: re-rechecks cleanly after >120s with zero retry-count halt)
    const baseDeqEvent = {
      action: 'dequeued',
      reason: 'MERGE_CONFLICT',
      repository: { full_name: REPO },
      pull_request: {
        number: 1716,
        state: 'open',
        merged: false,
        draft: false,
        user: { login: BC.dependabotLogin },
        head: { ref: 'dependabot/npm_and_yarn/app/vite-8.4.1', sha: sha(6), repo: { full_name: REPO } },
        base: { ref: 'main', repo: { full_name: REPO } },
      },
    };
    assert.deepEqual(matchRules('pull_request', baseDeqEvent).map((r) => r.name), ['dependabot-pr-dequeued']);
    assert.deepEqual(matchRules('pull_request', { ...baseDeqEvent, reason: 'MANUAL' }), []);

    const runDeqCase = async ({
      prOverrides = {},
      files = [{ filename: 'app/package.json' }],
      reviews = [{ user: { type: 'Bot', login: BC.reviewBotLogin }, state: 'APPROVED', commit_id: sha(6), submitted_at: minsAgo(10) }],
      checkRuns = [
        { id: 1, name: CHECK_TIER0, status: 'completed', conclusion: 'success' },
        { id: 2, name: 'CodeQL', status: 'completed', conclusion: 'neutral' },
      ],
      comments = [],
    } = {}) => {
      const calls = [];
      const livePr = {
        number: 1716,
        state: 'open',
        merged: false,
        draft: false,
        mergeable: true,
        mergeable_state: 'clean',
        auto_merge: null,
        user: { login: BC.dependabotLogin },
        head: { ref: 'dependabot/npm_and_yarn/app/vite-8.4.1', sha: sha(6), repo: { full_name: REPO } },
        base: { ref: 'main', repo: { full_name: REPO } },
        ...prOverrides,
      };
      globalThis.fetch = mkBridgeFetch(calls, {
        rest: (u) => {
          if (u.endsWith('/pulls/1716')) return Response.json(livePr);
          if (u.includes('/pulls/1716/files')) return Response.json(files);
          if (u.includes('/pulls/1716/reviews')) return Response.json(reviews);
          if (u.includes(`/commits/${sha(6)}/check-runs`)) return Response.json({ check_runs: checkRuns });
          if (u.endsWith(`/commits/${sha(6)}/status`)) return Response.json({ state: 'success', total_count: 0 });
          if (u.includes('/issues/1716/comments?')) return Response.json(comments);
        },
      });
      const res = await sendHook('pull_request', baseDeqEvent);
      return { calls, res };
    };

    for (const [label, cfg, expectPosted, expectReason] of [
      ['dirty-skips-await-native-rebase', { prOverrides: { mergeable: false, mergeable_state: 'dirty' } }, false, 'dependabot-conflicting-await-rebase'],
      ['non-conflict-approved-ready-posts-recheck', {}, true, null],
      ['prior-check-suite-recheck-old-does-not-consume-mq-budget', { comments: [bridgeRestCmt(`${BC.dependabotRecheckPrefix}${sha(6)} -->`, new Date(Date.now() - 20 * 60 * 1000).toISOString())] }, true, null],
      ['prior-check-suite-recheck-recent-does-not-cooldown-block-first-dequeue', { comments: [bridgeRestCmt(`${BC.dependabotRecheckPrefix}${sha(6)} -->`, new Date(Date.now() - 30_000).toISOString())] }, true, null],
      ['disallowed-files-skipped', { files: [{ filename: '.github/workflows/app-ci.yml' }] }, false, 'dependabot-disallowed-files'],
      ['unapproved-skipped', { reviews: [] }, false, 'review-not-approved'],
      ['checks-failing-skipped', { checkRuns: [{ id: 1, name: 'Tier-0 Fast Gate', status: 'completed', conclusion: 'failure' }] }, false, 'checks-failing'],
      ['cooldown-skipped-on-source-dequeued', { comments: [bridgeRestCmt(`${BC.dependabotRecheckPrefix}${sha(6)} source=dequeued -->`, new Date(Date.now() - 30_000).toISOString())] }, false, 'dependabot-recheck-cooldown'],
      ['l117-non-halting-re-rechecks-after-120s-on-source-dequeued', { comments: [bridgeRestCmt(`${BC.dependabotRecheckPrefix}${sha(6)} source=dequeued -->`, new Date(Date.now() - 20 * 60 * 1000).toISOString())] }, true, null],
    ]) {
      const { calls, res } = await runDeqCase(cfg);
      assert.equal(res.json.results[0].actions[0].dequeueReason, 'MERGE_CONFLICT', `${label}: dequeueReason must be logged`);
      assert.equal(Boolean(postedCmt(calls, 1716)), expectPosted, label);
      if (expectPosted) {
        assert.equal(postedCmt(calls, 1716)?.body?.body, `${BC.dependabotRecheckPrefix}${sha(6)} source=dequeued -->`, label);
      } else {
        assert.equal(res.json.results[0].actions[0].reason, expectReason, label);
      }
    }
  } finally {
    bridgeRuntime.sleep = origSleep;
    globalThis.fetch = origFetch;
  }
});

test('project-bridge L-129 ClientErrorBridge: RPC-only entrypoint, strict sanitization, 24-hex fingerprint, kill-switch, burst cap, KV dedup/merge matrix, Rule 8 non-Task skip + KV sync, and fail-closed trusted author', async () => {
  const { privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  const pem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
  const makeKv = () => {
    const store = new Map();
    const meta = new Map();
    return {
      store,
      meta,
      async get(key) {
        return store.has(key) ? store.get(key) : null;
      },
      async put(key, value, opts) {
        store.set(key, String(value));
        meta.set(key, opts ?? null);
      },
      async delete(key) {
        store.delete(key);
        meta.delete(key);
      },
    };
  };
  const makeEnv = ({ killSwitch = 'off', stateKv = makeKv() } = {}) => ({
    GITHUB_APP_ID: '12345',
    GITHUB_APP_INSTALLATION_ID: '67890',
    GITHUB_APP_PRIVATE_KEY: pem,
    GITHUB_WEBHOOK_SECRET: 'hook-secret',
    KILL_SWITCH_KV: { async get(k) { return k === BRIDGE_CONFIG.killSwitchKey ? killSwitch : null; } },
    BRIDGE_STATE_KV: stateKv,
  });

  // 1. Zero public HTTPS client-error route on default Hono app & exact 1-for-1 FailureKind parity with app/src/perf/failure-beacon.ts
  const pubResp = await app.request('https://bridge.example/api/client-error', { method: 'POST', body: '{}' }, makeEnv());
  assert.equal(pubResp.status, 404, 'ClientErrorBridge must not expose a public HTTP route');
  const failureBeaconSrc = fs.readFileSync(
    path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../app/src/perf/failure-beacon.ts'),
    'utf8',
  );
  const fkBlock = /export type FailureKind\s*=([\s\S]*?);/.exec(failureBeaconSrc)?.[1] ?? '';
  const failureBeaconKinds = [...fkBlock.matchAll(/\|\s*'([a-z0-9-]+)'/g)].map((m) => m[1]);
  assert.equal(failureBeaconKinds.length, 10, 'expected all 10 production FailureKind entries from failure-beacon.ts');
  assert.deepEqual(
    [...CLIENT_ERROR_KINDS].sort(),
    [...failureBeaconKinds].sort(),
    'CLIENT_ERROR_KINDS must match app/src/perf/failure-beacon.ts FailureKind 1-for-1',
  );
  assert.equal(sanitizeClientErrorPayload({ v: 1, kind: 'page-error', message: 'Script error.' }).ok, true);
  assert.equal(sanitizeClientErrorPayload({ v: 1, kind: 'left-before-first-idle', message: 'pagehide before first idle' }).ok, true);
  assert.equal(sanitizeClientErrorPayload({ v: 1, kind: 'window-error', message: 'non-production kind' }).ok, false);

  // 2. Trust boundary strictly preserved: oc-bridge[bot] stays UNTRUSTED for worker execution in both bridge & select-targets
  assert.equal(isTrustedIssueAuthor(mkBridgeNode({ number: 1, author: { __typename: 'Bot', login: B_BOT } })), false);
  assert.equal(isTrustedIssueAuthor(mkBridgeNode({ number: 1, author: { __typename: 'Bot', login: W_BOT } })), true);
  assert.equal(isTrustedIssueAuthor(mkBridgeNode({ number: 1, author: { __typename: 'User', login: B_BOT } })), false);
  assert.equal(isTrustedIssueUser({ type: 'Bot', login: BRIDGE_BOT_LOGIN }), false);
  assert.equal(isTrustedIssueUser({ type: 'Bot', login: BC.workerBotLogin }), true);
  assert.match(
    reason({ state: 'open', type: { name: 'Task' }, user: { type: 'Bot', login: BRIDGE_BOT_LOGIN }, labels: [] }, { openBlockers: 0, subIssues: 0 }),
    /信頼済み作成者でない/,
  );

  // 3. Strict payload size cap, linear sanitization, and HTML/Markdown fence neutralization (CodeQL-clean)
  assert.equal(sanitizeClientErrorPayload(null).ok, false);
  assert.equal(sanitizeClientErrorPayload({ v: 2, kind: 'engine-trap', message: 'x' }).ok, false);
  assert.equal(sanitizeClientErrorPayload({ v: 1, kind: 'unknown-kind', message: 'x' }).ok, false);
  assert.equal(sanitizeClientErrorPayload({ v: 1, kind: 'engine-trap', message: '   ' }).ok, false);
  assert.equal(
    sanitizeClientErrorPayload({ v: 1, kind: 'engine-trap', message: 'A'.repeat(30_000) }).ok,
    false,
    'payload > 24KB must be rejected before running sanitizer regexes',
  );
  const redosSan = sanitizeClientErrorPayload({
    v: 1,
    kind: 'page-error',
    message: `${'a'.repeat(900)}.txt`,
    stack: [`at fn (${'x'.repeat(800)}.js:1:1)`],
  });
  assert.equal(redosSan.ok, true, 'linear sanitizer must handle long adversarial filename/stack input without backtracking');
  assert.ok(redosSan.payload.message.length <= 500, 'sanitized message must stay strictly bounded');
  assert.ok(redosSan.payload.stack[0].length <= 300, 'sanitized stack frame must stay strictly bounded');
  const dirty = sanitizeClientErrorPayload({
    v: 1,
    kind: 'engine-trap',
    message:
      'Trap at https://secret.example/path?tok=1 Bearer abcdefghijkl eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3OCJ9.abcdefghijkl user@example.com C:\\Users\\Alice\\Desktop\\my-song.flp /home/alice/secret.wav 192.168.1.42 <!-- spoof --!> --> ```markdown ~~~ [import kernel32.dll!CreateFileW]',
    where: 'https://signature-studio.example/app?jwt=secret',
    stage: 'boot',
    stack: [
      'at loadPlugin (https://signature-studio.example/assets/main-Ab12Cd34.js?v=99:120:45)',
      'at inject (chrome-extension://abcdefghijklmnop/content.js?foo=1:12:3)',
      'at break ```js ~~~ <!-- --!> -->',
    ],
    engineStop: {
      lastEngine: 'C:\\Program Files\\Image-Line\\FL Studio 21\\FLEngine_x64.dll load /Users/alice/test.flp',
      stopLine: '== stop: unsupported instruction at 0x1400ab12 [import kernel32.dll!CreateFileW]',
      abortKind: 'unmapped-read',
      memoryBytes: 67108864,
    },
    plugin: 'Fruity NoteBook',
    bundle: { version: '2026.12.13-a', sha: 'abcdef1234567890' },
    browser: { name: 'Chrome', version: '132', os: 'Linux', arch: 'x86_64', mobile: false },
    capabilities: { jspi: true, wasmExceptions: true, sharedArrayBuffer: true },
    pagePath: '/studio?token=secret#frag',
    pageMs: 1234.5,
  });
  assert.equal(dirty.ok, true);
  assert.doesNotMatch(dirty.payload.message, /secret\.example|abcdefghijkl|user@example|Alice|my-song|192\.168|<!--|--!?>|```|~~~/);
  assert.match(dirty.payload.message, /\[import kernel32\.dll!CreateFileW\]/);
  assert.match(dirty.payload.message, /<url>.*Bearer <token>.*<jwt>.*<email>.*<path>\.flp.*<path>\.wav.*<ip>/);
  assert.match(dirty.payload.engineStop.lastEngine, /C:\\Program Files\\Image-Line/);
  assert.doesNotMatch(dirty.payload.engineStop.lastEngine, /\/Users\/alice/);
  assert.equal(dirty.payload.stack[0], 'at loadPlugin (/assets/main-Ab12Cd34.js:120:45)');
  assert.equal(dirty.payload.stack[1], 'at inject (chrome-extension://<ext>/content.js:12:3)');
  assert.doesNotMatch(dirty.payload.stack[2], /```|~~~|<!--|--!?>/);
  assert.equal(dirty.payload.pagePath, '/studio');
  assert.equal(dirty.payload.pageMs, 1234);

  // 3b. Space-containing POSIX/Windows paths, drive-letter forward-slash paths, extensionless dirs, inline-code/table neutralization, multi-word user filenames, and multi-segment pagePath preservation
  const spacePathSan = sanitizeClientErrorPayload({
    v: 1,
    kind: 'engine-error',
    message:
      'Failed to open /home/alice/My Songs/x.flp and /home/alice/My Documents/Notes and C:/Users/Alice/Song.flp and C:\\Users\\Alice\\My Cool Beat.flp while loading Summer Vibes Final.flp or "My Secret Remix.wav" or My Folder/demo.flp or MyPreset.fxp or MyTrack.als',
    where: 'boot`stage|x',
    stage: 'load`|1',
    plugin: 'Fruity`NoteBook|2',
    bundle: { version: 'v1`|spoof', sha: 'abcdef123' },
    engineStop: { stopLine: 'stop `bad|pipe`', abortKind: 'trap`x', lastEngine: 'C:/Program Files/Image-Line/FL Studio 21/FLEngine_x64.dll' },
    stack: ['at open (C:/Users/Alice/Song.flp:1:1)'],
    pagePath: '/studio/project?tok=secret#frag',
  });
  assert.equal(spacePathSan.ok, true);
  assert.doesNotMatch(
    spacePathSan.payload.message,
    /alice|My Songs|My Documents|Notes|Song\.flp|x\.flp|My Cool Beat|Summer|Vibes|Final\.flp|Secret|Remix|My Folder|demo\.flp|MyPreset|MyTrack/i,
  );
  assert.match(spacePathSan.payload.message, /<path>\.flp/);
  assert.match(spacePathSan.payload.message, /<file>\.flp/);
  assert.match(spacePathSan.payload.message, /"<file>\.wav"/);
  assert.doesNotMatch(spacePathSan.payload.stack[0], /Alice|Song\.flp/);
  assert.match(spacePathSan.payload.stack[0], /<path>\.flp/);
  assert.match(spacePathSan.payload.engineStop.lastEngine, /Program Files\/Image-Line/);
  assert.doesNotMatch(spacePathSan.payload.where, /[`|]/);
  assert.doesNotMatch(spacePathSan.payload.stage, /[`|]/);
  assert.doesNotMatch(spacePathSan.payload.plugin, /[`|]/);
  assert.doesNotMatch(spacePathSan.payload.bundle.version, /[`|]/);
  assert.doesNotMatch(spacePathSan.payload.engineStop.stopLine, /[`|]/);
  assert.equal(spacePathSan.payload.pagePath, '/studio/project');
  assert.equal(
    sanitizeClientErrorPayload({ v: 1, kind: 'engine-error', message: 'C:/Users/Alice/Song.flp' }).payload.message,
    '<path>.flp',
  );
  assert.equal(
    sanitizeClientErrorPayload({ v: 1, kind: 'engine-error', message: '/home/alice/My Documents/Notes' }).payload.message,
    '<path>',
  );
  assert.equal(
    sanitizeClientErrorPayload({ v: 1, kind: 'engine-error', message: 'Ping @pycabbage and (@team-ops) from user@example.com' }).payload.message,
    'Ping at pycabbage and (at team-ops) from <email>',
  );
  assert.equal(
    sanitizeClientErrorPayload({ v: 1, kind: 'engine-error', message: 'Summer Vibes Final.flp' }).payload.message,
    '<file>.flp',
  );
  assert.equal(
    sanitizeClientErrorPayload({ v: 1, kind: 'engine-error', message: 'err', pagePath: '/studio/550e8400-e29b-41d4-a716-446655440000' }).payload.pagePath,
    '/studio/:id',
  );
  assert.equal(
    sanitizeClientErrorPayload({ v: 1, kind: 'engine-error', message: 'err', pagePath: '/home/alice/secret' }).payload.pagePath,
    null,
  );

  // 4. Deterministic 24-hex SHA-256 fingerprint (NEVER 32-hex)
  const pA = sanitizeClientErrorPayload({
    v: 1,
    kind: 'engine-trap',
    message: 'Trap at 0x1400ab12 2026-12-13T10:11:12Z 123e4567-e89b-12d3-a456-426614174000 count=98765 [import kernel32.dll!CreateFileW]',
    stack: ['at loadPlugin (/assets/main-Ab12Cd34.js?x=1:120:45)'],
    engineStop: { lastEngine: 'mem 123456', stopLine: '== stop: 0xdeadbeef [import kernel32.dll!CreateFileW]', abortKind: 'trap', memoryBytes: 100000 },
    plugin: 'Fruity NoteBook',
  }).payload;
  const pB = sanitizeClientErrorPayload({
    v: 1,
    kind: 'engine-trap',
    message: 'Trap at 0x9988ccdd 2026-12-14T22:33:44Z 987e6543-e21b-12d3-a456-426614174999 count=43210 [import kernel32.dll!CreateFileW]',
    stack: ['at loadPlugin (/assets/main-Zz99Yy88.js?x=2:999:11)'],
    engineStop: { lastEngine: 'mem 999999', stopLine: '== stop: 0x00112233 [import kernel32.dll!CreateFileW]', abortKind: 'trap', memoryBytes: 200000 },
    plugin: 'Fruity NoteBook',
  }).payload;
  const pDiffApi = sanitizeClientErrorPayload({
    ...pA,
    message: 'Trap at 0x1400ab12 [import user32.dll!CreateWindowExW]',
  }).payload;
  const pDiffPlugin = sanitizeClientErrorPayload({ ...pA, plugin: 'Fruity HTML NoteBook' }).payload;
  const fpA = await computeClientErrorFingerprint(pA);
  const fpB = await computeClientErrorFingerprint(pB);
  const fpDiffApi = await computeClientErrorFingerprint(pDiffApi);
  const fpDiffPlugin = await computeClientErrorFingerprint(pDiffPlugin);
  assert.match(fpA, /^[0-9a-f]{24}$/, 'fingerprint must be strictly 24 lowercase hex chars');
  assert.equal(fpA, fpB, 'volatile addresses/timestamps/UUIDs/chunk hashes/line:col/big counts must hash identically');
  assert.notEqual(fpA, fpDiffApi, '[import dll!Api] change must produce a different fingerprint');
  assert.notEqual(fpA, fpDiffPlugin, 'plugin change must produce a different fingerprint');
  const fpCode404 = await computeClientErrorFingerprint(
    sanitizeClientErrorPayload({ v: 1, kind: 'load-failed', message: 'HTTP failure code:404' }).payload,
  );
  const fpCode500 = await computeClientErrorFingerprint(
    sanitizeClientErrorPayload({ v: 1, kind: 'load-failed', message: 'HTTP failure code:500' }).payload,
  );
  assert.notEqual(fpCode404, fpCode500, 'line:col stripping must be restricted to stack frames so distinct message codes do not collide');
  const fpPlugin100 = await computeClientErrorFingerprint(
    sanitizeClientErrorPayload({ v: 1, kind: 'engine-error', message: 'init fail', plugin: 'Synth:100' }).payload,
  );
  const fpPlugin200 = await computeClientErrorFingerprint(
    sanitizeClientErrorPayload({ v: 1, kind: 'engine-error', message: 'init fail', plugin: 'Synth:200' }).payload,
  );
  assert.notEqual(fpPlugin100, fpPlugin200, 'line:col stripping must not collapse distinct numeric suffixes in plugin names');

  // 5. updateClientErrorStatsBlock updates ONLY delimited stats block in place
  const origBody = `Intro text\n\n${BRIDGE_CONFIG.clientErrorStatsStart}\nold\n${BRIDGE_CONFIG.clientErrorStatsEnd}\n\n## L-037 Spec\nKeep intact.`;
  const patchedBody = updateClientErrorStatsBlock(origBody, {
    fingerprint: fpA,
    count: 7,
    firstSeen: '2026-12-13T00:00:00.000Z',
    lastSeen: '2026-12-13T01:00:00.000Z',
    latestBuild: 'build-2',
  });
  assert.match(patchedBody, /^Intro text\n\n<!-- project-bridge:client-error-stats:start -->/);
  assert.match(patchedBody, /\| Occurrences \| 7 \|/);
  assert.match(patchedBody, /## L-037 Spec\nKeep intact\.$/);
  assert.equal(extractClientErrorFingerprint(`<!-- project-bridge:client-error fingerprint=${fpA} -->`), fpA);
  assert.equal(
    extractClientErrorFingerprint(`${'x'.repeat(300)}<!-- project-bridge:client-error fingerprint=${fpA} -->`),
    null,
    'fingerprint marker outside header must be ignored',
  );
  assert.deepEqual(
    parseClientErrorVerdict([]),
    { verdict: null, targetIssue: null },
    'empty trusted comments must return null verdict',
  );
  assert.deepEqual(
    parseClientErrorVerdict([
      { user: { type: 'User', login: 'untrusted' }, body: '<!-- harness-v2:client-error:verdict=not-planned -->' },
      { user: { type: 'Bot', login: BC.workerBotLogin }, body: '<!-- harness-v2:client-error:verdict=will-fix-at-other target=#777 -->' },
    ]),
    { verdict: 'will_fix_at_other_issues', targetIssue: 777 },
  );
  assert.deepEqual(
    parseClientErrorVerdict([
      { user: { type: 'Bot', login: BC.workerBotLogin }, body: '<!-- harness-v2:client-error:verdict=ready-for-fix target=#888 -->' },
    ]),
    { verdict: 'ready_for_fix', targetIssue: 888 },
  );
  assert.deepEqual(
    parseClientErrorVerdict([
      { user: { type: 'Bot', login: BC.workerBotLogin }, body: 'Reason: <!-- harness-v2:client-error:verdict=ready-for-fix target=#888 -->' },
    ]),
    { verdict: null, targetIssue: null },
    'mid-comment verdict markers must be ignored (start-anchored only)',
  );

  // 6. End-to-end RPC, kill-switch, KV dedup, 30m stats merge, REST fallback, will_fix_at_other_issues, not_planned, completed regression, burst cap, and Rule 8
  const origFetch = globalThis.fetch;
  try {
    const basePayload = {
      v: 1,
      kind: 'engine-trap',
      message: 'Plugin load trap in Fruity NoteBook',
      stack: ['at loadPlugin (/assets/main-Ab12Cd34.js:10:5)'],
      engineStop: { lastEngine: 'ss_vfs', stopLine: '== stop: trap 0x1000', abortKind: 'trap', memoryBytes: 1024 },
      plugin: 'Fruity NoteBook',
      bundle: { version: 'v1', sha: '1111111' },
    };

    // 6a. Kill switch ON skips all GitHub calls via ClientErrorBridge entrypoint
    let fetchHits = 0;
    globalThis.fetch = async () => {
      fetchHits++;
      throw new Error('must not call GitHub when kill switch is on');
    };
    const ksBridge = new ClientErrorBridge({}, makeEnv({ killSwitch: 'on' }));
    const ksRes = await ksBridge.reportClientError(basePayload);
    assert.equal(ksRes.ok, false, 'kill-switch must return non-ok retryable result so reports are never silently dropped (L-119)');
    assert.equal(ksRes.action, 'kill-switch');
    assert.equal(ksRes.retryable, true);
    assert.equal(ksRes.reason, 'kill-switch-enabled');
    assert.equal(fetchHits, 0);
    const unboundKsRes = await handleClientErrorReport(basePayload, { ...makeEnv(), KILL_SWITCH_KV: undefined });
    assert.equal(unboundKsRes.ok, false);
    assert.equal(unboundKsRes.action, 'kill-switch');
    assert.equal(unboundKsRes.retryable, true);
    assert.equal(fetchHits, 0);

    // 6b. Brand-new issue creation -> KV dedup within 30m -> in-place stats PATCH after 30m
    const stateKv = makeKv();
    const env = makeEnv({ stateKv });
    const restCalls = [];
    const liveIssues = new Map();
    const liveComments = new Map();
    let nextIssueNum = 2000;
    let nextCommentId = 9100;
    let searchOverride = null;
    let postIssueHook = null;
    globalThis.fetch = async (url, init = {}) => {
      const u = String(url);
      const method = (init.method ?? 'GET').toUpperCase();
      const body = init.body ? JSON.parse(String(init.body)) : undefined;
      restCalls.push({ method, u, body });
      if (u.endsWith('/access_tokens')) return Response.json({ token: 'ghs_test' });
      if (method === 'GET' && u.includes('/search/issues?q=')) {
        const parsedUrl = new URL(u);
        const q = decodeURIComponent(parsedUrl.searchParams.get('q') ?? '');
        if (searchOverride) return searchOverride(q, u);
        const fpMatch = /"fingerprint=([0-9a-f]{24})"/.exec(q);
        const openOnly = q.includes('is:open');
        const perPage = Math.min(100, Math.max(1, Number(parsedUrl.searchParams.get('per_page') ?? 100) || 100));
        const order = parsedUrl.searchParams.get('order') === 'desc' ? 'desc' : 'asc';
        const filtered = [...liveIssues.values()].filter((it) => {
          if (it.pull_request) return false;
          if (it.user?.login !== BC.botLogin) return false;
          if (openOnly && it.state !== 'open') return false;
          if (fpMatch && !String(it.body ?? '').includes(`fingerprint=${fpMatch[1]}`)) return false;
          return true;
        });
        filtered.sort((a, b) => (order === 'desc' ? b.number - a.number : a.number - b.number));
        return Response.json({
          total_count: filtered.length,
          incomplete_results: false,
          items: filtered.slice(0, perPage),
        });
      }
      if (method === 'POST' && u.endsWith(`/repos/${REPO}/issues`)) {
        const num = ++nextIssueNum;
        const issue = {
          number: num,
          state: 'open',
          state_reason: null,
          title: body.title,
          body: body.body,
          type: body.type ? { name: body.type } : null,
          created_at: '2026-12-13T10:00:00.000Z',
          updated_at: '2026-12-13T10:00:00.000Z',
          user: { login: BC.botLogin, type: 'Bot' },
        };
        liveIssues.set(num, issue);
        liveComments.set(num, []);
        if (postIssueHook) postIssueHook(issue);
        return Response.json(issue, { status: 201 });
      }
      const patchCommentM = /\/repos\/[^/]+\/[^/]+\/issues\/comments\/(\d+)$/.exec(u);
      if (method === 'PATCH' && patchCommentM) {
        const cid = Number(patchCommentM[1]);
        for (const list of liveComments.values()) {
          const hit = list.find((c) => c.id === cid);
          if (hit) {
            hit.body = body.body;
            return Response.json(hit);
          }
        }
        return new Response('not found', { status: 404 });
      }
      const commentsM = /\/repos\/[^/]+\/[^/]+\/issues\/(\d+)\/comments/.exec(u);
      if (commentsM) {
        const num = Number(commentsM[1]);
        const list = liveComments.get(num) ?? [];
        if (method === 'GET') return Response.json(list);
        if (method === 'POST') {
          const item = { id: ++nextCommentId, user: { login: BC.botLogin, type: 'Bot' }, body: body.body, created_at: '2026-12-13T11:00:00.000Z' };
          list.push(item);
          liveComments.set(num, list);
          return Response.json(item, { status: 201 });
        }
      }
      const issueM = /\/repos\/[^/]+\/[^/]+\/issues\/(\d+)$/.exec(u);
      if (issueM) {
        const num = Number(issueM[1]);
        const issue = liveIssues.get(num);
        if (!issue) return new Response('not found', { status: 404 });
        if (method === 'GET') return Response.json(issue);
        if (method === 'PATCH') {
          if (body.body !== undefined) issue.body = body.body;
          if (body.state !== undefined) issue.state = body.state;
          if (body.state_reason !== undefined) issue.state_reason = body.state_reason;
          return Response.json(issue);
        }
      }
      if (method === 'GET' && u.includes('/dependencies/blocking')) {
        return Response.json([]);
      }
      if (u.endsWith('/graphql')) {
        return Response.json({
          data: {
            addProjectV2ItemById: { item: { id: 'PVTI_1' } },
            updateProjectV2ItemFieldValue: { projectV2Item: { id: 'PVTI_1' } },
            repository: {
              issues: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] },
              pullRequests: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] },
            },
          },
        });
      }
      throw new Error(`unexpected fetch ${method} ${u}`);
    };

    const t0 = Date.parse('2026-12-13T10:00:00.000Z');
    const createdRes = await handleClientErrorReport(basePayload, env, { nowMs: t0 });
    assert.equal(createdRes.action, 'created');
    assert.equal(createdRes.issueNumber, 2001);
    const postCreate = restCalls.find((c) => c.method === 'POST' && c.u.endsWith('/issues'));
    assert.equal(postCreate.body.type, undefined, 'brand-new client-error issue MUST NOT set type: Task');
    assert.match(postCreate.body.body, new RegExp(`<!-- project-bridge:client-error fingerprint=${createdRes.fingerprint} -->`));
    assert.match(postCreate.body.body, /<!-- harness-v2:client-error-triage -->/);
    assert.equal(stateKv.meta.get(`client_error_fp_v1:${createdRes.fingerprint}`)?.expirationTtl, 2_592_000);
    assert.equal(restCalls.some((c) => c.u.endsWith('/graphql')), false, 'must NOT add brand-new client-error issue to Project #3');

    // Raw HTML & protocol-relative Markdown neutralization in created Issue body (- Message:, - Browser:, stack, and JSON fence)
    const xssRes = await handleClientErrorReport(
      {
        v: 1,
        kind: 'page-error',
        message: 'Crash <img src=//evil.example/p.png> ![x](//evil.example/p.png) ![](//evil.example/q.png) `tick`',
        stack: ['at render (//evil.example/bad.js:12:3)', 'at ext (chrome-extension://abcdef/content.js:4:1)'],
        browser: {
          name: 'Chrome <img src=//evil.example/b.png> ![b](//evil.example/b.png)',
          version: '132',
          os: 'Linux ![os](//evil.example/os.png)',
          arch: 'x86_64',
        },
        bundle: { version: 'v1', sha: '1111111' },
      },
      env,
      { nowMs: t0 + 1000 },
    );
    assert.equal(xssRes.ok, true);
    assert.equal(xssRes.action, 'created');
    const xssBody = String(liveIssues.get(xssRes.issueNumber)?.body ?? '');
    const xssSummary = xssBody.split('## Sanitized Error Payload')[0] ?? '';
    assert.equal(xssBody.includes('//evil.example'), false, 'protocol-relative //evil.example must be neutralized everywhere in Issue body');
    assert.equal(xssBody.includes('](//'), false, 'protocol-relative Markdown link/image must be neutralized everywhere in Issue body');
    assert.equal(xssBody.includes('<img'), false, 'raw <img HTML tag must be neutralized everywhere in Issue body');
    assert.equal(xssSummary.includes('!['), false, 'Markdown image syntax ![ must be escaped in unfenced summary');
    assert.match(xssSummary, /- Message: Crash &lt;img src=&lt;url&gt;&gt; \\!\\\[x\\\]\(&lt;url&gt;\) \\!\\\[\\\]\(&lt;url&gt;\) 'tick'/);
    assert.match(xssSummary, /- Browser: Chrome &lt;img src=&lt;url&gt;&gt; \\!\\\[b\\\]\(&lt;url&gt;\) 132 \(Linux \\!\\\[os\\\]\(&lt;url&gt;\) x86_64\)/);
    assert.match(xssSummary, /chrome-extension:\/\/<ext>\/content\.js:4:1/, 'extension scheme must remain preserved while protocol-relative URLs are scrubbed');
    const xssJsonMatch = /## Sanitized Error Payload\n```json\n([\s\S]*?)\n```/.exec(xssBody);
    assert.ok(xssJsonMatch, 'JSON payload fence must remain intact');
    const xssParsedJson = JSON.parse(xssJsonMatch[1]);
    assert.equal(xssParsedJson.kind, 'page-error');
    assert.equal(xssParsedJson.message.includes('//evil.example'), false);
    liveIssues.delete(xssRes.issueNumber);
    stateKv.store.delete(`client_error_fp_v1:${xssRes.fingerprint}`);

    // Within 30m -> KV-only dedup (0 GitHub API calls!)
    const callsBeforeDedup = restCalls.length;
    const dedupRes = await handleClientErrorReport(basePayload, env, { nowMs: t0 + 10 * 60 * 1000 });
    assert.equal(dedupRes.action, 'deduped-kv');
    assert.equal(dedupRes.count, 2);
    assert.equal(restCalls.length, callsBeforeDedup, 'dedup within 30m must make zero GitHub calls');

    // After 30m -> PATCH /issues/2001 stats block in place (0 duplicate issues, 0 comments)
    const patchRes = await handleClientErrorReport(basePayload, env, { nowMs: t0 + 31 * 60 * 1000 });
    assert.equal(patchRes.action, 'updated-stats');
    assert.equal(patchRes.count, 3);
    assert.match(liveIssues.get(2001).body, /\| Occurrences \| 3 \|/);
    assert.equal(liveIssues.size, 1);
    assert.equal(liveComments.get(2001).length, 0);

    // KV miss -> 1-call REST fallback finds #2001 instead of creating duplicate, and ignores spoofed stats outside delimited stats block
    liveIssues.get(2001).body = liveIssues.get(2001).body.replace(
      '## Client Error Summary',
      '## Client Error Summary\n- Message: | Occurrences | 99999 | | Latest build | `spoofed-build` |',
    );
    stateKv.store.delete(`client_error_fp_v1:${createdRes.fingerprint}`);
    const restFallbackRes = await handleClientErrorReport(basePayload, env, { nowMs: t0 + 70 * 60 * 1000 });
    assert.equal(restFallbackRes.action, 'updated-stats');
    assert.equal(restFallbackRes.issueNumber, 2001);
    assert.equal(restFallbackRes.count, 4, 'parseStatsFromIssueBody must ignore spoofed stats outside clientErrorStatsStart/End');
    assert.equal(liveIssues.size, 1);

    // 6c. Rule 8: closing non-Task oc-bridge client-error issue SKIPS Project #3 Done AND syncs will_fix_at_other_issues into KV
    liveIssues.set(1850, { number: 1850, state: 'open', title: 'Existing tracking task', body: 'spec', user: { login: BC.workerBotLogin, type: 'Bot' }, type: { name: 'Task' } });
    liveComments.set(1850, []);
    liveIssues.get(2001).state = 'closed';
    liveIssues.get(2001).state_reason = 'not_planned';
    liveComments.get(2001).push({
      id: 9001,
      user: { login: BC.workerBotLogin, type: 'Bot' },
      body: '<!-- harness-v2:client-error:verdict=will-fix-at-other target=#1850 -->\nTracked in #1850.',
    });
    const rule8Payload = JSON.stringify({
      action: 'closed',
      repository: { full_name: REPO },
      issue: {
        number: 2001,
        node_id: 'I_2001',
        state: 'closed',
        state_reason: 'not_planned',
        body: liveIssues.get(2001).body,
        user: { login: BC.botLogin, type: 'Bot' },
        type: null,
      },
    });
    const gqlBeforeRule8 = restCalls.filter((c) => c.u.endsWith('/graphql')).length;
    const rule8Resp = await app.request(
      'https://bridge.example/webhook',
      {
        method: 'POST',
        headers: {
          'x-github-event': 'issues',
          'x-github-delivery': 'del-r8-nontask',
          'x-hub-signature-256': signBody('hook-secret', rule8Payload),
        },
        body: rule8Payload,
      },
      env,
    );
    assert.equal(rule8Resp.status, 200);
    const rule8Json = await rule8Resp.json();
    assert.equal(rule8Json.results[0].actions[0].skipped, true);
    assert.equal(rule8Json.results[0].actions[0].reason, 'non-task-bridge-issue');
    assert.equal(rule8Json.results[0].actions[0].clientErrorSynced.verdict, 'will_fix_at_other_issues');
    assert.equal(rule8Json.results[0].actions[0].clientErrorSynced.targetIssue, 1850);
    assert.equal(restCalls.filter((c) => c.u.endsWith('/graphql')).length, gqlBeforeRule8, 'Rule 8 MUST NOT pollute Project #3 for non-Task oc-bridge issue');

    // 6d. will_fix_at_other_issues: open #1850 -> posts 1 merged note -> throttles within 60m -> patches same note after 60m -> closes #1850 -> stale suppressed -> new build refiles regression!
    const m1 = await handleClientErrorReport(basePayload, env, { nowMs: t0 + 80 * 60 * 1000 });
    assert.equal(m1.action, 'merged-target-updated');
    assert.equal(m1.targetIssue, 1850);
    assert.equal(liveComments.get(1850).length, 1);
    assert.match(liveComments.get(1850)[0].body, new RegExp(`<!-- project-bridge:client-error-merged fingerprint=${createdRes.fingerprint} from=#2001 -->`));
    const m2 = await handleClientErrorReport(basePayload, env, { nowMs: t0 + 95 * 60 * 1000 });
    assert.equal(m2.action, 'merged-target-throttled');
    assert.equal(liveComments.get(1850).length, 1);
    const m3 = await handleClientErrorReport(basePayload, env, { nowMs: t0 + 150 * 60 * 1000 });
    assert.equal(m3.action, 'merged-target-updated');
    assert.equal(liveComments.get(1850).length, 1, 'must PATCH existing occurrence note in place rather than spamming comments');
    assert.match(liveComments.get(1850)[0].body, /count=7/);
    liveIssues.get(1850).state = 'closed';
    const mStale = await handleClientErrorReport(basePayload, env, { nowMs: t0 + 220 * 60 * 1000 });
    assert.equal(mStale.action, 'suppressed-stale-build');
    const mReg = await handleClientErrorReport(
      { ...basePayload, bundle: { version: 'v2', sha: '2222222' } },
      env,
      { nowMs: t0 + 225 * 60 * 1000 },
    );
    assert.equal(mReg.action, 'refiled-regression');
    assert.equal(mReg.priorIssue, 2001);
    assert.equal(mReg.priorTargetIssue, 1850);
    assert.match(liveIssues.get(mReg.issueNumber).body, /Regression of: #2001 \(previously tracked in #1850\)/);

    // 6e. not_planned suppression: within 14d same build suppressed, after 14d same build suppressed, within 14d new build needs 3 hits, after 14d new build refiles on hit 1
    const npPayload = { ...basePayload, kind: 'page-error', message: 'Extension noise sample', plugin: null, engineStop: null, bundle: { version: 'v10', sha: 'aaaaaaa' } };
    const npCreated = await handleClientErrorReport(npPayload, env, { nowMs: t0 });
    assert.equal(npCreated.action, 'created');
    liveIssues.get(npCreated.issueNumber).state = 'closed';
    liveIssues.get(npCreated.issueNumber).state_reason = 'not_planned';
    liveComments.get(npCreated.issueNumber).push({
      id: 9500,
      user: { login: BC.workerBotLogin, type: 'Bot' },
      body: '<!-- harness-v2:client-error:verdict=not-planned category=browser_extension -->\nExtension only.',
    });
    const npClosePayload = JSON.stringify({
      action: 'closed',
      repository: { full_name: REPO },
      issue: {
        number: npCreated.issueNumber,
        node_id: `I_${npCreated.issueNumber}`,
        state: 'closed',
        state_reason: 'not_planned',
        body: liveIssues.get(npCreated.issueNumber).body,
        user: { login: BC.botLogin, type: 'Bot' },
        type: null,
      },
    });
    const npCloseResp = await app.request(
      'https://bridge.example/webhook',
      {
        method: 'POST',
        headers: {
          'x-github-event': 'issues',
          'x-github-delivery': 'del-r8-np',
          'x-hub-signature-256': signBody('hook-secret', npClosePayload),
        },
        body: npClosePayload,
      },
      env,
    );
    assert.equal(npCloseResp.status, 200);
    // Sync happened at Date.now(); pin suppressedUntil deterministically in KV for time-travel test
    const npKvKey = `client_error_fp_v1:${npCreated.fingerprint}`;
    const npKvObj = JSON.parse(stateKv.store.get(npKvKey));
    assert.equal(npKvObj.verdict, 'not_planned');
    npKvObj.suppressedUntil = new Date(t0 + 14 * 24 * 60 * 60 * 1000).toISOString();
    stateKv.store.set(npKvKey, JSON.stringify(npKvObj));

    assert.equal((await handleClientErrorReport(npPayload, env, { nowMs: t0 + 1000 })).action, 'suppressed-not-planned');
    assert.equal((await handleClientErrorReport(npPayload, env, { nowMs: t0 + 20 * 24 * 60 * 60 * 1000 })).action, 'suppressed-not-planned', 'same build stays suppressed even after 14d');
    const npNewBuild = { ...npPayload, bundle: { version: 'v11', sha: 'bbbbbbb' } };
    assert.equal((await handleClientErrorReport(npNewBuild, env, { nowMs: t0 + 2000 })).action, 'suppressed-not-planned', 'hit 1 on newer build within 14d suppressed');
    assert.equal((await handleClientErrorReport(npNewBuild, env, { nowMs: t0 + 3000 })).action, 'suppressed-not-planned', 'hit 2 on newer build within 14d suppressed');
    const npHit3 = await handleClientErrorReport(npNewBuild, env, { nowMs: t0 + 4000 });
    assert.equal(npHit3.action, 'refiled-regression', 'hit 3 on newer build refiles cleanly');

    // Reopened prior issue adoption (Round 17 Blocker #2): if prior closed/not_planned issue was manually reopened
    // while KV still records closed/not_planned (expired), newer-build report MUST adopt live open #prior instead of creating a duplicate!
    const reopenAdoptPayload = { ...basePayload, message: 'Reopened prior not_planned adoption test', bundle: { version: 'v12', sha: 'ccccccc' } };
    const reopenAdoptCreated = await handleClientErrorReport(reopenAdoptPayload, env, { nowMs: t0 + 21 * 24 * 60 * 60 * 1000 });
    assert.equal(reopenAdoptCreated.action, 'created');
    const reopenAdoptKvKey = `client_error_fp_v1:${reopenAdoptCreated.fingerprint}`;
    const reopenAdoptKvObj = JSON.parse(stateKv.store.get(reopenAdoptKvKey));
    reopenAdoptKvObj.issueState = 'closed';
    reopenAdoptKvObj.stateReason = 'not_planned';
    reopenAdoptKvObj.verdict = 'not_planned';
    reopenAdoptKvObj.suppressedUntil = new Date(t0 + 20 * 24 * 60 * 60 * 1000).toISOString();
    stateKv.store.set(reopenAdoptKvKey, JSON.stringify(reopenAdoptKvObj));
    // Live issue on GitHub is OPEN (manually reopened!)
    liveIssues.get(reopenAdoptCreated.issueNumber).state = 'open';
    const issuesBeforeReopenAdopt = liveIssues.size;
    const reopenAdoptRes = await handleClientErrorReport(
      { ...reopenAdoptPayload, bundle: { version: 'v13', sha: 'ddddddd' } },
      env,
      { nowMs: t0 + 22 * 24 * 60 * 60 * 1000 },
    );
    assert.equal(reopenAdoptRes.action, 'deduped-kv', 'reopened prior issue must be adopted instead of creating duplicate');
    assert.equal(reopenAdoptRes.issueNumber, reopenAdoptCreated.issueNumber);
    assert.equal(liveIssues.size, issuesBeforeReopenAdopt, 'zero duplicate issues may be created when prior issue is live-open');
    assert.equal(JSON.parse(stateKv.store.get(reopenAdoptKvKey)).issueState, 'open', 'KV state must be restored to open on adoption');
    // Post-14d expiry: hit 1 on a newer build refiles immediately (no 3-hit wait)
    const npExpiredPayload = { ...npPayload, message: 'Extension noise post-14d expiry check', bundle: { version: 'v20', sha: 'ddddddd' } };
    const npExpCreated = await handleClientErrorReport(npExpiredPayload, env, { nowMs: t0 });
    assert.equal(npExpCreated.action, 'created');
    liveIssues.get(npExpCreated.issueNumber).state = 'closed';
    liveIssues.get(npExpCreated.issueNumber).state_reason = 'not_planned';
    liveComments.get(npExpCreated.issueNumber).push({
      id: 9550,
      user: { login: BC.workerBotLogin, type: 'Bot' },
      body: '<!-- harness-v2:client-error:verdict=not-planned category=browser_extension -->\nExtension only.',
    });
    const npExpKvKey = `client_error_fp_v1:${npExpCreated.fingerprint}`;
    const npExpKv = JSON.parse(stateKv.store.get(npExpKvKey));
    npExpKv.issueState = 'closed';
    npExpKv.stateReason = 'not_planned';
    npExpKv.verdict = 'not_planned';
    npExpKv.suppressedUntil = new Date(t0 + 14 * 24 * 60 * 60 * 1000).toISOString();
    stateKv.store.set(npExpKvKey, JSON.stringify(npExpKv));
    const npExpRefile = await handleClientErrorReport(
      { ...npExpiredPayload, bundle: { version: 'v21', sha: 'eeeeeee' } },
      env,
      { nowMs: t0 + 15 * 24 * 60 * 60 * 1000 },
    );
    assert.equal(npExpRefile.action, 'refiled-regression', 'after 14d expiry, hit 1 on a newer build must refile immediately');

    // 6f. Promoted ready_for_fix -> separate oc-worker Task #2200: closing #E syncs ready_for_fix+targetIssue=#2200 without Project #3 pollution; open #2200 gets merged note, closed #2200 ignores stale build and refiles regression on new build
    liveIssues.set(2200, { number: 2200, state: 'open', title: 'Worker-authored fix Task', body: 'spec', user: { login: BC.workerBotLogin, type: 'Bot' }, type: { name: 'Task' } });
    liveComments.set(2200, []);
    liveIssues.get(npHit3.issueNumber).state = 'closed';
    liveIssues.get(npHit3.issueNumber).state_reason = 'not_planned';
    liveComments.get(npHit3.issueNumber).push({
      id: 9600,
      user: { login: BC.workerBotLogin, type: 'Bot' },
      body: '<!-- harness-v2:client-error:verdict=ready-for-fix target=#2200 -->\nPromoted to tracked Task #2200.',
    });
    const rfClosePayload = JSON.stringify({
      action: 'closed',
      repository: { full_name: REPO },
      issue: {
        number: npHit3.issueNumber,
        node_id: `I_${npHit3.issueNumber}`,
        state: 'closed',
        state_reason: 'not_planned',
        body: liveIssues.get(npHit3.issueNumber).body,
        user: { login: BC.botLogin, type: 'Bot' },
        type: null,
      },
    });
    const gqlBeforeRfClose = restCalls.filter((c) => c.u.endsWith('/graphql')).length;
    const rfCloseResp = await app.request(
      'https://bridge.example/webhook',
      {
        method: 'POST',
        headers: {
          'x-github-event': 'issues',
          'x-github-delivery': 'del-r8-rf',
          'x-hub-signature-256': signBody('hook-secret', rfClosePayload),
        },
        body: rfClosePayload,
      },
      env,
    );
    assert.equal(rfCloseResp.status, 200);
    const rfCloseJson = await rfCloseResp.json();
    assert.equal(rfCloseJson.results[0].actions[0].skipped, true);
    assert.equal(rfCloseJson.results[0].actions[0].clientErrorSynced.verdict, 'ready_for_fix');
    assert.equal(rfCloseJson.results[0].actions[0].clientErrorSynced.targetIssue, 2200);
    assert.equal(restCalls.filter((c) => c.u.endsWith('/graphql')).length, gqlBeforeRfClose, 'closing oc-bridge #E must never pollute Project #3');
    const rfOpenRecurrence = await handleClientErrorReport(npNewBuild, env, { nowMs: t0 + 5000 });
    assert.equal(rfOpenRecurrence.action, 'merged-target-updated');
    assert.equal(rfOpenRecurrence.targetIssue, 2200);
    liveIssues.get(2200).state = 'closed';
    liveIssues.get(2200).state_reason = 'completed';
    assert.equal((await handleClientErrorReport(npNewBuild, env, { nowMs: t0 + 70 * 60 * 1000 })).action, 'suppressed-stale-build');
    const rfReg = await handleClientErrorReport(
      { ...npPayload, bundle: { version: 'v12', sha: 'ccccccc' } },
      env,
      { nowMs: t0 + 75 * 60 * 1000 },
    );
    assert.equal(rfReg.action, 'refiled-regression');
    assert.equal(rfReg.priorTargetIssue, 2200);

    // 6f-2. L-119 404 recovery (isolated bucket timestamps so earlier 10:00 bucket stays unsaturated)
    const delBucketT = t0 + 2 * 60 * 60 * 1000;
    const delOpenPayload = { ...basePayload, message: 'Deleted open report issue recovery test', bundle: { version: 'v30', sha: '3030303' } };
    const delOpenCreated = await handleClientErrorReport(delOpenPayload, env, { nowMs: delBucketT });
    assert.equal(delOpenCreated.action, 'created');
    liveIssues.delete(delOpenCreated.issueNumber);
    const delOpenRecovered = await handleClientErrorReport(delOpenPayload, env, { nowMs: delBucketT + 40 * 60 * 1000 });
    assert.equal(delOpenRecovered.ok, true, '404 on deleted open report issue must recover cleanly');
    assert.equal(delOpenRecovered.action, 'created');
    assert.notEqual(delOpenRecovered.issueNumber, delOpenCreated.issueNumber);

    const delTargetPayload = { ...basePayload, message: 'Deleted tracked target recovery test', bundle: { version: 'v31', sha: '3131313' } };
    const delTargetCreated = await handleClientErrorReport(delTargetPayload, env, { nowMs: delBucketT + 50 * 60 * 1000 });
    const delTargetKvKey = `client_error_fp_v1:${delTargetCreated.fingerprint}`;
    const delTargetState = JSON.parse(stateKv.store.get(delTargetKvKey));
    delTargetState.issueState = 'closed';
    delTargetState.verdict = 'will_fix_at_other_issues';
    delTargetState.targetIssue = 9999;
    delTargetState.lastGitHubSyncAt = null;
    stateKv.store.set(delTargetKvKey, JSON.stringify(delTargetState));
    liveIssues.get(delTargetCreated.issueNumber).state = 'closed';
    const delTargetRecovered = await handleClientErrorReport(delTargetPayload, env, { nowMs: delBucketT + 50 * 60 * 1000 + 5000 });
    assert.equal(delTargetRecovered.ok, true, '404 on deleted tracked target #9999 must clear stale target and refile cleanly');
    assert.equal(delTargetRecovered.action, 'refiled-regression');
    assert.equal(delTargetRecovered.priorTargetIssue, 9999);
    assert.equal(JSON.parse(stateKv.store.get(delTargetKvKey)).targetIssue, null, 'stale deleted targetIssue must be cleared in KV');

    // 6f-2b. Deleted target 404 rejected by burst cap must NOT pre-clear targetIssue in KV: retry in next bucket STILL recreates!
    const delCapPayload = { ...basePayload, message: 'Deleted target burst-capped retry test', bundle: { version: 'v32', sha: '3232323' } };
    const delCapCreated = await handleClientErrorReport(delCapPayload, env, { nowMs: delBucketT + 60 * 60 * 1000 });
    const delCapKvKey = `client_error_fp_v1:${delCapCreated.fingerprint}`;
    const delCapState = JSON.parse(stateKv.store.get(delCapKvKey));
    delCapState.issueState = 'closed';
    delCapState.verdict = 'will_fix_at_other_issues';
    delCapState.targetIssue = 9998;
    delCapState.lastGitHubSyncAt = null;
    stateKv.store.set(delCapKvKey, JSON.stringify(delCapState));
    liveIssues.get(delCapCreated.issueNumber).state = 'closed';
    const capT = Date.parse('2026-12-13T15:00:00.000Z');
    const capBucketKey = `client_error_window_v1:${Math.floor(capT / (10 * 60 * 1000))}`;
    stateKv.store.set(capBucketKey, '10');
    const delCapRejected = await handleClientErrorReport(delCapPayload, env, { nowMs: capT + 1000 });
    assert.equal(delCapRejected.ok, false);
    assert.equal(delCapRejected.action, 'rate-limited');
    assert.equal(delCapRejected.retryable, true);
    assert.equal(JSON.parse(stateKv.store.get(delCapKvKey)).targetIssue, 9998, 'rate-limited 404 recovery must keep targetIssue intact so retry does not wedge into suppressed-stale-build');
    const delCapRetried = await handleClientErrorReport(delCapPayload, env, { nowMs: capT + 10 * 60 * 1000 + 1000 });
    assert.equal(delCapRetried.ok, true, 'retry after burst cap reset must still recreate report for deleted target');
    assert.equal(delCapRetried.action, 'refiled-regression');
    assert.equal(delCapRetried.priorTargetIssue, 9998);
    assert.equal(JSON.parse(stateKv.store.get(delCapKvKey)).targetIssue, null);

    // 6f-2c. createClientErrorIssue KV put failure after POST /issues: retries 3x, returns non-ok retryable kv-sync-failed with issueNumber, and subsequent retry adopts created issue via REST without duplicate!
    const kvSyncPayload = { ...basePayload, message: 'Post-create KV put failure adoption test', bundle: { version: 'v33', sha: '3333333' } };
    const kvSyncFailKv = makeKv();
    let fpPutAttempts = 0;
    const origFpPut = kvSyncFailKv.put.bind(kvSyncFailKv);
    kvSyncFailKv.put = async (k, v, opts) => {
      if (k.startsWith('client_error_fp_v1:')) {
        fpPutAttempts++;
        throw new Error('transient KV put outage');
      }
      return origFpPut(k, v, opts);
    };
    const origSleepSync = bridgeRuntime.sleep;
    bridgeRuntime.sleep = async () => {};
    let kvSyncFailRes;
    try {
      kvSyncFailRes = await handleClientErrorReport(kvSyncPayload, makeEnv({ stateKv: kvSyncFailKv }), { nowMs: t0 });
    } finally {
      bridgeRuntime.sleep = origSleepSync;
    }
    assert.equal(fpPutAttempts, 3, 'createClientErrorIssue must retry KV put up to 3 bounded attempts');
    assert.equal(kvSyncFailRes.ok, false, 'post-create KV failure must NEVER return ok:true');
    assert.equal(kvSyncFailRes.action, 'kv-sync-failed');
    assert.equal(kvSyncFailRes.retryable, true);
    assert.equal(kvSyncFailRes.reason, 'kv-put-failed');
    assert.equal(typeof kvSyncFailRes.issueNumber, 'number');
    // Once KV recovers, retry adopts already-created issue via REST (zero duplicate issue created!)
    kvSyncFailKv.put = origFpPut;
    const issuesBeforeAdopt = liveIssues.size;
    const adoptedRes = await handleClientErrorReport(kvSyncPayload, makeEnv({ stateKv: kvSyncFailKv }), { nowMs: t0 + 2000 });
    assert.equal(adoptedRes.ok, true);
    assert.equal(adoptedRes.issueNumber, kvSyncFailRes.issueNumber, 'retry after kv-sync-failed must adopt existing issue without creating duplicate');
    assert.equal(liveIssues.size, issuesBeforeAdopt, 'zero duplicate issue created on retry after kv-sync-failed');
    // Same check for regression refile when KV still holds old closed issue #prior -> retry adopts newly created issue instead of duplicating!
    const regAdoptPayload = { ...basePayload, message: 'Regression post-create KV failure adoption test', bundle: { version: 'v34', sha: '3434343' } };
    const regAdoptKv = makeKv();
    const regAdoptEnv = makeEnv({ stateKv: regAdoptKv });
    const regInitial = await handleClientErrorReport(regAdoptPayload, regAdoptEnv, { nowMs: t0 });
    const regKvKey = `client_error_fp_v1:${regInitial.fingerprint}`;
    const regKvState = JSON.parse(regAdoptKv.store.get(regKvKey));
    regKvState.issueState = 'closed';
    regKvState.stateReason = 'completed';
    regKvState.verdict = 'ready_for_fix';
    regAdoptKv.store.set(regKvKey, JSON.stringify(regKvState));
    liveIssues.get(regInitial.issueNumber).state = 'closed';
    const origRegPut = regAdoptKv.put.bind(regAdoptKv);
    regAdoptKv.put = async (k, v, opts) => {
      if (k.startsWith('client_error_fp_v1:')) throw new Error('kv write failed on regression');
      return origRegPut(k, v, opts);
    };
    const origSleepReg = bridgeRuntime.sleep;
    bridgeRuntime.sleep = async () => {};
    let regFailRes;
    try {
      regFailRes = await handleClientErrorReport(
        { ...regAdoptPayload, bundle: { version: 'v35', sha: '3535353' } },
        regAdoptEnv,
        { nowMs: t0 + 1000 },
      );
    } finally {
      bridgeRuntime.sleep = origSleepReg;
    }
    assert.equal(regFailRes.ok, false);
    assert.equal(regFailRes.action, 'kv-sync-failed');
    assert.equal(regFailRes.retryable, true);
    assert.notEqual(regFailRes.issueNumber, regInitial.issueNumber);
    regAdoptKv.put = origRegPut;
    const issuesBeforeRegAdopt = liveIssues.size;
    const regAdopted = await handleClientErrorReport(
      { ...regAdoptPayload, bundle: { version: 'v35', sha: '3535353' } },
      regAdoptEnv,
      { nowMs: t0 + 2000 },
    );
    assert.equal(regAdopted.ok, true);
    assert.equal(regAdopted.issueNumber, regFailRes.issueNumber, 'regression retry after kv-sync-failed must adopt newly created open issue');
    assert.equal(liveIssues.size, issuesBeforeRegAdopt, 'zero duplicate regression issue created on retry');

    // 6f-2d. Unlimited-age Search API fallback (>100 other OPEN bridge issues), incomplete_results & total_count > items.length fail-closed, AND bidirectional post-POST reconciliation!
    for (let k = 0; k < 120; k++) {
      const fillerNum = 5000 + k;
      liveIssues.set(fillerNum, {
        number: fillerNum,
        state: 'open',
        title: `Filler open bridge report #${k}`,
        body: `<!-- project-bridge:client-error fingerprint=${String(k).padStart(24, '0')} -->`,
        user: { login: BC.botLogin, type: 'Bot' },
      });
    }
    const oldOpenPayload = { ...basePayload, message: 'Old open issue beyond 100-item open window', bundle: { version: 'v50', sha: '5050505' } };
    const oldOpenCreated = await handleClientErrorReport(oldOpenPayload, env, { nowMs: t0 + 4 * 60 * 60 * 1000 });
    assert.equal(oldOpenCreated.action, 'created');
    stateKv.store.delete(`client_error_fp_v1:${oldOpenCreated.fingerprint}`);
    const oldOpenFound = await handleClientErrorReport(oldOpenPayload, env, { nowMs: t0 + 5 * 60 * 60 * 1000 });
    assert.equal(oldOpenFound.ok, true, 'Search API fallback must find matching open issue even with >100 other open bridge issues');
    assert.equal(oldOpenFound.issueNumber, oldOpenCreated.issueNumber);

    // incomplete_results: true AND total_count > items.length (with incomplete_results: false) MUST both fail closed (dedup-search-failed, retryable: true) and NEVER create duplicates!
    const incPayload = { ...basePayload, message: 'Incomplete search fail-closed check', bundle: { version: 'v51', sha: '5151515' } };
    const issuesBeforeInc = liveIssues.size;
    searchOverride = () => Response.json({ total_count: 1, incomplete_results: true, items: [] });
    let incRes;
    try {
      incRes = await handleClientErrorReport(incPayload, env, { nowMs: t0 + 5 * 60 * 60 * 1000 });
    } finally {
      searchOverride = null;
    }
    assert.equal(incRes.ok, false);
    assert.equal(incRes.action, 'dedup-search-failed');
    assert.equal(incRes.retryable, true);
    assert.equal(liveIssues.size, issuesBeforeInc, 'incomplete search results must NEVER create a duplicate issue');

    const truncPayload = { ...basePayload, message: 'Truncated total_count > items.length fail-closed check', bundle: { version: 'v51b', sha: '5151516' } };
    const issuesBeforeTrunc = liveIssues.size;
    searchOverride = () =>
      Response.json({
        total_count: 101,
        incomplete_results: false,
        items: [{ number: 6001, state: 'open', body: 'unrelated', user: { login: BC.botLogin, type: 'Bot' } }],
      });
    let truncRes;
    try {
      truncRes = await handleClientErrorReport(truncPayload, env, { nowMs: t0 + 5 * 60 * 60 * 1000 });
    } finally {
      searchOverride = null;
    }
    assert.equal(truncRes.ok, false);
    assert.equal(truncRes.action, 'dedup-search-failed');
    assert.equal(truncRes.retryable, true);
    assert.equal(liveIssues.size, issuesBeforeTrunc, 'total_count > items.length ceiling breach must fail closed without creating duplicate');

    // Bidirectional best-effort post-create reconciliation (sequential mock; concurrent atomicity is documented as best-effort under Search eventual consistency):
    // (a) Higher creator #N sees lower open #W < #N -> closes #N as not_planned, updates KV to #W, returns deduped-race!
    const racePayload = { ...basePayload, message: 'Post-create reconciliation (sequential mock) lower winner test', bundle: { version: 'v52', sha: '5252525' } };
    const raceFp = (await handleClientErrorReport(racePayload, makeEnv(), { nowMs: t0 + 6 * 60 * 60 * 1000 })).fingerprint;
    for (const [k, v] of [...liveIssues.entries()]) {
      if (String(v.body ?? '').includes(raceFp)) liveIssues.delete(k);
    }
    const raceKv = makeKv();
    const raceEnv = makeEnv({ stateKv: raceKv });
    postIssueHook = (createdIssue) => {
      const lowerNum = createdIssue.number - 1;
      liveIssues.set(lowerNum, {
        ...createdIssue,
        number: lowerNum,
        state: 'open',
      });
      liveComments.set(lowerNum, []);
    };
    let raceRes;
    try {
      raceRes = await handleClientErrorReport(racePayload, raceEnv, { nowMs: t0 + 6 * 60 * 60 * 1000 });
    } finally {
      postIssueHook = null;
    }
    assert.equal(raceRes.ok, true);
    assert.equal(raceRes.action, 'deduped-race', 'higher-numbered concurrent bridge issue must reconcile into lower winner');
    assert.equal(raceRes.issueNumber, raceRes.closedDuplicate - 1);
    assert.equal(liveIssues.get(raceRes.closedDuplicate).state, 'closed', 'higher-numbered duplicate must be closed');
    assert.equal(liveIssues.get(raceRes.closedDuplicate).state_reason, 'not_planned');
    assert.equal(liveIssues.get(raceRes.issueNumber).state, 'open');
    assert.equal(JSON.parse(raceKv.store.get(`client_error_fp_v1:${raceFp}`)).issueNumber, raceRes.issueNumber);

    // (b) Lower creator #N sees higher-numbered open duplicate #H > #N -> keeps #N open & in KV, closes #H as not_planned!
    const highRacePayload = { ...basePayload, message: 'Bidirectional lower creator closes higher duplicate test', bundle: { version: 'v53', sha: '5353535' } };
    const highRaceKv = makeKv();
    const highRaceEnv = makeEnv({ stateKv: highRaceKv });
    let injectedHigherNum = null;
    postIssueHook = (createdIssue) => {
      injectedHigherNum = createdIssue.number + 1;
      nextIssueNum = Math.max(nextIssueNum, injectedHigherNum);
      liveIssues.set(injectedHigherNum, {
        ...createdIssue,
        number: injectedHigherNum,
        state: 'open',
      });
      liveComments.set(injectedHigherNum, []);
    };
    let highRaceRes;
    try {
      highRaceRes = await handleClientErrorReport(highRacePayload, highRaceEnv, { nowMs: t0 + 6 * 60 * 60 * 1000 + 5000 });
    } finally {
      postIssueHook = null;
    }
    assert.equal(highRaceRes.ok, true);
    assert.equal(highRaceRes.action, 'created');
    assert.deepEqual(highRaceRes.closedDuplicates, [injectedHigherNum], 'lower creator must close higher-numbered open duplicate');
    assert.equal(highRaceRes.count, 2);
    assert.equal(liveIssues.get(highRaceRes.issueNumber).state, 'open', 'lower winner must stay open');
    assert.equal(liveIssues.get(injectedHigherNum).state, 'closed', 'higher duplicate must be closed');
    assert.equal(liveIssues.get(injectedHigherNum).state_reason, 'not_planned');
    assert.ok(
      liveComments.get(injectedHigherNum).some((c) => c.body.includes(`Duplicate of #${highRaceRes.issueNumber}`)),
      'higher duplicate must record Duplicate of #<winner> comment',
    );
    assert.equal(JSON.parse(highRaceKv.store.get(`client_error_fp_v1:${highRaceRes.fingerprint}`)).issueNumber, highRaceRes.issueNumber);

    // 6f-3. seenBuildVersions isolation + fail-closed/reopen-safe syncClosedClientErrorToKv (isolated bucket timestamp):
    const staleKvBucketT = t0 + 7 * 60 * 60 * 1000;
    const staleKvPayload = { ...basePayload, message: 'Stale open KV new build regression test', bundle: { version: 'v40', sha: '4040404' } };
    const staleKvCreated = await handleClientErrorReport(staleKvPayload, env, { nowMs: staleKvBucketT });
    assert.equal(staleKvCreated.action, 'created');
    liveIssues.get(staleKvCreated.issueNumber).state = 'closed';
    liveIssues.get(staleKvCreated.issueNumber).state_reason = 'completed';
    const staleKvNewBuild = await handleClientErrorReport(
      { ...staleKvPayload, bundle: { version: 'v41', sha: '4141414' } },
      env,
      { nowMs: staleKvBucketT + 5 * 60 * 1000 },
    );
    assert.equal(staleKvNewBuild.action, 'refiled-regression', 'unseen build within 30m cooldown on stale-open KV must confirm live state and refile instead of poisoning seenBuildVersions');

    // (b) Reopened issue: Rule 8 close webhook must confirm live state === closed before writing issueState=closed to KV
    const reopenPayload = { ...basePayload, message: 'Reopened before close webhook test', bundle: { version: 'v42', sha: '4242424' } };
    const reopenCreated = await handleClientErrorReport(reopenPayload, env, { nowMs: t0 + 8 * 60 * 60 * 1000 });
    assert.equal(reopenCreated.action, 'created');
    const reopenWebhookBody = JSON.stringify({
      action: 'closed',
      repository: { full_name: REPO },
      issue: {
        number: reopenCreated.issueNumber,
        node_id: `I_${reopenCreated.issueNumber}`,
        state: 'closed',
        state_reason: 'not_planned',
        body: liveIssues.get(reopenCreated.issueNumber).body,
        user: { login: BC.botLogin, type: 'Bot' },
        type: null,
      },
    });
    const reopenResp = await app.request(
      'https://bridge.example/webhook',
      {
        method: 'POST',
        headers: {
          'x-github-event': 'issues',
          'x-github-delivery': 'del-r8-reopen',
          'x-hub-signature-256': signBody('hook-secret', reopenWebhookBody),
        },
        body: reopenWebhookBody,
      },
      env,
    );
    assert.equal(reopenResp.status, 200);
    const reopenJson = await reopenResp.json();
    assert.equal(reopenJson.results[0].actions[0].clientErrorSynced.reason, 'issue-reopened');
    assert.equal(JSON.parse(stateKv.store.get(`client_error_fp_v1:${reopenCreated.fingerprint}`)).issueState, 'open', 'reopened issue must stay open in KV');

    // (b2) Duplicate-close race: if KV switches to a newer winner issueNumber mid-flight, re-read before put skips with stale-issue-number!
    liveIssues.get(reopenCreated.issueNumber).state = 'closed';
    liveIssues.get(reopenCreated.issueNumber).state_reason = 'not_planned';
    let raceReadCount = 0;
    let racePutCount = 0;
    const raceSwapKv = {
      async get(k) {
        if (k === `client_error_fp_v1:${reopenCreated.fingerprint}`) {
          raceReadCount++;
          const base = JSON.parse(stateKv.store.get(k));
          return JSON.stringify(raceReadCount === 1 ? base : { ...base, issueNumber: 9999, issueState: 'open' });
        }
        return stateKv.store.get(k) ?? null;
      },
      async put() {
        racePutCount++;
      },
      async delete() {},
    };
    const raceCloseResp = await app.request(
      'https://bridge.example/webhook',
      {
        method: 'POST',
        headers: {
          'x-github-event': 'issues',
          'x-github-delivery': 'del-r8-race-swap',
          'x-hub-signature-256': signBody('hook-secret', reopenWebhookBody),
        },
        body: reopenWebhookBody,
      },
      makeEnv({ stateKv: raceSwapKv }),
    );
    assert.equal(raceCloseResp.status, 200);
    const raceCloseJson = await raceCloseResp.json();
    assert.equal(raceCloseJson.results[0].actions[0].clientErrorSynced.skipped, true);
    assert.equal(raceCloseJson.results[0].actions[0].clientErrorSynced.reason, 'stale-issue-number');
    assert.equal(raceCloseJson.results[0].actions[0].clientErrorSynced.trackedIssue, 9999);
    assert.equal(racePutCount, 0, 'duplicate close webhook must never overwrite a newer winner in KV');

    // (c) Failed KV write in syncClosedClientErrorToKv must return HTTP 500 + schedule waitUntil retry (never silent 200!)
    liveIssues.get(reopenCreated.issueNumber).state = 'closed';
    liveIssues.get(reopenCreated.issueNumber).state_reason = 'not_planned';
    const failPutKv = {
      async get(k) { return stateKv.store.get(k) ?? null; },
      async put() { throw new Error('kv write failed during close sync'); },
      async delete() {},
    };
    const origSleep = bridgeRuntime.sleep;
    bridgeRuntime.sleep = async () => {};
    const waitUntilPromises = [];
    try {
      const failCloseResp = await app.request(
        'https://bridge.example/webhook',
        {
          method: 'POST',
          headers: {
            'x-github-event': 'issues',
            'x-github-delivery': 'del-r8-kvfail',
            'x-hub-signature-256': signBody('hook-secret', reopenWebhookBody),
          },
          body: reopenWebhookBody,
        },
        makeEnv({ stateKv: failPutKv }),
        { waitUntil: (p) => waitUntilPromises.push(p) },
      );
      assert.equal(failCloseResp.status, 500, 'failed KV write in syncClosedClientErrorToKv must return HTTP 500');
      const failCloseJson = await failCloseResp.json();
      assert.equal(failCloseJson.ok, false);
      assert.equal(failCloseJson.retryScheduled, true, 'transient KV write failure in close-sync must schedule waitUntil retry');
      assert.equal(waitUntilPromises.length, 1);
      await Promise.all(waitUntilPromises);
    } finally {
      bridgeRuntime.sleep = origSleep;
    }

    // (d) Seen builds persistence across KV miss / 30d TTL expiry: issue opened on v1, hit on v2 while open -> Seen builds
    // persisted in delimited stats block -> after close + KV expiry, older seen build v1 is suppressed (NO false regression), while genuinely new v3 refiles!
    const seenHistT = t0 + 9 * 60 * 60 * 1000;
    const seenHistBase = { ...basePayload, message: 'Seen builds history persistence across KV TTL expiry', bundle: { version: 'v1', sha: '1111111' } };
    const seenHistCreated = await handleClientErrorReport(seenHistBase, env, { nowMs: seenHistT });
    assert.equal(seenHistCreated.action, 'created');
    assert.match(liveIssues.get(seenHistCreated.issueNumber).body, /\| Seen builds \| `v1` \|/);
    const seenHistV2 = await handleClientErrorReport(
      { ...seenHistBase, bundle: { version: 'v2', sha: '2222222' } },
      env,
      { nowMs: seenHistT + 5 * 60 * 1000 },
    );
    assert.equal(seenHistV2.ok, true);
    assert.equal(seenHistV2.action, 'updated-stats', 'new build on open issue must persist Seen builds into stats block immediately');
    assert.match(liveIssues.get(seenHistCreated.issueNumber).body, /\| Seen builds \| `v1, v2` \|/);
    liveIssues.get(seenHistCreated.issueNumber).state = 'closed';
    liveIssues.get(seenHistCreated.issueNumber).state_reason = 'completed';
    stateKv.store.delete(`client_error_fp_v1:${seenHistCreated.fingerprint}`);
    const seenHistOldV1AfterExpiry = await handleClientErrorReport(seenHistBase, env, { nowMs: seenHistT + 60 * 60 * 1000 });
    assert.equal(seenHistOldV1AfterExpiry.ok, true);
    assert.equal(seenHistOldV1AfterExpiry.action, 'suppressed-stale-build', 'older already-seen build v1 must NOT falsely refile after KV TTL expiry');
    const seenHistNewV3AfterExpiry = await handleClientErrorReport(
      { ...seenHistBase, bundle: { version: 'v3', sha: '3333333' } },
      env,
      { nowMs: seenHistT + 65 * 60 * 1000 },
    );
    assert.equal(seenHistNewV3AfterExpiry.ok, true);
    assert.equal(seenHistNewV3AfterExpiry.action, 'refiled-regression', 'genuinely unseen build v3 must still refile regression after KV TTL expiry');

    // (e) Dedup KV write failure on open-issue hit must return retryable kv-sync-failed (never silently lose counter/build updates!)
    const dedupKvFailRes = await handleClientErrorReport(
      { ...seenHistBase, bundle: { version: 'v3', sha: '3333333' } },
      makeEnv({ stateKv: failPutKv }),
      { nowMs: seenHistT + 66 * 60 * 1000 },
    );
    assert.equal(dedupKvFailRes.ok, false);
    assert.equal(dedupKvFailRes.action, 'kv-sync-failed');
    assert.equal(dedupKvFailRes.retryable, true);

    // (f) Bridge-authored Task issue close MUST also propagate transient syncClosedClientErrorToKv failure as HTTP 500 + waitUntil retry!
    const taskBridgeWebhookBody = JSON.stringify({
      action: 'closed',
      repository: { full_name: REPO },
      issue: {
        number: reopenCreated.issueNumber,
        node_id: `I_${reopenCreated.issueNumber}`,
        state: 'closed',
        state_reason: 'completed',
        body: liveIssues.get(reopenCreated.issueNumber).body,
        user: { login: BC.botLogin, type: 'Bot' },
        type: { name: 'Task' },
      },
    });
    const origFetchBeforeTaskClose = globalThis.fetch;
    const taskWaitUntil = [];
    bridgeRuntime.sleep = async () => {};
    globalThis.fetch = async (url, init = {}) => {
      const u = String(url);
      if (u.endsWith('/graphql')) {
        const parsed = JSON.parse(String(init.body ?? '{}'));
        if (String(parsed.query ?? '').includes('addProjectV2ItemById')) {
          return Response.json({ data: { addProjectV2ItemById: { item: { id: 'PVTI_TASK_BRIDGE' } } } });
        }
        return Response.json({ data: { updateProjectV2ItemFieldValue: { projectV2Item: { id: 'PVTI_TASK_BRIDGE' } } } });
      }
      return origFetchBeforeTaskClose(url, init);
    };
    try {
      const taskCloseFailResp = await app.request(
        'https://bridge.example/webhook',
        {
          method: 'POST',
          headers: {
            'x-github-event': 'issues',
            'x-github-delivery': 'del-r8-task-kvfail',
            'x-hub-signature-256': signBody('hook-secret', taskBridgeWebhookBody),
          },
          body: taskBridgeWebhookBody,
        },
        makeEnv({ stateKv: failPutKv }),
        { waitUntil: (p) => taskWaitUntil.push(p) },
      );
      assert.equal(taskCloseFailResp.status, 500, 'bridge-authored Task close must also propagate transient KV-sync failure as HTTP 500');
      const taskCloseJson = await taskCloseFailResp.json();
      assert.equal(taskCloseJson.retryScheduled, true);
      assert.equal(taskWaitUntil.length, 1);
      await Promise.all(taskWaitUntil);
    } finally {
      globalThis.fetch = origFetchBeforeTaskClose;
      bridgeRuntime.sleep = origSleep;
    }

    // 6g. Best-effort per-10m-bucket KV burst cap (sequential mock; concurrent KV get-then-put is best-effort); unbound/throwing KV returns distinct action "kv-unavailable" (retryable:true); REST error returns structured { ok: false, action: "error" }
    const unboundRes = await handleClientErrorReport(
      { v: 1, kind: 'engine-error', message: 'Unbound KV must fail closed' },
      { ...makeEnv(), BRIDGE_STATE_KV: undefined },
      { nowMs: t0 },
    );
    assert.equal(unboundRes.ok, false, 'missing BRIDGE_STATE_KV must return ok:false (never silently drop)');
    assert.equal(unboundRes.action, 'kv-unavailable');
    assert.equal(unboundRes.retryable, true);
    assert.equal(unboundRes.reason, 'kv-unavailable');
    const failingKvRes = await handleClientErrorReport(
      { v: 1, kind: 'engine-error', message: 'Failing KV must fail closed' },
      makeEnv({
        stateKv: {
          async get() { throw new Error('kv read outage'); },
          async put() { throw new Error('kv write outage'); },
          async delete() {},
        },
      }),
      { nowMs: t0 },
    );
    assert.equal(failingKvRes.ok, false, 'failing BRIDGE_STATE_KV must return ok:false (never silently drop)');
    assert.equal(failingKvRes.action, 'kv-unavailable');
    assert.equal(failingKvRes.retryable, true);
    assert.equal(failingKvRes.reason, 'kv-unavailable');

    const burstKv = makeKv();
    const burstEnv = makeEnv({ stateKv: burstKv });
    const burstT = Date.parse('2026-12-13T12:00:00.000Z');
    for (let i = 0; i < 10; i++) {
      const r = await handleClientErrorReport(
        { v: 1, kind: 'load-failed', message: `Unique asset failure #${i}`, stack: [`at fn${i} (/assets/w.js:1:1)`] },
        burstEnv,
        { nowMs: burstT + i * 1000 },
      );
      assert.equal(r.ok, true);
      assert.equal(r.action, 'created', `burst item ${i} should be created`);
    }
    const capped = await handleClientErrorReport(
      { v: 1, kind: 'load-failed', message: 'Unique asset failure #10', stack: ['at fn10 (/assets/w.js:1:1)'] },
      burstEnv,
      { nowMs: burstT + 11_000 },
    );
    assert.equal(capped.ok, false, 'burst-capped report must return ok:false retryable:true (never silently drop)');
    assert.equal(capped.action, 'rate-limited');
    assert.equal(capped.retryable, true);
    assert.equal(capped.reason, 'burst-cap');
    const nextBucket = await handleClientErrorReport(
      { v: 1, kind: 'load-failed', message: 'Unique asset failure #11', stack: ['at fn11 (/assets/w.js:1:1)'] },
      burstEnv,
      { nowMs: burstT + 10 * 60 * 1000 + 1000 },
    );
    assert.equal(nextBucket.action, 'created', 'next 10-minute window resets burst cap');

    // 6h. Bridge-closed concurrent duplicates must NEVER become authoritative not_planned verdicts (KV miss, close-sync, and open->closed transition),
    //     and spoofed non-bot duplicate comments must NEVER override a real not_planned closure.
    const dupBucketT = t0 + 11 * 60 * 60 * 1000;
    const dupPayload = { ...basePayload, message: 'Canonical completed winner vs higher bridge-closed duplicate', bundle: { version: 'v50', sha: '5050505' } };
    const dupWinner = await handleClientErrorReport(dupPayload, env, { nowMs: dupBucketT });
    assert.equal(dupWinner.action, 'created');
    const winnerNum = dupWinner.issueNumber;
    liveIssues.get(winnerNum).state = 'closed';
    liveIssues.get(winnerNum).state_reason = 'completed';
    liveIssues.get(winnerNum).closed_at = new Date(dupBucketT + 60_000).toISOString();
    const higherDupNum = ++nextIssueNum;
    liveIssues.set(higherDupNum, {
      number: higherDupNum,
      state: 'closed',
      state_reason: 'not_planned',
      title: liveIssues.get(winnerNum).title,
      body: liveIssues.get(winnerNum).body,
      user: { login: BC.botLogin, type: 'Bot' },
      created_at: new Date(dupBucketT + 1000).toISOString(),
      updated_at: new Date(dupBucketT + 120_000).toISOString(),
      closed_at: new Date(dupBucketT + 120_000).toISOString(),
    });
    liveComments.set(higherDupNum, [
      {
        id: nextCommentId++,
        user: { login: BC.botLogin, type: 'Bot' },
        body: `${BC.clientErrorDuplicatePrefix}target=#${winnerNum} -->\nDuplicate of #${winnerNum} (reconciled concurrent creation).`,
      },
    ]);
    // Also add an even higher legacy plain-text bridge duplicate without the hidden marker
    const legacyDupNum = ++nextIssueNum;
    liveIssues.set(legacyDupNum, {
      ...liveIssues.get(higherDupNum),
      number: legacyDupNum,
    });
    liveComments.set(legacyDupNum, [
      {
        id: nextCommentId++,
        user: { login: BC.botLogin, type: 'Bot' },
        body: `Duplicate of #${winnerNum} (reconciled concurrent creation).`,
      },
    ]);
    // (a) Under KV miss, hydrateClientErrorStateFromRest skips both bridge-closed duplicates and hydrates canonical completed winner -> new build refiles immediately!
    stateKv.store.delete(`client_error_fp_v1:${dupWinner.fingerprint}`);
    const dupNewBuildRes = await handleClientErrorReport(
      { ...dupPayload, bundle: { version: 'v51', sha: '5151515' } },
      env,
      { nowMs: dupBucketT + 10 * 60 * 1000 },
    );
    assert.equal(dupNewBuildRes.ok, true);
    assert.equal(dupNewBuildRes.action, 'refiled-regression', 'KV miss with completed winner + higher bridge-closed not_planned duplicates must refile regression instead of 14d suppression');
    assert.equal(dupNewBuildRes.priorIssue, winnerNum, 'hydrated priorIssue must be canonical completed winner, not higher duplicate');

    // (b) syncClosedClientErrorToKv skips bridge-authored duplicate closure with 0 KV writes (even when KV is empty!)
    let dupSyncPuts = 0;
    const emptyDupKv = {
      async get() { return null; },
      async put() { dupSyncPuts++; },
      async delete() {},
    };
    const dupCloseWebhookBody = JSON.stringify({
      action: 'closed',
      repository: { full_name: REPO },
      issue: {
        number: higherDupNum,
        node_id: `I_${higherDupNum}`,
        state: 'closed',
        state_reason: 'not_planned',
        body: liveIssues.get(higherDupNum).body,
        user: { login: BC.botLogin, type: 'Bot' },
        type: null,
      },
    });
    const dupCloseResp = await app.request(
      'https://bridge.example/webhook',
      {
        method: 'POST',
        headers: {
          'x-github-event': 'issues',
          'x-github-delivery': 'del-r8-dup-closure',
          'x-hub-signature-256': signBody('hook-secret', dupCloseWebhookBody),
        },
        body: dupCloseWebhookBody,
      },
      makeEnv({ stateKv: emptyDupKv }),
    );
    assert.equal(dupCloseResp.status, 200);
    const dupCloseJson = await dupCloseResp.json();
    assert.equal(dupCloseJson.results[0].actions[0].clientErrorSynced.skipped, true);
    assert.equal(dupCloseJson.results[0].actions[0].clientErrorSynced.synced, false);
    assert.equal(dupCloseJson.results[0].actions[0].clientErrorSynced.reason, 'duplicate-closure');
    assert.equal(dupCloseJson.results[0].actions[0].clientErrorSynced.duplicateOf, winnerNum);
    assert.equal(dupSyncPuts, 0, 'bridge-closed duplicate webhook must NEVER write to KV');

    // (c) Open->closed KV transition pointing at a bridge-closed duplicate rehydrates canonical winner instead of synthesizing not_planned
    const openDupPayload = { ...basePayload, message: 'Open KV pointing at bridge-closed duplicate adopts canonical winner', bundle: { version: 'v52', sha: '5252525' } };
    const openDupCanon = await handleClientErrorReport(openDupPayload, env, { nowMs: dupBucketT + 20 * 60 * 1000 });
    assert.equal(openDupCanon.action, 'created');
    liveIssues.get(openDupCanon.issueNumber).state = 'closed';
    liveIssues.get(openDupCanon.issueNumber).state_reason = 'completed';
    const staleOpenDupNum = ++nextIssueNum;
    liveIssues.set(staleOpenDupNum, {
      number: staleOpenDupNum,
      state: 'closed',
      state_reason: 'not_planned',
      title: liveIssues.get(openDupCanon.issueNumber).title,
      body: liveIssues.get(openDupCanon.issueNumber).body,
      user: { login: BC.botLogin, type: 'Bot' },
      created_at: new Date(dupBucketT + 20 * 60 * 1000).toISOString(),
      updated_at: new Date(dupBucketT + 21 * 60 * 1000).toISOString(),
      closed_at: new Date(dupBucketT + 21 * 60 * 1000).toISOString(),
    });
    liveComments.set(staleOpenDupNum, [
      {
        id: nextCommentId++,
        user: { login: BC.botLogin, type: 'Bot' },
        body: `${BC.clientErrorDuplicatePrefix}target=#${openDupCanon.issueNumber} -->\nDuplicate of #${openDupCanon.issueNumber} (reconciled concurrent creation).`,
      },
    ]);
    stateKv.store.set(
      `client_error_fp_v1:${openDupCanon.fingerprint}`,
      JSON.stringify({
        ...JSON.parse(stateKv.store.get(`client_error_fp_v1:${openDupCanon.fingerprint}`)),
        issueNumber: staleOpenDupNum,
        issueState: 'open',
      }),
    );
    const adoptCanonRes = await handleClientErrorReport(
      { ...openDupPayload, bundle: { version: 'v53', sha: '5353535' } },
      env,
      { nowMs: dupBucketT + 25 * 60 * 1000 },
    );
    assert.equal(adoptCanonRes.ok, true);
    assert.equal(adoptCanonRes.action, 'refiled-regression', 'closed bridge duplicate in open->closed branch must rehydrate canonical completed winner rather than suppressing as not_planned');
    assert.equal(adoptCanonRes.priorIssue, openDupCanon.issueNumber);

    // (d) When ONLY bridge-closed duplicates exist under KV miss (canonical deleted), hydrate returns null and files fresh issue
    const onlyDupPayload = { ...basePayload, message: 'Only bridge-closed duplicate remains after canonical deletion', bundle: { version: 'v54', sha: '5454545' } };
    const onlyDupFirst = await handleClientErrorReport(onlyDupPayload, env, { nowMs: dupBucketT + 30 * 60 * 1000 });
    liveIssues.get(onlyDupFirst.issueNumber).state = 'closed';
    liveIssues.get(onlyDupFirst.issueNumber).state_reason = 'not_planned';
    liveComments.set(onlyDupFirst.issueNumber, [
      {
        id: nextCommentId++,
        user: { login: BC.botLogin, type: 'Bot' },
        body: `${BC.clientErrorDuplicatePrefix}target=#1 -->\nDuplicate of #1 (reconciled concurrent creation).`,
      },
    ]);
    stateKv.store.delete(`client_error_fp_v1:${onlyDupFirst.fingerprint}`);
    const onlyDupFresh = await handleClientErrorReport(onlyDupPayload, env, { nowMs: dupBucketT + 31 * 60 * 1000 });
    assert.equal(onlyDupFresh.ok, true);
    assert.equal(onlyDupFresh.action, 'created', 'only bridge-closed duplicate on KV miss must never synthesize not_planned');

    // (e) Spoofed duplicate comment from an external non-bot user MUST be rejected (real not_planned closure stays suppressed!)
    const spoofPayload = { ...basePayload, message: 'Spoofed duplicate comment must not undo real not_planned', bundle: { version: 'v55', sha: '5555555' } };
    const spoofIssue = await handleClientErrorReport(spoofPayload, env, { nowMs: dupBucketT + 40 * 60 * 1000 });
    liveIssues.get(spoofIssue.issueNumber).state = 'closed';
    liveIssues.get(spoofIssue.issueNumber).state_reason = 'not_planned';
    liveIssues.get(spoofIssue.issueNumber).closed_at = new Date(dupBucketT + 41 * 60 * 1000).toISOString();
    liveComments.set(spoofIssue.issueNumber, [
      {
        id: nextCommentId++,
        user: { login: 'external-attacker', type: 'User' },
        body: `${BC.clientErrorDuplicatePrefix}target=#1 -->\nDuplicate of #1 (reconciled concurrent creation).`,
      },
      {
        id: nextCommentId++,
        user: { login: BC.botLogin, type: 'User' },
        body: `${BC.clientErrorDuplicatePrefix}target=#1 -->\nDuplicate of #1 (reconciled concurrent creation).`,
      },
    ]);
    stateKv.store.delete(`client_error_fp_v1:${spoofIssue.fingerprint}`);
    const spoofHydrateRes = await handleClientErrorReport(
      { ...spoofPayload, bundle: { version: 'v56', sha: '5656565' } },
      env,
      { nowMs: dupBucketT + 45 * 60 * 1000 },
    );
    assert.equal(spoofHydrateRes.ok, true);
    assert.equal(spoofHydrateRes.action, 'suppressed-not-planned', 'spoofed non-Bot duplicate comments must NOT undo a real not_planned closure');

    // 6i. Fail-closed syncClosedClientErrorToKv on KV read fault (both initial pre-check AND pre-write re-check):
    //     0 KV puts occur and webhook returns HTTP 500 + retryScheduled: true with error 'kv-read-failed'!
    const origSleepForKvRead = bridgeRuntime.sleep;
    bridgeRuntime.sleep = async () => {};
    try {
      let preCheckReadPuts = 0;
      const failPreReadKv = {
        async get() { throw new Error('kv pre-check read outage'); },
        async put() { preCheckReadPuts++; },
        async delete() {},
      };
      const preReadWaitUntil = [];
      const preReadResp = await app.request(
        'https://bridge.example/webhook',
        {
          method: 'POST',
          headers: {
            'x-github-event': 'issues',
            'x-github-delivery': 'del-r8-kv-preread-fail',
            'x-hub-signature-256': signBody('hook-secret', reopenWebhookBody),
          },
          body: reopenWebhookBody,
        },
        makeEnv({ stateKv: failPreReadKv }),
        { waitUntil: (p) => preReadWaitUntil.push(p) },
      );
      assert.equal(preReadResp.status, 500, 'KV read fault on syncClosedClientErrorToKv pre-check must return HTTP 500');
      const preReadJson = await preReadResp.json();
      assert.equal(preReadJson.ok, false);
      assert.equal(preReadJson.retryScheduled, true);
      assert.equal(preReadJson.results[0].actions[0].clientErrorSynced.error, 'kv-read-failed');
      assert.equal(preReadJson.results[0].actions[0].clientErrorSynced.retryable, true);
      assert.equal(preCheckReadPuts, 0, 'KV read fault on pre-check must perform 0 KV puts');
      await Promise.all(preReadWaitUntil);

      let recheckReadCount = 0;
      let recheckReadPuts = 0;
      const failRecheckReadKv = {
        async get(k) {
          if (k === `client_error_fp_v1:${reopenCreated.fingerprint}`) {
            recheckReadCount++;
            if (recheckReadCount === 1) return stateKv.store.get(k) ?? null;
            throw new Error('kv pre-write re-check read outage');
          }
          return stateKv.store.get(k) ?? null;
        },
        async put() { recheckReadPuts++; },
        async delete() {},
      };
      const recheckWaitUntil = [];
      const recheckResp = await app.request(
        'https://bridge.example/webhook',
        {
          method: 'POST',
          headers: {
            'x-github-event': 'issues',
            'x-github-delivery': 'del-r8-kv-recheck-fail',
            'x-hub-signature-256': signBody('hook-secret', reopenWebhookBody),
          },
          body: reopenWebhookBody,
        },
        makeEnv({ stateKv: failRecheckReadKv }),
        { waitUntil: (p) => recheckWaitUntil.push(p) },
      );
      assert.equal(recheckResp.status, 500, 'KV read fault on syncClosedClientErrorToKv pre-write re-check must return HTTP 500');
      const recheckJson = await recheckResp.json();
      assert.equal(recheckJson.ok, false);
      assert.equal(recheckJson.retryScheduled, true);
      assert.equal(recheckJson.results[0].actions[0].clientErrorSynced.error, 'kv-read-failed');
      assert.equal(recheckJson.results[0].actions[0].clientErrorSynced.retryable, true);
      assert.equal(recheckReadPuts, 0, 'KV read fault on pre-write re-check must perform 0 KV puts');
      assert.ok(recheckReadCount >= 2, 'must exercise the second pre-write KV re-check read');
      await Promise.all(recheckWaitUntil);
    } finally {
      bridgeRuntime.sleep = origSleepForKvRead;
    }

    // Structured error boundary on GitHub failure (never rejects ClientErrorBridge RPC; transient 500 marks retryable: true, permanent 403 does not)
    const origSleepForErrBoundary = bridgeRuntime.sleep;
    bridgeRuntime.sleep = async () => {};
    try {
      globalThis.fetch = async () => new Response('boom', { status: 500 });
      const errBridge = new ClientErrorBridge({}, makeEnv());
      const errRes = await errBridge.reportClientError({ v: 1, kind: 'boot-exception', message: 'Upstream 500 test' });
      assert.equal(errRes.ok, false);
      assert.equal(errRes.action, 'error');
      assert.equal(errRes.retryable, true, 'transient GitHub 500 must be marked retryable: true');
      assert.equal(typeof errRes.reason, 'string');
      globalThis.fetch = async () => new Response('forbidden', { status: 403 });
      const permErrRes = await errBridge.reportClientError({ v: 1, kind: 'boot-exception', message: 'Upstream 403 test' });
      assert.equal(permErrRes.ok, false);
      assert.equal(permErrRes.action, 'error');
      assert.equal(permErrRes.retryable, undefined, 'permanent GitHub 403 must not be marked retryable');
    } finally {
      bridgeRuntime.sleep = origSleepForErrBoundary;
    }
  } finally {
    globalThis.fetch = origFetch;
  }
});

test('project-bridge FT-2 (H-03, H-05, H-12): passive multi-step waitUntil backoff, setProjectStatus itemId preservation & unset-status repair, L-115 observation-only expiredReadyRuns, and KV unprocessedCount persistence', async () => {
  assert.deepEqual([...WEBHOOK_WAIT_UNTIL_RETRY_DELAYS_MS], [15_000, 30_000, 60_000]);
  assert.equal(MAX_RESUME_TICKS, 10);

  const origFetch = globalThis.fetch;
  const origSleep = bridgeRuntime.sleep;
  const sleeps = [];
  bridgeRuntime.sleep = async (ms) => {
    sleeps.push(ms);
  };

  const mkCtx = () => {
    const pending = [];
    return {
      pending,
      ctx: {
        waitUntil: (p) => pending.push(p),
        passThroughOnException: () => {},
      },
    };
  };
  const sendWithCtx = async (env, event, payload, ctx) => {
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
      ctx,
    );
    return { status: res.status, json: await res.json() };
  };
  const mkNodeWithItemId = (opts = {}) => {
    const node = mkBridgeNode(opts);
    if (node.projectItems.nodes.length > 0) {
      node.projectItems.nodes[0].id = opts.itemId ?? `PVTI_I_${node.number}`;
    }
    return node;
  };
  const mkUnsetStatusNode = (opts = {}) => {
    const node = mkBridgeNode({ ...opts, status: null });
    node.projectItems = {
      pageInfo: { hasNextPage: false, endCursor: null },
      nodes: [
        {
          id: opts.itemId ?? `PVTI_UNSET_${node.number}`,
          isArchived: opts.isArchived ?? false,
          project: { id: BC.projectId },
          fieldValueByName: null,
        },
      ],
    };
    return node;
  };
  const waitUntilSleeps = () => sleeps.filter((ms) => WEBHOOK_WAIT_UNTIL_RETRY_DELAYS_MS.includes(ms));
  const nowIso = new Date().toISOString();
  const env = mkTestEnv('ft2-secret');

  try {
    // 1. H-03a: Multi-step waitUntil backoff on passive set-status (fails initial + attempt 1 at +15s, recovers on attempt 2 at +30s, never sleeps +60s)
    {
      sleeps.length = 0;
      let statusMutations = 0;
      const calls = [];
      globalThis.fetch = mkBridgeFetch(calls, {
        graphql: (q, v) => {
          if (q.includes('node(id: $id)')) {
            return gJson({
              node: mkNodeWithItemId({
                number: 2101,
                status: 'Ready',
                comments: [botCmt(nowIso, W_BOT, `${BC.startedMarker} run`)],
              }),
            });
          }
          if (q.includes('updateProjectV2ItemFieldValue')) {
            statusMutations++;
            if (statusMutations <= 8) return new Response('service unavailable', { status: 503 });
            return gJson({ updateProjectV2ItemFieldValue: { projectV2Item: { id: v.item } } });
          }
          return undefined;
        },
      });
      const { pending, ctx } = mkCtx();
      const res = await sendWithCtx(
        env,
        'issue_comment',
        {
          ...mkCmtEv({ login: BC.workerBotLogin, type: 'Bot' }, `${BC.startedMarker} run`, { created_at: nowIso }),
          issue: { number: 2101, node_id: 'I_2101', state: 'open' },
        },
        ctx,
      );
      assert.deepEqual([res.status, res.json.ok, res.json.retryScheduled, pending.length], [500, false, true, 1]);
      await Promise.all(pending);
      assert.deepEqual(waitUntilSleeps(), [15_000, 30_000], 'must retry at +15s, recover at +30s, and skip +60s');
      assert.equal(statusMutations, 9, 'initial (4) + attempt 1 (4) + attempt 2 success (1)');
    }

    // 2. H-03b: Persistent transient failure runs all 3 bounded waitUntil delays [15s, 30s, 60s] and stops without looping; permanent 422 on attempt 1 aborts immediately
    {
      sleeps.length = 0;
      const { pending, ctx } = mkCtx();
      globalThis.fetch = mkBridgeFetch([], {
        graphql: (q) => (q.includes('node(id: $id)') ? new Response('down', { status: 503 }) : undefined),
      });
      const res = await sendWithCtx(
        env,
        'issue_comment',
        mkCmtEv({ login: BC.workerBotLogin, type: 'Bot' }, `${BC.startedMarker} run`, { created_at: nowIso }),
        ctx,
      );
      assert.deepEqual([res.status, res.json.ok, res.json.retryScheduled, pending.length], [500, false, true, 1]);
      await Promise.all(pending);
      assert.equal(pending.length, 1);
      assert.deepEqual(waitUntilSleeps(), [15_000, 30_000, 60_000]);

      sleeps.length = 0;
      let callsCount = 0;
      const { pending: pPerm, ctx: ctxPerm } = mkCtx();
      globalThis.fetch = mkBridgeFetch([], {
        graphql: (q) => {
          if (q.includes('node(id: $id)')) {
            callsCount++;
            return callsCount <= 4 ? new Response('temp', { status: 503 }) : new Response('bad request', { status: 422 });
          }
          return undefined;
        },
      });
      const rPerm = await sendWithCtx(
        env,
        'issue_comment',
        mkCmtEv({ login: BC.workerBotLogin, type: 'Bot' }, `${BC.startedMarker} run`, { created_at: nowIso }),
        ctxPerm,
      );
      assert.deepEqual([rPerm.status, rPerm.json.retryScheduled, pPerm.length], [500, true, 1]);
      await Promise.all(pPerm);
      assert.deepEqual(waitUntilSleeps(), [15_000], 'permanent 422 on attempt 1 must stop further backoff steps');
    }

    // 3. H-03c: Passive actions requeue-unmerged-pr-issue & close-orphan-pr-if-issue-closed recover via waitUntil (including kill-switch ON passive retry & partial Backlog->postComment recovery)
    {
      sleeps.length = 0;
      let statusDone = false;
      let commentFailOnce = true;
      const calls = [];
      globalThis.fetch = mkBridgeFetch(calls, {
        rest: (u, b) => {
          if (u.endsWith('/issues/2102/comments') && b !== undefined) {
            if (commentFailOnce) return new Response('unavailable', { status: 503 });
            return Response.json({ id: 9102 });
          }
          if (u.includes('/issues/2102/comments?since=') && b === undefined) return Response.json([]);
          return undefined;
        },
        graphql: (q, v) => {
          if (q.includes('issue(number: $number)')) {
            return gJson({
              repository: {
                issue: mkNodeWithItemId({
                  number: 2102,
                  status: statusDone ? 'Backlog' : 'In review',
                  comments: [botCmt(new Date(Date.now() - 200 * 60_000).toISOString(), B_BOT, BC.runMarker)],
                }),
              },
            });
          }
          if (q.includes('updateProjectV2ItemFieldValue')) {
            statusDone = true;
            return gJson({ updateProjectV2ItemFieldValue: { projectV2Item: { id: v.item } } });
          }
          if (q.includes('issues(states: OPEN')) return gJson({ repository: { issues: gPage([]) } });
          if (q.includes('pullRequests(states: OPEN')) return gJson({ repository: { pullRequests: gPage([]) } });
          return undefined;
        },
      });
      const { pending, ctx } = mkCtx();
      const origSleepInner = bridgeRuntime.sleep;
      bridgeRuntime.sleep = async (ms) => {
        sleeps.push(ms);
        if (ms === 15_000) commentFailOnce = false;
      };
      try {
        const res = await sendWithCtx(env, 'pull_request', mkPrEv('closed', 'agent/issue-2102', 'closed'), ctx);
        assert.deepEqual([res.status, res.json.ok, res.json.retryScheduled, pending.length], [500, false, true, 1]);
        await Promise.all(pending);
        assert.deepEqual(waitUntilSleeps(), [15_000]);
        assert.equal(postedCmt(calls, 2102)?.body?.body, BC.requeueMarker, 'requeue-unmerged-pr-issue must post requeueMarker on retry even after Backlog status was already written');
      } finally {
        bridgeRuntime.sleep = origSleepInner;
      }

      // close-orphan-pr-if-issue-closed under kill-switch ON: transient PATCH 503 schedules waitUntil and recovers passively (no PR comment)
      sleeps.length = 0;
      let patchAttempts = 0;
      let prClosed = false;
      const orphanCalls = [];
      const ksOnEnv = mkTestEnv('ft2-ks-on', async () => 'on');
      globalThis.fetch = mkBridgeFetch(orphanCalls, {
        rest: (u, b) => {
          if (u.endsWith('/pulls/7103') && b === undefined) {
            return Response.json({
              number: 7103,
              state: prClosed ? 'closed' : 'open',
              merged: false,
              user: W_USER,
              head: { ref: 'agent/issue-2103', repo: { full_name: REPO } },
              base: { ref: 'main', repo: { full_name: REPO } },
            });
          }
          if (u.endsWith('/pulls/7103') && b?.state === 'closed') {
            patchAttempts++;
            if (patchAttempts <= 4) return new Response('gateway timeout', { status: 504 });
            prClosed = true;
            return Response.json({ number: 7103, state: 'closed' });
          }
          return undefined;
        },
        graphql: (q, v) => {
          if (q.includes('issue(number: $number)')) {
            return gJson({ repository: { issue: mkNodeWithItemId({ number: 2103, state: 'CLOSED', status: 'In review' }) } });
          }
          if (q.includes('updateProjectV2ItemFieldValue')) {
            return gJson({ updateProjectV2ItemFieldValue: { projectV2Item: { id: v.item } } });
          }
          return undefined;
        },
      });
      const { pending: pOrphan, ctx: ctxOrphan } = mkCtx();
      const rOrphan = await sendWithCtx(
        ksOnEnv,
        'pull_request',
        { ...mkPrEv('opened', 'agent/issue-2103', 'open'), pull_request: { ...mkPrEv('opened', 'agent/issue-2103', 'open').pull_request, number: 7103 } },
        ctxOrphan,
      );
      assert.deepEqual([rOrphan.status, rOrphan.json.ok, rOrphan.json.killSwitch, rOrphan.json.retryScheduled, pOrphan.length], [500, false, true, true, 1]);
      await Promise.all(pOrphan);
      assert.equal(prClosed, true, 'passive close-orphan-pr-if-issue-closed must recover under kill-switch ON');
      assert.equal(orphanCalls.some((c) => c.url.includes('/comments')), false, 'kill-switch ON passive retry must not post PR comments');
      assert.deepEqual(waitUntilSleeps(), [15_000]);
    }

    // 4. H-03d: mintInstallationToken transient 503 on passive-only webhook schedules multi-step waitUntil backoff and recovers at +30s
    {
      sleeps.length = 0;
      let mintAttempts = 0;
      const calls = [];
      globalThis.fetch = mkBridgeFetch(calls, {
        rest: (u) => {
          if (u.endsWith('/access_tokens')) {
            mintAttempts++;
            if (mintAttempts <= 8) return new Response('unavailable', { status: 503 });
            return Response.json({ token: 'ghs_passive_mint_ok' });
          }
          return undefined;
        },
        graphql: (q, v) => {
          if (q.includes('node(id: $id)')) {
            return gJson({
              node: mkNodeWithItemId({
                number: 2104,
                status: 'Ready',
                comments: [botCmt(nowIso, W_BOT, `${BC.startedMarker} run`)],
              }),
            });
          }
          if (q.includes('updateProjectV2ItemFieldValue')) {
            return gJson({ updateProjectV2ItemFieldValue: { projectV2Item: { id: v.item } } });
          }
          return undefined;
        },
      });
      const { pending, ctx } = mkCtx();
      const res = await sendWithCtx(
        env,
        'issue_comment',
        {
          ...mkCmtEv({ login: BC.workerBotLogin, type: 'Bot' }, `${BC.startedMarker} run`, { created_at: nowIso }),
          issue: { number: 2104, node_id: 'I_2104', state: 'open' },
        },
        ctx,
      );
      assert.deepEqual([res.status, res.json.ok, res.json.retryScheduled, pending.length], [500, false, true, 1]);
      await Promise.all(pending);
      assert.deepEqual(waitUntilSleeps(), [15_000, 30_000]);
      assert.equal(
        calls.some(
          (c) =>
            c.url.endsWith('/graphql') &&
            String(c.body?.query ?? '').includes('updateProjectV2ItemFieldValue') &&
            c.body?.variables?.option === BC.statusOptions['In progress'],
        ),
        true,
      );
    }

    // 4b. H-03e: Retried passive set-status "In review" skips stale writes when auto-retry-failed (same delivery) or a newer run/started lease already advanced the issue to "In progress"
    {
      for (const [label, retryOffsetMs, includeRetryComment] of [
        ['same-delivery-plus-1s-comment', 1000, true],
        ['same-delivery-same-second-comment', 0, true],
        ['same-delivery-replica-lag-no-comment-yet', 0, false],
      ]) {
        sleeps.length = 0;
        const baseMs = Date.parse('2026-12-14T09:00:00Z');
        const failAtIso = new Date(baseMs).toISOString();
        const startedAtIso = new Date(baseMs - 10 * 60_000).toISOString();
        const retryAtIso = new Date(baseMs + retryOffsetMs).toISOString();
        const failM = `${BC.attemptFailedPrefix} tier=primary stage=agent --> boom`;
        let liveStatus = 'In progress';
        let inReviewAttempts = 0;
        let retryInReviewWritesAfterInitial = 0;
        let retryPosted = false;
        let inWaitUntil = false;
        const calls = [];
        globalThis.fetch = mkBridgeFetch(calls, {
          rest: (u, b) => {
            if (u.endsWith('/issues/2105/comments') && b?.body === BC.retryMarker) {
              retryPosted = true;
              return Response.json({ id: 9105 });
            }
            if (u.includes('/issues/2105/comments?since=') && b === undefined) return Response.json([]);
            return undefined;
          },
          graphql: (q, v) => {
            if (q.includes('node(id: $id)')) {
              const comments = [
                botCmt(startedAtIso, W_BOT, `${BC.startedMarker} s`),
                botCmt(failAtIso, W_BOT, failM),
                ...(retryPosted && includeRetryComment ? [botCmt(retryAtIso, B_BOT, BC.retryMarker)] : []),
              ];
              return gJson({
                node: mkNodeWithItemId({ number: 2105, status: liveStatus, comments }),
              });
            }
            if (q.includes('updateProjectV2ItemFieldValue')) {
              if (v.option === BC.statusOptions['In review']) {
                inReviewAttempts++;
                if (inWaitUntil) retryInReviewWritesAfterInitial++;
                if (!inWaitUntil) return new Response('transient in-review 503', { status: 503 });
                liveStatus = 'In review';
                return gJson({ updateProjectV2ItemFieldValue: { projectV2Item: { id: v.item } } });
              }
              if (v.option === BC.statusOptions['In progress']) {
                liveStatus = 'In progress';
                return gJson({ updateProjectV2ItemFieldValue: { projectV2Item: { id: v.item } } });
              }
            }
            return undefined;
          },
        });
        const origSleepInner = bridgeRuntime.sleep;
        bridgeRuntime.sleep = async (ms) => {
          sleeps.push(ms);
          if (ms === 15_000) inWaitUntil = true;
        };
        try {
          const { pending, ctx } = mkCtx();
          const res = await sendWithCtx(
            env,
            'issue_comment',
            {
              ...mkCmtEv({ login: BC.workerBotLogin, type: 'Bot' }, failM, { created_at: failAtIso }),
              issue: { number: 2105, node_id: 'I_2105', state: 'open' },
            },
            ctx,
          );
          assert.deepEqual([res.status, res.json.ok, res.json.retryScheduled, pending.length], [500, false, true, 1], label);
          assert.equal(retryPosted, true, `${label}: auto-retry-failed must launch during initial delivery`);
          assert.equal(liveStatus, 'In progress', label);
          assert.equal(inReviewAttempts, 4, `${label}: initial set-status In review tried 4x`);
          await Promise.all(pending);
          assert.equal(retryInReviewWritesAfterInitial, 0, `${label}: waitUntil retry must skip stale In review write and never regress In progress`);
          assert.equal(liveStatus, 'In progress', `${label}: status must remain In progress after waitUntil retry`);
          assert.deepEqual(waitUntilSleeps(), [15_000], label);
        } finally {
          bridgeRuntime.sleep = origSleepInner;
        }
      }

      // Cross-delivery newer started marker (> comment.created_at) on attempt:pr-opened also blocks delayed set-status In review
      sleeps.length = 0;
      const baseMs = Date.parse('2026-12-14T09:30:00Z');
      const prAtIso = new Date(baseMs).toISOString();
      const newerStartedIso = new Date(baseMs + 5000).toISOString();
      const prM = `${BC.attemptPrOpenedPrefix} tier=primary --> PR`;
      let inWaitUntilPr = false;
      let prInReviewRetryWrites = 0;
      globalThis.fetch = mkBridgeFetch([], {
        rest: (u) => (u.includes('/pulls?state=open') ? Response.json([]) : undefined),
        graphql: (q, v) => {
          if (q.includes('node(id: $id)')) {
            return gJson({
              node: mkNodeWithItemId({
                number: 2106,
                status: 'In progress',
                comments: inWaitUntilPr
                  ? [botCmt(prAtIso, W_BOT, prM), botCmt(newerStartedIso, W_BOT, `${BC.startedMarker} next`)]
                  : [botCmt(prAtIso, W_BOT, prM)],
              }),
            });
          }
          if (q.includes('updateProjectV2ItemFieldValue')) {
            if (!inWaitUntilPr) return new Response('transient 503', { status: 503 });
            prInReviewRetryWrites++;
            return gJson({ updateProjectV2ItemFieldValue: { projectV2Item: { id: v.item } } });
          }
          return undefined;
        },
      });
      const origSleepPr = bridgeRuntime.sleep;
      bridgeRuntime.sleep = async (ms) => {
        sleeps.push(ms);
        if (ms === 15_000) inWaitUntilPr = true;
      };
      try {
        const { pending, ctx } = mkCtx();
        const res = await sendWithCtx(
          env,
          'issue_comment',
          {
            ...mkCmtEv({ login: BC.workerBotLogin, type: 'Bot' }, prM, { created_at: prAtIso }),
            issue: { number: 2106, node_id: 'I_2106', state: 'open' },
          },
          ctx,
        );
        assert.deepEqual([res.status, res.json.retryScheduled, pending.length], [500, true, 1]);
        await Promise.all(pending);
        assert.equal(prInReviewRetryWrites, 0, 'cross-delivery newer started marker must prevent stale In review overwrite');
        assert.deepEqual(waitUntilSleeps(), [15_000]);
      } finally {
        bridgeRuntime.sleep = origSleepPr;
      }
    }

    // 5. H-05a: setProjectStatus partial failure preserves newly created itemId (ProjectStatusUpdateError + knownItemIds + transient unwrapping)
    {
      const knownItemIds = new Map();
      let addCount = 0;
      globalThis.fetch = mkBridgeFetch([], {
        graphql: (q) => {
          if (q.includes('addProjectV2ItemById')) {
            addCount++;
            return gJson({ addProjectV2ItemById: { item: { id: 'PVTI_NEW_2201' } } });
          }
          if (q.includes('updateProjectV2ItemFieldValue')) {
            return new Response('transient status error', { status: 503 });
          }
          return undefined;
        },
      });
      let caught = null;
      try {
        await setProjectStatus('ghs_tok', 'I_2201', 'Ready', undefined, undefined, null, knownItemIds);
      } catch (err) {
        caught = err;
      }
      assert.ok(caught instanceof ProjectStatusUpdateError);
      assert.equal(caught.itemId, 'PVTI_NEW_2201');
      assert.equal(caught.itemCreated, true);
      assert.equal(isTransientGitHubError(caught), true);
      assert.equal(knownItemIds.get('I_2201'), 'PVTI_NEW_2201');
      assert.equal(addCount, 1);

      // Recovery reuses knownItemIds without calling addProjectV2ItemById a second time
      const updatedItems = [];
      globalThis.fetch = mkBridgeFetch([], {
        rest: (u) => (u.endsWith('/issues/2203') ? Response.json({ number: 2203, state: 'closed' }) : undefined),
        graphql: (q, v) => {
          if (q.includes('addProjectV2ItemById')) {
            addCount++;
            return gJson({ addProjectV2ItemById: { item: { id: 'PVTI_DUP' } } });
          }
          if (q.includes('updateProjectV2ItemFieldValue')) {
            updatedItems.push({ item: v.item, option: v.option });
            return gJson({ updateProjectV2ItemFieldValue: { projectV2Item: { id: v.item } } });
          }
          return undefined;
        },
      });
      const recoveredId = await setProjectStatus('ghs_tok', 'I_2201', 'Ready', undefined, undefined, null, knownItemIds);
      assert.equal(recoveredId, 'PVTI_NEW_2201');
      assert.equal(addCount, 1, 'recovery must reuse knownItemIds and never call addProjectV2ItemById again');
      assert.deepEqual(updatedItems, [{ item: 'PVTI_NEW_2201', option: BC.statusOptions.Ready }]);
    }

    // 6. H-05b: autostart-opened-issue partial failure rolls back newly created itemId to Backlog and waitUntil retry reuses itemId even with lagging GraphQL replica
    {
      sleeps.length = 0;
      let addCount = 0;
      let readyFailOnce = true;
      const statusMutations = [];
      const calls = [];
      globalThis.fetch = mkBridgeFetch(calls, {
        rest: (u, b) => (u.includes('/issues/2202/comments?since=') && b === undefined ? Response.json([]) : undefined),
        graphql: (q, v) => {
          if (q.includes('node(id: $id)')) {
            return gJson({ node: mkBridgeNode({ number: 2202, status: null }) });
          }
          if (q.includes('addProjectV2ItemById')) {
            addCount++;
            return gJson({ addProjectV2ItemById: { item: { id: 'PVTI_NEW_2202' } } });
          }
          if (q.includes('updateProjectV2ItemFieldValue')) {
            statusMutations.push({ item: v.item, option: v.option });
            if (v.option === BC.statusOptions.Ready && readyFailOnce) {
              return new Response('ready write failed', { status: 503 });
            }
            return gJson({ updateProjectV2ItemFieldValue: { projectV2Item: { id: v.item } } });
          }
          return undefined;
        },
      });
      const origSleepInner = bridgeRuntime.sleep;
      bridgeRuntime.sleep = async (ms) => {
        sleeps.push(ms);
        if (ms === 15_000) readyFailOnce = false;
      };
      try {
        const { pending, ctx } = mkCtx();
        const res = await sendWithCtx(
          env,
          'issues',
          {
            action: 'opened',
            repository: { full_name: REPO },
            sender: { login: 'pycabbage', type: 'User' },
            issue: { number: 2202, node_id: 'I_2202', state: 'open', type: { name: 'Task' }, user: { login: 'pycabbage', type: 'User' } },
          },
          ctx,
        );
        assert.deepEqual([res.status, res.json.ok, res.json.retryScheduled, pending.length], [500, false, true, 1]);
        assert.equal(res.json.results[0].actions[0].itemId, 'PVTI_NEW_2202');
        assert.equal(res.json.results[0].actions[0].status, 'Backlog', 'rollback must assign Backlog using newly created itemId');
        await Promise.all(pending);
        assert.equal(addCount, 1, 'addProjectV2ItemById must run strictly once across initial + rollback + waitUntil retry');
        assert.equal(postedCmt(calls, 2202)?.body?.body, BC.runMarker);
        assert.equal(
          statusMutations.every((m) => m.item === 'PVTI_NEW_2202'),
          true,
          'rollback and retry mutations must target PVTI_NEW_2202',
        );
      } finally {
        bridgeRuntime.sleep = origSleepInner;
      }

      // 6b. Passive set-status partial failure preserves itemId on error response AND waitUntil retry reuses knownItemIds without calling addProjectV2ItemById again
      sleeps.length = 0;
      let passiveAddCount = 0;
      let passiveStatusFails = true;
      const passiveUpdatedItems = [];
      globalThis.fetch = mkBridgeFetch([], {
        rest: (u) => (u.endsWith('/issues/2203') ? Response.json({ number: 2203, state: 'closed' }) : undefined),
        graphql: (q, v) => {
          if (q.includes('addProjectV2ItemById')) {
            passiveAddCount++;
            return gJson({ addProjectV2ItemById: { item: { id: 'PVTI_NEW_2203' } } });
          }
          if (q.includes('updateProjectV2ItemFieldValue')) {
            passiveUpdatedItems.push({ item: v.item, option: v.option });
            if (passiveStatusFails) return new Response('status 503', { status: 503 });
            return gJson({ updateProjectV2ItemFieldValue: { projectV2Item: { id: v.item } } });
          }
          if (q.includes('issues(states: OPEN')) return gJson({ repository: { issues: gPage([]) } });
          if (q.includes('pullRequests(states: OPEN')) return gJson({ repository: { pullRequests: gPage([]) } });
          return undefined;
        },
      });
      const origSleepInner2 = bridgeRuntime.sleep;
      bridgeRuntime.sleep = async (ms) => {
        sleeps.push(ms);
        if (ms === 15_000) passiveStatusFails = false;
      };
      try {
        const { pending, ctx } = mkCtx();
        const res = await sendWithCtx(
          env,
          'issues',
          { action: 'closed', repository: { full_name: REPO }, issue: { number: 2203, node_id: 'I_2203', state: 'closed' } },
          ctx,
        );
        assert.deepEqual([res.status, res.json.ok, res.json.retryScheduled, pending.length], [500, false, true, 1]);
        assert.equal(res.json.results[0].actions[0].itemId, 'PVTI_NEW_2203', 'set-status error entry must preserve created itemId');
        await Promise.all(pending);
        assert.equal(passiveAddCount, 1, 'waitUntil retry of set-status must reuse knownItemIds and never duplicate addProjectV2ItemById');
        assert.equal(passiveUpdatedItems.every((m) => m.item === 'PVTI_NEW_2203'), true);
      } finally {
        bridgeRuntime.sleep = origSleepInner2;
      }
    }

    // 7. H-05c: sweepUnblocked repairs Status-unset Project #3 items strictly to Backlog (never directly launching Status-null per L-115, zero addProjectV2ItemById, live re-read skips items whose Status concurrently moved away from null), then normal Backlog sweep launches unblocked repaired items on the next tick; unblock-ready preserves newly created itemId on partial setProjectStatus failure
    {
      const nowMs = Date.parse('2026-12-14T10:00:00Z');
      const unsetUnblocked = mkUnsetStatusNode({ number: 2210, itemId: 'PVTI_UNSET_2210' });
      const unsetBlocked = mkUnsetStatusNode({ number: 2211, itemId: 'PVTI_UNSET_2211', blockedBy: [{ state: 'OPEN' }] });
      const notInProject = mkBridgeNode({ number: 2212, status: null });
      const unsetRacedToReady = mkUnsetStatusNode({ number: 2213, itemId: 'PVTI_UNSET_2213', blockedBy: [{ state: 'OPEN' }] });
      const lean = (a) => a.map(({ id, number, state, author, repository, issueType, subIssues, projectItems }) => ({ id, number, state, author, repository, issueType, subIssues, projectItems }));
      const byId = new Map([unsetUnblocked, unsetBlocked, notInProject, unsetRacedToReady].map((n) => [n.id, n]));
      let addCount = 0;
      const calls = [];
      globalThis.fetch = mkBridgeFetch(calls, {
        graphql: (q, v) => {
          if (q.includes('issues(states: OPEN')) return gJson({ repository: { issues: gPage(lean([unsetUnblocked, unsetBlocked, notInProject, unsetRacedToReady])) } });
          if (q.includes('pullRequests(states: OPEN')) return gJson({ repository: { pullRequests: gPage([]) } });
          if (q.includes('nodes(ids: $ids)')) return gJson({ nodes: v.ids.map((id) => byId.get(id) ?? null) });
          if (q.includes('addProjectV2ItemById')) {
            addCount++;
            return gJson({ addProjectV2ItemById: { item: { id: 'PVTI_SHOULD_NOT_CALL' } } });
          }
          if (q.includes('updateProjectV2ItemFieldValue')) {
            const nd = [...byId.values()].find((x) => x.projectItems?.nodes?.[0]?.id === v.item);
            if (nd?.projectItems?.nodes?.[0]) nd.projectItems.nodes[0].fieldValueByName = { optionId: v.option };
            return gJson({ updateProjectV2ItemFieldValue: { projectV2Item: { id: v.item } } });
          }
          if (q.includes('node(id: $id)')) {
            if (v.id === 'I_2213') {
              return gJson({ node: mkNodeWithItemId({ number: 2213, status: 'Ready', itemId: 'PVTI_UNSET_2213' }) });
            }
            return gJson({ node: byId.get(v.id) ?? null });
          }
          return undefined;
        },
      });
      const sweepRes = await sweepUnblocked('ghs_tok', { nowMs });
      assert.equal(addCount, 0, 'repairing Status-unset items must reuse existingItemId with 0 addProjectV2ItemById calls');
      assert.deepEqual(sweepRes.promoted, []);
      assert.deepEqual(sweepRes.triggered, []);
      assert.deepEqual(sweepRes.repairedUnsetStatus, [2210, 2211]);
      assert.equal(postedCmt(calls, 2210), undefined, 'Status-null repair must set Backlog only and never launch directly on the repair tick');
      assert.equal(postedCmt(calls, 2211), undefined, 'blocked Status-unset item must be repaired to Backlog without launching');
      assert.equal(postedCmt(calls, 2212), undefined, 'issue not in Project #3 must stay skipped');
      assert.equal(unsetUnblocked.projectItems.nodes[0].fieldValueByName?.optionId, BC.statusOptions.Backlog);
      assert.equal(unsetBlocked.projectItems.nodes[0].fieldValueByName?.optionId, BC.statusOptions.Backlog);
      assert.equal(
        calls.some(
          (c) =>
            c.url.endsWith('/graphql') &&
            String(c.body?.query ?? '').includes('updateProjectV2ItemFieldValue') &&
            c.body?.variables?.item === 'PVTI_UNSET_2213',
        ),
        false,
        'live re-read must skip unsetToBacklog write when Status concurrently moved away from null',
      );

      // Next normal sweep tick promotes the now-Backlog unblocked #2210 to Ready and launches it while #2211 remains blocked in Backlog
      calls.length = 0;
      const sweepRes2 = await sweepUnblocked('ghs_tok', { nowMs: nowMs + 120_000 });
      assert.equal(addCount, 0);
      assert.deepEqual(sweepRes2.promoted, [2210]);
      assert.deepEqual(sweepRes2.triggered, [2210]);
      assert.equal(postedCmt(calls, 2210)?.body?.body, BC.runMarker);
      assert.equal(postedCmt(calls, 2211), undefined);

      // unblock-ready preserves newly created itemId on partial setProjectStatus failure and uses it for rollback
      let unblockAddCount = 0;
      const unblockMutations = [];
      const backlogNoItemId = mkBridgeNode({ number: 2215, status: 'Backlog', blockedBy: [{ state: 'CLOSED' }] });
      globalThis.fetch = mkBridgeFetch([], {
        rest: (u) => (u.endsWith('/issues/2214') ? Response.json({ number: 2214, state: 'closed' }) : u.includes('/dependencies/blocking') ? Response.json([{ number: 2215, node_id: 'I_2215', state: 'open' }]) : undefined),
        graphql: (q, v) => {
          if (q.includes('issues(states: OPEN')) return gJson({ repository: { issues: gPage([]) } });
          if (q.includes('pullRequests(states: OPEN')) return gJson({ repository: { pullRequests: gPage([]) } });
          if (q.includes('node(id: $id)')) return gJson({ node: backlogNoItemId });
          if (q.includes('addProjectV2ItemById')) {
            if (v.content === 'I_2215') unblockAddCount++;
            return gJson({ addProjectV2ItemById: { item: { id: `PVTI_NEW_${v.content}` } } });
          }
          if (q.includes('updateProjectV2ItemFieldValue')) {
            unblockMutations.push({ item: v.item, option: v.option });
            if (v.item === 'PVTI_NEW_I_2215' && v.option === BC.statusOptions.Ready) {
              return new Response('ready write failed', { status: 422 });
            }
            return gJson({ updateProjectV2ItemFieldValue: { projectV2Item: { id: v.item } } });
          }
          return undefined;
        },
      });
      const unblockRes = await sendWithCtx(
        env,
        'issues',
        { action: 'closed', repository: { full_name: REPO }, issue: { number: 2214, node_id: 'I_2214', state: 'closed' } },
        mkCtx().ctx,
      );
      assert.equal(unblockRes.status, 500);
      assert.equal(unblockAddCount, 1, 'rollback must reuse newly created itemId without calling addProjectV2ItemById again');
      assert.equal(unblockRes.json.results[0].actions[1].errors[0].itemId, 'PVTI_NEW_I_2215');
      assert.deepEqual(
        unblockMutations.filter((m) => m.item === 'PVTI_NEW_I_2215').map((m) => m.option),
        [BC.statusOptions.Ready, BC.statusOptions.Backlog],
      );
    }

    // 8. H-12a (strict L-115 / L-130 Layer 4d boundary): steady-state handleScheduled() surfaces 130m<age<=180m expired Ready runs (#2301 at 135m) and Backlog-stale runs (#2308) in sweep.expiredReadyRuns as observation-only without timer-driven re-dispatch (only >180m 0-PR unstarted Ready tasks are eligible for L-130 Layer 4d recovery), leaving live (<=180m) In progress, In review, pm-decomposed, open-PR, <130m, and Backlog-stale tasks untouched
    {
      const nowMs = Date.parse('2026-12-14T12:00:00Z');
      const minsAgo = (m) => new Date(nowMs - m * 60_000).toISOString();
      const expiredReady = mkNodeWithItemId({ number: 2301, status: 'Ready', comments: [botCmt(minsAgo(135), B_BOT, BC.runMarker)] });
      const freshReady = mkNodeWithItemId({ number: 2302, status: 'Ready', comments: [botCmt(minsAgo(120), B_BOT, BC.runMarker)] });
      const inProgressLive = mkNodeWithItemId({ number: 2303, status: 'In progress', comments: [botCmt(minsAgo(175), B_BOT, BC.runMarker), botCmt(minsAgo(170), W_BOT, `${BC.startedMarker} s`)] });
      const inReviewExpired = mkNodeWithItemId({ number: 2304, status: 'In review', comments: [botCmt(minsAgo(200), B_BOT, BC.runMarker)] });
      const decomposedReady = mkNodeWithItemId({ number: 2305, status: 'Ready', comments: [botCmt(minsAgo(200), B_BOT, BC.runMarker), botCmt(minsAgo(190), W_BOT, '<!-- harness-v2:pm-decomposed prereq=#2399 --> split')] });
      const openPrReady = mkNodeWithItemId({ number: 2306, status: 'Ready', comments: [botCmt(minsAgo(200), B_BOT, BC.runMarker)] });
      const backlogExpired = mkNodeWithItemId({ number: 2308, status: 'Backlog', comments: [botCmt(minsAgo(200), B_BOT, BC.runMarker)] });
      const allNodes = [expiredReady, freshReady, inProgressLive, inReviewExpired, decomposedReady, openPrReady, backlogExpired];
      const byId = new Map(allNodes.map((n) => [n.id, n]));
      const lean = (a) => a.map(({ id, number, state, author, repository, issueType, subIssues, projectItems }) => ({ id, number, state, author, repository, issueType, subIssues, projectItems }));
      const calls = [];
      globalThis.fetch = mkBridgeFetch(calls, {
        graphql: (q, v) => {
          if (q.includes('issues(states: OPEN')) return gJson({ repository: { issues: gPage(lean(allNodes)) } });
          if (q.includes('pullRequests(states: OPEN')) return gJson({ repository: { pullRequests: gPage([{ number: 8306, headRefName: 'agent/issue-2306', headRepository: { nameWithOwner: REPO }, author: W_GQL_AUTHOR }]) } });
          if (q.includes('nodes(ids: $ids)')) return gJson({ nodes: v.ids.map((id) => byId.get(id) ?? null) });
          if (q.includes('node(id: $id)')) return gJson({ node: byId.get(v.id) ?? null });
          return undefined;
        },
      });
      const kvStore = new Map();
      const schedEnv = {
        ...mkTestEnv('ft2-h12', async () => 'off'),
        BRIDGE_STATE_KV: {
          get: async (k) => kvStore.get(k) ?? null,
          put: async (k, v) => {
            kvStore.set(k, v);
          },
        },
      };
      const tick1 = await handleScheduled({ cron: '*/2 * * * *' }, schedEnv, { nowMs });
      assert.deepEqual(tick1.sweep.expiredReadyRuns, [2301, 2308]);
      assert.deepEqual(tick1.sweep.triggered, []);
      for (const untouched of [2301, 2302, 2303, 2304, 2305, 2306, 2308]) {
        assert.equal(calls.some((c) => c.url.endsWith(`/issues/${untouched}/comments`)), false, `L-115: #${untouched} must NOT be re-dispatched by steady-state timer`);
      }
    }

    // 9. H-12b: MAX_RESUME_TICKS cap persists unprocessedCount in BRIDGE_STATE_KV, preserves it across steady-state off ticks, and clears it on clean resume completion
    {
      const nowMs = Date.parse('2026-12-14T13:00:00Z');
      const minsAgo = (m) => new Date(nowMs - m * 60_000).toISOString();
      const kvStore = new Map([
        [BC.killSwitchResumeStateKey, JSON.stringify({ lastSeen: 'off', resumePending: true, resumeTicks: MAX_RESUME_TICKS - 1, updatedAt: minsAgo(2) })],
      ]);
      const stateKv = {
        get: async (k) => kvStore.get(k) ?? null,
        put: async (k, v) => {
          kvStore.set(k, v);
        },
      };
      const failNode1 = mkNodeWithItemId({ number: 2401, status: 'In review', comments: [botCmt(minsAgo(30), W_BOT, `${BC.attemptFailedPrefix} tier=primary stage=agent --> f1`)] });
      const failNode2 = mkNodeWithItemId({ number: 2402, status: 'In review', comments: [botCmt(minsAgo(30), W_BOT, `${BC.attemptFailedPrefix} tier=primary stage=agent --> f2`)] });
      const failById = new Map([failNode1, failNode2].map((n) => [n.id, n]));
      const lean = (a) => a.map(({ id, number, state, author, repository, issueType, subIssues, projectItems }) => ({ id, number, state, author, repository, issueType, subIssues, projectItems }));
      let postFails = true;
      globalThis.fetch = mkBridgeFetch([], {
        rest: (u, b) => (u.includes('/comments') && b !== undefined && postFails ? new Response('boom', { status: 502 }) : undefined),
        graphql: (q, v) => {
          if (q.includes('issues(states: OPEN')) return gJson({ repository: { issues: gPage(lean([failNode1, failNode2])) } });
          if (q.includes('pullRequests(states: OPEN')) return gJson({ repository: { pullRequests: gPage([]) } });
          if (q.includes('nodes(ids: $ids)')) return gJson({ nodes: v.ids.map((id) => failById.get(id) ?? null) });
          if (q.includes('updateProjectV2ItemFieldValue')) return gJson({ updateProjectV2ItemFieldValue: { projectV2Item: { id: v.item } } });
          return undefined;
        },
      });
      const capEnv = { ...mkTestEnv('ft2-h12-cap', async () => 'off'), BRIDGE_STATE_KV: stateKv };
      const capOut = await handleScheduled({ cron: '*/2 * * * *' }, capEnv, { nowMs });
      assert.deepEqual(
        [capOut.resume.maxResumeTicksReached, capOut.resume.unprocessedCount, capOut.resume.resumePending, capOut.resume.resumeTicks],
        [true, 2, false, MAX_RESUME_TICKS],
      );
      const persisted = await readKillSwitchResumeState({ BRIDGE_STATE_KV: stateKv });
      assert.deepEqual(persisted, {
        lastSeen: 'off',
        resumePending: false,
        resumeTicks: 0,
        unprocessedCount: 2,
        updatedAt: new Date(nowMs).toISOString(),
      });

      // Steady-state off tick does NOT run reconcileKillSwitchResume and preserves persisted unprocessedCount for observability
      const steadyOut = await handleScheduled({ cron: '*/2 * * * *' }, capEnv, { nowMs: nowMs + 120_000 });
      assert.equal(steadyOut.resume, undefined);
      assert.equal((await readKillSwitchResumeState({ BRIDGE_STATE_KV: stateKv }))?.unprocessedCount, 2);

      // Clean resume completion on a later on->off cycle clears unprocessedCount from BRIDGE_STATE_KV
      postFails = false;
      kvStore.set(BC.killSwitchResumeStateKey, JSON.stringify({ lastSeen: 'on', resumePending: true, resumeTicks: 0, updatedAt: minsAgo(1) }));
      const cleanOut = await handleScheduled({ cron: '*/2 * * * *' }, capEnv, { nowMs: nowMs + 240_000 });
      assert.deepEqual([cleanOut.resume.completed, cleanOut.resume.remainingResumable, cleanOut.resume.triggered], [true, 0, [2401, 2402]]);
      const clearedState = await readKillSwitchResumeState({ BRIDGE_STATE_KV: stateKv });
      assert.equal(clearedState?.unprocessedCount, undefined);
      assert.equal(clearedState?.resumePending, false);
    }
  } finally {
    globalThis.fetch = origFetch;
    bridgeRuntime.sleep = origSleep;
  }
});

test('project-bridge L-130 dead-worker auto-recovery: Case 1 (no PR -> Ready + dead-worker-recovery), Case 2 (open PR -> In review + PR recovery), strict L-115 guards, prioritization, and per-tick cap', async () => {
  const origFetch = globalThis.fetch;
  const origSleep = bridgeRuntime.sleep;
  bridgeRuntime.sleep = async () => {};
  const nowMs = Date.parse('2026-12-14T12:30:00Z');
  const minsAgo = (m) => new Date(nowMs - m * 60_000).toISOString();
  const R_BOT = BC.reviewBotLogin.replace(/\[bot\]$/, '');
  const prSha = (n) => String(n % 10).repeat(40);
  const mkNode = ({ updatedAt, blocking = [], itemId, ...opts }) => {
    const node = mkBridgeNode(opts);
    if (node.projectItems.nodes.length > 0) {
      node.projectItems.nodes[0].id = itemId ?? `PVTI_I_${node.number}`;
    }
    return { ...node, updatedAt, blocking: { nodes: blocking } };
  };
  const lean = (arr) =>
    arr.map(({ id, number, state, updatedAt, author, repository, issueType, subIssues, blocking, projectItems }) => ({
      id,
      number,
      state,
      updatedAt,
      author,
      repository,
      issueType,
      subIssues,
      blocking,
      projectItems,
    }));
  const mkPr = ({ number, issue, shaVal, isDraft = false, baseRefName = 'main', mergeable = 'MERGEABLE', mergeStateStatus = 'BLOCKED', autoMergeRequest = null, reviews = [], checks = [] }) => ({
    number,
    isDraft,
    headRefName: `agent/issue-${issue}`,
    headRefOid: shaVal,
    baseRefName,
    headRepository: { nameWithOwner: REPO },
    mergeable,
    mergeStateStatus,
    autoMergeRequest,
    author: W_GQL_AUTHOR,
    reviews: { pageInfo: { hasNextPage: false, hasPreviousPage: false }, nodes: reviews },
    commits: {
      nodes: [
        {
          commit: {
            statusCheckRollup: {
              contexts: {
                pageInfo: { hasNextPage: false },
                nodes: checks.map((c) => ({ __typename: 'CheckRun', ...c })),
              },
            },
          },
        },
      ],
    },
  });
  const statusMutationsFor = (calls, itemId) =>
    calls
      .filter((c) => c.url.endsWith('/graphql') && String(c.body?.query ?? '').includes('updateProjectV2ItemFieldValue') && c.body?.variables?.item === itemId)
      .map((c) => c.body.variables.option);

  try {
    assert.equal(BC.deadWorkerStaleWindowMs, 180 * 60 * 1000);
    assert.equal(BC.maxDeadWorkerRecoveriesPerTick, 8);
    assert.equal(BC.deadWorkerRecoveryMarker, '<!-- project-bridge:run:dead-worker-recovery -->');

    // 1. Case 1 (no PR): real #1905 pattern (status:in-progress >180m) & #1895 pattern (run:retry >180m), blocking priority over older non-blocking, and rollback on POST failure
    {
      const n1905 = mkNode({
        number: 1905,
        status: 'In progress',
        updatedAt: minsAgo(1769),
        blocking: [{ state: 'OPEN' }],
        comments: [
          botCmt(minsAgo(1770), B_BOT, BC.retryMarker),
          botCmt(minsAgo(1769), W_BOT, `${BC.startedMarker} Worker started (attempt 1, tier primary).`),
        ],
      });
      const n1895 = mkNode({
        number: 1895,
        status: 'In progress',
        updatedAt: minsAgo(1768),
        comments: [
          botCmt(minsAgo(1769), W_BOT, `${BC.attemptFailedPrefix} tier=primary stage=infra --> fail`),
          botCmt(minsAgo(1768), B_BOT, BC.retryMarker),
        ],
      });
      const n1894 = mkNode({
        number: 1894,
        status: 'In progress',
        updatedAt: minsAgo(1900),
        comments: [botCmt(minsAgo(1900), W_BOT, `${BC.startedMarker} stale older non-blocking`)],
      });
      const all = [n1894, n1895, n1905];
      const byId = new Map(all.map((n) => [n.id, n]));
      const calls = [];
      globalThis.fetch = mkBridgeFetch(calls, {
        graphql: (q, v) => {
          if (q.includes('issues(states: OPEN')) return gJson({ repository: { issues: gPage(lean(all)) } });
          if (q.includes('pullRequests(states: OPEN')) return gJson({ repository: { pullRequests: gPage([]) } });
          if (q.includes('nodes(ids: $ids)')) return gJson({ nodes: v.ids.map((id) => byId.get(id) ?? null) });
          if (q.includes('updateProjectV2ItemFieldValue')) return gJson({ updateProjectV2ItemFieldValue: { projectV2Item: { id: v.item } } });
          return undefined;
        },
      });
      const res = await recoverDeadInProgressWorkers('ghs_tok', nowMs, { maxRecoveries: 2 });
      assert.deepEqual(res.recovered, [1905, 1894], 'blocking #1905 must recover first, followed by oldest-stale #1894 under maxRecoveries=2');
      assert.equal(postedCmt(calls, 1905)?.body?.body, BC.deadWorkerRecoveryMarker);
      assert.equal(postedCmt(calls, 1894)?.body?.body, BC.deadWorkerRecoveryMarker);
      assert.equal(postedCmt(calls, 1895), undefined, '#1895 deferred by per-tick cap');
      assert.deepEqual(statusMutationsFor(calls, 'PVTI_I_1905'), [BC.statusOptions.Ready]);
      assert.deepEqual(statusMutationsFor(calls, 'PVTI_I_1894'), [BC.statusOptions.Ready]);

      // Verify #1895 (latest marker = project-bridge:run:retry >180m) recovers cleanly too, and rollback restores In progress if comment POST fails
      const rbCalls = [];
      const nRollback = mkNode({
        number: 1893,
        status: 'In progress',
        updatedAt: minsAgo(2000),
        blocking: [{ state: 'OPEN' }],
        comments: [botCmt(minsAgo(2000), W_BOT, `${BC.startedMarker} s`)],
      });
      const rbAll = [nRollback, n1895];
      const rbById = new Map(rbAll.map((n) => [n.id, n]));
      globalThis.fetch = mkBridgeFetch(rbCalls, {
        rest: (u, b) => (u.endsWith('/issues/1893/comments') && b !== undefined ? new Response('boom', { status: 422 }) : undefined),
        graphql: (q, v) => {
          if (q.includes('issues(states: OPEN')) return gJson({ repository: { issues: gPage(lean(rbAll)) } });
          if (q.includes('pullRequests(states: OPEN')) return gJson({ repository: { pullRequests: gPage([]) } });
          if (q.includes('nodes(ids: $ids)')) return gJson({ nodes: v.ids.map((id) => rbById.get(id) ?? null) });
          if (q.includes('updateProjectV2ItemFieldValue')) return gJson({ updateProjectV2ItemFieldValue: { projectV2Item: { id: v.item } } });
          return undefined;
        },
      });
      const rbRes = await recoverDeadInProgressWorkers('ghs_tok', nowMs);
      assert.deepEqual(rbRes.recovered, [1895]);
      assert.equal(postedCmt(rbCalls, 1895)?.body?.body, BC.deadWorkerRecoveryMarker);
      assert.deepEqual(statusMutationsFor(rbCalls, 'PVTI_I_1893'), [BC.statusOptions.Ready, BC.statusOptions['In progress']]);
      assert.equal(rbRes.errors?.length, 1);
    }

    // 2. Case 2 (open agent/issue-<N> PR): transitions In progress -> In review and dispatches matching PR recovery across all 6 sub-cases (plus healthy PR -> In review only)
    {
      const mkStale = (num, extraComments = []) =>
        mkNode({
          number: num,
          status: 'In progress',
          updatedAt: minsAgo(300),
          comments: [...extraComments, botCmt(minsAgo(300), W_BOT, `${BC.startedMarker} stale`)],
        });
      const issues = [
        mkStale(2501), // merge conflict -> run:merge-conflict
        mkStale(2502, [botCmt(minsAgo(320), B_BOT, BC.llmSendbackMarker)]), // oc-pm CHANGES_REQUESTED before dead worker -> run:llm-sendback
        mkStale(2503), // pr-review crash (resolve failed, no oc-pm review) -> pr-review:rerun
        mkStale(2504), // CI failure on fresh headSha -> run:ci-failure sha=<head>
        mkStale(2505, [botCmt(minsAgo(350), B_BOT, `${BC.ciFailurePrefix}sha=${prSha(2505)} -->`), botCmt(minsAgo(310), W_BOT, `${BC.attemptFailedPrefix} tier=primary stage=judge --> fail`), botCmt(minsAgo(305), B_BOT, BC.retryMarker)]), // #1889 pattern: ci-failure already posted on same SHA before retry worker died -> run:retry
        mkStale(2506), // oc-pm APPROVED + checks passing + main + !autoMerge -> auto-merge:recheck
        mkStale(2507), // healthy PR with checks IN_PROGRESS -> In review only (0 comments)
        mkStale(2508, [botCmt(minsAgo(1), B_BOT, `${BC.prReviewRerunPrefix}pr=#3508 sha=${prSha(2508)} -->`)]), // within 120s pr-review:rerun cooldown -> deferred (stays In progress)
      ];
      const prs = [
        mkPr({ number: 3501, issue: 2501, shaVal: prSha(2501), mergeable: 'CONFLICTING', mergeStateStatus: 'DIRTY' }),
        mkPr({ number: 3502, issue: 2502, shaVal: prSha(2502), reviews: [{ author: { __typename: 'Bot', login: R_BOT }, state: 'CHANGES_REQUESTED', commit: { oid: prSha(2502) }, submittedAt: minsAgo(325) }], checks: [{ databaseId: 1, name: CHECK_TIER0, status: 'COMPLETED', conclusion: 'SUCCESS' }] }),
        mkPr({ number: 3503, issue: 2503, shaVal: prSha(2503), checks: [{ databaseId: 1, name: CHECK_TIER0, status: 'COMPLETED', conclusion: 'SUCCESS' }, { databaseId: 2, name: 'resolve', status: 'COMPLETED', conclusion: 'FAILURE', checkSuite: { app: { slug: 'github-actions' } } }] }),
        mkPr({ number: 3504, issue: 2504, shaVal: prSha(2504), reviews: [{ author: { __typename: 'Bot', login: R_BOT }, state: 'APPROVED', commit: { oid: prSha(2504) }, submittedAt: minsAgo(340) }], checks: [{ databaseId: 1, name: 'Tier-1 E2E', status: 'COMPLETED', conclusion: 'FAILURE', checkSuite: { app: { slug: 'github-actions' } } }] }),
        mkPr({ number: 3505, issue: 2505, shaVal: prSha(2505), reviews: [{ author: { __typename: 'Bot', login: R_BOT }, state: 'APPROVED', commit: { oid: prSha(2505) }, submittedAt: minsAgo(360) }], checks: [{ databaseId: 1, name: 'Tier-1 E2E', status: 'COMPLETED', conclusion: 'FAILURE', checkSuite: { app: { slug: 'github-actions' } } }] }),
        mkPr({ number: 3506, issue: 2506, shaVal: prSha(2506), reviews: [{ author: { __typename: 'Bot', login: R_BOT }, state: 'APPROVED', commit: { oid: prSha(2506) }, submittedAt: minsAgo(340) }], checks: [{ databaseId: 1, name: CHECK_TIER0, status: 'COMPLETED', conclusion: 'SUCCESS' }, { databaseId: 2, name: 'CodeQL', status: 'COMPLETED', conclusion: 'SUCCESS' }] }),
        mkPr({ number: 3507, issue: 2507, shaVal: prSha(2507), checks: [{ databaseId: 1, name: CHECK_TIER0, status: 'IN_PROGRESS', conclusion: null }] }),
        mkPr({ number: 3508, issue: 2508, shaVal: prSha(2508), checks: [{ databaseId: 1, name: CHECK_TIER0, status: 'COMPLETED', conclusion: 'SUCCESS' }, { databaseId: 2, name: 'LLM Code Review', status: 'COMPLETED', conclusion: 'FAILURE', checkSuite: { app: { slug: 'github-actions' } } }] }),
      ];
      const byId = new Map(issues.map((n) => [n.id, n]));
      const calls = [];
      globalThis.fetch = mkBridgeFetch(calls, {
        rest: (u) => (u.includes('/pulls/3506/files?') ? Response.json([{ filename: 'docs/notes.md' }]) : undefined),
        graphql: (q, v) => {
          if (q.includes('issues(states: OPEN')) return gJson({ repository: { issues: gPage(lean(issues)) } });
          if (q.includes('pullRequests(states: OPEN')) return gJson({ repository: { pullRequests: gPage(prs) } });
          if (q.includes('nodes(ids: $ids)')) return gJson({ nodes: v.ids.map((id) => byId.get(id) ?? null) });
          if (q.includes('updateProjectV2ItemFieldValue')) return gJson({ updateProjectV2ItemFieldValue: { projectV2Item: { id: v.item } } });
          return undefined;
        },
      });
      const res = await recoverDeadInProgressWorkers('ghs_tok', nowMs, { prefetchedIssues: { nodes: lean(issues), truncated: false }, prefetchedPrs: { nodes: prs, truncated: false } });
      assert.deepEqual(res.recovered, [2501, 2502, 2503, 2504, 2505, 2506, 2507]);
      assert.deepEqual(res.deferredIssues, [{ issue: 2508, reason: 'pr-review-rerun-cooldown' }]);
      assert.equal(postedCmt(calls, 2501)?.body?.body, BC.mergeConflictMarker);
      assert.equal(postedCmt(calls, 2502)?.body?.body, BC.llmSendbackMarker);
      assert.equal(postedCmt(calls, 2503)?.body?.body, `${BC.prReviewRerunPrefix}pr=#3503 sha=${prSha(2503)} -->`);
      assert.equal(postedCmt(calls, 2504)?.body?.body, `${BC.ciFailurePrefix}sha=${prSha(2504)} -->`);
      assert.equal(postedCmt(calls, 2505)?.body?.body, BC.retryMarker);
      assert.equal(postedCmt(calls, 2506)?.body?.body, `${BC.autoMergeRecheckPrefix}pr=#3506 sha=${prSha(2506)} -->`);
      assert.equal(postedCmt(calls, 2507), undefined, 'healthy open PR moves to In review without posting a comment');
      assert.equal(postedCmt(calls, 2508), undefined, 'cooldown-deferred open PR posts nothing and stays In progress');
      for (const n of [2501, 2502, 2503, 2504, 2505, 2506, 2507]) {
        assert.deepEqual(statusMutationsFor(calls, `PVTI_I_${n}`), [BC.statusOptions['In review']], `#${n} must transition In progress -> In review`);
      }
      assert.deepEqual(statusMutationsFor(calls, 'PVTI_I_2508'), [], 'cooldown-deferred #2508 must not mutate Status');
    }

    // 3. Strict L-115 / L-130 fail-closed guards: NONE of these may ever be touched
    {
      const unverifiedTail140 = mkNode({
        number: 2610,
        status: 'In progress',
        updatedAt: minsAgo(200),
        comments: [botCmt(minsAgo(140), 'user', 'discussion')],
        commentsHasPrev: true,
        commentsCursor: 'cur_2610',
      });
      const nullNodeCmt = mkNode({
        number: 2611,
        status: 'In progress',
        updatedAt: minsAgo(200),
        comments: [null, botCmt(minsAgo(200), W_BOT, `${BC.startedMarker} s`)],
      });
      const guarded = [
        mkNode({ number: 2601, status: 'In progress', updatedAt: minsAgo(180), comments: [botCmt(minsAgo(180), W_BOT, `${BC.startedMarker} exact 180m`)] }),
        mkNode({ number: 2602, status: 'In progress', updatedAt: minsAgo(179), comments: [botCmt(minsAgo(179), W_BOT, `${BC.startedMarker} live`)] }),
        mkNode({ number: 2603, status: 'In review', updatedAt: minsAgo(300), comments: [botCmt(minsAgo(300), W_BOT, `${BC.startedMarker} s`)] }),
        mkNode({ number: 2604, status: 'Backlog', updatedAt: minsAgo(300), comments: [botCmt(minsAgo(300), B_BOT, BC.runMarker)] }),
        mkNode({ number: 2605, status: 'Done', updatedAt: minsAgo(300), comments: [botCmt(minsAgo(300), W_BOT, `${BC.startedMarker} s`)] }),
        mkNode({ number: 2606, status: 'In progress', updatedAt: minsAgo(300), comments: [botCmt(minsAgo(310), W_BOT, '<!-- harness-v2:pm-decomposed prereq=#999 --> split'), botCmt(minsAgo(300), W_BOT, `${BC.startedMarker} s`)] }),
        mkNode({ number: 2607, status: 'In progress', updatedAt: minsAgo(300), labels: [{ name: 'needs-owner' }], comments: [botCmt(minsAgo(300), W_BOT, `${BC.startedMarker} s`)] }),
        mkNode({ number: 2608, status: 'In progress', updatedAt: minsAgo(300), blockedBy: [{ state: 'OPEN' }], comments: [botCmt(minsAgo(300), W_BOT, `${BC.startedMarker} s`)] }),
        mkNode({ number: 2609, status: 'In progress', updatedAt: minsAgo(300), subIssues: 1, comments: [botCmt(minsAgo(300), W_BOT, `${BC.startedMarker} s`)] }),
        unverifiedTail140,
        nullNodeCmt,
        mkNode({ number: 2614, status: 'In progress', updatedAt: minsAgo(300), comments: [botCmt(minsAgo(310), W_BOT, `${BC.startedMarker} s`), botCmt(minsAgo(300), W_BOT, '<!-- harness-v2:attempt:merged --> merged')] }),
        mkNode({ number: 2615, status: 'In progress', updatedAt: minsAgo(300), comments: [botCmt(minsAgo(300), B_BOT, BC.runMarker), botCmt(minsAgo(180), B_BOT, BC.deadWorkerRecoveryMarker)] }),
        mkNode({ number: 2616, status: 'In progress', updatedAt: minsAgo(300), comments: [botCmt(minsAgo(300), 'human-note', 'no bot marker')] }),
        mkNode({ number: 2617, status: 'In progress', updatedAt: minsAgo(300), author: { __typename: 'Bot', login: B_BOT }, comments: [botCmt(minsAgo(300), W_BOT, `${BC.startedMarker} s`)] }),
        mkNode({ number: 2618, status: 'In progress', updatedAt: minsAgo(300), type: 'Bug', comments: [botCmt(minsAgo(300), W_BOT, `${BC.startedMarker} s`)] }),
        mkNode({ number: 2619, status: 'In progress', updatedAt: minsAgo(300), isArchived: true, comments: [botCmt(minsAgo(300), W_BOT, `${BC.startedMarker} s`)] }),
        mkNode({ number: 2620, status: 'In progress', updatedAt: minsAgo(300), comments: [botCmt(minsAgo(300), W_BOT, `${BC.startedMarker} draft pr`)] }),
        // Layer 4c boundary guards: <=180m dropped attempt:failed / attempt:pr-opened (even if started >180m) and requeued >180m outcomes stay untouched
        mkNode({ number: 2621, status: 'In progress', updatedAt: minsAgo(180), comments: [botCmt(minsAgo(200), W_BOT, `${BC.startedMarker} s`), botCmt(minsAgo(180), W_BOT, `${BC.attemptFailedPrefix} tier=primary stage=judge --> exact-180m`)] }),
        mkNode({ number: 2622, status: 'In progress', updatedAt: minsAgo(179), comments: [botCmt(minsAgo(200), W_BOT, `${BC.startedMarker} s`), botCmt(minsAgo(179), W_BOT, `${BC.attemptPrOpenedPrefix} tier=primary --> 179m`)] }),
        mkNode({ number: 2623, status: 'In progress', updatedAt: minsAgo(300), comments: [botCmt(minsAgo(320), W_BOT, `${BC.startedMarker} s`), botCmt(minsAgo(310), W_BOT, `${BC.attemptFailedPrefix} tier=primary stage=judge --> f`), botCmt(minsAgo(300), B_BOT, BC.requeueMarker)] }),
      ];
      const byId = new Map(guarded.map((n) => [n.id, n]));
      const calls = [];
      globalThis.fetch = mkBridgeFetch(calls, {
        graphql: (q, v) => {
          if (q.includes('issues(states: OPEN')) return gJson({ repository: { issues: gPage(lean(guarded)) } });
          if (q.includes('pullRequests(states: OPEN')) return gJson({ repository: { pullRequests: gPage([{ number: 3620, isDraft: true, headRefName: 'agent/issue-2620', headRefOid: prSha(2620), baseRefName: 'main', headRepository: { nameWithOwner: REPO }, author: W_GQL_AUTHOR }]) } });
          if (q.includes('nodes(ids: $ids)')) return gJson({ nodes: v.ids.map((id) => byId.get(id) ?? null) });
          if (q.includes('comments(last: 100, before: $before)')) return gJson({ node: { comments: { pageInfo: { hasPreviousPage: true, startCursor: null }, nodes: [botCmt(minsAgo(150), W_BOT, `${BC.startedMarker} truncated`)] } } });
          return undefined;
        },
      });
      const res = await recoverDeadInProgressWorkers('ghs_tok', nowMs);
      assert.deepEqual(res.recovered, []);
      assert.equal(calls.some((c) => c.url.includes('/comments')), false, 'guarded issues must never receive comments');
      assert.equal(calls.some((c) => String(c.body?.query ?? '').includes('updateProjectV2ItemFieldValue')), false, 'guarded issues must never mutate Project status');
    }

    // 4. End-to-end handleScheduled(): killSwitch=on skips dead-worker recovery; killSwitch=off runs sweepUnblocked + dead-worker recovery (both no-PR and REST-fallback open-PR) and enforces default per-tick cap = 8
    {
      const ksCalls = [];
      const kvStore = new Map();
      const stateKv = { get: async (k) => kvStore.get(k) ?? null, put: async (k, v) => { kvStore.set(k, v); } };
      globalThis.fetch = mkBridgeFetch(ksCalls, {});
      const ksOn = await handleScheduled({ cron: '*/2 * * * *' }, { ...mkTestEnv('l130-ks-on', async () => 'on'), BRIDGE_STATE_KV: stateKv }, { nowMs });
      assert.deepEqual([ksOn.killSwitch, ksOn.skipped, ksOn.deadWorkerRecovery, ksCalls.length], [true, true, undefined, 0]);

      kvStore.clear();
      const manyDead = Array.from({ length: 10 }, (_, idx) =>
        mkNode({
          number: 2701 + idx,
          status: 'In progress',
          updatedAt: minsAgo(400 - idx),
          comments: [botCmt(minsAgo(400 - idx), W_BOT, `${BC.startedMarker} stale`)],
        }),
      );
      const openPrDead = mkNode({
        number: 2701,
        status: 'In progress',
        updatedAt: minsAgo(500),
        blocking: [{ state: 'OPEN' }],
        comments: [botCmt(minsAgo(500), W_BOT, `${BC.startedMarker} stale open pr`)],
      });
      manyDead[0] = openPrDead;
      const byId = new Map(manyDead.map((n) => [n.id, n]));
      const schedCalls = [];
      globalThis.fetch = mkBridgeFetch(schedCalls, {
        rest: (u) => {
          if (u.endsWith('/pulls/3701')) {
            return Response.json({ number: 3701, state: 'open', draft: false, user: W_USER, mergeable: true, mergeable_state: 'blocked', auto_merge: null, head: { ref: 'agent/issue-2701', sha: prSha(2701), repo: { full_name: REPO } }, base: { ref: 'main', repo: { full_name: REPO } } });
          }
          if (u.includes('/pulls/3701/reviews')) {
            return Response.json([{ user: { type: 'Bot', login: BC.reviewBotLogin }, state: 'CHANGES_REQUESTED', commit_id: prSha(2701), submitted_at: minsAgo(520) }]);
          }
          if (u.includes(`/commits/${prSha(2701)}/check-runs`)) {
            return Response.json({ check_runs: [{ id: 1, name: CHECK_TIER0, status: 'completed', conclusion: 'success' }] });
          }
          return undefined;
        },
        graphql: (q, v) => {
          if (q.includes('issues(states: OPEN')) return gJson({ repository: { issues: gPage(lean(manyDead)) } });
          if (q.includes('pullRequests(states: OPEN')) {
            return gJson({ repository: { pullRequests: gPage([{ number: 3701, isDraft: false, baseRefName: 'main', headRefName: 'agent/issue-2701', headRefOid: prSha(2701), headRepository: { nameWithOwner: REPO }, autoMergeRequest: null, author: { __typename: 'Bot', login: W_BOT } }]) } });
          }
          if (q.includes('nodes(ids: $ids)')) return gJson({ nodes: v.ids.map((id) => byId.get(id) ?? null) });
          if (q.includes('updateProjectV2ItemFieldValue')) return gJson({ updateProjectV2ItemFieldValue: { projectV2Item: { id: v.item } } });
          return undefined;
        },
      });
      const schedOff = await handleScheduled({ cron: '*/2 * * * *' }, { ...mkTestEnv('l130-ks-off', async () => 'off'), BRIDGE_STATE_KV: stateKv }, { nowMs });
      assert.equal(schedOff.deadWorkerRecovery.maxRecoveries, 8);
      assert.deepEqual(schedOff.deadWorkerRecovery.recovered, [2701, 2702, 2703, 2704, 2705, 2706, 2707, 2708]);
      assert.equal(postedCmt(schedCalls, 2701)?.body?.body, BC.llmSendbackMarker);
      assert.deepEqual(statusMutationsFor(schedCalls, 'PVTI_I_2701'), [BC.statusOptions['In review']]);
      for (let n = 2702; n <= 2708; n++) {
        assert.equal(postedCmt(schedCalls, n)?.body?.body, BC.deadWorkerRecoveryMarker);
        assert.deepEqual(statusMutationsFor(schedCalls, `PVTI_I_${n}`), [BC.statusOptions.Ready]);
      }
      assert.equal(postedCmt(schedCalls, 2709), undefined, '9th stale issue capped by maxDeadWorkerRecoveriesPerTick=8');
      assert.equal(postedCmt(schedCalls, 2710), undefined, '10th stale issue capped by maxDeadWorkerRecoveriesPerTick=8');
      assert.ok(schedCalls.length <= 40, `steady-state tick with 8 recoveries must stay <=40 subrequests, got ${schedCalls.length}`);
    }

    // 5. Layer 4c (L-130 dropped outcome webhook recovery): explicitly inverts former Layer 4b #2612/#2613 (>180m attempt:failed & attempt:pr-opened), covers 0-PR & open-PR recovery, paginated #1818 shape, <=180m guard, unknown attempt:* exclusion, and requeueMarker clearing latestFinishedOutcomeKind while preserving latestWorkerLifecycleKind for stale-start suppression
    {
      const reqNode = mkNode({
        number: 2800,
        status: 'Backlog',
        updatedAt: minsAgo(300),
        comments: [
          botCmt(minsAgo(320), W_BOT, `${BC.startedMarker} s`),
          botCmt(minsAgo(310), W_BOT, `${BC.attemptPrOpenedPrefix} tier=primary --> pr`),
          botCmt(minsAgo(300), B_BOT, BC.requeueMarker),
        ],
      });
      const reqInspected = inspectIssueComments(reqNode, nowMs);
      assert.equal(reqInspected.latestFinishedOutcomeKind, null, 'requeueMarker must clear latestFinishedOutcomeKind');
      assert.equal(reqInspected.latestWorkerLifecycleKind, 'finished', 'requeueMarker must preserve latestWorkerLifecycleKind so delayed status:in-progress webhooks remain suppressed');
      assert.equal(reqInspected.leaseActive, false);
      assert.equal(reqInspected.hasUnhandledAttemptFailed, false);

      // Delayed status:in-progress webhook arriving after attempt:pr-opened + requeueMarker must still be suppressed as stale-in-progress
      const staleCalls = [];
      globalThis.fetch = mkBridgeFetch(staleCalls, {
        graphql: (q) => (q.includes('node(id: $id)') ? gJson({ node: reqNode }) : undefined),
      });
      const sendStaleWebhook = mkSignedWebhook(mkTestEnv('l4c-requeue-stale-start', async () => 'off'));
      const staleEv = mkCmtEv({ login: BC.workerBotLogin, type: 'Bot' }, `${BC.startedMarker} delayed`, { created_at: minsAgo(320) });
      staleEv.issue.number = 2800;
      staleEv.issue.node_id = reqNode.id;
      const staleRes = await sendStaleWebhook('issue_comment', staleEv);
      assert.equal(staleRes.status, 200);
      assert.deepEqual([acts(staleRes)[0].skipped, acts(staleRes)[0].reason], [true, 'stale-in-progress']);
      assert.equal(staleCalls.some((c) => String(c.body?.query ?? '').includes('updateProjectV2ItemFieldValue')), false);

      const droppedIssues = [
        // Inverted Layer 4b #2612 & #2613 expectations: >180m 0-PR dropped attempt:failed / attempt:pr-opened now recover to Ready + deadWorkerRecoveryMarker
        mkNode({ number: 2612, status: 'In progress', updatedAt: minsAgo(300), comments: [botCmt(minsAgo(310), W_BOT, `${BC.startedMarker} s`), botCmt(minsAgo(300), W_BOT, `${BC.attemptFailedPrefix} tier=primary stage=judge --> f`)] }),
        mkNode({ number: 2613, status: 'In progress', updatedAt: minsAgo(300), comments: [botCmt(minsAgo(310), W_BOT, `${BC.startedMarker} s`), botCmt(minsAgo(300), W_BOT, `${BC.attemptPrOpenedPrefix} tier=primary --> pr`)] }),
        mkNode({ number: 2801, status: 'In progress', updatedAt: minsAgo(181), comments: [botCmt(minsAgo(210), W_BOT, `${BC.startedMarker} s`), botCmt(minsAgo(181), W_BOT, `${BC.attemptFailedPrefix} tier=primary stage=agent --> f`)] }),
        mkNode({ number: 2802, status: 'In progress', updatedAt: minsAgo(200), comments: [botCmt(minsAgo(210), W_BOT, `${BC.startedMarker} s`), botCmt(minsAgo(200), W_BOT, `${BC.attemptPrOpenedPrefix} tier=primary --> pr`)] }),
        mkNode({ number: 2803, status: 'In progress', updatedAt: minsAgo(185), comments: [botCmt(minsAgo(200), W_BOT, `${BC.startedMarker} s`), botCmt(minsAgo(185), W_BOT, `${BC.attemptFailedPrefix} tier=primary stage=agent --> f`)] }),
        mkNode({ number: 2804, status: 'In progress', updatedAt: minsAgo(185), comments: [botCmt(minsAgo(200), W_BOT, `${BC.startedMarker} s`), botCmt(minsAgo(185), W_BOT, `${BC.attemptFailedPrefix} tier=primary stage=agent --> f`)] }),
        mkNode({ number: 2805, status: 'In progress', updatedAt: minsAgo(185), comments: [botCmt(minsAgo(200), W_BOT, `${BC.startedMarker} s`), botCmt(minsAgo(185), W_BOT, `${BC.attemptFailedPrefix} tier=primary stage=diff-review --> f`)] }),
        mkNode({ number: 2806, status: 'In progress', updatedAt: minsAgo(185), comments: [botCmt(minsAgo(200), W_BOT, `${BC.startedMarker} s`), botCmt(minsAgo(185), W_BOT, `${BC.attemptFailedPrefix} tier=primary stage=agent --> f`)] }),
        mkNode({ number: 2807, status: 'In progress', updatedAt: minsAgo(185), comments: [botCmt(minsAgo(200), W_BOT, `${BC.startedMarker} s`), botCmt(minsAgo(185), W_BOT, `${BC.attemptFailedPrefix} tier=primary stage=agent --> f`)] }),
        mkNode({ number: 2808, status: 'In progress', updatedAt: minsAgo(185), comments: [botCmt(minsAgo(200), W_BOT, `${BC.startedMarker} s`), botCmt(minsAgo(185), W_BOT, `${BC.attemptPrOpenedPrefix} tier=primary --> pr`)] }),
        mkNode({ number: 2809, status: 'In progress', updatedAt: minsAgo(185), comments: [botCmt(minsAgo(200), W_BOT, `${BC.startedMarker} s`), botCmt(minsAgo(185), W_BOT, `${BC.attemptPrOpenedPrefix} tier=primary --> pr`)] }),
        mkNode({ number: 2810, status: 'In progress', updatedAt: minsAgo(185), comments: [botCmt(minsAgo(850), W_BOT, `${BC.startedMarker} older`), botCmt(minsAgo(185), W_BOT, `${BC.attemptFailedPrefix} tier=primary stage=agent --> #1818 shape`)], commentsHasPrev: true, commentsCursor: 'cur_2810' }),
        mkNode({ number: 2811, status: 'In progress', updatedAt: minsAgo(185), comments: [botCmt(minsAgo(850), W_BOT, `${BC.startedMarker} older`), botCmt(minsAgo(185), W_BOT, `${BC.attemptFailedPrefix} tier=primary stage=agent --> decomposed on page 1`)], commentsHasPrev: true, commentsCursor: 'cur_2811' }),
        mkNode({ number: 2812, status: 'In progress', updatedAt: minsAgo(180), comments: [botCmt(minsAgo(210), W_BOT, `${BC.startedMarker} s`), botCmt(minsAgo(180), W_BOT, `${BC.attemptFailedPrefix} tier=primary stage=agent --> exact 180m open PR`)] }),
        mkNode({ number: 2813, status: 'In progress', updatedAt: minsAgo(179), comments: [botCmt(minsAgo(210), W_BOT, `${BC.startedMarker} s`), botCmt(minsAgo(179), W_BOT, `${BC.attemptPrOpenedPrefix} tier=primary --> 179m open PR`)] }),
        mkNode({ number: 2814, status: 'In progress', updatedAt: minsAgo(250), comments: [botCmt(minsAgo(270), W_BOT, `${BC.startedMarker} s`), botCmt(minsAgo(260), W_BOT, `${BC.attemptFailedPrefix} tier=primary stage=agent --> f`), botCmt(minsAgo(250), B_BOT, BC.requeueMarker)] }),
      ];
      const droppedPrs = [
        mkPr({ number: 3803, issue: 2803, shaVal: prSha(2803), reviews: [{ author: { __typename: 'Bot', login: R_BOT }, state: 'CHANGES_REQUESTED', commit: { oid: prSha(2803) }, submittedAt: minsAgo(215) }], checks: [{ databaseId: 1, name: CHECK_TIER0, status: 'COMPLETED', conclusion: 'SUCCESS' }] }),
        mkPr({ number: 3804, issue: 2804, shaVal: prSha(2804), mergeable: 'CONFLICTING', mergeStateStatus: 'DIRTY' }),
        mkPr({ number: 3805, issue: 2805, shaVal: prSha(2805), checks: [{ databaseId: 1, name: 'Tier-1 E2E', status: 'COMPLETED', conclusion: 'FAILURE', checkSuite: { app: { slug: 'github-actions' } } }] }),
        mkPr({ number: 3806, issue: 2806, shaVal: prSha(2806), checks: [{ databaseId: 1, name: CHECK_TIER0, status: 'IN_PROGRESS', conclusion: null }] }),
        mkPr({ number: 3807, issue: 2807, shaVal: prSha(2807), checks: [{ databaseId: 1, name: CHECK_TIER0, status: 'COMPLETED', conclusion: 'SUCCESS' }] }),
        mkPr({ number: 3808, issue: 2808, shaVal: prSha(2808), checks: [{ databaseId: 1, name: CHECK_TIER0, status: 'IN_PROGRESS', conclusion: null }] }),
        mkPr({ number: 3809, issue: 2809, shaVal: prSha(2809), reviews: [{ author: { __typename: 'Bot', login: R_BOT }, state: 'APPROVED', commit: { oid: prSha(2809) }, submittedAt: minsAgo(190) }], checks: [{ databaseId: 1, name: CHECK_TIER0, status: 'COMPLETED', conclusion: 'SUCCESS' }, { databaseId: 2, name: 'CodeQL', status: 'COMPLETED', conclusion: 'SUCCESS' }] }),
        mkPr({ number: 3810, issue: 2810, shaVal: prSha(2810), reviews: [{ author: { __typename: 'Bot', login: R_BOT }, state: 'CHANGES_REQUESTED', commit: { oid: prSha(2810) }, submittedAt: minsAgo(210) }], checks: [{ databaseId: 1, name: CHECK_TIER0, status: 'COMPLETED', conclusion: 'SUCCESS' }] }),
        mkPr({ number: 3812, issue: 2812, shaVal: prSha(2812), reviews: [{ author: { __typename: 'Bot', login: R_BOT }, state: 'CHANGES_REQUESTED', commit: { oid: prSha(2812) }, submittedAt: minsAgo(220) }], checks: [{ databaseId: 1, name: CHECK_TIER0, status: 'COMPLETED', conclusion: 'SUCCESS' }] }),
        mkPr({ number: 3813, issue: 2813, shaVal: prSha(2813), checks: [{ databaseId: 1, name: CHECK_TIER0, status: 'IN_PROGRESS', conclusion: null }] }),
      ];
      const byId = new Map(droppedIssues.map((n) => [n.id, n]));
      const calls = [];
      globalThis.fetch = mkBridgeFetch(calls, {
        rest: (u) => (u.includes('/pulls/3809/files?') ? Response.json([{ filename: 'docs/notes.md' }]) : undefined),
        graphql: (q, v) => {
          if (q.includes('nodes(ids: $ids)')) return gJson({ nodes: v.ids.map((id) => byId.get(id) ?? null) });
          if (q.includes('comments(last: 100, before: $before)')) {
            if (v.before === 'cur_2810') {
              return gJson({ node: { comments: { pageInfo: { hasPreviousPage: false, startCursor: null }, nodes: [botCmt(minsAgo(1500), B_BOT, BC.runMarker)] } } });
            }
            if (v.before === 'cur_2811') {
              return gJson({ node: { comments: { pageInfo: { hasPreviousPage: false, startCursor: null }, nodes: [botCmt(minsAgo(1500), W_BOT, '<!-- harness-v2:pm-decomposed prereq=#999 --> split')] } } });
            }
          }
          if (q.includes('updateProjectV2ItemFieldValue')) return gJson({ updateProjectV2ItemFieldValue: { projectV2Item: { id: v.item } } });
          return undefined;
        },
      });
      const res = await recoverDeadInProgressWorkers('ghs_tok', nowMs, {
        maxRecoveries: 15,
        maxSubrequests: 100,
        prefetchedIssues: { nodes: lean(droppedIssues), truncated: false },
        prefetchedPrs: { nodes: droppedPrs, truncated: false },
      });
      assert.deepEqual(
        [...res.recovered].sort((a, b) => a - b),
        [2612, 2613, 2801, 2802, 2803, 2804, 2805, 2806, 2807, 2808, 2809, 2810],
      );
      for (const n of [2612, 2613, 2801, 2802]) {
        assert.equal(postedCmt(calls, n)?.body?.body, BC.deadWorkerRecoveryMarker);
        assert.deepEqual(statusMutationsFor(calls, `PVTI_I_${n}`), [BC.statusOptions.Ready]);
      }
      assert.equal(postedCmt(calls, 2803)?.body?.body, BC.llmSendbackMarker);
      assert.equal(postedCmt(calls, 2804)?.body?.body, BC.mergeConflictMarker);
      assert.equal(postedCmt(calls, 2805)?.body?.body, `${BC.ciFailurePrefix}sha=${prSha(2805)} -->`);
      assert.equal(postedCmt(calls, 2806)?.body?.body, BC.retryMarker);
      assert.equal(postedCmt(calls, 2807)?.body?.body, BC.retryMarker);
      assert.equal(postedCmt(calls, 2808), undefined, 'dropped attempt:pr-opened with pending checks transitions In review without extra comment');
      assert.equal(postedCmt(calls, 2809)?.body?.body, `${BC.autoMergeRecheckPrefix}pr=#3809 sha=${prSha(2809)} -->`);
      assert.equal(postedCmt(calls, 2810)?.body?.body, BC.llmSendbackMarker);
      for (const n of [2803, 2804, 2805, 2806, 2807, 2808, 2809, 2810]) {
        assert.deepEqual(statusMutationsFor(calls, `PVTI_I_${n}`), [BC.statusOptions['In review']], `#${n} must transition In progress -> In review`);
      }
      for (const skipped of [2811, 2812, 2813, 2814]) {
        assert.equal(postedCmt(calls, skipped), undefined, `#${skipped} must strictly NOT be touched`);
        assert.deepEqual(statusMutationsFor(calls, `PVTI_I_${skipped}`), [], `#${skipped} must not mutate Status`);
      }
    }
  } finally {
    globalThis.fetch = origFetch;
    bridgeRuntime.sleep = origSleep;
  }
});

test('project-bridge Wave 36c (H-02, H-04, H-06, H-11): preserve pending LLM review across unrelated runs, >2,100-comment newest-window/?since= fallback, finish/closed freshness guards, and scope-matched required checks', async () => {
  const origFetch = globalThis.fetch;
  const origSleep = bridgeRuntime.sleep;
  const sleeps = [];
  bridgeRuntime.sleep = async (ms) => {
    sleeps.push(ms);
  };

  const R_BOT = 'oc-pm-for-signature-studio';
  const shaA = 'a'.repeat(40);
  const shaB = 'b'.repeat(40);
  const prM = `${BC.attemptPrOpenedPrefix} tier=primary --> PR`;
  const failM = `${BC.attemptFailedPrefix} tier=primary stage=agent --> fail`;
  const env = mkTestEnv('wave36c-secret');
  const sendWebhook = mkSignedWebhook(env);
  const okRun = (id, name, conclusion = 'success', status = 'completed', extra = {}) => ({
    id,
    name,
    status,
    conclusion,
    ...extra,
  });
  const mkNodeWithItemId = (opts) => {
    const n = mkBridgeNode(opts);
    if (n.projectItems.nodes[0]) n.projectItems.nodes[0].id = `PVTI_I_${opts.number}`;
    return n;
  };
  const lean = (a) =>
    a.map(({ id, number, state, author, repository, issueType, subIssues, projectItems }) => ({
      id,
      number,
      state,
      author,
      repository,
      issueType,
      subIssues,
      projectItems,
    }));

  try {
    // 1. H-02: Preserve pendingLlmReview & reviewChangesUnhandled across unrelated run:ci-failure / run:retry / run:merge-conflict / run / run:unblocked-retry; clear ONLY on review-addressing sendback or new head SHA
    {
      const nowMs = Date.parse('2026-12-14T10:00:00Z');
      const minsAgo = (m) => new Date(nowMs - m * 60_000).toISOString();
      const reviewCmt = botCmt(minsAgo(30), R_BOT, `${BC.llmReviewMarker} PR #2601 (${shaA.slice(0, 12)}): fix bug`);

      for (const [label, unrelatedBody] of [
        ['ci-failure-same-sha', `${BC.ciFailurePrefix}sha=${shaA} -->`],
        ['retry', BC.retryMarker],
        ['merge-conflict', BC.mergeConflictMarker],
        ['run', BC.runMarker],
        ['unblocked-retry', BC.unblockedRetryMarker],
      ]) {
        const afterUnrelated = inspectIssueComments(
          mkBridgeNode({
            number: 2600,
            comments: [reviewCmt, botCmt(minsAgo(20), B_BOT, unrelatedBody)],
          }),
          nowMs,
        );
        assert.deepEqual(
          afterUnrelated.pendingLlmReview,
          { prNumber: 2601, shaPrefix: shaA.slice(0, 12) },
          `${label}: unrelated bridge run must preserve pendingLlmReview`,
        );
        assert.equal(afterUnrelated.latestReviewSendbackAt, null, `${label}: unrelated bridge run must NOT update latestReviewSendbackAt`);
        assert.equal(afterUnrelated.latestBridgeRunAt, Date.parse(minsAgo(20)), `${label}: latestBridgeRunAt still tracks all bridge runs`);

        const afterUnrelatedStarted = inspectIssueComments(
          mkBridgeNode({
            number: 2600,
            comments: [
              reviewCmt,
              botCmt(minsAgo(20), B_BOT, unrelatedBody),
              botCmt(minsAgo(19), W_BOT, `${BC.startedMarker} worker`),
              botCmt(minsAgo(10), W_BOT, prM),
            ],
          }),
          nowMs,
        );
        assert.deepEqual(
          afterUnrelatedStarted.pendingLlmReview,
          { prNumber: 2601, shaPrefix: shaA.slice(0, 12) },
          `${label}: startedMarker for an unrelated run must still preserve pendingLlmReview`,
        );
      }

      // New head SHA via ci-failure clears old-SHA pendingLlmReview; llmSendbackMarker and sendbackMarker clear pendingLlmReview & update latestReviewSendbackAt
      const movedSha = inspectIssueComments(
        mkBridgeNode({
          number: 2600,
          comments: [reviewCmt, botCmt(minsAgo(15), B_BOT, `${BC.ciFailurePrefix}sha=${shaB} -->`)],
        }),
        nowMs,
      );
      assert.equal(movedSha.pendingLlmReview, null, 'new head SHA must clear stale pendingLlmReview');
      assert.equal(movedSha.latestReviewSendbackAt, null);

      for (const [label, sendbackBody] of [
        ['llm-sendback', BC.llmSendbackMarker],
        ['human-sendback', BC.sendbackMarker],
      ]) {
        const cleared = inspectIssueComments(
          mkBridgeNode({
            number: 2600,
            comments: [reviewCmt, botCmt(minsAgo(15), B_BOT, sendbackBody)],
          }),
          nowMs,
        );
        assert.equal(cleared.pendingLlmReview, null, `${label} must clear pendingLlmReview`);
        assert.equal(cleared.latestReviewSendbackAt, Date.parse(minsAgo(15)), `${label} must update latestReviewSendbackAt`);
      }

      // H-02 end-to-end: reconcileKillSwitchResume keeps reviewChangesUnhandled=true after run:ci-failure & run:retry on same SHA, then stops once llmSendbackMarker posts
      const mkResumePr = (num, issueNum, shaVal, revAt) => ({
        number: num,
        isDraft: false,
        headRefName: `agent/issue-${issueNum}`,
        headRefOid: shaVal,
        baseRefName: 'main',
        headRepository: { nameWithOwner: REPO },
        mergeable: 'MERGEABLE',
        mergeStateStatus: 'BLOCKED',
        autoMergeRequest: null,
        author: { __typename: 'Bot', login: W_BOT },
        reviews: {
          pageInfo: { hasNextPage: false, hasPreviousPage: false },
          nodes: [{ author: { __typename: 'Bot', login: R_BOT }, state: 'CHANGES_REQUESTED', commit: { oid: shaVal }, submittedAt: revAt }],
        },
        commits: {
          nodes: [
            {
              commit: {
                statusCheckRollup: {
                  contexts: {
                    pageInfo: { hasNextPage: false },
                    nodes: [{ __typename: 'CheckRun', databaseId: 1, name: CHECK_TIER0, status: 'COMPLETED', conclusion: 'SUCCESS', checkSuite: { app: { slug: 'github-actions' } } }],
                  },
                },
              },
            },
          ],
        },
      });
      const nCi = mkNodeWithItemId({
        number: 2601,
        status: 'In review',
        comments: [
          botCmt(minsAgo(50), W_BOT, prM),
          botCmt(minsAgo(35), B_BOT, `${BC.ciFailurePrefix}sha=${shaA} -->`),
          botCmt(minsAgo(34), W_BOT, `${BC.startedMarker} ci`),
          botCmt(minsAgo(25), W_BOT, prM),
        ],
      });
      const nRetry = mkNodeWithItemId({
        number: 2602,
        status: 'In review',
        comments: [
          botCmt(minsAgo(50), W_BOT, prM),
          botCmt(minsAgo(30), B_BOT, BC.retryMarker),
          botCmt(minsAgo(29), W_BOT, `${BC.startedMarker} retry`),
          botCmt(minsAgo(20), W_BOT, prM),
        ],
      });
      const nHandled = mkNodeWithItemId({
        number: 2603,
        status: 'In review',
        comments: [
          botCmt(minsAgo(50), W_BOT, prM),
          botCmt(minsAgo(30), B_BOT, BC.llmSendbackMarker),
          botCmt(minsAgo(29), W_BOT, `${BC.startedMarker} fix`),
          botCmt(minsAgo(20), W_BOT, prM),
        ],
      });
      const byIdH02 = new Map([nCi, nRetry, nHandled].map((n) => [n.id, n]));
      const resumeCalls = [];
      globalThis.fetch = mkBridgeFetch(resumeCalls, {
        graphql: (q, v) => {
          if (q.includes('issues(states: OPEN')) return gJson({ repository: { issues: gPage(lean([nCi, nRetry, nHandled])) } });
          if (q.includes('pullRequests(states: OPEN')) {
            return gJson({
              repository: {
                pullRequests: gPage([
                  mkResumePr(3601, 2601, shaA, minsAgo(40)),
                  mkResumePr(3602, 2602, shaA, minsAgo(40)),
                  mkResumePr(3603, 2603, shaA, minsAgo(40)),
                ]),
              },
            });
          }
          if (q.includes('nodes(ids: $ids)')) return gJson({ nodes: v.ids.map((id) => byIdH02.get(id) ?? null) });
          return undefined;
        },
      });
      const resH02 = await reconcileKillSwitchResume('ghs_h02', nowMs);
      assert.deepEqual(resH02.triggered, [2601, 2602], 'unrelated ci-failure/retry must NOT mark CHANGES_REQUESTED as handled, while llm-sendback must');
      assert.equal(postedCmt(resumeCalls, 2601)?.body?.body, BC.llmSendbackMarker);
      assert.equal(postedCmt(resumeCalls, 2602)?.body?.body, BC.llmSendbackMarker);
      assert.equal(postedCmt(resumeCalls, 2603), undefined);

      // H-02 end-to-end: recover-ci-failure & flush-pending-llm-sendback still dispatch llmSendbackMarker after unrelated ci-failure/retry on same SHA, and skip with stale-review-sha on new head SHA
      const agentPr = { number: 3604, state: 'open', draft: false, user: W_USER, head: { ref: 'agent/issue-2604', sha: shaA, repo: { id: 1, full_name: REPO } }, base: { ref: 'main', repo: { id: 1, full_name: REPO } } };
      for (const [mode, prHeadSha, expectPosted, expectReason] of [
        ['flush-same-sha-after-ci-failure-run', shaA, BC.llmSendbackMarker, null],
        ['flush-new-sha-clears-pending-review', shaB, undefined, 'stale-review-sha'],
      ]) {
        const calls = [];
        const finAt = new Date().toISOString();
        const tMinus = (m) => new Date(Date.now() - m * 60_000).toISOString();
        globalThis.fetch = mkBridgeFetch(calls, {
          rest: (u) => {
            if (u.endsWith('/pulls/3604')) return Response.json({ ...agentPr, head: { ...agentPr.head, sha: prHeadSha } });
            return undefined;
          },
          graphql: (q) =>
            q.includes('node(id: $id)')
              ? gJson({
                  node: mkNodeWithItemId({
                    number: 2604,
                    status: 'In review',
                    comments: [
                      botCmt(tMinus(30), R_BOT, `${BC.llmReviewMarker} PR #3604 (${shaA.slice(0, 12)}): fix`),
                      botCmt(tMinus(20), B_BOT, `${BC.ciFailurePrefix}sha=${shaA} -->`),
                      botCmt(tMinus(19), W_BOT, `${BC.startedMarker} ci`),
                      botCmt(finAt, W_BOT, prM),
                    ],
                  }),
                })
              : undefined,
        });
        const r = await sendWebhook('issue_comment', {
          ...mkCmtEv({ login: BC.workerBotLogin, type: 'Bot' }, prM, { created_at: finAt }),
          issue: { number: 2604, node_id: 'I_2604', state: 'open' },
        });
        assert.equal(postedCmt(calls, 2604)?.body?.body, expectPosted, mode);
        if (expectReason) assert.equal(acts(r)[1].reason, expectReason, mode);
      }

      // recover-ci-failure (LLM-review-only failure with CHANGES_REQUESTED review + subsequent unrelated run:retry) MUST launch llmSendbackMarker instead of skipping llm-review-handled
      const ciRevCalls = [];
      const tAgo = (m) => new Date(Date.now() - m * 60_000).toISOString();
      globalThis.fetch = mkBridgeFetch(ciRevCalls, {
        rest: (u) => {
          if (u.includes(`/commits/${shaA}/pulls`)) return Response.json([agentPr]);
          if (u.includes('/check-suites/9604/check-runs')) {
            return Response.json({ check_runs: [{ id: 1, name: CHECK_LLM_REVIEW, status: 'completed', conclusion: 'failure', app: { slug: 'github-actions' } }] });
          }
          if (u.includes('/pulls/3604/reviews')) {
            return Response.json([{ user: { type: 'Bot', login: BC.reviewBotLogin }, state: 'CHANGES_REQUESTED', commit_id: shaA, submitted_at: tAgo(30) }]);
          }
          return undefined;
        },
        graphql: (q) =>
          q.includes('issue(number: $number)')
            ? gJson({
                repository: {
                  issue: mkNodeWithItemId({
                    number: 2604,
                    status: 'In review',
                    comments: [
                      botCmt(tAgo(40), W_BOT, prM),
                      botCmt(tAgo(20), B_BOT, BC.retryMarker),
                      botCmt(tAgo(10), W_BOT, prM),
                    ],
                  }),
                },
              })
            : undefined,
      });
      const ciRevRes = await sendWebhook('check_suite', {
        action: 'completed',
        repository: { full_name: REPO },
        check_suite: { id: 9604, app: { slug: 'github-actions' }, conclusion: 'failure', head_branch: 'agent/issue-2604', head_sha: shaA, pull_requests: [] },
      });
      assert.equal(ciRevRes.status, 200);
      assert.equal(postedCmt(ciRevCalls, 2604)?.body?.body, BC.llmSendbackMarker);
    }

    // 2. H-04: >2,100-comment issues never permanently fail verified=false (newest-window >=24h + ?since= fallback matching Wave 28a, while still failing closed on null nodes / unverified bursts)
    {
      const nowMs = Date.now();
      const agoIso = (m) => new Date(nowMs - m * 60_000).toISOString();
      const longPr = { number: 3700, state: 'open', draft: false, user: W_USER, head: { ref: 'agent/issue-2700', sha: shaA, repo: { id: 1, full_name: REPO } }, base: { ref: 'main', repo: { id: 1, full_name: REPO } } };

      // 2a. >2,100-comment issue whose 20 backward GraphQL pages already span >=24h: recover-ci-failure & flush-pending-llm-sendback succeed with 0 REST comment calls
      for (const [label, extraPage20Cmt, expectPosted, expectReason] of [
        ['over-2100-recovers-ci-failure', null, `${BC.ciFailurePrefix}sha=${shaA} -->`, null],
        ['over-2100-honors-retried-sha-on-page-20', botCmt(agoIso(30 * 60), B_BOT, `${BC.ciFailurePrefix}sha=${shaA} -->`), undefined, 'already-retried-sha'],
      ]) {
        let gqlPages = 0;
        const calls = [];
        globalThis.fetch = mkBridgeFetch(calls, {
          rest: (u) => {
            if (u.includes(`/commits/${shaA}/pulls`)) return Response.json([longPr]);
            if (u.includes('/check-suites/9700/check-runs')) {
              return Response.json({ check_runs: [okRun(1, 'Tier-1 E2E (smoke-dpr1)', 'failure')] });
            }
            if (u.includes('/issues/2700/comments?')) throw new Error(`unexpected REST comment fetch: ${u}`);
            return undefined;
          },
          graphql: (q, v) => {
            if (q.includes('issue(number: $number)')) {
              return gJson({
                repository: {
                  issue: mkNodeWithItemId({
                    number: 2700,
                    status: 'In review',
                    comments: [botCmt(agoIso(15), W_BOT, prM)],
                    commentsHasPrev: true,
                    commentsCursor: 'cur_20',
                  }),
                },
              });
            }
            if (q.includes('comments(last: 100, before: $before)')) {
              gqlPages++;
              const idx = Number(String(v.before).slice(4));
              const pageNodes =
                idx === 1
                  ? [
                      ...(extraPage20Cmt ? [extraPage20Cmt] : []),
                      { createdAt: agoIso(36 * 60), author: { __typename: 'User', login: 'pycabbage' }, body: 'older than 24h' },
                    ]
                  : [{ createdAt: agoIso((21 - idx) * 90), author: { __typename: 'User', login: 'pycabbage' }, body: `page ${idx}` }];
              return gJson({
                node: {
                  comments: {
                    pageInfo: { hasPreviousPage: true, startCursor: `cur_${idx - 1}` },
                    nodes: pageNodes,
                  },
                },
              });
            }
            return undefined;
          },
        });
        const r = await sendWebhook('check_suite', {
          action: 'completed',
          repository: { full_name: REPO },
          check_suite: { id: 9700, app: { slug: 'github-actions' }, conclusion: 'failure', head_branch: 'agent/issue-2700', head_sha: shaA, pull_requests: [] },
        });
        assert.equal(gqlPages, 20, label);
        assert.equal(postedCmt(calls, 2700)?.body?.body, expectPosted, label);
        if (expectReason) assert.equal(acts(r)[0].reason, expectReason, label);
      }

      // 2b. >2,100-comment issue on flush-pending-llm-sendback: flushes pending LLM review without failing unverified-comments
      {
        let gqlPages = 0;
        const calls = [];
        const finAt = agoIso(0);
        globalThis.fetch = mkBridgeFetch(calls, {
          rest: (u) => (u.endsWith('/pulls/3700') ? Response.json(longPr) : undefined),
          graphql: (q, v) => {
            if (q.includes('node(id: $id)') && q.includes('comments(last: 100)')) {
              return gJson({
                node: mkNodeWithItemId({
                  number: 2700,
                  status: 'In review',
                  comments: [
                    botCmt(agoIso(10), W_BOT, `${BC.startedMarker} s`),
                    botCmt(agoIso(2), R_BOT, `${BC.llmReviewMarker} PR #3700 (${shaA.slice(0, 12)}): fix`),
                    botCmt(finAt, W_BOT, prM),
                  ],
                  commentsHasPrev: true,
                  commentsCursor: 'cur_20',
                }),
              });
            }
            if (q.includes('comments(last: 100, before: $before)')) {
              gqlPages++;
              const idx = Number(String(v.before).slice(4));
              return gJson({
                node: {
                  comments: {
                    pageInfo: { hasPreviousPage: true, startCursor: `cur_${idx - 1}` },
                    nodes: [{ createdAt: agoIso(idx === 1 ? 30 * 60 : (21 - idx) * 60), author: { __typename: 'User', login: 'pycabbage' }, body: `p${idx}` }],
                  },
                },
              });
            }
            return undefined;
          },
        });
        const r = await sendWebhook('issue_comment', {
          ...mkCmtEv({ login: BC.workerBotLogin, type: 'Bot' }, prM, { created_at: finAt }),
          issue: { number: 2700, node_id: 'I_2700', state: 'open' },
        });
        assert.equal(gqlPages, 23, '3 tail pages for set-status In review + 20 full pages for flush-pending-llm-sendback');
        assert.equal(postedCmt(calls, 2700)?.body?.body, BC.llmSendbackMarker);
        assert.equal(acts(r)[1].triggered, true);
      }

      // 2b2. >2,100-comment issue on reconcileKillSwitchResume:
      // - No-PR burst whose pm-decomposed marker sits beyond the truncated 2,100-comment / 1,000-comment ?since= tail (windowVerified=true, pmDecomposedVerified=false) fails closed (does NOT misroute to plain retry!)
      // - No-PR >2,100-comment issue whose pm-decomposed state IS resolved inside the verified tail (pmDecomposedVerified=true) resumes cleanly (unblocked-retry or retry)
      // - Open-PR >2,100-comment issue whose prior ci-failure predates the 24h window recovers boundedly once per window via windowVerified even without pmDecomposedVerified
      {
        const mkTailHydrateMock = (nodeMap, page1Extra, oldestMins = 180, sinceTruncated = true) => ({
          rest: (u) => {
            if (u.includes('/comments?since=')) {
              if (sinceTruncated) {
                return Response.json(
                  Array.from({ length: 100 }, (_, i) => ({
                    id: 5000 + i,
                    created_at: agoIso(5),
                    user: { login: 'pycabbage', type: 'User' },
                    body: `burst-${i}`,
                  })),
                );
              }
              return Response.json([]);
            }
            return undefined;
          },
          graphql: (q, v) => {
            if (q.includes('issues(states: OPEN')) return gJson({ repository: { issues: gPage(lean([...nodeMap.values()])) } });
            if (q.includes('pullRequests(states: OPEN')) return gJson({ repository: { pullRequests: gPage([]) } });
            if (q.includes('nodes(ids: $ids)')) return gJson({ nodes: v.ids.map((id) => nodeMap.get(id) ?? null) });
            if (q.includes('comments(last: 100, before: $before)')) {
              const idx = Number(String(v.before).slice(4));
              const extra = idx === 1 ? page1Extra : [];
              return gJson({
                node: {
                  comments: {
                    pageInfo: { hasPreviousPage: true, startCursor: `cur_${idx - 1}` },
                    nodes: [
                      ...extra,
                      { createdAt: agoIso(idx === 1 ? oldestMins : 15), author: { __typename: 'User', login: 'pycabbage' }, body: `r${idx}` },
                    ],
                  },
                },
              });
            }
            return undefined;
          },
        });

        // Case A: >1,000-comment burst where older pm-decomposed sits beyond the truncated 2,100-comment tail -> pmDecomposedVerified=false -> fails closed (no plain retry!)
        const burstBeyondTailNode = mkNodeWithItemId({
          number: 2701,
          status: 'In review',
          comments: [botCmt(agoIso(20), W_BOT, failM)],
          commentsHasPrev: true,
          commentsCursor: 'cur_20',
        });
        const burstFailClosedCalls = [];
        globalThis.fetch = mkBridgeFetch(
          burstFailClosedCalls,
          mkTailHydrateMock(new Map([[burstBeyondTailNode.id, burstBeyondTailNode]]), [], 180, true),
        );
        const resFailClosed = await reconcileKillSwitchResume('ghs_h04_resume_fc', nowMs, { maxSubrequests: 80 });
        assert.deepEqual(
          [resFailClosed.triggered, resFailClosed.completed, postedCmt(burstFailClosedCalls, 2701)],
          [[], true, undefined],
          'no-PR >2,100-comment burst with unresolved pm-decomposed beyond tail must fail closed instead of routing to plain retry',
        );

        // Case B: pm-decomposed resolved inside the verified tail -> resumes via unblocked-retry
        const tailDecompNode = mkNodeWithItemId({
          number: 2702,
          status: 'Backlog',
          blockedBy: [{ state: 'CLOSED' }],
          comments: [
            botCmt(agoIso(30), W_BOT, `${BC.startedMarker} s`),
            botCmt(agoIso(25), W_BOT, '<!-- harness-v2:pm-decomposed prereq=#999 --> split'),
            botCmt(agoIso(20), W_BOT, failM),
          ],
          commentsHasPrev: true,
          commentsCursor: 'cur_20',
        });
        const tailDecompCalls = [];
        globalThis.fetch = mkBridgeFetch(
          tailDecompCalls,
          mkTailHydrateMock(new Map([[tailDecompNode.id, tailDecompNode]]), [], 30 * 60, false),
        );
        const resTailDecomp = await reconcileKillSwitchResume('ghs_h04_resume_decomp', nowMs, { maxSubrequests: 80 });
        assert.deepEqual(
          [resTailDecomp.triggered, postedCmt(tailDecompCalls, 2702)?.body?.body],
          [[2702], BC.unblockedRetryMarker],
        );

        // Case C: sendback + attempt:failed inside the verified tail -> pmDecomposedVerified=true -> resumes via retry
        const tailResolvedRetryNode = mkNodeWithItemId({
          number: 2703,
          status: 'In review',
          comments: [botCmt(agoIso(40), B_BOT, BC.sendbackMarker), botCmt(agoIso(20), W_BOT, failM)],
          commentsHasPrev: true,
          commentsCursor: 'cur_20',
        });
        const tailRetryCalls = [];
        globalThis.fetch = mkBridgeFetch(
          tailRetryCalls,
          mkTailHydrateMock(new Map([[tailResolvedRetryNode.id, tailResolvedRetryNode]]), [], 30 * 60, false),
        );
        const resTailRetry = await reconcileKillSwitchResume('ghs_h04_resume_retry', nowMs, { maxSubrequests: 80 });
        assert.deepEqual(
          [resTailRetry.triggered, postedCmt(tailRetryCalls, 2703)?.body?.body],
          [[2703], BC.retryMarker],
        );

        // Case D: open-PR >2,100-comment issue whose old ci-failure predates the 24h window recovers boundedly once via windowVerified even when pmDecomposedVerified=false
        const openPrWindowNode = mkNodeWithItemId({
          number: 2704,
          status: 'In review',
          comments: [botCmt(agoIso(20), W_BOT, prM)],
          commentsHasPrev: true,
          commentsCursor: 'cur_20',
        });
        const openPrWindowPr = {
          number: 3704,
          isDraft: false,
          headRefName: 'agent/issue-2704',
          headRefOid: shaA,
          baseRefName: 'main',
          headRepository: { nameWithOwner: REPO },
          mergeable: 'MERGEABLE',
          mergeStateStatus: 'BLOCKED',
          autoMergeRequest: null,
          author: { __typename: 'Bot', login: W_BOT },
          reviews: { pageInfo: { hasNextPage: false, hasPreviousPage: false }, nodes: [] },
          commits: {
            nodes: [
              {
                commit: {
                  statusCheckRollup: {
                    contexts: {
                      pageInfo: { hasNextPage: false },
                      nodes: [
                        { __typename: 'CheckRun', databaseId: 1, name: CHECK_TIER0, status: 'COMPLETED', conclusion: 'FAILURE', checkSuite: { app: { slug: 'github-actions' } } },
                      ],
                    },
                  },
                },
              },
            ],
          },
        };
        const openPrWindowCalls = [];
        globalThis.fetch = mkBridgeFetch(openPrWindowCalls, {
          graphql: (q, v) => {
            if (q.includes('issues(states: OPEN')) return gJson({ repository: { issues: gPage(lean([openPrWindowNode])) } });
            if (q.includes('pullRequests(states: OPEN')) return gJson({ repository: { pullRequests: gPage([openPrWindowPr]) } });
            if (q.includes('nodes(ids: $ids)')) return gJson({ nodes: [openPrWindowNode] });
            if (q.includes('comments(last: 100, before: $before)')) {
              const idx = Number(String(v.before).slice(4));
              return gJson({
                node: {
                  comments: {
                    pageInfo: { hasPreviousPage: true, startCursor: `cur_${idx - 1}` },
                    nodes: [{ createdAt: agoIso(idx === 1 ? 30 * 60 : (21 - idx) * 60), author: { __typename: 'User', login: 'pycabbage' }, body: `w${idx}` }],
                  },
                },
              });
            }
            return undefined;
          },
        });
        const resOpenPrWindow = await reconcileKillSwitchResume('ghs_h04_open_pr', nowMs, { maxSubrequests: 80 });
        assert.deepEqual(
          [resOpenPrWindow.triggered, postedCmt(openPrWindowCalls, 2704)?.body?.body],
          [[2704], `${BC.ciFailurePrefix}sha=${shaA} -->`],
          'open-PR >2,100-comment issue with older ci-failure outside 24h window recovers boundedly once via windowVerified',
        );
      }

      // 2c. >2,100-comment burst issue (<24h across 20 GraphQL pages) falls back to REST ?since= (24h window):
      // honors older marker from ?since=, falls back to >=130m GraphQL tail if ?since= truncates, and fails closed if <130m AND ?since= truncates or null node present
      for (const [label, oldestGqlMins, sinceResp, hasNullOnPage20, expectBody, expectReason] of [
        [
          'burst-since-honors-5h-old-ci-failure',
          30,
          [
            { id: 2050, created_at: agoIso(300), user: { login: BC.botLogin, type: 'Bot' }, body: `${BC.ciFailurePrefix}sha=${shaA} -->` },
            { id: 2200, created_at: agoIso(10), user: { login: BC.workerBotLogin, type: 'Bot' }, body: prM },
          ],
          false,
          undefined,
          'already-retried-sha',
        ],
        [
          'burst-since-clear-dispatches-ci-failure',
          30,
          [{ id: 2200, created_at: agoIso(10), user: { login: BC.workerBotLogin, type: 'Bot' }, body: prM }],
          false,
          `${BC.ciFailurePrefix}sha=${shaA} -->`,
          null,
        ],
        [
          'burst-since-truncated-but-gql-tail-exceeds-lease-recovers',
          180,
          { notAnArray: true },
          false,
          `${BC.ciFailurePrefix}sha=${shaA} -->`,
          null,
        ],
        [
          'burst-since-truncated-and-short-gql-tail-fails-closed',
          30,
          { notAnArray: true },
          false,
          undefined,
          'unverified-comments',
        ],
        [
          'over-2100-with-null-node-fails-closed',
          30 * 60,
          [],
          true,
          undefined,
          'unverified-comments',
        ],
      ]) {
        const calls = [];
        globalThis.fetch = mkBridgeFetch(calls, {
          rest: (u) => {
            if (u.includes(`/commits/${shaA}/pulls`)) return Response.json([longPr]);
            if (u.includes('/check-suites/9701/check-runs')) {
              return Response.json({ check_runs: [okRun(1, 'Tier-1 E2E (smoke-dpr1)', 'failure')] });
            }
            if (u.includes('/issues/2700/comments?since=')) return Response.json(sinceResp);
            return undefined;
          },
          graphql: (q, v) => {
            if (q.includes('issue(number: $number)')) {
              return gJson({
                repository: {
                  issue: mkNodeWithItemId({
                    number: 2700,
                    status: 'In review',
                    comments: [botCmt(agoIso(10), W_BOT, prM)],
                    commentsHasPrev: true,
                    commentsCursor: 'cur_20',
                  }),
                },
              });
            }
            if (q.includes('comments(last: 100, before: $before)')) {
              const idx = Number(String(v.before).slice(4));
              return gJson({
                node: {
                  comments: {
                    pageInfo: { hasPreviousPage: true, startCursor: `cur_${idx - 1}` },
                    nodes:
                      idx === 1 && hasNullOnPage20
                        ? [null]
                        : [{ createdAt: agoIso(idx === 1 ? oldestGqlMins : 15), author: { __typename: 'User', login: 'pycabbage' }, body: `b${idx}` }],
                  },
                },
              });
            }
            return undefined;
          },
        });
        const r = await sendWebhook('check_suite', {
          action: 'completed',
          repository: { full_name: REPO },
          check_suite: { id: 9701, app: { slug: 'github-actions' }, conclusion: 'failure', head_branch: 'agent/issue-2700', head_sha: shaA, pull_requests: [] },
        });
        assert.equal(postedCmt(calls, 2700)?.body?.body, expectBody, label);
        if (expectReason) assert.equal(acts(r)[0].reason, expectReason, label);
        if (!hasNullOnPage20 && oldestGqlMins < 24 * 60) {
          assert.equal(calls.some((c) => c.method === 'GET' && c.url.includes('/issues/2700/comments?since=')), true, `${label}: must use ?since= fallback`);
        }
      }
    }

    // 3. H-06: agent-finished-in-review freshness guard (both set-status and flush-pending-llm-sendback) & issues.closed live issue.state re-fetch before moving Project #3 to Done
    {
      const nowMs = Date.now();
      const agoIso = (m) => new Date(nowMs - m * 60_000).toISOString();
      const pr2800 = { number: 3800, state: 'open', draft: false, user: W_USER, head: { ref: 'agent/issue-2800', sha: shaA, repo: { id: 1, full_name: REPO } }, base: { ref: 'main', repo: { id: 1, full_name: REPO } } };

      for (const [label, cmts, eventCreatedAt, expectStatusMut, expectReason0, expectReason1] of [
        [
          'delayed-pr-opened-behind-two-newer-started-skips-both-actions',
          [
            botCmt(agoIso(5), W_BOT, prM),
            botCmt(agoIso(4), R_BOT, `${BC.llmReviewMarker} PR #3800 (${shaA.slice(0, 12)}): fix`),
            botCmt(agoIso(3), W_BOT, `${BC.startedMarker} s2`),
            botCmt(agoIso(1), W_BOT, `${BC.startedMarker} s3`),
          ],
          agoIso(5),
          false,
          'stale-in-review',
          'in-flight-lease',
        ],
        [
          'delayed-pr-opened-behind-newer-finish-skips-both-actions',
          [
            botCmt(agoIso(10), W_BOT, prM),
            botCmt(agoIso(8), R_BOT, `${BC.llmReviewMarker} PR #3800 (${shaA.slice(0, 12)}): fix`),
            botCmt(agoIso(2), W_BOT, failM),
          ],
          agoIso(10),
          false,
          'stale-in-review',
          'stale-in-review',
        ],
        [
          'delayed-pr-opened-behind-requeue-marker-skips-both-actions',
          [
            botCmt(agoIso(10), W_BOT, prM),
            botCmt(agoIso(5), B_BOT, BC.requeueMarker),
          ],
          agoIso(10),
          false,
          'stale-in-review',
          'stale-in-review',
        ],
        [
          'missing-created-at-with-in-flight-lease-skips',
          [botCmt(agoIso(20), W_BOT, `${BC.startedMarker} active-start`)],
          undefined,
          false,
          'stale-in-review',
          'in-flight-lease',
        ],
        [
          'missing-created-at-with-expired-lease-is-not-wedged',
          [botCmt(agoIso(200), W_BOT, `${BC.startedMarker} abandoned-start`)],
          undefined,
          true,
          null,
          'no-pending-llm-review',
        ],
        [
          'fresh-pr-opened-after-started-transitions-to-in-review',
          [botCmt(agoIso(10), W_BOT, `${BC.startedMarker} s1`), botCmt(agoIso(1), W_BOT, prM)],
          agoIso(1),
          true,
          null,
          'no-pending-llm-review',
        ],
      ]) {
        const calls = [];
        globalThis.fetch = mkBridgeFetch(calls, {
          rest: (u) => (u.endsWith('/pulls/3800') ? Response.json(pr2800) : undefined),
          graphql: (q) =>
            q.includes('node(id: $id)')
              ? gJson({ node: mkNodeWithItemId({ number: 2800, status: 'In progress', comments: cmts }) })
              : undefined,
        });
        const r = await sendWebhook('issue_comment', {
          ...mkCmtEv({ login: BC.workerBotLogin, type: 'Bot' }, prM, eventCreatedAt ? { created_at: eventCreatedAt } : {}),
          issue: { number: 2800, node_id: 'I_2800', state: 'open' },
        });
        const mutated = calls.some((c) => c.url.endsWith('/graphql') && String(c.body?.query ?? '').includes('updateProjectV2ItemFieldValue'));
        assert.equal(mutated, expectStatusMut, label);
        assert.equal(postedCmt(calls, 2800), undefined, `${label}: stale finish must never post sendback`);
        if (expectReason0) assert.deepEqual([acts(r)[0].skipped, acts(r)[0].reason], [true, expectReason0], label);
        else assert.equal(acts(r)[0].status, 'In review', label);
        assert.deepEqual([acts(r)[1].skipped, acts(r)[1].reason], [true, expectReason1], label);
      }

      // H-06 + L-119 issues.closed live state re-fetch:
      // (a) confirmed reopen (state=open with updated_at > closed_at) skips Done terminally (HTTP 200, 0 retries, 0 Project #3 writes);
      // (b) read-replica lag (state=open with updated_at <= closed_at initially, catching up to state=closed on +15s waitUntil retry) retries passively and writes Done (zero L-119 dead-end);
      // (c) ambiguous reopen without timestamps runs bounded [15s, 30s, 60s] retries and NEVER writes Done;
      // (d) truly closed issue moves to Done immediately (HTTP 200, 0 retries).
      const mkCtx = () => {
        const pending = [];
        return {
          pending,
          ctx: {
            waitUntil(p) {
              pending.push(p);
            },
          },
        };
      };
      const sendWithCtx = async (event, payload, ctx) => {
        const body = JSON.stringify(payload);
        const res = await app.request(
          '/webhook',
          { method: 'POST', body, headers: { 'x-github-event': event, 'x-hub-signature-256': signBody(env.GITHUB_WEBHOOK_SECRET, body) } },
          env,
          ctx,
        );
        return { status: res.status, json: await res.json() };
      };
      const closedAtIso = '2026-12-14T10:00:00Z';
      const reopenedAfterIso = '2026-12-14T10:00:05Z';
      const stalePreCloseIso = '2026-12-14T09:59:50Z';
      const waitUntilSleeps = () => sleeps.filter((ms) => WEBHOOK_WAIT_UNTIL_RETRY_DELAYS_MS.includes(ms));

      // (a) Confirmed reopen: terminal skip, HTTP 200, 0 retries, 0 Done writes
      {
        sleeps.length = 0;
        const calls = [];
        globalThis.fetch = mkBridgeFetch(calls, {
          rest: (u) => {
            if (u.endsWith('/issues/2801')) return Response.json({ number: 2801, state: 'open', updated_at: reopenedAfterIso });
            if (u.includes('/dependencies/blocking')) return Response.json([]);
            return undefined;
          },
          graphql: (q) => emptySweepGql(q),
        });
        const { pending, ctx } = mkCtx();
        const r = await sendWithCtx(
          'issues',
          {
            action: 'closed',
            repository: { full_name: REPO },
            issue: { number: 2801, node_id: 'I_2801', state: 'closed', closed_at: closedAtIso, updated_at: closedAtIso },
          },
          ctx,
        );
        assert.deepEqual([r.status, r.json.ok, r.json.retryScheduled, pending.length], [200, true, undefined, 0]);
        assert.deepEqual([acts(r)[0].skipped, acts(r)[0].reason], [true, 'issue-reopened']);
        assert.equal(
          calls.some((c) => c.url.endsWith('/graphql') && String(c.body?.query ?? '').includes('updateProjectV2ItemFieldValue')),
          false,
        );
      }

      // (b) L-119 read-replica lag right after close -> transient retry at +15s sees state=closed and writes Done
      {
        sleeps.length = 0;
        let replicaCaughtUp = false;
        const calls = [];
        globalThis.fetch = mkBridgeFetch(calls, {
          rest: (u) => {
            if (u.endsWith('/issues/2802')) {
              return Response.json(
                replicaCaughtUp
                  ? { number: 2802, state: 'closed', updated_at: closedAtIso }
                  : { number: 2802, state: 'open', updated_at: stalePreCloseIso },
              );
            }
            if (u.includes('/dependencies/blocking')) return Response.json([]);
            return undefined;
          },
          graphql: (q) => emptySweepGql(q),
        });
        const prevSleep = bridgeRuntime.sleep;
        bridgeRuntime.sleep = async (ms) => {
          sleeps.push(ms);
          if (ms === 15_000) replicaCaughtUp = true;
        };
        try {
          const { pending, ctx } = mkCtx();
          const r = await sendWithCtx(
            'issues',
            {
              action: 'closed',
              repository: { full_name: REPO },
              issue: { number: 2802, node_id: 'I_2802', state: 'closed', closed_at: closedAtIso, updated_at: closedAtIso },
            },
            ctx,
          );
          assert.deepEqual([r.status, r.json.ok, r.json.retryScheduled, pending.length], [500, false, true, 1]);
          assert.deepEqual([acts(r)[0].skipped, acts(r)[0].reason], [true, 'issue-reopened']);
          assert.equal(
            calls.some((c) => c.url.endsWith('/graphql') && String(c.body?.query ?? '').includes('updateProjectV2ItemFieldValue')),
            false,
            'initial lagged open read must NOT write Done before retry confirms closed',
          );
          await Promise.all(pending);
          assert.deepEqual(waitUntilSleeps(), [15_000]);
          assert.equal(
            calls.some(
              (c) =>
                c.url.endsWith('/graphql') &&
                String(c.body?.query ?? '').includes('updateProjectV2ItemFieldValue') &&
                c.body?.variables?.option === BC.statusOptions.Done,
            ),
            true,
            'waitUntil retry must move issue to Done once replica reports state=closed',
          );
        } finally {
          bridgeRuntime.sleep = prevSleep;
        }
      }

      // (c) Ambiguous non-closed live state without newer timestamp runs bounded [15s, 30s, 60s] retries and NEVER writes Done
      {
        sleeps.length = 0;
        const calls = [];
        globalThis.fetch = mkBridgeFetch(calls, {
          rest: (u) => {
            if (u.endsWith('/issues/2803')) return Response.json({ number: 2803, state: 'open' });
            if (u.includes('/dependencies/blocking')) return Response.json([]);
            return undefined;
          },
          graphql: (q) => emptySweepGql(q),
        });
        const { pending, ctx } = mkCtx();
        const r = await sendWithCtx(
          'issues',
          { action: 'closed', repository: { full_name: REPO }, issue: { number: 2803, node_id: 'I_2803', state: 'closed' } },
          ctx,
        );
        assert.deepEqual([r.status, r.json.retryScheduled, pending.length], [500, true, 1]);
        await Promise.all(pending);
        assert.deepEqual(waitUntilSleeps(), [15_000, 30_000, 60_000]);
        assert.equal(
          calls.some((c) => c.url.endsWith('/graphql') && String(c.body?.query ?? '').includes('updateProjectV2ItemFieldValue')),
          false,
        );
      }

      // (d) Truly closed issue moves to Done immediately with HTTP 200 and 0 retries
      {
        sleeps.length = 0;
        const calls = [];
        globalThis.fetch = mkBridgeFetch(calls, {
          rest: (u) => {
            if (u.endsWith('/issues/2804')) return Response.json({ number: 2804, state: 'closed', updated_at: closedAtIso });
            if (u.includes('/dependencies/blocking')) return Response.json([]);
            return undefined;
          },
          graphql: (q) => emptySweepGql(q),
        });
        const { pending, ctx } = mkCtx();
        const r = await sendWithCtx(
          'issues',
          { action: 'closed', repository: { full_name: REPO }, issue: { number: 2804, node_id: 'I_2804', state: 'closed', closed_at: closedAtIso } },
          ctx,
        );
        assert.deepEqual([r.status, r.json.ok, r.json.retryScheduled, pending.length], [200, true, undefined, 0]);
        assert.equal(acts(r)[0].status, 'Done');
        assert.equal(
          calls.some(
            (c) =>
              c.url.endsWith('/graphql') &&
              String(c.body?.query ?? '').includes('updateProjectV2ItemFieldValue') &&
              c.body?.variables?.option === BC.statusOptions.Done,
          ),
          true,
        );
      }
    }

    // 4. H-11: Scope-matched required checks in inspectCommitChecksForRecheck
    //    Source of truth: tools/harness-v2/auto-merge-gate.mjs (pm-work/project-bridge/src/index.ts is single-file zero-comment, so parity is enforced here).
    //    Note: Dependabot PR commit check-runs intentionally require only CHECK_TIER0 here because Tier-1 E2E/engine builds run externally on main via issue_comment and are enforced by auto-merge-gate.mjs.
    {
      // 4a. 1:1 parity with tools/harness-v2/auto-merge-gate.mjs across every path category (including renames via previous_filename)
      for (const files of [
        [{ filename: 'README.md' }],
        [{ filename: 'pm-work/project-bridge/src/index.ts' }],
        [{ filename: 'app/src/main.ts' }],
        [{ filename: 'spec/project-bridge.test.mjs' }],
        [{ filename: 'guard/scan.sh' }],
        [{ filename: 'tools/e2e/run.mjs' }],
        [{ filename: 'tools/ab/gates.mjs' }],
        [{ filename: 'tools/harness-v2/auto-merge-gate.mjs' }],
        [{ filename: 'tools/perf-gate/run.mjs' }],
        [{ filename: '.github/workflows/app-ci.yml' }],
        [{ filename: 'lift/crates/ss-wasmgen/src/lower.rs' }],
        [{ filename: 'ci/versions.env' }],
        [{ filename: 'inputs/plugin-classes.tsv' }],
        [{ filename: 'app/scripts/pack-assets.mjs' }],
        [{ filename: 'app/src/bundle/manifest.ts' }],
        [{ filename: 'tools/installer-extract.mjs' }],
        [{ filename: 'tools/external-inputs/extract.mjs' }],
        [{ filename: 'tools/plugin-layout/image-sizes.mjs' }],
        [{ filename: '.github/workflows/engine-build.yml' }],
        [{ filename: '.github/actions/run-e2e/action.yml' }],
        [{ filename: 'tools/harness-v2/run-engine-assets.sh' }],
        [{ filename: 'tools/harness-v2/extract-resources.sh' }],
        [{ filename: 'README.md', previous_filename: 'lift/old.rs' }],
        [{ filename: 'lift/a.rs' }, { filename: 'app/src/b.ts' }],
      ]) {
        const bridgeScope = detectPrScope(files);
        const gateScope = gateDetectPrScope(files);
        assert.deepEqual(bridgeScope, gateScope, `detectPrScope drift for ${JSON.stringify(files)}`);
        assert.deepEqual(
          [...requiredChecksForScope(bridgeScope)],
          gateRequiredChecksForScope(gateScope),
          `requiredChecksForScope drift for ${JSON.stringify(files)}`,
        );
      }

      // 4b. Direct unit tests on inspectCommitChecksForRecheck
      const tier0AndCodeql = [okRun(1, CHECK_TIER0), okRun(2, CHECK_LLM_REVIEW), okRun(3, 'CodeQL')];
      const fullEngineChecks = [
        okRun(1, CHECK_TIER0),
        okRun(2, CHECK_LLM_REVIEW),
        okRun(3, CHECK_BUILD_ENGINE),
        ...ENGINE_E2E_CHECKS.map((n, i) => okRun(10 + i, n)),
        okRun(30, 'CodeQL'),
      ];
      const fullAppChecks = [
        okRun(1, CHECK_TIER0),
        okRun(2, CHECK_LLM_REVIEW),
        ...APP_E2E_CHECKS.map((n, i) => okRun(10 + i, n)),
        okRun(30, 'CodeQL'),
      ];
      const engineScope = detectPrScope([{ filename: 'lift/crates/ss-wasmgen/src/lower.rs' }]);
      const appScope = detectPrScope([{ filename: 'app/src/main.ts' }]);
      const docsScope = detectPrScope([{ filename: 'README.md' }]);

      assert.equal(inspectCommitChecksForRecheck(tier0AndCodeql, { ocPmApprovedOnHead: true, scope: engineScope }), 'checks-pending', 'H-11 repro: lift/ PR with only Tier-0+LLM+CodeQL must NOT be ready');
      assert.equal(inspectCommitChecksForRecheck(fullAppChecks, { ocPmApprovedOnHead: true, scope: engineScope }), 'checks-pending', 'wrong scope (app checks on engine PR) must NOT be ready');
      assert.equal(inspectCommitChecksForRecheck(fullEngineChecks, { ocPmApprovedOnHead: true, scope: engineScope }), 'ready');
      assert.equal(
        inspectCommitChecksForRecheck(
          fullEngineChecks.map((r) => (r.name === 'Tier-1 Perf Gate (L-105)' ? { ...r, conclusion: 'skipped' } : r)),
          { ocPmApprovedOnHead: true, scope: engineScope },
        ),
        'checks-pending',
        'skipped required check must NOT evaluate ready',
      );
      assert.equal(inspectCommitChecksForRecheck(tier0AndCodeql, { ocPmApprovedOnHead: true, scope: appScope }), 'checks-pending', 'app/ PR missing APP_E2E_CHECKS must NOT be ready');
      assert.equal(inspectCommitChecksForRecheck(fullAppChecks.slice(0, -2), { ocPmApprovedOnHead: true, scope: appScope }), 'checks-pending', 'app/ PR missing Tier-1 Perf Gate must NOT be ready');
      assert.equal(inspectCommitChecksForRecheck(fullAppChecks, { ocPmApprovedOnHead: true, scope: appScope }), 'ready');
      assert.equal(inspectCommitChecksForRecheck([okRun(1, 'CodeQL')], { ocPmApprovedOnHead: true, scope: docsScope }), 'checks-pending', 'docs PR missing Tier-0 must NOT be ready');
      assert.equal(inspectCommitChecksForRecheck([okRun(1, CHECK_TIER0)], { ocPmApprovedOnHead: false, scope: docsScope }), 'checks-pending', 'unapproved PR missing LLM Code Review must NOT be ready');
      assert.equal(inspectCommitChecksForRecheck([okRun(1, CHECK_TIER0)], { ocPmApprovedOnHead: true, scope: docsScope }), 'ready', 'oc-pm APPROVED satisfies LLM Code Review when no LLM check is pending');

      // 4c. End-to-end: recheck-agent-auto-merge, pull_request.dequeued, recover-ci-failure, reconcileKillSwitchResume, and trigger-dependabot enforce scope-required checks
      const enginePr = {
        number: 3900,
        state: 'open',
        merged: false,
        draft: false,
        user: W_USER,
        mergeable: true,
        mergeable_state: 'clean',
        auto_merge: null,
        head: { ref: 'agent/issue-2900', sha: shaA, repo: { id: 1, full_name: REPO } },
        base: { ref: 'main', repo: { id: 1, full_name: REPO } },
      };
      const approvedRev = [{ user: { type: 'Bot', login: BC.reviewBotLogin }, state: 'APPROVED', commit_id: shaA, submitted_at: new Date(Date.now() - 10 * 60_000).toISOString() }];

      for (const [label, prFiles, runs, expectPosted, expectReason] of [
        ['engine-pr-missing-engine-checks-skips', [{ filename: 'lift/runtime/ss_win.c' }], tier0AndCodeql, false, 'checks-pending'],
        ['engine-pr-with-full-engine-checks-posts', [{ filename: 'lift/runtime/ss_win.c' }], fullEngineChecks, true, null],
        ['app-pr-missing-app-e2e-skips', [{ filename: 'app/src/main.ts' }], tier0AndCodeql, false, 'checks-pending'],
        ['app-pr-with-full-app-e2e-posts', [{ filename: 'app/src/main.ts' }], fullAppChecks, true, null],
        ['truncated-pr-files-fails-closed', { notAnArray: true }, fullEngineChecks, false, 'unverified-pr-files'],
        ['empty-pr-files-fails-closed', [], fullEngineChecks, false, 'unverified-pr-files'],
      ]) {
        const calls = [];
        globalThis.fetch = mkBridgeFetch(calls, {
          rest: (u) => {
            if (u.includes(`/commits/${shaA}/check-runs`)) return Response.json({ check_runs: runs });
            if (u.includes(`/commits/${shaA}/pulls`)) return Response.json([enginePr]);
            if (u.endsWith('/pulls/3900')) return Response.json(enginePr);
            if (u.includes('/pulls/3900/reviews')) return Response.json(approvedRev);
            if (u.includes('/pulls/3900/files?')) return Response.json(prFiles);
            if (u.includes('/issues/2900/comments?')) return Response.json([]);
            return undefined;
          },
        });
        const r = await sendWebhook('check_suite', {
          action: 'completed',
          repository: { full_name: REPO },
          check_suite: { id: 9900, app: { slug: 'github-advanced-security' }, conclusion: 'success', head_branch: 'agent/issue-2900', head_sha: shaA, pull_requests: [] },
        });
        assert.equal(Boolean(postedCmt(calls, 2900)), expectPosted, label);
        if (expectReason) assert.deepEqual([acts(r)[0].skipped, acts(r)[0].reason], [true, expectReason], label);
      }

      // pull_request.dequeued on app PR missing APP_E2E_CHECKS skips with checks-pending (does not post source=dequeued recheck)
      {
        const calls = [];
        globalThis.fetch = mkBridgeFetch(calls, {
          rest: (u) => {
            if (u.endsWith('/pulls/3900')) return Response.json(enginePr);
            if (u.includes('/pulls/3900/reviews')) return Response.json(approvedRev);
            if (u.includes('/pulls/3900/files?')) return Response.json([{ filename: 'app/src/main.ts' }]);
            if (u.includes(`/commits/${shaA}/check-runs`)) return Response.json({ check_runs: tier0AndCodeql });
            if (u.endsWith(`/commits/${shaA}/status`)) return Response.json({ state: 'pending', total_count: 0 });
            return undefined;
          },
          graphql: (q) =>
            q.includes('issue(number: $number)')
              ? gJson({ repository: { issue: mkNodeWithItemId({ number: 2900, status: 'In review', comments: [botCmt(new Date(Date.now() - 20 * 60_000).toISOString(), W_BOT, prM)] }) } })
              : undefined,
        });
        const r = await sendWebhook('pull_request', {
          action: 'dequeued',
          reason: 'CHECKS_FAILED',
          repository: { full_name: REPO },
          pull_request: { number: 3900, state: 'open', merged: false, user: W_USER, head: { ref: 'agent/issue-2900', sha: shaA, repo: { full_name: REPO } }, base: { ref: 'main', repo: { full_name: REPO } } },
        });
        assert.equal(postedCmt(calls, 2900), undefined);
        assert.deepEqual([acts(r)[0].skipped, acts(r)[0].reason], [true, 'checks-pending']);

        // Truncated/empty PR file list on pull_request.dequeued reports unverified-pr-files (consistent with other scope paths)
        const deqUnverCalls = [];
        globalThis.fetch = mkBridgeFetch(deqUnverCalls, {
          rest: (u) => {
            if (u.endsWith('/pulls/3900')) return Response.json(enginePr);
            if (u.includes('/pulls/3900/reviews')) return Response.json(approvedRev);
            if (u.includes('/pulls/3900/files?')) return Response.json([]);
            if (u.includes(`/commits/${shaA}/check-runs`)) return Response.json({ check_runs: tier0AndCodeql });
            if (u.endsWith(`/commits/${shaA}/status`)) return Response.json({ state: 'pending', total_count: 0 });
            return undefined;
          },
          graphql: (q) =>
            q.includes('issue(number: $number)')
              ? gJson({ repository: { issue: mkNodeWithItemId({ number: 2900, status: 'In review', comments: [botCmt(new Date(Date.now() - 20 * 60_000).toISOString(), W_BOT, prM)] }) } })
              : undefined,
        });
        const rUnver = await sendWebhook('pull_request', {
          action: 'dequeued',
          reason: 'CHECKS_FAILED',
          repository: { full_name: REPO },
          pull_request: { number: 3900, state: 'open', merged: false, user: W_USER, head: { ref: 'agent/issue-2900', sha: shaA, repo: { full_name: REPO } }, base: { ref: 'main', repo: { full_name: REPO } } },
        });
        assert.deepEqual([acts(rUnver)[0].skipped, acts(rUnver)[0].reason], [true, 'unverified-pr-files']);
      }

      // recover-ci-failure (Auto-Merge Gate failure & APPROVED LLM-review failure) + reconcileKillSwitchResume do NOT post auto-merge:recheck on engine PR missing engine checks
      {
        const amgCalls = [];
        globalThis.fetch = mkBridgeFetch(amgCalls, {
          rest: (u) => {
            if (u.includes(`/commits/${shaA}/pulls`)) return Response.json([enginePr]);
            if (u.includes('/check-suites/9902/check-runs')) return Response.json({ check_runs: [okRun(1, 'Auto-Merge Gate (engine-build)', 'failure')] });
            if (u.includes(`/commits/${shaA}/check-runs`)) return Response.json({ check_runs: [...tier0AndCodeql, okRun(4, 'Auto-Merge Gate (engine-build)', 'failure')] });
            if (u.includes('/pulls/3900/reviews')) return Response.json(approvedRev);
            if (u.includes('/pulls/3900/files?')) return Response.json([{ filename: 'lift/crates/ss-pe/src/lib.rs' }]);
            return undefined;
          },
        });
        const amgRes = await sendWebhook('check_suite', {
          action: 'completed',
          repository: { full_name: REPO },
          check_suite: { id: 9902, app: { slug: 'github-actions' }, conclusion: 'failure', head_branch: 'agent/issue-2900', head_sha: shaA, pull_requests: [] },
        });
        assert.equal(postedCmt(amgCalls, 2900), undefined);
        assert.deepEqual([acts(amgRes)[0].skipped, acts(amgRes)[0].reason], [true, 'non-blocking-or-llm-review']);

        // Unverified PR file list on Auto-Merge Gate failure reports dedicated unverified-pr-files reason
        const amgUnverCalls = [];
        globalThis.fetch = mkBridgeFetch(amgUnverCalls, {
          rest: (u) => {
            if (u.includes(`/commits/${shaA}/pulls`)) return Response.json([enginePr]);
            if (u.includes('/check-suites/9902/check-runs')) return Response.json({ check_runs: [okRun(1, 'Auto-Merge Gate (engine-build)', 'failure')] });
            if (u.includes(`/commits/${shaA}/check-runs`)) return Response.json({ check_runs: [...tier0AndCodeql, okRun(4, 'Auto-Merge Gate (engine-build)', 'failure')] });
            if (u.includes('/pulls/3900/reviews')) return Response.json(approvedRev);
            if (u.includes('/pulls/3900/files?')) return Response.json([]);
            return undefined;
          },
        });
        const amgUnverRes = await sendWebhook('check_suite', {
          action: 'completed',
          repository: { full_name: REPO },
          check_suite: { id: 9902, app: { slug: 'github-actions' }, conclusion: 'failure', head_branch: 'agent/issue-2900', head_sha: shaA, pull_requests: [] },
        });
        assert.deepEqual([acts(amgUnverRes)[0].skipped, acts(amgUnverRes)[0].reason], [true, 'unverified-pr-files']);

        const llmCalls = [];
        globalThis.fetch = mkBridgeFetch(llmCalls, {
          rest: (u) => {
            if (u.includes(`/commits/${shaA}/pulls`)) return Response.json([enginePr]);
            if (u.includes('/check-suites/9903/check-runs')) return Response.json({ check_runs: [okRun(1, CHECK_LLM_REVIEW, 'failure', 'completed', { app: { slug: 'github-actions' } })] });
            if (u.includes(`/commits/${shaA}/check-runs`)) return Response.json({ check_runs: [okRun(1, CHECK_TIER0), okRun(2, CHECK_LLM_REVIEW, 'failure', 'completed', { app: { slug: 'github-actions' } }), okRun(3, 'CodeQL')] });
            if (u.includes('/pulls/3900/reviews')) return Response.json(approvedRev);
            if (u.includes('/pulls/3900/files?')) return Response.json([{ filename: 'lift/crates/ss-pe/src/lib.rs' }]);
            return undefined;
          },
          graphql: (q) =>
            q.includes('issue(number: $number)')
              ? gJson({ repository: { issue: mkNodeWithItemId({ number: 2900, status: 'In review', comments: [botCmt(new Date(Date.now() - 20 * 60_000).toISOString(), W_BOT, prM)] }) } })
              : undefined,
        });
        const llmRes = await sendWebhook('check_suite', {
          action: 'completed',
          repository: { full_name: REPO },
          check_suite: { id: 9903, app: { slug: 'github-actions' }, conclusion: 'failure', head_branch: 'agent/issue-2900', head_sha: shaA, pull_requests: [] },
        });
        assert.equal(postedCmt(llmCalls, 2900), undefined);
        assert.deepEqual([acts(llmRes)[0].skipped, acts(llmRes)[0].reason], [true, 'llm-review-handled']);

        const resumeNow = Date.parse('2026-12-14T11:00:00Z');
        const resumeEngineNode = mkNodeWithItemId({ number: 2900, status: 'In review', comments: [botCmt(new Date(resumeNow - 20 * 60_000).toISOString(), W_BOT, prM)] });
        const resumeEnginePr = {
          number: 3900,
          isDraft: false,
          headRefName: 'agent/issue-2900',
          headRefOid: shaA,
          baseRefName: 'main',
          headRepository: { nameWithOwner: REPO },
          mergeable: 'MERGEABLE',
          mergeStateStatus: 'BLOCKED',
          autoMergeRequest: null,
          author: { __typename: 'Bot', login: W_BOT },
          reviews: {
            pageInfo: { hasNextPage: false, hasPreviousPage: false },
            nodes: [{ author: { __typename: 'Bot', login: R_BOT }, state: 'APPROVED', commit: { oid: shaA }, submittedAt: new Date(resumeNow - 10 * 60_000).toISOString() }],
          },
          commits: {
            nodes: [
              {
                commit: {
                  statusCheckRollup: {
                    contexts: {
                      pageInfo: { hasNextPage: false },
                      nodes: [
                        { __typename: 'CheckRun', databaseId: 1, name: CHECK_TIER0, status: 'COMPLETED', conclusion: 'SUCCESS' },
                        { __typename: 'CheckRun', databaseId: 2, name: CHECK_LLM_REVIEW, status: 'COMPLETED', conclusion: 'SUCCESS', checkSuite: { app: { slug: 'github-actions' } } },
                        { __typename: 'CheckRun', databaseId: 3, name: 'CodeQL', status: 'COMPLETED', conclusion: 'SUCCESS' },
                      ],
                    },
                  },
                },
              },
            ],
          },
        };
        const resumeEngineCalls = [];
        globalThis.fetch = mkBridgeFetch(resumeEngineCalls, {
          rest: (u) => (u.includes('/pulls/3900/files?') ? Response.json([{ filename: 'lift/crates/ss-pe/src/lib.rs' }]) : undefined),
          graphql: (q) => {
            if (q.includes('issues(states: OPEN')) return gJson({ repository: { issues: gPage(lean([resumeEngineNode])) } });
            if (q.includes('pullRequests(states: OPEN')) return gJson({ repository: { pullRequests: gPage([resumeEnginePr]) } });
            if (q.includes('nodes(ids: $ids)')) return gJson({ nodes: [resumeEngineNode] });
            return undefined;
          },
        });
        const resEngine = await reconcileKillSwitchResume('ghs_h11_resume', resumeNow);
        assert.deepEqual([resEngine.triggered, postedCmt(resumeEngineCalls, 2900)], [[], undefined]);

        // Inside 120s auto-merge-recheck cooldown, evaluateOpenAgentPrRecovery defers BEFORE fetching /pulls/<N>/files
        const cooldownNode = mkNodeWithItemId({
          number: 2900,
          status: 'In review',
          comments: [
            botCmt(new Date(resumeNow - 20 * 60_000).toISOString(), W_BOT, prM),
            botCmt(new Date(resumeNow - 30_000).toISOString(), B_BOT, `${BC.autoMergeRecheckPrefix}pr=#3900 sha=${shaA} -->`),
          ],
        });
        let filesFetchedDuringCooldown = 0;
        const cooldownCalls = [];
        globalThis.fetch = mkBridgeFetch(cooldownCalls, {
          rest: (u) => {
            if (u.includes('/pulls/3900/files?')) {
              filesFetchedDuringCooldown++;
              return Response.json([{ filename: 'README.md' }]);
            }
            return undefined;
          },
          graphql: (q) => {
            if (q.includes('issues(states: OPEN')) return gJson({ repository: { issues: gPage(lean([cooldownNode])) } });
            if (q.includes('pullRequests(states: OPEN')) return gJson({ repository: { pullRequests: gPage([resumeEnginePr]) } });
            if (q.includes('nodes(ids: $ids)')) return gJson({ nodes: [cooldownNode] });
            return undefined;
          },
        });
        const resCooldown = await reconcileKillSwitchResume('ghs_h11_cooldown', resumeNow);
        assert.deepEqual(resCooldown.deferredIssues, [{ issue: 2900, reason: 'auto-merge-recheck-cooldown' }]);
        assert.equal(filesFetchedDuringCooldown, 0, 'cooldown check must short-circuit before fetching /pulls/N/files');
      }

      // Dependabot recheck missing CHECK_TIER0 (CodeQL only) skips with checks-pending
      {
        const depCalls = [];
        globalThis.fetch = mkBridgeFetch(depCalls, {
          rest: (u) => {
            if (u.includes(`/commits/${shaA}/check-runs`)) return Response.json({ check_runs: [okRun(1, 'CodeQL', 'neutral')] });
            return undefined;
          },
        });
        const depRes = await sendWebhook('check_suite', {
          action: 'completed',
          repository: { full_name: REPO },
          check_suite: { id: 9901, app: { slug: 'github-advanced-security' }, conclusion: 'neutral', head_branch: 'dependabot/npm_and_yarn/app/vite-8.4.1', head_sha: shaA, pull_requests: [] },
        });
        assert.deepEqual([acts(depRes)[0].skipped, acts(depRes)[0].reason], [true, 'checks-pending']);
      }
    }
  } finally {
    globalThis.fetch = origFetch;
    bridgeRuntime.sleep = origSleep;
  }
});

test('project-bridge Wave 36d (H-07, H-08, #970): worker PR author auth across REST & GraphQL, sendback-if-in-review PR ownership, and sweepUnblocked comment-pagination early skip', async () => {
  const origFetch = globalThis.fetch;
  const origSleep = bridgeRuntime.sleep;
  bridgeRuntime.sleep = async () => {};

  const R_BOT = 'oc-pm-for-signature-studio';
  const shaA = 'a'.repeat(40);
  const prM = `${BC.attemptPrOpenedPrefix} tier=primary --> PR`;
  const env = mkTestEnv('wave36d-secret');
  const sendWebhook = mkSignedWebhook(env);
  const okRun = (id, name, conclusion = 'success', status = 'completed') => ({
    id,
    name,
    status,
    conclusion,
    app: { slug: 'github-actions' },
  });
  const mkNodeWithItemId = (opts) => {
    const n = mkBridgeNode(opts);
    if (n.projectItems.nodes[0]) n.projectItems.nodes[0].id = `PVTI_I_${opts.number}`;
    return n;
  };
  const lean = (a) =>
    a.map(({ id, number, state, updatedAt, author, repository, issueType, subIssues, blocking, projectItems }) => ({
      id,
      number,
      state,
      ...(updatedAt ? { updatedAt } : {}),
      author,
      repository,
      issueType,
      subIssues,
      ...(blocking ? { blocking } : {}),
      projectItems,
    }));
  const spoofRestUsers = [
    ['human-operator', { login: 'pycabbage', type: 'User' }],
    ['worker-login-wrong-type', { login: BC.workerBotLogin, type: 'User' }],
    ['worker-short-rest-login', { login: W_BOT, type: 'Bot' }],
    ['bridge-bot', { login: BC.botLogin, type: 'Bot' }],
    ['review-bot', { login: BC.reviewBotLogin, type: 'Bot' }],
    ['dependabot', { login: BC.dependabotLogin, type: 'Bot' }],
    ['missing-user', undefined],
    ['null-user', null],
  ];
  const spoofGqlAuthors = [
    ['human-operator', { __typename: 'User', login: 'pycabbage' }],
    ['worker-login-user-type', { __typename: 'User', login: W_BOT }],
    ['bridge-bot', { __typename: 'Bot', login: B_BOT }],
    ['review-bot', { __typename: 'Bot', login: R_BOT }],
    ['dependabot', { __typename: 'Bot', login: 'dependabot' }],
    ['missing-author', undefined],
    ['null-author', null],
  ];

  try {
    // 1. H-07: Direct REST & GraphQL worker author helper matrices
    assert.equal(isWorkerBotRestUser({ login: BC.workerBotLogin, type: 'Bot' }), true);
    for (const [label, user] of spoofRestUsers) {
      assert.equal(isWorkerBotRestUser(user), false, `REST spoof ${label} must fail closed`);
    }
    assert.equal(isWorkerBotGraphqlAuthor({ __typename: 'Bot', login: W_BOT }), true);
    assert.equal(isWorkerBotGraphqlAuthor({ __typename: 'Bot', login: BC.workerBotLogin }), true);
    for (const [label, author] of spoofGqlAuthors) {
      assert.equal(isWorkerBotGraphqlAuthor(author), false, `GraphQL spoof ${label} must fail closed`);
    }

    // 2. H-07: Webhook RULES reject spoofed agent/issue-<N> PRs across dequeued, closed-unmerged, and opened/reopened orphan-guard
    for (const [ruleAction, expectedRule, extra] of [
      ['dequeued', 'agent-pr-dequeued-recovery', { reason: 'MERGE_CONFLICT', state: 'open' }],
      ['closed', 'agent-pr-closed-unmerged-recovery', { state: 'closed' }],
      ['opened', 'agent-pr-opened-closed-issue-guard', { state: 'open' }],
      ['reopened', 'agent-pr-opened-closed-issue-guard', { state: 'open' }],
    ]) {
      const validEv = {
        action: ruleAction,
        ...(extra.reason ? { reason: extra.reason } : {}),
        repository: { full_name: REPO },
        pull_request: {
          number: 4100,
          state: extra.state,
          merged: false,
          user: W_USER,
          head: { ref: 'agent/issue-3100', sha: shaA, repo: { full_name: REPO } },
          base: { ref: 'main', repo: { full_name: REPO } },
        },
      };
      assert.deepEqual(matchRules('pull_request', validEv).map((r) => r.name), [expectedRule], `${ruleAction} genuine worker PR must match`);
      for (const [label, user] of spoofRestUsers) {
        const spoofEv = structuredClone(validEv);
        if (user === undefined) delete spoofEv.pull_request.user;
        else spoofEv.pull_request.user = user;
        assert.deepEqual(matchRules('pull_request', spoofEv), [], `${ruleAction} spoof (${label}) must not match ${expectedRule}`);
      }
    }

    // 3. H-07: Live REST author verification across recover-ci-failure, recheck-agent-auto-merge, recover-merge-conflict (dequeued + restack), close-orphan-pr-if-issue-closed, and flush-pending-llm-sendback
    const nowIso = new Date().toISOString();
    const agoIso = (m) => new Date(Date.now() - m * 60_000).toISOString();
    const spoofPr = {
      number: 4101,
      state: 'open',
      merged: false,
      draft: false,
      auto_merge: null,
      mergeable: false,
      mergeable_state: 'dirty',
      user: { login: 'pycabbage', type: 'User' },
      head: { ref: 'agent/issue-3101', sha: shaA, repo: { id: 1, full_name: REPO } },
      base: { ref: 'main', repo: { id: 1, full_name: REPO } },
    };

    // 3a. recover-ci-failure (direct agent/issue- and refs/pull/) ignores spoofed non-worker PR
    for (const branch of ['agent/issue-3101', 'refs/pull/4101/head']) {
      const calls = [];
      globalThis.fetch = mkBridgeFetch(calls, {
        rest: (u) => {
          if (u.includes(`/commits/${shaA}/pulls`)) return Response.json([spoofPr]);
          if (u.endsWith('/pulls/4101')) return Response.json(spoofPr);
          if (u.includes('/check-suites/9910/check-runs')) return Response.json({ check_runs: [okRun(1, CHECK_TIER0, 'failure')] });
        },
      });
      const r = await sendWebhook('check_suite', {
        action: 'completed',
        repository: { full_name: REPO },
        check_suite: { id: 9910, app: { slug: 'github-actions' }, conclusion: 'failure', head_branch: branch, head_sha: shaA, pull_requests: [] },
      });
      assert.deepEqual([acts(r)[0].skipped, acts(r)[0].reason, postedCmt(calls, 3101)], [true, 'no-matching-pr', undefined], `recover-ci-failure ${branch}`);
    }

    // 3b. recheck-agent-auto-merge (direct agent/issue- and refs/pull/) ignores spoofed non-worker PR
    for (const branch of ['agent/issue-3101', 'refs/pull/4101/merge']) {
      const calls = [];
      globalThis.fetch = mkBridgeFetch(calls, {
        rest: (u) => {
          if (u.includes(`/commits/${shaA}/check-runs`)) return Response.json({ check_runs: [okRun(1, CHECK_TIER0), okRun(2, CHECK_LLM_REVIEW), okRun(3, 'CodeQL')] });
          if (u.includes(`/commits/${shaA}/pulls`)) return Response.json([spoofPr]);
          if (u.endsWith('/pulls/4101')) return Response.json(spoofPr);
        },
      });
      const r = await sendWebhook('check_suite', {
        action: 'completed',
        repository: { full_name: REPO },
        check_suite: { id: 9911, app: { slug: 'github-advanced-security' }, conclusion: 'success', head_branch: branch, head_sha: shaA, pull_requests: [] },
      });
      assert.deepEqual([acts(r)[0].skipped, acts(r)[0].reason, postedCmt(calls, 3101)], [true, 'no-matching-pr', undefined], `recheck-agent-auto-merge ${branch}`);
    }

    // 3c. recover-merge-conflict (dequeued live PR spoof + restack-conflict spoof) & close-orphan-pr-if-issue-closed live PR spoof
    {
      const deqCalls = [];
      globalThis.fetch = mkBridgeFetch(deqCalls, {
        rest: (u) => (u.endsWith('/pulls/4101') ? Response.json(spoofPr) : undefined),
      });
      const deqRes = await sendWebhook('pull_request', {
        action: 'dequeued',
        reason: 'MERGE_CONFLICT',
        repository: { full_name: REPO },
        pull_request: { ...spoofPr, user: W_USER },
      });
      assert.deepEqual([acts(deqRes)[0].skipped, acts(deqRes)[0].reason, postedCmt(deqCalls, 3101)], [true, 'stale-dequeued-pr', undefined]);

      const restackCalls = [];
      globalThis.fetch = mkBridgeFetch(restackCalls, {
        rest: (u) => (u.endsWith('/pulls/4101') ? Response.json(spoofPr) : undefined),
      });
      const restackEv = mkCmtEv({ login: BC.workerBotLogin, type: 'Bot' }, '<!-- harness-v2:restack-conflict pr=#4101 --> conflict');
      restackEv.issue = { number: 3101, node_id: 'I_3101', state: 'open' };
      const restackRes = await sendWebhook('issue_comment', restackEv);
      assert.deepEqual([acts(restackRes)[0].skipped, acts(restackRes)[0].reason, postedCmt(restackCalls, 3101)], [true, 'stale-restack-pr', undefined]);

      const orphanCalls = [];
      globalThis.fetch = mkBridgeFetch(orphanCalls, {
        rest: (u) => (u.endsWith('/pulls/4101') ? Response.json(spoofPr) : undefined),
        graphql: (q) => (q.includes('issue(number: $number)') ? gJson({ repository: { issue: mkNodeWithItemId({ number: 3101, state: 'CLOSED', status: 'In review' }) } }) : undefined),
      });
      const orphanRes = await sendWebhook('pull_request', {
        action: 'opened',
        repository: { full_name: REPO },
        pull_request: { ...spoofPr, user: W_USER },
      });
      assert.deepEqual(
        [acts(orphanRes)[0].skipped, acts(orphanRes)[0].reason, orphanCalls.some((c) => c.method === 'PATCH'), orphanCalls.some((c) => String(c.body?.query ?? '').includes('updateProjectV2ItemFieldValue'))],
        [true, 'untrusted-pr-author', false, false],
      );
    }

    // 3d. flush-pending-llm-sendback rejects spoofed PR (pending review, restack conflict, and open-PR fallback)
    {
      const calls = [];
      globalThis.fetch = mkBridgeFetch(calls, {
        rest: (u) => {
          if (u.endsWith('/pulls/4101')) return Response.json(spoofPr);
          if (u.includes('/pulls?state=open')) return Response.json([spoofPr]);
        },
        graphql: (q) =>
          q.includes('node(id: $id)')
            ? gJson({
                node: mkNodeWithItemId({
                  number: 3101,
                  status: 'In review',
                  comments: [
                    botCmt(agoIso(10), W_BOT, `${BC.startedMarker} s`),
                    botCmt(agoIso(2), R_BOT, `${BC.llmReviewMarker} PR #4101 (${shaA.slice(0, 12)}): fix`),
                    botCmt(nowIso, W_BOT, prM),
                  ],
                }),
              })
            : undefined,
      });
      const flushEv = mkCmtEv({ login: BC.workerBotLogin, type: 'Bot' }, prM, { created_at: nowIso });
      flushEv.issue = { number: 3101, node_id: 'I_3101', state: 'open' };
      const flushRes = await sendWebhook('issue_comment', flushEv);
      assert.deepEqual([acts(flushRes)[1].skipped, acts(flushRes)[1].reason, postedCmt(calls, 3101)], [true, 'stale-review-sha', undefined]);
    }

    // 3e. GraphQL PR collectors in sweepUnblocked, reconcileKillSwitchResume, and recoverDeadInProgressWorkers ignore spoofed non-worker PRs while honoring genuine worker PRs
    {
      const nowMs = Date.parse('2026-12-15T12:00:00Z');
      const minsAgo = (m) => new Date(nowMs - m * 60_000).toISOString();
      const spoofedIssue = mkNodeWithItemId({ number: 3201, status: 'Backlog' });
      const genuineIssue = mkNodeWithItemId({ number: 3202, status: 'Backlog' });
      const byId = new Map([spoofedIssue, genuineIssue].map((n) => [n.id, n]));
      const sweepCalls = [];
      globalThis.fetch = mkBridgeFetch(sweepCalls, {
        rest: (u) => {
          if (u.includes('/pulls?state=open') && u.includes('agent%2Fissue-3201')) {
            return Response.json([{ ...spoofPr, number: 4201, head: { ...spoofPr.head, ref: 'agent/issue-3201' } }]);
          }
          if (u.includes('/pulls?state=open')) return Response.json([]);
        },
        graphql: (q, v) => {
          if (q.includes('issues(states: OPEN')) return gJson({ repository: { issues: gPage(lean([spoofedIssue, genuineIssue])) } });
          if (q.includes('pullRequests(states: OPEN')) {
            return gJson({
              repository: {
                pullRequests: gPage([
                  { number: 4201, isDraft: false, baseRefName: 'main', headRefName: 'agent/issue-3201', headRefOid: shaA, headRepository: { nameWithOwner: REPO }, autoMergeRequest: null, author: { __typename: 'User', login: 'pycabbage' } },
                  { number: 4202, isDraft: false, baseRefName: 'main', headRefName: 'agent/issue-3202', headRefOid: shaA, headRepository: { nameWithOwner: REPO }, autoMergeRequest: null, author: W_GQL_AUTHOR },
                ]),
              },
            });
          }
          if (q.includes('nodes(ids: $ids)')) return gJson({ nodes: v.ids.map((id) => byId.get(id) ?? null) });
          if (q.includes('updateProjectV2ItemFieldValue')) {
            const nd = byId.get(String(v.item).replace(/^PVTI_/, ''));
            if (nd?.projectItems?.nodes?.[0]) nd.projectItems.nodes[0].fieldValueByName.optionId = v.option;
            return gJson({ updateProjectV2ItemFieldValue: { projectV2Item: { id: v.item } } });
          }
          if (q.includes('node(id: $id)')) return gJson({ node: byId.get(v.id) ?? null });
        },
      });
      const sweepRes = await sweepUnblocked('ghs_h07_sweep', { nowMs });
      assert.deepEqual(sweepRes.triggered, [3201], 'spoofed non-worker PR must NOT block #3201 launch, while genuine worker PR must block #3202');

      // reconcileKillSwitchResume & recoverDeadInProgressWorkers ignore spoofed PR (both GraphQL author & REST fallback author)
      const resSpoofGql = mkNodeWithItemId({ number: 3203, status: 'In review', comments: [botCmt(minsAgo(30), W_BOT, prM)] });
      const resSpoofRest = mkNodeWithItemId({ number: 3204, status: 'In review', comments: [botCmt(minsAgo(30), W_BOT, prM)] });
      const resById = new Map([resSpoofGql, resSpoofRest].map((n) => [n.id, n]));
      const resCalls = [];
      globalThis.fetch = mkBridgeFetch(resCalls, {
        rest: (u) => {
          if (u.endsWith('/pulls/4204')) {
            return Response.json({ ...spoofPr, number: 4204, head: { ...spoofPr.head, ref: 'agent/issue-3204' } });
          }
        },
        graphql: (q, v) => {
          if (q.includes('issues(states: OPEN')) return gJson({ repository: { issues: gPage(lean([resSpoofGql, resSpoofRest])) } });
          if (q.includes('pullRequests(states: OPEN')) {
            return gJson({
              repository: {
                pullRequests: gPage([
                  { number: 4203, isDraft: false, headRefName: 'agent/issue-3203', headRefOid: shaA, baseRefName: 'main', headRepository: { nameWithOwner: REPO }, mergeable: 'CONFLICTING', mergeStateStatus: 'DIRTY', autoMergeRequest: null, author: { __typename: 'User', login: 'pycabbage' }, reviews: { pageInfo: { hasNextPage: false, hasPreviousPage: false }, nodes: [] }, commits: { nodes: [] } },
                  { number: 4204, isDraft: false, headRefName: 'agent/issue-3204', headRefOid: shaA, baseRefName: 'main', headRepository: { nameWithOwner: REPO }, mergeable: 'UNKNOWN', mergeStateStatus: 'UNKNOWN', autoMergeRequest: null, author: W_GQL_AUTHOR, reviews: { pageInfo: { hasNextPage: false, hasPreviousPage: false }, nodes: [] }, commits: { nodes: [] } },
                ]),
              },
            });
          }
          if (q.includes('nodes(ids: $ids)')) return gJson({ nodes: v.ids.map((id) => resById.get(id) ?? null) });
        },
      });
      const resumeRes = await reconcileKillSwitchResume('ghs_h07_resume', nowMs);
      assert.deepEqual(resumeRes.triggered, [3203], 'spoofed GraphQL PR #4203 ignored -> #3203 falls back to no-PR retry; spoofed REST fallback PR #4204 skipped');
      assert.equal(postedCmt(resCalls, 3203)?.body?.body, BC.retryMarker, 'must NOT post merge-conflict for spoofed GraphQL PR');
      assert.equal(postedCmt(resCalls, 3204), undefined, 'spoofed REST PR in evaluateOpenAgentPrRecovery must be skipped');

      // recoverDeadInProgressWorkers ignores spoofed GraphQL PR on stale In progress issue (recovers as no-PR -> Ready + deadWorkerRecoveryMarker instead of In review + merge-conflict)
      const deadNode = { ...mkNodeWithItemId({ number: 3205, status: 'In progress', comments: [botCmt(minsAgo(300), W_BOT, `${BC.startedMarker} stale`)] }), updatedAt: minsAgo(300), blocking: { nodes: [] } };
      const deadCalls = [];
      globalThis.fetch = mkBridgeFetch(deadCalls, {
        graphql: (q, v) => {
          if (q.includes('issues(states: OPEN')) return gJson({ repository: { issues: gPage(lean([deadNode])) } });
          if (q.includes('pullRequests(states: OPEN')) {
            return gJson({
              repository: {
                pullRequests: gPage([
                  { number: 4205, isDraft: false, headRefName: 'agent/issue-3205', headRefOid: shaA, baseRefName: 'main', headRepository: { nameWithOwner: REPO }, mergeable: 'CONFLICTING', mergeStateStatus: 'DIRTY', autoMergeRequest: null, author: { __typename: 'User', login: 'pycabbage' }, reviews: { pageInfo: { hasNextPage: false, hasPreviousPage: false }, nodes: [] }, commits: { nodes: [] } },
                ]),
              },
            });
          }
          if (q.includes('nodes(ids: $ids)')) return gJson({ nodes: [deadNode] });
        },
      });
      const deadRes = await recoverDeadInProgressWorkers('ghs_h07_dead', nowMs);
      assert.deepEqual(deadRes.recovered, [3205]);
      assert.equal(postedCmt(deadCalls, 3205)?.body?.body, BC.deadWorkerRecoveryMarker);
    }

    // 4. H-08: sendback-if-in-review enforces PR head.ref === agent/issue-<target>, same-repo head+base, non-draft, and verified worker bot author
    {
      const genuinePr = {
        number: 4300,
        state: 'open',
        draft: false,
        user: W_USER,
        head: { ref: 'agent/issue-3300', sha: shaA, repo: { full_name: REPO } },
        base: { ref: 'main', repo: { full_name: REPO } },
      };
      for (const [label, prResp, expectSent] of [
        ['genuine-matching-worker-pr-triggers', genuinePr, true],
        ['cross-issue-pr-ref-rejected', { ...genuinePr, head: { ...genuinePr.head, ref: 'agent/issue-9999' } }, false],
        ['non-agent-branch-rejected', { ...genuinePr, head: { ...genuinePr.head, ref: 'harness/other' } }, false],
        ['human-author-rejected', { ...genuinePr, user: { login: 'pycabbage', type: 'User' } }, false],
        ['bridge-bot-author-rejected', { ...genuinePr, user: { login: BC.botLogin, type: 'Bot' } }, false],
        ['wrong-user-type-rejected', { ...genuinePr, user: { login: BC.workerBotLogin, type: 'User' } }, false],
        ['draft-pr-rejected', { ...genuinePr, draft: true }, false],
        ['cross-repo-base-rejected', { ...genuinePr, base: { ref: 'main', repo: { full_name: 'attacker/signature-studio' } } }, false],
      ]) {
        const calls = [];
        globalThis.fetch = mkBridgeFetch(calls, {
          rest: (u) => (u.endsWith('/pulls/4300') ? Response.json(prResp) : undefined),
          graphql: (q) =>
            q.includes('node(id: $id)')
              ? gJson({ node: mkNodeWithItemId({ number: 3300, status: 'In review', comments: [botCmt(agoIso(15), W_BOT, prM)] }) })
              : undefined,
        });
        const ev = mkCmtEv({ login: BC.reviewBotLogin, type: 'Bot' }, `${BC.llmReviewMarker} PR #4300 (${shaA.slice(0, 12)}): fix`);
        ev.issue = { number: 3300, node_id: 'I_3300', state: 'open' };
        const res = await sendWebhook('issue_comment', ev);
        assert.equal(postedCmt(calls, 3300)?.body?.body, expectSent ? BC.llmSendbackMarker : undefined, label);
        if (!expectSent) assert.deepEqual([acts(res)[0].skipped, acts(res)[0].reason], [true, 'stale-review-sha'], label);
      }
    }

    // 5. #970: sweepUnblocked skips multi-page pm-decomposed comment pagination when page-1 already proves early skip (inFlightLease / leaseActive / hasPmDecomposed / open blocker / needs-owner), saving subrequest budget for recoverDeadInProgressWorkers
    {
      const nowMs = Date.parse('2026-12-15T14:00:00Z');
      const minsAgo = (m) => new Date(nowMs - m * 60_000).toISOString();
      const mkPaged = (opts) =>
        mkNodeWithItemId({
          ...opts,
          commentsHasPrev: true,
          commentsCursor: `cur_${opts.number}_p2`,
        });
      const inFlightPaged = mkPaged({ number: 1829, status: 'Ready', comments: [botCmt(minsAgo(5), B_BOT, BC.runMarker)] });
      const expiredLeasePaged = mkPaged({ number: 3401, status: 'Ready', comments: [botCmt(minsAgo(200), B_BOT, BC.runMarker)] });
      const decomposedPaged = mkPaged({ number: 3402, status: 'Backlog', comments: [botCmt(minsAgo(200), W_BOT, '<!-- harness-v2:pm-decomposed prereq=#999 --> split')] });
      const blockedPaged = mkPaged({ number: 3403, status: 'Backlog', blockedBy: [{ state: 'OPEN' }], comments: [{ createdAt: minsAgo(20), author: { __typename: 'User', login: 'pycabbage' }, body: 'note' }] });
      const needsOwnerPaged = mkPaged({ number: 3404, status: 'Backlog', labels: [{ name: 'needs-owner' }], comments: [{ createdAt: minsAgo(20), author: { __typename: 'User', login: 'pycabbage' }, body: 'note' }] });
      const eligiblePaged = mkPaged({ number: 3405, status: 'Backlog', comments: [{ createdAt: minsAgo(20), author: { __typename: 'User', login: 'pycabbage' }, body: 'discussion' }] });
      const allSweepNodes = [inFlightPaged, expiredLeasePaged, decomposedPaged, blockedPaged, needsOwnerPaged, eligiblePaged];
      const byId = new Map(allSweepNodes.map((n) => [n.id, n]));

      for (const mode of ['unreserved', 'reserved']) {
        const commentPaginations = [];
        const calls = [];
        globalThis.fetch = mkBridgeFetch(calls, {
          graphql: (q, v) => {
            if (q.includes('issues(states: OPEN')) return gJson({ repository: { issues: gPage(lean(allSweepNodes)) } });
            if (q.includes('pullRequests(states: OPEN')) return gJson({ repository: { pullRequests: gPage([]) } });
            if (q.includes('nodes(ids: $ids)')) return gJson({ nodes: v.ids.map((id) => byId.get(id) ?? null) });
            if (q.includes('comments(last: 100, before: $before)')) {
              commentPaginations.push({ id: v.id, before: v.before });
              return gJson({
                node: {
                  comments: {
                    pageInfo: { hasPreviousPage: false, startCursor: null },
                    nodes: [botCmt(minsAgo(500), W_BOT, '<!-- harness-v2:pm-decomposed prereq=#999 --> old-split')],
                  },
                },
              });
            }
            if (q.includes('node(id: $id)')) return gJson({ node: byId.get(v.id) ?? null });
          },
        });
        const counter = { used: 0, limit: 40 };
        const res = await sweepUnblocked('ghs_970', {
          nowMs,
          ...(mode === 'reserved' ? { maxSubrequests: 40, minRemainingSubrequests: 18, subrequestCounter: counter } : {}),
        });
        assert.deepEqual(
          commentPaginations,
          [{ id: 'I_3405', before: 'cur_3405_p2' }],
          `${mode}: ONLY genuinely eligible #3405 may paginate older comments; #1829/#3401/#3402/#3403/#3404 must make 0 comment-page fetches`,
        );
        assert.equal(res.activeCount, 1, `${mode}: inFlightLease #1829 must still be counted in activeCount`);
        assert.deepEqual(res.triggered, [], `${mode}: #3405 fails closed after finding older pm-decomposed on page 2`);
      }

      // End-to-end #970 tick: 9-page Ready inFlightLease (#1829) + 10-page stale In progress orphan (#1818) under maxSubrequests=40
      const ready1829 = { ...mkPaged({ number: 1829, status: 'Ready', comments: [botCmt(minsAgo(5), B_BOT, BC.runMarker)] }), updatedAt: minsAgo(5), blocking: { nodes: [] } };
      const orphan1818 = {
        ...mkNodeWithItemId({
          number: 1818,
          status: 'In progress',
          comments: [botCmt(minsAgo(220), W_BOT, `${BC.startedMarker} stale`), botCmt(minsAgo(210), W_BOT, `${BC.attemptFailedPrefix} tier=primary stage=agent --> f`)],
          commentsHasPrev: true,
          commentsCursor: 'cur_1818_9',
        }),
        updatedAt: minsAgo(210),
        blocking: { nodes: [] },
      };
      const tickById = new Map([ready1829, orphan1818].map((n) => [n.id, n]));
      let pagesFetched1829 = 0;
      let pagesFetched1818 = 0;
      const tickCalls = [];
      const kvStore = new Map();
      const stateKv = { get: async (k) => kvStore.get(k) ?? null, put: async (k, v) => { kvStore.set(k, v); } };
      globalThis.fetch = mkBridgeFetch(tickCalls, {
        graphql: (q, v) => {
          if (q.includes('issues(states: OPEN')) return gJson({ repository: { issues: gPage(lean([ready1829, orphan1818])) } });
          if (q.includes('pullRequests(states: OPEN')) return gJson({ repository: { pullRequests: gPage([]) } });
          if (q.includes('nodes(ids: $ids)')) return gJson({ nodes: v.ids.map((id) => tickById.get(id) ?? null) });
          if (q.includes('comments(last: 100, before: $before)')) {
            if (v.id === 'I_1829') {
              pagesFetched1829++;
              return gJson({ node: { comments: { pageInfo: { hasPreviousPage: false, startCursor: null }, nodes: [] } } });
            }
            if (v.id === 'I_1818') {
              pagesFetched1818++;
              const rem = Number(String(v.before).slice('cur_1818_'.length));
              return gJson({
                node: {
                  comments: {
                    pageInfo: { hasPreviousPage: rem > 1, startCursor: rem > 1 ? `cur_1818_${rem - 1}` : null },
                    nodes: [{ createdAt: minsAgo(300 + (10 - rem) * 60), author: { __typename: 'User', login: 'pycabbage' }, body: `p${rem}` }],
                  },
                },
              });
            }
          }
          if (q.includes('updateProjectV2ItemFieldValue')) return gJson({ updateProjectV2ItemFieldValue: { projectV2Item: { id: v.item } } });
          return undefined;
        },
      });
      const tickOut = await handleScheduled(
        { cron: '*/2 * * * *' },
        { ...mkTestEnv('970-tick', async () => 'off'), BRIDGE_STATE_KV: stateKv },
        { nowMs, maxSubrequests: 40 },
      );
      assert.equal(pagesFetched1829, 0, '#970: Ready inFlightLease #1829 must consume 0 comment pagination subrequests');
      assert.equal(pagesFetched1818, 9, '#1818 paginates all 9 older pages within subrequest budget');
      assert.deepEqual(tickOut.deadWorkerRecovery.recovered, [1818], '#1818 must recover on the same tick without budget exhaustion');
      assert.equal(tickOut.deadWorkerRecovery.budgetExhausted, undefined);
      assert.equal(postedCmt(tickCalls, 1818)?.body?.body, BC.deadWorkerRecoveryMarker);
      assert.ok(tickCalls.length <= 40, `tick must fit well under 40 subrequests, got ${tickCalls.length}`);
    }

    // H-07 on dependabot-pr-dequeued worker release (recheckDeferredAgentPrsAfterDependabotDequeue):
    // ignore spoofed human PR on agent/issue-9001 while releasing genuine worker bot PR on agent/issue-9002
    {
      const shaDep = 'd'.repeat(40);
      const depBranch = 'dependabot/npm_and_yarn/app/wrangler-4.173.1';
      const relCalls = [];
      globalThis.fetch = mkBridgeFetch(relCalls, {
        graphql: (q) => {
          if (q.includes('mergeQueue(branch: "main")')) {
            return gJson({
              repository: {
                mergeQueue: { entries: { totalCount: 0, nodes: [] } },
                pullRequests: gPage([
                  {
                    number: 9001,
                    isDraft: false,
                    baseRefName: 'main',
                    headRefName: 'agent/issue-9001',
                    headRefOid: shaA,
                    author: { __typename: 'User', login: 'pycabbage' },
                    headRepository: { nameWithOwner: REPO },
                    baseRepository: { nameWithOwner: REPO },
                    mergeQueueEntry: null,
                    autoMergeRequest: null,
                  },
                  {
                    number: 9002,
                    isDraft: false,
                    baseRefName: 'main',
                    headRefName: 'agent/issue-9002',
                    headRefOid: shaA,
                    author: W_GQL_AUTHOR,
                    headRepository: { nameWithOwner: REPO },
                    baseRepository: { nameWithOwner: REPO },
                    mergeQueueEntry: null,
                    autoMergeRequest: null,
                  },
                ]),
              },
            });
          }
          return undefined;
        },
        rest: (u) => {
          if (u.endsWith('/pulls/9094')) {
            return Response.json({
              number: 9094,
              state: 'open',
              merged: false,
              draft: false,
              mergeable: false,
              mergeable_state: 'dirty',
              auto_merge: null,
              changed_files: 2,
              user: { type: 'Bot', login: BC.dependabotLogin },
              head: { ref: depBranch, sha: shaDep, repo: { full_name: REPO } },
              base: { ref: 'main', repo: { full_name: REPO } },
            });
          }
          if (u.includes('/pulls/9002/reviews')) {
            return Response.json([{ user: { type: 'Bot', login: `${R_BOT}[bot]` }, state: 'APPROVED', commit_id: shaA, submitted_at: '2026-12-16T03:00:00Z' }]);
          }
          if (u.includes(`/commits/${shaA}/check-runs`)) {
            return Response.json({
              check_runs: [
                okRun(1, 'Tier-0 Fast Gate (<3m, App Build + Guards + Diff Review)'),
                { id: 2, name: 'CodeQL', status: 'completed', conclusion: 'success', app: { slug: 'github-advanced-security' } },
              ],
            });
          }
          return undefined;
        },
      });
      const relRes = await sendWebhook('pull_request', {
        action: 'dequeued',
        reason: 'MERGE_CONFLICT',
        repository: { full_name: REPO },
        pull_request: {
          number: 9094,
          state: 'open',
          merged: false,
          draft: false,
          user: { type: 'Bot', login: BC.dependabotLogin },
          head: { ref: depBranch, sha: shaDep, repo: { full_name: REPO } },
          base: { ref: 'main', repo: { full_name: REPO } },
        },
      });
      assert.equal(relRes.status, 200);
      assert.equal(relRes.json.results[0].rule, 'dependabot-pr-dequeued');
      assert.deepEqual(relRes.json.results[0].actions[0].releasedWorkers, [9002]);
      assert.equal(postedCmt(relCalls, 9001), undefined, 'spoofed human agent/issue-9001 PR must NOT be released');
      assert.equal(postedCmt(relCalls, 9002)?.body?.body, `${BC.autoMergeRecheckPrefix}pr=#9002 sha=${shaA} -->`);
    }
  } finally {
    globalThis.fetch = origFetch;
    bridgeRuntime.sleep = origSleep;
  }
});

test('project-bridge L-130 Layer 4d (H-12): >180m stale Ready leaf Task recovery, pre-hydration fast-skip, fail-closed guards, budget cap, and end-to-end handleScheduled', async () => {
  const origFetch = globalThis.fetch;
  const origSleep = bridgeRuntime.sleep;
  bridgeRuntime.sleep = async () => {};

  const nowMs = Date.parse('2026-12-16T18:45:00Z');
  const minsAgo = (m) => new Date(nowMs - m * 60_000).toISOString();
  const prSha = (n) => String(n % 10).repeat(40);
  const mkNode = ({ updatedAt, blocking = [], itemId, ...opts }) => {
    const node = mkBridgeNode(opts);
    if (node.projectItems.nodes.length > 0) {
      node.projectItems.nodes[0].id = itemId ?? `PVTI_I_${node.number}`;
    }
    return { ...node, updatedAt, blocking: { nodes: blocking } };
  };
  const lean = (arr) =>
    arr.map(({ id, number, state, updatedAt, author, repository, issueType, subIssues, blocking, projectItems }) => ({
      id,
      number,
      state,
      updatedAt,
      author,
      repository,
      issueType,
      subIssues,
      blocking,
      projectItems,
    }));
  const statusMutationsFor = (calls, itemId) =>
    calls
      .filter((c) => c.url.endsWith('/graphql') && String(c.body?.query ?? '').includes('updateProjectV2ItemFieldValue') && c.body?.variables?.item === itemId)
      .map((c) => c.body.variables.option);

  try {
    // 1. Happy paths: live #2173 pattern (worker-authored Ready >180m runMarker, 0 PRs), run:retry >180m after older attempt:failed, >180m dead-worker-recovery retry, spoofed human PR ignored (H-07), priority + mixed cap + error isolation
    {
      const n2173 = mkNode({
        number: 2173,
        status: 'Ready',
        author: W_GQL_AUTHOR,
        updatedAt: minsAgo(305),
        comments: [botCmt(minsAgo(305), B_BOT, BC.runMarker)],
      });
      const nRetry = mkNode({
        number: 4101,
        status: 'Ready',
        updatedAt: minsAgo(181),
        blocking: [{ state: 'OPEN' }],
        comments: [
          botCmt(minsAgo(400), W_BOT, `${BC.attemptFailedPrefix} tier=primary stage=agent --> old-fail`),
          botCmt(minsAgo(181), B_BOT, BC.retryMarker),
        ],
      });
      const nPriorRec = mkNode({
        number: 4102,
        status: 'Ready',
        updatedAt: minsAgo(185),
        comments: [
          botCmt(minsAgo(400), B_BOT, BC.runMarker),
          botCmt(minsAgo(185), B_BOT, BC.deadWorkerRecoveryMarker),
        ],
      });
      const nSpoofPr = mkNode({
        number: 4103,
        status: 'Ready',
        updatedAt: minsAgo(250),
        comments: [botCmt(minsAgo(250), B_BOT, BC.runMarker)],
      });
      const nInProg = mkNode({
        number: 4104,
        status: 'In progress',
        updatedAt: minsAgo(260),
        comments: [botCmt(minsAgo(260), W_BOT, `${BC.startedMarker} stale`)],
      });
      const nCapped = mkNode({
        number: 4105,
        status: 'Ready',
        updatedAt: minsAgo(182),
        comments: [botCmt(minsAgo(182), B_BOT, BC.runMarker)],
      });
      const all = [n2173, nRetry, nPriorRec, nSpoofPr, nInProg, nCapped];
      const byId = new Map(all.map((n) => [n.id, n]));
      const spoofPr = {
        number: 9103,
        isDraft: false,
        baseRefName: 'main',
        headRefName: 'agent/issue-4103',
        headRefOid: prSha(4103),
        headRepository: { nameWithOwner: REPO },
        autoMergeRequest: null,
        author: { __typename: 'User', login: 'pycabbage' },
      };
      const calls = [];
      globalThis.fetch = mkBridgeFetch(calls, {
        graphql: (q, v) => {
          if (q.includes('issues(states: OPEN')) return gJson({ repository: { issues: gPage(lean(all)) } });
          if (q.includes('pullRequests(states: OPEN')) return gJson({ repository: { pullRequests: gPage([spoofPr]) } });
          if (q.includes('nodes(ids: $ids)')) return gJson({ nodes: v.ids.map((id) => byId.get(id) ?? null) });
          if (q.includes('updateProjectV2ItemFieldValue')) return gJson({ updateProjectV2ItemFieldValue: { projectV2Item: { id: v.item } } });
          return undefined;
        },
      });
      const res = await recoverDeadInProgressWorkers('ghs_tok', nowMs, { maxRecoveries: 5 });
      assert.deepEqual(res.recovered, [4104, 4101, 2173, 4103, 4102], 'In progress #4104 recovers strictly before Ready pass (blocking #4101, then oldest stale #2173/#4103/#4102); #4105 capped by maxRecoveries=5');
      assert.deepEqual(res.actions, [
        { issue: 4104, status: 'Ready', reason: 'dead-worker-no-pr' },
        { issue: 4101, status: 'Ready', reason: 'dead-worker-expired-ready' },
        { issue: 2173, status: 'Ready', reason: 'dead-worker-expired-ready' },
        { issue: 4103, status: 'Ready', reason: 'dead-worker-expired-ready' },
        { issue: 4102, status: 'Ready', reason: 'dead-worker-expired-ready' },
      ]);
      for (const n of [2173, 4101, 4102, 4103]) {
        assert.equal(postedCmt(calls, n)?.body?.body, BC.deadWorkerRecoveryMarker);
        assert.deepEqual(statusMutationsFor(calls, `PVTI_I_${n}`), [], `stale Ready #${n} needs 0 status mutations`);
      }
      assert.deepEqual(statusMutationsFor(calls, 'PVTI_I_4104'), [BC.statusOptions.Ready], 'In progress #4104 transitions to Ready');
      assert.equal(postedCmt(calls, 4105), undefined, '#4105 deferred by maxRecoveries=5');

      // Per-issue POST failure isolation: 422 on #4101 records error and still recovers #2173
      const errCalls = [];
      globalThis.fetch = mkBridgeFetch(errCalls, {
        rest: (u, b) => (u.endsWith('/issues/4101/comments') && b !== undefined ? new Response('unprocessable', { status: 422 }) : undefined),
        graphql: (q, v) => {
          if (q.includes('nodes(ids: $ids)')) return gJson({ nodes: v.ids.map((id) => byId.get(id) ?? null) });
          return undefined;
        },
      });
      const errRes = await recoverDeadInProgressWorkers('ghs_tok', nowMs, {
        prefetchedIssues: { nodes: lean([nRetry, n2173]), truncated: false },
        prefetchedPrs: { nodes: [], truncated: false },
      });
      assert.deepEqual(errRes.recovered, [2173]);
      assert.equal(errRes.errors?.length, 1);
      assert.equal(errRes.errors?.[0]?.issue, 4101);
      assert.equal(postedCmt(errCalls, 2173)?.body?.body, BC.deadWorkerRecoveryMarker);
    }

    // 2. Strict fail-closed guards for Ready tasks (NONE may be touched: 0 comments, 0 status mutations)
    {
      const guarded = [
        mkNode({ number: 4201, status: 'Ready', updatedAt: minsAgo(180), comments: [botCmt(minsAgo(180), B_BOT, BC.runMarker)] }),
        mkNode({ number: 4202, status: 'Ready', updatedAt: minsAgo(135), comments: [botCmt(minsAgo(135), B_BOT, BC.runMarker)] }),
        mkNode({ number: 4203, status: 'Ready', updatedAt: minsAgo(300), comments: [] }),
        mkNode({ number: 4204, status: 'Ready', updatedAt: minsAgo(300), comments: [botCmt(minsAgo(310), B_BOT, BC.runMarker), botCmt(minsAgo(300), W_BOT, `${BC.startedMarker} s`)] }),
        mkNode({ number: 4205, status: 'Ready', updatedAt: minsAgo(300), comments: [botCmt(minsAgo(310), B_BOT, BC.runMarker), botCmt(minsAgo(300), W_BOT, `${BC.attemptFailedPrefix} tier=primary stage=agent --> f`)] }),
        mkNode({ number: 4206, status: 'Ready', updatedAt: minsAgo(300), comments: [botCmt(minsAgo(310), B_BOT, BC.runMarker), botCmt(minsAgo(300), B_BOT, BC.requeueMarker)] }),
        mkNode({ number: 4207, status: 'Ready', updatedAt: minsAgo(300), comments: [botCmt(minsAgo(300), B_BOT, BC.runMarker)] }),
        mkNode({ number: 4208, status: 'Ready', updatedAt: minsAgo(300), comments: [botCmt(minsAgo(300), B_BOT, BC.runMarker)] }),
        mkNode({ number: 4209, status: 'Ready', updatedAt: minsAgo(300), comments: [botCmt(minsAgo(300), B_BOT, BC.runMarker), botCmt(minsAgo(180), B_BOT, BC.deadWorkerRecoveryMarker)] }),
        mkNode({ number: 4210, status: 'Ready', updatedAt: minsAgo(300), comments: [botCmt(minsAgo(310), W_BOT, '<!-- harness-v2:pm-decomposed prereq=#999 --> split'), botCmt(minsAgo(300), B_BOT, BC.runMarker)] }),
        mkNode({ number: 4211, status: 'Ready', updatedAt: minsAgo(300), comments: [botCmt(minsAgo(300), B_BOT, BC.runMarker)], commentsHasPrev: true, commentsCursor: 'cur_4211' }),
        mkNode({ number: 4212, status: 'Ready', updatedAt: minsAgo(300), comments: [botCmt(minsAgo(300), B_BOT, BC.runMarker)], commentsHasPrev: true, commentsCursor: 'cur_4212' }),
        mkNode({ number: 4213, status: 'Ready', updatedAt: minsAgo(300), labels: [{ name: 'needs-owner' }], comments: [botCmt(minsAgo(300), B_BOT, BC.runMarker)] }),
        mkNode({ number: 4214, status: 'Ready', updatedAt: minsAgo(300), blockedBy: [{ state: 'OPEN' }], comments: [botCmt(minsAgo(300), B_BOT, BC.runMarker)] }),
        mkNode({ number: 4215, status: 'Ready', updatedAt: minsAgo(300), subIssues: 1, comments: [botCmt(minsAgo(300), B_BOT, BC.runMarker)] }),
        mkNode({ number: 4216, status: 'Ready', updatedAt: minsAgo(300), author: { __typename: 'Bot', login: B_BOT }, comments: [botCmt(minsAgo(300), B_BOT, BC.runMarker)] }),
        mkNode({ number: 4217, status: 'Ready', updatedAt: minsAgo(300), isArchived: true, comments: [botCmt(minsAgo(300), B_BOT, BC.runMarker)] }),
        mkNode({ number: 4218, status: 'In review', updatedAt: minsAgo(300), comments: [botCmt(minsAgo(300), B_BOT, BC.runMarker)] }),
        mkNode({ number: 4219, status: 'Backlog', updatedAt: minsAgo(300), comments: [botCmt(minsAgo(300), B_BOT, BC.runMarker)] }),
        mkNode({ number: 4220, status: 'Done', updatedAt: minsAgo(300), comments: [botCmt(minsAgo(300), B_BOT, BC.runMarker)] }),
        mkNode({ number: 4221, status: 'Ready', updatedAt: minsAgo(300), comments: [null, botCmt(minsAgo(300), B_BOT, BC.runMarker)] }),
      ];
      const prs = [
        { number: 9207, isDraft: false, baseRefName: 'main', headRefName: 'agent/issue-4207', headRefOid: prSha(4207), headRepository: { nameWithOwner: REPO }, autoMergeRequest: null, author: W_GQL_AUTHOR },
        { number: 9208, isDraft: true, baseRefName: 'main', headRefName: 'agent/issue-4208', headRefOid: prSha(4208), headRepository: { nameWithOwner: REPO }, autoMergeRequest: null, author: W_GQL_AUTHOR },
      ];
      const byId = new Map(guarded.map((n) => [n.id, n]));
      const calls = [];
      globalThis.fetch = mkBridgeFetch(calls, {
        graphql: (q, v) => {
          if (q.includes('nodes(ids: $ids)')) return gJson({ nodes: v.ids.map((id) => byId.get(id) ?? null) });
          if (q.includes('comments(last: 100, before: $before)')) {
            if (v.before === 'cur_4211') {
              return gJson({ node: { comments: { pageInfo: { hasPreviousPage: false, startCursor: null }, nodes: [botCmt(minsAgo(500), W_BOT, '<!-- harness-v2:pm-decomposed prereq=#999 --> old-split')] } } });
            }
            if (v.before === 'cur_4212') {
              return gJson({ node: { comments: { pageInfo: { hasPreviousPage: true, startCursor: null }, nodes: [botCmt(minsAgo(400), 'human', 'truncated')] } } });
            }
          }
          return undefined;
        },
      });
      const res = await recoverDeadInProgressWorkers('ghs_tok', nowMs, {
        maxSubrequests: 100,
        prefetchedIssues: { nodes: lean(guarded), truncated: false },
        prefetchedPrs: { nodes: prs, truncated: false },
      });
      assert.deepEqual(res.recovered, []);
      assert.equal(calls.some((c) => c.url.includes('/comments')), false, 'guarded Ready/non-Ready issues must never receive comments');
      assert.equal(calls.some((c) => String(c.body?.query ?? '').includes('updateProjectV2ItemFieldValue')), false, 'guarded issues must never mutate Project status');
    }

    // 3. Pre-hydration fast-skip & buried-run hydration: paginated healthy/requeued Ready tasks consume 0 comment-pagination subrequests, while paginated Ready tasks with a stale run on page 1 (#4307) OR with >100 human comments hiding a >180m run on page 2 (#4308) paginate and recover (and #4309 with no run on page 2 does not recover)
    {
      const mkPagedReady = (num, comments, extra = {}) =>
        mkNode({
          number: num,
          status: 'Ready',
          updatedAt: minsAgo(250),
          comments,
          commentsHasPrev: true,
          commentsCursor: `cur_${num}`,
          ...extra,
        });
      const skipFresh = mkPagedReady(4301, [botCmt(minsAgo(15), B_BOT, BC.runMarker)]);
      const skipRequeued = mkPagedReady(4302, [botCmt(minsAgo(250), B_BOT, BC.requeueMarker)]);
      const skipStarted = mkPagedReady(4303, [botCmt(minsAgo(260), B_BOT, BC.runMarker), botCmt(minsAgo(250), W_BOT, `${BC.startedMarker} s`)]);
      const skipDecomposed = mkPagedReady(4304, [botCmt(minsAgo(260), W_BOT, '<!-- harness-v2:pm-decomposed prereq=#999 --> split'), botCmt(minsAgo(250), B_BOT, BC.runMarker)]);
      const skipCooldown = mkPagedReady(4305, [botCmt(minsAgo(260), B_BOT, BC.runMarker), botCmt(minsAgo(120), B_BOT, BC.deadWorkerRecoveryMarker)]);
      const skipOpenPr = mkPagedReady(4306, [botCmt(minsAgo(250), B_BOT, BC.runMarker)]);
      const eligiblePaged = mkPagedReady(4307, [botCmt(minsAgo(250), B_BOT, BC.runMarker)]);
      const buriedRunPaged = mkPagedReady(4308, [{ createdAt: minsAgo(20), author: { __typename: 'User', login: 'pycabbage' }, body: 'discussion-only page 1' }]);
      const discussionOnlyPaged = mkPagedReady(4309, [{ createdAt: minsAgo(20), author: { __typename: 'User', login: 'pycabbage' }, body: 'discussion-only page 1' }]);
      const nodes = [skipFresh, skipRequeued, skipStarted, skipDecomposed, skipCooldown, skipOpenPr, eligiblePaged, buriedRunPaged, discussionOnlyPaged];
      const byId = new Map(nodes.map((n) => [n.id, n]));
      const commentPaginations = [];
      const calls = [];
      globalThis.fetch = mkBridgeFetch(calls, {
        graphql: (q, v) => {
          if (q.includes('nodes(ids: $ids)')) return gJson({ nodes: v.ids.map((id) => byId.get(id) ?? null) });
          if (q.includes('comments(last: 100, before: $before)')) {
            commentPaginations.push(v.id);
            if (v.id === 'I_4308') {
              return gJson({ node: { comments: { pageInfo: { hasPreviousPage: false, startCursor: null }, nodes: [botCmt(minsAgo(500), B_BOT, BC.runMarker)] } } });
            }
            return gJson({ node: { comments: { pageInfo: { hasPreviousPage: false, startCursor: null }, nodes: [{ createdAt: minsAgo(500), author: { __typename: 'User', login: 'pycabbage' }, body: 'older note' }] } } });
          }
          return undefined;
        },
      });
      const res = await recoverDeadInProgressWorkers('ghs_tok', nowMs, {
        prefetchedIssues: { nodes: lean(nodes), truncated: false },
        prefetchedPrs: {
          nodes: [{ number: 9306, isDraft: false, baseRefName: 'main', headRefName: 'agent/issue-4306', headRefOid: prSha(4306), headRepository: { nameWithOwner: REPO }, autoMergeRequest: null, author: W_GQL_AUTHOR }],
          truncated: false,
        },
      });
      assert.deepEqual(commentPaginations, ['I_4307', 'I_4308', 'I_4309'], 'healthy/requeued/started/decomposed/cooldown/open-PR Ready tasks must consume 0 pagination subrequests, while unverified discussion-only pages (#4308/#4309) and stale-run #4307 paginate cleanly');
      assert.deepEqual(res.recovered, [4307, 4308], 'both #4307 and buried-run #4308 must recover, while discussion-only #4309 must not');
      assert.equal(postedCmt(calls, 4307)?.body?.body, BC.deadWorkerRecoveryMarker);
      assert.equal(postedCmt(calls, 4308)?.body?.body, BC.deadWorkerRecoveryMarker);
      assert.equal(postedCmt(calls, 4309), undefined);
    }

    // 4. Tight 2-subrequest budget (1 batch + 1 Ready recovery POST) recovers #4401 and stops cleanly with budgetExhausted=true before #4402
    {
      const r1 = mkNode({ number: 4401, status: 'Ready', updatedAt: minsAgo(220), comments: [botCmt(minsAgo(220), B_BOT, BC.runMarker)] });
      const r2 = mkNode({ number: 4402, status: 'Ready', updatedAt: minsAgo(210), comments: [botCmt(minsAgo(210), B_BOT, BC.runMarker)] });
      const byId = new Map([r1, r2].map((n) => [n.id, n]));
      const calls = [];
      globalThis.fetch = mkBridgeFetch(calls, {
        graphql: (q, v) => (q.includes('nodes(ids: $ids)') ? gJson({ nodes: v.ids.map((id) => byId.get(id) ?? null) }) : undefined),
      });
      const res = await recoverDeadInProgressWorkers('ghs_tok', nowMs, {
        maxSubrequests: 2,
        prefetchedIssues: { nodes: lean([r1, r2]), truncated: false },
        prefetchedPrs: { nodes: [], truncated: false },
      });
      assert.deepEqual([res.recovered, res.budgetExhausted, res.subrequestsUsed], [[4401], true, 2]);
      assert.equal(calls.length, 2);
      assert.equal(postedCmt(calls, 4401)?.body?.body, BC.deadWorkerRecoveryMarker);
      assert.equal(postedCmt(calls, 4402), undefined);
    }

    // 5. End-to-end handleScheduled(): kill-switch OFF recovers #2173 while sweepUnblocked launches fresh #4500 without double-launch, and next tick (+2m) leaves #2173 untouched
    {
      const n2173 = mkNode({
        number: 2173,
        status: 'Ready',
        author: W_GQL_AUTHOR,
        updatedAt: minsAgo(305),
        comments: [botCmt(minsAgo(305), B_BOT, BC.runMarker)],
      });
      const nFreshReady = mkNode({
        number: 4500,
        status: 'Ready',
        updatedAt: minsAgo(10),
        comments: [],
      });
      const byId = new Map([n2173, nFreshReady].map((n) => [n.id, n]));
      const calls = [];
      const kvStore = new Map();
      const stateKv = { get: async (k) => kvStore.get(k) ?? null, put: async (k, v) => { kvStore.set(k, v); } };
      globalThis.fetch = mkBridgeFetch(calls, {
        rest: (u, b) => {
          if (u.endsWith('/issues/2173/comments') && b?.body === BC.deadWorkerRecoveryMarker) {
            n2173.comments.nodes.push(botCmt(new Date(nowMs).toISOString(), B_BOT, b.body));
            return Response.json({ id: 92173 });
          }
          if (u.endsWith('/issues/4500/comments') && b?.body === BC.runMarker) {
            nFreshReady.comments.nodes.push(botCmt(new Date(nowMs).toISOString(), B_BOT, b.body));
            return Response.json({ id: 94500 });
          }
          return undefined;
        },
        graphql: (q, v) => {
          if (q.includes('issues(states: OPEN')) return gJson({ repository: { issues: gPage(lean([n2173, nFreshReady])) } });
          if (q.includes('pullRequests(states: OPEN')) return gJson({ repository: { pullRequests: gPage([]) } });
          if (q.includes('nodes(ids: $ids)')) return gJson({ nodes: v.ids.map((id) => byId.get(id) ?? null) });
          if (q.includes('node(id: $id)')) return gJson({ node: byId.get(v.id) ?? null });
          return undefined;
        },
      });
      const schedEnv = { ...mkTestEnv('l4d-sched', async () => 'off'), BRIDGE_STATE_KV: stateKv };
      const tick1 = await handleScheduled({ cron: '*/2 * * * *' }, schedEnv, { nowMs });
      assert.deepEqual(tick1.sweep.triggered, [4500]);
      assert.deepEqual(tick1.sweep.expiredReadyRuns, [2173]);
      assert.deepEqual(tick1.deadWorkerRecovery.recovered, [2173]);
      assert.deepEqual(tick1.deadWorkerRecovery.actions, [{ issue: 2173, status: 'Ready', reason: 'dead-worker-expired-ready' }]);
      assert.deepEqual(statusMutationsFor(calls, 'PVTI_I_2173'), [], '#2173 must not mutate Status');
      assert.equal(calls.filter((c) => c.url.endsWith('/issues/2173/comments')).length, 1);
      assert.equal(calls.filter((c) => c.url.endsWith('/issues/4500/comments')).length, 1);

      // Next cron tick (+2m): both #2173 (dead-worker-recovery 2m ago) and #4500 (run 2m ago) are untouched
      calls.length = 0;
      const tick2 = await handleScheduled({ cron: '*/2 * * * *' }, schedEnv, { nowMs: nowMs + 120_000 });
      assert.deepEqual(tick2.sweep.triggered, []);
      assert.deepEqual(tick2.deadWorkerRecovery.recovered, []);
      assert.equal(calls.some((c) => c.url.includes('/comments')), false, 'next tick must post 0 comments');
      assert.equal(calls.some((c) => String(c.body?.query ?? '').includes('updateProjectV2ItemFieldValue')), false);
    }

    // 6. Separate In progress pass strictly precedes Ready pass: a large backlog of older Ready issues consumes 0 batch subrequests when In progress hits maxRecoveries=1
    {
      const olderReadyBacklog = Array.from({ length: 20 }, (_, idx) =>
        mkNode({
          number: 4600 + idx,
          status: 'Ready',
          updatedAt: minsAgo(600 + idx),
          blocking: [{ state: 'OPEN' }],
          comments: [botCmt(minsAgo(600 + idx), B_BOT, BC.runMarker)],
        }),
      );
      const newerInProgress = mkNode({
        number: 4699,
        status: 'In progress',
        updatedAt: minsAgo(200),
        comments: [botCmt(minsAgo(200), W_BOT, `${BC.startedMarker} stale`)],
      });
      const all = [...olderReadyBacklog, newerInProgress];
      const byId = new Map(all.map((n) => [n.id, n]));
      const batchedIds = [];
      const calls = [];
      globalThis.fetch = mkBridgeFetch(calls, {
        graphql: (q, v) => {
          if (q.includes('nodes(ids: $ids)')) {
            batchedIds.push([...v.ids]);
            return gJson({ nodes: v.ids.map((id) => byId.get(id) ?? null) });
          }
          if (q.includes('updateProjectV2ItemFieldValue')) {
            return gJson({ updateProjectV2ItemFieldValue: { projectV2Item: { id: v.item } } });
          }
          return undefined;
        },
      });
      const res = await recoverDeadInProgressWorkers('ghs_tok', nowMs, {
        maxRecoveries: 1,
        prefetchedIssues: { nodes: lean(all), truncated: false },
        prefetchedPrs: { nodes: [], truncated: false },
      });
      assert.deepEqual(res.recovered, [4699], 'In progress #4699 must recover ahead of 20 older blocking Ready tasks');
      assert.deepEqual(batchedIds, [['I_4699']], 'Ready pass must make 0 batch GraphQL fetches once In progress exhausts maxRecoveries');
    }

    // 7. Anti-duplicate-execution handoff proof (agent-v2-<N> concurrency + select-targets.mjs isTriggerSuperseded / openAgentPrs):
    // even if a >180m Ready trigger C1 was queued rather than dropped, posting dead-worker-recovery C2 never executes two workers
    {
      const bridgeUser = { type: 'Bot', login: BRIDGE_BOT_LOGIN };
      const workerUser = { type: 'Bot', login: BC.workerBotLogin };
      const openTask = { state: 'open', type: { name: 'Task' }, user: workerUser, labels: [] };
      const c1Run = { id: 100, user: bridgeUser, body: BC.runMarker };
      const c1Retry = { id: 100, user: bridgeUser, body: BC.retryMarker };
      const c2Recovery = { id: 200, user: bridgeUser, body: BC.deadWorkerRecoveryMarker };
      const c3Started = { id: 201, user: workerUser, body: `${BC.startedMarker} started` };

      assert.deepEqual(parseTriggerComment(c2Recovery), { ok: true, sendback: false });
      // Case A: queued non-sendback C1 (run) wakes up after C2 (dead-worker-recovery) -> C1 is superseded and exits claimed=[]
      assert.equal(isTriggerSuperseded([c1Run, c2Recovery], 100, { sendback: false }), true);
      assert.match(reason(openTask, { openBlockers: 0, subIssues: 0, superseded: true, sendback: false }), /置き換え/);
      // Case B: C2 itself is NOT superseded when C1 never started -> C2 runs once
      assert.equal(isTriggerSuperseded([c1Run, c2Recovery], 200, { sendback: false }), false);
      assert.equal(reason(openTask, { openBlockers: 0, subIssues: 0, openAgentPrs: 0, superseded: false, sendback: false }), '');
      // Case C: sendback C1 (run:retry) running before C2 under agent-v2-<N> cancel-in-progress:false serialization posts status:in-progress (id=201 > 200) -> C2 is superseded
      assert.equal(isTriggerSuperseded([c1Retry, c2Recovery, c3Started], 200, { sendback: false }), true);
      // Case D: C1 opened a PR before C2 runs -> non-sendback C2 is rejected by openAgentPrs > 0
      assert.match(reason(openTask, { openBlockers: 0, subIssues: 0, openAgentPrs: 1, superseded: false, sendback: false }), /agent PR/);
    }
  } finally {
    globalThis.fetch = origFetch;
    bridgeRuntime.sleep = origSleep;
  }
});
