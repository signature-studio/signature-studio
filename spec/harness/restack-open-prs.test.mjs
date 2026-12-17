// spec/harness/restack-open-prs.test.mjs
// Behavioral tests for tools/harness/restack-open-prs.mjs (full V2 parity superset):
// Verifies multi-page GraphQL pagination + fail-closed MQ truncation, GitHub auto-retargeted children
// (AutomaticBaseChangeSucceededEvent / BaseRefChangedEvent), conflict issue notification, orphan closure,
// post-push merge-ready enqueue sweep with bidirectional Dependabot/worker MQ isolation, and restackExitCode.
import assert from 'node:assert/strict';
import test from 'node:test';
import { DEPENDABOT_LOGIN, REVIEW_BOT_LOGIN, WORKER_BOT_LOGIN } from '../../tools/harness/constants.mjs';
import {
  applyRestackTargets,
  enqueueMergeReadyPrs,
  extractMergedParentBranches,
  fetchOpenPrsGraphql,
  isStuckWorkerConflict,
  restackExitCode,
  selectMergeReadyCandidates,
  selectRestackTargets,
} from '../../tools/harness/restack-open-prs.mjs';

const REPO = 'signature-studio/signature-studio';
const HEAD_SHA = 'a'.repeat(40);
const MERGE_SHA = '2'.repeat(40);
const WORKER_SHORT = WORKER_BOT_LOGIN.replace(/\[bot\]$/i, '');
const DEP_SHORT = DEPENDABOT_LOGIN.replace(/\[bot\]$/i, '');

function makeGqlPr(number, headRefName, baseRefName, overrides = {}) {
  return {
    number,
    isDraft: false,
    headRefName,
    baseRefName,
    headRefOid: HEAD_SHA,
    mergeable: 'MERGEABLE',
    mergeStateStatus: 'CLEAN',
    author: { __typename: 'Bot', login: WORKER_SHORT },
    headRepository: { nameWithOwner: REPO },
    baseRepository: { nameWithOwner: REPO },
    mergeQueueEntry: null,
    autoMergeRequest: null,
    timelineItems: { nodes: [] },
    ...overrides,
  };
}

test('restack-open-prs: fetchOpenPrsGraphql paginates and fails closed on pagination cap or missing endCursor', () => {
  const multiPage = fetchOpenPrsGraphql(REPO, (args) => {
    const hasCursor = args.some((a) => a.startsWith('cursor='));
    return JSON.stringify({
      data: {
        repository: {
          mergeQueue: { entries: { totalCount: 0, nodes: [] } },
          pullRequests: hasCursor
            ? {
                pageInfo: { hasNextPage: false, endCursor: null },
                nodes: [makeGqlPr(202, 'agent/issue-20', 'agent/issue-10')],
              }
            : {
                pageInfo: { hasNextPage: true, endCursor: 'CUR_1' },
                nodes: [makeGqlPr(101, 'agent/issue-11', 'main')],
              },
        },
      },
    });
  });
  assert.equal(multiPage.truncated, false);
  assert.equal(multiPage.nodes.length, 2);
  assert.equal(multiPage.mergeQueueCount, 0);
  assert.equal(multiPage.mergeQueueHasDependabot, false);

  // Pagination cap reached -> truncated=true & fail-closed null MQ counts
  const capHit = fetchOpenPrsGraphql(
    REPO,
    (args) => {
      const hasCursor = args.some((a) => a.startsWith('cursor='));
      return JSON.stringify({
        data: {
          repository: {
            mergeQueue: { entries: { totalCount: 0, nodes: [] } },
            pullRequests: {
              pageInfo: { hasNextPage: true, endCursor: hasCursor ? 'CUR_2' : 'CUR_1' },
              nodes: [makeGqlPr(hasCursor ? 202 : 201, 'agent/issue-20', 'agent/issue-10')],
            },
          },
        },
      });
    },
    { maxPages: 2 },
  );
  assert.equal(capHit.truncated, true);
  assert.match(capHit.truncationReason, /pagination-cap-reached/);
  assert.equal(capHit.mergeQueueCount, null);
  assert.equal(capHit.mergeQueueHasDependabot, null);

  // Missing endCursor when hasNextPage=true
  const missingCursor = fetchOpenPrsGraphql(REPO, () =>
    JSON.stringify({
      data: {
        repository: {
          mergeQueue: { entries: { totalCount: 0, nodes: [] } },
          pullRequests: {
            pageInfo: { hasNextPage: true, endCursor: null },
            nodes: [makeGqlPr(301, 'agent/issue-30', 'agent/issue-10')],
          },
        },
      },
    }),
  );
  assert.equal(missingCursor.truncated, true);
  assert.match(missingCursor.truncationReason, /missing-end-cursor/);
  assert.equal(missingCursor.mergeQueueCount, null);
});

