import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  app,
  BRIDGE_CONFIG,
  matchRules,
  parseAgentIssueBranch,
  pemToPkcs8,
  RULES,
  signAppJwt,
  summarizeOpenProjectIssues,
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
  assert.ok(src.indexOf('export const RULES') < src.indexOf('export const app'), 'RULES must be declared at top of file');
  assert.equal(RULES.length, 11);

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
    comment: { body: 'ここを修正してください', author_association: 'MEMBER' },
  };
  assert.deepEqual(matchRules('issue_comment', humanComment).map((r) => r.name), ['issue-comment-sendback']);

  const strangerComment = structuredClone(humanComment);
  strangerComment.comment.author_association = 'NONE';
  assert.deepEqual(matchRules('issue_comment', strangerComment), [], 'stranger comments on public repo must not trigger');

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
  finishedComment.comment.body = '<!-- harness-v2:attempt:pr-opened --> PR opened';
  assert.deepEqual(matchRules('issue_comment', finishedComment).map((r) => r.name), ['agent-finished-in-review']);

  const failedComment = structuredClone(startedComment);
  failedComment.comment.body = '<!-- harness-v2:attempt:failed --> Pipeline blocked';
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
    ['set-status', 'unblock-ready', 'promote-next-backlog'],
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
    issue: { number: 1630, node_id: 'I_1630', state: 'open', author_association: 'MEMBER' },
  };
  for (const assoc of ['OWNER', 'MEMBER', 'COLLABORATOR']) {
    const ev = structuredClone(openedTask);
    ev.issue.author_association = assoc;
    assert.deepEqual(matchRules('issues', ev).map((r) => r.name), ['issue-opened-autostart']);
  }
  const openedByWorker = structuredClone(openedTask);
  openedByWorker.sender = { login: BRIDGE_CONFIG.workerBotLogin, type: 'Bot' };
  openedByWorker.issue.author_association = 'NONE';
  assert.deepEqual(matchRules('issues', openedByWorker), [], 'pm-triage worker bot must not race Rule 10');

  const openedByOtherBot = structuredClone(openedTask);
  openedByOtherBot.sender = { login: 'other-bot[bot]', type: 'Bot' };
  assert.deepEqual(matchRules('issues', openedByOtherBot), []);

  const openedByStranger = structuredClone(openedTask);
  openedByStranger.issue.author_association = 'NONE';
  assert.deepEqual(matchRules('issues', openedByStranger), [], 'stranger issues on public repo must not autostart');

  const openedClosedState = structuredClone(openedTask);
  openedClosedState.issue.state = 'closed';
  assert.deepEqual(matchRules('issues', openedClosedState), []);

  const openedMissingRepo = structuredClone(openedTask);
  delete openedMissingRepo.repository;
  assert.deepEqual(matchRules('issues', openedMissingRepo), []);

  const closedUnmergedAgentPr = {
    action: 'closed',
    repository: { full_name: 'signature-studio/signature-studio' },
    pull_request: {
      number: 1640,
      merged: false,
      head: {
        ref: 'agent/issue-1597',
        repo: { full_name: 'signature-studio/signature-studio' },
      },
      base: {
        ref: 'main',
        repo: { full_name: 'signature-studio/signature-studio' },
      },
    },
  };
  assert.deepEqual(matchRules('pull_request', closedUnmergedAgentPr).map((r) => r.name), ['unmerged-agent-pr-requeue']);

  const mergedAgentPr = structuredClone(closedUnmergedAgentPr);
  mergedAgentPr.pull_request.merged = true;
  assert.deepEqual(matchRules('pull_request', mergedAgentPr), []);

  const forkAgentPr = structuredClone(closedUnmergedAgentPr);
  forkAgentPr.pull_request.head.repo.full_name = 'attacker/signature-studio';
  assert.deepEqual(matchRules('pull_request', forkAgentPr), []);

  const nonMainAgentPr = structuredClone(closedUnmergedAgentPr);
  nonMainAgentPr.pull_request.base.ref = 'release';
  assert.deepEqual(matchRules('pull_request', nonMainAgentPr), []);

  const nonAgentBranchPr = structuredClone(closedUnmergedAgentPr);
  nonAgentBranchPr.pull_request.head.ref = 'harness/m3a';
  assert.deepEqual(matchRules('pull_request', nonAgentBranchPr), []);

  assert.equal(parseAgentIssueBranch('agent/issue-1597'), 1597);
  for (const badRef of ['agent/issue-0', 'agent/issue-0123', 'agent/issue-1597-extra', 'agent/issue-', 'feat/x', null]) {
    assert.equal(parseAgentIssueBranch(badRef), null);
  }
});

