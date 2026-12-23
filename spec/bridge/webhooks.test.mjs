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
  it('verifies HMAC-SHA256 strictly, rejects invalid DISPATCH_MODE, and exposes only public routes (404 on /internal/*)', async () => {
    const secret = 'top-secret-webhook-key';
    const body = JSON.stringify({ ok: true });
    assert.equal(await verifyHmacSha256(secret, body, sign(secret, body)), true);
    assert.equal(await verifyHmacSha256(secret, `${body} `, sign(secret, body)), false);
    assert.equal(await verifyHmacSha256(undefined, body, sign(secret, body)), false);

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

    // Retired shadow-state /internal/* routes MUST return 404
    for (const p of ['/internal/seed', '/internal/report', '/internal/do/issues']) {
      const r = await app.fetch(new Request(`https://bridge${p}`, { method: 'POST', body: '{}' }), env);
      assert.equal(r.status, 404, `expected 404 for retired route ${p}`);
    }
  });

  it('normalizes webhooks cleanly and round-trips bridge dispatch comments through dispatch.mjs', () => {
    const opened = normalizeWebhook('issues', {
      action: 'opened',
      repository: REPO,
      issue: { number: 77, state: 'open' },
    });
    assert.equal(opened.kind, 'reconcile-issue');
    assert.equal(opened.trigger, 'issue.opened');

    const reset = normalizeWebhook('issue_comment', {
      action: 'created',
      repository: REPO,
      sender: { login: 'pycabbage' },
      issue: { number: 77, state: 'open' },
      comment: { body: '@oc-bridge reset' },
    });
    assert.equal(reset.kind, 'reconcile-issue');
    assert.equal(reset.trigger, 'operator.reset');

    const untrusted = normalizeWebhook('issue_comment', {
      action: 'created',
      repository: REPO,
      sender: { login: 'random-outsider' },
      issue: { number: 77, state: 'open' },
      comment: { body: '@oc-bridge reset' },
    });
    assert.equal(untrusted.kind, 'ignore');

    const rep = parseStructuredReport(
      {
        event: 'worker.failed',
        issue: 77,
        attempt: 1,
        stage: 'spec',
        signature: 'abcd1234abcd1234',
        idempotency_key: 'worker:77:1',
        run_id: 99,
      },
      77,
    );
    assert.equal(rep.event.type, 'worker.failed');
    assert.equal(rep.event.stage, 'spec');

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

  it('executes end-to-end issue.opened, issue.closed (+ live dependent unblock), L-111 zero /collaborators/, and read-only KILL_SWITCH_KV', async () => {
    const ksKv = createMemoryKv({ agent_kill_switch: 'off' });
    const env = {
      GITHUB_APP_ID: '123',
      GITHUB_APP_INSTALLATION_ID: '456',
      GITHUB_APP_PRIVATE_KEY: TEST_PEM,
      GITHUB_WEBHOOK_SECRET: 'wh-sec',
      KILL_SWITCH_KV: ksKv,
    };

    const requests = [];
    const postedComments = [];
    const statusUpdates = [];
    const prevFetch = globalThis.fetch;
    clearTokenCache();
    globalThis.fetch = async (url, init) => {
      const u = String(url);
      const method = init?.method ?? 'GET';
      const body = init?.body ? JSON.parse(String(init.body)) : null;
      requests.push({ method, u });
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
          const isClosed = num === 201;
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
                pullRequests: { nodes: [] },
              },
            },
          });
        }
        return Response.json({ data: {} });
      }
      if (method === 'POST' && u.includes('/comments')) {
        postedComments.push({ u, body: body.body });
        return Response.json({ id: 1 });
      }
      return Response.json({});
    };

    try {
      const closedBody = JSON.stringify({
        action: 'closed',
        repository: REPO,
        issue: { number: 201, state: 'closed', state_reason: 'completed' },
      });
      const resp = await app.fetch(
        new Request('https://bridge/webhook', {
          method: 'POST',
          headers: {
            'x-hub-signature-256': sign('wh-sec', closedBody),
            'x-github-event': 'issues',
          },
          body: closedBody,
        }),
        env,
      );
      assert.equal(resp.status, 200);
      const json = await resp.json();
      assert.equal(json.status, 'Done');
      assert.deepEqual(json.unblocked, [202]);

      // #201 moved to Done + pm replenish dispatched; dependent #202 immediately fired worker + moved to In progress!
      assert.equal(
        statusUpdates.some((s) => s.item === 'PVTI_201' && s.option === BRIDGE_CONFIG.statusOptions.Done),
        true,
      );
      assert.equal(
        statusUpdates.some((s) => s.item === 'PVTI_202' && s.option === BRIDGE_CONFIG.statusOptions['In progress']),
        true,
      );
      assert.equal(
        postedComments.some((c) => c.u.endsWith('/issues/201/comments') && c.body.includes('"mode":"replenish"')),
        true,
      );
      assert.equal(
        postedComments.some((c) => c.u.endsWith('/issues/202/comments') && c.body.includes('"target":"worker"')),
        true,
      );
      assert.equal(ksKv.writes.length, 0);
      assert.equal(ksKv.deletes.length, 0);

      // Kill switch ON: issue.opened parks at Ready with zero worker dispatches
      ksKv.store.set('agent_kill_switch', 'on');
      const openBody = JSON.stringify({
        action: 'opened',
        repository: REPO,
        issue: { number: 203, state: 'open' },
      });
      const openResp = await app.fetch(
        new Request('https://bridge/webhook', {
          method: 'POST',
          headers: {
            'x-hub-signature-256': sign('wh-sec', openBody),
            'x-github-event': 'issues',
          },
          body: openBody,
        }),
        env,
      );
      assert.equal(openResp.status, 200);
      const openJson = await openResp.json();
      assert.equal(openJson.status, 'Ready');
      assert.equal(
        postedComments.some((c) => c.u.endsWith('/issues/203/comments')),
        false,
      );
      assert.equal(ksKv.writes.length, 0);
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
                    comments: { nodes: [] },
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
          headers: {
            'x-hub-signature-256': sign('wh-sec', reviewBody),
            'x-github-event': 'pull_request_review',
          },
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