test('restack-open-prs: selectRestackTargets selects both un-retargeted AND GitHub auto-retargeted children (AutomaticBaseChangeSucceededEvent / BaseRefChangedEvent)', () => {
  const mergedAt = '2026-12-18T00:00:00Z';
  const mergedParents = extractMergedParentBranches(
    [
      {
        number: 100,
        merged_at: mergedAt,
        merge_commit_sha: MERGE_SHA,
        base: { ref: 'main' },
        head: { ref: 'agent/issue-10' },
      },
    ],
    new Set([MERGE_SHA]),
  );
  assert.equal(mergedParents.has('agent/issue-10'), true);

  const openPrs = [
    // Still pointing at merged parent branch -> needsRetarget: true
    makeGqlPr(201, 'agent/issue-20', 'agent/issue-10'),
    // GitHub auto-retargeted to main via AutomaticBaseChangeSucceededEvent -> needsRetarget: false
    makeGqlPr(202, 'agent/issue-21', 'main', {
      timelineItems: {
        nodes: [
          {
            __typename: 'AutomaticBaseChangeSucceededEvent',
            oldBase: 'agent/issue-10',
            newBase: 'main',
            createdAt: '2026-12-18T00:00:05Z',
          },
        ],
      },
    }),
    // Retargeted via BaseRefChangedEvent within window -> needsRetarget: false
    makeGqlPr(203, 'agent/issue-22', 'main', {
      timelineItems: {
        nodes: [
          {
            __typename: 'BaseRefChangedEvent',
            previousRefName: 'agent/issue-10',
            currentRefName: 'main',
            createdAt: '2026-12-18T00:02:00Z',
          },
        ],
      },
    }),
    // Outside retarget window -> ignored
    makeGqlPr(204, 'agent/issue-23', 'main', {
      timelineItems: {
        nodes: [
          {
            __typename: 'AutomaticBaseChangeSucceededEvent',
            oldBase: 'agent/issue-10',
            newBase: 'main',
            createdAt: '2026-12-18T05:00:00Z',
          },
        ],
      },
    }),
    // Draft PR -> ignored
    makeGqlPr(205, 'agent/issue-24', 'agent/issue-10', { isDraft: true }),
  ];

  const targets = selectRestackTargets({ repo: REPO, mergedParents, openPrs });
  assert.deepEqual(
    targets.map((t) => ({ number: t.number, needsRetarget: t.needsRetarget })),
    [
      { number: 201, needsRetarget: true },
      { number: 202, needsRetarget: false },
      { number: 203, needsRetarget: false },
    ],
  );
});

test('restack-open-prs: applyRestackTargets notifies worker issue on conflict, closes orphans, and restackExitCode returns 1 on errors', () => {
  const calls = [];
  const targets = [
    // #301: linked issue #301 is closed -> closes orphan PR
    { number: 301, headRef: 'agent/issue-301', headSha: HEAD_SHA, parentBranch: 'agent/issue-10', needsRetarget: true },
    // #302: update-branch hits 422 merge conflict -> posts harness-v3:restack-conflict comment on issue #302
    {
      number: 302,
      headRef: 'agent/issue-302',
      headSha: HEAD_SHA,
      parentBranch: 'agent/issue-10',
      needsRetarget: false,
    },
    // #303: PATCH base=main fails with 500 -> status: error -> restackExitCode returns 1
    { number: 303, headRef: 'agent/issue-303', headSha: HEAD_SHA, parentBranch: 'agent/issue-10', needsRetarget: true },
  ];

  const results = applyRestackTargets(REPO, targets, (args) => {
    calls.push(args);
    const joined = args.join(' ');
    if (joined === `api repos/${REPO}/issues/301`) return JSON.stringify({ state: 'closed' });
    if (args[0] === 'pr' && args[1] === 'close' && args[2] === '301') return '';
    if (joined === `api repos/${REPO}/issues/302` || joined === `api repos/${REPO}/issues/303`) {
      return JSON.stringify({ state: 'open' });
    }
    if (joined.includes('repos/signature-studio/signature-studio/pulls/302/update-branch')) {
      throw new Error('gh: merge conflict between base and head (HTTP 422)');
    }
    if (args[0] === 'issue' && args[1] === 'comment' && args[2] === '302') return '';
    if (joined.includes('PATCH') && joined.includes('pulls/303')) {
      throw new Error('gh: HTTP 500 Internal Server Error');
    }
    return '{}';
  });

  assert.equal(results[0].status, 'orphan-closed');
  assert.equal(results[1].status, 'conflict-or-skipped');
  assert.equal(results[1].conflictNotified, true);
  assert.ok(
    calls.some(
      (a) =>
        a[0] === 'issue' &&
        a[1] === 'comment' &&
        a[2] === '302' &&
        a.some((s) => s.includes('<!-- harness-v3:restack-conflict pr=#302 -->')),
    ),
    'must post harness-v3:restack-conflict comment on linked worker issue #302',
  );
  assert.equal(results[2].status, 'error');

  // restackExitCode returns 1 whenever any restack OR enqueue entry has status === 'error', and 0 otherwise
  assert.equal(restackExitCode(results, []), 1);
  assert.equal(restackExitCode([results[0], results[1]], [{ status: 'enqueued' }]), 0);
  assert.equal(restackExitCode([], [{ status: 'error' }]), 1);
});

