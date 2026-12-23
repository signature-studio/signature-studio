import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { BOT_LOGINS, BRIDGE_CONFIG } from '../../pm-work/project-bridge/src/config.ts';
import {
  executeEffects,
  fetchAllIssueComments,
  fetchBlockingDependentNumbers,
  fetchCommitCheckRuns,
  fetchLiveIssueSnapshot,
  fetchOpenBlockedBy,
  fetchQueuedAgentPr,
  hasCodeQlCheckAnnotations,
  hasOcPmApproval,
  inspectCommitChecks,
  parseQueuedAgentPrResponse,
} from '../../pm-work/project-bridge/src/github.ts';

const SHA = 'a'.repeat(40);

const withMockFetch = async (handler, fn) => {
  const prev = globalThis.fetch;
  globalThis.fetch = handler;
  try {
    return await fn();
  } finally {
    globalThis.fetch = prev;
  }
};

describe('github.ts (fail-closed live GraphQL snapshots, pagination & check-run gating)', () => {
  it('fetchOpenBlockedBy paginates >50 blockers, treats non-CLOSED as blocking, and fails closed on errors', async () => {
    let gqlPages = 0;
    await withMockFetch(
      async (_url, init) => {
        const body = JSON.parse(String(init.body));
        gqlPages++;
        if (body.variables.cursor === null) {
          return Response.json({
            data: {
              repository: {
                issue: {
                  blockedBy: {
                    pageInfo: { hasNextPage: true, endCursor: 'cursor-2' },
                    nodes: [
                      { number: 10, state: 'OPEN' },
                      { number: 11, state: 'CLOSED' },
                      { number: 12, state: 'UNKNOWN_FUTURE_STATE' },
                    ],
                  },
                },
              },
            },
          });
        }
        return Response.json({
          data: {
            repository: {
              issue: {
                blockedBy: {
                  pageInfo: { hasNextPage: false, endCursor: null },
                  nodes: [{ number: 55, state: 'OPEN' }],
                },
              },
            },
          },
        });
      },
      async () => {
        const blockers = await fetchOpenBlockedBy('tok', 100);
        assert.equal(gqlPages, 2);
        assert.deepEqual(blockers, [10, 12, 55]);
      },
    );

    await withMockFetch(
      async () => Response.json({ errors: [{ message: 'API rate limit exceeded' }] }),
      async () => {
        await assert.rejects(() => fetchOpenBlockedBy('tok', 100), /GraphQL error/);
      },
    );
    await withMockFetch(
      async () =>
        Response.json({
          data: {
            repository: { issue: { blockedBy: { pageInfo: { hasNextPage: false }, nodes: [null] } } },
          },
        }),
      async () => {
        await assert.rejects(() => fetchOpenBlockedBy('tok', 100), /unreadable node/);
      },
    );
  });

  it('inspectCommitChecks enforces pending, Tier-0, non-blocking exclusion, CodeQL annotations, and truncation fail-closed', () => {
    const tier0Ok = { id: 10, name: BRIDGE_CONFIG.requiredTier0CheckName, status: 'completed', conclusion: 'success' };
    const e2ePending = { id: 11, name: 'Tier-1 E2E (smoke-dpr1)', status: 'in_progress', conclusion: null };
    const e2eOk = { id: 12, name: 'Tier-1 E2E (smoke-dpr1)', status: 'completed', conclusion: 'success' };
    const previewFail = { id: 13, name: 'Deploy PR Worker Preview', status: 'completed', conclusion: 'failure' };
    const matrixPlaceholder = {
      id: 20,
      name: 'Tier-1 E2E (${{ matrix.shard }})',
      status: 'completed',
      conclusion: 'cancelled',
    };

    assert.equal(inspectCommitChecks([tier0Ok, e2ePending]).state, 'pending');
    assert.equal(inspectCommitChecks([tier0Ok, e2eOk], { truncated: true }).state, 'pending');
    assert.equal(inspectCommitChecks([e2eOk]).state, 'pending');
    assert.equal(inspectCommitChecks([tier0Ok, e2eOk, previewFail, matrixPlaceholder]).state, 'ready');
    assert.deepEqual(
      inspectCommitChecks([
        tier0Ok,
        { id: 5, name: 'Tier-1 E2E (smoke-dpr1)', status: 'completed', conclusion: 'failure' },
      ]),
      { state: 'failing', failedCheckName: 'Tier-1 E2E (smoke-dpr1)' },
    );

    assert.equal(
      hasCodeQlCheckAnnotations([
        {
          name: 'CodeQL',
          status: 'completed',
          conclusion: 'success',
          app: { slug: 'github-advanced-security' },
          output: { annotations_count: 2 },
        },
      ]),
      true,
    );
    assert.equal(
      hasOcPmApproval(
        [
          { id: 1, user: { login: BOT_LOGINS.review }, state: 'CHANGES_REQUESTED', commit_id: SHA },
          { id: 2, user: { login: BOT_LOGINS.review }, state: 'APPROVED', commit_id: SHA },
        ],
        SHA,
      ),
      true,
    );
    assert.equal(
      hasOcPmApproval([{ id: 2, user: { login: BOT_LOGINS.review }, state: 'APPROVED', commit_id: SHA }], SHA, true),
      false,
    );
  });

  it('fetchBlockingDependentNumbers returns open trusted Tasks blocking on closed issue', async () => {
    await withMockFetch(
      async () =>
        Response.json({
          data: {
            repository: {
              issue: {
                blocking: {
                  pageInfo: { hasNextPage: false, endCursor: null },
                  nodes: [
                    {
                      number: 301,
                      state: 'OPEN',
                      issueType: { name: 'Task' },
                      author: { __typename: 'Bot', login: 'oc-worker-for-signature-studio' },
                    },
                    {
                      number: 302,
                      state: 'CLOSED',
                      issueType: { name: 'Task' },
                      author: { __typename: 'User', login: 'pycabbage' },
                    },
                    {
                      number: 303,
                      state: 'OPEN',
                      issueType: { name: 'Task' },
                      author: { __typename: 'User', login: 'untrusted' },
                    },
                  ],
                },
              },
            },
          },
        }),
      async () => {
        const deps = await fetchBlockingDependentNumbers('tok', 100);
        assert.deepEqual(deps, [301]);
      },
    );
  });

  it('fetchLiveIssueSnapshot hydrates issue + native/body open blockers + Project #3 itemId + open agent PR', async () => {
    await withMockFetch(
      async (_url, init) => {
        const q = JSON.parse(String(init.body)).query;
        if (q.includes('i0: issue(number: 88)')) {
          return Response.json({
            data: { repository: { i0: { number: 88, state: 'OPEN' } } },
          });
        }
        return Response.json({
          data: {
            repository: {
              issue: {
                id: 'I_50',
                number: 50,
                state: 'OPEN',
                stateReason: null,
                body: 'Blocked by #88',
                author: { __typename: 'User', login: 'pycabbage' },
                issueType: { name: 'Task' },
                labels: { pageInfo: { hasNextPage: false }, nodes: [] },
                blockedBy: { pageInfo: { hasNextPage: false }, nodes: [{ number: 77, state: 'CLOSED' }] },
                projectItems: {
                  nodes: [
                    { id: 'PVTI_50', project: { id: BRIDGE_CONFIG.projectId }, fieldValueByName: { name: 'Ready' } },
                  ],
                },
                comments: { totalCount: 0, nodes: [] },
              },
              pullRequests: { nodes: [] },
            },
          },
        });
      },
      async () => {
        const snap = await fetchLiveIssueSnapshot('tok', 50);
        assert.equal(snap.issueNumber, 50);
        assert.equal(snap.projectItemId, 'PVTI_50');
        assert.equal(snap.projectStatus, 'Ready');
        assert.deepEqual(snap.openBlockedBy, [88]);
      },
    );
  });

  it('executeEffects guards dispatch-worker against live queued PRs and uses 1-mutation Project status update when projectItemId known', async () => {
    const calls = [];
    await withMockFetch(
      async (url, init) => {
        const u = String(url);
        const body = init?.body ? JSON.parse(String(init.body)) : null;
        calls.push({ method: init?.method ?? 'GET', u, body });
        if (u.includes('/graphql') && String(body?.query).includes('mergeQueueEntry')) {
          return Response.json({
            data: {
              repository: {
                pullRequests: {
                  nodes: [
                    {
                      number: 888,
                      headRefOid: SHA,
                      isCrossRepository: false,
                      author: { __typename: 'Bot', login: 'oc-worker-for-signature-studio' },
                      headRepository: { nameWithOwner: BRIDGE_CONFIG.repoFull },
                      mergeQueueEntry: { position: 2, state: 'QUEUED' },
                    },
                  ],
                },
              },
            },
          });
        }
        return Response.json({ data: { updateProjectV2ItemFieldValue: { projectV2Item: { id: 'PVTI_1' } } } });
      },
      async () => {
        const res = await executeEffects('tok', {}, [
          {
            kind: 'dispatch-worker',
            issueNumber: 101,
            attempt: 1,
            modelTier: 'primary',
            reason: 'opened',
            idempotencyKey: 'worker:101:1',
          },
          {
            kind: 'set-project-status',
            issueNumber: 101,
            status: 'In progress',
            nodeId: 'I_101',
            projectItemId: 'PVTI_1',
          },
        ]);
        assert.equal(res.interceptedByMq, true);
        // Zero worker dispatch comment posted; Project Status synced directly to In review in 1 GraphQL mutation!
        assert.equal(
          calls.some((c) => c.u.includes('/comments')),
          false,
        );
        assert.equal(
          calls.some((c) => String(c.body?.query).includes('addProjectV2ItemById')),
          false,
        );
        const statusCall = calls.find((c) => String(c.body?.query).includes('updateProjectV2ItemFieldValue'));
        assert.equal(statusCall.body.variables.option, BRIDGE_CONFIG.statusOptions['In review']);
      },
    );

    assert.equal(parseQueuedAgentPrResponse({ data: {} }), null);
    await withMockFetch(
      async () => Response.json({ data: { repository: { pullRequests: { nodes: [] } } } }),
      async () => {
        assert.equal(await fetchQueuedAgentPr('tok', 101), null);
      },
    );
    await withMockFetch(
      async (url) => {
        const u = String(url);
        if (u.includes('check-runs')) return Response.json({ total_count: 1, check_runs: [{ id: 1, name: 'c1' }] });
        return Response.json([{ id: 1, body: 'm1' }]);
      },
      async () => {
        assert.equal((await fetchCommitCheckRuns('tok', SHA)).runs.length, 1);
        assert.equal((await fetchAllIssueComments('tok', 101)).items.length, 1);
      },
    );
  });
});
