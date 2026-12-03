import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  app,
  BRIDGE_CONFIG,
  inspectRunSignal,
  isIssueUnblocked,
  matchRules,
  pemToPkcs8,
  RULES,
  signAppJwt,
  verifySignature,
} from '../pm-work/project-bridge/src/index.ts';
import { BRIDGE_BOT_LOGIN } from '../tools/harness-v2/constants.mjs';
import {
  BRIDGE_LLM_SENDBACK_MARKER,
  BRIDGE_RUN_MARKER,
  BRIDGE_SENDBACK_MARKER,
  candidates,
  parseTriggerComment,
  reason,
} from '../tools/select-targets.mjs';
import {
  LLM_REVIEW_CHANGES_REQUESTED_MARKER,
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
  assert.deepEqual(BRIDGE_CONFIG.trustedOperatorLogins, ['pycabbage']);
  assert.ok(src.indexOf('export const RULES') < src.indexOf('export const app'), 'RULES must be declared at top of file');
  assert.equal(RULES.length, 10);

  const wranglerRaw = fs.readFileSync(path.join(bridgeDir, 'wrangler.jsonc'), 'utf8');
  assert.doesNotMatch(wranglerRaw, /\/\/|\/\*|\*\//, 'wrangler.jsonc must contain zero comments');
  const wrangler = JSON.parse(wranglerRaw);
  assert.equal(wrangler.name, 'signature-studio-project-bridge');
  assert.equal(wrangler.main, 'src/index.ts');
  assert.equal(wrangler.account_id, undefined, 'must not hardcode Cloudflare account_id');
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
  assert.deepEqual(matchRules('issue_comment', failedComment).map((r) => r.name), ['agent-finished-in-review']);

  const breakerComment = structuredClone(startedComment);
  breakerComment.comment.body = `${BRIDGE_CONFIG.breakerMarker} Circuit breaker tripped`;
  assert.deepEqual(matchRules('issue_comment', breakerComment).map((r) => r.name), ['agent-finished-in-review']);

  const closedIssue = {
    action: 'closed',
    repository: { full_name: 'signature-studio/signature-studio' },
    issue: { number: 1596, node_id: 'I_1596', state: 'closed' },
  };
  const closedRules = matchRules('issues', closedIssue);
  assert.deepEqual(closedRules.map((r) => r.name), ['issue-closed-unblock-ready']);
  assert.deepEqual(
    closedRules[0].run.map((a) => a.kind),
    ['set-status', 'unblock-ready'],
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
  for (const act of ['opened', 'typed']) {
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
});

test('project-bridge L-039 autostart & unblock-ready: immediate unblocked launch, fail-closed guards, and comment-failure rollback', async () => {
  const makeNode = ({
    id,
    number,
    state = 'OPEN',
    repoName = 'signature-studio/signature-studio',
    type = 'Task',
    blockedBy = [],
    blockedHasNext = false,
    status = 'Backlog',
    isArchived = false,
    projectId = BRIDGE_CONFIG.projectId,
    itemsHasNext = false,
    comments = [],
    commentsHasNext = false,
  }) => ({
    id,
    number,
    state,
    repository: { nameWithOwner: repoName },
    issueType: type ? { name: type } : null,
    blockedBy: { pageInfo: { hasNextPage: blockedHasNext }, nodes: blockedBy },
    projectItems: {
      pageInfo: { hasNextPage: itemsHasNext },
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
    comments: { pageInfo: { hasNextPage: commentsHasNext }, nodes: comments },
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
  assert.equal(inspectRunSignal(makeNode({ id: 'I_16', number: 16, commentsHasNext: true })), 'unverified-comments');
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
    inspectRunSignal({ id: 'I_18', number: 18, comments: { pageInfo: { hasNextPage: false }, nodes: null } }),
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
    assert.equal(closedRes.json.results[0].actions.length, 2);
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
        node: makeNode({ id: 'I_1630', number: 1630, status: 'Backlog', commentsHasNext: true }),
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
        name: 'skip-already-ready',
        action: 'typed',
        assoc: 'MEMBER',
        sender: 'pycabbage',
        author: 'pycabbage',
        node: makeNode({ id: 'I_1630', number: 1630, status: 'Ready' }),
      },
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
    ];
    for (const { name: scenario, action, assoc, sender, author, node: issueNode } of autostartScenarios) {
      calls.length = 0;
      let nodeQueryCount = 0;
      globalThis.fetch = async (url, init) => {
        const u = String(url);
        const reqBody = init?.body ? JSON.parse(String(init.body)) : undefined;
        calls.push({ url: u, method: init?.method ?? 'GET', body: reqBody });
        if (u.endsWith('/access_tokens')) return Response.json({ token: 'ghs_open_token' });
        if (u.includes('/collaborators/')) {
          return new Response('Must have push access to view repository collaborators', { status: 403 });
        }
        if (scenario === 'comment-fail-reverts' && u.endsWith('/issues/1630/comments')) {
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
                    commentsHasNext: true,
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
      if (scenario === 'comment-fail-reverts') {
        assert.equal(openRes.status, 500);
        assert.equal(openRes.json.ok, false);
        const failAct = openRes.json.results[0].actions[0];
        assert.equal(failAct.status, 'Backlog');
        assert.equal(failAct.triggered, false);
        assert.match(failAct.error, /503/);
        assert.deepEqual(statusMutations, [BRIDGE_CONFIG.statusOptions.Ready, BRIDGE_CONFIG.statusOptions.Backlog]);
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
        scenario === 'autostart-human-spoof-not-suppressed'
      ) {
        assert.equal(act.status, 'Ready');
        assert.equal(act.triggered, true);
        assert.deepEqual(statusMutations, [BRIDGE_CONFIG.statusOptions.Ready]);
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

  const llmBounce2 = [
    ...llmBounce1,
    { user: { type: 'Bot', login: BRIDGE_CONFIG.workerBotLogin }, body: '<!-- harness-v2:attempt:pr-opened tier=primary --> PR updated' },
    {
      user: { type: 'Bot', login: BRIDGE_CONFIG.reviewBotLogin },
      body: `${LLM_REVIEW_CHANGES_REQUESTED_MARKER} Automated LLM Code Review requested changes on PR #1608 (2222222bbbbb): still broken`,
    },
    { user: { type: 'Bot', login: BRIDGE_BOT_LOGIN }, body: BRIDGE_LLM_SENDBACK_MARKER },
  ];
  assert.equal(countFailedAttempts(llmBounce2), 2);
  const llmSlow = routeTask({
    issue: { title: 'Fix DPI', labels: [] },
    comments: llmBounce2,
    models,
  });
  assert.equal(llmSlow.action, 'run');
  assert.equal(llmSlow.tier, 'slow');
  assert.equal(llmSlow.model, models.slow);

  const llmBounce3AfterSlow = [
    ...llmBounce2,
    { user: { type: 'Bot', login: BRIDGE_CONFIG.workerBotLogin }, body: '<!-- harness-v2:attempt:pr-opened tier=slow --> PR updated by slow' },
    {
      user: { type: 'Bot', login: BRIDGE_CONFIG.reviewBotLogin },
      body: `${LLM_REVIEW_CHANGES_REQUESTED_MARKER} Automated LLM Code Review requested changes on PR #1608 (3333333ccccc): still broken after slow`,
    },
    { user: { type: 'Bot', login: BRIDGE_BOT_LOGIN }, body: BRIDGE_LLM_SENDBACK_MARKER },
  ];
  assert.equal(countFailedAttempts(llmBounce3AfterSlow), 3);
  assert.equal(
    routeTask({
      issue: { title: 'Fix DPI', labels: [] },
      comments: llmBounce3AfterSlow,
      models,
    }).action,
    'escalate-split',
  );

  const resetAfterSlow = [
    ...llmBounce3AfterSlow,
    { user: { type: 'Bot', login: BRIDGE_BOT_LOGIN }, body: BRIDGE_SENDBACK_MARKER },
  ];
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
