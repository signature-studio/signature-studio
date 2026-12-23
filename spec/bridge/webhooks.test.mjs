import assert from 'node:assert/strict';
import { createHmac, generateKeyPairSync } from 'node:crypto';
import { describe, it } from 'node:test';
import { BOT_LOGINS, BRIDGE_CONFIG, resolveDispatchMode } from '../../pm-work/project-bridge/src/config.ts';
import { parseDispatch } from '../../tools/harness/dispatch.mjs';
import { clearTokenCache, formatDispatchComment } from '../../pm-work/project-bridge/src/github.ts';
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

    // Dependabot check_suite conclusion classification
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
    assert.equal(mkSuite('failure').mode, 'disarm');
    assert.equal(mkSuite('cancelled').mode, 'verify-failure');
    assert.equal(mkSuite('success').mode, 'recheck');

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

    const commentBody = formatDispatchComment({
      target: 'worker',
      issue: 77,
      attempt: 1,
      model_tier: 'primary',
      reason: 'opened',
      idempotency_key: 'worker:77:1',
    });
    const parsed = parseDispatch({
      action: 'created',
      issue: { number: 77 },
      comment: { user: { login: BOT_LOGINS.bridge, type: 'Bot' }, body: commentBody },
    });
    assert.equal(parsed.ok, true);
    assert.equal(parsed.outputs.target, 'worker');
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