test('project-bridge snapshot & autonomous queue: fail-closed promotion, autostart, and unmerged PR requeue', async () => {
  const makeNode = ({
    id,
    number,
    state = 'OPEN',
    type = 'Task',
    subIssues = 0,
    blockedBy = [],
    blockedHasNext = false,
    status = 'Backlog',
    isArchived = false,
    projectId = BRIDGE_CONFIG.projectId,
    itemsHasNext = false,
  }) => ({
    id,
    number,
    state,
    repository: { nameWithOwner: 'signature-studio/signature-studio' },
    issueType: type ? { name: type } : null,
    subIssues: { totalCount: subIssues },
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
  });

  // Unit tests for summarizeOpenProjectIssues
  const pickLowest = summarizeOpenProjectIssues([
    makeNode({ id: 'I_1610', number: 1610, status: 'Backlog' }),
    makeNode({ id: 'I_1601', number: 1601, status: 'Backlog', type: 'Bug' }),
    makeNode({ id: 'I_1602', number: 1602, status: 'Backlog', subIssues: 1 }),
    makeNode({ id: 'I_1603', number: 1603, status: 'Backlog', blockedBy: [{ state: 'OPEN' }] }),
    makeNode({ id: 'I_1604', number: 1604, status: 'Backlog', blockedHasNext: true }),
    makeNode({ id: 'I_1606', number: 1606, status: 'Backlog', isArchived: true }),
    makeNode({ id: 'I_1607', number: 1607, status: 'In review' }),
    makeNode({ id: 'I_1608', number: 1608, status: 'Ready', isArchived: true }),
    makeNode({ id: 'I_1605', number: 1605, status: 'Backlog', blockedBy: [{ state: 'CLOSED' }] }),
  ]);
  assert.equal(pickLowest.activeCount, 0);
  assert.equal(pickLowest.truncated, false);
  assert.deepEqual(pickLowest.nextBacklog, { id: 'I_1605', number: 1605 });

  const hasReady = summarizeOpenProjectIssues([
    makeNode({ id: 'I_1605', number: 1605, status: 'Backlog' }),
    makeNode({ id: 'I_1609', number: 1609, status: 'Ready' }),
  ]);
  assert.equal(hasReady.activeCount, 1);
  assert.equal(hasReady.nextBacklog, null);

  const hasInProgress = summarizeOpenProjectIssues([
    makeNode({ id: 'I_1605', number: 1605, status: 'Backlog' }),
    makeNode({ id: 'I_1609', number: 1609, status: 'In progress', type: null }),
  ]);
  assert.equal(hasInProgress.activeCount, 1);
  assert.equal(hasInProgress.nextBacklog, null);

  const truncatedItems = summarizeOpenProjectIssues([
    makeNode({ id: 'I_1605', number: 1605, status: 'Backlog' }),
    makeNode({ id: 'I_1611', number: 1611, status: 'Backlog', itemsHasNext: true }),
  ]);
  assert.equal(truncatedItems.activeCount, 1);
  assert.equal(truncatedItems.nextBacklog, null);

  const truncatedPages = summarizeOpenProjectIssues([makeNode({ id: 'I_1605', number: 1605, status: 'Backlog' })], true);
  assert.equal(truncatedPages.truncated, true);
  assert.equal(truncatedPages.nextBacklog, null);

  const nullNodeFailClosed = summarizeOpenProjectIssues([
    null,
    makeNode({ id: 'I_1605', number: 1605, status: 'Backlog' }),
  ]);
  assert.equal(nullNodeFailClosed.activeCount, 1);
  assert.equal(nullNodeFailClosed.nextBacklog, null);

  const { privateKey } = crypto.generateKeyPairSync('rsa', {
    modulusLength: 2048,
    privateKeyEncoding: { type: 'pkcs1', format: 'pem' },
    publicKeyEncoding: { type: 'spki', format: 'pem' },
  });
  const env = {
    GITHUB_APP_ID: '999999',
    GITHUB_APP_INSTALLATION_ID: '888888',
    GITHUB_APP_PRIVATE_KEY: privateKey,
    GITHUB_WEBHOOK_SECRET: 'queue-secret-hook',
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
    return { status: res.status, json: await res.json() };
  };

  const origFetch = globalThis.fetch;

  // 1. issues:closed -> set-status Done + unblock-ready + promote-next-backlog (paginated, promotes lowest #1605)
  try {
    const calls = [];
    globalThis.fetch = async (url, init) => {
      const u = String(url);
      const reqBody = init?.body ? JSON.parse(String(init.body)) : undefined;
      calls.push({ url: u, method: init?.method ?? 'GET', body: reqBody });
      if (u.endsWith('/access_tokens')) return Response.json({ token: 'ghs_q_token' });
      if (u.includes('/dependencies/blocking')) return Response.json([]);
      if (u.endsWith('/graphql')) {
        const q = String(reqBody?.query ?? '');
        if (q.includes('addProjectV2ItemById')) {
          return Response.json({ data: { addProjectV2ItemById: { item: { id: `PVTI_${reqBody.variables.content}` } } } });
        }
        if (q.includes('updateProjectV2ItemFieldValue')) {
          return Response.json({ data: { updateProjectV2ItemFieldValue: { projectV2Item: { id: reqBody.variables.item } } } });
        }
        if (q.includes('issues(states: OPEN')) {
          if (reqBody.variables.cursor === null) {
            return Response.json({
              data: {
                repository: {
                  issues: {
                    pageInfo: { hasNextPage: true, endCursor: 'cursor_p2' },
                    nodes: [
                      makeNode({ id: 'I_1610', number: 1610, status: 'Backlog' }),
                      makeNode({ id: 'I_1607', number: 1607, status: 'In review' }),
                    ],
                  },
                },
              },
            });
          }
          return Response.json({
            data: {
              repository: {
                issues: {
                  pageInfo: { hasNextPage: false, endCursor: null },
                  nodes: [makeNode({ id: 'I_1605', number: 1605, status: 'Backlog', blockedBy: [{ state: 'CLOSED' }] })],
                },
              },
            },
          });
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
    assert.equal(closedRes.json.results[0].actions[2].kind, 'promote-next-backlog');
    assert.equal(closedRes.json.results[0].actions[2].promoted, 1605);
    assert.equal(closedRes.json.results[0].actions[2].status, 'Ready');
    const promotedComment = calls.find((c) => c.method === 'POST' && c.url.endsWith('/issues/1605/comments'));
    assert.equal(promotedComment?.body?.body, BRIDGE_CONFIG.runMarker);
    const setReadyCall = calls.find(
      (c) =>
        c.url.endsWith('/graphql') &&
        String(c.body?.query ?? '').includes('updateProjectV2ItemFieldValue') &&
        c.body?.variables?.item === 'PVTI_I_1605',
    );
    assert.equal(setReadyCall?.body?.variables?.option, BRIDGE_CONFIG.statusOptions.Ready);

    // 1b. issues:closed skips promotion when activeCount >= 1 (e.g. Ready downstream exists)
    calls.length = 0;
    globalThis.fetch = async (url, init) => {
      const u = String(url);
      const reqBody = init?.body ? JSON.parse(String(init.body)) : undefined;
      calls.push({ url: u, method: init?.method ?? 'GET', body: reqBody });
      if (u.endsWith('/access_tokens')) return Response.json({ token: 'ghs_q_token' });
      if (u.includes('/dependencies/blocking')) {
        return Response.json([{ number: 1602, node_id: 'I_1602', state: 'open' }]);
      }
      if (u.endsWith('/graphql')) {
        const q = String(reqBody?.query ?? '');
        if (q.includes('addProjectV2ItemById')) {
          return Response.json({ data: { addProjectV2ItemById: { item: { id: 'PVTI_1596' } } } });
        }
        if (q.includes('updateProjectV2ItemFieldValue')) {
          return Response.json({ data: { updateProjectV2ItemFieldValue: { projectV2Item: { id: 'PVTI_1596' } } } });
        }
        if (q.includes('issues(states: OPEN')) {
          return Response.json({
            data: {
              repository: {
                issues: {
                  pageInfo: { hasNextPage: false, endCursor: null },
                  nodes: [
                    makeNode({ id: 'I_1602', number: 1602, status: 'Ready' }),
                    makeNode({ id: 'I_1605', number: 1605, status: 'Backlog' }),
                  ],
                },
              },
            },
          });
        }
        if (q.includes('projectItems(first: 10)')) {
          return Response.json({
            data: {
              node: {
                projectItems: {
                  nodes: [
                    {
                      project: { id: BRIDGE_CONFIG.projectId },
                      fieldValueByName: { optionId: BRIDGE_CONFIG.statusOptions.Ready },
                    },
                  ],
                },
              },
            },
          });
        }
      }
      return Response.json({ id: 1 });
    };
    const skipActiveRes = await sendWebhook('issues', {
      action: 'closed',
      repository: { full_name: 'signature-studio/signature-studio' },
      issue: { number: 1596, node_id: 'I_1596', state: 'closed' },
    });
    assert.equal(skipActiveRes.status, 200);
    assert.deepEqual(skipActiveRes.json.results[0].actions[1].triggered, [1602]);
    assert.equal(skipActiveRes.json.results[0].actions[2].skipped, true);
    assert.equal(skipActiveRes.json.results[0].actions[2].activeCount, 1);
    assert.equal(calls.some((c) => c.url.endsWith('/issues/1605/comments')), false);

    // 1c. issues:closed fails closed when pagination hits 20-page cap
    calls.length = 0;
    let pageCalls = 0;
    globalThis.fetch = async (url, init) => {
      const u = String(url);
      const reqBody = init?.body ? JSON.parse(String(init.body)) : undefined;
      calls.push({ url: u, method: init?.method ?? 'GET', body: reqBody });
      if (u.endsWith('/access_tokens')) return Response.json({ token: 'ghs_q_token' });
      if (u.includes('/dependencies/blocking')) return Response.json([]);
      if (u.endsWith('/graphql')) {
        const q = String(reqBody?.query ?? '');
        if (q.includes('addProjectV2ItemById')) {
          return Response.json({ data: { addProjectV2ItemById: { item: { id: 'PVTI_1596' } } } });
        }
        if (q.includes('updateProjectV2ItemFieldValue')) {
          return Response.json({ data: { updateProjectV2ItemFieldValue: { projectV2Item: { id: 'PVTI_1596' } } } });
        }
        if (q.includes('issues(states: OPEN')) {
          pageCalls++;
          return Response.json({
            data: {
              repository: {
                issues: {
                  pageInfo: { hasNextPage: true, endCursor: `cur_${pageCalls}` },
                  nodes: [makeNode({ id: `I_${2000 + pageCalls}`, number: 2000 + pageCalls, status: 'Backlog' })],
                },
              },
            },
          });
        }
      }
      return Response.json({ id: 1 });
    };
    const truncatedRes = await sendWebhook('issues', {
      action: 'closed',
      repository: { full_name: 'signature-studio/signature-studio' },
      issue: { number: 1596, node_id: 'I_1596', state: 'closed' },
    });
    assert.equal(truncatedRes.status, 200);
    assert.equal(pageCalls, 20);
    assert.equal(truncatedRes.json.results[0].actions[2].skipped, true);
    assert.equal(truncatedRes.json.results[0].actions[2].truncated, true);
    assert.equal(calls.some((c) => c.method === 'POST' && c.url.includes('/comments')), false);

    // 2. issues:opened -> autostart-opened-issue (unblocked+active=0 -> Ready+comment; active>0/blocked/truncated-snapshot -> Backlog; non-Task/already-Ready/truncated-items -> skipped)
    for (const scenario of ['autostart-ready', 'queue-backlog-active', 'queue-backlog-blocked', 'queue-backlog-truncated', 'skip-non-task', 'skip-already-ready', 'skip-truncated-items']) {
      calls.length = 0;
      const issueNode =
        scenario === 'skip-non-task'
          ? makeNode({ id: 'I_1630', number: 1630, type: 'Bug', status: null })
          : scenario === 'queue-backlog-blocked'
            ? makeNode({ id: 'I_1630', number: 1630, blockedBy: [{ state: 'OPEN' }], status: null })
            : scenario === 'skip-already-ready'
              ? makeNode({ id: 'I_1630', number: 1630, status: 'Ready' })
              : scenario === 'skip-truncated-items'
                ? makeNode({ id: 'I_1630', number: 1630, status: null, itemsHasNext: true })
                : makeNode({ id: 'I_1630', number: 1630, status: null });
      const snapshotNodes =
        scenario === 'queue-backlog-active'
          ? [makeNode({ id: 'I_1597', number: 1597, status: 'In progress' }), issueNode]
          : [issueNode];
      globalThis.fetch = async (url, init) => {
        const u = String(url);
        const reqBody = init?.body ? JSON.parse(String(init.body)) : undefined;
        calls.push({ url: u, method: init?.method ?? 'GET', body: reqBody });
        if (u.endsWith('/access_tokens')) return Response.json({ token: 'ghs_open_token' });
        if (u.endsWith('/graphql')) {
          const q = String(reqBody?.query ?? '');
          if (q.includes('node(id: $id)')) return Response.json({ data: { node: issueNode } });
          if (q.includes('issues(states: OPEN')) {
            return Response.json({
              data: {
                repository: {
                  issues: {
                    pageInfo: { hasNextPage: scenario === 'queue-backlog-truncated', endCursor: null },
                    nodes: snapshotNodes,
                  },
                },
              },
            });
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
      const openRes = await sendWebhook('issues', {
        action: 'opened',
        repository: { full_name: 'signature-studio/signature-studio' },
        sender: { login: 'pycabbage', type: 'User' },
        issue: { number: 1630, node_id: 'I_1630', state: 'open', author_association: 'MEMBER' },
      });
      assert.equal(openRes.status, 200);
      const act = openRes.json.results[0].actions[0];
      const commentPosted = calls.find((c) => c.method === 'POST' && c.url.endsWith('/issues/1630/comments'));
      const statusMutation = calls.find(
        (c) => c.url.endsWith('/graphql') && String(c.body?.query ?? '').includes('updateProjectV2ItemFieldValue'),
      );
      if (scenario === 'autostart-ready') {
        assert.equal(act.status, 'Ready');
        assert.equal(act.triggered, true);
        assert.equal(statusMutation?.body?.variables?.option, BRIDGE_CONFIG.statusOptions.Ready);
        assert.equal(commentPosted?.body?.body, BRIDGE_CONFIG.runMarker);
      } else if (scenario === 'queue-backlog-active' || scenario === 'queue-backlog-blocked' || scenario === 'queue-backlog-truncated') {
        assert.equal(act.status, 'Backlog');
        assert.equal(act.triggered, false);
        assert.equal(statusMutation?.body?.variables?.option, BRIDGE_CONFIG.statusOptions.Backlog);
        assert.equal(commentPosted, undefined);
      } else {
        assert.equal(act.skipped, true);
        assert.equal(statusMutation, undefined);
        assert.equal(commentPosted, undefined);
      }
    }

    // 3. pull_request:closed (unmerged agent/issue-*) -> requeue-closed-agent-pr
    for (const scenario of ['in-progress', 'in-review', 'done', 'ready', 'closed-issue', 'archived', 'truncated', 'bad-ref', 'not-found']) {
      calls.length = 0;
      globalThis.fetch = async (url, init) => {
        const u = String(url);
        const reqBody = init?.body ? JSON.parse(String(init.body)) : undefined;
        calls.push({ url: u, method: init?.method ?? 'GET', body: reqBody });
        if (u.endsWith('/access_tokens')) return Response.json({ token: 'ghs_pr_token' });
        if (u.endsWith('/graphql')) {
          const q = String(reqBody?.query ?? '');
          if (q.includes('issue(number: $number)')) {
            if (scenario === 'not-found') {
              return Response.json({
                data: { repository: { issue: null } },
                errors: [{ type: 'NOT_FOUND', message: 'Could not resolve to an Issue' }],
              });
            }
            const statusMap = {
              'in-progress': 'In progress',
              'in-review': 'In review',
              done: 'Done',
              ready: 'Ready',
              'closed-issue': 'In review',
              archived: 'In review',
              truncated: 'In review',
            };
            return Response.json({
              data: {
                repository: {
                  issue: makeNode({
                    id: 'I_1597',
                    number: 1597,
                    state: scenario === 'closed-issue' ? 'CLOSED' : 'OPEN',
                    status: statusMap[scenario],
                    isArchived: scenario === 'archived',
                    itemsHasNext: scenario === 'truncated',
                  }),
                },
              },
            });
          }
          if (q.includes('addProjectV2ItemById')) {
            return Response.json({ data: { addProjectV2ItemById: { item: { id: 'PVTI_1597' } } } });
          }
          if (q.includes('updateProjectV2ItemFieldValue')) {
            return Response.json({ data: { updateProjectV2ItemFieldValue: { projectV2Item: { id: 'PVTI_1597' } } } });
          }
        }
        return Response.json({ id: 1 });
      };
      const prRes = await sendWebhook('pull_request', {
        action: 'closed',
        repository: { full_name: 'signature-studio/signature-studio' },
        pull_request: {
          number: 1640,
          merged: false,
          head: {
            ref: scenario === 'bad-ref' ? 'agent/issue-1597-wip' : 'agent/issue-1597',
            repo: { full_name: 'signature-studio/signature-studio' },
          },
          base: {
            ref: 'main',
            repo: { full_name: 'signature-studio/signature-studio' },
          },
        },
      });
      assert.equal(prRes.status, 200);
      const act = prRes.json.results[0].actions[0];
      const statusMutation = calls.find(
        (c) => c.url.endsWith('/graphql') && String(c.body?.query ?? '').includes('updateProjectV2ItemFieldValue'),
      );
      assert.equal(calls.some((c) => c.method === 'POST' && c.url.includes('/comments')), false, 'requeue must never post trigger comments');
      if (scenario === 'in-progress' || scenario === 'in-review') {
        assert.equal(act.status, 'Backlog');
        assert.equal(act.issue, 1597);
        assert.equal(statusMutation?.body?.variables?.option, BRIDGE_CONFIG.statusOptions.Backlog);
      } else {
        assert.equal(act.skipped, true, `expected skipped for ${scenario}`);
        assert.equal(statusMutation, undefined, `must not mutate status for ${scenario}`);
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
      comment: { body: 'レイアウト崩れを修正して', author_association: 'MEMBER' },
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

  const llmBounce1 = [
    { user: { type: 'Bot', login: BRIDGE_CONFIG.workerBotLogin }, body: '<!-- harness-v2:attempt:pr-opened --> PR opened' },
    {
      user: { type: 'Bot', login: BRIDGE_CONFIG.reviewBotLogin },
      body: `${LLM_REVIEW_CHANGES_REQUESTED_MARKER} Automated LLM Code Review requested changes on PR #1608: add test`,
    },
    { user: { type: 'Bot', login: BRIDGE_BOT_LOGIN }, body: BRIDGE_LLM_SENDBACK_MARKER },
  ];
  assert.equal(countFailedAttempts(llmBounce1), 1);
  const llmRetry = routeTask({
    issue: { title: 'Fix DPI', labels: [] },
    comments: llmBounce1,
    models: { fast: 'haiku', standard: 'haiku', escalated: 'sonnet' },
  });
  assert.equal(llmRetry.action, 'run');
  assert.equal(llmRetry.tier, 'escalated');
  assert.equal(llmRetry.model, 'sonnet');

  const llmBounce2 = [
    ...llmBounce1,
    { user: { type: 'Bot', login: BRIDGE_CONFIG.workerBotLogin }, body: '<!-- harness-v2:attempt:pr-opened --> PR updated' },
    {
      user: { type: 'Bot', login: BRIDGE_CONFIG.reviewBotLogin },
      body: `${LLM_REVIEW_CHANGES_REQUESTED_MARKER} Automated LLM Code Review requested changes on PR #1608: still broken`,
    },
    { user: { type: 'Bot', login: BRIDGE_BOT_LOGIN }, body: BRIDGE_LLM_SENDBACK_MARKER },
  ];
  assert.equal(countFailedAttempts(llmBounce2), 2);
  assert.equal(
    routeTask({
      issue: { title: 'Fix DPI', labels: [] },
      comments: llmBounce2,
      models: { fast: 'haiku', standard: 'haiku', escalated: 'sonnet' },
    }).action,
    'escalate-split',
  );

  const commentsAfterSendback = [
    { user: { type: 'Bot', login: BRIDGE_CONFIG.workerBotLogin }, body: '<!-- harness-v2:attempt:failed --> fail 1' },
    { user: { type: 'Bot', login: BRIDGE_CONFIG.workerBotLogin }, body: '<!-- harness-v2:attempt:failed --> fail 2' },
    { user: { type: 'User', login: 'pycabbage' }, author_association: 'OWNER', body: 'DPI 計算の式を修正してください', created_at: '2026-12-01T16:00:00Z' },
    { user: { type: 'Bot', login: BRIDGE_BOT_LOGIN }, body: BRIDGE_SENDBACK_MARKER },
  ];
  assert.equal(countFailedAttempts(commentsAfterSendback), 0);
  const routed = routeTask({
    issue: { title: 'Fix DPI', labels: [] },
    comments: commentsAfterSendback,
    models: { fast: 'haiku', standard: 'haiku', escalated: 'sonnet' },
  });
  assert.equal(routed.action, 'run');
  const feedback = extractReviewFeedback(commentsAfterSendback);
  assert.equal(feedback.length, 1);
  assert.equal(feedback[0].author, 'pycabbage');
  assert.match(feedback[0].excerpt, /DPI/);
});
