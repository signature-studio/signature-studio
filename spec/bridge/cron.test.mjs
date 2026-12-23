import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { describe, it } from 'node:test';
import { BOT_LOGINS, BRIDGE_CONFIG, CRON_LIMITS, FSM_THRESHOLDS } from '../../pm-work/project-bridge/src/config.ts';
import { clearTokenCache } from '../../pm-work/project-bridge/src/github.ts';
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

  it('reconciles closed->Done, fake Ready blocked->Backlog, unblocked->worker+In progress, stale >180m, green PR->auto-merge, and skips needs-owner/MQ', async () => {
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
      if (u.includes('/access_tokens')) {
        return Response.json({ token: 'ghs_cron', expires_at: new Date(T0 + 3600_000).toISOString() });
      }
      if (u.includes('/graphql')) {
        const body = JSON.parse(String(init?.body ?? '{}'));
        if (String(body.query).includes('updateProjectV2ItemFieldValue')) {
          statusUpdates.push({ item: body.variables.item, option: body.variables.option });
          return Response.json({
            data: { updateProjectV2ItemFieldValue: { projectV2Item: { id: body.variables.item } } },
          });
        }
        if (String(body.query).includes('mergeQueueEntry')) {
          return Response.json({ data: { repository: { pullRequests: { nodes: [] } } } });
        }
        return Response.json({ data: {} });
      }
      if (method === 'POST' && u.includes('/comments')) {
        postedComments.push({ u, body: JSON.parse(String(init.body)).body });
        return Response.json({ id: 1 });
      }
      if (method === 'GET' && u.includes('/pulls/99/files')) {
        return Response.json([{ filename: 'app/package.json', status: 'modified' }]);
      }
      return Response.json({});
    };

    try {
      const board = {
        closedNeedsDone: [{ issueNumber: 10, nodeId: 'I_10', projectItemId: 'PVTI_10' }],
        orphanAgentPrs: [],
        openIssues: [
          // Fake Ready with open blocker -> must snap back to Backlog (never launched!)
          makeIssue({ issueNumber: 201, projectItemId: 'PVTI_201', projectStatus: 'Ready', openBlockedBy: [999] }),
          // Halted needs-owner -> NEVER launched
          makeIssue({
            issueNumber: 202,
            projectItemId: 'PVTI_202',
            projectStatus: 'Backlog',
            hasNeedsOwnerLabel: true,
          }),
          // Unblocked Ready task -> fire worker + move In progress!
          makeIssue({ issueNumber: 203, projectItemId: 'PVTI_203', projectStatus: 'Ready' }),
          // Stale >180m worker dispatch -> recovers with attempt=2
          makeIssue({
            issueNumber: 204,
            projectItemId: 'PVTI_204',
            projectStatus: 'In progress',
            comments: [
              {
                authorLogin: BOT_LOGINS.bridge,
                body: `<!-- harness-v3:dispatch ${JSON.stringify({ target: 'worker', issue: 204, attempt: 1, model_tier: 'primary', idempotency_key: 'worker:204:1' })} -->`,
                createdAtMs: T0 - FSM_THRESHOLDS.staleRecoveryMs - 1000,
              },
            ],
          }),
          // Active <180m worker dispatch -> left alone (no duplicate!)
          makeIssue({
            issueNumber: 205,
            projectItemId: 'PVTI_205',
            projectStatus: 'In progress',
            comments: [
              {
                authorLogin: BOT_LOGINS.bridge,
                body: `<!-- harness-v3:dispatch ${JSON.stringify({ target: 'worker', issue: 205, attempt: 1, model_tier: 'primary', idempotency_key: 'worker:205:1' })} -->`,
                createdAtMs: T0 - 30 * 60_000,
              },
            ],
          }),
          // Open PR: oc-pm APPROVED + Tier-0 green + auto_merge == null -> dispatch review-recheck auto-merge
          makeIssue({
            issueNumber: 206,
            projectItemId: 'PVTI_206',
            projectStatus: 'In review',
            openPr: {
              prNumber: 606,
              headRef: 'agent/issue-206',
              headSha: SHA,
              baseRef: 'main',
              isDraft: false,
              mergeable: 'MERGEABLE',
              autoMergeEnabled: false,
              inMergeQueue: false,
              updatedAtMs: T0 - 60_000,
              reviews: [
                { authorLogin: BOT_LOGINS.review, state: 'APPROVED', commitOid: SHA, submittedAtMs: T0 - 30_000 },
              ],
              checkRuns: [
                { id: 1, name: BRIDGE_CONFIG.requiredTier0CheckName, status: 'completed', conclusion: 'success' },
              ],
              comments: [],
            },
          }),
          // Open PR in Merge Queue -> keep In review, zero worker dispatch
          makeIssue({
            issueNumber: 207,
            projectItemId: 'PVTI_207',
            projectStatus: 'In progress',
            openPr: {
              prNumber: 607,
              headRef: 'agent/issue-207',
              headSha: SHA,
              baseRef: 'main',
              isDraft: false,
              mergeable: 'CONFLICTING',
              autoMergeEnabled: true,
              inMergeQueue: true,
              updatedAtMs: T0 - 60_000,
              reviews: [],
              checkRuns: [],
              comments: [],
            },
          }),
        ],
        dependabotPrs: [
          {
            prNumber: 99,
            headRef: 'dependabot/npm_and_yarn/app/hono-4.13.25',
            headSha: SHA,
            baseRef: 'main',
            isDraft: false,
            changedFiles: 1,
            autoMergeEnabled: false,
            comments: [],
            checkRuns: [],
            checkRunsTruncated: false,
          },
        ],
      };

      const res = await handleScheduled({ cron: '*/2 * * * *' }, env, {
        nowMs: T0,
        fetchSnapshot: async (_tok, budget) => {
          budget.used += 3;
          return board;
        },
      });

      assert.equal(res.killSwitch, false);
      assert.deepEqual(res.reconciled.doneSynced, [10]);
      assert.deepEqual(res.reconciled.reviewsDispatched, [606]);
      assert.deepEqual(res.reconciled.workersDispatched, [203, 204]);
      assert.deepEqual(res.reconciled.statusSynced, [201, 207]);
      assert.deepEqual(res.dependabotSweep?.dispatched, [99]);
      assert.ok(res.subrequestsUsed <= CRON_LIMITS.maxScheduledSubrequests);
      assert.equal(ksKv.writes.length, 0);

      // Verify fake Ready #201 was snapped back to Backlog and MQ #207 synced to In review
      assert.equal(
        statusUpdates.some((s) => s.item === 'PVTI_201' && s.option === BRIDGE_CONFIG.statusOptions.Backlog),
        true,
      );
      assert.equal(
        statusUpdates.some((s) => s.item === 'PVTI_207' && s.option === BRIDGE_CONFIG.statusOptions['In review']),
        true,
      );
      // Verify #202 (needs-owner) and #205 (active run) were never dispatched
      assert.equal(
        postedComments.some((c) => c.u.includes('/issues/202/')),
        false,
      );
      assert.equal(
        postedComments.some((c) => c.u.includes('/issues/205/')),
        false,
      );
    } finally {
      globalThis.fetch = prevFetch;
      clearTokenCache();
    }
  });

  it('strictly enforces MAX_SCHEDULED_SUBREQUESTS = 40 budget cap', async () => {
    const ksKv = createMemoryKv({ agent_kill_switch: 'off' });
    const env = {
      GITHUB_APP_ID: '123',
      GITHUB_APP_INSTALLATION_ID: '456',
      GITHUB_APP_PRIVATE_KEY: TEST_PEM,
      GITHUB_WEBHOOK_SECRET: 'wh',
      KILL_SWITCH_KV: ksKv,
    };

    let fetchCalls = 0;
    const prevFetch = globalThis.fetch;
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

    try {
      const manyIssues = Array.from({ length: 30 }, (_, i) =>
        makeIssue({ issueNumber: 300 + i, projectItemId: `PVTI_${300 + i}`, projectStatus: 'Ready' }),
      );
      const res = await handleScheduled({ cron: '*/2 * * * *' }, env, {
        nowMs: T0,
        fetchSnapshot: async (_tok, budget) => {
          budget.used += 5;
          return { closedNeedsDone: [], orphanAgentPrs: [], openIssues: manyIssues, dependabotPrs: [] };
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
