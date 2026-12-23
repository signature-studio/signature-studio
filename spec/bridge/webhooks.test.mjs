import assert from 'node:assert/strict';
import { createHmac, generateKeyPairSync } from 'node:crypto';
import { describe, it } from 'node:test';
import { BOT_LOGINS, BRIDGE_CONFIG, resolveDispatchMode } from '../../pm-work/project-bridge/src/config.ts';
import { parseDispatch } from '../../tools/harness/dispatch.mjs';
import { clearTokenCache, formatDispatchComment } from '../../pm-work/project-bridge/src/github.ts';
import { reconcileIssue } from '../../pm-work/project-bridge/src/policy.ts';
import { createMemoryKv, installCloudflareShim } from './_helpers.mjs';

const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const TEST_PEM = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();

installCloudflareShim();
const { normalizeWebhook, parseStructuredReport, verifyHmacSha256 } =
  await import('../../pm-work/project-bridge/src/webhooks.ts');
const { app } = await import('../../pm-work/project-bridge/src/index.ts');

const sign = (secret, body) => `sha256=${createHmac('sha256', secret).update(body).digest('hex')}`;
const SHA40 = 'a'.repeat(40);
const REPO = { full_name: BRIDGE_CONFIG.repoFull };

describe('webhooks.ts & stateless router.ts (ZERO DO, KILL_SWITCH_KV only)', () => {
  it('verifies HMAC-SHA256 strictly (rejects wrong secret, tampering, sha1, missing), rejects invalid DISPATCH_MODE, and returns 404 on retired /internal/*', async () => {
    const secret = 'top-secret-webhook-key';
    const body = JSON.stringify({ ok: true });
    const sig = sign(secret, body);
    assert.equal(await verifyHmacSha256(secret, body, sig), true);
    assert.equal(await verifyHmacSha256(secret, `${body} `, sig), false);
    assert.equal(await verifyHmacSha256('wrong-secret', body, sig), false);
    assert.equal(await verifyHmacSha256(secret, body, 'sha1=deadbeef'), false);
    assert.equal(await verifyHmacSha256(undefined, body, sig), false);

    assert.equal(resolveDispatchMode(undefined), 'comment-router');
    assert.throws(() => resolveDispatchMode('workflow-dispatch'), /Unsupported DISPATCH_MODE/);

    const ksKv = createMemoryKv({ agent_kill_switch: 'off' });
    const env = {
      GITHUB_APP_ID: '123',
      GITHUB_APP_INSTALLATION_ID: '456',
      GITHUB_APP_PRIVATE_KEY: TEST_PEM,
      GITHUB_WEBHOOK_SECRET: secret,
      KILL_SWITCH_KV: ksKv,
    };

    const health = await app.fetch(new Request('https://bridge/health'), env);
    assert.equal(health.status, 200);
    const hJson = await health.json();
    assert.equal(hJson.ok, true);
    assert.equal(hJson.stateless, true);
    assert.equal('do' in hJson, false);

    const ks = await app.fetch(new Request('https://bridge/kill-switch'), env);
    assert.equal(ks.status, 200);
    assert.deepEqual(await ks.json(), { enabled: false });

    for (const p of ['/internal/seed', '/internal/report', '/internal/do/issues']) {
      const r = await app.fetch(new Request(`https://bridge${p}`, { method: 'POST', body: '{}' }), env);
      assert.equal(r.status, 404, `expected 404 for retired route ${p}`);
    }
  });

  it('enforces report anti-forgery (cross-issue mismatch, nested TransitionEvent, legacy summary-only), Dependabot check_suite routing, and dispatch.mjs round-trip', () => {
    // (a) Cross-issue mismatch rejected
    assert.equal(
      parseStructuredReport({ event: 'worker.failed', issue: 999, stage: 'agent', signature: 'abcd1234abcd1234' }, 77),
      null,
    );
    // (b) Nested raw TransitionEvent pass-through rejected
    assert.equal(
      parseStructuredReport({ issue: 77, event: { type: 'operator.reset', senderTrusted: true } }, 77),
      null,
    );
    // (c) Legacy summary-only format (missing signature) rejected
    assert.equal(
      parseStructuredReport({ event: 'worker.failed', issue: 77, stage: 'agent', summary: 'old format' }, 77),
      null,
    );
    // Valid canonical report accepted (and never exposes caller-supplied killSwitch/trust fields)
    const rep = parseStructuredReport(
      {
        event: 'worker.failed',
        issue: 77,
        attempt: 1,
        stage: 'spec',
        signature: 'abcd1234abcd1234',
        idempotency_key: 'worker:77:1',
        run_id: 99,
        killSwitch: false,
      },
      77,
    );
    assert.equal(rep.event.type, 'worker.failed');
    assert.equal(rep.event.stage, 'spec');
    assert.equal('killSwitch' in rep.event, false);

    // Full table-driven Dependabot check_suite classification
    const mkSuite = (conclusion) =>
      normalizeWebhook('check_suite', {
        action: 'completed',
        repository: REPO,
        check_suite: {
          head_sha: SHA40,
          conclusion,
          head_branch: 'dependabot/npm_and_yarn/app/hono-4.13.25',
          pull_requests: [{ number: 88, head: { ref: 'dependabot/npm_and_yarn/app/hono-4.13.25' } }],
        },
      });
    for (const fatal of ['failure', 'timed_out', 'action_required', 'startup_failure']) {
      assert.equal(mkSuite(fatal).mode, 'disarm', `expected fatal disarm for ${fatal}`);
    }
    for (const verify of ['cancelled', 'stale']) {
      assert.equal(mkSuite(verify).mode, 'verify-failure', `expected verify-failure for ${verify}`);
    }
    for (const ok of ['success', 'neutral']) {
      assert.equal(mkSuite(ok).mode, 'recheck', `expected recheck for ${ok}`);
    }

    // Trust-boundary negatives: untrusted drain/codeql/restack, closed typed, non-main Dependabot, stacked agent PRs, oc-pm review gate
    assert.equal(
      normalizeWebhook('issue_comment', {
        action: 'created',
        repository: REPO,
        sender: { login: 'outsider', type: 'User' },
        issue: { number: 808, state: 'open' },
        comment: { body: '<!-- harness-v3:client-error-drain -->' },
      }).kind,
      'ignore',
    );
    assert.equal(
      normalizeWebhook('issue_comment', {
        action: 'created',
        repository: REPO,
        sender: { login: 'outsider', type: 'User' },
        issue: { number: 77, state: 'open' },
        comment: { body: `<!-- harness-v3:codeql-blocked pr=#99 sha=${SHA40} -->` },
      }).kind,
      'ignore',
    );
    assert.equal(
      normalizeWebhook('issue_comment', {
        action: 'created',
        repository: REPO,
        sender: { login: 'outsider', type: 'User' },
        issue: { number: 77, state: 'open' },
        comment: { body: '<!-- harness-v3:restack-conflict pr=#99 -->' },
      }).kind,
      'ignore',
    );
    assert.equal(
      normalizeWebhook('issues', {
        action: 'typed',
        repository: REPO,
        issue: { number: 77, state: 'closed' },
      }).reason,
      'issue-not-open',
    );
    assert.equal(
      normalizeWebhook('issues', {
        action: 'reopened',
        repository: REPO,
        issue: { number: 77, state: 'open' },
      }).trigger,
      'issue.reopened',
    );
    assert.equal(
      normalizeWebhook('pull_request', {
        action: 'opened',
        repository: REPO,
        pull_request: {
          number: 90,
          draft: false,
          user: { login: BOT_LOGINS.dependabot },
          head: { ref: 'dependabot/npm_and_yarn/app/hono-4.13.25', sha: SHA40, repo: REPO },
          base: { ref: 'develop', repo: REPO },
        },
      }).reason,
      'dependabot-non-main-base',
    );
    // Stacked agent PR targeting agent/issue-50 is accepted; non-agent base is rejected
    assert.equal(
      normalizeWebhook('pull_request', {
        action: 'opened',
        repository: REPO,
        pull_request: {
          number: 91,
          draft: false,
          user: { login: BOT_LOGINS.worker },
          head: { ref: 'agent/issue-77', sha: SHA40, repo: REPO },
          base: { ref: 'agent/issue-50', repo: REPO },
        },
      }).trigger,
      'pr.opened',
    );
    assert.equal(
      normalizeWebhook('pull_request', {
        action: 'opened',
        repository: REPO,
        pull_request: {
          number: 92,
          draft: false,
          user: { login: BOT_LOGINS.worker },
          head: { ref: 'agent/issue-77', sha: SHA40, repo: REPO },
          base: { ref: 'feature/random', repo: REPO },
        },
      }).reason,
      'non-agent-pr',
    );
    // pull_request_review CHANGES_REQUESTED oc-pm gate
    assert.equal(
      normalizeWebhook('pull_request_review', {
        action: 'submitted',
        repository: REPO,
        review: { id: 5, user: { login: BOT_LOGINS.review }, state: 'changes_requested', commit_id: SHA40 },
        pull_request: { number: 91, head: { ref: 'agent/issue-77', sha: SHA40 } },
      }).trigger,
      'review.changes_requested',
    );
    assert.equal(
      normalizeWebhook('pull_request_review', {
        action: 'submitted',
        repository: REPO,
        review: { id: 6, user: { login: 'random-user' }, state: 'changes_requested', commit_id: SHA40 },
        pull_request: { number: 91, head: { ref: 'agent/issue-77', sha: SHA40 } },
      }).kind,
      'ignore',
    );

    // Trusted operator reset vs untrusted user
    assert.equal(
      normalizeWebhook('issue_comment', {
        action: 'created',
        repository: REPO,
        sender: { login: 'pycabbage' },
        issue: { number: 77, state: 'open' },
        comment: { body: '@oc-bridge reset' },
      }).trigger,
      'operator.reset',
    );
    assert.equal(
      normalizeWebhook('issue_comment', {
        action: 'created',
        repository: REPO,
        sender: { login: 'random-outsider' },
        issue: { number: 77, state: 'open' },
        comment: { body: '@oc-bridge reset' },
      }).kind,
      'ignore',
    );

    // run_id-scoped pm.done dedup key & stale-attempt / infra-loop / per-SHA codeql-blocked regressions
    const pmDone1 = parseStructuredReport(
      { event: 'pm.done', issue: 77, prereqs: [], idempotency_key: 'pm:decompose:77:3:1', run_id: 501 },
      77,
    );
    const pmDone2 = parseStructuredReport(
      { event: 'pm.done', issue: 77, prereqs: [], idempotency_key: 'pm:decompose:77:3:1', run_id: 502 },
      77,
    );
    assert.notEqual(pmDone1.idempotencyKey, pmDone2.idempotencyKey);

    const T0 = 1_765_000_000_000;
    const mkWorkerDisp = (attempt, ts) => ({
      authorLogin: BOT_LOGINS.bridge,
      body: `<!-- harness-v3:dispatch ${JSON.stringify({ target: 'worker', issue: 77, attempt, model_tier: 'primary', idempotency_key: `worker:77:${attempt}` })} -->`,
      createdAtMs: ts,
    });
    const mkWorkerRep = (payload, ts) => ({
      authorLogin: BOT_LOGINS.worker,
      body: `<!-- harness-v3:report ${JSON.stringify(payload)} -->`,
      createdAtMs: ts,
    });
    // Late attempt-1 worker.pr_opened ignored during attempt 2; attempt-2 worker.failed launches attempt 3
    const attempt2Active = reconcileIssue(
      {
        issueNumber: 77,
        nodeId: 'I_77',
        state: 'OPEN',
        stateReason: null,
        isTask: true,
        authorTrusted: true,
        hasNeedsOwnerLabel: false,
        openBlockedBy: [],
        projectItemId: 'PVTI_77',
        projectStatus: 'In progress',
        comments: [
          mkWorkerDisp(1, T0 - 200 * 60_000),
          mkWorkerDisp(2, T0 - 5 * 60_000),
          mkWorkerRep(
            { event: 'worker.pr_opened', issue: 77, attempt: 1, pr: 91, idempotency_key: 'worker:77:1' },
            T0 - 10_000,
          ),
        ],
        openPr: null,
      },
      { trigger: 'worker.pr_opened', killSwitch: false, nowMs: T0 },
    );
    assert.equal(attempt2Active.reason, 'active-run-in-flight');
    const attempt2Failed = reconcileIssue(
      {
        issueNumber: 77,
        nodeId: 'I_77',
        state: 'OPEN',
        stateReason: null,
        isTask: true,
        authorTrusted: true,
        hasNeedsOwnerLabel: false,
        openBlockedBy: [],
        projectItemId: 'PVTI_77',
        projectStatus: 'In progress',
        comments: [
          mkWorkerDisp(1, T0 - 200 * 60_000),
          mkWorkerDisp(2, T0 - 5 * 60_000),
          mkWorkerRep(
            { event: 'worker.pr_opened', issue: 77, attempt: 1, pr: 91, idempotency_key: 'worker:77:1' },
            T0 - 20_000,
          ),
          mkWorkerRep(
            {
              event: 'worker.failed',
              issue: 77,
              attempt: 2,
              stage: 'judge',
              signature: 'aaaa1111bbbb2222',
              idempotency_key: 'worker:77:2',
            },
            T0 - 10_000,
          ),
        ],
        openPr: null,
      },
      { trigger: 'worker.failed', killSwitch: false, nowMs: T0 },
    );
    assert.equal(
      attempt2Failed.effects.some((e) => e.kind === 'dispatch-worker' && e.attempt === 3),
      true,
    );

    // 8 identical infra failures halt with infra_loop; per-SHA codeql-blocked dispatches once per SHA
    const infra8 = reconcileIssue(
      {
        issueNumber: 77,
        nodeId: 'I_77',
        state: 'OPEN',
        stateReason: null,
        isTask: true,
        authorTrusted: true,
        hasNeedsOwnerLabel: false,
        openBlockedBy: [],
        projectItemId: 'PVTI_77',
        projectStatus: 'In progress',
        comments: Array.from({ length: 8 }, (_, i) => [
          mkWorkerDisp(i + 1, T0 - (20 - i) * 60_000),
          mkWorkerRep(
            {
              event: 'worker.failed',
              issue: 77,
              attempt: i + 1,
              stage: 'infra',
              signature: 'ffff0000eeee1111',
              idempotency_key: `worker:77:${i + 1}`,
            },
            T0 - (20 - i) * 60_000 + 5_000,
          ),
        ]).flat(),
        openPr: null,
      },
      { trigger: 'worker.failed', killSwitch: false, nowMs: T0 },
    );
    assert.equal(infra8.haltedReason, 'infra_loop');

    const codeqlPr = {
      prNumber: 91,
      headRef: 'agent/issue-77',
      headSha: SHA40,
      baseRef: 'main',
      isDraft: false,
      mergeable: 'MERGEABLE',
      autoMergeEnabled: false,
      inMergeQueue: false,
      updatedAtMs: T0 - 60_000,
      reviews: [],
      checkRuns: [],
      comments: [],
    };
    const cqFirst = reconcileIssue(
      {
        issueNumber: 77,
        nodeId: 'I_77',
        state: 'OPEN',
        stateReason: null,
        isTask: true,
        authorTrusted: true,
        hasNeedsOwnerLabel: false,
        openBlockedBy: [],
        projectItemId: 'PVTI_77',
        projectStatus: 'In review',
        comments: [
          {
            authorLogin: BOT_LOGINS.worker,
            body: `<!-- harness-v3:codeql-blocked pr=#91 sha=${SHA40} -->`,
            createdAtMs: T0 - 5_000,
          },
        ],
        openPr: codeqlPr,
      },
      { trigger: 'codeql.blocked', killSwitch: false, nowMs: T0 },
    );
    assert.equal(
      cqFirst.effects.some((e) => e.kind === 'dispatch-worker' && e.reason === `codeql-blocked:${SHA40.slice(0, 12)}`),
      true,
    );
    const cqDup = reconcileIssue(
      {
        issueNumber: 77,
        nodeId: 'I_77',
        state: 'OPEN',
        stateReason: null,
        isTask: true,
        authorTrusted: true,
        hasNeedsOwnerLabel: false,
        openBlockedBy: [],
        projectItemId: 'PVTI_77',
        projectStatus: 'In review',
        comments: [
          {
            authorLogin: BOT_LOGINS.worker,
            body: `<!-- harness-v3:codeql-blocked pr=#91 sha=${SHA40} -->`,
            createdAtMs: T0 - 20_000,
          },
          {
            authorLogin: BOT_LOGINS.bridge,
            body: `<!-- harness-v3:dispatch ${JSON.stringify({ target: 'worker', issue: 77, attempt: 1, model_tier: 'primary', reason: `codeql-blocked:${SHA40.slice(0, 12)}`, idempotency_key: 'worker:77:1' })} -->`,
            createdAtMs: T0 - 15_000,
          },
          mkWorkerRep(
            {
              event: 'worker.pr_opened',
              issue: 77,
              attempt: 1,
              pr: 91,
              head_sha: SHA40,
              idempotency_key: 'worker:77:1',
            },
            T0 - 10_000,
          ),
        ],
        openPr: codeqlPr,
      },
      { trigger: 'codeql.blocked', killSwitch: false, nowMs: T0 },
    );
    assert.equal(
      cqDup.effects.some((e) => e.kind === 'dispatch-worker'),
      false,
      'per-SHA codeql-blocked must not re-dispatch on the same SHA',
    );

    // Full dispatch.mjs contract round-trip across ALL 4 bridge dispatch targets
    const roundTrips = [
      {
        payload: {
          target: 'worker',
          issue: 77,
          attempt: 1,
          model_tier: 'primary',
          reason: 'opened',
          idempotency_key: 'worker:77:1',
        },
        issueObj: { number: 77 },
      },
      {
        payload: { target: 'pm', issue: 808, mode: 'client-error', idempotency_key: 'pm:client-error:808' },
        issueObj: { number: 808 },
      },
      {
        payload: {
          target: 'dependabot-ci',
          pr: 88,
          head_sha: SHA40,
          reason: 'dependabot-run',
          idempotency_key: `dependabot:ci:88:${SHA40}`,
        },
        issueObj: { number: 88, pull_request: {} },
      },
      {
        payload: {
          target: 'review-recheck',
          pr: 91,
          head_sha: SHA40,
          mode: 'auto-merge',
          reason: 'approved',
          idempotency_key: `review:recheck:91:${SHA40}`,
        },
        issueObj: { number: 91, pull_request: {} },
      },
    ];
    for (const rt of roundTrips) {
      const commentBody = formatDispatchComment(rt.payload);
      const parsed = parseDispatch({
        action: 'created',
        issue: rt.issueObj,
        comment: { user: { login: BOT_LOGINS.bridge, type: 'Bot' }, body: commentBody },
      });
      assert.equal(parsed.ok, true, `dispatch round-trip failed for ${rt.payload.target}`);
      assert.equal(parsed.outputs.target, rt.payload.target);
    }
  });

  it('executes end-to-end issue.closed (+ dependent unblock), orphan PR close, client-error-drain redrive, L-111 zero /collaborators/, and server-side kill-switch override', async () => {
    const ksKv = createMemoryKv({ agent_kill_switch: 'off' });
    const env = {
      GITHUB_APP_ID: '123',
      GITHUB_APP_INSTALLATION_ID: '456',
      GITHUB_APP_PRIVATE_KEY: TEST_PEM,
      GITHUB_WEBHOOK_SECRET: 'wh-sec',
      KILL_SWITCH_KV: ksKv,
    };

    const postedComments = [];
    const statusUpdates = [];
    const closedPrs = [];
    const prevFetch = globalThis.fetch;
    clearTokenCache();
    globalThis.fetch = async (url, init) => {
      const u = String(url);
      const method = init?.method ?? 'GET';
      const body = init?.body ? JSON.parse(String(init.body)) : null;
      assert.equal(u.includes('/collaborators/'), false, 'L-111: zero /collaborators/ fetches allowed');

      if (u.includes('/access_tokens')) {
        return Response.json({ token: 'ghs_wh', expires_at: new Date(Date.now() + 3600_000).toISOString() });
      }
      if (u.includes('/graphql')) {
        const q = String(body?.query ?? '');
        if (q.includes('blocking(first: 50')) {
          return Response.json({
            data: {
              repository: {
                issue: {
                  blocking: {
                    pageInfo: { hasNextPage: false, endCursor: null },
                    nodes: [
                      {
                        number: 202,
                        state: 'OPEN',
                        issueType: { name: 'Task' },
                        author: { __typename: 'User', login: 'pycabbage' },
                      },
                    ],
                  },
                },
              },
            },
          });
        }
        if (q.includes('updateProjectV2ItemFieldValue')) {
          statusUpdates.push({ item: body.variables.item, option: body.variables.option });
          return Response.json({
            data: { updateProjectV2ItemFieldValue: { projectV2Item: { id: body.variables.item } } },
          });
        }
        if (q.includes('mergeQueueEntry') && !q.includes('issue(number:')) {
          return Response.json({ data: { repository: { pullRequests: { nodes: [] } } } });
        }
        if (q.includes('issue(number: $num)')) {
          const num = body.variables.num;
          const isClosed = num === 201 || num === 204;
          return Response.json({
            data: {
              repository: {
                issue: {
                  id: `I_${num}`,
                  number: num,
                  state: isClosed ? 'CLOSED' : 'OPEN',
                  stateReason: isClosed ? 'COMPLETED' : null,
                  body: 'Task body',
                  author: { __typename: 'User', login: 'pycabbage' },
                  issueType: { name: 'Task' },
                  labels: { pageInfo: { hasNextPage: false }, nodes: [] },
                  blockedBy: {
                    pageInfo: { hasNextPage: false },
                    nodes: num === 202 ? [{ number: 201, state: 'CLOSED' }] : [],
                  },
                  projectItems: {
                    nodes: [
                      {
                        id: `PVTI_${num}`,
                        project: { id: BRIDGE_CONFIG.projectId },
                        fieldValueByName: { name: isClosed ? 'In review' : 'Backlog' },
                      },
                    ],
                  },
                  comments: { totalCount: 0, nodes: [] },
                },
                pullRequests: {
                  nodes:
                    num === 204
                      ? [
                          {
                            number: 904,
                            isDraft: false,
                            headRefName: 'agent/issue-204',
                            headRefOid: SHA40,
                            baseRefName: 'main',
                            mergeable: 'MERGEABLE',
                            updatedAt: new Date().toISOString(),
                            changedFiles: 1,
                            isCrossRepository: false,
                            headRepository: { nameWithOwner: BRIDGE_CONFIG.repoFull },
                            author: { __typename: 'Bot', login: 'oc-worker-for-signature-studio' },
                            autoMergeRequest: null,
                            mergeQueueEntry: null,
                            reviews: { pageInfo: { hasPreviousPage: false }, nodes: [] },
                            comments: { totalCount: 0, nodes: [] },
                            commits: { nodes: [] },
                          },
                        ]
                      : [],
                },
              },
            },
          });
        }
        return Response.json({ data: {} });
      }
      if (method === 'GET' && u.endsWith('/issues/204')) {
        return Response.json({ number: 204, state: 'closed' });
      }
      if (method === 'GET' && u.endsWith('/issues/808')) {
        return Response.json({
          number: 808,
          state: 'open',
          user: { login: BOT_LOGINS.bridge },
          body: `${BRIDGE_CONFIG.clientErrorTriageMarker}\nErr`,
          labels: [],
        });
      }
      if (method === 'GET' && u.includes('/comments')) {
        return Response.json([]);
      }
      if (method === 'PATCH' && /\/pulls\/\d+$/.test(u)) {
        closedPrs.push(Number(u.split('/').pop()));
        return Response.json({ state: 'closed' });
      }
      if (method === 'POST' && u.includes('/comments')) {
        postedComments.push({ u, body: body.body });
        return Response.json({ id: 1 });
      }
      return Response.json({});
    };

    try {
      // 1. issue.closed -> Done + pm replenish + immediate unblock of dependent #202
      const closedBody = JSON.stringify({
        action: 'closed',
        repository: REPO,
        issue: { number: 201, state: 'closed', state_reason: 'completed' },
      });
      const resp = await app.fetch(
        new Request('https://bridge/webhook', {
          method: 'POST',
          headers: { 'x-hub-signature-256': sign('wh-sec', closedBody), 'x-github-event': 'issues' },
          body: closedBody,
        }),
        env,
      );
      assert.equal(resp.status, 200);
      assert.deepEqual((await resp.json()).unblocked, [202]);
      assert.equal(
        statusUpdates.some((s) => s.item === 'PVTI_202' && s.option === BRIDGE_CONFIG.statusOptions['In progress']),
        true,
      );

      // 2. Orphan PR opened on already-closed issue #204 -> closes PR #904 with marker comment
      const orphanBody = JSON.stringify({
        action: 'opened',
        repository: REPO,
        pull_request: {
          number: 904,
          draft: false,
          user: { login: BOT_LOGINS.worker },
          head: { ref: 'agent/issue-204', sha: SHA40, repo: REPO },
          base: { ref: 'main', repo: REPO },
        },
      });
      const orpResp = await app.fetch(
        new Request('https://bridge/webhook', {
          method: 'POST',
          headers: { 'x-hub-signature-256': sign('wh-sec', orphanBody), 'x-github-event': 'pull_request' },
          body: orphanBody,
        }),
        env,
      );
      assert.equal(orpResp.status, 200);
      assert.deepEqual(closedPrs, [904]);

      // 3. client-error-drain redrive dispatches when kill-switch off, defers when kill-switch on
      const drainBody = JSON.stringify({
        action: 'created',
        repository: REPO,
        sender: { login: BOT_LOGINS.worker, type: 'Bot' },
        issue: { number: 808, state: 'open' },
        comment: { body: '<!-- harness-v3:client-error-drain -->' },
      });
      const drResp = await app.fetch(
        new Request('https://bridge/webhook', {
          method: 'POST',
          headers: { 'x-hub-signature-256': sign('wh-sec', drainBody), 'x-github-event': 'issue_comment' },
          body: drainBody,
        }),
        env,
      );
      assert.equal(drResp.status, 200);
      assert.equal((await drResp.json()).action, 'dispatched');

      // 4. Server-side kill-switch overrides any webhook payload (zero dispatches)
      ksKv.store.set('agent_kill_switch', 'on');
      const drPaused = await app.fetch(
        new Request('https://bridge/webhook', {
          method: 'POST',
          headers: { 'x-hub-signature-256': sign('wh-sec', drainBody), 'x-github-event': 'issue_comment' },
          body: drainBody,
        }),
        env,
      );
      assert.equal((await drPaused.json()).deferred, 'cron-on-resume');

      const openBody = JSON.stringify({
        action: 'opened',
        repository: REPO,
        issue: { number: 203, state: 'open', killSwitch: false },
      });
      const openResp = await app.fetch(
        new Request('https://bridge/webhook', {
          method: 'POST',
          headers: { 'x-hub-signature-256': sign('wh-sec', openBody), 'x-github-event': 'issues' },
          body: openBody,
        }),
        env,
      );
      assert.equal((await openResp.json()).status, 'Ready');
      assert.equal(
        postedComments.some((c) => c.u.endsWith('/issues/203/comments')),
        false,
      );
      assert.equal(ksKv.writes.length, 0);
      assert.equal(ksKv.deletes.length, 0);
    } finally {
      globalThis.fetch = prevFetch;
      clearTokenCache();
    }
  });

  it('handles pull_request_review approved + check_suite green -> dispatches auto-merge recheck', async () => {
    const ksKv = createMemoryKv({ agent_kill_switch: 'off' });
    const env = {
      GITHUB_APP_ID: '123',
      GITHUB_APP_INSTALLATION_ID: '456',
      GITHUB_APP_PRIVATE_KEY: TEST_PEM,
      GITHUB_WEBHOOK_SECRET: 'wh-sec',
      KILL_SWITCH_KV: ksKv,
    };

    const posted = [];
    const prevFetch = globalThis.fetch;
    clearTokenCache();
    globalThis.fetch = async (url, init) => {
      const u = String(url);
      const method = init?.method ?? 'GET';
      if (u.includes('/access_tokens')) {
        return Response.json({ token: 'ghs_rev', expires_at: new Date(Date.now() + 3600_000).toISOString() });
      }
      if (u.includes('/graphql')) {
        return Response.json({
          data: {
            repository: {
              issue: {
                id: 'I_300',
                number: 300,
                state: 'OPEN',
                stateReason: null,
                body: 'Task',
                author: { __typename: 'User', login: 'pycabbage' },
                issueType: { name: 'Task' },
                labels: { pageInfo: { hasNextPage: false }, nodes: [] },
                blockedBy: { pageInfo: { hasNextPage: false }, nodes: [] },
                projectItems: {
                  nodes: [
                    {
                      id: 'PVTI_300',
                      project: { id: BRIDGE_CONFIG.projectId },
                      fieldValueByName: { name: 'In review' },
                    },
                  ],
                },
                comments: { totalCount: 0, nodes: [] },
              },
              pullRequests: {
                nodes: [
                  {
                    number: 700,
                    isDraft: false,
                    headRefName: 'agent/issue-300',
                    headRefOid: SHA40,
                    baseRefName: 'main',
                    mergeable: 'MERGEABLE',
                    updatedAt: new Date().toISOString(),
                    changedFiles: 2,
                    isCrossRepository: false,
                    headRepository: { nameWithOwner: BRIDGE_CONFIG.repoFull },
                    author: { __typename: 'Bot', login: 'oc-worker-for-signature-studio' },
                    autoMergeRequest: null,
                    mergeQueueEntry: null,
                    reviews: {
                      pageInfo: { hasPreviousPage: false },
                      nodes: [
                        {
                          author: { __typename: 'Bot', login: 'oc-pm-for-signature-studio' },
                          state: 'APPROVED',
                          commit: { oid: SHA40 },
                          submittedAt: new Date().toISOString(),
                        },
                      ],
                    },
                    comments: { totalCount: 0, nodes: [] },
                    commits: { nodes: [] },
                  },
                ],
              },
            },
          },
        });
      }
      if (method === 'GET' && u.includes(`/commits/${SHA40}/check-runs`)) {
        return Response.json({
          total_count: 1,
          check_runs: [
            { id: 1, name: BRIDGE_CONFIG.requiredTier0CheckName, status: 'completed', conclusion: 'success' },
          ],
        });
      }
      if (method === 'POST' && u.includes('/comments')) {
        posted.push({ u, body: JSON.parse(String(init.body)).body });
        return Response.json({ id: 1 });
      }
      return Response.json({});
    };

    try {
      const reviewBody = JSON.stringify({
        action: 'submitted',
        repository: REPO,
        review: { id: 1, user: { login: BOT_LOGINS.review }, state: 'approved', commit_id: SHA40 },
        pull_request: { number: 700, head: { ref: 'agent/issue-300', sha: SHA40 } },
      });
      const resp = await app.fetch(
        new Request('https://bridge/webhook', {
          method: 'POST',
          headers: { 'x-hub-signature-256': sign('wh-sec', reviewBody), 'x-github-event': 'pull_request_review' },
          body: reviewBody,
        }),
        env,
      );
      assert.equal(resp.status, 200);
      assert.equal(
        posted.some((p) => p.u.endsWith('/issues/700/comments') && p.body.includes('"mode":"auto-merge"')),
        true,
      );
    } finally {
      globalThis.fetch = prevFetch;
      clearTokenCache();
    }
  });
});
