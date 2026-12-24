import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { BOT_LOGINS, BRIDGE_CONFIG } from '../../pm-work/project-bridge/src/config.ts';
import { reconcileIssue } from '../../pm-work/project-bridge/src/policy.ts';
import { parseDispatch } from '../../tools/harness/dispatch.mjs';
import {
  executeEffects,
  fetchAllIssueComments,
  fetchBlockingDependentNumbers,
  fetchBoardSnapshot,
  fetchCommitCheckRuns,
  fetchLiveIssueSnapshot,
  fetchOpenBlockedBy,
  fetchQueuedAgentPr,
  hasCodeQlCheckAnnotations,
  hasOcPmApproval,
  inspectCommitChecks,
  notifyUnblockRetryDelayed,
  parseQueuedAgentPrResponse,
  SubrequestBudgetError,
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
  it('fetchOpenBlockedBy paginates >50 blockers, treats non-CLOSED as blocking, and fails closed on missing/malformed/truncated', async () => {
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
      async () => Response.json({ data: { repository: { issue: null } } }),
      async () => {
        await assert.rejects(() => fetchOpenBlockedBy('tok', 100), /blockedBy connection missing/);
      },
    );
    for (const badNodes of [[null], [{ state: 'OPEN' }]]) {
      await withMockFetch(
        async () =>
          Response.json({
            data: {
              repository: {
                issue: { blockedBy: { pageInfo: { hasNextPage: false }, nodes: badNodes } },
              },
            },
          }),
        async () => {
          await assert.rejects(() => fetchOpenBlockedBy('tok', 100), /unreadable node/);
        },
      );
    }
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

  it('inspectCommitChecks, hasOcPmApproval, and hasCodeQlCheckAnnotations enforce strict gate semantics', () => {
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
    const e2eFailOld = {
      id: 5,
      name: 'Tier-1 E2E (smoke-dpr1)',
      status: 'completed',
      conclusion: 'failure',
    };
    const e2eOk = {
      id: 12,
      name: 'Tier-1 E2E (smoke-dpr1)',
      status: 'completed',
      conclusion: 'success',
    };
    const previewFail = {
      id: 13,
      name: 'Deploy PR Worker Preview',
      status: 'completed',
      conclusion: 'failure',
    };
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
    // Latest run per check name wins (retry succeeded after failure)
    assert.equal(inspectCommitChecks([tier0Ok, e2eFailOld, e2eOk]).state, 'ready');
    assert.deepEqual(inspectCommitChecks([tier0Ok, e2eFailOld]), {
      state: 'failing',
      failedCheckName: 'Tier-1 E2E (smoke-dpr1)',
    });
    // Unstarted non-matrix cancelled & expanded matrix cancelled MUST fail
    assert.deepEqual(
      inspectCommitChecks([
        tier0Ok,
        e2eOk,
        {
          id: 21,
          name: 'Tier-1 Perf Gate',
          status: 'completed',
          conclusion: 'cancelled',
          started_at: null,
        },
      ]),
      { state: 'failing', failedCheckName: 'Tier-1 Perf Gate' },
    );
    assert.deepEqual(
      inspectCommitChecks([
        tier0Ok,
        {
          id: 22,
          name: 'Tier-1 E2E (smoke-dpr1)',
          status: 'completed',
          conclusion: 'cancelled',
          started_at: null,
        },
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
      hasCodeQlCheckAnnotations([
        {
          id: 1,
          name: 'CodeQL',
          status: 'completed',
          conclusion: 'success',
          app: { slug: 'github-advanced-security' },
          output: { annotations_count: 0 },
        },
      ]),
      false,
    );
    // Latest run per check name wins: older CodeQL run with annotations_count 1 superseded by newer run with 0 -> false
    assert.equal(
      hasCodeQlCheckAnnotations([
        {
          id: 1,
          name: 'CodeQL',
          status: 'completed',
          conclusion: 'success',
          app: { slug: 'github-advanced-security' },
          output: { annotations_count: 1 },
        },
        {
          id: 2,
          name: 'CodeQL',
          status: 'completed',
          conclusion: 'success',
          app: { slug: 'github-advanced-security' },
          output: { annotations_count: 0 },
        },
      ]),
      false,
    );

    // Latest review by oc-pm wins: CHANGES_REQUESTED overriding APPROVED returns false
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

  it('fetchCommitCheckRuns and fetchAllIssueComments paginate >100 items and report truncation fail-closed', async () => {
    await withMockFetch(
      async (url) => {
        const u = String(url);
        if (u.includes('&page=1')) {
          return Response.json(
            u.includes('check-runs')
              ? {
                  total_count: 102,
                  check_runs: Array.from({ length: 100 }, (_, i) => ({ id: i + 1, name: `c${i}` })),
                }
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
        const cr = await fetchCommitCheckRuns('tok', SHA);
        assert.equal(cr.runs.length, 102);
        assert.equal(cr.truncated, false);
        const cm = await fetchAllIssueComments('tok', 101);
        assert.equal(cm.items.length, 101);
        assert.equal(cm.truncated, false);
      },
    );

    await withMockFetch(
      async (url) => {
        const u = String(url);
        return Response.json(
          u.includes('check-runs')
            ? {
                total_count: 250,
                check_runs: Array.from({ length: 100 }, (_, i) => ({ id: i + 1, name: `c${i}` })),
              }
            : Array.from({ length: 100 }, (_, i) => ({ id: i + 1, body: `m${i}` })),
        );
      },
      async () => {
        assert.equal((await fetchCommitCheckRuns('tok', SHA, 1)).truncated, true);
        assert.equal((await fetchAllIssueComments('tok', 101, 1)).truncated, true);
      },
    );
  });

  it('parseQueuedAgentPrResponse filters forks, untrusted authors, other repos, null MQ entries, and picks lowest MQ position', () => {
    const mk = (overrides = {}) => ({
      number: 500,
      headRefOid: SHA,
      isCrossRepository: false,
      author: { __typename: 'Bot', login: 'oc-worker-for-signature-studio' },
      headRepository: { nameWithOwner: BRIDGE_CONFIG.repoFull },
      mergeQueueEntry: { position: 3, state: 'QUEUED' },
      ...overrides,
    });
    const wrap = (nodes) => ({ repository: { pullRequests: { nodes } } });

    assert.equal(parseQueuedAgentPrResponse(wrap([mk({ isCrossRepository: true })])), null);
    assert.equal(parseQueuedAgentPrResponse(wrap([mk({ author: { __typename: 'User', login: 'evil' } })])), null);
    assert.equal(parseQueuedAgentPrResponse(wrap([mk({ headRepository: { nameWithOwner: 'other/repo' } })])), null);
    assert.equal(parseQueuedAgentPrResponse(wrap([mk({ mergeQueueEntry: null })])), null);
    assert.equal(parseQueuedAgentPrResponse(wrap([mk({ headRefOid: 'not-a-sha' })])), null);
    assert.equal(parseQueuedAgentPrResponse({ updateProjectV2ItemFieldValue: { id: 'x' } }), null);

    const best = parseQueuedAgentPrResponse(
      wrap([
        mk({ number: 502, mergeQueueEntry: { position: 5, state: 'QUEUED' } }),
        mk({ number: 501, mergeQueueEntry: { position: 2, state: 'AWAITING_CHECKS' } }),
        mk({ number: 503, mergeQueueEntry: { position: 1, state: 'UNMERGEABLE' } }),
      ]),
    );
    assert.equal(best.prNumber, 503);
    assert.equal(best.position, 1);
    assert.equal(best.state, 'UNMERGEABLE', 'UNMERGEABLE mergeQueueEntry must still be treated as queued');

    const bestQueued = parseQueuedAgentPrResponse(
      wrap([
        mk({ number: 502, mergeQueueEntry: { position: 5, state: 'QUEUED' } }),
        mk({ number: 501, mergeQueueEntry: { position: 2, state: 'AWAITING_CHECKS' } }),
      ]),
    );
    assert.equal(bestQueued.prNumber, 501);
    assert.equal(bestQueued.position, 2);
    assert.equal(bestQueued.state, 'AWAITING_CHECKS');
  });

  it('fetchBlockingDependentNumbers fails closed on missing/truncated connection and fetchLiveIssueSnapshot propagates SubrequestBudget', async () => {
    let blockingGqlCalls = 0;
    await withMockFetch(
      async (url, init) => {
        if (String(url).includes('/search/issues')) {
          return Response.json({
            total_count: 3,
            items: [
              { number: 305, state: 'open', body: 'Blocked by #100', user: { login: 'pycabbage' } },
              { number: 306, state: 'open', body: 'Blocked by #100', user: { login: 'untrusted' } },
              { number: 307, state: 'open', body: 'Related to #100', user: { login: 'pycabbage' } },
            ],
          });
        }
        blockingGqlCalls++;
        const vars = JSON.parse(String(init?.body ?? '{}')).variables ?? {};
        if (vars.cursor === null) {
          return Response.json({
            data: {
              repository: {
                issue: {
                  blocking: {
                    pageInfo: { hasNextPage: true, endCursor: 'p2' },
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
                      number: 304,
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
      },
      async () => {
        const deps = await fetchBlockingDependentNumbers('tok', 100);
        assert.equal(blockingGqlCalls, 2, 'must paginate multiple GraphQL blocking pages via endCursor');
        assert.deepEqual(
          deps,
          [301, 304, 305],
          'must combine multi-page GraphQL blocking (#301, #304) with trusted body-only Blocked by #100 (#305)',
        );
      },
    );
    await withMockFetch(
      async () =>
        Response.json({
          data: {
            repository: {
              issue: { blocking: { pageInfo: { hasNextPage: true, endCursor: 'c' }, nodes: [] } },
            },
          },
        }),
      async () => {
        await assert.rejects(() => fetchBlockingDependentNumbers('tok', 100), /blocking pagination truncated/);
      },
    );
    // Fail-closed on null or malformed blocking dependent node (matching fetchOpenBlockedBy!)
    for (const badNodes of [[null], [{ state: 'OPEN' }]]) {
      await withMockFetch(
        async () =>
          Response.json({
            data: {
              repository: {
                issue: {
                  blocking: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: badNodes },
                },
              },
            },
          }),
        async () => {
          await assert.rejects(() => fetchBlockingDependentNumbers('tok', 2400), /unreadable node/);
        },
      );
    }

    // 1. fetchLiveIssueSnapshot fails closed on truncated labels (hasNeedsOwnerLabel=true) AND tolerates
    // NOT_FOUND body-only blocker aliases without throwing while keeping real open body blockers.
    await withMockFetch(
      async (_url, init) => {
        const q = JSON.parse(String(init.body)).query;
        if (q.includes('i0: issue(number:')) {
          return Response.json({
            data: { repository: { i0: { number: 77, state: 'OPEN' }, i1: null } },
            errors: [
              {
                type: 'NOT_FOUND',
                path: ['repository', 'i1'],
                message: 'Could not resolve to an Issue with the number of 999999.',
              },
            ],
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
                body: 'Blocked by #77, #999999',
                author: { __typename: 'User', login: 'pycabbage' },
                issueType: { name: 'Task' },
                labels: { pageInfo: { hasNextPage: true }, nodes: [] },
                blockedBy: { pageInfo: { hasNextPage: false }, nodes: [] },
                projectItems: { nodes: [] },
                comments: { totalCount: 0, nodes: [] },
              },
              pullRequests: { nodes: [] },
              closedPrs: {
                nodes: [
                  {
                    headRefName: 'agent/issue-50',
                    baseRefName: 'main',
                    isCrossRepository: false,
                    headRepository: { nameWithOwner: BRIDGE_CONFIG.repoFull },
                    author: { __typename: 'Bot', login: 'oc-worker-for-signature-studio' },
                    reviews: {
                      nodes: [
                        {
                          author: { __typename: 'Bot', login: 'oc-pm-for-signature-studio' },
                          state: 'CHANGES_REQUESTED',
                          commit: { oid: SHA },
                          submittedAt: '2026-12-20T00:00:00Z',
                        },
                      ],
                    },
                  },
                ],
              },
            },
          },
        });
      },
      async () => {
        const snap = await fetchLiveIssueSnapshot('tok', 50, { budget: { used: 0, limit: 20 } });
        assert.equal(snap.hasNeedsOwnerLabel, true, 'truncated labels must fail closed as hasNeedsOwnerLabel=true');
        assert.deepEqual(snap.openBlockedBy, [77], 'per-alias NOT_FOUND must not throw; open blocker #77 kept');
        assert.equal(snap.historicalPrReviews?.length, 1);
        assert.equal(snap.historicalPrReviews?.[0]?.commitOid, SHA);
      },
    );

    // 1a. Explicit needs-owner label detection positive & negative assertions (non-truncated labels!)
    for (const [labelNodes, expected] of [
      [[{ name: 'needs-owner' }], true],
      [[{ name: 'bug' }], false],
      [[], false],
    ]) {
      await withMockFetch(
        async () =>
          Response.json({
            data: {
              repository: {
                issue: {
                  id: 'I_52',
                  number: 52,
                  state: 'OPEN',
                  stateReason: null,
                  body: 'Task',
                  author: { __typename: 'User', login: 'pycabbage' },
                  issueType: { name: 'Task' },
                  labels: { pageInfo: { hasNextPage: false }, nodes: labelNodes },
                  blockedBy: { pageInfo: { hasNextPage: false }, nodes: [] },
                  projectItems: { nodes: [] },
                  comments: { totalCount: 0, nodes: [] },
                },
                pullRequests: { nodes: [] },
              },
            },
          }),
        async () => {
          const snap = await fetchLiveIssueSnapshot('tok', 52);
          assert.equal(snap.hasNeedsOwnerLabel, expected);
        },
      );
    }

    // 1b. Repository-level NOT_FOUND (path: ["repository"], data.repository: null) AND omitted alias key MUST throw fail-closed!
    for (const badBodyBlockerResp of [
      {
        data: { repository: null },
        errors: [
          {
            type: 'NOT_FOUND',
            path: ['repository'],
            message: 'Could not resolve to a Repository.',
          },
        ],
      },
      {
        data: { repository: {} },
      },
    ]) {
      await withMockFetch(
        async (_url, init) => {
          const q = JSON.parse(String(init.body)).query;
          if (q.includes('i0: issue(number:')) {
            return Response.json(badBodyBlockerResp);
          }
          return Response.json({
            data: {
              repository: {
                issue: {
                  id: 'I_51',
                  number: 51,
                  state: 'OPEN',
                  stateReason: null,
                  body: 'Blocked by #77',
                  author: { __typename: 'User', login: 'pycabbage' },
                  issueType: { name: 'Task' },
                  labels: { pageInfo: { hasNextPage: false }, nodes: [] },
                  blockedBy: { pageInfo: { hasNextPage: false }, nodes: [] },
                  projectItems: { nodes: [] },
                  comments: { totalCount: 0, nodes: [] },
                },
                pullRequests: { nodes: [] },
              },
            },
          });
        },
        async () => {
          await assert.rejects(() => fetchLiveIssueSnapshot('tok', 51), /GraphQL error/);
        },
      );
    }

    // 2. fetchLiveIssueSnapshot propagates SubrequestBudget into REST comment pagination:
    // GraphQL takes slot 1, REST page 1 takes slot 2, REST page 2 throws SubrequestBudgetError at limit=2.
    const budget = { used: 0, limit: 2 };
    await withMockFetch(
      async (url) => {
        const u = String(url);
        if (u.includes('/graphql')) {
          return Response.json({
            data: {
              repository: {
                issue: {
                  id: 'I_50',
                  number: 50,
                  state: 'OPEN',
                  stateReason: null,
                  body: 'Task',
                  author: { __typename: 'User', login: 'pycabbage' },
                  issueType: { name: 'Task' },
                  labels: { pageInfo: { hasNextPage: false }, nodes: [] },
                  blockedBy: { pageInfo: { hasNextPage: false }, nodes: [] },
                  projectItems: { nodes: [] },
                  comments: { totalCount: 150, nodes: [] },
                },
                pullRequests: { nodes: [] },
              },
            },
          });
        }
        return Response.json(Array.from({ length: 100 }, (_, i) => ({ id: i + 1, body: `m${i}` })));
      },
      async () => {
        await assert.rejects(() => fetchLiveIssueSnapshot('tok', 50, { budget }), SubrequestBudgetError);
        assert.equal(budget.used, 2);
      },
    );

    // 3. Read-after-write lag exclusion: a just-closed blocker (#2520) is excluded from dependent
    //    #2338's openBlockedBy even when GitHub GraphQL briefly still reports #2520 as OPEN, while
    //    any OTHER still-open blocker (#2521) is preserved!
    await withMockFetch(
      async (_url, init) => {
        const q = String(JSON.parse(String(init.body)).query ?? '');
        if (q.includes('i0: issue(number:')) {
          throw new Error('must not batch-query knownClosedIssueNumber #2520');
        }
        return Response.json({
          data: {
            repository: {
              issue: {
                id: 'I_2338',
                number: 2338,
                state: 'OPEN',
                stateReason: null,
                body: 'Task\nBlocked by #2520',
                author: { __typename: 'User', login: 'pycabbage' },
                issueType: { name: 'Task' },
                labels: { pageInfo: { hasNextPage: false }, nodes: [] },
                blockedBy: {
                  pageInfo: { hasNextPage: false },
                  nodes: [{ number: 2520, state: 'OPEN' }],
                },
                projectItems: {
                  nodes: [
                    {
                      id: 'PVTI_2338',
                      project: { id: BRIDGE_CONFIG.projectId },
                      fieldValueByName: { name: 'Backlog' },
                    },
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
        const snap = await fetchLiveIssueSnapshot('tok', 2338, { knownClosedIssueNumber: 2520 });
        assert.deepEqual(
          snap.openBlockedBy,
          [],
          'triggering closed blocker #2520 must be excluded from openBlockedBy under GraphQL read-after-write lag',
        );
        const unblocked = reconcileIssue(snap, {
          trigger: 'blocker.closed',
          killSwitch: false,
          nowMs: 1_765_000_000_000,
        });
        assert.equal(unblocked.desiredStatus, 'In progress');
        assert.equal(
          unblocked.effects.some((e) => e.kind === 'dispatch-worker'),
          true,
          'dependent #2338 must launch immediately once lagging #2520 is excluded',
        );
      },
    );

    await withMockFetch(
      async () =>
        Response.json({
          data: {
            repository: {
              issue: {
                id: 'I_2339',
                number: 2339,
                state: 'OPEN',
                stateReason: null,
                body: 'Task',
                author: { __typename: 'User', login: 'pycabbage' },
                issueType: { name: 'Task' },
                labels: { pageInfo: { hasNextPage: false }, nodes: [] },
                blockedBy: {
                  pageInfo: { hasNextPage: false },
                  nodes: [
                    { number: 2520, state: 'OPEN' },
                    { number: 2521, state: 'OPEN' },
                  ],
                },
                projectItems: { nodes: [] },
                comments: { totalCount: 0, nodes: [] },
              },
              pullRequests: { nodes: [] },
            },
          },
        }),
      async () => {
        const snap = await fetchLiveIssueSnapshot('tok', 2339, { knownClosedIssueNumber: 2520 });
        assert.deepEqual(
          snap.openBlockedBy,
          [2521],
          'lag exclusion must exclude only #2520 and preserve remaining open blocker #2521',
        );
      },
    );
  });

  it('fetchBoardSnapshot reports truncation fail-closed (suppresses orphanAgentPrs & preserves unverified body blockers)', async () => {
    const budget = { used: 0, limit: 20 };
    await withMockFetch(
      async (_url, init) => {
        const q = JSON.parse(String(init.body)).query;
        if (q.includes('issues(states: [OPEN]')) {
          return Response.json({
            data: {
              repository: {
                issues: {
                  pageInfo: { hasNextPage: true, endCursor: 'next-page' },
                  nodes: [
                    {
                      id: 'I_10',
                      number: 10,
                      state: 'OPEN',
                      body: 'Blocked by #999',
                      author: { __typename: 'User', login: 'pycabbage' },
                      issueType: { name: 'Task' },
                      labels: { pageInfo: { hasNextPage: false }, nodes: [] },
                      blockedBy: { pageInfo: { hasNextPage: false }, nodes: [] },
                      projectItems: { nodes: [] },
                      comments: { totalCount: 0, nodes: [] },
                    },
                  ],
                },
              },
            },
          });
        }
        if (q.includes('pullRequests(states: [OPEN]')) {
          return Response.json({
            data: {
              repository: {
                pullRequests: {
                  pageInfo: { hasNextPage: true, endCursor: 'next-pr' },
                  nodes: [
                    {
                      number: 800,
                      isDraft: false,
                      headRefName: 'agent/issue-999',
                      headRefOid: SHA,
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
                  ],
                },
              },
            },
          });
        }
        if (q.includes('is:closed -status:Done')) {
          const cursor = JSON.parse(String(init.body)).variables?.cursor ?? null;
          if (cursor === null) {
            return Response.json({
              data: {
                node: {
                  items: {
                    pageInfo: { hasNextPage: true, endCursor: 'closed-p2' },
                    nodes: [
                      {
                        id: 'PVTI_77',
                        fieldValueByName: { name: 'In review' },
                        content: {
                          id: 'I_77',
                          number: 77,
                          state: 'CLOSED',
                          repository: { nameWithOwner: BRIDGE_CONFIG.repoFull },
                        },
                      },
                    ],
                  },
                },
              },
            });
          }
          return Response.json({
            data: {
              node: {
                items: {
                  pageInfo: { hasNextPage: true, endCursor: 'closed-p3' },
                  nodes: [
                    {
                      id: 'PVTI_78',
                      fieldValueByName: { name: 'In progress' },
                      content: {
                        id: 'I_78',
                        number: 78,
                        state: 'CLOSED',
                        repository: { nameWithOwner: BRIDGE_CONFIG.repoFull },
                      },
                    },
                  ],
                },
              },
            },
          });
        }
        return Response.json({ data: { repository: { issues: { nodes: [] } } } });
      },
      async () => {
        const snap = await fetchBoardSnapshot('tok', budget);
        assert.equal(snap.openIssuesTruncated, true);
        assert.equal(snap.openPrsTruncated, true);
        assert.equal(snap.closedIssuesTruncated, true);
        assert.equal(snap.closedNeedsDone.length >= 2, true, 'must cursor-paginate ProjectV2 closed items');
        assert.deepEqual(snap.closedNeedsDone.slice(0, 2), [
          { issueNumber: 77, nodeId: 'I_77', projectItemId: 'PVTI_77' },
          { issueNumber: 78, nodeId: 'I_78', projectItemId: 'PVTI_78' },
        ]);
        assert.deepEqual(snap.orphanAgentPrs, [], 'must never flag orphan PRs when openIssues is truncated');
        assert.deepEqual(snap.openIssues[0].openBlockedBy, [999], 'must keep unverified body blocker fail-closed');
        assert.equal(
          snap.openIssues[0].openPrUnknown,
          true,
          'must mark openPrUnknown=true when openPrsTruncated left openPr null',
        );
      },
    );

    // Even when openIssuesTruncated=true, fetchOpenIssueNumbersBatch MUST still run to verify
    // body-only blocker refs live: a confirmed CLOSED blocker (#999) is unblocked (never stuck in Backlog!),
    // while a confirmed OPEN blocker (#997) stays in openBlockedBy!
    let batchCalledUnderTrunc = false;
    await withMockFetch(
      async (_url, init) => {
        const q = String(JSON.parse(String(init.body)).query ?? '');
        if (q.includes('issues(states: [OPEN]')) {
          return Response.json({
            data: {
              repository: {
                issues: {
                  pageInfo: { hasNextPage: true, endCursor: 'trunc-next' },
                  nodes: [
                    {
                      id: 'I_10',
                      number: 10,
                      state: 'OPEN',
                      body: 'Blocked by #999',
                      author: { __typename: 'User', login: 'pycabbage' },
                      issueType: { name: 'Task' },
                      labels: { pageInfo: { hasNextPage: false }, nodes: [] },
                      blockedBy: { pageInfo: { hasNextPage: false }, nodes: [] },
                      projectItems: { nodes: [] },
                      comments: { totalCount: 0, nodes: [] },
                    },
                    {
                      id: 'I_11',
                      number: 11,
                      state: 'OPEN',
                      body: 'Blocked by #997',
                      author: { __typename: 'User', login: 'pycabbage' },
                      issueType: { name: 'Task' },
                      labels: { pageInfo: { hasNextPage: false }, nodes: [] },
                      blockedBy: { pageInfo: { hasNextPage: false }, nodes: [] },
                      projectItems: { nodes: [] },
                      comments: { totalCount: 0, nodes: [] },
                    },
                  ],
                },
              },
            },
          });
        }
        if (q.includes('pullRequests(states: [OPEN]')) {
          return Response.json({
            data: {
              repository: {
                pullRequests: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] },
              },
            },
          });
        }
        if (q.includes('is:closed -status:Done')) {
          return Response.json({
            data: {
              node: { items: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] } },
            },
          });
        }
        if (q.includes('i0: issue(number:')) {
          batchCalledUnderTrunc = true;
          return Response.json({
            data: {
              repository: {
                i0: { number: 999, state: 'CLOSED' },
                i1: { number: 997, state: 'OPEN' },
              },
            },
          });
        }
        return Response.json({ data: { repository: { issues: { nodes: [] } } } });
      },
      async () => {
        const snap = await fetchBoardSnapshot('tok', { used: 0, limit: 20 });
        assert.equal(snap.openIssuesTruncated, true);
        assert.equal(
          batchCalledUnderTrunc,
          true,
          'must still batch-verify body-only blockers when openIssuesTruncated',
        );
        const t10 = snap.openIssues.find((i) => i.issueNumber === 10);
        const t11 = snap.openIssues.find((i) => i.issueNumber === 11);
        assert.deepEqual(t10.openBlockedBy, [], 'confirmed CLOSED body blocker #999 must not trap #10 in Backlog');
        assert.deepEqual(t11.openBlockedBy, [997], 'confirmed OPEN body blocker #997 must keep #11 blocked');
      },
    );

    // Multi-page board pagination verification (when openIssuesTruncated=false and openPrsTruncated=false):
    // (a) body-only Blocked by #998 absent from rawIssues is batch-verified via GraphQL and kept OPEN;
    // (b) pullRequests spanning 2 complete pages uses immutable CREATED_AT DESC order so openPrUnknown=false!
    const midBudget = { used: 0, limit: 20 };
    let batchQueried = false;
    let sawCreatedAtOrder = false;
    await withMockFetch(
      async (_url, init) => {
        const parsed = JSON.parse(String(init.body));
        const q = String(parsed.query);
        if (q.includes('issues(states: [OPEN]')) {
          return Response.json({
            data: {
              repository: {
                issues: {
                  pageInfo: { hasNextPage: false, endCursor: null },
                  nodes: [
                    {
                      id: 'I_10',
                      number: 10,
                      state: 'OPEN',
                      body: 'Blocked by #998',
                      author: { __typename: 'User', login: 'pycabbage' },
                      issueType: { name: 'Task' },
                      labels: { pageInfo: { hasNextPage: false }, nodes: [] },
                      blockedBy: { pageInfo: { hasNextPage: false }, nodes: [] },
                      projectItems: { nodes: [] },
                      comments: { totalCount: 0, nodes: [] },
                    },
                  ],
                },
              },
            },
          });
        }
        if (q.includes('pullRequests(states: [OPEN]')) {
          if (q.includes('field: CREATED_AT')) sawCreatedAtOrder = true;
          const cursor = parsed.variables?.cursor ?? null;
          if (cursor === null) {
            return Response.json({
              data: {
                repository: {
                  pullRequests: {
                    pageInfo: { hasNextPage: true, endCursor: 'pr-p2' },
                    nodes: [
                      {
                        number: 801,
                        isDraft: false,
                        headRefName: 'agent/issue-701',
                        headRefOid: SHA,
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
                    ],
                  },
                },
              },
            });
          }
          return Response.json({
            data: {
              repository: {
                pullRequests: {
                  pageInfo: { hasNextPage: false, endCursor: null },
                  nodes: [],
                },
              },
            },
          });
        }
        if (q.includes('is:closed -status:Done')) {
          return Response.json({
            data: {
              node: { items: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] } },
            },
          });
        }
        if (q.includes('i0: issue(number: 998)')) {
          batchQueried = true;
          return Response.json({
            data: { repository: { i0: { number: 998, state: 'OPEN' } } },
          });
        }
        return Response.json({ data: { repository: { issues: { nodes: [] } } } });
      },
      async () => {
        const snap = await fetchBoardSnapshot('tok', midBudget);
        assert.equal(snap.openIssuesTruncated, false);
        assert.equal(snap.openPrsTruncated, false);
        assert.equal(sawCreatedAtOrder, true, 'pullRequests scan must use immutable CREATED_AT DESC order');
        assert.equal(batchQueried, true, 'must batch-verify unknown body-only blocker #998 absent from rawIssues');
        assert.deepEqual(
          snap.openIssues[0].openBlockedBy,
          [998],
          'mid-pagination skipped open blocker #998 must never be misclassified as closed',
        );
        assert.equal(
          snap.openIssues[0].openPrUnknown,
          false,
          'complete multi-page pullRequests scan (openPrsTruncated=false) must NOT falsely stall agent-less Tasks',
        );
      },
    );

    // Dependent-level unreadable blockedBy fail-closed (null node in blockedBy.nodes for #2400):
    // (a) fetchBoardSnapshot keeps fail-closed sentinel openBlockedBy=[2400], holding #2400 in Backlog with 0 dispatches;
    // (b) fetchLiveIssueSnapshot falls back to fetchOpenBlockedBy which rejects null blockedBy node (fail-closed throw);
    // (c) recentClosedIssues page-0 alias surfaces already-Done completed trusted Tasks lacking pm replenish,
    //     while skipping already-replenished Done Tasks!
    await withMockFetch(
      async (_url, init) => {
        const q = String(JSON.parse(String(init.body)).query ?? '');
        if (q.includes('issues(states: [OPEN]')) {
          return Response.json({
            data: {
              repository: {
                issues: {
                  pageInfo: { hasNextPage: false, endCursor: null },
                  nodes: [
                    {
                      id: 'I_2400',
                      number: 2400,
                      state: 'OPEN',
                      body: 'Dependent with unreadable blockedBy',
                      author: { __typename: 'User', login: 'pycabbage' },
                      issueType: { name: 'Task' },
                      labels: { pageInfo: { hasNextPage: false }, nodes: [] },
                      blockedBy: { pageInfo: { hasNextPage: false }, nodes: [null] },
                      projectItems: {
                        nodes: [
                          {
                            id: 'PVTI_2400',
                            project: { id: BRIDGE_CONFIG.projectId },
                            fieldValueByName: { name: 'Backlog' },
                          },
                        ],
                      },
                      comments: { totalCount: 0, nodes: [] },
                    },
                  ],
                },
                recentClosedIssues: {
                  nodes: [
                    {
                      id: 'I_3001',
                      number: 3001,
                      state: 'CLOSED',
                      stateReason: 'COMPLETED',
                      author: { __typename: 'User', login: 'pycabbage' },
                      issueType: { name: 'Task' },
                      projectItems: {
                        nodes: [
                          {
                            id: 'PVTI_3001',
                            project: { id: BRIDGE_CONFIG.projectId },
                            fieldValueByName: { name: 'Done' },
                          },
                        ],
                      },
                      comments: { totalCount: 0, nodes: [] },
                    },
                    {
                      id: 'I_3002',
                      number: 3002,
                      state: 'CLOSED',
                      stateReason: 'COMPLETED',
                      author: { __typename: 'User', login: 'pycabbage' },
                      issueType: { name: 'Task' },
                      projectItems: {
                        nodes: [
                          {
                            id: 'PVTI_3002',
                            project: { id: BRIDGE_CONFIG.projectId },
                            fieldValueByName: { name: 'Done' },
                          },
                        ],
                      },
                      comments: {
                        totalCount: 1,
                        nodes: [
                          {
                            author: { __typename: 'Bot', login: 'oc-bridge-for-signature-studio' },
                            body: `<!-- harness-v3:dispatch ${JSON.stringify({ target: 'pm', issue: 3002, mode: 'replenish', idempotency_key: 'pm:replenish:3002' })} -->`,
                            createdAt: new Date().toISOString(),
                          },
                        ],
                      },
                    },
                  ],
                },
              },
            },
          });
        }
        if (q.includes('pullRequests(states: [OPEN]')) {
          return Response.json({
            data: {
              repository: {
                pullRequests: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] },
              },
            },
          });
        }
        if (q.includes('is:closed -status:Done')) {
          return Response.json({
            data: {
              node: { items: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] } },
            },
          });
        }
        return Response.json({
          data: {
            repository: {
              issue: { blockedBy: { pageInfo: { hasNextPage: false }, nodes: [null] } },
            },
          },
        });
      },
      async () => {
        const snap = await fetchBoardSnapshot('tok', { used: 0, limit: 20 });
        assert.deepEqual(
          snap.openIssues[0].openBlockedBy,
          [2400],
          'unreadable null blockedBy node on dependent #2400 must fail closed and never appear unblocked',
        );
        const held = reconcileIssue(snap.openIssues[0], {
          trigger: 'blocker.closed',
          killSwitch: false,
          nowMs: 1_765_000_000_000,
        });
        assert.equal(held.desiredStatus, 'Backlog');
        assert.deepEqual(held.effects, [], 'dependent #2400 with unreadable blockedBy must never dispatch worker');
        assert.deepEqual(
          snap.closedNeedsDone.map((c) => c.issueNumber),
          [3001],
          'recentClosedIssues must include already-Done unreplenished #3001 and skip already-replenished #3002',
        );
      },
    );

    // fetchBoardSnapshot hydrates truncated PR checkRuns via REST /check-runs within budget
    let boardRestChecksFetched = 0;
    await withMockFetch(
      async (url, init) => {
        const u = String(url);
        if (u.includes(`/commits/${SHA}/check-runs`)) {
          boardRestChecksFetched++;
          return Response.json({
            total_count: 2,
            check_runs: [
              { id: 1, name: BRIDGE_CONFIG.requiredTier0CheckName, status: 'completed', conclusion: 'success' },
              { id: 2, name: 'Tier-1 E2E (smoke-dpr1)', status: 'completed', conclusion: 'success' },
            ],
          });
        }
        const q = String(JSON.parse(String(init.body)).query ?? '');
        if (q.includes('issues(states: [OPEN]')) {
          return Response.json({
            data: {
              repository: {
                issues: {
                  pageInfo: { hasNextPage: false, endCursor: null },
                  nodes: [
                    {
                      id: 'I_400',
                      number: 400,
                      state: 'OPEN',
                      body: 'Task',
                      author: { __typename: 'User', login: 'pycabbage' },
                      issueType: { name: 'Task' },
                      labels: { pageInfo: { hasNextPage: false }, nodes: [] },
                      blockedBy: { pageInfo: { hasNextPage: false }, nodes: [] },
                      projectItems: { nodes: [] },
                      comments: { totalCount: 0, nodes: [] },
                    },
                  ],
                },
              },
            },
          });
        }
        if (q.includes('pullRequests(states: [OPEN]')) {
          return Response.json({
            data: {
              repository: {
                pullRequests: {
                  pageInfo: { hasNextPage: false, endCursor: null },
                  nodes: [
                    {
                      number: 9400,
                      isDraft: false,
                      headRefName: 'agent/issue-400',
                      headRefOid: SHA,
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
                      commits: {
                        nodes: [
                          {
                            commit: {
                              statusCheckRollup: {
                                contexts: {
                                  pageInfo: { hasNextPage: true },
                                  nodes: [],
                                },
                              },
                            },
                          },
                        ],
                      },
                    },
                  ],
                },
              },
            },
          });
        }
        if (q.includes('is:closed -status:Done')) {
          return Response.json({
            data: { node: { items: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] } } },
          });
        }
        return Response.json({});
      },
      async () => {
        const snap = await fetchBoardSnapshot('tok', { used: 0, limit: 20 });
        assert.equal(boardRestChecksFetched, 1, 'fetchBoardSnapshot must hydrate truncated PR checkRuns via REST');
        assert.equal(snap.openIssues[0].openPr.checkRunsTruncated, false);
        assert.equal(snap.openIssues[0].openPr.checkRuns.length, 2);
      },
    );

    // fetchBoardSnapshot hydrates truncated Issue (>15) and agent PR (>10) comment threads budget-aware,
    // and keeps commentsTruncated=true fail-closed when budget is exhausted!
    const mkBoardWithLongThreads = async (budgetObj) => {
      const restCommentFetches = [];
      const snap = await withMockFetch(
        async (url, init) => {
          const u = String(url);
          if (u.includes('/issues/401/comments')) {
            restCommentFetches.push(401);
            return Response.json(
              Array.from({ length: 20 }, (_, idx) => ({
                id: idx + 1,
                user: { login: 'pycabbage', type: 'User' },
                body: `issue comment ${idx + 1}`,
                created_at: new Date(1_765_000_000_000 + idx * 1000).toISOString(),
              })),
            );
          }
          if (u.includes('/issues/9401/comments')) {
            restCommentFetches.push(9401);
            return Response.json(
              Array.from({ length: 14 }, (_, idx) => ({
                id: idx + 1,
                user: { login: BOT_LOGINS.bridge, type: 'Bot' },
                body: `pr comment ${idx + 1}`,
                created_at: new Date(1_765_000_000_000 + idx * 1000).toISOString(),
              })),
            );
          }
          const q = String(JSON.parse(String(init.body)).query ?? '');
          if (q.includes('issues(states: [OPEN]')) {
            return Response.json({
              data: {
                repository: {
                  issues: {
                    pageInfo: { hasNextPage: false, endCursor: null },
                    nodes: [
                      {
                        id: 'I_401',
                        number: 401,
                        state: 'OPEN',
                        body: 'Task with 20 comments',
                        author: { __typename: 'User', login: 'pycabbage' },
                        issueType: { name: 'Task' },
                        labels: { pageInfo: { hasNextPage: false }, nodes: [] },
                        blockedBy: { pageInfo: { hasNextPage: false }, nodes: [] },
                        projectItems: { nodes: [] },
                        comments: {
                          totalCount: 20,
                          nodes: Array.from({ length: 15 }, (_, idx) => ({
                            author: { __typename: 'User', login: 'pycabbage' },
                            body: `partial ${idx}`,
                            createdAt: new Date(1_765_000_000_000 + idx * 1000).toISOString(),
                          })),
                        },
                      },
                    ],
                  },
                },
              },
            });
          }
          if (q.includes('pullRequests(states: [OPEN]')) {
            return Response.json({
              data: {
                repository: {
                  pullRequests: {
                    pageInfo: { hasNextPage: false, endCursor: null },
                    nodes: [
                      {
                        number: 9401,
                        isDraft: false,
                        headRefName: 'agent/issue-401',
                        headRefOid: SHA,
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
                        comments: {
                          totalCount: 14,
                          nodes: Array.from({ length: 10 }, (_, idx) => ({
                            author: { __typename: 'Bot', login: 'oc-bridge-for-signature-studio' },
                            body: `pr partial ${idx}`,
                            createdAt: new Date(1_765_000_000_000 + idx * 1000).toISOString(),
                          })),
                        },
                        commits: { nodes: [] },
                      },
                    ],
                  },
                },
              },
            });
          }
          if (q.includes('is:closed -status:Done')) {
            return Response.json({
              data: { node: { items: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] } } },
            });
          }
          return Response.json({});
        },
        () => fetchBoardSnapshot('tok', budgetObj),
      );
      return { snap, restCommentFetches };
    };
    const hydratedBoard = await mkBoardWithLongThreads({ used: 0, limit: 25 });
    assert.deepEqual(
      hydratedBoard.restCommentFetches.sort((a, b) => a - b),
      [401, 9401],
      'fetchBoardSnapshot must hydrate >15 issue comments and >10 agent PR comments via REST',
    );
    assert.equal(hydratedBoard.snap.openIssues[0].commentsTruncated, false);
    assert.equal(hydratedBoard.snap.openIssues[0].comments.length, 20);
    assert.equal(hydratedBoard.snap.openIssues[0].openPr.commentsTruncated, false);
    assert.equal(hydratedBoard.snap.openIssues[0].openPr.comments.length, 14);

    // Tight budget (only enough for the 3 base GraphQL queries): skips REST hydration and stays fail-closed!
    const tightBoard = await mkBoardWithLongThreads({ used: 0, limit: 4 });
    assert.deepEqual(tightBoard.restCommentFetches, []);
    assert.equal(tightBoard.snap.openIssues[0].commentsTruncated, true);
    assert.equal(tightBoard.snap.openIssues[0].openPr.commentsTruncated, true);

    // fetchBoardSnapshot paginates >30 native blockedBy via fetchOpenBlockedBy when budget allows:
    // (a) 31 CLOSED native blockers -> openBlockedBy=[] (NOT held in Backlog; reconciles to worker launch!)
    // (b) 30 CLOSED + 1 OPEN native blocker (#31 on page 2) -> openBlockedBy=[31] (held in Backlog)
    // (c) budget exhausted OR fetchOpenBlockedBy error -> fail-closed sentinel openBlockedBy=[402]
    const runManyBlockersBoard = async ({
      page2State = 'CLOSED',
      budgetObj = { used: 0, limit: 20 },
      failPaged = false,
    }) => {
      let pagedBlockedByCalls = 0;
      const snap = await withMockFetch(
        async (_url, init) => {
          const parsed = JSON.parse(String(init.body ?? '{}'));
          const q = String(parsed.query ?? '');
          const vars = parsed.variables ?? {};
          if (q.includes('issues(states: [OPEN]')) {
            return Response.json({
              data: {
                repository: {
                  issues: {
                    pageInfo: { hasNextPage: false, endCursor: null },
                    nodes: [
                      {
                        id: 'I_402',
                        number: 402,
                        state: 'OPEN',
                        body: 'Task with 31 native blockers',
                        author: { __typename: 'User', login: 'pycabbage' },
                        issueType: { name: 'Task' },
                        labels: { pageInfo: { hasNextPage: false }, nodes: [] },
                        blockedBy: {
                          pageInfo: { hasNextPage: true },
                          nodes: Array.from({ length: 30 }, (_, idx) => ({
                            number: idx + 1,
                            state: 'CLOSED',
                          })),
                        },
                        projectItems: {
                          nodes: [
                            {
                              id: 'PVTI_402',
                              project: { id: BRIDGE_CONFIG.projectId },
                              fieldValueByName: { name: 'Ready' },
                            },
                          ],
                        },
                        comments: { totalCount: 0, nodes: [] },
                      },
                    ],
                  },
                },
              },
            });
          }
          if (q.includes('blockedBy(first: 50')) {
            pagedBlockedByCalls++;
            if (failPaged) {
              return Response.json({ errors: [{ message: 'transient blockedBy error' }] });
            }
            if (!vars.cursor) {
              return Response.json({
                data: {
                  repository: {
                    issue: {
                      blockedBy: {
                        pageInfo: { hasNextPage: true, endCursor: 'bb_p2' },
                        nodes: Array.from({ length: 30 }, (_, idx) => ({
                          number: idx + 1,
                          state: 'CLOSED',
                        })),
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
                      nodes: [{ number: 31, state: page2State }],
                    },
                  },
                },
              },
            });
          }
          if (q.includes('pullRequests(states: [OPEN]')) {
            return Response.json({
              data: {
                repository: {
                  pullRequests: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] },
                },
              },
            });
          }
          if (q.includes('is:closed -status:Done')) {
            return Response.json({
              data: { node: { items: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] } } },
            });
          }
          return Response.json({});
        },
        () => fetchBoardSnapshot('tok', budgetObj),
      );
      return { snap, pagedBlockedByCalls };
    };
    const all31Closed = await runManyBlockersBoard({ page2State: 'CLOSED' });
    assert.equal(all31Closed.pagedBlockedByCalls, 2);
    assert.deepEqual(
      all31Closed.snap.openIssues[0].openBlockedBy,
      [],
      '31 CLOSED native blockers must NOT hold an open trusted Task in Backlog',
    );
    const plan31Closed = reconcileIssue(all31Closed.snap.openIssues[0], {
      trigger: 'cron',
      killSwitch: false,
      nowMs: 1_765_000_000_000,
    });
    assert.equal(plan31Closed.desiredStatus, 'In progress');
    assert.equal(
      plan31Closed.effects.some((e) => e.kind === 'dispatch-worker'),
      true,
      'Task with 31 CLOSED native blockers must launch worker instead of being held',
    );

    const open31st = await runManyBlockersBoard({ page2State: 'OPEN' });
    assert.deepEqual(
      open31st.snap.openIssues[0].openBlockedBy,
      [31],
      '31st OPEN native blocker must keep Task blocked',
    );

    const tightBlocked = await runManyBlockersBoard({ budgetObj: { used: 0, limit: 4 } });
    assert.equal(tightBlocked.pagedBlockedByCalls, 0);
    assert.deepEqual(
      tightBlocked.snap.openIssues[0].openBlockedBy,
      [402],
      'exhausted budget with >30 native blockers must fail closed with self-entry sentinel',
    );

    const erroredBlocked = await runManyBlockersBoard({ failPaged: true });
    assert.deepEqual(
      erroredBlocked.snap.openIssues[0].openBlockedBy,
      [402],
      'fetchOpenBlockedBy error with >30 native blockers must fail closed with self-entry sentinel',
    );

    await withMockFetch(
      async (_url, init) => {
        const q = String(JSON.parse(String(init.body)).query ?? '');
        if (q.includes('issue(number: $num)')) {
          return Response.json({
            data: {
              repository: {
                issue: {
                  id: 'I_2400',
                  number: 2400,
                  state: 'OPEN',
                  stateReason: null,
                  body: 'Dependent',
                  author: { __typename: 'User', login: 'pycabbage' },
                  issueType: { name: 'Task' },
                  labels: { pageInfo: { hasNextPage: false }, nodes: [] },
                  blockedBy: { pageInfo: { hasNextPage: false }, nodes: [null] },
                  projectItems: { nodes: [] },
                  comments: { totalCount: 0, nodes: [] },
                },
                pullRequests: { nodes: [] },
              },
            },
          });
        }
        return Response.json({
          data: {
            repository: {
              issue: {
                blockedBy: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [null] },
              },
            },
          },
        });
      },
      async () => {
        await assert.rejects(
          () => fetchLiveIssueSnapshot('tok', 2400),
          /null|unreadable/i,
          'fetchLiveIssueSnapshot must fail closed on null blockedBy node',
        );
      },
    );
  });

  it('executeEffects guards dispatch-worker against live queued PRs (QUEUED and UNMERGEABLE) and uses 1-mutation Project status update when projectItemId known', async () => {
    for (const mqState of ['QUEUED', 'UNMERGEABLE']) {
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
                        mergeQueueEntry: { position: 2, state: mqState },
                      },
                    ],
                  },
                },
              },
            });
          }
          return Response.json({
            data: { updateProjectV2ItemFieldValue: { projectV2Item: { id: 'PVTI_1' } } },
          });
        },
        async () => {
          // Verify real policy.ts emission order (dispatch-worker strictly BEFORE set-project-status)
          // and feed those exact effects into executeEffects so any trailing 'In progress' overwrite fails!
          const launchPlan = reconcileIssue(
            {
              issueNumber: 101,
              nodeId: 'I_101',
              state: 'OPEN',
              stateReason: null,
              isTask: true,
              authorTrusted: true,
              hasNeedsOwnerLabel: false,
              openBlockedBy: [],
              projectItemId: 'PVTI_1',
              projectStatus: 'Ready',
              comments: [],
              openPr: null,
            },
            { trigger: 'issue.opened', killSwitch: false, nowMs: 1_765_000_000_000 },
          );
          assert.deepEqual(
            launchPlan.effects.map((e) => e.kind),
            ['dispatch-worker', 'set-project-status'],
            'policy.ts must emit dispatch-worker before set-project-status so MQ interception rewrites status',
          );
          const res = await executeEffects('tok', {}, launchPlan.effects);
          assert.equal(
            res.interceptedByMq,
            true,
            `executeEffects must intercept dispatch-worker for MQ state ${mqState}`,
          );
          assert.equal(
            calls.some((c) => c.u.includes('/comments')),
            false,
            `must not post dispatch comment when PR is in Merge Queue (${mqState})`,
          );
          assert.equal(
            calls.some((c) => String(c.body?.query).includes('addProjectV2ItemById')),
            false,
          );
          const statusWrites = calls
            .filter((c) => String(c.body?.query).includes('updateProjectV2ItemFieldValue'))
            .map((c) => c.body.variables.option);
          assert.deepEqual(
            statusWrites,
            [BRIDGE_CONFIG.statusOptions['In review']],
            `queued PR (${mqState}) interception must write strictly ["In review"] and never emit "In progress"`,
          );
        },
      );
    }

    await withMockFetch(
      async () => Response.json({ data: { repository: { pullRequests: { nodes: [] } } } }),
      async () => {
        assert.equal(await fetchQueuedAgentPr('tok', 101), null);
      },
    );

    // Unqueued dispatch-worker (and re-dispatch after PR leaves Merge Queue) posts exactly one
    // harness dispatch comment on /issues/<N>/comments parseable by tools/harness/dispatch.mjs!
    const unqueuedCalls = [];
    await withMockFetch(
      async (url, init) => {
        const u = String(url);
        const body = init?.body ? JSON.parse(String(init.body)) : null;
        unqueuedCalls.push({ method: init?.method ?? 'GET', u, body });
        if (u.includes('/graphql') && String(body?.query).includes('mergeQueueEntry')) {
          return Response.json({ data: { repository: { pullRequests: { nodes: [] } } } });
        }
        if (u.includes('/graphql') && String(body?.query).includes('comments(last: 100)')) {
          return Response.json({ data: { repository: { issue: { comments: { nodes: [] } } } } });
        }
        if (u.includes('/graphql') && String(body?.query).includes('updateProjectV2ItemFieldValue')) {
          return Response.json({
            data: { updateProjectV2ItemFieldValue: { projectV2Item: { id: 'PVTI_2252' } } },
          });
        }
        return Response.json({ id: 777 });
      },
      async () => {
        const res = await executeEffects('tok', {}, [
          {
            kind: 'dispatch-worker',
            issueNumber: 2252,
            attempt: 21,
            modelTier: 'primary',
            reason: 'merge-conflict',
            idempotencyKey: 'worker:2252:21',
          },
          {
            kind: 'set-project-status',
            issueNumber: 2252,
            status: 'In progress',
            nodeId: 'I_2252',
            projectItemId: 'PVTI_2252',
          },
        ]);
        assert.equal(res.interceptedByMq, false);
        assert.equal(res.completedCount, 2);
        const commentPosts = unqueuedCalls.filter(
          (c) => c.method === 'POST' && c.u.endsWith(`/repos/${BRIDGE_CONFIG.repoFull}/issues/2252/comments`),
        );
        assert.equal(commentPosts.length, 1);
        const parsed = parseDispatch({
          action: 'created',
          issue: { number: 2252 },
          comment: {
            user: { login: BOT_LOGINS.bridge, type: 'Bot' },
            body: commentPosts[0].body.body,
          },
        });
        assert.equal(parsed.ok, true);
        assert.equal(parsed.outputs.target, 'worker');
        assert.equal(parsed.outputs.idempotency_key, 'worker:2252:21');
        const statusCall = unqueuedCalls.find((c) => String(c.body?.query).includes('updateProjectV2ItemFieldValue'));
        assert.equal(statusCall.body.variables.option, BRIDGE_CONFIG.statusOptions['In progress']);
      },
    );

    // Concurrent webhook + cron idempotency guard: if worker:2252:21 was already posted by oc-bridge
    // (even as the 350th comment on a long thread!), GraphQL comments(last: 100) detects it in 1 subrequest
    // and executeEffects MUST skip posting a duplicate dispatch comment!
    const dupWorkerPosts = [];
    let commentsLast100Queried = false;
    await withMockFetch(
      async (url, init) => {
        const u = String(url);
        const method = init?.method ?? 'GET';
        if (u.includes('/graphql')) {
          const q = String(JSON.parse(String(init.body)).query ?? '');
          if (q.includes('comments(last: 100)')) {
            commentsLast100Queried = true;
            return Response.json({
              data: {
                repository: {
                  issue: {
                    comments: {
                      nodes: [
                        ...Array.from({ length: 99 }, (_, idx) => ({
                          author: { __typename: 'User', login: 'pycabbage' },
                          body: `comment #${251 + idx}`,
                        })),
                        {
                          author: { __typename: 'Bot', login: 'oc-bridge-for-signature-studio' },
                          body: `<!-- harness-v3:dispatch ${JSON.stringify({ target: 'worker', issue: 2252, attempt: 21, model_tier: 'primary', reason: 'merge-conflict', idempotency_key: 'worker:2252:21' })} -->`,
                        },
                      ],
                    },
                  },
                },
              },
            });
          }
          return Response.json({ data: { repository: { pullRequests: { nodes: [] } } } });
        }
        if (method === 'POST' && u.endsWith('/issues/2252/comments')) {
          dupWorkerPosts.push(u);
          return Response.json({ id: 501 });
        }
        return Response.json({});
      },
      async () => {
        await executeEffects('tok', {}, [
          {
            kind: 'dispatch-worker',
            issueNumber: 2252,
            attempt: 21,
            modelTier: 'primary',
            reason: 'merge-conflict',
            idempotencyKey: 'worker:2252:21',
          },
        ]);
        assert.equal(commentsLast100Queried, true, 'hasExistingDispatchKey must query GraphQL comments(last: 100)');
        assert.equal(dupWorkerPosts.length, 0, 'pre-POST idempotency check must suppress duplicate worker:2252:21');
      },
    );

    // Backward-paginated pre-POST dedup on dispatch-pm: even when pm:replenish:2252 sits on an earlier
    // GraphQL page (>100 newer comments), executeEffects finds it via before:$cursor and suppresses re-posting!
    const dupPmPosts = [];
    let pmBackPages = 0;
    await withMockFetch(
      async (url, init) => {
        const u = String(url);
        const method = init?.method ?? 'GET';
        if (u.includes('/graphql')) {
          const parsed = JSON.parse(String(init.body));
          const q = String(parsed.query ?? '');
          if (q.includes('comments(last: 100')) {
            pmBackPages++;
            if (!parsed.variables?.cursor) {
              return Response.json({
                data: {
                  repository: {
                    issue: {
                      comments: {
                        pageInfo: { hasPreviousPage: true, startCursor: 'cur-prev-1' },
                        nodes: [{ author: { __typename: 'User', login: 'pycabbage' }, body: 'recent' }],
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
                    comments: {
                      pageInfo: { hasPreviousPage: false, startCursor: null },
                      nodes: [
                        {
                          author: { __typename: 'Bot', login: 'oc-bridge-for-signature-studio' },
                          body: `<!-- harness-v3:dispatch ${JSON.stringify({ target: 'pm', issue: 2252, mode: 'replenish', idempotency_key: 'pm:replenish:2252' })} -->`,
                        },
                      ],
                    },
                  },
                },
              },
            });
          }
        }
        if (method === 'POST' && u.endsWith('/issues/2252/comments')) {
          dupPmPosts.push(u);
          return Response.json({ id: 502 });
        }
        return Response.json({});
      },
      async () => {
        await executeEffects('tok', {}, [
          {
            kind: 'dispatch-pm',
            mode: 'replenish',
            triggerIssue: 2252,
            idempotencyKey: 'pm:replenish:2252',
          },
        ]);
        assert.equal(pmBackPages, 2, 'hasExistingDispatchKey must paginate backwards via before:$cursor');
        assert.equal(dupPmPosts.length, 0, 'duplicate pm:replenish:2252 on older page must be suppressed');
      },
    );

    // close-orphan-pr verifies live linked issue state before closing: refuses to close if live issue is OPEN,
    // and suppresses orphan comment when suppressComment=true (kill-switch ON)!
    let liveState = 'open';
    const closedOrphans = [];
    const orphanComments = [];
    await withMockFetch(
      async (url, init) => {
        const u = String(url);
        const method = init?.method ?? 'GET';
        if (method === 'GET' && u.endsWith('/issues/204')) {
          return Response.json({ number: 204, state: liveState });
        }
        if (u.includes('/graphql')) {
          const parsed = JSON.parse(String(init.body));
          if (String(parsed.query ?? '').includes('issueOrPullRequest')) {
            return Response.json({
              data: {
                repository: {
                  issueOrPullRequest: {
                    comments: {
                      pageInfo: { hasPreviousPage: false, startCursor: null },
                      nodes: orphanComments.map((body) => ({ body })),
                    },
                  },
                },
              },
            });
          }
        }
        if (method === 'POST' && u.includes('/issues/904/comments')) {
          orphanComments.push(JSON.parse(String(init.body)).body);
          return Response.json({ id: 1 });
        }
        if (method === 'PATCH' && u.endsWith('/pulls/904')) {
          closedOrphans.push(904);
          return Response.json({ state: 'closed' });
        }
        return Response.json({ id: 1 });
      },
      async () => {
        await executeEffects('tok', {}, [
          { kind: 'close-orphan-pr', issueNumber: 204, prNumber: 904, headRef: 'agent/issue-204' },
        ]);
        assert.deepEqual(closedOrphans, [], 'must never close PR when live linked issue is still open');

        liveState = 'closed';
        await executeEffects('tok', {}, [
          {
            kind: 'close-orphan-pr',
            issueNumber: 204,
            prNumber: 904,
            headRef: 'agent/issue-204',
            suppressComment: true,
          },
        ]);
        assert.deepEqual(closedOrphans, [904], 'closes orphan PR once live linked issue is confirmed closed');
        assert.equal(orphanComments.length, 0, 'suppressComment=true (killSwitch ON) skips orphan comment POST');

        await executeEffects('tok', {}, [
          { kind: 'close-orphan-pr', issueNumber: 204, prNumber: 904, headRef: 'agent/issue-204' },
        ]);
        assert.equal(orphanComments.length, 1);

        // Repeat close-orphan-pr after marker already exists -> newest-first GraphQL dedup suppresses duplicate comment!
        await executeEffects('tok', {}, [
          { kind: 'close-orphan-pr', issueNumber: 204, prNumber: 904, headRef: 'agent/issue-204' },
        ]);
        assert.equal(orphanComments.length, 1, 'close-orphan-pr must not duplicate orphan comment once marker exists');
      },
    );

    // notifyUnblockRetryDelayed scans newest-first via GraphQL issueOrPullRequest (handles >200 comments!)
    // and fails closed (suppresses posting) when comment history stays truncated after maxPages!
    const delayedPosts = [];
    let truncFlag = true;
    await withMockFetch(
      async (url, init) => {
        const u = String(url);
        if (u.includes('/graphql')) {
          const parsed = JSON.parse(String(init.body));
          if (String(parsed.query ?? '').includes('issueOrPullRequest')) {
            return Response.json({
              data: {
                repository: {
                  issueOrPullRequest: {
                    comments: {
                      pageInfo: { hasPreviousPage: truncFlag, startCursor: truncFlag ? 'older-cur' : null },
                      nodes: delayedPosts.map((body) => ({ body })),
                    },
                  },
                },
              },
            });
          }
        }
        if (init?.method === 'POST' && u.endsWith('/issues/2521/comments')) {
          delayedPosts.push(JSON.parse(String(init.body)).body);
          return Response.json({ id: delayedPosts.length });
        }
        return Response.json({});
      },
      async () => {
        // When older pages remain truncated beyond maxPages -> fail closed (0 duplicate posts!)
        const postedUnderTrunc = await notifyUnblockRetryDelayed('tok', 2521, 'outage');
        assert.equal(
          postedUnderTrunc,
          false,
          'notifyUnblockRetryDelayed must fail closed when comments stay truncated',
        );
        assert.equal(delayedPosts.length, 0);

        // When readable -> posts strictly once and deduplicates subsequent retries newest-first!
        truncFlag = false;
        assert.equal(await notifyUnblockRetryDelayed('tok', 2521, 'outage'), true);
        assert.equal(delayedPosts.length, 1);
        assert.equal(await notifyUnblockRetryDelayed('tok', 2521, 'outage'), false);
        assert.equal(delayedPosts.length, 1);
      },
    );
  });
});
