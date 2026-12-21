import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { BOT_LOGINS, BRIDGE_CONFIG } from '../../pm-work/project-bridge/src/config.ts';
import {
  executeEffects,
  fetchAllIssueComments,
  fetchBlockingDependents,
  fetchCommitCheckRuns,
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

describe('github.ts (fail-closed pagination & check-run gating)', () => {
  it('fetchOpenBlockedBy paginates >50 blockers, treats any non-CLOSED state as blocking, and propagates errors fail-closed', async () => {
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

    // GraphQL failure or missing blockedBy connection MUST propagate (never fail-open as [])
    await withMockFetch(
      async () => Response.json({ errors: [{ message: 'API rate limit exceeded' }] }),
      async () => {
        await assert.rejects(() => fetchOpenBlockedBy('tok', 100), /GraphQL error/);
      },
    );
    await withMockFetch(
      async () => Response.json({ data: { repository: { issue: null } } }),
      async () => {
        await assert.rejects(() => fetchOpenBlockedBy('tok', 100), /blockedBy connection missing/);
      },
    );

    // Null or malformed blocker node MUST fail closed (never silently dropped as unblocked)
    for (const badNodes of [[null], [{ state: 'OPEN' }]]) {
      await withMockFetch(
        async () =>
          Response.json({
            data: {
              repository: {
                issue: {
                  blockedBy: {
                    pageInfo: { hasNextPage: false, endCursor: null },
                    nodes: badNodes,
                  },
                },
              },
            },
          }),
        async () => {
          await assert.rejects(() => fetchOpenBlockedBy('tok', 100), /unreadable node/);
        },
      );
    }

    // Truncated pagination (>maxPages) MUST fail closed
    await withMockFetch(
      async () =>
        Response.json({
          data: {
            repository: {
              issue: {
                blockedBy: {
                  pageInfo: { hasNextPage: true, endCursor: 'infinite' },
                  nodes: [{ number: 1, state: 'OPEN' }],
                },
              },
            },
          },
        }),
      async () => {
        await assert.rejects(() => fetchOpenBlockedBy('tok', 100), /pagination truncated/);
      },
    );
  });

  it('inspectCommitChecks enforces pending detection, required Tier-0 check, non-blocking exclusion, and truncation fail-closed', () => {
    const tier0Ok = {
      id: 10,
      name: BRIDGE_CONFIG.requiredTier0CheckName,
      status: 'completed',
      conclusion: 'success',
    };
    const e2ePending = {
      id: 11,
      name: 'Tier-1 E2E (smoke-dpr1)',
      status: 'in_progress',
      conclusion: null,
    };
    const e2eOk = {
      id: 12,
      name: 'Tier-1 E2E (smoke-dpr1)',
      status: 'completed',
      conclusion: 'success',
    };
    const previewFail = {
      id: 13,
      name: 'Deploy PR Worker Preview (static app/dist)',
      status: 'completed',
      conclusion: 'failure',
    };

    // Pending blocking check -> pending (never ready)
    assert.equal(inspectCommitChecks([tier0Ok, e2ePending]).state, 'pending');
    // Truncated check-runs -> pending (fail closed)
    assert.equal(inspectCommitChecks([tier0Ok, e2eOk], { truncated: true }).state, 'pending');
    // Missing required Tier-0 Fast Gate -> pending
    assert.equal(inspectCommitChecks([e2eOk]).state, 'pending');
    // Non-blocking preview check failure is ignored when Tier-0 + blocking checks pass
    assert.equal(inspectCommitChecks([tier0Ok, e2eOk, previewFail]).state, 'ready');
    // Latest run per check name wins (retry succeeded after failure)
    const e2eFailOld = { id: 5, name: 'Tier-1 E2E (smoke-dpr1)', status: 'completed', conclusion: 'failure' };
    assert.equal(inspectCommitChecks([tier0Ok, e2eFailOld, e2eOk]).state, 'ready');
    // Blocking check failure reports check name
    assert.deepEqual(inspectCommitChecks([tier0Ok, e2eFailOld]), {
      state: 'failing',
      failedCheckName: 'Tier-1 E2E (smoke-dpr1)',
    });
    // Cancelled unexpanded matrix placeholder is ignored, but unstarted non-matrix or expanded cancelled runs MUST fail
    const matrixPlaceholderCancelled = {
      id: 20,
      name: 'Tier-1 E2E (${{ matrix.shard }})',
      status: 'completed',
      conclusion: 'cancelled',
      started_at: null,
    };
    assert.equal(inspectCommitChecks([tier0Ok, e2eOk, matrixPlaceholderCancelled]).state, 'ready');
    const nonMatrixUnstartedCancelled = {
      id: 21,
      name: 'Tier-1 Perf Gate',
      status: 'completed',
      conclusion: 'cancelled',
      started_at: null,
    };
    assert.deepEqual(inspectCommitChecks([tier0Ok, e2eOk, nonMatrixUnstartedCancelled]), {
      state: 'failing',
      failedCheckName: 'Tier-1 Perf Gate',
    });
    const expandedMatrixCancelled = {
      id: 22,
      name: 'Tier-1 E2E (smoke-dpr1)',
      status: 'completed',
      conclusion: 'cancelled',
      started_at: null,
    };
    assert.deepEqual(inspectCommitChecks([tier0Ok, expandedMatrixCancelled]), {
      state: 'failing',
      failedCheckName: 'Tier-1 E2E (smoke-dpr1)',
    });
  });

  it('hasOcPmApproval requires latest review by oc-pm[bot] to be APPROVED on active headSha', () => {
    assert.equal(
      hasOcPmApproval(
        [
          { id: 1, user: { login: BOT_LOGINS.review }, state: 'APPROVED', commit_id: SHA },
          { id: 2, user: { login: BOT_LOGINS.review }, state: 'CHANGES_REQUESTED', commit_id: SHA },
        ],
        SHA,
      ),
      false,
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

  it('fetchCommitCheckRuns and fetchAllIssueComments paginate through all pages and report truncation', async () => {
    await withMockFetch(
      async (url) => {
        const u = String(url);
        if (u.includes('&page=1')) {
          return Response.json(
            u.includes('check-runs')
              ? { total_count: 102, check_runs: Array.from({ length: 100 }, (_, i) => ({ id: i + 1, name: `c${i}` })) }
              : Array.from({ length: 100 }, (_, i) => ({ id: i + 1, body: `m${i}` })),
          );
        }
        return Response.json(
          u.includes('check-runs')
            ? {
                total_count: 102,
                check_runs: [
                  { id: 101, name: 'c100' },
                  { id: 102, name: 'c101' },
                ],
              }
            : [{ id: 101, body: 'm100' }],
        );
      },
      async () => {
        const runs = await fetchCommitCheckRuns('tok', SHA);
        assert.equal(runs.truncated, false);
        assert.equal(runs.runs.length, 102);

        const comments = await fetchAllIssueComments('tok', 10);
        assert.equal(comments.truncated, false);
        assert.equal(comments.items.length, 101);
      },
    );
  });

  it('fetchBlockingDependents normalizes GraphQL Bot authors, detects needs-owner/truncated labels, and fails closed on unreadable blockedBy', async () => {
    let gqlCalls = 0;
    await withMockFetch(
      async (_url, init) => {
        const body = JSON.parse(String(init.body));
        gqlCalls++;
        if (String(body.query).includes('blocking(')) {
          if (body.variables.cursor === null) {
            return Response.json({
              data: {
                repository: {
                  issue: {
                    blocking: {
                      pageInfo: { hasNextPage: true, endCursor: 'p2' },
                      nodes: [
                        {
                          id: 'I_2338',
                          number: 2338,
                          state: 'OPEN',
                          body: 'Depends on #2520',
                          author: { __typename: 'Bot', login: 'oc-worker-for-signature-studio' },
                          issueType: { name: 'Task' },
                          labels: { pageInfo: { hasNextPage: false }, nodes: [] },
                          blockedBy: {
                            pageInfo: { hasNextPage: false },
                            nodes: [{ number: 2520, state: 'OPEN' }], // tests read-after-write lag exclusion
                          },
                        },
                        {
                          id: 'I_2340',
                          number: 2340,
                          state: 'OPEN',
                          body: 'Depends on #100 and blocked by #2520',
                          author: { __typename: 'Bot', login: 'oc-worker-for-signature-studio' },
                          issueType: { name: 'Task' },
                          labels: { pageInfo: { hasNextPage: false }, nodes: [] },
                          blockedBy: {
                            pageInfo: { hasNextPage: false },
                            nodes: [{ number: 2520, state: 'CLOSED' }],
                          },
                        },
                        {
                          id: 'I_2377',
                          number: 2377,
                          state: 'OPEN',
                          author: { __typename: 'User', login: 'pycabbage' },
                          issueType: { name: 'Task' },
                          labels: { pageInfo: { hasNextPage: false }, nodes: [{ name: 'needs-owner' }] },
                          blockedBy: {
                            pageInfo: { hasNextPage: false },
                            nodes: [{ number: 2520, state: 'CLOSED' }],
                          },
                        },
                        {
                          id: 'I_2302',
                          number: 2302,
                          state: 'OPEN',
                          author: { __typename: 'User', login: 'outsider' },
                          issueType: { name: 'Task' },
                          labels: { pageInfo: { hasNextPage: true }, nodes: [] }, // truncated labels -> fail-closed needs-owner=true
                          blockedBy: {
                            pageInfo: { hasNextPage: false },
                            nodes: [
                              { number: 2520, state: 'CLOSED' },
                              { number: 2519, state: 'OPEN' },
                            ],
                          },
                        },
                        {
                          id: 'I_2400',
                          number: 2400,
                          state: 'OPEN',
                          author: { __typename: 'User', login: 'pycabbage' },
                          issueType: { name: 'Task' },
                          labels: { pageInfo: { hasNextPage: false }, nodes: [] },
                          blockedBy: {
                            pageInfo: { hasNextPage: false },
                            nodes: [null], // unreadable blocker -> fallback fetchOpenBlockedBy -> throws -> skipped fail-closed
                          },
                        },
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
                  blocking: {
                    pageInfo: { hasNextPage: false, endCursor: null },
                    nodes: [
                      {
                        id: 'I_2500',
                        number: 2500,
                        state: 'CLOSED',
                        author: { __typename: 'User', login: 'pycabbage' },
                        issueType: { name: 'Task' },
                        labels: { pageInfo: { hasNextPage: false }, nodes: [] },
                        blockedBy: { pageInfo: { hasNextPage: false }, nodes: [] },
                      },
                    ],
                  },
                },
              },
            },
          });
        }
        // Fallback fetchOpenBlockedBy for #2400 fails closed on unreadable node
        return Response.json({
          data: {
            repository: {
              issue: {
                blockedBy: { pageInfo: { hasNextPage: false }, nodes: [null] },
              },
            },
          },
        });
      },
      async () => {
        const deps = await fetchBlockingDependents('tok', 2520);
        assert.equal(gqlCalls, 3);
        assert.deepEqual(deps, [
          {
            issueNumber: 2302,
            nodeId: 'I_2302',
            isOpen: true,
            isTask: true,
            authorTrusted: false,
            hasNeedsOwnerLabel: true,
            openBlockedBy: [2519],
            closedBlockedBy: [2520],
            fromNativeBlocking: true,
          },
          {
            issueNumber: 2338,
            nodeId: 'I_2338',
            isOpen: true,
            isTask: true,
            authorTrusted: true,
            hasNeedsOwnerLabel: false,
            openBlockedBy: [],
            closedBlockedBy: [2520],
            fromNativeBlocking: true,
          },
          {
            issueNumber: 2340,
            nodeId: 'I_2340',
            isOpen: true,
            isTask: true,
            authorTrusted: true,
            hasNeedsOwnerLabel: false,
            openBlockedBy: [100],
            closedBlockedBy: [2520],
            fromNativeBlocking: true,
          },
          {
            issueNumber: 2377,
            nodeId: 'I_2377',
            isOpen: true,
            isTask: true,
            authorTrusted: true,
            hasNeedsOwnerLabel: true,
            openBlockedBy: [],
            closedBlockedBy: [2520],
            fromNativeBlocking: true,
          },
          {
            issueNumber: 2400,
            nodeId: 'I_2400',
            isOpen: true,
            isTask: true,
            authorTrusted: true,
            hasNeedsOwnerLabel: true,
            openBlockedBy: [2520],
            closedBlockedBy: [],
            fromNativeBlocking: true,
            failClosed: true,
          },
          {
            issueNumber: 2500,
            nodeId: 'I_2500',
            isOpen: false,
            isTask: false,
            authorTrusted: false,
            hasNeedsOwnerLabel: false,
            openBlockedBy: [],
            closedBlockedBy: [2520],
            fromNativeBlocking: true,
          },
        ]);
      },
    );

    // Truncated blocking pagination (>MAX_GRAPHQL_PAGES) MUST fail closed by throwing (matching fetchOpenBlockedBy)
    await withMockFetch(
      async () =>
        Response.json({
          data: {
            repository: {
              issue: {
                blocking: {
                  pageInfo: { hasNextPage: true, endCursor: 'infinite' },
                  nodes: [],
                },
              },
            },
          },
        }),
      async () => {
        await assert.rejects(() => fetchBlockingDependents('tok', 2520), /blocking pagination truncated/);
      },
    );

    // hasCodeQlCheckAnnotations detects completed success CodeQL check-run with annotations_count > 0 only
    assert.equal(
      hasCodeQlCheckAnnotations([
        {
          id: 1,
          name: 'CodeQL',
          app: { slug: 'github-advanced-security' },
          status: 'completed',
          conclusion: 'success',
          output: { annotations_count: 1 },
        },
      ]),
      true,
    );
    assert.equal(
      hasCodeQlCheckAnnotations([
        {
          id: 1,
          name: 'CodeQL',
          app: { slug: 'github-advanced-security' },
          status: 'completed',
          conclusion: 'success',
          output: { annotations_count: 1 },
        },
        {
          id: 2,
          name: 'CodeQL',
          app: { slug: 'github-advanced-security' },
          status: 'completed',
          conclusion: 'success',
          output: { annotations_count: 0 },
        },
      ]),
      false,
    );
  });

  it('fetchQueuedAgentPr enforces same-repo trusted PRs and executeEffects skips dispatch-worker when queued', async () => {
    const shaA = 'a'.repeat(40);
    const shaB = 'b'.repeat(40);
    // Rejects forks, untrusted authors, wrong repo, null mergeQueueEntry; picks lowest numeric position deterministically
    const parsed = parseQueuedAgentPrResponse({
      repository: {
        pullRequests: {
          nodes: [
            {
              number: 100,
              headRefOid: shaA,
              isCrossRepository: true,
              author: { __typename: 'Bot', login: 'oc-worker-for-signature-studio' },
              headRepository: { nameWithOwner: BRIDGE_CONFIG.repoFull },
              mergeQueueEntry: { position: 1, state: 'QUEUED' },
            },
            {
              number: 101,
              headRefOid: shaA,
              isCrossRepository: false,
              author: { __typename: 'User', login: 'outsider' },
              headRepository: { nameWithOwner: BRIDGE_CONFIG.repoFull },
              mergeQueueEntry: { position: 1, state: 'QUEUED' },
            },
            {
              number: 102,
              headRefOid: shaA,
              isCrossRepository: false,
              author: { __typename: 'Bot', login: 'oc-worker-for-signature-studio' },
              headRepository: { nameWithOwner: BRIDGE_CONFIG.repoFull },
              mergeQueueEntry: null,
            },
            {
              number: 2299,
              headRefOid: shaB,
              isCrossRepository: false,
              author: { __typename: 'Bot', login: 'oc-worker-for-signature-studio' },
              headRepository: { nameWithOwner: BRIDGE_CONFIG.repoFull },
              mergeQueueEntry: { position: 9, state: 'QUEUED' },
            },
            {
              number: 2297,
              headRefOid: shaA,
              isCrossRepository: false,
              author: { __typename: 'Bot', login: 'oc-worker-for-signature-studio' },
              headRepository: { nameWithOwner: BRIDGE_CONFIG.repoFull },
              mergeQueueEntry: { position: 4, state: 'UNMERGEABLE' },
            },
          ],
        },
      },
    });
    assert.deepEqual(parsed, { prNumber: 2297, headSha: shaA, position: 4, state: 'UNMERGEABLE' });
    assert.equal(parseQueuedAgentPrResponse({ updateProjectV2ItemFieldValue: { id: 'x' } }), null);

    // Live executeEffects intercepts dispatch-worker when PR is queued (zero comment posted) and dispatches when unqueued
    const postedComments = [];
    const intercepted = [];
    let isQueued = true;
    await withMockFetch(
      async (url, init) => {
        const u = String(url);
        if (u.includes('/graphql')) {
          return Response.json({
            data: {
              repository: {
                pullRequests: {
                  nodes: isQueued
                    ? [
                        {
                          number: 2297,
                          headRefOid: shaA,
                          isCrossRepository: false,
                          author: { __typename: 'Bot', login: 'oc-worker-for-signature-studio' },
                          headRepository: { nameWithOwner: BRIDGE_CONFIG.repoFull },
                          mergeQueueEntry: { position: 7, state: 'UNMERGEABLE' },
                        },
                      ]
                    : [],
                },
              },
            },
          });
        }
        postedComments.push({ u, body: JSON.parse(String(init?.body ?? '{}')).body });
        return Response.json({ id: 1 });
      },
      async () => {
        const live = await fetchQueuedAgentPr('tok', 2252);
        assert.equal(live?.prNumber, 2297);

        await executeEffects(
          'tok',
          { DISPATCH_MODE: 'comment-router' },
          [
            {
              kind: 'dispatch-worker',
              issueNumber: 2252,
              attempt: 20,
              modelTier: 'primary',
              reason: 'unblocked',
              idempotencyKey: 'worker:2252:20',
            },
          ],
          {
            onQueuedPrDetected: (issueNum, queued) => {
              intercepted.push({ issueNum, queued });
            },
          },
        );
        assert.equal(postedComments.length, 0);
        assert.equal(intercepted.length, 1);
        assert.equal(intercepted[0].issueNum, 2252);
        assert.equal(intercepted[0].queued.prNumber, 2297);

        // Omitting onQueuedPrDetected when a live queued PR is found MUST fail closed (never silently drop)
        await assert.rejects(
          () =>
            executeEffects('tok', { DISPATCH_MODE: 'comment-router' }, [
              {
                kind: 'dispatch-worker',
                issueNumber: 2252,
                attempt: 20,
                modelTier: 'primary',
                reason: 'unblocked',
                idempotencyKey: 'worker:2252:20',
              },
            ]),
          /without onQueuedPrDetected handler/,
        );

        isQueued = false;
        await executeEffects('tok', { DISPATCH_MODE: 'comment-router' }, [
          {
            kind: 'dispatch-worker',
            issueNumber: 2252,
            attempt: 21,
            modelTier: 'primary',
            reason: 'merge-conflict',
            idempotencyKey: 'worker:2252:21',
          },
        ]);
        assert.equal(postedComments.length, 1);
        assert.ok(postedComments[0].body.includes('"worker:2252:21"'));
      },
    );
  });
});
