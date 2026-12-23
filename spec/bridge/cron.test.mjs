import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { describe, it } from 'node:test';
import { BOT_LOGINS, BRIDGE_CONFIG, CRON_LIMITS, FSM_THRESHOLDS } from '../../pm-work/project-bridge/src/config.ts';
import { clearTokenCache, ghRest, SubrequestBudgetError } from '../../pm-work/project-bridge/src/github.ts';
import { createMemoryKv, installCloudflareShim } from './_helpers.mjs';

installCloudflareShim();
const { handleScheduled, isKillSwitchEnabled } = await import('../../pm-work/project-bridge/src/cron.ts');

const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const TEST_PEM = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();

const T0 = 1_765_000_000_000;
const SHA = 'a'.repeat(40);

const makeIssue = (overrides = {}) => ({
  issueNumber: 101,
  nodeId: 'I_101',
  state: 'OPEN',
  stateReason: null,
  isTask: true,
  authorTrusted: true,
  hasNeedsOwnerLabel: false,
  openBlockedBy: [],
  projectItemId: 'PVTI_101',
  projectStatus: 'Backlog',
  comments: [],
  commentsTruncated: false,
  isClientErrorTriage: false,
  openPr: null,
  ...overrides,
});

describe('cron.ts (L-140 pure stateless live-GitHub reconciler, <= 40 subrequests)', () => {
  it('fails closed when KILL_SWITCH_KV is missing, throws, or enabled — strictly zero writes to KILL_SWITCH_KV', async () => {
    assert.equal(await isKillSwitchEnabled({}), true);
    assert.equal(
      await isKillSwitchEnabled({
        KILL_SWITCH_KV: {
          async get() {
            throw new Error('kv down');
          },
        },
      }),
      true,
    );
    const ksKv = createMemoryKv({ agent_kill_switch: 'on' });
    const paused = await handleScheduled(
      { cron: '*/2 * * * *' },
      {
        GITHUB_APP_ID: '1',
        GITHUB_APP_INSTALLATION_ID: '2',
        GITHUB_APP_PRIVATE_KEY: TEST_PEM,
        GITHUB_WEBHOOK_SECRET: 's',
        KILL_SWITCH_KV: ksKv,
      },
      { nowMs: T0 },
    );
    assert.equal(paused.killSwitch, true);
    assert.equal(paused.skipped, true);
    assert.equal(ksKv.writes.length, 0);
    assert.equal(ksKv.deletes.length, 0);
  });

  it('enforces ADR-002 exact >180m boundary (0 recoveries at exact 180m, recovers at 180m+1ms), closed pm replenish, non-starving Dependabot sweep, and client-error-drain recovery', async () => {
    const ksKv = createMemoryKv({ agent_kill_switch: 'off' });
    const env = {
      GITHUB_APP_ID: '123',
      GITHUB_APP_INSTALLATION_ID: '456',
      GITHUB_APP_PRIVATE_KEY: TEST_PEM,
      GITHUB_WEBHOOK_SECRET: 'wh',
      KILL_SWITCH_KV: ksKv,
    };

    const statusUpdates = [];
    const postedComments = [];
    const prevFetch = globalThis.fetch;
    clearTokenCache();
    globalThis.fetch = async (url, init) => {
      const u = String(url);
      const method = init?.method ?? 'GET';
      const body = init?.body ? JSON.parse(String(init.body)) : null;
      if (u.includes('/access_tokens')) {
        return Response.json({ token: 'ghs_cron', expires_at: new Date(T0 + 3600_000).toISOString() });
      }
      if (u.includes('/graphql')) {
        const q = String(body?.query ?? '');
        if (q.includes('updateProjectV2ItemFieldValue')) {
          statusUpdates.push({ item: body.variables.item, option: body.variables.option });
          return Response.json({
            data: { updateProjectV2ItemFieldValue: { projectV2Item: { id: body.variables.item } } },
          });
        }
        if (q.includes('issue(number: $num)') && body.variables.num === 10) {
          return Response.json({
            data: {
              repository: {
                issue: {
                  id: 'I_10',
                  number: 10,
                  state: 'CLOSED',
                  stateReason: 'COMPLETED',
                  body: 'Task',
                  author: { __typename: 'User', login: 'pycabbage' },
                  issueType: { name: 'Task' },
                  labels: { pageInfo: { hasNextPage: false }, nodes: [] },
                  blockedBy: { pageInfo: { hasNextPage: false }, nodes: [] },
                  projectItems: {
                    nodes: [
                      {
                        id: 'PVTI_10',
                        project: { id: BRIDGE_CONFIG.projectId },
                        fieldValueByName: { name: 'In review' },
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
        if (q.includes('mergeQueueEntry')) {
          return Response.json({ data: { repository: { pullRequests: { nodes: [] } } } });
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
      if (method === 'GET' && u.includes('/issues/808/comments')) {
        return Response.json([]);
      }
      if (method === 'POST' && u.includes('/comments')) {
        postedComments.push({ u, body: body.body });
        return Response.json({ id: 1 });
      }
      if (method === 'GET' && /\/pulls\/9[123]\/files/.test(u)) {
        return Response.json([{ filename: 'pm-work/project-bridge/package.json', status: 'modified' }]);
      }
      if (method === 'GET' && u.includes('/pulls/99/files')) {
        return Response.json([{ filename: 'app/package.json', status: 'modified' }]);
      }
      return Response.json({});
    };

    try {
      const mkBoundaryBoard = (elapsedMs) => ({
        openIssuesTruncated: false,
        openPrsTruncated: false,
        closedNeedsDone: [],
        orphanAgentPrs: [],
        openIssues: [
          makeIssue({
            issueNumber: 204,
            projectItemId: 'PVTI_204',
            projectStatus: 'In progress',
            comments: [
              {
                authorLogin: BOT_LOGINS.bridge,
                body: `<!-- harness-v3:dispatch ${JSON.stringify({ target: 'worker', issue: 204, attempt: 1, model_tier: 'primary', idempotency_key: 'worker:204:1' })} -->`,
                createdAtMs: T0 - elapsedMs,
              },
            ],
          }),
        ],
        dependabotPrs: [],
      });

      // Exact 180m -> 0 recoveries (strict >180m per ADR-002)
      const atBoundary = await handleScheduled({ cron: '*/2 * * * *' }, env, {
        nowMs: T0,
        fetchSnapshot: async (_t, b) => {
          b.used += 2;
          return mkBoundaryBoard(FSM_THRESHOLDS.staleRecoveryMs);
        },
      });
      assert.deepEqual(atBoundary.reconciled.workersDispatched, []);

      // 180m + 1ms -> recovers cleanly
      const pastBoundary = await handleScheduled({ cron: '*/2 * * * *' }, env, {
        nowMs: T0,
        fetchSnapshot: async (_t, b) => {
          b.used += 2;
          return mkBoundaryBoard(FSM_THRESHOLDS.staleRecoveryMs + 1);
        },
      });
      assert.deepEqual(pastBoundary.reconciled.workersDispatched, [204]);

      // Full board: closed #10 -> Done + pm replenish; 3 disallowed Dependabot PRs (#91-#93) ahead of eligible #99
      // do NOT starve #99; pending client-error-drain on #808 is replayed automatically!
      const board = {
        openIssuesTruncated: false,
        openPrsTruncated: false,
        closedNeedsDone: [{ issueNumber: 10, nodeId: 'I_10', projectItemId: 'PVTI_10' }],
        orphanAgentPrs: [],
        openIssues: [
          makeIssue({ issueNumber: 201, projectItemId: 'PVTI_201', projectStatus: 'Ready', openBlockedBy: [999] }),
          makeIssue({
            issueNumber: 202,
            projectItemId: 'PVTI_202',
            projectStatus: 'Backlog',
            hasNeedsOwnerLabel: true,
          }),
          makeIssue({ issueNumber: 203, projectItemId: 'PVTI_203', projectStatus: 'Ready' }),
          makeIssue({
            issueNumber: 808,
            isTask: false,
            authorTrusted: false,
            isClientErrorTriage: true,
            comments: [
              {
                authorLogin: BOT_LOGINS.worker,
                body: '<!-- harness-v3:client-error-drain -->',
                createdAtMs: T0 - 10_000,
              },
            ],
          }),
        ],
        dependabotPrs: [91, 92, 93, 99].map((prNumber) => ({
          prNumber,
          headRef: `dependabot/npm_and_yarn/app/dep-${prNumber}`,
          headSha: SHA,
          baseRef: 'main',
          isDraft: false,
          changedFiles: 1,
          autoMergeEnabled: false,
          comments: [],
          checkRuns: [],
          checkRunsTruncated: false,
        })),
      };

      const res = await handleScheduled({ cron: '*/2 * * * *' }, env, {
        nowMs: T0,
        fetchSnapshot: async (_t, b) => {
          b.used += 3;
          return board;
        },
      });

      assert.deepEqual(res.reconciled.doneSynced, [10]);
      assert.deepEqual(res.reconciled.pmDispatched, [10]);
      assert.deepEqual(res.reconciled.workersDispatched, [203]);
      assert.deepEqual(res.reconciled.statusSynced, [201]);
      assert.deepEqual(res.reconciled.clientErrorRedrives, [808]);
      assert.deepEqual(res.dependabotSweep?.dispatched, [99], 'disallowed PRs #91-#93 must never starve eligible #99');
      assert.deepEqual(res.dependabotSweep?.disarmed, [91, 92, 93]);
      assert.ok(res.subrequestsUsed <= CRON_LIMITS.maxScheduledSubrequests);
      assert.equal(ksKv.writes.length, 0);
      assert.equal(
        statusUpdates.some((s) => s.item === 'PVTI_10' && s.option === BRIDGE_CONFIG.statusOptions.Done),
        true,
      );
      assert.equal(
        postedComments.some((c) => c.u.endsWith('/issues/10/comments') && c.body.includes('"mode":"replenish"')),
        true,
      );
    } finally {
      globalThis.fetch = prevFetch;
      clearTokenCache();
    }
  });

  it('strictly enforces MAX_SCHEDULED_SUBREQUESTS = 40 budget cap and ghRest retry-budget gating', async () => {
    const prevFetch = globalThis.fetch;
    try {
      // ghRest stops retrying when budget.limit would be exceeded
      let retryCalls = 0;
      globalThis.fetch = async () => {
        retryCalls++;
        return new Response('bad gateway', { status: 502 });
      };
      const tightBudget = { used: 0, limit: 2 };
      await assert.rejects(() => ghRest('tok', 'GET', '/repos/a/b/issues/1', undefined, true, tightBudget));
      assert.equal(retryCalls, 2);
      assert.equal(tightBudget.used, 2);

      // Zero-budget throws SubrequestBudgetError immediately before fetch
      const zeroBudget = { used: 2, limit: 2 };
      await assert.rejects(
        () => ghRest('tok', 'GET', '/repos/a/b/issues/1', undefined, true, zeroBudget),
        SubrequestBudgetError,
      );
      assert.equal(retryCalls, 2);

      // Full cron tick with 30 Ready issues never exceeds MAX_SCHEDULED_SUBREQUESTS=40
      const ksKv = createMemoryKv({ agent_kill_switch: 'off' });
      const env = {
        GITHUB_APP_ID: '123',
        GITHUB_APP_INSTALLATION_ID: '456',
        GITHUB_APP_PRIVATE_KEY: TEST_PEM,
        GITHUB_WEBHOOK_SECRET: 'wh',
        KILL_SWITCH_KV: ksKv,
      };
      let fetchCalls = 0;
      clearTokenCache();
      globalThis.fetch = async (url) => {
        fetchCalls++;
        const u = String(url);
        if (u.includes('/access_tokens')) {
          return Response.json({ token: 'ghs_cap', expires_at: new Date(T0 + 3600_000).toISOString() });
        }
        if (u.includes('/graphql')) {
          return Response.json({
            data: {
              repository: { pullRequests: { nodes: [] } },
              updateProjectV2ItemFieldValue: { projectV2Item: { id: 'PVTI' } },
            },
          });
        }
        return Response.json({ id: 1 });
      };

      const manyIssues = Array.from({ length: 30 }, (_, i) =>
        makeIssue({ issueNumber: 300 + i, projectItemId: `PVTI_${300 + i}`, projectStatus: 'Ready' }),
      );
      const res = await handleScheduled({ cron: '*/2 * * * *' }, env, {
        nowMs: T0,
        fetchSnapshot: async (_tok, budget) => {
          budget.used += 5;
          return {
            openIssuesTruncated: false,
            openPrsTruncated: false,
            closedNeedsDone: [],
            orphanAgentPrs: [],
            openIssues: manyIssues,
            dependabotPrs: [],
          };
        },
      });
      assert.ok(res.subrequestsUsed <= CRON_LIMITS.maxScheduledSubrequests);
      assert.ok(fetchCalls + 1 <= CRON_LIMITS.maxScheduledSubrequests);
      assert.equal(res.budgetExhausted, true);
    } finally {
      globalThis.fetch = prevFetch;
      clearTokenCache();
    }
  });
});
