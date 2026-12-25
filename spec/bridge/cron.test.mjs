import assert from 'node:assert/strict';
import { createHmac, generateKeyPairSync } from 'node:crypto';
import { describe, it } from 'node:test';
import { BOT_LOGINS, BRIDGE_CONFIG, CRON_LIMITS, FSM_THRESHOLDS } from '../../pm-work/project-bridge/src/config.ts';
import { clearTokenCache, ghRest, SubrequestBudgetError } from '../../pm-work/project-bridge/src/github.ts';
import { reconcileIssue } from '../../pm-work/project-bridge/src/policy.ts';
import { createMemoryKv, installCloudflareShim } from './_helpers.mjs';

installCloudflareShim();
const { handleScheduled, isKillSwitchEnabled } = await import('../../pm-work/project-bridge/src/cron.ts');
const { app } = await import('../../pm-work/project-bridge/src/index.ts');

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
        if (q.includes('blocking(first: 50')) {
          return Response.json({
            data: {
              repository: { issue: { blocking: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] } } },
            },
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
        closedIssuesTruncated: false,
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
          authorLogin: BOT_LOGINS.dependabot,
          headRepoFullName: BRIDGE_CONFIG.repoFull,
          baseRepoFullName: BRIDGE_CONFIG.repoFull,
          headRef: `dependabot/npm_and_yarn/app/dep-${prNumber}`,
          headSha: SHA,
          baseRef: 'main',
          isDraft: false,
          changedFiles: 1,
          autoMergeEnabled: false,
          comments: [],
          commentsTruncated: false,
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
      await assert.rejects(() => ghRest('tok', 'GET', '/repos/a/b/issues/1', undefined, true, tightBudget), /502/);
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

  it('skips auto-merge-enabled & draft Dependabot PRs, prevents starvation past >10 terminal/dispatched PRs, recovers closed replenish before Done, and skips truncated refreshes', async () => {
    const ksKv = createMemoryKv({ agent_kill_switch: 'off' });
    const env = {
      GITHUB_APP_ID: '123',
      GITHUB_APP_INSTALLATION_ID: '456',
      GITHUB_APP_PRIVATE_KEY: TEST_PEM,
      GITHUB_WEBHOOK_SECRET: 'wh',
      KILL_SWITCH_KV: ksKv,
    };

    const fetchedFilesPrs = [];
    const statusUpdates = [];
    let failFirstReplenish = true;
    const prevFetch = globalThis.fetch;
    clearTokenCache();
    globalThis.fetch = async (url, init) => {
      const u = String(url);
      const method = init?.method ?? 'GET';
      const body = init?.body ? JSON.parse(String(init.body)) : null;
      if (u.includes('/access_tokens')) {
        return Response.json({ token: 'ghs_edge', expires_at: new Date(T0 + 3600_000).toISOString() });
      }
      if (u.includes('/graphql')) {
        const q = String(body?.query ?? '');
        if (q.includes('updateProjectV2ItemFieldValue')) {
          statusUpdates.push(body.variables.item);
          return Response.json({
            data: { updateProjectV2ItemFieldValue: { projectV2Item: { id: body.variables.item } } },
          });
        }
        if (q.includes('blocking(first: 50')) {
          return Response.json({
            data: {
              repository: { issue: { blocking: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] } } },
            },
          });
        }
        if (q.includes('issue(number: $num)') && body.variables.num === 11) {
          return Response.json({
            data: {
              repository: {
                issue: {
                  id: 'I_11',
                  number: 11,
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
                        id: 'PVTI_11',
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
        if (q.includes('issue(number: $num)') && body.variables.num === 55) {
          return Response.json({
            data: {
              repository: {
                issue: {
                  id: 'I_55',
                  number: 55,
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
                        id: 'PVTI_55',
                        project: { id: BRIDGE_CONFIG.projectId },
                        fieldValueByName: { name: 'Ready' },
                      },
                    ],
                  },
                  comments: { totalCount: 2000, nodes: [] },
                },
                pullRequests: { nodes: [] },
              },
            },
          });
        }
        return Response.json({ data: { repository: { pullRequests: { nodes: [] } } } });
      }
      if (method === 'GET' && u.includes('/issues/55/comments')) {
        return Response.json(Array.from({ length: 100 }, (_, i) => ({ id: i + 1, body: `m${i}` })));
      }
      if (method === 'GET' && /\/pulls\/(\d+)\/files/.test(u)) {
        const m = /\/pulls\/(\d+)\/files/.exec(u);
        fetchedFilesPrs.push(Number(m[1]));
        return Response.json([{ filename: 'app/package.json', status: 'modified' }]);
      }
      if (method === 'POST' && u.endsWith('/issues/11/comments')) {
        if (failFirstReplenish) {
          failFirstReplenish = false;
          return new Response('temporary outage', { status: 503 });
        }
        return Response.json({ id: 1 });
      }
      return Response.json({ id: 1 });
    };

    try {
      // 12 already-dispatched / fatal / auto-merge / draft PRs sit ahead of eligible #999:
      // in-memory fast-paths cost 0 API inspect slots so #999 MUST still be dispatched!
      const alreadyDispatched = Array.from({ length: 12 }, (_, i) => ({
        prNumber: 600 + i,
        authorLogin: BOT_LOGINS.dependabot,
        headRepoFullName: BRIDGE_CONFIG.repoFull,
        baseRepoFullName: BRIDGE_CONFIG.repoFull,
        headRef: `dependabot/npm_and_yarn/app/old-${i}`,
        headSha: SHA,
        baseRef: 'main',
        isDraft: false,
        changedFiles: 1,
        autoMergeEnabled: false,
        comments: [
          {
            authorLogin: BOT_LOGINS.bridge,
            body: `<!-- harness-v3:dispatch ${JSON.stringify({ target: 'dependabot-ci', pr: 600 + i, head_sha: SHA, idempotency_key: `dependabot:ci:${600 + i}:${SHA}` })} -->`,
            createdAtMs: T0 - 60_000,
          },
        ],
        commentsTruncated: false,
        checkRuns: [],
        checkRunsTruncated: false,
      }));
      const depList = [
        {
          prNumber: 2223,
          authorLogin: BOT_LOGINS.dependabot,
          headRepoFullName: BRIDGE_CONFIG.repoFull,
          baseRepoFullName: BRIDGE_CONFIG.repoFull,
          headRef: 'dependabot/npm_and_yarn/app/auto-merged',
          headSha: SHA,
          baseRef: 'main',
          isDraft: false,
          changedFiles: 1,
          autoMergeEnabled: true,
          comments: [],
          commentsTruncated: false,
          checkRuns: [],
          checkRunsTruncated: false,
        },
        {
          prNumber: 2224,
          authorLogin: BOT_LOGINS.dependabot,
          headRepoFullName: BRIDGE_CONFIG.repoFull,
          baseRepoFullName: BRIDGE_CONFIG.repoFull,
          headRef: 'dependabot/npm_and_yarn/app/draft-dep',
          headSha: SHA,
          baseRef: 'main',
          isDraft: true,
          changedFiles: 1,
          autoMergeEnabled: false,
          comments: [],
          commentsTruncated: false,
          checkRuns: [],
          checkRunsTruncated: false,
        },
        ...alreadyDispatched,
        {
          prNumber: 999,
          authorLogin: BOT_LOGINS.dependabot,
          headRepoFullName: BRIDGE_CONFIG.repoFull,
          baseRepoFullName: BRIDGE_CONFIG.repoFull,
          headRef: 'dependabot/npm_and_yarn/app/eligible',
          headSha: SHA,
          baseRef: 'main',
          isDraft: false,
          changedFiles: 1,
          autoMergeEnabled: false,
          comments: [],
          commentsTruncated: false,
          checkRuns: [],
          checkRunsTruncated: false,
        },
      ];

      // Tick 1: replenish on closed #11 fails transiently -> Done MUST NOT be written yet!
      // Issue #55 remains truncated after refresh -> skipped fail-closed (0 worker dispatch).
      // Dependabot #2223 (autoMergeEnabled) & #2224 (draft) skipped without /files; #999 dispatched!
      const tick1 = await handleScheduled({ cron: '*/2 * * * *' }, env, {
        nowMs: T0,
        fetchSnapshot: async (_t, b) => {
          b.used += 2;
          return {
            openIssuesTruncated: false,
            openPrsTruncated: false,
            closedNeedsDone: [{ issueNumber: 11, nodeId: 'I_11', projectItemId: 'PVTI_11' }],
            orphanAgentPrs: [],
            openIssues: [makeIssue({ issueNumber: 55, projectStatus: 'Ready', commentsTruncated: true })],
            dependabotPrs: depList,
          };
        },
      });
      assert.deepEqual(tick1.reconciled.doneSynced, []);
      assert.equal(statusUpdates.includes('PVTI_11'), false, 'Done must not be written when replenish fails');
      assert.deepEqual(tick1.reconciled.workersDispatched, [], 'still-truncated refresh must skip fail-closed');
      assert.equal(fetchedFilesPrs.includes(2223), false, 'autoMergeEnabled PR must never fetch /files');
      assert.equal(fetchedFilesPrs.includes(2224), false, 'draft PR must never fetch /files');
      assert.deepEqual(tick1.dependabotSweep?.dispatched, [999]);

      // Tick 2: closed #11 is still in closedNeedsDone -> replenish succeeds AND Done is written!
      const tick2 = await handleScheduled({ cron: '*/2 * * * *' }, env, {
        nowMs: T0 + 120_000,
        fetchSnapshot: async (_t, b) => {
          b.used += 2;
          return {
            openIssuesTruncated: false,
            openPrsTruncated: false,
            closedNeedsDone: [{ issueNumber: 11, nodeId: 'I_11', projectItemId: 'PVTI_11' }],
            orphanAgentPrs: [],
            openIssues: [],
            dependabotPrs: [],
          };
        },
      });
      assert.deepEqual(tick2.reconciled.doneSynced, [11]);
      assert.deepEqual(tick2.reconciled.pmDispatched, [11]);
      assert.equal(statusUpdates.includes('PVTI_11'), true);
    } finally {
      globalThis.fetch = prevFetch;
      clearTokenCache();
    }
  });

  it('L-119 end-to-end stateless kill-switch resume: webhook parks Ready & defers closed replenish with 0 KV writes; first cron tick after kill-switch OFF launches worker + completes replenish/Done', async () => {
    const ksKv = createMemoryKv({ agent_kill_switch: 'on' });
    const env = {
      GITHUB_APP_ID: '123',
      GITHUB_APP_INSTALLATION_ID: '456',
      GITHUB_APP_PRIVATE_KEY: TEST_PEM,
      GITHUB_WEBHOOK_SECRET: 'wh-ks',
      KILL_SWITCH_KV: ksKv,
    };
    const sign = (body) => `sha256=${createHmac('sha256', 'wh-ks').update(body).digest('hex')}`;
    let status701 = 'Backlog';
    let status702 = 'In review';
    const dispatchedComments = [];
    const prevFetch = globalThis.fetch;
    clearTokenCache();
    globalThis.fetch = async (url, init) => {
      const u = String(url);
      const method = init?.method ?? 'GET';
      const body = init?.body ? JSON.parse(String(init.body)) : null;
      if (u.includes('/access_tokens')) {
        return Response.json({ token: 'ghs_ks', expires_at: new Date(T0 + 3600_000).toISOString() });
      }
      if (u.includes('/graphql')) {
        const q = String(body?.query ?? '');
        if (q.includes('updateProjectV2ItemFieldValue')) {
          const opt = body.variables.option;
          const statusName = Object.entries(BRIDGE_CONFIG.statusOptions).find(([, v]) => v === opt)?.[0] ?? null;
          if (body.variables.item === 'PVTI_701' && statusName) status701 = statusName;
          if (body.variables.item === 'PVTI_702' && statusName) status702 = statusName;
          return Response.json({
            data: { updateProjectV2ItemFieldValue: { projectV2Item: { id: body.variables.item } } },
          });
        }
        if (q.includes('blocking(first: 50')) {
          return Response.json({
            data: { repository: { issue: { blocking: { pageInfo: { hasNextPage: false }, nodes: [] } } } },
          });
        }
        if (q.includes('issue(number: $num)')) {
          const num = body.variables.num;
          const isClosed = num === 702;
          return Response.json({
            data: {
              repository: {
                issue: {
                  id: `I_${num}`,
                  number: num,
                  state: isClosed ? 'CLOSED' : 'OPEN',
                  stateReason: isClosed ? 'COMPLETED' : null,
                  body: 'Task',
                  author: { __typename: 'User', login: 'pycabbage' },
                  issueType: { name: 'Task' },
                  labels: { pageInfo: { hasNextPage: false }, nodes: [] },
                  blockedBy: { pageInfo: { hasNextPage: false }, nodes: [] },
                  projectItems: {
                    nodes: [
                      {
                        id: `PVTI_${num}`,
                        project: { id: BRIDGE_CONFIG.projectId },
                        fieldValueByName: { name: isClosed ? status702 : status701 },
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
        return Response.json({ data: { repository: { pullRequests: { nodes: [] } } } });
      }
      if (method === 'POST' && u.includes('/comments')) {
        dispatchedComments.push({ u, body: body.body });
        return Response.json({ id: 1 });
      }
      return Response.json({});
    };

    try {
      // 1. While kill-switch is ON: issues.opened parks #701 in Ready with 0 worker dispatches & 0 KV writes!
      const openPayload = JSON.stringify({
        action: 'opened',
        repository: { full_name: BRIDGE_CONFIG.repoFull },
        issue: { number: 701, state: 'open' },
      });
      const rOpen = await app.fetch(
        new Request('https://bridge/webhook', {
          method: 'POST',
          headers: { 'x-hub-signature-256': sign(openPayload), 'x-github-event': 'issues' },
          body: openPayload,
        }),
        env,
      );
      assert.equal(rOpen.status, 200);
      assert.equal(status701, 'Ready');
      assert.equal(dispatchedComments.length, 0);

      // Completed Task #702 closed while kill-switch is ON defers BOTH replenish AND Done!
      const closePayload = JSON.stringify({
        action: 'closed',
        repository: { full_name: BRIDGE_CONFIG.repoFull },
        issue: { number: 702, state: 'closed', state_reason: 'completed' },
      });
      const rClose = await app.fetch(
        new Request('https://bridge/webhook', {
          method: 'POST',
          headers: { 'x-hub-signature-256': sign(closePayload), 'x-github-event': 'issues' },
          body: closePayload,
        }),
        env,
      );
      assert.equal(rClose.status, 200);
      assert.equal(
        status702,
        'In review',
        'Done must stay deferred while kill-switch is ON so replenish is never lost',
      );
      assert.equal(dispatchedComments.length, 0);
      assert.equal(ksKv.writes.length, 0);

      // 2. Flip kill-switch OFF -> very first cron tick launches #701 AND dispatches replenish + Done for #702!
      ksKv.store.set('agent_kill_switch', 'off');
      const resumed = await handleScheduled({ cron: '*/2 * * * *' }, env, {
        nowMs: T0 + 120_000,
        fetchSnapshot: async (_t, b) => {
          b.used += 2;
          return {
            openIssuesTruncated: false,
            openPrsTruncated: false,
            closedIssuesTruncated: false,
            closedNeedsDone: [{ issueNumber: 702, nodeId: 'I_702', projectItemId: 'PVTI_702' }],
            orphanAgentPrs: [],
            openIssues: [makeIssue({ issueNumber: 701, projectItemId: 'PVTI_701', projectStatus: status701 })],
            dependabotPrs: [],
          };
        },
      });
      assert.deepEqual(resumed.reconciled.workersDispatched, [701]);
      assert.deepEqual(resumed.reconciled.pmDispatched, [702]);
      assert.deepEqual(resumed.reconciled.doneSynced, [702]);
      assert.equal(status701, 'In progress');
      assert.equal(status702, 'Done');
      assert.equal(ksKv.writes.length, 0);
    } finally {
      globalThis.fetch = prevFetch;
      clearTokenCache();
    }
  });

  it('L-119 InReview approved PR resume, InReview/Halted no-wake invariant, ADR-002 maxDeadRecoveriesPerTick = 8 cap, and dependent-unblock failure -> cron Step 1 retry', async () => {
    const ksKv = createMemoryKv({ agent_kill_switch: 'on' });
    const env = {
      GITHUB_APP_ID: '123',
      GITHUB_APP_INSTALLATION_ID: '456',
      GITHUB_APP_PRIVATE_KEY: TEST_PEM,
      GITHUB_WEBHOOK_SECRET: 'wh-r6',
      KILL_SWITCH_KV: ksKv,
    };
    const sign = (body) => `sha256=${createHmac('sha256', 'wh-r6').update(body).digest('hex')}`;
    const postedComments = [];
    const statusUpdates = [];
    let failBlockingLookup = true;
    const prevFetch = globalThis.fetch;
    clearTokenCache();
    globalThis.fetch = async (url, init) => {
      const u = String(url);
      const method = init?.method ?? 'GET';
      const body = init?.body ? JSON.parse(String(init.body)) : null;
      if (u.includes('/access_tokens')) {
        return Response.json({ token: 'ghs_r6', expires_at: new Date(T0 + 3600_000).toISOString() });
      }
      if (u.includes('/graphql')) {
        const q = String(body?.query ?? '');
        if (q.includes('updateProjectV2ItemFieldValue')) {
          statusUpdates.push({ item: body.variables.item, option: body.variables.option });
          return Response.json({
            data: { updateProjectV2ItemFieldValue: { projectV2Item: { id: body.variables.item } } },
          });
        }
        if (q.includes('blocking(first: 50')) {
          if (failBlockingLookup) {
            return Response.json({ errors: [{ message: 'transient graphql timeout' }] });
          }
          return Response.json({
            data: {
              repository: {
                issue: {
                  blocking: {
                    pageInfo: { hasNextPage: false, endCursor: null },
                    nodes: [
                      {
                        number: 820,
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
        if (q.includes('issue(number: $num)')) {
          const num = body.variables.num;
          const isClosed = num === 810 || num === 811;
          return Response.json({
            data: {
              repository: {
                issue: {
                  id: `I_${num}`,
                  number: num,
                  state: isClosed ? 'CLOSED' : 'OPEN',
                  stateReason: isClosed ? 'COMPLETED' : null,
                  body: 'Task',
                  author: { __typename: 'User', login: 'pycabbage' },
                  issueType: { name: 'Task' },
                  labels: { pageInfo: { hasNextPage: false }, nodes: [] },
                  blockedBy: { pageInfo: { hasNextPage: false }, nodes: [] },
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
        return Response.json({ data: { repository: { pullRequests: { nodes: [] } } } });
      }
      if (method === 'POST' && u.includes('/comments')) {
        postedComments.push({ u, body: body.body });
        return Response.json({ id: postedComments.length });
      }
      return Response.json({});
    };

    try {
      // 1. L-119 InReview approved PR deferred while kill-switch ON -> first cron tick after OFF
      // dispatches review-recheck (auto-merge) for the exact PR #950 & head SHA with ZERO worker relaunch;
      // non-ready InReview (#951) and Halted needs-owner (#952) are NEVER woken!
      ksKv.store.set('agent_kill_switch', 'off');
      const approvedPr = {
        prNumber: 950,
        headRef: 'agent/issue-950',
        headSha: SHA,
        baseRef: 'main',
        isDraft: false,
        mergeable: 'MERGEABLE',
        autoMergeEnabled: false,
        inMergeQueue: false,
        updatedAtMs: T0 - 60_000,
        reviews: [{ authorLogin: BOT_LOGINS.review, state: 'APPROVED', commitOid: SHA, submittedAtMs: T0 - 30_000 }],
        reviewsTruncated: false,
        checkRuns: [{ id: 1, name: BRIDGE_CONFIG.requiredTier0CheckName, status: 'completed', conclusion: 'success' }],
        checkRunsTruncated: false,
        comments: [],
        commentsTruncated: false,
        hasCodeQlAnnotations: false,
      };
      const pendingInReviewPr = {
        prNumber: 951,
        headRef: 'agent/issue-951',
        headSha: SHA,
        baseRef: 'main',
        isDraft: false,
        mergeable: 'MERGEABLE',
        autoMergeEnabled: false,
        inMergeQueue: false,
        updatedAtMs: T0 - 60_000,
        reviews: [],
        reviewsTruncated: false,
        checkRuns: [{ id: 2, name: BRIDGE_CONFIG.llmReviewCheckName, status: 'in_progress', conclusion: null }],
        checkRunsTruncated: false,
        comments: [],
        commentsTruncated: false,
        hasCodeQlAnnotations: false,
      };
      const rResume = await handleScheduled({ cron: '*/2 * * * *' }, env, {
        nowMs: T0,
        fetchSnapshot: async (_t, b) => {
          b.used += 2;
          return {
            openIssuesTruncated: false,
            openPrsTruncated: false,
            closedIssuesTruncated: false,
            closedNeedsDone: [],
            orphanAgentPrs: [],
            openIssues: [
              makeIssue({
                issueNumber: 950,
                projectItemId: 'PVTI_950',
                projectStatus: 'In review',
                openPr: approvedPr,
              }),
              makeIssue({
                issueNumber: 951,
                projectItemId: 'PVTI_951',
                projectStatus: 'In review',
                openPr: pendingInReviewPr,
              }),
              makeIssue({
                issueNumber: 952,
                projectItemId: 'PVTI_952',
                projectStatus: 'Backlog',
                hasNeedsOwnerLabel: true,
              }),
            ],
            dependabotPrs: [],
          };
        },
      });
      assert.deepEqual(rResume.reconciled.reviewsDispatched, [950]);
      assert.deepEqual(rResume.reconciled.workersDispatched, []);
      assert.equal(
        postedComments.some(
          (c) =>
            c.u.endsWith('/issues/950/comments') &&
            c.body.includes('"target":"review-recheck"') &&
            c.body.includes('"mode":"auto-merge"') &&
            c.body.includes(`"head_sha":"${SHA}"`),
        ),
        true,
        'approved InReview PR must dispatch auto-merge recheck for exact PR and head SHA on resume',
      );
      assert.equal(
        postedComments.some((c) => c.u.includes('/951/') || c.u.includes('/952/')),
        false,
        'non-ready InReview (#951) and Halted (#952) must never be woken by cron',
      );

      // 2. ADR-002 maxDeadRecoveriesPerTick = 8 cap: 10 stale >180m issues -> strictly 8 recovered per tick!
      const stale10 = Array.from({ length: 10 }, (_, idx) =>
        makeIssue({
          issueNumber: 400 + idx,
          projectItemId: `PVTI_${400 + idx}`,
          projectStatus: 'In progress',
          comments: [
            {
              authorLogin: BOT_LOGINS.bridge,
              body: `<!-- harness-v3:dispatch ${JSON.stringify({ target: 'worker', issue: 400 + idx, attempt: 1, model_tier: 'primary', idempotency_key: `worker:${400 + idx}:1` })} -->`,
              createdAtMs: T0 - FSM_THRESHOLDS.staleRecoveryMs - 60_000,
            },
          ],
        }),
      );
      const rCap = await handleScheduled({ cron: '*/2 * * * *' }, env, {
        nowMs: T0,
        fetchSnapshot: async (_t, b) => {
          b.used += 1;
          return {
            openIssuesTruncated: false,
            openPrsTruncated: false,
            closedIssuesTruncated: false,
            closedNeedsDone: [],
            orphanAgentPrs: [],
            openIssues: stale10,
            dependabotPrs: [],
          };
        },
      });
      assert.equal(
        rCap.reconciled.workersDispatched.length,
        CRON_LIMITS.maxDeadRecoveriesPerTick,
        'ADR-002: stale dead-worker recovery MUST cap at maxDeadRecoveriesPerTick = 8 per tick',
      );
      assert.equal(CRON_LIMITS.maxDeadRecoveriesPerTick, 8);

      // 3. Dependent unblock failure on issue.closed webhook defers Done so cron Step 1 retries BOTH
      // dependent unblock (#820) AND closed #810 replenish + Done cleanly on the next tick!
      postedComments.length = 0;
      statusUpdates.length = 0;
      const closedPayload = JSON.stringify({
        action: 'closed',
        repository: { full_name: BRIDGE_CONFIG.repoFull },
        issue: { number: 810, state: 'closed', state_reason: 'completed' },
      });
      const whRes = await app.fetch(
        new Request('https://bridge/webhook', {
          method: 'POST',
          headers: { 'x-hub-signature-256': sign(closedPayload), 'x-github-event': 'issues' },
          body: closedPayload,
        }),
        env,
      );
      assert.equal(whRes.status, 200);
      const whJson = await whRes.json();
      assert.equal(whJson.dependentUnblockDeferred, true);
      assert.equal(
        statusUpdates.some((s) => s.item === 'PVTI_810' && s.option === BRIDGE_CONFIG.statusOptions.Done),
        false,
        'Done must remain deferred when fetchBlockingDependentNumbers fails',
      );

      // Next cron tick succeeds on blocking lookup -> unblocks #820 AND marks #810 Done + pm replenish!
      // Also include stale #820 in board.openIssues (Backlog, openBlockedBy: []) in the SAME tick to verify
      // Step 1 exclusion prevents Step 3 from double-dispatching #820!
      // Also verify Step 4 rejects a fork/non-dependabot PR with real authorLogin/headRepoFullName AND caps
      // eligible Dependabot PR dispatches at maxDependabotSweepPerTick = 3!
      failBlockingLookup = false;
      const depSweep5 = [
        {
          prNumber: 7001,
          authorLogin: 'attacker-user',
          headRepoFullName: BRIDGE_CONFIG.repoFull,
          baseRepoFullName: BRIDGE_CONFIG.repoFull,
          headRef: 'dependabot/npm_and_yarn/app/spoof-author',
          headSha: SHA,
          baseRef: 'main',
          isDraft: false,
          changedFiles: 1,
          autoMergeEnabled: false,
          comments: [],
          commentsTruncated: false,
          checkRuns: [],
          checkRunsTruncated: false,
        },
        {
          prNumber: 7002,
          authorLogin: BOT_LOGINS.dependabot,
          headRepoFullName: 'attacker/fork-repo',
          baseRepoFullName: BRIDGE_CONFIG.repoFull,
          headRef: 'dependabot/npm_and_yarn/app/spoof-fork',
          headSha: SHA,
          baseRef: 'main',
          isDraft: false,
          changedFiles: 1,
          autoMergeEnabled: false,
          comments: [],
          commentsTruncated: false,
          checkRuns: [],
          checkRunsTruncated: false,
        },
        ...[7011, 7012, 7013, 7014, 7015].map((prNumber) => ({
          prNumber,
          authorLogin: BOT_LOGINS.dependabot,
          headRepoFullName: BRIDGE_CONFIG.repoFull,
          baseRepoFullName: BRIDGE_CONFIG.repoFull,
          headRef: `dependabot/npm_and_yarn/app/dep-${prNumber}`,
          headSha: SHA,
          baseRef: 'main',
          isDraft: false,
          changedFiles: 1,
          autoMergeEnabled: false,
          comments: [],
          commentsTruncated: false,
          checkRuns: [],
          checkRunsTruncated: false,
        })),
      ];
      const origFetchR6 = globalThis.fetch;
      globalThis.fetch = async (url, init) => {
        if ((init?.method ?? 'GET') === 'GET' && /\/pulls\/701\d\/files/.test(String(url))) {
          return Response.json([{ filename: 'app/package.json', status: 'modified' }]);
        }
        return origFetchR6(url, init);
      };
      const retryTick = await handleScheduled({ cron: '*/2 * * * *' }, env, {
        nowMs: T0 + 120_000,
        fetchSnapshot: async (_t, b) => {
          b.used += 2;
          return {
            openIssuesTruncated: false,
            openPrsTruncated: false,
            closedIssuesTruncated: false,
            closedNeedsDone: [{ issueNumber: 810, nodeId: 'I_810', projectItemId: 'PVTI_810' }],
            orphanAgentPrs: [],
            openIssues: [
              makeIssue({ issueNumber: 820, projectItemId: 'PVTI_820', projectStatus: 'Backlog', openBlockedBy: [] }),
            ],
            dependabotPrs: depSweep5,
          };
        },
      });
      assert.deepEqual(
        retryTick.reconciled.workersDispatched,
        [820],
        'Step 1 reconciled dependent #820 MUST NOT be double-dispatched by Step 3 from stale board.openIssues',
      );
      assert.equal(
        postedComments.filter((c) => c.u.endsWith('/issues/820/comments') && c.body.includes('"target":"worker"'))
          .length,
        1,
      );
      assert.deepEqual(retryTick.reconciled.pmDispatched, [810]);
      assert.deepEqual(retryTick.reconciled.doneSynced, [810]);
      assert.equal(
        statusUpdates.some((s) => s.item === 'PVTI_810' && s.option === BRIDGE_CONFIG.statusOptions.Done),
        true,
      );
      assert.deepEqual(
        retryTick.dependabotSweep?.disarmed,
        [7001, 7002],
        'Step 4 must pass real authorLogin & headRepoFullName so non-dependabot & fork PRs are rejected',
      );
      assert.equal(
        retryTick.dependabotSweep?.dispatched.length,
        CRON_LIMITS.maxDependabotSweepPerTick,
        'Step 4 must cap eligible Dependabot PR dispatches at maxDependabotSweepPerTick = 3 per tick',
      );
      assert.deepEqual(retryTick.dependabotSweep?.dispatched, [7011, 7012, 7013]);

      // 4. Exception-path Step 1 -> Step 3 dedup regression:
      // (a) Dependent #820 throws on set-project-status AFTER dispatch-worker succeeded;
      // (b) Closed #810 throws inside closedResult reconcileLiveIssue AFTER #820 succeeded.
      // In BOTH exception paths, step1Reconciled was populated BEFORE awaiting reconcileLiveIssue,
      // so Step 3 MUST NEVER double-dispatch #820 from stale board.openIssues in the same tick!
      for (const failTarget of ['PVTI_820', 'PVTI_810']) {
        postedComments.length = 0;
        globalThis.fetch = async (url, init) => {
          const u = String(url);
          const body = init?.body ? JSON.parse(String(init.body)) : null;
          if (
            u.includes('/graphql') &&
            String(body?.query ?? '').includes('updateProjectV2ItemFieldValue') &&
            body?.variables?.item === failTarget
          ) {
            return Response.json({ errors: [{ message: `simulated status error on ${failTarget}` }] });
          }
          return origFetchR6(url, init);
        };
        await handleScheduled({ cron: '*/2 * * * *' }, env, {
          nowMs: T0 + 240_000,
          fetchSnapshot: async (_t, b) => {
            b.used += 2;
            return {
              openIssuesTruncated: false,
              openPrsTruncated: false,
              closedIssuesTruncated: false,
              closedNeedsDone: [{ issueNumber: 810, nodeId: 'I_810', projectItemId: 'PVTI_810' }],
              orphanAgentPrs: [],
              openIssues: [
                makeIssue({ issueNumber: 820, projectItemId: 'PVTI_820', projectStatus: 'Backlog', openBlockedBy: [] }),
              ],
              dependabotPrs: [],
            };
          },
        });
        assert.equal(
          postedComments.filter((c) => c.u.endsWith('/issues/820/comments') && c.body.includes('"target":"worker"'))
            .length,
          1,
          `Step 3 MUST NOT double-dispatch #820 when Step 1 throws on ${failTarget}`,
        );
      }

      // 5. Fan-in dedup: 2 closed blockers (#810 and #811) both blocking #820 in the same tick ->
      // BOTH #810 and #811 complete replenish + Done, while reconciledSet.has(820) ensures #820
      // is reconciled & dispatched STRICTLY ONCE!
      postedComments.length = 0;
      globalThis.fetch = origFetchR6;
      const fanInTick = await handleScheduled({ cron: '*/2 * * * *' }, env, {
        nowMs: T0 + 360_000,
        fetchSnapshot: async (_t, b) => {
          b.used += 2;
          return {
            openIssuesTruncated: false,
            openPrsTruncated: false,
            closedIssuesTruncated: false,
            closedNeedsDone: [
              { issueNumber: 810, nodeId: 'I_810', projectItemId: 'PVTI_810' },
              { issueNumber: 811, nodeId: 'I_811', projectItemId: 'PVTI_811' },
            ],
            orphanAgentPrs: [],
            openIssues: [],
            dependabotPrs: [],
          };
        },
      });
      assert.deepEqual(
        [...fanInTick.reconciled.doneSynced].sort((a, b) => a - b),
        [810, 811],
        'both closed blockers #810 and #811 must complete Done sync',
      );
      assert.deepEqual(
        [...fanInTick.reconciled.pmDispatched].sort((a, b) => a - b),
        [810, 811],
        'both closed blockers #810 and #811 must emit pm replenish',
      );
      assert.equal(
        postedComments.filter((c) => c.u.endsWith('/issues/820/comments') && c.body.includes('"target":"worker"'))
          .length,
        1,
        'fan-in across two closed blockers in the same tick must dispatch dependent #820 strictly once',
      );
    } finally {
      globalThis.fetch = prevFetch;
      clearTokenCache();
    }
  });

  it('covers L-119 kill-switch clean MQ dequeue resume, >1-tick dependent fan-out convergence, Step 2 orphan isolation, Step 3 rotation, bare-Ready open PR safety, and cron CodeQL-annotations recheck', async () => {
    const ksKv = createMemoryKv({ agent_kill_switch: 'on' });
    const env = {
      GITHUB_APP_ID: '123',
      GITHUB_APP_INSTALLATION_ID: '456',
      GITHUB_APP_PRIVATE_KEY: TEST_PEM,
      GITHUB_WEBHOOK_SECRET: 'wh-r10',
      KILL_SWITCH_KV: ksKv,
    };
    const sign = (body) => `sha256=${createHmac('sha256', 'wh-r10').update(body).digest('hex')}`;
    const postedComments = [];
    const statusUpdates = [];
    const closedOrphans = [];
    const depStatusMap = new Map();
    for (let d = 831; d <= 840; d++) depStatusMap.set(d, 'Backlog');

    const prevFetch = globalThis.fetch;
    clearTokenCache();
    globalThis.fetch = async (url, init) => {
      const u = String(url);
      const method = init?.method ?? 'GET';
      const body = init?.body ? JSON.parse(String(init.body)) : null;
      if (u.includes('/access_tokens')) {
        return Response.json({ token: 'ghs_r10', expires_at: new Date(T0 + 3600_000).toISOString() });
      }
      if (u.includes('/graphql')) {
        const q = String(body?.query ?? '');
        if (q.includes('updateProjectV2ItemFieldValue')) {
          const item = String(body.variables.item);
          const opt = String(body.variables.option);
          statusUpdates.push({ item, option: opt });
          const numMatch = /^PVTI_(\d+)$/.exec(item);
          const statusName = Object.entries(BRIDGE_CONFIG.statusOptions).find(([, v]) => v === opt)?.[0];
          if (numMatch && statusName && depStatusMap.has(Number(numMatch[1]))) {
            depStatusMap.set(Number(numMatch[1]), statusName);
          }
          return Response.json({ data: { updateProjectV2ItemFieldValue: { projectV2Item: { id: item } } } });
        }
        if (q.includes('comments(last: 100)')) {
          return Response.json({ data: { repository: { issue: { comments: { nodes: [] } } } } });
        }
        if (q.includes('blocking(first: 50')) {
          const num = body.variables.num;
          const nodes =
            num === 830
              ? Array.from({ length: 10 }, (_, idx) => ({
                  number: 831 + idx,
                  state: 'OPEN',
                  issueType: { name: 'Task' },
                  author: { __typename: 'User', login: 'pycabbage' },
                }))
              : num === 860
                ? [
                    {
                      number: 861,
                      state: 'OPEN',
                      issueType: { name: 'Task' },
                      author: { __typename: 'User', login: 'pycabbage' },
                    },
                    {
                      number: 862,
                      state: 'OPEN',
                      issueType: { name: 'Task' },
                      author: { __typename: 'User', login: 'pycabbage' },
                    },
                  ]
                : [];
          return Response.json({
            data: { repository: { issue: { blocking: { pageInfo: { hasNextPage: false, endCursor: null }, nodes } } } },
          });
        }
        if (q.includes('issue(number: $num)')) {
          const num = body.variables.num;
          if (num === 861) {
            return Response.json({ errors: [{ message: 'permanent error on dependent #861' }] });
          }
          const isClosed = num === 830 || num === 860 || (num >= 850 && num <= 855);
          const isPr960 = num === 960;
          return Response.json({
            data: {
              repository: {
                issue: {
                  id: `I_${num}`,
                  number: num,
                  state: isClosed ? 'CLOSED' : 'OPEN',
                  stateReason: isClosed ? 'COMPLETED' : null,
                  body: 'Task',
                  author: { __typename: 'User', login: 'pycabbage' },
                  issueType: { name: 'Task' },
                  labels: { pageInfo: { hasNextPage: false }, nodes: [] },
                  blockedBy: { pageInfo: { hasNextPage: false }, nodes: [] },
                  projectItems: {
                    nodes: [
                      {
                        id: `PVTI_${num}`,
                        project: { id: BRIDGE_CONFIG.projectId },
                        fieldValueByName: {
                          name: isClosed ? 'In review' : isPr960 ? 'In review' : (depStatusMap.get(num) ?? 'Backlog'),
                        },
                      },
                    ],
                  },
                  comments: { totalCount: 0, nodes: [] },
                },
                pullRequests: {
                  nodes: isPr960
                    ? [
                        {
                          number: 960,
                          isDraft: false,
                          headRefName: 'agent/issue-960',
                          headRefOid: SHA,
                          baseRefName: 'main',
                          mergeable: 'MERGEABLE',
                          updatedAt: new Date(T0 - 30_000).toISOString(),
                          changedFiles: 1,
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
                                commit: { oid: SHA },
                                submittedAt: new Date(T0 - 600_000).toISOString(),
                              },
                            ],
                          },
                          comments: {
                            totalCount: 1,
                            nodes: [
                              {
                                author: { __typename: 'Bot', login: 'oc-bridge-for-signature-studio' },
                                body: `<!-- harness-v3:dispatch ${JSON.stringify({ target: 'review-recheck', pr: 960, head_sha: SHA, mode: 'auto-merge', idempotency_key: `review:recheck:960:${SHA}` })} -->`,
                                createdAt: new Date(T0 - 500_000).toISOString(),
                              },
                            ],
                          },
                          commits: { nodes: [] },
                        },
                      ]
                    : [],
                },
              },
            },
          });
        }
        return Response.json({ data: { repository: { pullRequests: { nodes: [] } } } });
      }
      if (method === 'GET' && u.includes(`/commits/${SHA}/check-runs`)) {
        return Response.json({
          total_count: 1,
          check_runs: [
            { id: 1, name: BRIDGE_CONFIG.requiredTier0CheckName, status: 'completed', conclusion: 'success' },
          ],
        });
      }
      if (method === 'GET' && u.includes('/search/issues')) return Response.json({ total_count: 0, items: [] });
      if (method === 'GET' && /\/issues\/(\d+)$/.test(u)) {
        return Response.json({ number: Number(/\/issues\/(\d+)$/.exec(u)[1]), state: 'closed' });
      }
      if (method === 'PATCH' && /\/pulls\/(\d+)$/.test(u)) {
        closedOrphans.push(Number(/\/pulls\/(\d+)$/.exec(u)[1]));
        return Response.json({ state: 'closed' });
      }
      if (method === 'POST' && u.includes('/comments')) {
        postedComments.push({ u, body: body.body });
        return Response.json({ id: postedComments.length });
      }
      return Response.json({});
    };

    try {
      // 1. L-119 kill-switch ON clean MQ dequeue on approved green PR #960 (which ALREADY had a prior auto-merge
      //    dispatch on SHA before entering MQ) -> webhook parks with 0 dispatches & 0 KV writes;
      //    flipping kill-switch OFF -> very first cron tick dispatches review-recheck (dequeued-recheck),
      //    and the next cron tick does NOT loop!
      const deqPayload = JSON.stringify({
        action: 'dequeued',
        reason: 'CHECKS_FAILED',
        repository: { full_name: BRIDGE_CONFIG.repoFull },
        pull_request: {
          number: 960,
          draft: false,
          user: { login: BOT_LOGINS.worker },
          head: { ref: 'agent/issue-960', sha: SHA, repo: { full_name: BRIDGE_CONFIG.repoFull } },
          base: { ref: 'main', repo: { full_name: BRIDGE_CONFIG.repoFull } },
        },
      });
      const whDeq = await app.fetch(
        new Request('https://bridge/webhook', {
          method: 'POST',
          headers: { 'x-hub-signature-256': sign(deqPayload), 'x-github-event': 'pull_request' },
          body: deqPayload,
        }),
        env,
      );
      assert.equal(whDeq.status, 200);
      assert.equal(postedComments.length, 0, 'kill-switch ON must emit 0 dispatches on PR #960 dequeue');
      assert.equal(ksKv.writes.length, 0);

      ksKv.store.set('agent_kill_switch', 'off');
      assert.equal(FSM_THRESHOLDS.maxMqRecheckPerSha, 1, 'ADR-006: maxMqRecheckPerSha must stay 1');
      assert.equal(
        typeof FSM_THRESHOLDS.maxAutoMergeRechecksPerSha,
        'number',
        'ADR-017: maxAutoMergeRechecksPerSha must be defined',
      );
      const pr960BeforeDrain = {
        prNumber: 960,
        headRef: 'agent/issue-960',
        headSha: SHA,
        baseRef: 'main',
        isDraft: false,
        mergeable: 'MERGEABLE',
        autoMergeEnabled: false,
        inMergeQueue: false,
        updatedAtMs: T0 - 30_000,
        reviews: [{ authorLogin: BOT_LOGINS.review, state: 'APPROVED', commitOid: SHA, submittedAtMs: T0 - 600_000 }],
        reviewsTruncated: false,
        checkRuns: [{ id: 1, name: BRIDGE_CONFIG.requiredTier0CheckName, status: 'completed', conclusion: 'success' }],
        checkRunsTruncated: false,
        comments: [
          {
            authorLogin: BOT_LOGINS.bridge,
            body: `<!-- harness-v3:dispatch ${JSON.stringify({ target: 'review-recheck', pr: 960, head_sha: SHA, mode: 'auto-merge', idempotency_key: `review:recheck:960:${SHA}` })} -->`,
            createdAtMs: T0 - 500_000,
          },
        ],
        commentsTruncated: false,
        hasCodeQlAnnotations: false,
      };
      const drainTick1 = await handleScheduled({ cron: '*/2 * * * *' }, env, {
        nowMs: T0,
        fetchSnapshot: async (_t, b) => {
          b.used += 2;
          return {
            openIssuesTruncated: false,
            openPrsTruncated: false,
            closedIssuesTruncated: false,
            closedNeedsDone: [],
            orphanAgentPrs: [],
            openIssues: [
              makeIssue({
                issueNumber: 960,
                projectItemId: 'PVTI_960',
                projectStatus: 'In review',
                openPr: pr960BeforeDrain,
              }),
            ],
            dependabotPrs: [],
          };
        },
      });
      assert.deepEqual(drainTick1.reconciled.reviewsDispatched, [960]);
      assert.equal(
        postedComments.some(
          (c) =>
            c.u.endsWith('/issues/960/comments') &&
            c.body.includes('"mode":"auto-merge"') &&
            c.body.includes('"reason":"updated-recheck"'),
        ),
        true,
        'first cron tick after kill-switch OFF must dispatch single updated-recheck for PR #960',
      );
      const pr960AfterDrain = {
        ...pr960BeforeDrain,
        comments: [
          ...pr960BeforeDrain.comments,
          {
            authorLogin: BOT_LOGINS.bridge,
            body: postedComments.find((c) => c.u.endsWith('/issues/960/comments')).body,
            createdAtMs: T0,
          },
        ],
      };
      // Next cron tick (T0 + 120s, hasUpdatedRecheck === true): 0 dispatches (no loop!).
      const drainTick2 = await handleScheduled({ cron: '*/2 * * * *' }, env, {
        nowMs: T0 + 120_000,
        fetchSnapshot: async (_t, b) => {
          b.used += 2;
          return {
            openIssuesTruncated: false,
            openPrsTruncated: false,
            closedIssuesTruncated: false,
            closedNeedsDone: [],
            orphanAgentPrs: [],
            openIssues: [
              makeIssue({
                issueNumber: 960,
                projectItemId: 'PVTI_960',
                projectStatus: 'In review',
                openPr: pr960AfterDrain,
              }),
            ],
            dependabotPrs: [],
          };
        },
      });
      assert.deepEqual(drainTick2.reconciled.reviewsDispatched, [], 'subsequent tick must not loop updated-recheck');

      // Real 1st pr.dequeued after cron updated-recheck still dispatches dequeued-recheck (not consumed by drain!),
      // and 2nd real pr.dequeued on the SAME SHA escalates to merge-conflict worker (ADR-006)!
      const firstRealDeqPlan = reconcileIssue(
        makeIssue({
          issueNumber: 960,
          projectItemId: 'PVTI_960',
          projectStatus: 'In review',
          openPr: pr960AfterDrain,
        }),
        { trigger: 'pr.dequeued', killSwitch: false, nowMs: T0 + 240_000 },
      );
      assert.equal(firstRealDeqPlan.reason, 'dispatch-auto-merge-dequeued');
      assert.equal(
        firstRealDeqPlan.effects.some((e) => e.kind === 'dispatch-review' && e.reason === 'dequeued-recheck'),
        true,
        '1st real pr.dequeued after cron drain must still emit dequeued-recheck',
      );
      const pr960AfterRealDeq = {
        ...pr960AfterDrain,
        comments: [
          ...pr960AfterDrain.comments,
          {
            authorLogin: BOT_LOGINS.bridge,
            body: `<!-- harness-v3:dispatch ${JSON.stringify({ target: 'review-recheck', pr: 960, head_sha: SHA, mode: 'auto-merge', reason: 'dequeued-recheck', idempotency_key: `review:recheck:deq:960:${SHA}:1` })} -->`,
            createdAtMs: T0 + 240_000,
          },
        ],
      };
      const secondDeqPlan = reconcileIssue(
        makeIssue({
          issueNumber: 960,
          projectItemId: 'PVTI_960',
          projectStatus: 'In review',
          openPr: pr960AfterRealDeq,
        }),
        { trigger: 'pr.dequeued', killSwitch: false, nowMs: T0 + 480_000 },
      );
      assert.equal(secondDeqPlan.desiredStatus, 'In progress');
      assert.equal(
        secondDeqPlan.effects.some((e) => e.kind === 'dispatch-worker' && e.reason === 'merge-conflict'),
        true,
        'ADR-006: 2nd real dequeue on same SHA at maxMqRecheckPerSha=1 must escalate to merge-conflict worker',
      );
      assert.equal(
        secondDeqPlan.effects.some((e) => e.kind === 'dispatch-review'),
        false,
        'ADR-006: must never re-send dequeued-recheck once maxMqRecheckPerSha=1 is reached',
      );

      // 2. >1-tick dependent fan-out convergence AND permanently failing dependent non-starvation:
      //    (a) Closed #830 blocks 10 open dependents (#831..#840) exceeding 1 tick's budget:
      //        Tick 1 unblocks first batch AND marks #830 Done + pm replenish without starving;
      //        Tick 2 Step 3 finishes unblocking remaining dependents -> ALL 10 unblocked & #830 Done within <= 2 ticks!
      postedComments.length = 0;
      statusUpdates.length = 0;
      const buildDepOpenIssues = () =>
        Array.from({ length: 10 }, (_, idx) => {
          const num = 831 + idx;
          const st = depStatusMap.get(num);
          return makeIssue({
            issueNumber: num,
            projectItemId: `PVTI_${num}`,
            projectStatus: st,
            openBlockedBy: [],
            comments:
              st === 'In progress'
                ? [
                    {
                      authorLogin: BOT_LOGINS.bridge,
                      body: `<!-- harness-v3:dispatch ${JSON.stringify({ target: 'worker', issue: num, attempt: 1, model_tier: 'primary', reason: 'unblocked', idempotency_key: `worker:${num}:1` })} -->`,
                      createdAtMs: T0 + 600_000,
                    },
                  ]
                : [],
          });
        });
      const fanTick1 = await handleScheduled({ cron: '*/2 * * * *' }, env, {
        nowMs: T0 + 600_000,
        fetchSnapshot: async (_t, b) => {
          b.used += 2;
          return {
            openIssuesTruncated: false,
            openPrsTruncated: false,
            closedIssuesTruncated: false,
            closedNeedsDone: [{ issueNumber: 830, nodeId: 'I_830', projectItemId: 'PVTI_830' }],
            orphanAgentPrs: [],
            openIssues: buildDepOpenIssues(),
            dependabotPrs: [],
          };
        },
      });
      assert.ok(fanTick1.reconciled.workersDispatched.length > 0 && fanTick1.reconciled.workersDispatched.length < 10);
      assert.deepEqual(fanTick1.reconciled.doneSynced, [830], 'Tick 1 must complete #830 Done without starvation');
      assert.deepEqual(fanTick1.reconciled.pmDispatched, [830], 'Tick 1 must emit #830 pm replenish');

      const fanTick2 = await handleScheduled({ cron: '*/2 * * * *' }, env, {
        nowMs: T0 + 720_000,
        fetchSnapshot: async (_t, b) => {
          b.used += 2;
          return {
            openIssuesTruncated: false,
            openPrsTruncated: false,
            closedIssuesTruncated: false,
            closedNeedsDone: [],
            orphanAgentPrs: [],
            openIssues: buildDepOpenIssues(),
            dependabotPrs: [],
          };
        },
      });
      const allUnblocked = new Set([
        ...fanTick1.reconciled.workersDispatched,
        ...fanTick2.reconciled.workersDispatched,
      ]);
      assert.equal(allUnblocked.size, 10, 'all 10 dependents must converge within strictly <= 2 ticks');

      //    (b) Permanently failing dependent (#861 throws GraphQL error every tick while #862 is healthy):
      //        Closed #860 STILL unblocks #862 AND converges to Done + pm replenish within 1 tick (<= 2 ticks)!
      const permFailTick = await handleScheduled({ cron: '*/2 * * * *' }, env, {
        nowMs: T0 + 840_000,
        fetchSnapshot: async (_t, b) => {
          b.used += 2;
          return {
            openIssuesTruncated: false,
            openPrsTruncated: false,
            closedIssuesTruncated: false,
            closedNeedsDone: [{ issueNumber: 860, nodeId: 'I_860', projectItemId: 'PVTI_860' }],
            orphanAgentPrs: [],
            openIssues: [
              makeIssue({ issueNumber: 861, projectItemId: 'PVTI_861', projectStatus: 'Backlog', openBlockedBy: [] }),
              makeIssue({ issueNumber: 862, projectItemId: 'PVTI_862', projectStatus: 'Backlog', openBlockedBy: [] }),
            ],
            dependabotPrs: [],
          };
        },
      });
      assert.equal(permFailTick.reconciled.workersDispatched.includes(862), true, 'healthy dependent #862 unblocks');
      assert.deepEqual(
        permFailTick.reconciled.doneSynced,
        [860],
        'permanently failing dependent #861 must NEVER block #860 from reaching Done',
      );
      assert.deepEqual(permFailTick.reconciled.pmDispatched, [860], '#860 must still emit pm replenish');

      // 3. Step 2 close-orphan-pr isolation (even when closedIssuesTruncated=true!):
      //    Closed non-Done #850 is omitted from board.closedNeedsDone due to closedIssuesTruncated=true
      //    AND appears in orphanAgentPrs -> Step 2 closes PR #9850 via close-orphan-pr ONLY, and writes
      //    ZERO Done status updates and ZERO pm replenish comments ahead of Step 1's dependent unblock!
      statusUpdates.length = 0;
      postedComments.length = 0;
      closedOrphans.length = 0;
      const step2Tick = await handleScheduled({ cron: '*/2 * * * *' }, env, {
        nowMs: T0 + 960_000,
        fetchSnapshot: async (_t, b) => {
          b.used += 2;
          return {
            openIssuesTruncated: false,
            openPrsTruncated: false,
            closedIssuesTruncated: true,
            closedNeedsDone: [],
            orphanAgentPrs: [
              {
                issueNumber: 850,
                pr: {
                  prNumber: 9850,
                  headRef: 'agent/issue-850',
                  headSha: SHA,
                  baseRef: 'main',
                  isDraft: false,
                  mergeable: 'MERGEABLE',
                  autoMergeEnabled: false,
                  inMergeQueue: false,
                  updatedAtMs: T0,
                  reviews: [],
                  checkRuns: [],
                  comments: [],
                },
              },
            ],
            openIssues: [],
            dependabotPrs: [],
          };
        },
      });
      assert.deepEqual(step2Tick.reconciled.orphanPrsClosed, [9850], 'Step 2 closes orphan PR #9850 directly');
      assert.deepEqual(closedOrphans, [9850]);
      assert.equal(
        step2Tick.reconciled.doneSynced.includes(850),
        false,
        'Step 2 MUST NEVER write Done for #850 (even under closedIssuesTruncated=true)',
      );
      assert.equal(
        statusUpdates.some((s) => s.item === 'PVTI_850' && s.option === BRIDGE_CONFIG.statusOptions.Done),
        false,
      );
      assert.equal(
        postedComments.some((c) => c.u.endsWith('/issues/850/comments') && c.body.includes('"mode":"replenish"')),
        false,
        'Step 2 MUST NEVER emit pm replenish ahead of Step 1 dependent unblock',
      );

      // 4. Step 3 tick rotation anti-starvation: 9 permanently failing candidates (#770..#778 always
      //    throw on dispatch/GraphQL) sit ahead of healthy candidate #779. Even with tight subrequest
      //    budget that exhausts before reaching #779 on Tick 1, rotating step3StartOffset guarantees
      //    healthy #779 is dispatched without permanent starvation on a subsequent tick!
      const prevStep3Fetch = globalThis.fetch;
      globalThis.fetch = async (url, init) => {
        const u = String(url);
        const body = init?.body ? JSON.parse(String(init.body)) : null;
        if (
          u.includes('/graphql') &&
          String(body?.query ?? '').includes('comments(last: 100)') &&
          body?.variables?.issueNum >= 770 &&
          body?.variables?.issueNum <= 778
        ) {
          return Response.json({ errors: [{ message: 'permanent failing candidate' }] });
        }
        return prevStep3Fetch(url, init);
      };
      try {
        const step3Issues = Array.from({ length: 10 }, (_, idx) =>
          makeIssue({
            issueNumber: 770 + idx,
            projectItemId: `PVTI_${770 + idx}`,
            projectStatus: 'Ready',
            openBlockedBy: [],
          }),
        );
        // Tick with offset=0 hits #770..#774 and runs out of budget (maxSubrequests=16 -> workLimit=12);
        // Tick with offset=9 starts directly at healthy #779 and launches it cleanly!
        const baseTick0 = 10 * 120_000 * 100; // Math.floor(nowMs / 120_000) % 10 === 0
        const starvedTick0 = await handleScheduled({ cron: '*/2 * * * *' }, env, {
          nowMs: baseTick0,
          maxSubrequests: 16,
          fetchSnapshot: async (_t, b) => {
            b.used += 1;
            return {
              openIssuesTruncated: false,
              openPrsTruncated: false,
              closedIssuesTruncated: false,
              closedNeedsDone: [],
              orphanAgentPrs: [],
              openIssues: step3Issues,
              dependabotPrs: [],
            };
          },
        });
        assert.equal(starvedTick0.reconciled.workersDispatched.includes(779), false);

        const rotatedTick9 = await handleScheduled({ cron: '*/2 * * * *' }, env, {
          nowMs: baseTick0 + 9 * 120_000,
          maxSubrequests: 16,
          fetchSnapshot: async (_t, b) => {
            b.used += 1;
            return {
              openIssuesTruncated: false,
              openPrsTruncated: false,
              closedIssuesTruncated: false,
              closedNeedsDone: [],
              orphanAgentPrs: [],
              openIssues: step3Issues,
              dependabotPrs: [],
            };
          },
        });
        assert.equal(
          rotatedTick9.reconciled.workersDispatched.includes(779),
          true,
          'Step 3 time-based rotation must prevent permanently failing candidates from starving healthy #779',
        );

        // 5. Operator Ready move on an open PR followed by a cron tick dispatches strictly 0 workers
        //    (and snaps Project Status cleanly back to In review because no deferred-pr-fix marker exists!).
        statusUpdates.length = 0;
        const openPr970 = {
          prNumber: 970,
          headRef: 'agent/issue-970',
          headSha: SHA,
          baseRef: 'main',
          isDraft: false,
          mergeable: 'MERGEABLE',
          autoMergeEnabled: true,
          inMergeQueue: false,
          updatedAtMs: T0 - 30_000,
          reviews: [{ authorLogin: BOT_LOGINS.review, state: 'APPROVED', commitOid: SHA, submittedAtMs: T0 - 60_000 }],
          reviewsTruncated: false,
          checkRuns: [
            { id: 1, name: BRIDGE_CONFIG.requiredTier0CheckName, status: 'completed', conclusion: 'success' },
          ],
          checkRunsTruncated: false,
          comments: [],
          commentsTruncated: false,
          hasCodeQlAnnotations: false,
        };
        const movedToReadySnap = makeIssue({
          issueNumber: 970,
          projectItemId: 'PVTI_970',
          projectStatus: 'Ready',
          openPr: openPr970,
        });
        const movedPlan = reconcileIssue(movedToReadySnap, {
          trigger: 'project.moved_to_ready',
          senderTrusted: true,
          killSwitch: false,
          nowMs: T0,
        });
        assert.equal(movedPlan.reason, 'open-pr-reset-ignored');
        assert.deepEqual(movedPlan.effects, []);

        const cronAfterReadyMove = await handleScheduled({ cron: '*/2 * * * *' }, env, {
          nowMs: T0 + 120_000,
          fetchSnapshot: async (_t, b) => {
            b.used += 1;
            return {
              openIssuesTruncated: false,
              openPrsTruncated: false,
              closedIssuesTruncated: false,
              closedNeedsDone: [],
              orphanAgentPrs: [],
              openIssues: [movedToReadySnap],
              dependabotPrs: [],
            };
          },
        });
        assert.deepEqual(
          cronAfterReadyMove.reconciled.workersDispatched,
          [],
          'bare Ready move on an open PR followed by a cron tick MUST dispatch 0 workers',
        );
        assert.equal(
          statusUpdates.some((s) => s.item === 'PVTI_970' && s.option === BRIDGE_CONFIG.statusOptions['In review']),
          true,
          'cron tick must snap un-marked Ready card on an open PR cleanly back to In review',
        );

        // 6. End-to-end cron tick (via real fetchBoardSnapshot -> mapGqlPrNode with GraphQL
        //    CheckRun.annotations.totalCount) dispatches review:recheck:codeql:<pr>:<sha> ONCE
        //    after initial auto-merge dispatch and does NOT loop on the next tick!
        const codeqlPrComments = [
          {
            author: { __typename: 'Bot', login: 'oc-bridge-for-signature-studio' },
            body: `<!-- harness-v3:dispatch ${JSON.stringify({ target: 'review-recheck', pr: 980, head_sha: SHA, mode: 'auto-merge', idempotency_key: `review:recheck:980:${SHA}` })} -->`,
            createdAt: new Date(T0 - 180_000).toISOString(),
          },
        ];
        const codeqlPosts = [];
        globalThis.fetch = async (url, init) => {
          const u = String(url);
          const method = init?.method ?? 'GET';
          const body = init?.body ? JSON.parse(String(init.body)) : null;
          if (u.includes('/access_tokens')) {
            return Response.json({ token: 'ghs_cq', expires_at: new Date(T0 + 3600_000).toISOString() });
          }
          if (u.includes('/graphql')) {
            const q = String(body?.query ?? '');
            if (q.includes('issues(states: [OPEN]')) {
              return Response.json({
                data: {
                  repository: {
                    issues: {
                      pageInfo: { hasNextPage: false, endCursor: null },
                      nodes: [
                        {
                          id: 'I_980',
                          number: 980,
                          state: 'OPEN',
                          body: 'Task',
                          author: { __typename: 'User', login: 'pycabbage' },
                          issueType: { name: 'Task' },
                          labels: { pageInfo: { hasNextPage: false }, nodes: [] },
                          blockedBy: { pageInfo: { hasNextPage: false }, nodes: [] },
                          projectItems: {
                            nodes: [
                              {
                                id: 'PVTI_980',
                                project: { id: BRIDGE_CONFIG.projectId },
                                fieldValueByName: { name: 'In review' },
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
            if (q.includes('pullRequests(states: [OPEN]')) {
              return Response.json({
                data: {
                  repository: {
                    pullRequests: {
                      pageInfo: { hasNextPage: false, endCursor: null },
                      nodes: [
                        {
                          number: 980,
                          isDraft: false,
                          headRefName: 'agent/issue-980',
                          headRefOid: SHA,
                          baseRefName: 'main',
                          mergeable: 'MERGEABLE',
                          updatedAt: new Date(T0 - 200_000).toISOString(),
                          changedFiles: 1,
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
                                commit: { oid: SHA },
                                submittedAt: new Date(T0 - 300_000).toISOString(),
                              },
                            ],
                          },
                          comments: { totalCount: codeqlPrComments.length, nodes: codeqlPrComments },
                          commits: {
                            nodes: [
                              {
                                commit: {
                                  statusCheckRollup: {
                                    contexts: {
                                      pageInfo: { hasNextPage: false },
                                      nodes: [
                                        {
                                          databaseId: 1,
                                          name: BRIDGE_CONFIG.requiredTier0CheckName,
                                          status: 'COMPLETED',
                                          conclusion: 'SUCCESS',
                                          checkSuite: { app: { slug: 'github-actions' } },
                                          annotations: { totalCount: 0 },
                                        },
                                        {
                                          databaseId: 2,
                                          name: 'CodeQL',
                                          status: 'COMPLETED',
                                          conclusion: 'SUCCESS',
                                          checkSuite: { app: { slug: 'github-code-scanning' } },
                                          annotations: { totalCount: 2 },
                                        },
                                      ],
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
            return Response.json({ data: { repository: { pullRequests: { nodes: [] } } } });
          }
          if (method === 'POST' && u.endsWith('/issues/980/comments')) {
            codeqlPosts.push(body.body);
            codeqlPrComments.push({
              author: { __typename: 'Bot', login: 'oc-bridge-for-signature-studio' },
              body: body.body,
              createdAt: new Date(T0).toISOString(),
            });
            return Response.json({ id: codeqlPrComments.length });
          }
          return Response.json({});
        };
        const codeqlTick1 = await handleScheduled({ cron: '*/2 * * * *' }, env, { nowMs: T0 });
        assert.deepEqual(
          codeqlTick1.reconciled.reviewsDispatched,
          [980],
          'cron tick must derive hasCodeQlAnnotations from GraphQL CheckRun.annotations.totalCount and dispatch codeql recheck',
        );
        assert.equal(codeqlPosts.length, 1);
        assert.equal(codeqlPosts[0].includes(`"idempotency_key":"review:recheck:codeql:980:${SHA}"`), true);
        assert.equal(codeqlPosts[0].includes('"reason":"codeql-annotations"'), true);

        const codeqlTick2 = await handleScheduled({ cron: '*/2 * * * *' }, env, { nowMs: T0 + 180_000 });
        assert.deepEqual(
          codeqlTick2.reconciled.reviewsDispatched,
          [],
          'subsequent cron tick must NOT re-dispatch codeql-annotations recheck once posted',
        );
        assert.equal(codeqlPosts.length, 1);

        // 7. Step 3 refresh fail-closed for truncated check runs:
        //    (a) When item.snap.openPr.checkRunsTruncated=true and REST /check-runs refresh is STILL truncated,
        //        cron fails closed (0 review/worker dispatches) and increments bucketErrors!
        //    (b) When REST /check-runs refresh succeeds and reveals a failing check beyond page 1,
        //        cron dispatches fix worker instead of auto-merge review-recheck!
        let restCheckCalls = 0;
        let restChecksStillTruncated = true;
        globalThis.fetch = async (url, init) => {
          const u = String(url);
          const method = init?.method ?? 'GET';
          const body = init?.body ? JSON.parse(String(init.body)) : null;
          if (u.includes('/access_tokens')) return Response.json({ token: 't', expires_at: '2099-01-01T00:00:00Z' });
          if (u.includes('/check-runs')) {
            restCheckCalls++;
            if (restChecksStillTruncated) {
              return Response.json({
                total_count: 1500,
                check_runs: Array.from({ length: 100 }, (_, i) => ({
                  id: i + 1,
                  name: i === 0 ? BRIDGE_CONFIG.requiredTier0CheckName : `ok-${i}`,
                  status: 'completed',
                  conclusion: 'success',
                })),
              });
            }
            return Response.json({
              total_count: 2,
              check_runs: [
                { id: 1, name: BRIDGE_CONFIG.requiredTier0CheckName, status: 'completed', conclusion: 'success' },
                { id: 2, name: 'Tier-1 E2E (smoke-dpr1)', status: 'completed', conclusion: 'failure' },
              ],
            });
          }
          if (u.includes('/graphql')) {
            const q = String(body?.query ?? '');
            if (q.includes('issue(number: $num)')) {
              return Response.json({
                data: {
                  repository: {
                    issue: {
                      id: 'I_985',
                      number: 985,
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
                            id: 'PVTI_985',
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
                          number: 9850,
                          isDraft: false,
                          headRefName: 'agent/issue-985',
                          headRefOid: SHA,
                          baseRefName: 'main',
                          mergeable: 'MERGEABLE',
                          updatedAt: new Date(T0 - 300_000).toISOString(),
                          changedFiles: 1,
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
                                commit: { oid: SHA },
                                submittedAt: new Date(T0 - 240_000).toISOString(),
                              },
                            ],
                          },
                          comments: { totalCount: 0, nodes: [] },
                          commits: {
                            nodes: [
                              {
                                commit: {
                                  statusCheckRollup: {
                                    contexts: {
                                      pageInfo: { hasNextPage: false },
                                      nodes: [
                                        {
                                          databaseId: 1,
                                          name: BRIDGE_CONFIG.requiredTier0CheckName,
                                          status: 'COMPLETED',
                                          conclusion: 'SUCCESS',
                                          checkSuite: { app: { slug: 'github-actions' } },
                                          annotations: { totalCount: 0 },
                                        },
                                      ],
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
            if (q.includes('comments(last: 100)')) {
              return Response.json({ data: { repository: { issue: { comments: { nodes: [] } } } } });
            }
            if (q.includes('updateProjectV2ItemFieldValue')) {
              return Response.json({ data: { updateProjectV2ItemFieldValue: { projectV2Item: { id: 'PVTI_985' } } } });
            }
            return Response.json({ data: { repository: { pullRequests: { nodes: [] } } } });
          }
          if (method === 'POST' && u.includes('/comments')) return Response.json({ id: 99 });
          return Response.json({});
        };
        const mkTruncCheckBoard = async (_t, b) => {
          b.used += 1;
          return {
            openIssuesTruncated: false,
            openPrsTruncated: false,
            closedIssuesTruncated: false,
            closedNeedsDone: [],
            orphanAgentPrs: [],
            dependabotPrs: [],
            openIssues: [
              makeIssue({
                issueNumber: 985,
                projectItemId: 'PVTI_985',
                projectStatus: 'In review',
                openPr: {
                  prNumber: 9850,
                  headRef: 'agent/issue-985',
                  headSha: SHA,
                  baseRef: 'main',
                  isDraft: false,
                  mergeable: 'MERGEABLE',
                  inMergeQueue: false,
                  autoMergeEnabled: false,
                  updatedAtMs: T0 - 300_000,
                  reviews: [
                    {
                      authorLogin: BOT_LOGINS.review,
                      state: 'APPROVED',
                      commitOid: SHA,
                      submittedAtMs: T0 - 240_000,
                    },
                  ],
                  comments: [],
                  checkRuns: [
                    { id: 1, name: BRIDGE_CONFIG.requiredTier0CheckName, status: 'completed', conclusion: 'success' },
                  ],
                  checkRunsTruncated: true,
                },
              }),
            ],
          };
        };
        const truncBlocked = await handleScheduled({ cron: '*/2 * * * *' }, env, {
          nowMs: T0,
          fetchSnapshot: mkTruncCheckBoard,
        });
        assert.equal(restCheckCalls > 0, true, 'Step 3 refresh must inspect REST check-runs when checkRunsTruncated');
        assert.deepEqual(
          truncBlocked.reconciled.reviewsDispatched,
          [],
          'still-truncated checkRuns after refresh must fail closed and never dispatch auto-merge',
        );
        assert.deepEqual(truncBlocked.reconciled.workersDispatched, []);

        restChecksStillTruncated = false;
        const truncRevealedFail = await handleScheduled({ cron: '*/2 * * * *' }, env, {
          nowMs: T0 + 120_000,
          fetchSnapshot: mkTruncCheckBoard,
        });
        assert.deepEqual(truncRevealedFail.reconciled.reviewsDispatched, []);
        assert.deepEqual(
          truncRevealedFail.reconciled.workersDispatched,
          [985],
          'full REST check-run refresh revealing failing check must dispatch fix worker instead of auto-merge',
        );

        // Step 5: pending client-error-drain on a >15-comment issue (commentsTruncated=true) MUST still
        // replay from the visible newest-15 window, while an already-dispatched drain stays idle!
        const redrivePosted = [];
        globalThis.fetch = async (url, init = {}) => {
          const u = String(url);
          const method = String(init.method ?? 'GET').toUpperCase();
          if (u.includes('/access_tokens')) {
            return Response.json({ token: 'ghs_test', expires_at: new Date(T0 + 3_600_000).toISOString() });
          }
          if (method === 'GET' && u.endsWith('/issues/809')) {
            return Response.json({
              number: 809,
              state: 'open',
              body: `${BRIDGE_CONFIG.clientErrorTriageMarker}\ntriage body`,
              user: { login: BOT_LOGINS.bridge },
              labels: [],
            });
          }
          if (method === 'GET' && u.includes('/issues/809/comments')) {
            const pageMatch = /[?&]page=(\d+)/.exec(u);
            if (pageMatch && Number(pageMatch[1]) > 1) return Response.json([]);
            return Response.json([
              ...Array.from({ length: 16 }, (_, idx) => ({
                id: idx + 1,
                user: { login: 'pycabbage', type: 'User' },
                body: `chatter ${idx + 1}`,
                created_at: new Date(T0 - (20 - idx) * 60_000).toISOString(),
              })),
              {
                id: 17,
                user: { login: BOT_LOGINS.worker, type: 'Bot' },
                body: '<!-- harness-v3:client-error-drain -->',
                created_at: new Date(T0 - 15_000).toISOString(),
              },
            ]);
          }
          if (method === 'POST' && u.endsWith('/issues/809/comments')) {
            redrivePosted.push(JSON.parse(String(init.body ?? '{}')).body);
            return Response.json({ id: 999 });
          }
          return Response.json({});
        };
        const truncDrainRes = await handleScheduled({ cron: '*/2 * * * *' }, env, {
          nowMs: T0,
          fetchSnapshot: async (_t, b) => {
            b.used += 1;
            return {
              openIssuesTruncated: false,
              openPrsTruncated: false,
              closedIssuesTruncated: false,
              closedNeedsDone: [],
              orphanAgentPrs: [],
              dependabotPrs: [],
              openIssues: [
                makeIssue({
                  issueNumber: 809,
                  isTask: false,
                  authorTrusted: false,
                  isClientErrorTriage: true,
                  commentsTruncated: true,
                  comments: [
                    ...Array.from({ length: 14 }, (_, idx) => ({
                      authorLogin: 'pycabbage',
                      body: `chatter ${idx + 3}`,
                      createdAtMs: T0 - (18 - idx) * 60_000,
                    })),
                    {
                      authorLogin: BOT_LOGINS.worker,
                      body: '<!-- harness-v3:client-error-drain -->',
                      createdAtMs: T0 - 15_000,
                    },
                  ],
                }),
                makeIssue({
                  issueNumber: 810,
                  isTask: false,
                  authorTrusted: false,
                  isClientErrorTriage: true,
                  commentsTruncated: true,
                  comments: [
                    ...Array.from({ length: 13 }, (_, idx) => ({
                      authorLogin: 'pycabbage',
                      body: `chatter ${idx + 3}`,
                      createdAtMs: T0 - (18 - idx) * 60_000,
                    })),
                    {
                      authorLogin: BOT_LOGINS.worker,
                      body: '<!-- harness-v3:client-error-drain -->',
                      createdAtMs: T0 - 20_000,
                    },
                    {
                      authorLogin: BOT_LOGINS.bridge,
                      body: `${BRIDGE_CONFIG.dispatchMarkerPrefix}{"target":"pm","issue":810,"mode":"client-error","idempotency_key":"pm:client-error:810:1"} -->`,
                      createdAtMs: T0 - 10_000,
                    },
                  ],
                }),
              ],
            };
          },
        });
        assert.deepEqual(
          truncDrainRes.reconciled.clientErrorRedrives,
          [809],
          'pending client-error-drain visible in newest 15 comments must replay even when commentsTruncated=true (and skip already-dispatched #810)',
        );
        assert.equal(redrivePosted.length, 1);
        assert.equal(redrivePosted[0].includes('"mode":"client-error"'), true);
      } finally {
        globalThis.fetch = prevStep3Fetch;
      }
    } finally {
      globalThis.fetch = prevFetch;
      clearTokenCache();
    }
  });

  it('parks blocked open-PR parents without dispatching/halting and auto-dispatches In-review open-PR dependents when their last blocker closes', async () => {
    const ksKv = createMemoryKv({ agent_kill_switch: 'off' });
    const env = {
      GITHUB_APP_ID: '123',
      GITHUB_APP_INSTALLATION_ID: '456',
      GITHUB_APP_PRIVATE_KEY: TEST_PEM,
      GITHUB_WEBHOOK_SECRET: 'wh-blocked-pr',
      KILL_SWITCH_KV: ksKv,
    };
    const sign = (body) => `sha256=${createHmac('sha256', 'wh-blocked-pr').update(body).digest('hex')}`;
    const postedComments = [];
    const statusUpdates = [];
    let blocker3235Open = true;
    const prevFetch = globalThis.fetch;
    clearTokenCache();
    globalThis.fetch = async (url, init) => {
      const u = String(url);
      const method = init?.method ?? 'GET';
      const body = init?.body ? JSON.parse(String(init.body)) : null;
      if (u.includes('/access_tokens')) {
        return Response.json({ token: 'ghs_bpr', expires_at: new Date(T0 + 3600_000).toISOString() });
      }
      if (u.includes('/graphql')) {
        const q = String(body?.query ?? '');
        if (q.includes('updateProjectV2ItemFieldValue')) {
          statusUpdates.push({ item: body.variables.item, option: body.variables.option });
          return Response.json({
            data: { updateProjectV2ItemFieldValue: { projectV2Item: { id: body.variables.item } } },
          });
        }
        if (q.includes('comments(last: 100)')) {
          return Response.json({ data: { repository: { issue: { comments: { nodes: [] } } } } });
        }
        if (q.includes('blocking(first: 50')) {
          const nodes =
            body.variables.num === 3235
              ? [
                  {
                    number: 3114,
                    state: 'OPEN',
                    issueType: { name: 'Task' },
                    author: { __typename: 'User', login: 'pycabbage' },
                  },
                  {
                    number: 3116,
                    state: 'OPEN',
                    issueType: { name: 'Task' },
                    author: { __typename: 'User', login: 'pycabbage' },
                  },
                ]
              : [];
          return Response.json({
            data: {
              repository: { issue: { blocking: { pageInfo: { hasNextPage: false, endCursor: null }, nodes } } },
            },
          });
        }
        if (q.includes('issue(number: $num)')) {
          const num = body.variables.num;
          if (num === 3235) {
            return Response.json({
              data: {
                repository: {
                  issue: {
                    id: 'I_3235',
                    number: 3235,
                    state: blocker3235Open ? 'OPEN' : 'CLOSED',
                    stateReason: blocker3235Open ? null : 'COMPLETED',
                    body: 'Prereq task',
                    author: { __typename: 'User', login: 'pycabbage' },
                    issueType: { name: 'Task' },
                    labels: { pageInfo: { hasNextPage: false }, nodes: [] },
                    blockedBy: { pageInfo: { hasNextPage: false }, nodes: [] },
                    projectItems: {
                      nodes: [
                        {
                          id: 'PVTI_3235',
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
          if (num === 3114 || num === 3116) {
            const isApproved = num === 3116;
            const prNum = isApproved ? 3221 : 3220;
            return Response.json({
              data: {
                repository: {
                  issue: {
                    id: `I_${num}`,
                    number: num,
                    state: 'OPEN',
                    stateReason: null,
                    body: 'Parent task',
                    author: { __typename: 'User', login: 'pycabbage' },
                    issueType: { name: 'Task' },
                    labels: { pageInfo: { hasNextPage: false }, nodes: [] },
                    blockedBy: {
                      pageInfo: { hasNextPage: false },
                      nodes: [{ number: 3235, state: blocker3235Open ? 'OPEN' : 'CLOSED' }],
                    },
                    projectItems: {
                      nodes: [
                        {
                          id: `PVTI_${num}`,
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
                        number: prNum,
                        isDraft: false,
                        headRefName: `agent/issue-${num}`,
                        headRefOid: SHA,
                        baseRefName: 'main',
                        mergeable: 'MERGEABLE',
                        updatedAt: new Date(T0 - 60_000).toISOString(),
                        changedFiles: 1,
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
                              state: isApproved ? 'APPROVED' : 'CHANGES_REQUESTED',
                              commit: { oid: SHA },
                              submittedAt: new Date(T0 - 30_000).toISOString(),
                            },
                          ],
                        },
                        comments: { totalCount: 0, nodes: [] },
                        commits: {
                          nodes: [
                            {
                              commit: {
                                statusCheckRollup: {
                                  contexts: {
                                    pageInfo: { hasNextPage: false },
                                    nodes: [
                                      {
                                        databaseId: 1,
                                        name: BRIDGE_CONFIG.requiredTier0CheckName,
                                        status: 'COMPLETED',
                                        conclusion: 'SUCCESS',
                                        checkSuite: { app: { slug: 'github-actions' } },
                                        annotations: { totalCount: 0 },
                                      },
                                    ],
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
        }
        return Response.json({ data: { repository: { pullRequests: { nodes: [] } } } });
      }
      if (method === 'GET' && u.includes('/search/issues')) return Response.json({ total_count: 0, items: [] });
      if (method === 'POST' && u.includes('/comments')) {
        postedComments.push({ u, body: body.body });
        return Response.json({ id: postedComments.length });
      }
      return Response.json({});
    };

    try {
      const blockedPr3220 = {
        prNumber: 3220,
        headRef: 'agent/issue-3114',
        headSha: SHA,
        baseRef: 'main',
        isDraft: false,
        mergeable: 'MERGEABLE',
        autoMergeEnabled: false,
        inMergeQueue: false,
        updatedAtMs: T0 - 60_000,
        reviews: [
          { authorLogin: BOT_LOGINS.review, state: 'CHANGES_REQUESTED', commitOid: SHA, submittedAtMs: T0 - 30_000 },
        ],
        reviewsTruncated: false,
        checkRuns: [{ id: 1, name: BRIDGE_CONFIG.requiredTier0CheckName, status: 'completed', conclusion: 'failure' }],
        checkRunsTruncated: false,
        comments: [],
        commentsTruncated: false,
        hasCodeQlAnnotations: false,
      };
      const approvedPr3221 = {
        ...blockedPr3220,
        prNumber: 3221,
        headRef: 'agent/issue-3116',
        reviews: [{ authorLogin: BOT_LOGINS.review, state: 'APPROVED', commitOid: SHA, submittedAtMs: T0 - 30_000 }],
        checkRuns: [{ id: 1, name: BRIDGE_CONFIG.requiredTier0CheckName, status: 'completed', conclusion: 'success' }],
      };

      // 1. While #3235 is OPEN: cron parks #3114 (CR + CI fail) & #3116 (approved green) in Backlog
      //    with ZERO worker dispatches, ZERO review dispatches, and ZERO halts!
      const blockedTick = await handleScheduled({ cron: '*/2 * * * *' }, env, {
        nowMs: T0,
        fetchSnapshot: async (_t, b) => {
          b.used += 2;
          return {
            openIssuesTruncated: false,
            openPrsTruncated: false,
            closedIssuesTruncated: false,
            closedNeedsDone: [],
            orphanAgentPrs: [],
            openIssues: [
              makeIssue({
                issueNumber: 3114,
                projectItemId: 'PVTI_3114',
                projectStatus: 'In review',
                openBlockedBy: [3235],
                openPr: blockedPr3220,
              }),
              makeIssue({
                issueNumber: 3116,
                projectItemId: 'PVTI_3116',
                projectStatus: 'In review',
                openBlockedBy: [3235],
                openPr: approvedPr3221,
              }),
            ],
            dependabotPrs: [],
          };
        },
      });
      assert.deepEqual(blockedTick.reconciled.workersDispatched, []);
      assert.deepEqual(blockedTick.reconciled.reviewsDispatched, []);
      assert.deepEqual(blockedTick.reconciled.halted, []);
      assert.deepEqual(
        [...blockedTick.reconciled.statusSynced].sort((a, b) => a - b),
        [3114, 3116],
      );
      assert.equal(postedComments.length, 0, 'blocked open-PR parents must produce 0 dispatch/halt comments');

      // 2. When #3235 closes: cron Step 1 MUST NOT skip In-review open-PR dependents #3114 and #3116!
      //    #3114 dispatches worker (reason='unblocked') and #3116 dispatches auto-merge review-recheck!
      blocker3235Open = false;
      const unblockCronTick = await handleScheduled({ cron: '*/2 * * * *' }, env, {
        nowMs: T0 + 120_000,
        fetchSnapshot: async (_t, b) => {
          b.used += 2;
          return {
            openIssuesTruncated: false,
            openPrsTruncated: false,
            closedIssuesTruncated: false,
            closedNeedsDone: [{ issueNumber: 3235, nodeId: 'I_3235', projectItemId: 'PVTI_3235' }],
            orphanAgentPrs: [],
            openIssues: [
              makeIssue({
                issueNumber: 3114,
                projectItemId: 'PVTI_3114',
                projectStatus: 'In review',
                openBlockedBy: [3235],
                openPr: blockedPr3220,
              }),
              makeIssue({
                issueNumber: 3116,
                projectItemId: 'PVTI_3116',
                projectStatus: 'In review',
                openBlockedBy: [3235],
                openPr: approvedPr3221,
              }),
            ],
            dependabotPrs: [],
          };
        },
      });
      assert.deepEqual(unblockCronTick.reconciled.doneSynced, [3235]);
      assert.deepEqual(
        unblockCronTick.reconciled.workersDispatched,
        [3114],
        'cron Step 1 must auto-dispatch In-review open-PR parent #3114 when its blocker #3235 closes',
      );
      assert.deepEqual(
        unblockCronTick.reconciled.reviewsDispatched,
        [3221],
        'cron Step 1 must dispatch auto-merge review-recheck for approved green open-PR parent #3116 on unblock',
      );
      assert.equal(
        postedComments.some(
          (c) =>
            c.u.endsWith('/issues/3114/comments') &&
            c.body.includes('"target":"worker"') &&
            c.body.includes('"reason":"unblocked"'),
        ),
        true,
      );

      // 3. Same unblock via issues.closed webhook on #3235 directly dispatches #3114 and #3116 cleanly!
      postedComments.length = 0;
      const closePayload = JSON.stringify({
        action: 'closed',
        repository: { full_name: BRIDGE_CONFIG.repoFull },
        issue: { number: 3235, state: 'closed', state_reason: 'completed' },
      });
      const whResp = await app.fetch(
        new Request('https://bridge/webhook', {
          method: 'POST',
          headers: { 'x-hub-signature-256': sign(closePayload), 'x-github-event': 'issues' },
          body: closePayload,
        }),
        env,
      );
      assert.equal(whResp.status, 200);
      const whJson = await whResp.json();
      assert.deepEqual(whJson.unblocked, [3114, 3116]);
      assert.equal(
        postedComments.some(
          (c) =>
            c.u.endsWith('/issues/3114/comments') &&
            c.body.includes('"target":"worker"') &&
            c.body.includes('"reason":"unblocked"'),
        ),
        true,
      );
      assert.equal(
        postedComments.some(
          (c) =>
            c.u.endsWith('/issues/3221/comments') &&
            c.body.includes('"target":"review-recheck"') &&
            c.body.includes('"mode":"auto-merge"'),
        ),
        true,
      );
    } finally {
      globalThis.fetch = prevFetch;
      clearTokenCache();
    }
  });
});