test('restack-open-prs: enqueueMergeReadyPrs sweeps ready PRs, closes orphans, and isolates Dependabot vs worker MQ', () => {
  const openPrs = [
    makeGqlPr(401, 'agent/issue-401', 'main'),
    makeGqlPr(402, 'dependabot/npm_and_yarn/app/vite-6.0.0', 'main', {
      author: { __typename: 'Bot', login: DEP_SHORT },
    }),
  ];
  const candidates = selectMergeReadyCandidates({ repo: REPO, openPrs });
  assert.deepEqual(
    candidates.map((c) => c.number),
    [401, 402],
  );

  // isStuckWorkerConflict recognizes open conflicting worker PR on main
  assert.equal(
    isStuckWorkerConflict(
      {
        state: 'open',
        draft: false,
        mergeable: false,
        mergeable_state: 'dirty',
        mergeQueueEntry: null,
        base: { ref: 'main', repo: { full_name: REPO } },
        head: { ref: 'agent/issue-401', sha: HEAD_SHA, repo: { full_name: REPO } },
        user: { login: WORKER_BOT_LOGIN },
        labels: [],
      },
      HEAD_SHA,
      { repo: REPO, hasMergeQueue: true },
    ),
    true,
  );

  const greenCheckRuns = [
    'Tier-0 Fast Gate (<3m, App Build + Guards + Diff Review)',
    'LLM Code Review',
    'Tier-1 E2E (smoke-dpr1, Reusing Cached WASM)',
    'Tier-1 E2E (smoke-dpr2, Reusing Cached WASM)',
    'Tier-1 E2E (regression-dpr1, Reusing Cached WASM)',
    'Tier-1 E2E (regression-dpr2, Reusing Cached WASM)',
    'Tier-1 Perf Gate (L-105, Cached WASM)',
    'CodeQL',
  ].map((name, idx) => ({
    id: idx + 1,
    name,
    status: 'completed',
    conclusion: 'success',
  }));
  const mergeCommands = [];
  const sweep = enqueueMergeReadyPrs({
    repo: REPO,
    openPrs,
    mergeQueueCount: 0,
    mergeQueueHasDependabot: false,
    enforcedChecks: { hasCodeScanningCodeQl: true, hasMergeQueue: true, requiredContexts: new Set() },
    sleepFn: () => {},
    execGh: (args) => {
      if (args[0] === 'pr' && args[1] === 'merge') {
        mergeCommands.push(args);
        return '';
      }
      if (args[0] === 'api' && args[1] === 'graphql') {
        return JSON.stringify({
          data: {
            repository: {
              mergeQueue: { entries: { totalCount: 0, nodes: [] } },
              pullRequest: { mergeQueueEntry: null },
              pullRequests: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] },
            },
          },
        });
      }
      const ep = args[args.length - 1];
      if (ep === `repos/${REPO}/issues/401`) return JSON.stringify({ state: 'open' });
      if (ep === `repos/${REPO}/pulls/401`) {
        return JSON.stringify({
          number: 401,
          state: 'open',
          draft: false,
          mergeable: true,
          mergeable_state: 'clean',
          changed_files: 1,
          user: { login: WORKER_BOT_LOGIN, type: 'Bot' },
          head: { ref: 'agent/issue-401', sha: HEAD_SHA, repo: { full_name: REPO } },
          base: { ref: 'main', sha: MERGE_SHA, repo: { full_name: REPO } },
          labels: [],
        });
      }
      if (ep.startsWith(`repos/${REPO}/pulls/401/files`)) {
        return JSON.stringify([[{ filename: 'app/src/ui/panel.ts', status: 'modified' }]]);
      }
      if (ep.startsWith(`repos/${REPO}/pulls/401/reviews`)) {
        return JSON.stringify([
          [{ id: 10, state: 'APPROVED', commit_id: HEAD_SHA, user: { login: REVIEW_BOT_LOGIN, type: 'Bot' } }],
        ]);
      }
      if (ep.startsWith(`repos/${REPO}/commits/${HEAD_SHA}/check-runs`)) {
        return JSON.stringify([{ check_runs: greenCheckRuns }]);
      }
      throw new Error(`unexpected gh call: ${args.join(' ')}`);
    },
  });

  // Worker PR #401 enqueued; Dependabot PR #402 deferred fail-closed because MQ is now occupied by #401
  assert.equal(sweep.length, 2);
  assert.equal(sweep[0].number, 401);
  assert.equal(sweep[0].status, 'enqueued');
  assert.equal(sweep[1].number, 402);
  assert.equal(sweep[1].status, 'mq-busy-skipped');
  assert.equal(mergeCommands.length, 1);
  assert.equal(mergeCommands[0][2], '401');
});
