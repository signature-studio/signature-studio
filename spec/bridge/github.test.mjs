import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { BOT_LOGINS, BRIDGE_CONFIG } from '../../pm-work/project-bridge/src/config.ts';
import {
  fetchAllIssueComments,
  fetchCommitCheckRuns,
  fetchOpenBlockedBy,
  hasOcPmApproval,
  inspectCommitChecks,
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
});
