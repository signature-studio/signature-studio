// Auto-discovered and executed in CI by Tier-0 (tools/harness-v2/run-tier0.sh, run-dependabot-tier0.sh, spec/workflow.test.sh T-02).
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import { registerHooks } from 'node:module';
import test from 'node:test';
import {
  APP_E2E_CHECKS,
  AUTO_MERGE_LABEL,
  CHECK_LLM_REVIEW,
  CHECK_TIER0,
  autoMergeExitCode,
  disarmStaleAutoMerge,
  evaluateAutoMerge,
  evaluateLivePrAutoMerge,
  extractEnforcedBranchChecks,
  fetchPrMergeQueueState,
  isGraphqlDependabotPr,
  reconcileStaleArmedPrs,
  releaseDeferredPrsAfterDisarm,
  runCheckAndMerge,
  shouldDisarmArmedPr,
  summarizeBaseMergeQueue,
} from '../tools/harness-v2/auto-merge-gate.mjs';
import {
  BRIDGE_BOT_LOGIN,
  DEPENDABOT_LOGIN,
  REVIEW_BOT_LOGIN,
  WORKER_BOT_LOGIN,
} from '../tools/harness-v2/constants.mjs';
import {
  extractPrReviewEventTrigger,
  validateDependabotPrPayload,
  validatePrReviewCommentPayload,
} from '../tools/harness-v2/dependabot-pr.mjs';
import {
  applyRestackTargets,
  enqueueMergeReadyPrs,
  fetchOpenPrsGraphql,
  restackExitCode,
  selectRestackTargets,
} from '../tools/harness-v2/restack-open-prs.mjs';

const hasBridgeNodeModules = fs.existsSync(new URL('../pm-work/project-bridge/node_modules/hono', import.meta.url));
let bridgeApp;
let BRIDGE_CONFIG;
let bridgeRuntime;
let matchRules;
if (hasBridgeNodeModules) {
  registerHooks({
    resolve(specifier, context, nextResolve) {
      if (specifier === 'cloudflare:workers') return { url: 'cloudflare:workers', shortCircuit: true };
      return nextResolve(specifier, context);
    },
    load(url, context, nextLoad) {
      if (url === 'cloudflare:workers') {
        return {
          format: 'module',
          shortCircuit: true,
          source: 'export class WorkerEntrypoint { constructor(ctx, env) { this.ctx = ctx; this.env = env; } }',
        };
      }
      return nextLoad(url, context);
    },
  });
  ({ app: bridgeApp, BRIDGE_CONFIG, bridgeRuntime, matchRules } = await import(
    '../pm-work/project-bridge/src/index.ts'
  ));
}

const REPO = 'signature-studio/signature-studio';
const SHA_DEP_1 = '1'.repeat(40);
const SHA_DEP_2 = '2'.repeat(40);
const SHA_W_1 = '3'.repeat(40);
const SHA_W_2 = '4'.repeat(40);
const SHA_H_1 = '5'.repeat(40);
const mkUniqueSha = (tagHex, n) => `${tagHex}${String(n).padStart(38, '0')}`;

const ENFORCED_MQ = extractEnforcedBranchChecks([
  { type: 'code_scanning', parameters: { code_scanning_tools: [{ tool: 'CodeQL' }] } },
  { type: 'merge_queue', parameters: { merge_method: 'MERGE' } },
  {
    type: 'required_status_checks',
    parameters: {
      required_status_checks: [{ context: 'Merge Gate (app-ci)' }, { context: 'Merge Gate (engine-build)' }],
    },
  },
]);

const okRun = (name, id) => ({ id, name, status: 'completed', conclusion: 'success' });
const emptyOpenPrsConn = (nodes = [], { hasNextPage = false, endCursor = null } = {}) => ({
  pageInfo: { hasNextPage, endCursor },
  nodes,
});

function mkMqPrNode({
  number = 2094,
  baseRefName = 'main',
  headRefName = 'dependabot/npm_and_yarn/app/wrangler-4.173.1',
  author = { __typename: 'Bot', login: 'dependabot' },
  headRepo = REPO,
  baseRepo = REPO,
} = {}) {
  return {
    pullRequest: {
      number,
      baseRefName,
      headRefName,
      author,
      headRepository: { nameWithOwner: headRepo },
      baseRepository: { nameWithOwner: baseRepo },
    },
  };
}

function mkWorkerMqNode(number = 2137) {
  return mkMqPrNode({
    number,
    headRefName: `agent/issue-${number}`,
    author: { __typename: 'Bot', login: 'oc-worker-for-signature-studio' },
  });
}

function mkOpenGqlPr({
  number = 2137,
  isDraft = false,
  baseRefName = 'main',
  headRefName = 'agent/issue-2124',
  headRefOid = SHA_W_1,
  author = { __typename: 'Bot', login: 'oc-worker-for-signature-studio' },
  headRepo = REPO,
  baseRepo = REPO,
  mergeQueueEntry = null,
  autoMergeRequest = null,
  labels = undefined,
  ...rest
} = {}) {
  return {
    number,
    isDraft,
    baseRefName,
    headRefName,
    headRefOid,
    author,
    headRepository: { nameWithOwner: headRepo },
    baseRepository: { nameWithOwner: baseRepo },
    mergeQueueEntry,
    autoMergeRequest,
    ...(labels !== undefined ? { labels } : {}),
    ...rest,
  };
}

function mkBaseMq(overrides = {}) {
  return {
    totalCount: 0,
    hasDependabot: false,
    armedCount: 0,
    hasArmedDependabot: false,
    truncated: false,
    ...overrides,
  };
}

function mkRestPr({
  number = 2094,
  login = DEPENDABOT_LOGIN,
  headRef = 'dependabot/npm_and_yarn/app/wrangler-4.173.1',
  headSha = SHA_DEP_1,
  labels = [],
  auto_merge = null,
  mergeable = true,
  mergeable_state = 'clean',
  mergeQueueEntry = undefined,
} = {}) {
  const pr = {
    number,
    state: 'open',
    draft: false,
    auto_merge,
    mergeable,
    mergeable_state,
    user: { login },
    head: { ref: headRef, sha: headSha, repo: { full_name: REPO } },
    base: { ref: 'main', repo: { full_name: REPO } },
    labels,
  };
  if (mergeQueueEntry !== undefined) pr.mergeQueueEntry = mergeQueueEntry;
  return pr;
}

function mkGreenCheckRuns({ pendingCodeQl = false } = {}) {
  const runs = [
    okRun(CHECK_TIER0, 1),
    okRun(CHECK_LLM_REVIEW, 2),
    ...APP_E2E_CHECKS.map((n, i) => okRun(n, 10 + i)),
    okRun('Merge Gate (app-ci)', 30),
    okRun('Merge Gate (engine-build)', 31),
  ];
  if (!pendingCodeQl) {
    runs.push({ id: 32, name: 'CodeQL', status: 'completed', conclusion: 'neutral' });
  }
  return runs;
}

function mkDepExternalRuns() {
  return [okRun(CHECK_TIER0, 100), ...APP_E2E_CHECKS.map((n, i) => okRun(n, 110 + i))];
}

function mkLiveMockGh({
  prFixtures,
  mqResponse,
  mergeCalls = [],
  disarmCalls = [],
  graphqlCalls = [],
  conflictComments = [],
}) {
  return (args) => {
    if (args[0] === 'pr' && args[1] === 'merge') {
      if (args.includes('--disable-auto')) {
        disarmCalls.push(args);
        const prNum = Number(args[2]);
        if (prFixtures[prNum]?.pr) prFixtures[prNum].pr.auto_merge = null;
        return '';
      }
      mergeCalls.push(args);
      return '';
    }
    if (args[0] === 'issue' && args[1] === 'comment') {
      conflictComments.push(args);
      return '';
    }
    if (args[0] === 'api' && args[1] === 'graphql') {
      graphqlCalls.push(args);
      return JSON.stringify(typeof mqResponse === 'function' ? mqResponse(args) : mqResponse);
    }
    const url = args[args.length - 1];
    if (/^repos\/[^/]+\/[^/]+\/issues\/\d+$/.test(url)) return JSON.stringify({ state: 'open' });
    if (/^repos\/[^/]+\/[^/]+\/issues\/\d+\/comments/.test(url)) return JSON.stringify([[]]);
    const prM = /^repos\/[^/]+\/[^/]+\/pulls\/(\d+)(?:\/(files|reviews))?/.exec(url);
    if (prM) {
      const f = prFixtures[Number(prM[1])];
      assert.ok(f, `missing fixture for PR #${prM[1]}`);
      if (!prM[2]) return JSON.stringify(f.pr);
      if (prM[2] === 'files') return JSON.stringify([f.files]);
      if (prM[2] === 'reviews') return JSON.stringify([f.reviews]);
    }
    const chkM = /^repos\/[^/]+\/[^/]+\/commits\/([0-9a-f]{40})\/check-runs/.exec(url);
    if (chkM) {
      const f = Object.values(prFixtures).find((x) => x.pr.head.sha === chkM[1]);
      assert.ok(f, `missing check-runs fixture for sha ${chkM[1]}`);
      return JSON.stringify([{ check_runs: f.checkRuns }]);
    }
    if (url.includes('/actions/workflows/app-ci.yml/runs?')) {
      if (!url.includes('status=success')) return JSON.stringify([{ workflow_runs: [] }]);
      const runs = Object.values(prFixtures)
        .filter((x) => x.externalRunId)
        .map((x) => ({
          id: x.externalRunId,
          head_branch: 'main',
          actor: { login: BRIDGE_BOT_LOGIN },
          status: 'completed',
          conclusion: 'success',
          display_title: `app-ci PR #${x.pr.number} <!-- project-bridge:dependabot:run ${x.pr.head.sha} -->`,
        }));
      return JSON.stringify([{ workflow_runs: runs }]);
    }
    if (url.includes('/actions/runs/') && url.includes('/jobs')) {
      return JSON.stringify([{ jobs: mkDepExternalRuns() }]);
    }
    throw new Error(`unexpected gh args: ${args.join(' ')}`);
  };
}

test('auto-merge-gate: isGraphqlDependabotPr, summarizeBaseMergeQueue, and fetchPrMergeQueueState (including armed PRs & pagination)', () => {
  const validDep = mkMqPrNode().pullRequest;
  assert.equal(isGraphqlDependabotPr(validDep, { baseRef: 'main', repo: REPO }), true);
  assert.equal(
    isGraphqlDependabotPr({ ...validDep, author: { __typename: 'Bot', login: 'dependabot[bot]' } }, { repo: REPO }),
    true,
  );
  assert.equal(isGraphqlDependabotPr({ ...validDep, author: { __typename: 'User', login: 'dependabot' } }), false);
  assert.equal(isGraphqlDependabotPr({ ...validDep, headRefName: 'feat/bump' }), false);
  assert.equal(isGraphqlDependabotPr({ ...validDep, baseRefName: 'release' }), false);
  assert.equal(
    isGraphqlDependabotPr({ ...validDep, headRepository: { nameWithOwner: 'fork/signature-studio' } }, { repo: REPO }),
    false,
  );
  assert.equal(isGraphqlDependabotPr(mkWorkerMqNode().pullRequest, { repo: REPO }), false);

  assert.throws(() => summarizeBaseMergeQueue(undefined, { repo: REPO, openPrs: [] }), /mergeQueue entries unavailable/);
  assert.throws(() => summarizeBaseMergeQueue({ entries: { totalCount: 0, nodes: [] } }, { repo: REPO }), /open pullRequests unavailable/);
  assert.deepEqual(
    summarizeBaseMergeQueue({ entries: { totalCount: 0, nodes: [] } }, { repo: REPO, openPrs: [] }),
    mkBaseMq(),
  );
  assert.deepEqual(
    summarizeBaseMergeQueue(
      { entries: { totalCount: 2, nodes: [mkWorkerMqNode(1), mkMqPrNode({ number: 2 })] } },
      { repo: REPO, openPrs: [] },
    ),
    mkBaseMq({ totalCount: 2, hasDependabot: true }),
  );
  assert.deepEqual(
    summarizeBaseMergeQueue(
      { entries: { totalCount: 55, nodes: [mkWorkerMqNode(1)] } },
      { repo: REPO, openPrs: [] },
    ),
    mkBaseMq({ totalCount: 55, truncated: true }),
  );
  assert.deepEqual(
    summarizeBaseMergeQueue(
      { entries: { totalCount: 1, nodes: [{ pullRequest: null }] } },
      { repo: REPO, openPrs: [] },
    ),
    mkBaseMq({ totalCount: 1, truncated: true }),
  );
  assert.throws(() => summarizeBaseMergeQueue(null, { repo: REPO, openPrs: [] }), /mergeQueue entries unavailable/);
  assert.throws(
    () => summarizeBaseMergeQueue({ entries: { totalCount: null, nodes: [] } }, { repo: REPO, openPrs: [] }),
    /mergeQueue entries unavailable/,
  );

  // Armed PR counting: counts other same-repo main armed PRs (worker + Dependabot), ignores self & forks
  const armedWorker = mkOpenGqlPr({ number: 2137, autoMergeRequest: { enabledAt: '2026-12-16T02:00:00Z' } });
  const armedDep = mkOpenGqlPr({
    number: 2094,
    headRefName: 'dependabot/npm_and_yarn/app/wrangler-4.173.1',
    headRefOid: SHA_DEP_1,
    author: { __typename: 'Bot', login: 'dependabot' },
    autoMergeRequest: { enabledAt: '2026-12-16T02:01:00Z' },
  });
  const armedFork = mkOpenGqlPr({
    number: 2999,
    headRepo: 'fork/signature-studio',
    autoMergeRequest: { enabledAt: '2026-12-16T02:02:00Z' },
  });
  assert.deepEqual(
    summarizeBaseMergeQueue(
      { entries: { totalCount: 0, nodes: [] } },
      { repo: REPO, openPrs: [armedWorker, armedDep, armedFork], excludePrNumber: 2094 },
    ),
    mkBaseMq({ armedCount: 1, hasArmedDependabot: false }),
  );
  assert.deepEqual(
    summarizeBaseMergeQueue(
      { entries: { totalCount: 0, nodes: [] } },
      { repo: REPO, openPrs: [armedWorker, armedDep, armedFork], excludePrNumber: 2137 },
    ),
    mkBaseMq({ armedCount: 1, hasArmedDependabot: true }),
  );

  // Paginated fetchPrMergeQueueState aggregates armed PRs across pages and fails closed on missing data
  const calls = [];
  const state = fetchPrMergeQueueState(REPO, 2138, 'main', (args) => {
    calls.push(args);
    const hasCursor = args.includes('cursor=CUR1');
    return JSON.stringify({
      data: {
        repository: {
          mergeQueue: { entries: { totalCount: 0, nodes: [] } },
          pullRequest: { mergeQueueEntry: null },
          pullRequests: hasCursor
            ? emptyOpenPrsConn([armedDep])
            : emptyOpenPrsConn([armedWorker], { hasNextPage: true, endCursor: 'CUR1' }),
        },
      },
    });
  });
  assert.equal(calls.length, 2);
  assert.ok(calls[0].includes('baseRef=main'));
  assert.deepEqual(state, {
    mergeQueueEntry: null,
    baseMergeQueue: mkBaseMq({ armedCount: 2, hasArmedDependabot: true }),
    armedPrs: [
      { number: 2137, headRef: 'agent/issue-2124', headSha: SHA_W_1, isDependabot: false },
      { number: 2094, headRef: 'dependabot/npm_and_yarn/app/wrangler-4.173.1', headSha: SHA_DEP_1, isDependabot: true },
    ],
    rawMergeQueue: { entries: { totalCount: 0, nodes: [] } },
    openPrs: [armedWorker, armedDep],
    openPrsTruncated: false,
  });

  // Fail closed on invalid repo, omitted mergeQueue, omitted pullRequests, GraphQL errors, or null mergeQueue
  assert.throws(() => fetchPrMergeQueueState('invalid-repo-no-slash', 2094, 'main', () => '{}'), /invalid repository/);
  assert.throws(
    () =>
      fetchPrMergeQueueState(REPO, 2094, 'main', () =>
        JSON.stringify({ data: { repository: { pullRequest: { mergeQueueEntry: null }, pullRequests: emptyOpenPrsConn() } } }),
      ),
    /mergeQueue entries unavailable/,
  );
  assert.throws(
    () =>
      fetchPrMergeQueueState(REPO, 2094, 'main', () =>
        JSON.stringify({
          data: { repository: { mergeQueue: { entries: { totalCount: 0, nodes: [] } }, pullRequest: { mergeQueueEntry: null } } },
        }),
      ),
    /open pullRequests unavailable/,
  );
  assert.throws(
    () => fetchPrMergeQueueState(REPO, 2094, 'main', () => JSON.stringify({ errors: [{ message: 'rate limited' }] })),
    /mergeQueue GraphQL error/,
  );
  assert.throws(
    () =>
      fetchPrMergeQueueState(REPO, 2094, 'main', () =>
        JSON.stringify({
          data: { repository: { mergeQueue: null, pullRequest: { mergeQueueEntry: null }, pullRequests: emptyOpenPrsConn() } },
        }),
      ),
    /mergeQueue entries unavailable/,
  );
});

test('auto-merge-gate: evaluateAutoMerge enforces bidirectional queued AND armed Dependabot / non-Dependabot MQ isolation', () => {
  const depPr = mkRestPr({ number: 2094, headSha: SHA_DEP_1 });
  const depFiles = [{ filename: 'app/package.json' }];
  const depReviews = [{ id: 1, state: 'APPROVED', commit_id: SHA_DEP_1, user: { login: REVIEW_BOT_LOGIN } }];

  const workerPr = mkRestPr({
    number: 2137,
    login: WORKER_BOT_LOGIN,
    headRef: 'agent/issue-2124',
    headSha: SHA_W_1,
  });
  const workerFiles = [{ filename: 'app/src/main.ts' }];
  const workerReviews = [{ id: 2, state: 'APPROVED', commit_id: SHA_W_1, user: { login: REVIEW_BOT_LOGIN } }];

  const harnessPr = mkRestPr({
    number: 2156,
    login: 'pycabbage',
    headRef: 'harness/fix-something',
    headSha: SHA_H_1,
    labels: [AUTO_MERGE_LABEL],
  });
  const harnessFiles = [{ filename: 'app/src/main.ts' }];
  const harnessReviews = [{ id: 3, state: 'APPROVED', commit_id: SHA_H_1, user: { login: REVIEW_BOT_LOGIN } }];

  // 1. Dependabot PR defers (both merge-now and arm-auto) when MQ is non-empty OR any other PR is armed (worker or Dependabot) OR truncated
  for (const pendingCodeQl of [false, true]) {
    for (const baseMergeQueue of [
      mkBaseMq({ totalCount: 1, hasDependabot: false }),
      mkBaseMq({ totalCount: 1, hasDependabot: true }),
      mkBaseMq({ armedCount: 1, hasArmedDependabot: false }),
      mkBaseMq({ armedCount: 1, hasArmedDependabot: true }),
      mkBaseMq({ truncated: true }),
    ]) {
      const dec = evaluateAutoMerge({
        pr: depPr,
        files: depFiles,
        reviews: depReviews,
        checkRuns: mkGreenCheckRuns({ pendingCodeQl }),
        externalCheckRuns: mkDepExternalRuns(),
        enforcedChecks: ENFORCED_MQ,
        baseMergeQueue,
      });
      assert.equal(dec.action, 'wait');
      assert.equal(dec.waitKind, 'mq-busy');
      assert.equal(dec.settleable, false);
      assert.equal(autoMergeExitCode(dec), 0);
    }
  }

  // 2. Dependabot PR proceeds cleanly (merge-now) when MQ & armed PRs are empty and CodeQL completed,
  //    AND waits (never arms auto-merge) while CodeQL is pending under hasMergeQueue so a later CodeQL failure
  //    can NEVER leave a stale armed Dependabot PR blocking worker/harness PRs (oc-bridge re-checks on CodeQL completion)
  const depReady = evaluateAutoMerge({
    pr: depPr,
    files: depFiles,
    reviews: depReviews,
    checkRuns: mkGreenCheckRuns({ pendingCodeQl: false }),
    externalCheckRuns: mkDepExternalRuns(),
    enforcedChecks: ENFORCED_MQ,
    baseMergeQueue: mkBaseMq(),
  });
  assert.equal(depReady.action, 'merge-now');
  assert.equal(depReady.hasMergeQueue, true);

  const depWaitCodeQl = evaluateAutoMerge({
    pr: depPr,
    files: depFiles,
    reviews: depReviews,
    checkRuns: mkGreenCheckRuns({ pendingCodeQl: true }),
    externalCheckRuns: mkDepExternalRuns(),
    enforcedChecks: ENFORCED_MQ,
    baseMergeQueue: mkBaseMq(),
  });
  assert.equal(depWaitCodeQl.action, 'wait');
  assert.equal(depWaitCodeQl.waitKind, 'checks');

  const depWaitCodeQlInProgress = evaluateAutoMerge({
    pr: depPr,
    files: depFiles,
    reviews: depReviews,
    checkRuns: [
      ...mkGreenCheckRuns({ pendingCodeQl: true }),
      { id: 32, name: 'CodeQL', status: 'in_progress', conclusion: null },
    ],
    externalCheckRuns: mkDepExternalRuns(),
    enforcedChecks: ENFORCED_MQ,
    baseMergeQueue: mkBaseMq(),
  });
  assert.equal(depWaitCodeQlInProgress.action, 'wait');
  assert.equal(depWaitCodeQlInProgress.waitKind, 'checks');
  assert.equal(depWaitCodeQl.settleable, false);
  assert.deepEqual(depWaitCodeQl.pending, ['CodeQL']);
  assert.equal(autoMergeExitCode(depWaitCodeQl), 0);

  // 3. Worker PR AND auto-merge-labeled PR defer when a Dependabot PR is queued OR armed OR state is truncated
  for (const [pr, files, reviews] of [
    [workerPr, workerFiles, workerReviews],
    [harnessPr, harnessFiles, harnessReviews],
  ]) {
    for (const pendingCodeQl of [false, true]) {
      for (const baseMergeQueue of [
        mkBaseMq({ totalCount: 1, hasDependabot: true }),
        mkBaseMq({ armedCount: 1, hasArmedDependabot: true }),
        mkBaseMq({ totalCount: 55, truncated: true }),
        mkBaseMq({ truncated: true }),
      ]) {
        const dec = evaluateAutoMerge({
          pr,
          files,
          reviews,
          checkRuns: mkGreenCheckRuns({ pendingCodeQl }),
          enforcedChecks: ENFORCED_MQ,
          baseMergeQueue,
        });
        assert.equal(dec.action, 'wait');
        assert.equal(dec.waitKind, 'mq-busy');
        assert.equal(dec.settleable, false);
        assert.equal(autoMergeExitCode(dec), 0);
      }
    }
  }

  // 4. Non-Dependabot worker & auto-merge PRs STILL batch normally when MQ/armed contain ONLY non-Dependabot PRs
  const workerBatched = evaluateAutoMerge({
    pr: workerPr,
    files: workerFiles,
    reviews: workerReviews,
    checkRuns: mkGreenCheckRuns(),
    enforcedChecks: ENFORCED_MQ,
    baseMergeQueue: mkBaseMq({ totalCount: 5, armedCount: 2 }),
  });
  assert.equal(workerBatched.action, 'merge-now');

  const harnessBatched = evaluateAutoMerge({
    pr: harnessPr,
    files: harnessFiles,
    reviews: harnessReviews,
    checkRuns: mkGreenCheckRuns({ pendingCodeQl: true }),
    enforcedChecks: ENFORCED_MQ,
    baseMergeQueue: mkBaseMq({ totalCount: 5, armedCount: 2 }),
  });
  assert.equal(harnessBatched.action, 'arm-auto');

  // 5. Conflicting worker PR STILL triggers merge-conflict recovery even when a Dependabot PR is queued or armed
  const conflictingWorker = evaluateAutoMerge({
    pr: { ...workerPr, mergeable: false, mergeable_state: 'dirty' },
    files: workerFiles,
    reviews: workerReviews,
    checkRuns: mkGreenCheckRuns(),
    enforcedChecks: ENFORCED_MQ,
    baseMergeQueue: mkBaseMq({ armedCount: 1, hasArmedDependabot: true }),
  });
  assert.equal(conflictingWorker.action, 'merge-conflict');
  assert.equal(conflictingWorker.issueNumber, 2124);
  assert.equal(autoMergeExitCode(conflictingWorker), 0);

  // 6. Missing, null, or malformed baseMergeQueue under hasMergeQueue: true fails closed (waitKind: 'lookup', exit 1)
  for (const badMq of [
    undefined,
    null,
    { totalCount: 0, hasDependabot: false, truncated: false },
    mkBaseMq({ totalCount: -1 }),
  ]) {
    const missingMqDep = evaluateAutoMerge({
      pr: depPr,
      files: depFiles,
      reviews: depReviews,
      checkRuns: mkGreenCheckRuns(),
      externalCheckRuns: mkDepExternalRuns(),
      enforcedChecks: ENFORCED_MQ,
      baseMergeQueue: badMq,
    });
    assert.equal(missingMqDep.action, 'wait');
    assert.equal(missingMqDep.waitKind, 'lookup');
    assert.equal(missingMqDep.settleable, true);
    assert.equal(autoMergeExitCode(missingMqDep), 1);

    const missingMqWorker = evaluateAutoMerge({
      pr: workerPr,
      files: workerFiles,
      reviews: workerReviews,
      checkRuns: mkGreenCheckRuns(),
      enforcedChecks: ENFORCED_MQ,
      baseMergeQueue: badMq,
    });
    assert.equal(missingMqWorker.action, 'wait');
    assert.equal(missingMqWorker.waitKind, 'lookup');
    assert.equal(autoMergeExitCode(missingMqWorker), 1);
  }
});

test('auto-merge-gate: evaluateLivePrAutoMerge and runCheckAndMerge block armed opposite-class PRs (empty MQ) and fail closed on null mergeQueue', () => {
  const prFixtures = {
    2094: {
      pr: mkRestPr({ number: 2094, headSha: SHA_DEP_1, mergeQueueEntry: undefined }),
      files: [{ filename: 'app/package.json' }],
      reviews: [{ id: 1, state: 'APPROVED', commit_id: SHA_DEP_1, user: { login: REVIEW_BOT_LOGIN } }],
      checkRuns: mkGreenCheckRuns(),
      externalRunId: 9001,
    },
    2137: {
      pr: mkRestPr({
        number: 2137,
        login: WORKER_BOT_LOGIN,
        headRef: 'agent/issue-2124',
        headSha: SHA_W_1,
        mergeQueueEntry: undefined,
      }),
      files: [{ filename: 'app/src/main.ts' }],
      reviews: [{ id: 2, state: 'APPROVED', commit_id: SHA_W_1, user: { login: REVIEW_BOT_LOGIN } }],
      checkRuns: mkGreenCheckRuns(),
    },
  };

  // 1. Empty MQ + genuinely settling ARMED worker PR W (CodeQL pending) blocks Dependabot PR D merge-now (0 disarms, 0 merges, exit 0)
  const settlingWorkerFixtures = {
    ...prFixtures,
    2137: {
      ...prFixtures[2137],
      pr: mkRestPr({
        number: 2137,
        login: WORKER_BOT_LOGIN,
        headRef: 'agent/issue-2124',
        headSha: SHA_W_1,
        auto_merge: { enabled_by: { login: WORKER_BOT_LOGIN } },
        mergeQueueEntry: undefined,
      }),
      checkRuns: mkGreenCheckRuns({ pendingCodeQl: true }),
    },
  };
  const depBlockedByArmedW = [];
  const depDisarmsOnSettlingW = [];
  let sleeps = 0;
  const depArmedRes = runCheckAndMerge({
    repo: REPO,
    prNum: 2094,
    headSha: SHA_DEP_1,
    sleepFn: () => {
      sleeps++;
    },
    evaluate: (opts) => evaluateLivePrAutoMerge({ ...opts, enforcedChecks: ENFORCED_MQ }),
    execGh: mkLiveMockGh({
      prFixtures: settlingWorkerFixtures,
      mergeCalls: depBlockedByArmedW,
      disarmCalls: depDisarmsOnSettlingW,
      mqResponse: {
        data: {
          repository: {
            mergeQueue: { entries: { totalCount: 0, nodes: [] } },
            pullRequest: { mergeQueueEntry: null },
            pullRequests: emptyOpenPrsConn([
              mkOpenGqlPr({ number: 2137, headRefOid: SHA_W_1, autoMergeRequest: { enabledAt: '2026-12-16T02:00:00Z' } }),
            ]),
          },
        },
      },
    }),
  });
  assert.equal(depArmedRes.decision.action, 'wait');
  assert.equal(depArmedRes.decision.waitKind, 'mq-busy');
  assert.equal(depArmedRes.decision.settleable, false);
  assert.equal(autoMergeExitCode(depArmedRes.decision), 0);
  assert.equal(depArmedRes.polls, 1);
  assert.equal(sleeps, 0);
  assert.equal(depDisarmsOnSettlingW.length, 0);
  assert.equal(depBlockedByArmedW.length, 0);

  // 2. Empty MQ + genuinely merge-ready ARMED Dependabot PR D (all checks including CodeQL green, transitioning to MQ)
  //    stays armed (NOT disarmed) and blocks worker PR W merge-now (0 disarms, 0 merges, exit 0)
  const readyArmedDepFixtures = {
    ...prFixtures,
    2094: {
      ...prFixtures[2094],
      pr: mkRestPr({
        number: 2094,
        headSha: SHA_DEP_1,
        auto_merge: { enabled_by: { login: WORKER_BOT_LOGIN } },
        mergeQueueEntry: undefined,
      }),
      checkRuns: mkGreenCheckRuns({ pendingCodeQl: false }),
    },
  };
  const workerBlockedByArmedD = [];
  const workerDisarmsOnReadyD = [];
  const workerArmedRes = runCheckAndMerge({
    repo: REPO,
    prNum: 2137,
    headSha: SHA_W_1,
    sleepFn: () => {
      sleeps++;
    },
    evaluate: (opts) => evaluateLivePrAutoMerge({ ...opts, enforcedChecks: ENFORCED_MQ }),
    execGh: mkLiveMockGh({
      prFixtures: readyArmedDepFixtures,
      mergeCalls: workerBlockedByArmedD,
      disarmCalls: workerDisarmsOnReadyD,
      mqResponse: {
        data: {
          repository: {
            mergeQueue: { entries: { totalCount: 0, nodes: [] } },
            pullRequest: { mergeQueueEntry: null },
            pullRequests: emptyOpenPrsConn([
              mkOpenGqlPr({
                number: 2094,
                headRefName: 'dependabot/npm_and_yarn/app/wrangler-4.173.1',
                headRefOid: SHA_DEP_1,
                author: { __typename: 'Bot', login: 'dependabot' },
                autoMergeRequest: { enabledAt: '2026-12-16T02:00:00Z' },
              }),
            ]),
          },
        },
      },
    }),
  });
  assert.equal(workerArmedRes.decision.action, 'wait');
  assert.equal(workerArmedRes.decision.waitKind, 'mq-busy');
  assert.equal(autoMergeExitCode(workerArmedRes.decision), 0);
  assert.equal(workerArmedRes.polls, 1);
  assert.equal(sleeps, 0);
  assert.equal(workerDisarmsOnReadyD.length, 0);
  assert.equal(workerBlockedByArmedD.length, 0);

  // 2b. On-demand deadlock recovery in per-PR runCheckAndMerge (NO push:main sweep & NO event on armed D):
  //     Armed Dependabot PR #2094 has failing CodeQL -> worker PR #2137 finishes CI, disarms #2094 via --disable-auto,
  //     re-evaluates itself immediately, and enqueues cleanly!
  const staleArmedDepFixtures = {
    2094: {
      ...prFixtures[2094],
      pr: mkRestPr({
        number: 2094,
        headSha: SHA_DEP_1,
        auto_merge: { enabled_by: { login: WORKER_BOT_LOGIN } },
        mergeQueueEntry: undefined,
      }),
      checkRuns: [
        ...mkGreenCheckRuns({ pendingCodeQl: true }),
        { id: 99, name: 'CodeQL', status: 'completed', conclusion: 'failure' },
      ],
    },
    2137: prFixtures[2137],
  };
  const onDemandWorkerMerges = [];
  const onDemandDepDisarms = [];
  const workerRecoversRes = runCheckAndMerge({
    repo: REPO,
    prNum: 2137,
    headSha: SHA_W_1,
    evaluate: (opts) => evaluateLivePrAutoMerge({ ...opts, enforcedChecks: ENFORCED_MQ }),
    execGh: mkLiveMockGh({
      prFixtures: staleArmedDepFixtures,
      mergeCalls: onDemandWorkerMerges,
      disarmCalls: onDemandDepDisarms,
      mqResponse: () => ({
        data: {
          repository: {
            mergeQueue: { entries: { totalCount: 0, nodes: [] } },
            pullRequest: { mergeQueueEntry: null },
            pullRequests: emptyOpenPrsConn(
              staleArmedDepFixtures[2094].pr.auto_merge
                ? [
                    mkOpenGqlPr({
                      number: 2094,
                      headRefName: 'dependabot/npm_and_yarn/app/wrangler-4.173.1',
                      headRefOid: SHA_DEP_1,
                      author: { __typename: 'Bot', login: 'dependabot' },
                      autoMergeRequest: { enabledAt: '2026-12-16T02:00:00Z' },
                    }),
                  ]
                : [],
            ),
          },
        },
      }),
    }),
  });
  assert.deepEqual(onDemandDepDisarms, [['pr', 'merge', '2094', '--repo', REPO, '--disable-auto']]);
  assert.equal(workerRecoversRes.decision.action, 'merge-now');
  assert.equal(onDemandWorkerMerges.length, 1);
  assert.equal(onDemandWorkerMerges[0][2], '2137');

  // 2c. Symmetric on-demand disarm in per-PR runCheckAndMerge:
  //     Armed worker PR #2137 has failing CodeQL -> Dependabot PR #2094 disarms #2137 and enqueues immediately!
  const staleArmedWorkerFixtures = {
    2094: prFixtures[2094],
    2137: {
      ...prFixtures[2137],
      pr: mkRestPr({
        number: 2137,
        login: WORKER_BOT_LOGIN,
        headRef: 'agent/issue-2124',
        headSha: SHA_W_1,
        auto_merge: { enabled_by: { login: WORKER_BOT_LOGIN } },
        mergeQueueEntry: undefined,
      }),
      checkRuns: [
        ...mkGreenCheckRuns({ pendingCodeQl: true }),
        { id: 99, name: 'CodeQL', status: 'completed', conclusion: 'failure' },
      ],
    },
  };
  const onDemandDepMerges = [];
  const onDemandWorkerDisarms = [];
  const depRecoversRes = runCheckAndMerge({
    repo: REPO,
    prNum: 2094,
    headSha: SHA_DEP_1,
    evaluate: (opts) => evaluateLivePrAutoMerge({ ...opts, enforcedChecks: ENFORCED_MQ }),
    execGh: mkLiveMockGh({
      prFixtures: staleArmedWorkerFixtures,
      mergeCalls: onDemandDepMerges,
      disarmCalls: onDemandWorkerDisarms,
      mqResponse: () => ({
        data: {
          repository: {
            mergeQueue: { entries: { totalCount: 0, nodes: [] } },
            pullRequest: { mergeQueueEntry: null },
            pullRequests: emptyOpenPrsConn(
              staleArmedWorkerFixtures[2137].pr.auto_merge
                ? [mkOpenGqlPr({ number: 2137, headRefOid: SHA_W_1, autoMergeRequest: { enabledAt: '2026-12-16T02:00:00Z' } })]
                : [],
            ),
          },
        },
      }),
    }),
  });
  assert.deepEqual(onDemandWorkerDisarms, [['pr', 'merge', '2137', '--repo', REPO, '--disable-auto']]);
  assert.equal(depRecoversRes.decision.action, 'merge-now');
  assert.equal(onDemandDepMerges.length, 1);
  assert.equal(onDemandDepMerges[0][2], '2094');

  // 3. Worker PR proceeds cleanly when MQ & armed PRs contain ONLY other worker PRs
  const workerBatchedMerges = [];
  const workerAllowed = runCheckAndMerge({
    repo: REPO,
    prNum: 2137,
    headSha: SHA_W_1,
    evaluate: (opts) => evaluateLivePrAutoMerge({ ...opts, enforcedChecks: ENFORCED_MQ }),
    execGh: mkLiveMockGh({
      prFixtures,
      mergeCalls: workerBatchedMerges,
      mqResponse: {
        data: {
          repository: {
            mergeQueue: { entries: { totalCount: 1, nodes: [mkWorkerMqNode(1946)] } },
            pullRequest: { mergeQueueEntry: null },
            pullRequests: emptyOpenPrsConn([
              mkOpenGqlPr({ number: 2138, autoMergeRequest: { enabledAt: '2026-12-16T02:00:00Z' } }),
            ]),
          },
        },
      },
    }),
  });
  assert.equal(workerAllowed.decision.action, 'merge-now');
  assert.equal(workerBatchedMerges.length, 1);

  // 4. Explicit mergeQueue: null when hasMergeQueue: true fails closed (waitKind: 'lookup', exit 1, zero merge)
  const nullMqMerges = [];
  const nullMqEval = evaluateLivePrAutoMerge({
    repo: REPO,
    prNum: 2094,
    headSha: SHA_DEP_1,
    enforcedChecks: ENFORCED_MQ,
    execGh: mkLiveMockGh({
      prFixtures,
      mergeCalls: nullMqMerges,
      mqResponse: {
        data: {
          repository: {
            mergeQueue: null,
            pullRequest: { mergeQueueEntry: null },
            pullRequests: emptyOpenPrsConn(),
          },
        },
      },
    }),
  });
  assert.equal(nullMqEval.decision.action, 'wait');
  assert.equal(nullMqEval.decision.waitKind, 'lookup');
  assert.equal(autoMergeExitCode(nullMqEval.decision), 1);
  assert.equal(nullMqMerges.length, 0);

  // 5. Stale armed PR disarming in runCheckAndMerge: armed Dependabot PR with failing CodeQL is disarmed via --disable-auto,
  //    AND mq-busy NEVER disarms on truncated MQ reads (protects healthy armed PRs on >50 MQ / >1000 open PRs)
  assert.equal(shouldDisarmArmedPr({ action: 'block' }, { auto_merge: { enabled_by: {} }, mergeQueueEntry: null }), true);
  assert.equal(shouldDisarmArmedPr({ action: 'merge-conflict' }, { auto_merge: { enabled_by: {} }, mergeQueueEntry: null }), true);
  assert.equal(
    shouldDisarmArmedPr({ action: 'wait', waitKind: 'mq-busy' }, { auto_merge: { enabled_by: {} }, mergeQueueEntry: null }, mkBaseMq()),
    true,
  );
  assert.equal(
    shouldDisarmArmedPr(
      { action: 'wait', waitKind: 'mq-busy' },
      { auto_merge: { enabled_by: {} }, mergeQueueEntry: null },
      mkBaseMq({ truncated: true }),
    ),
    false,
  );
  assert.equal(
    shouldDisarmArmedPr({ action: 'wait', waitKind: 'mq-busy' }, { auto_merge: { enabled_by: {} }, mergeQueueEntry: null }, null),
    false,
  );
  assert.equal(shouldDisarmArmedPr({ action: 'arm-auto' }, { auto_merge: { enabled_by: {} }, mergeQueueEntry: null }), false);
  assert.equal(shouldDisarmArmedPr({ action: 'block' }, { auto_merge: { enabled_by: {} }, mergeQueueEntry: { id: 'MQE_1' } }), false);
  assert.equal(
    disarmStaleAutoMerge({
      repo: REPO,
      prNum: 2094,
      execGh: () => {
        throw new Error('Auto-merge is not enabled for this pull request');
      },
    }).disarmed,
    true,
  );
  assert.equal(
    disarmStaleAutoMerge({
      repo: REPO,
      prNum: 2094,
      execGh: () => {
        throw new Error('HTTP 502 Bad Gateway');
      },
    }).disarmed,
    false,
  );

  const failingCodeQlFixtures = {
    2094: {
      pr: mkRestPr({
        number: 2094,
        headSha: SHA_DEP_1,
        auto_merge: { enabled_by: { login: WORKER_BOT_LOGIN } },
        mergeQueueEntry: undefined,
      }),
      files: [{ filename: 'app/package.json' }],
      reviews: [{ id: 1, state: 'APPROVED', commit_id: SHA_DEP_1, user: { login: REVIEW_BOT_LOGIN } }],
      checkRuns: [
        ...mkGreenCheckRuns({ pendingCodeQl: true }),
        { id: 99, name: 'CodeQL', status: 'completed', conclusion: 'failure' },
      ],
      externalRunId: 9001,
    },
  };
  const disarmCallsPerPr = [];
  const mergeCallsPerPr = [];
  const failedArmedRes = runCheckAndMerge({
    repo: REPO,
    prNum: 2094,
    headSha: SHA_DEP_1,
    evaluate: (opts) => evaluateLivePrAutoMerge({ ...opts, enforcedChecks: ENFORCED_MQ }),
    execGh: mkLiveMockGh({
      prFixtures: failingCodeQlFixtures,
      mergeCalls: mergeCallsPerPr,
      disarmCalls: disarmCallsPerPr,
      mqResponse: {
        data: {
          repository: {
            mergeQueue: { entries: { totalCount: 0, nodes: [] } },
            pullRequest: { mergeQueueEntry: null },
            pullRequests: emptyOpenPrsConn(),
          },
        },
      },
    }),
  });
  assert.equal(failedArmedRes.decision.action, 'block');
  assert.equal(failedArmedRes.autoMergeDisarm?.disarmed, true);
  assert.deepEqual(disarmCallsPerPr, [['pr', 'merge', '2094', '--repo', REPO, '--disable-auto']]);
  assert.equal(mergeCallsPerPr.length, 0);

  // 5b. Zero-event deadlock prevention on BOTH fresh AND pre-existing/re-pushed armed Dependabot PRs:
  //     (i) Unarmed Dependabot PR #2094 with pending CodeQL NEVER arms auto-merge under hasMergeQueue.
  //     (ii) Pre-existing / re-pushed ARMED Dependabot PR #2094 with pending CodeQL is IMMEDIATELY DISARMED
  //          on its own re-gate (with ZERO worker events) so a subsequent CodeQL failure leaves auto_merge=null!
  const depPendingPrObj = mkRestPr({
    number: 2094,
    headSha: SHA_DEP_1,
    auto_merge: { enabled_by: { login: WORKER_BOT_LOGIN } },
    mergeQueueEntry: null,
  });
  assert.equal(shouldDisarmArmedPr({ action: 'wait', waitKind: 'checks' }, depPendingPrObj), true);
  assert.equal(shouldDisarmArmedPr({ action: 'wait', waitKind: 'review' }, depPendingPrObj), true);
  assert.equal(shouldDisarmArmedPr({ action: 'wait', waitKind: 'lookup' }, depPendingPrObj), false);
  assert.equal(shouldDisarmArmedPr({ action: 'merge-now' }, depPendingPrObj), false);
  assert.equal(
    shouldDisarmArmedPr(
      { action: 'wait', waitKind: 'checks' },
      mkRestPr({
        number: 2137,
        login: WORKER_BOT_LOGIN,
        headRef: 'agent/issue-2124',
        headSha: SHA_W_1,
        auto_merge: { enabled_by: { login: WORKER_BOT_LOGIN } },
        mergeQueueEntry: null,
      }),
    ),
    false,
  );

  const repushedArmedDepFixtures = {
    2094: {
      ...prFixtures[2094],
      pr: mkRestPr({
        number: 2094,
        headSha: SHA_DEP_1,
        auto_merge: { enabled_by: { login: WORKER_BOT_LOGIN } },
        mergeQueueEntry: undefined,
      }),
      checkRuns: mkGreenCheckRuns({ pendingCodeQl: true }),
    },
  };
  const repushedDepMerges = [];
  const repushedDepDisarms = [];
  const repushedDepRes = runCheckAndMerge({
    repo: REPO,
    prNum: 2094,
    headSha: SHA_DEP_1,
    evaluate: (opts) => evaluateLivePrAutoMerge({ ...opts, enforcedChecks: ENFORCED_MQ }),
    execGh: mkLiveMockGh({
      prFixtures: repushedArmedDepFixtures,
      mergeCalls: repushedDepMerges,
      disarmCalls: repushedDepDisarms,
      mqResponse: {
        data: {
          repository: {
            mergeQueue: { entries: { totalCount: 0, nodes: [] } },
            pullRequest: { mergeQueueEntry: null },
            pullRequests: emptyOpenPrsConn(),
          },
        },
      },
    }),
  });
  assert.equal(repushedDepRes.decision.action, 'wait');
  assert.equal(repushedDepRes.decision.waitKind, 'checks');
  assert.equal(repushedDepRes.autoMergeDisarm?.disarmed, true);
  assert.deepEqual(repushedDepDisarms, [['pr', 'merge', '2094', '--repo', REPO, '--disable-auto']]);
  assert.equal(repushedDepMerges.length, 0);
  assert.equal(repushedArmedDepFixtures[2094].pr.auto_merge, null, 're-pushed armed Dependabot PR is disarmed before CodeQL finishes/fails');

  const pendingCodeQlDepFixtures = {
    2094: {
      ...prFixtures[2094],
      checkRuns: mkGreenCheckRuns({ pendingCodeQl: true }),
    },
    2137: prFixtures[2137],
  };
  const pendingDepMerges = [];
  const depPendingRes = runCheckAndMerge({
    repo: REPO,
    prNum: 2094,
    headSha: SHA_DEP_1,
    evaluate: (opts) => evaluateLivePrAutoMerge({ ...opts, enforcedChecks: ENFORCED_MQ }),
    execGh: mkLiveMockGh({
      prFixtures: pendingCodeQlDepFixtures,
      mergeCalls: pendingDepMerges,
      mqResponse: {
        data: {
          repository: {
            mergeQueue: { entries: { totalCount: 0, nodes: [] } },
            pullRequest: { mergeQueueEntry: null },
            pullRequests: emptyOpenPrsConn(),
          },
        },
      },
    }),
  });
  assert.equal(depPendingRes.decision.action, 'wait');
  assert.equal(depPendingRes.decision.waitKind, 'checks');
  assert.equal(autoMergeExitCode(depPendingRes.decision), 0);
  assert.equal(pendingDepMerges.length, 0, 'Dependabot PR must never arm --auto while CodeQL is pending under hasMergeQueue');

  // Worker PR #2137 immediately enqueues without waiting on #2094's pending/failing CodeQL
  const workerUnblockedMerges = [];
  const workerUnblockedRes = runCheckAndMerge({
    repo: REPO,
    prNum: 2137,
    headSha: SHA_W_1,
    evaluate: (opts) => evaluateLivePrAutoMerge({ ...opts, enforcedChecks: ENFORCED_MQ }),
    execGh: mkLiveMockGh({
      prFixtures: pendingCodeQlDepFixtures,
      mergeCalls: workerUnblockedMerges,
      mqResponse: {
        data: {
          repository: {
            mergeQueue: { entries: { totalCount: 0, nodes: [] } },
            pullRequest: { mergeQueueEntry: null },
            pullRequests: emptyOpenPrsConn([
              mkOpenGqlPr({
                number: 2094,
                headRefName: 'dependabot/npm_and_yarn/app/wrangler-4.173.1',
                headRefOid: SHA_DEP_1,
                author: { __typename: 'Bot', login: 'dependabot' },
                autoMergeRequest: null,
              }),
            ]),
          },
        },
      },
    }),
  });
  assert.equal(workerUnblockedRes.decision.action, 'merge-now');
  assert.equal(workerUnblockedMerges.length, 1);
  assert.equal(workerUnblockedMerges[0][2], '2137');
});

test('restack-open-prs: fetchOpenPrsGraphql and enqueueMergeReadyPrs enforce bidirectional queued+armed MQ isolation and preserve restack on partial GraphQL errors', () => {
  // 1. fetchOpenPrsGraphql extracts mergeQueueCount + mergeQueueHasDependabot (including armed Dependabot & truncated fail-closed)
  const qDep = fetchOpenPrsGraphql(REPO, () =>
    JSON.stringify({
      data: {
        repository: {
          mergeQueue: { entries: { totalCount: 1, nodes: [mkMqPrNode({ number: 2094 })] } },
          pullRequests: emptyOpenPrsConn(),
        },
      },
    }),
  );
  assert.deepEqual(qDep, { nodes: [], mergeQueueCount: 1, mergeQueueHasDependabot: true });

  const qWorkersOnly = fetchOpenPrsGraphql(REPO, () =>
    JSON.stringify({
      data: {
        repository: {
          mergeQueue: { entries: { totalCount: 2, nodes: [mkWorkerMqNode(2137), mkWorkerMqNode(1946)] } },
          pullRequests: emptyOpenPrsConn(),
        },
      },
    }),
  );
  assert.deepEqual(qWorkersOnly, { nodes: [], mergeQueueCount: 2, mergeQueueHasDependabot: false });

  const qTruncated = fetchOpenPrsGraphql(REPO, () =>
    JSON.stringify({
      data: {
        repository: {
          mergeQueue: { entries: { totalCount: 55, nodes: [mkWorkerMqNode(2137)] } },
          pullRequests: emptyOpenPrsConn(),
        },
      },
    }),
  );
  assert.deepEqual(qTruncated, { nodes: [], mergeQueueCount: 55, mergeQueueHasDependabot: true });

  // Later-page thrown exit-1 GraphQL error with pullRequests: null keeps page-0 nodes for restack & fails closed on MQ
  let pageCalls = 0;
  const qPage1Partial = fetchOpenPrsGraphql(REPO, () => {
    pageCalls++;
    if (pageCalls === 1) {
      return JSON.stringify({
        data: {
          repository: {
            mergeQueue: { entries: { totalCount: 0, nodes: [] } },
            pullRequests: emptyOpenPrsConn([mkOpenGqlPr({ number: 2137 })], { hasNextPage: true, endCursor: 'C1' }),
          },
        },
      });
    }
    const body = JSON.stringify({
      errors: [{ message: 'page 2 timeout' }],
      data: { repository: { pullRequests: null } },
    });
    throw Object.assign(new Error('Command failed: gh api graphql'), { status: 1, stdout: body, stderr: 'gh: page 2 timeout\n' });
  });
  assert.equal(qPage1Partial.nodes.length, 1);
  assert.equal(qPage1Partial.mergeQueueCount, null);
  assert.equal(qPage1Partial.mergeQueueHasDependabot, null);

  const mkOpenWorker = (number, issueNum, sha, overrides = {}) => ({
    number,
    isDraft: false,
    baseRefName: 'main',
    headRefName: `agent/issue-${issueNum}`,
    headRefOid: sha,
    mergeable: 'MERGEABLE',
    mergeStateStatus: 'CLEAN',
    author: { __typename: 'Bot', login: 'oc-worker-for-signature-studio' },
    headRepository: { nameWithOwner: REPO },
    baseRepository: { nameWithOwner: REPO },
    mergeQueueEntry: null,
    autoMergeRequest: null,
    ...overrides,
  });
  const mkOpenDep = (number, sha, overrides = {}) => ({
    number,
    isDraft: false,
    baseRefName: 'main',
    headRefName: `dependabot/npm_and_yarn/app/pkg-${number}`,
    headRefOid: sha,
    mergeable: 'MERGEABLE',
    mergeStateStatus: 'CLEAN',
    author: { __typename: 'Bot', login: 'dependabot' },
    headRepository: { nameWithOwner: REPO },
    baseRepository: { nameWithOwner: REPO },
    mergeQueueEntry: null,
    autoMergeRequest: null,
    ...overrides,
  });

  const prFixtures = {
    2137: {
      pr: mkRestPr({
        number: 2137,
        login: WORKER_BOT_LOGIN,
        headRef: 'agent/issue-2124',
        headSha: SHA_W_1,
        mergeQueueEntry: undefined,
      }),
      files: [{ filename: 'app/src/main.ts' }],
      reviews: [{ id: 1, state: 'APPROVED', commit_id: SHA_W_1, user: { login: REVIEW_BOT_LOGIN } }],
      checkRuns: mkGreenCheckRuns(),
    },
    2138: {
      pr: mkRestPr({
        number: 2138,
        login: WORKER_BOT_LOGIN,
        headRef: 'agent/issue-2125',
        headSha: SHA_W_2,
        mergeQueueEntry: undefined,
      }),
      files: [{ filename: 'app/src/main.ts' }],
      reviews: [{ id: 2, state: 'APPROVED', commit_id: SHA_W_2, user: { login: REVIEW_BOT_LOGIN } }],
      checkRuns: mkGreenCheckRuns(),
    },
    2139: {
      pr: mkRestPr({
        number: 2139,
        login: WORKER_BOT_LOGIN,
        headRef: 'agent/issue-2126',
        headSha: SHA_H_1,
        mergeable: false,
        mergeable_state: 'dirty',
        mergeQueueEntry: undefined,
      }),
      files: [{ filename: 'app/src/main.ts' }],
      reviews: [{ id: 3, state: 'APPROVED', commit_id: SHA_H_1, user: { login: REVIEW_BOT_LOGIN } }],
      checkRuns: mkGreenCheckRuns(),
    },
    2094: {
      pr: mkRestPr({ number: 2094, headRef: 'dependabot/npm_and_yarn/app/pkg-2094', headSha: SHA_DEP_1, mergeQueueEntry: undefined }),
      files: [{ filename: 'app/package.json' }],
      reviews: [{ id: 4, state: 'APPROVED', commit_id: SHA_DEP_1, user: { login: REVIEW_BOT_LOGIN } }],
      checkRuns: mkGreenCheckRuns(),
      externalRunId: 9101,
    },
    2095: {
      pr: mkRestPr({ number: 2095, headRef: 'dependabot/npm_and_yarn/app/pkg-2095', headSha: SHA_DEP_2, mergeQueueEntry: undefined }),
      files: [{ filename: 'app/package.json' }],
      reviews: [{ id: 5, state: 'APPROVED', commit_id: SHA_DEP_2, user: { login: REVIEW_BOT_LOGIN } }],
      checkRuns: mkGreenCheckRuns(),
      externalRunId: 9102,
    },
  };

  // 2. When mergeQueueHasDependabot is true: defers clean worker PRs AND Dependabot PRs as mq-busy-skipped,
  //    while STILL notifying conflicting worker PRs (zero gh pr merge calls)
  const mergesDepBusy = [];
  const conflictsDepBusy = [];
  const resDepBusy = enqueueMergeReadyPrs({
    repo: REPO,
    openPrs: [
      mkOpenWorker(2137, 2124, SHA_W_1),
      mkOpenWorker(2138, 2125, SHA_W_2),
      mkOpenWorker(2139, 2126, SHA_H_1, { mergeable: 'CONFLICTING', mergeStateStatus: 'DIRTY' }),
      mkOpenDep(2095, SHA_DEP_2),
    ],
    mergeQueueCount: 1,
    mergeQueueHasDependabot: true,
    enforcedChecks: ENFORCED_MQ,
    execGh: mkLiveMockGh({
      prFixtures,
      mergeCalls: mergesDepBusy,
      conflictComments: conflictsDepBusy,
      mqResponse: {
        data: {
          repository: {
            mergeQueue: { entries: { totalCount: 1, nodes: [mkMqPrNode({ number: 2094 })] } },
            pullRequest: { mergeQueueEntry: null },
            pullRequests: emptyOpenPrsConn(),
          },
        },
      },
    }),
  });
  assert.deepEqual(
    resDepBusy.map((r) => ({ number: r.number, status: r.status })),
    [
      { number: 2137, status: 'mq-busy-skipped' },
      { number: 2138, status: 'mq-busy-skipped' },
      { number: 2139, status: 'conflict-notified' },
      { number: 2095, status: 'mq-busy-skipped' },
    ],
  );
  assert.equal(mergesDepBusy.length, 0);
  assert.equal(conflictsDepBusy.length, 1);
  assert.equal(restackExitCode([], resDepBusy), 0);

  // 2b. Empty MQ + ARMED opposite-class PR in openPrs:
  //     (a) Armed Dependabot PR that is genuinely merge-ready (all checks incl. CodeQL green, transitioning into MQ)
  //         stays armed and defers worker & Dependabot PRs
  const armedDepReadyFixtures = {
    ...prFixtures,
    2094: {
      ...prFixtures[2094],
      pr: mkRestPr({
        number: 2094,
        headRef: 'dependabot/npm_and_yarn/app/pkg-2094',
        headSha: SHA_DEP_1,
        auto_merge: { enabled_by: { login: WORKER_BOT_LOGIN } },
        mergeQueueEntry: undefined,
      }),
      checkRuns: mkGreenCheckRuns({ pendingCodeQl: false }),
    },
  };
  const mergesArmedDep = [];
  const disarmsArmedDep = [];
  const resArmedDep = enqueueMergeReadyPrs({
    repo: REPO,
    openPrs: [
      mkOpenDep(2094, SHA_DEP_1, { autoMergeRequest: { enabledAt: '2026-12-16T02:00:00Z' } }),
      mkOpenWorker(2137, 2124, SHA_W_1),
      mkOpenDep(2095, SHA_DEP_2),
    ],
    mergeQueueCount: 0,
    mergeQueueHasDependabot: false,
    enforcedChecks: ENFORCED_MQ,
    execGh: mkLiveMockGh({
      prFixtures: armedDepReadyFixtures,
      mergeCalls: mergesArmedDep,
      disarmCalls: disarmsArmedDep,
      mqResponse: {
        data: {
          repository: {
            mergeQueue: { entries: { totalCount: 0, nodes: [] } },
            pullRequest: { mergeQueueEntry: null },
            pullRequests: emptyOpenPrsConn([
              mkOpenGqlPr({
                number: 2094,
                headRefName: 'dependabot/npm_and_yarn/app/pkg-2094',
                headRefOid: SHA_DEP_1,
                author: { __typename: 'Bot', login: 'dependabot' },
                autoMergeRequest: { enabledAt: '2026-12-16T02:00:00Z' },
              }),
            ]),
          },
        },
      },
    }),
  });
  assert.deepEqual(
    resArmedDep.map((r) => ({ number: r.number, status: r.status })),
    [
      { number: 2137, status: 'mq-busy-skipped' },
      { number: 2095, status: 'mq-busy-skipped' },
    ],
  );
  assert.equal(disarmsArmedDep.length, 0);
  assert.equal(mergesArmedDep.length, 0);

  //     (a1) Pre-existing armed Dependabot PR with pending CodeQL is treated as stale and disarmed immediately in sweep
  const armedDepPendingFixtures = {
    ...prFixtures,
    2094: {
      ...prFixtures[2094],
      pr: mkRestPr({
        number: 2094,
        headRef: 'dependabot/npm_and_yarn/app/pkg-2094',
        headSha: SHA_DEP_1,
        auto_merge: { enabled_by: { login: WORKER_BOT_LOGIN } },
        mergeQueueEntry: undefined,
      }),
      checkRuns: mkGreenCheckRuns({ pendingCodeQl: true }),
    },
  };
  const mergesAfterPendingDepDisarm = [];
  const disarmsPendingDep = [];
  const resAfterPendingDepDisarm = enqueueMergeReadyPrs({
    repo: REPO,
    openPrs: [
      mkOpenDep(2094, SHA_DEP_1, { autoMergeRequest: { enabledAt: '2026-12-16T02:00:00Z' } }),
      mkOpenWorker(2137, 2124, SHA_W_1),
    ],
    mergeQueueCount: 0,
    mergeQueueHasDependabot: false,
    enforcedChecks: ENFORCED_MQ,
    execGh: mkLiveMockGh({
      prFixtures: armedDepPendingFixtures,
      mergeCalls: mergesAfterPendingDepDisarm,
      disarmCalls: disarmsPendingDep,
      mqResponse: () => ({
        data: {
          repository: {
            mergeQueue: { entries: { totalCount: 0, nodes: [] } },
            pullRequest: { mergeQueueEntry: null },
            pullRequests: emptyOpenPrsConn(
              armedDepPendingFixtures[2094].pr.auto_merge
                ? [
                    mkOpenGqlPr({
                      number: 2094,
                      headRefName: 'dependabot/npm_and_yarn/app/pkg-2094',
                      headRefOid: SHA_DEP_1,
                      author: { __typename: 'Bot', login: 'dependabot' },
                      autoMergeRequest: { enabledAt: '2026-12-16T02:00:00Z' },
                    }),
                  ]
                : [],
            ),
          },
        },
      }),
    }),
  });
  assert.deepEqual(disarmsPendingDep, [['pr', 'merge', '2094', '--repo', REPO, '--disable-auto']]);
  assert.deepEqual(
    resAfterPendingDepDisarm.map((r) => ({ number: r.number, status: r.status })),
    [
      { number: 2094, status: 'disarmed' },
      { number: 2137, status: 'enqueued' },
    ],
  );
  assert.equal(mergesAfterPendingDepDisarm.length, 1);

  //     (a2) Armed Dependabot PR whose CodeQL FAILED is automatically disarmed (--disable-auto) so worker candidates
  //          are NOT frozen and enqueue cleanly in the very same sweep!
  const armedDepFailedFixtures = {
    ...prFixtures,
    2094: {
      ...prFixtures[2094],
      pr: mkRestPr({
        number: 2094,
        headRef: 'dependabot/npm_and_yarn/app/pkg-2094',
        headSha: SHA_DEP_1,
        auto_merge: { enabled_by: { login: WORKER_BOT_LOGIN } },
        mergeQueueEntry: undefined,
      }),
      checkRuns: [
        ...mkGreenCheckRuns({ pendingCodeQl: true }),
        { id: 99, name: 'CodeQL', status: 'completed', conclusion: 'failure' },
      ],
    },
  };
  const mergesAfterDepDisarm = [];
  const disarmsFailedDep = [];
  const resAfterDepDisarm = enqueueMergeReadyPrs({
    repo: REPO,
    openPrs: [
      mkOpenDep(2094, SHA_DEP_1, { autoMergeRequest: { enabledAt: '2026-12-16T02:00:00Z' } }),
      mkOpenWorker(2137, 2124, SHA_W_1),
      mkOpenWorker(2138, 2125, SHA_W_2),
    ],
    mergeQueueCount: 0,
    mergeQueueHasDependabot: false,
    enforcedChecks: ENFORCED_MQ,
    execGh: mkLiveMockGh({
      prFixtures: armedDepFailedFixtures,
      mergeCalls: mergesAfterDepDisarm,
      disarmCalls: disarmsFailedDep,
      mqResponse: () => ({
        data: {
          repository: {
            mergeQueue: { entries: { totalCount: 0, nodes: [] } },
            pullRequest: { mergeQueueEntry: null },
            pullRequests: emptyOpenPrsConn(
              armedDepFailedFixtures[2094].pr.auto_merge
                ? [
                    mkOpenGqlPr({
                      number: 2094,
                      headRefName: 'dependabot/npm_and_yarn/app/pkg-2094',
                      author: { __typename: 'Bot', login: 'dependabot' },
                      autoMergeRequest: { enabledAt: '2026-12-16T02:00:00Z' },
                    }),
                  ]
                : [],
            ),
          },
        },
      }),
    }),
  });
  assert.deepEqual(disarmsFailedDep, [['pr', 'merge', '2094', '--repo', REPO, '--disable-auto']]);
  assert.deepEqual(
    resAfterDepDisarm.map((r) => ({ number: r.number, status: r.status })),
    [
      { number: 2094, status: 'disarmed' },
      { number: 2137, status: 'enqueued' },
      { number: 2138, status: 'enqueued' },
    ],
  );
  assert.equal(mergesAfterDepDisarm.length, 2);
  assert.equal(restackExitCode([], resAfterDepDisarm), 0);

  //     (b) Armed worker PR with CodeQL STILL PENDING defers Dependabot PRs while allowing other worker PRs to enqueue
  const armedWorkerSettlingFixtures = {
    ...prFixtures,
    2137: {
      ...prFixtures[2137],
      pr: mkRestPr({
        number: 2137,
        login: WORKER_BOT_LOGIN,
        headRef: 'agent/issue-2124',
        headSha: SHA_W_1,
        auto_merge: { enabled_by: { login: WORKER_BOT_LOGIN } },
        mergeQueueEntry: undefined,
      }),
      checkRuns: mkGreenCheckRuns({ pendingCodeQl: true }),
    },
  };
  const mergesArmedWorker = [];
  const disarmsArmedWorker = [];
  const resArmedWorker = enqueueMergeReadyPrs({
    repo: REPO,
    openPrs: [
      mkOpenWorker(2137, 2124, SHA_W_1, { autoMergeRequest: { enabledAt: '2026-12-16T02:00:00Z' } }),
      mkOpenWorker(2138, 2125, SHA_W_2),
      mkOpenDep(2094, SHA_DEP_1),
    ],
    mergeQueueCount: 0,
    mergeQueueHasDependabot: false,
    enforcedChecks: ENFORCED_MQ,
    execGh: mkLiveMockGh({
      prFixtures: armedWorkerSettlingFixtures,
      mergeCalls: mergesArmedWorker,
      disarmCalls: disarmsArmedWorker,
      mqResponse: {
        data: {
          repository: {
            mergeQueue: { entries: { totalCount: 0, nodes: [] } },
            pullRequest: { mergeQueueEntry: null },
            pullRequests: emptyOpenPrsConn([
              mkOpenGqlPr({ number: 2137, autoMergeRequest: { enabledAt: '2026-12-16T02:00:00Z' } }),
            ]),
          },
        },
      },
    }),
  });
  assert.deepEqual(
    resArmedWorker.map((r) => ({ number: r.number, status: r.status })),
    [
      { number: 2138, status: 'enqueued' },
      { number: 2094, status: 'mq-busy-skipped' },
    ],
  );
  assert.equal(disarmsArmedWorker.length, 0);
  assert.equal(mergesArmedWorker.length, 1);
  assert.equal(mergesArmedWorker[0][2], '2138');

  //     (b2) Armed worker PR whose CodeQL FAILED is automatically disarmed so Dependabot PR #2094 unblocks & enqueues
  const armedWorkerFailedFixtures = {
    ...prFixtures,
    2137: {
      ...prFixtures[2137],
      pr: mkRestPr({
        number: 2137,
        login: WORKER_BOT_LOGIN,
        headRef: 'agent/issue-2124',
        headSha: SHA_W_1,
        auto_merge: { enabled_by: { login: WORKER_BOT_LOGIN } },
        mergeQueueEntry: undefined,
      }),
      checkRuns: [
        ...mkGreenCheckRuns({ pendingCodeQl: true }),
        { id: 99, name: 'CodeQL', status: 'completed', conclusion: 'failure' },
      ],
    },
  };
  const mergesAfterWorkerDisarm = [];
  const disarmsFailedWorker = [];
  const resAfterWorkerDisarm = enqueueMergeReadyPrs({
    repo: REPO,
    openPrs: [
      mkOpenWorker(2137, 2124, SHA_W_1, { autoMergeRequest: { enabledAt: '2026-12-16T02:00:00Z' } }),
      mkOpenDep(2094, SHA_DEP_1),
    ],
    mergeQueueCount: 0,
    mergeQueueHasDependabot: false,
    enforcedChecks: ENFORCED_MQ,
    execGh: mkLiveMockGh({
      prFixtures: armedWorkerFailedFixtures,
      mergeCalls: mergesAfterWorkerDisarm,
      disarmCalls: disarmsFailedWorker,
      mqResponse: () => ({
        data: {
          repository: {
            mergeQueue: { entries: { totalCount: 0, nodes: [] } },
            pullRequest: { mergeQueueEntry: null },
            pullRequests: emptyOpenPrsConn(
              armedWorkerFailedFixtures[2137].pr.auto_merge
                ? [mkOpenGqlPr({ number: 2137, autoMergeRequest: { enabledAt: '2026-12-16T02:00:00Z' } })]
                : [],
            ),
          },
        },
      }),
    }),
  });
  assert.deepEqual(disarmsFailedWorker, [['pr', 'merge', '2137', '--repo', REPO, '--disable-auto']]);
  assert.deepEqual(
    resAfterWorkerDisarm.map((r) => ({ number: r.number, status: r.status })),
    [
      { number: 2137, status: 'disarmed' },
      { number: 2094, status: 'enqueued' },
    ],
  );
  assert.equal(mergesAfterWorkerDisarm.length, 1);
  assert.equal(mergesAfterWorkerDisarm[0][2], '2094');

  // 3. Omitted MQ state under hasMergeQueue: true fails closed (mq-busy-skipped, zero merge calls)
  const mergesOmitted = [];
  const resOmitted = enqueueMergeReadyPrs({
    repo: REPO,
    openPrs: [mkOpenWorker(2137, 2124, SHA_W_1), mkOpenDep(2095, SHA_DEP_2)],
    enforcedChecks: ENFORCED_MQ,
    execGh: mkLiveMockGh({
      prFixtures,
      mergeCalls: mergesOmitted,
      mqResponse: {
        data: {
          repository: {
            mergeQueue: { entries: { totalCount: 0, nodes: [] } },
            pullRequest: { mergeQueueEntry: null },
            pullRequests: emptyOpenPrsConn(),
          },
        },
      },
    }),
  });
  assert.deepEqual(
    resOmitted.map((r) => ({ number: r.number, status: r.status })),
    [
      { number: 2137, status: 'mq-busy-skipped' },
      { number: 2095, status: 'mq-busy-skipped' },
    ],
  );
  assert.match(resOmitted[0].reason, /fail-closed/i);
  assert.equal(mergesOmitted.length, 0);

  // 3b. Partial GraphQL error in fetchOpenPrsGraphql (including real `gh api graphql` exit-1 thrown error with
  //     JSON body in err.stdout): does NOT throw, preserves stacked-child restacking (selectRestackTargets +
  //     applyRestackTargets), and fails closed on enqueues (mq-busy-skipped, zero gh pr merge calls)
  const stackedChild = {
    number: 2201,
    isDraft: false,
    baseRefName: 'agent/issue-2200',
    headRefName: 'agent/issue-2201',
    headRefOid: SHA_W_1,
    mergeable: 'MERGEABLE',
    mergeStateStatus: 'CLEAN',
    author: { __typename: 'Bot', login: 'oc-worker-for-signature-studio' },
    headRepository: { nameWithOwner: REPO },
    baseRepository: { nameWithOwner: REPO },
    mergeQueueEntry: null,
    autoMergeRequest: null,
    timelineItems: { nodes: [] },
  };
  const partialRes = fetchOpenPrsGraphql(REPO, () => {
    const body = JSON.stringify({
      errors: [{ message: 'mergeQueue temporarily unavailable' }],
      data: {
        repository: {
          mergeQueue: null,
          pullRequests: emptyOpenPrsConn([stackedChild, mkOpenWorker(2137, 2124, SHA_W_1), mkOpenDep(2094, SHA_DEP_1)]),
        },
      },
    });
    throw Object.assign(new Error('Command failed: gh api graphql'), { status: 1, stdout: body, stderr: 'gh: mergeQueue temporarily unavailable\n' });
  });
  assert.equal(partialRes.mergeQueueCount, null);
  assert.equal(partialRes.mergeQueueHasDependabot, null);
  assert.equal(partialRes.nodes.length, 3);

  const restackTargets = selectRestackTargets({
    repo: REPO,
    mergedParents: new Map([['agent/issue-2200', { number: 2200, mergedAtMs: Date.parse('2026-12-16T02:00:00Z') }]]),
    openPrs: partialRes.nodes,
  });
  assert.equal(restackTargets.length, 1);
  assert.equal(restackTargets[0].number, 2201);
  const restackCalls = [];
  const restackApplied = applyRestackTargets(REPO, restackTargets, (args) => {
    restackCalls.push(args);
    if (args[0] === 'api' && args[1] === `repos/${REPO}/issues/2201`) return JSON.stringify({ state: 'open' });
    return '';
  });
  assert.equal(restackApplied[0].status, 'updated');
  assert.equal(restackApplied[0].retargeted, true);
  assert.ok(restackCalls.some((a) => a.includes('PATCH') && a.includes(`repos/${REPO}/pulls/2201`)));
  assert.ok(restackCalls.some((a) => a.includes('PUT') && a.includes(`repos/${REPO}/pulls/2201/update-branch`)));

  const partialMerges = [];
  const partialEnqueues = enqueueMergeReadyPrs({
    repo: REPO,
    openPrs: partialRes.nodes,
    skipNumbers: new Set(restackTargets.map((t) => t.number)),
    mergeQueueCount: partialRes.mergeQueueCount,
    mergeQueueHasDependabot: partialRes.mergeQueueHasDependabot,
    enforcedChecks: ENFORCED_MQ,
    execGh: mkLiveMockGh({
      prFixtures,
      mergeCalls: partialMerges,
      mqResponse: {
        data: { repository: { mergeQueue: null, pullRequest: { mergeQueueEntry: null }, pullRequests: emptyOpenPrsConn() } },
      },
    }),
  });
  assert.deepEqual(
    partialEnqueues.map((r) => ({ number: r.number, status: r.status })),
    [
      { number: 2137, status: 'mq-busy-skipped' },
      { number: 2094, status: 'mq-busy-skipped' },
    ],
  );
  assert.equal(partialMerges.length, 0);
  assert.equal(restackExitCode(restackApplied, partialEnqueues), 0);

  // 4. Once MQ & armed PRs have NO Dependabot PR, ALL worker candidates enqueue normally while Dependabot defers
  const mergesWorkersOnly = [];
  const resWorkersOnly = enqueueMergeReadyPrs({
    repo: REPO,
    openPrs: [
      mkOpenWorker(2137, 2124, SHA_W_1),
      mkOpenWorker(2138, 2125, SHA_W_2),
      mkOpenDep(2094, SHA_DEP_1),
    ],
    mergeQueueCount: 1,
    mergeQueueHasDependabot: false,
    enforcedChecks: ENFORCED_MQ,
    execGh: mkLiveMockGh({
      prFixtures,
      mergeCalls: mergesWorkersOnly,
      mqResponse: {
        data: {
          repository: {
            mergeQueue: { entries: { totalCount: 1, nodes: [mkWorkerMqNode(1946)] } },
            pullRequest: { mergeQueueEntry: null },
            pullRequests: emptyOpenPrsConn(),
          },
        },
      },
    }),
  });
  assert.deepEqual(
    resWorkersOnly.map((r) => ({ number: r.number, status: r.status })),
    [
      { number: 2137, status: 'enqueued' },
      { number: 2138, status: 'enqueued' },
      { number: 2094, status: 'mq-busy-skipped' },
    ],
  );
  assert.equal(mergesWorkersOnly.length, 2);

  // 5. Empty MQ & zero armed PRs with only Dependabot PRs enqueues at most 1 and defers the second
  const mergesEmptyDep = [];
  const resEmptyDep = enqueueMergeReadyPrs({
    repo: REPO,
    openPrs: [mkOpenDep(2094, SHA_DEP_1), mkOpenDep(2095, SHA_DEP_2)],
    mergeQueueCount: 0,
    mergeQueueHasDependabot: false,
    enforcedChecks: ENFORCED_MQ,
    execGh: mkLiveMockGh({
      prFixtures,
      mergeCalls: mergesEmptyDep,
      mqResponse: {
        data: {
          repository: {
            mergeQueue: { entries: { totalCount: 0, nodes: [] } },
            pullRequest: { mergeQueueEntry: null },
            pullRequests: emptyOpenPrsConn(),
          },
        },
      },
    }),
  });
  assert.deepEqual(
    resEmptyDep.map((r) => ({ number: r.number, status: r.status })),
    [
      { number: 2094, status: 'enqueued' },
      { number: 2095, status: 'mq-busy-skipped' },
    ],
  );
  assert.equal(mergesEmptyDep.length, 1);

  // 6. Sweep-level snapshot reuse: when openPrs already shows an active (healthy) armed Dependabot PR #2094,
  //    reconcileStaleArmedPrs verifies #2094 using ONLY lightweight single-PR GraphQL (0 open-PR pagination queries!),
  //    leaves healthy #2094 armed, and defers both worker candidates #2137 & #2138 with 0 extra GraphQL queries!
  const mergesArmedReuse = [];
  const gqlArmedReuse = [];
  const resArmedReuse = enqueueMergeReadyPrs({
    repo: REPO,
    openPrs: [
      mkOpenGqlPr({
        number: 2094,
        headRefName: 'dependabot/npm_and_yarn/app/wrangler-4.173.1',
        headRefOid: SHA_DEP_1,
        author: { __typename: 'Bot', login: 'dependabot' },
        autoMergeRequest: { enabledAt: '2026-12-16T02:00:00Z' },
      }),
      mkOpenWorker(2137, 2124, SHA_W_1),
      mkOpenWorker(2138, 2125, SHA_W_2),
    ],
    mergeQueueCount: 0,
    mergeQueueHasDependabot: false,
    enforcedChecks: ENFORCED_MQ,
    execGh: mkLiveMockGh({
      prFixtures: {
        ...prFixtures,
        2094: {
          ...prFixtures[2094],
          pr: mkRestPr({
            number: 2094,
            headSha: SHA_DEP_1,
            auto_merge: { enabled_by: { login: WORKER_BOT_LOGIN } },
          }),
        },
      },
      mergeCalls: mergesArmedReuse,
      graphqlCalls: gqlArmedReuse,
      mqResponse: {
        data: {
          repository: {
            pullRequest: { mergeQueueEntry: null },
          },
        },
      },
    }),
  });
  assert.deepEqual(
    resArmedReuse.map((r) => ({ number: r.number, status: r.status })),
    [
      { number: 2137, status: 'mq-busy-skipped' },
      { number: 2138, status: 'mq-busy-skipped' },
    ],
  );
  assert.equal(mergesArmedReuse.length, 0);
  assert.equal(
    gqlArmedReuse.filter((args) => args.some((a) => String(a).includes('pullRequests(states:OPEN'))).length,
    0,
    'enqueueMergeReadyPrs must not re-paginate open PRs during reconcile or candidate evaluation',
  );
  assert.equal(gqlArmedReuse.length, 1, 'reconcileStaleArmedPrs issues only 1 lightweight single-PR mergeQueueEntry query for #2094');
});

test('auto-merge-gate: releaseDeferredPrsAfterDisarm avoids low-PR starvation, anchors NOT_ARMED_RE, and releases on non-enqueuing pr-review recheck', () => {
  // 1. Anchored NOT_ARMED_RE: generic unrelated "not enabled" errors must NEVER report disarmed: true
  assert.equal(
    disarmStaleAutoMerge({
      repo: REPO,
      prNum: 2094,
      execGh: () => {
        throw new Error('GraphQL feature is not enabled for this installation');
      },
    }).disarmed,
    false,
  );
  assert.equal(
    disarmStaleAutoMerge({
      repo: REPO,
      prNum: 2094,
      execGh: () => {
        throw new Error('Auto-merge is already disabled on this pull request');
      },
    }).disarmed,
    true,
  );

  // 2. Starvation prevention: 65 unready lower-numbered agent PRs (#1001..#1065) ahead of approved, green
  //    deferred PR #2137 — eligibility ranking + high REST ceiling ensures #2137 is released both with and
  //    without GraphQL review/rollup metadata!
  const unreadyNodes = [];
  const rankedUnreadyNodes = [];
  const starvFixtures = {
    2137: {
      pr: mkRestPr({
        number: 2137,
        login: WORKER_BOT_LOGIN,
        headRef: 'agent/issue-2124',
        headSha: SHA_W_1,
        auto_merge: null,
        mergeQueueEntry: undefined,
      }),
      files: [{ filename: 'app/src/main.ts' }],
      reviews: [{ id: 1, state: 'APPROVED', commit_id: SHA_W_1, user: { login: REVIEW_BOT_LOGIN } }],
      checkRuns: mkGreenCheckRuns(),
    },
  };
  for (let i = 0; i < 65; i++) {
    const n = 1001 + i;
    const sha = mkUniqueSha('aa', n);
    const baseNode = mkOpenGqlPr({
      number: n,
      headRefName: `agent/issue-${n}`,
      headRefOid: sha,
      labels: { nodes: [] },
    });
    unreadyNodes.push(baseNode);
    rankedUnreadyNodes.push({
      ...baseNode,
      latestReviews: { nodes: [] },
      commits: { nodes: [{ commit: { statusCheckRollup: { state: 'PENDING' } } }] },
    });
    starvFixtures[n] = {
      pr: mkRestPr({
        number: n,
        login: WORKER_BOT_LOGIN,
        headRef: `agent/issue-${n}`,
        headSha: sha,
        auto_merge: null,
        mergeQueueEntry: undefined,
      }),
      files: [{ filename: 'app/src/main.ts' }],
      reviews: [],
      checkRuns: mkGreenCheckRuns(),
    };
  }
  const readyNode2137 = mkOpenGqlPr({
    number: 2137,
    headRefName: 'agent/issue-2124',
    headRefOid: SHA_W_1,
    labels: { nodes: [] },
  });
  unreadyNodes.push(readyNode2137);
  rankedUnreadyNodes.push({
    ...readyNode2137,
    latestReviews: {
      nodes: [
        {
          state: 'APPROVED',
          author: { __typename: 'Bot', login: 'oc-pm-for-signature-studio' },
          commit: { oid: SHA_W_1 },
        },
      ],
    },
    commits: { nodes: [{ commit: { statusCheckRollup: { state: 'SUCCESS' } } }] },
  });

  // (a) With GraphQL review/rollup metadata: #2137 is ranked first ahead of all 65 unready lower-numbered PRs
  const rankedStarvMerges = [];
  const baseRankedStarvExec = mkLiveMockGh({
    prFixtures: starvFixtures,
    mergeCalls: rankedStarvMerges,
    mqResponse: {
      data: {
        repository: {
          mergeQueue: { entries: { totalCount: 0, nodes: [] } },
          pullRequest: { mergeQueueEntry: null },
          pullRequests: emptyOpenPrsConn(rankedUnreadyNodes),
        },
      },
    },
  });
  const rankedStarvRes = releaseDeferredPrsAfterDisarm({
    repo: REPO,
    disarmedPrNum: 2094,
    disarmedIsDependabot: true,
    enforcedChecks: ENFORCED_MQ,
    maxInspect: 5,
    execGh: (args) =>
      args[0] === 'api' && args[1] === `repos/${REPO}/issues/2124`
        ? JSON.stringify({ number: 2124, state: 'open' })
        : baseRankedStarvExec(args),
  });
  assert.deepEqual(rankedStarvRes.released, [2137]);
  assert.deepEqual(rankedStarvMerges, [
    ['pr', 'merge', '2137', '--repo', REPO, '--auto', '--merge', '--match-head-commit', SHA_W_1],
  ]);

  // (b) Even without GraphQL review/rollup metadata across 65 unready lower-numbered PRs, #2137 is still released,
  //     AND open-PR GraphQL pagination executes ONLY ONCE for the entire 66-PR release pass (0 per-candidate open-PR reads!),
  //     AND transient gh pr merge failures are retried via executeMergeWithRetry!
  const starvMerges = [];
  let starvOpenPrGqlCalls = 0;
  let starvSinglePrGqlCalls = 0;
  let starvMergeAttempts = 0;
  const baseStarvExec = mkLiveMockGh({
    prFixtures: starvFixtures,
    mergeCalls: starvMerges,
    mqResponse: {
      data: {
        repository: {
          mergeQueue: { entries: { totalCount: 0, nodes: [] } },
          pullRequest: { mergeQueueEntry: null },
          pullRequests: emptyOpenPrsConn(unreadyNodes),
        },
      },
    },
  });
  const starvRes = releaseDeferredPrsAfterDisarm({
    repo: REPO,
    disarmedPrNum: 2094,
    disarmedIsDependabot: true,
    enforcedChecks: ENFORCED_MQ,
    sleepFn: () => {},
    retryDelaysMs: [0],
    execGh: (args) => {
      if (args[0] === 'api' && args[1] === 'graphql') {
        const q = args.find((a) => String(a).startsWith('query=')) ?? '';
        if (q.includes('pullRequests(states:OPEN')) starvOpenPrGqlCalls++;
        else starvSinglePrGqlCalls++;
      }
      if (args[0] === 'pr' && args[1] === 'merge' && !args.includes('--disable-auto')) {
        starvMergeAttempts++;
        if (starvMergeAttempts === 1) throw new Error('HTTP 502 Bad Gateway');
      }
      return args[0] === 'api' && args[1] === `repos/${REPO}/issues/2124`
        ? JSON.stringify({ number: 2124, state: 'open' })
        : baseStarvExec(args);
    },
  });
  assert.deepEqual(starvRes.released, [2137]);
  assert.equal(starvOpenPrGqlCalls, 1, 'releaseDeferredPrsAfterDisarm must paginate open PRs only once per pass');
  assert.equal(starvSinglePrGqlCalls, 66, 'each inspected candidate uses lightweight single-PR mergeQueueEntry query');
  assert.equal(starvMergeAttempts, 2, 'releaseDeferredPrsAfterDisarm must retry transient gh pr merge errors');
  assert.deepEqual(starvMerges, [
    ['pr', 'merge', '2137', '--repo', REPO, '--auto', '--merge', '--match-head-commit', SHA_W_1],
  ]);

  // (c) Sibling disarmed PRs in disarmedPrNumbers are excluded from the MQ pre-check even under GraphQL replica lag
  const siblingMerges = [];
  const baseSiblingExec = mkLiveMockGh({
    prFixtures: { 2137: starvFixtures[2137] },
    mergeCalls: siblingMerges,
    mqResponse: {
      data: {
        repository: {
          mergeQueue: { entries: { totalCount: 0, nodes: [] } },
          pullRequest: { mergeQueueEntry: null },
          pullRequests: emptyOpenPrsConn([
            mkOpenGqlPr({
              number: 2095,
              headRefName: 'dependabot/npm_and_yarn/app/pkg-2095',
              headRefOid: SHA_DEP_2,
              author: { __typename: 'Bot', login: 'dependabot' },
              autoMergeRequest: { enabledAt: '2026-12-16T03:00:00Z' },
            }),
            mkOpenGqlPr({
              number: 2137,
              headRefName: 'agent/issue-2124',
              headRefOid: SHA_W_1,
              labels: { nodes: [] },
            }),
          ]),
        },
      },
    },
  });
  const siblingRes = releaseDeferredPrsAfterDisarm({
    repo: REPO,
    disarmedPrNum: 2094,
    disarmedIsDependabot: true,
    disarmedPrNumbers: new Set([2094, 2095]),
    enforcedChecks: ENFORCED_MQ,
    sleepFn: () => {},
    execGh: (args) =>
      args[0] === 'api' && args[1] === `repos/${REPO}/issues/2124`
        ? JSON.stringify({ number: 2124, state: 'open' })
        : baseSiblingExec(args),
  });
  assert.deepEqual(siblingRes.released, [2137]);

  // (d) runCheckAndMerge fast-settle polls reuse cached baseMergeQueue across settle retries and do at most 2 open-PR reads
  let settleOpenPrGqlCalls = 0;
  let settlePrFetches = 0;
  const settleMerges = [];
  const baseSettleExec = mkLiveMockGh({
    prFixtures: { 2137: starvFixtures[2137] },
    mergeCalls: settleMerges,
    mqResponse: {
      data: {
        repository: {
          mergeQueue: { entries: { totalCount: 0, nodes: [] } },
          pullRequest: { mergeQueueEntry: null },
          pullRequests: emptyOpenPrsConn([]),
        },
      },
    },
  });
  const settleRes = runCheckAndMerge({
    repo: REPO,
    prNum: 2137,
    headSha: SHA_W_1,
    evaluate: (opts) => evaluateLivePrAutoMerge({ ...opts, enforcedChecks: ENFORCED_MQ }),
    sleepFn: () => {},
    pollDelaysMs: [10, 10, 10],
    execGh: (args) => {
      if (args[0] === 'api' && args[1] === 'graphql') {
        const q = args.find((a) => String(a).startsWith('query=')) ?? '';
        if (q.includes('pullRequests(states:OPEN')) settleOpenPrGqlCalls++;
      }
      if (args[0] === 'api' && args[1] === `repos/${REPO}/pulls/2137`) {
        settlePrFetches++;
        if (settlePrFetches <= 2) {
          return JSON.stringify(
            mkRestPr({
              number: 2137,
              login: WORKER_BOT_LOGIN,
              headRef: 'agent/issue-2124',
              headSha: SHA_W_1,
              mergeable: null,
              mergeable_state: 'unknown',
              mergeQueueEntry: undefined,
            }),
          );
        }
      }
      if (args[0] === 'api' && args[1] === `repos/${REPO}/issues/2124`) {
        return JSON.stringify({ number: 2124, state: 'open' });
      }
      return baseSettleExec(args);
    },
  });
  assert.equal(settleRes.decision.action, 'merge-now');
  assert.equal(settleRes.polls, 4);
  assert.equal(
    settleOpenPrGqlCalls,
    2,
    'fast-settle loop must reuse cached baseMergeQueue across settle polls and only re-read once before final merge',
  );

  // (d2) Unstubbed runCheckAndMerge (real default evaluateLivePrAutoMerge):
  //      Poll 0 sees armed worker #2137 with mergeable=UNKNOWN while Dependabot #2094 is armed;
  //      by poll 1 #2137 is MERGEABLE and #2094 has cleared -> cached poll 1 returns mq-busy,
  //      so runCheckAndMerge MUST perform a live re-read BEFORE shouldDisarmArmedPr -> 0 disarms, #2137 enqueues cleanly!
  const branchRulesJson = JSON.stringify([
    { type: 'code_scanning', parameters: { code_scanning_tools: [{ tool: 'CodeQL' }] } },
    { type: 'merge_queue', parameters: { merge_method: 'MERGE' } },
    {
      type: 'required_status_checks',
      parameters: {
        required_status_checks: [{ context: 'Merge Gate (app-ci)' }, { context: 'Merge Gate (engine-build)' }],
      },
    },
  ]);
  const liveSettleClearState = { depArmed: true, prFetches: 0, openPrGqlCalls: 0 };
  const liveSettleClearDisarms = [];
  const liveSettleClearMerges = [];
  const liveSettleClearFixtures = {
    2137: {
      ...starvFixtures[2137],
      pr: mkRestPr({
        number: 2137,
        login: WORKER_BOT_LOGIN,
        headRef: 'agent/issue-2124',
        headSha: SHA_W_1,
        auto_merge: { enabled_by: { login: WORKER_BOT_LOGIN } },
        mergeable: true,
        mergeable_state: 'clean',
        mergeQueueEntry: undefined,
      }),
    },
  };
  const baseLiveSettleClearExec = mkLiveMockGh({
    prFixtures: liveSettleClearFixtures,
    disarmCalls: liveSettleClearDisarms,
    mergeCalls: liveSettleClearMerges,
    mqResponse: () => ({
      data: {
        repository: {
          mergeQueue: { entries: { totalCount: 0, nodes: [] } },
          pullRequest: { mergeQueueEntry: null },
          pullRequests: emptyOpenPrsConn(
            liveSettleClearState.depArmed
              ? [
                  mkOpenGqlPr({
                    number: 2094,
                    headRefName: 'dependabot/npm_and_yarn/app/wrangler-4.173.1',
                    headRefOid: SHA_DEP_1,
                    author: { __typename: 'Bot', login: 'dependabot' },
                    autoMergeRequest: { enabledAt: '2026-12-16T03:00:00Z' },
                  }),
                ]
              : [],
          ),
        },
      },
    }),
  });
  const liveSettleClearRes = runCheckAndMerge({
    repo: REPO,
    prNum: 2137,
    headSha: SHA_W_1,
    sleepFn: () => {},
    pollDelaysMs: [10],
    execGh: (args) => {
      if (args[0] === 'api' && String(args[args.length - 1]).includes('/rules/branches/')) {
        return branchRulesJson;
      }
      if (args[0] === 'api' && args[1] === 'graphql') {
        const q = args.find((a) => String(a).startsWith('query=')) ?? '';
        if (q.includes('pullRequests(states:OPEN')) liveSettleClearState.openPrGqlCalls++;
      }
      if (args[0] === 'api' && args[1] === `repos/${REPO}/pulls/2137`) {
        liveSettleClearState.prFetches++;
        if (liveSettleClearState.prFetches === 1) {
          return JSON.stringify(
            mkRestPr({
              number: 2137,
              login: WORKER_BOT_LOGIN,
              headRef: 'agent/issue-2124',
              headSha: SHA_W_1,
              auto_merge: { enabled_by: { login: WORKER_BOT_LOGIN } },
              mergeable: null,
              mergeable_state: 'unknown',
              mergeQueueEntry: undefined,
            }),
          );
        }
        liveSettleClearState.depArmed = false;
      }
      if (args[0] === 'api' && args[1] === `repos/${REPO}/issues/2124`) {
        return JSON.stringify({ number: 2124, state: 'open' });
      }
      return baseLiveSettleClearExec(args);
    },
  });
  assert.equal(liveSettleClearRes.decision.action, 'merge-now');
  assert.equal(liveSettleClearDisarms.length, 0, 'cached poll-0 busy snapshot MUST NOT disarm #2137 once cleared by poll 1');
  assert.equal(liveSettleClearState.openPrGqlCalls, 2, 'poll 0 initial read + live re-read after cached mq-busy');
  assert.equal(liveSettleClearMerges.length, 1);

  // (d3) Unstubbed runCheckAndMerge: poll-0 busy armed Dependabot #2094 (failed CodeQL) stays armed on poll 1 ->
  //      live re-read on cached mq-busy populates armedPrs -> reconcileStaleArmedPrs disarms #2094 (NOT #2137!) and #2137 enqueues!
  const liveSettleRecState = { depArmed: true, prFetches: 0 };
  const liveSettleRecDisarms = [];
  const liveSettleRecMerges = [];
  const liveSettleRecFixtures = {
    2094: {
      pr: mkRestPr({
        number: 2094,
        headSha: SHA_DEP_1,
        auto_merge: { enabled_by: { login: WORKER_BOT_LOGIN } },
        mergeQueueEntry: undefined,
      }),
      files: [{ filename: 'app/package.json' }],
      reviews: [{ id: 1, state: 'APPROVED', commit_id: SHA_DEP_1, user: { login: REVIEW_BOT_LOGIN } }],
      checkRuns: [
        ...mkGreenCheckRuns({ pendingCodeQl: true }),
        { id: 99, name: 'CodeQL', status: 'completed', conclusion: 'failure' },
      ],
      externalRunId: 9095,
    },
    2137: liveSettleClearFixtures[2137],
  };
  const baseLiveSettleRecExec = mkLiveMockGh({
    prFixtures: liveSettleRecFixtures,
    disarmCalls: liveSettleRecDisarms,
    mergeCalls: liveSettleRecMerges,
    mqResponse: () => ({
      data: {
        repository: {
          mergeQueue: { entries: { totalCount: 0, nodes: [] } },
          pullRequest: { mergeQueueEntry: null },
          pullRequests: emptyOpenPrsConn(
            liveSettleRecState.depArmed
              ? [
                  mkOpenGqlPr({
                    number: 2094,
                    headRefName: 'dependabot/npm_and_yarn/app/wrangler-4.173.1',
                    headRefOid: SHA_DEP_1,
                    author: { __typename: 'Bot', login: 'dependabot' },
                    autoMergeRequest: { enabledAt: '2026-12-16T03:00:00Z' },
                  }),
                ]
              : [],
          ),
        },
      },
    }),
  });
  const liveSettleRecRes = runCheckAndMerge({
    repo: REPO,
    prNum: 2137,
    headSha: SHA_W_1,
    sleepFn: () => {},
    pollDelaysMs: [10],
    execGh: (args) => {
      if (args[0] === 'api' && String(args[args.length - 1]).includes('/rules/branches/')) {
        return branchRulesJson;
      }
      if (args[0] === 'pr' && args[1] === 'merge' && args.includes('--disable-auto') && args[2] === '2094') {
        liveSettleRecState.depArmed = false;
      }
      if (args[0] === 'api' && args[1] === `repos/${REPO}/pulls/2137`) {
        liveSettleRecState.prFetches++;
        if (liveSettleRecState.prFetches === 1) {
          return JSON.stringify(
            mkRestPr({
              number: 2137,
              login: WORKER_BOT_LOGIN,
              headRef: 'agent/issue-2124',
              headSha: SHA_W_1,
              auto_merge: { enabled_by: { login: WORKER_BOT_LOGIN } },
              mergeable: null,
              mergeable_state: 'unknown',
              mergeQueueEntry: undefined,
            }),
          );
        }
      }
      if (args[0] === 'api' && args[1] === `repos/${REPO}/issues/2124`) {
        return JSON.stringify({ number: 2124, state: 'open' });
      }
      return baseLiveSettleRecExec(args);
    },
  });
  assert.equal(liveSettleRecRes.decision.action, 'merge-now');
  assert.deepEqual(
    liveSettleRecDisarms,
    [['pr', 'merge', '2094', '--repo', REPO, '--disable-auto']],
    'live re-read on cached mq-busy must populate armedPrs so reconcile disarms stale #2094 instead of disarming #2137',
  );
  assert.equal(liveSettleRecMerges.length, 1);

  // (e) enqueueMergeReadyPrs reuses start-of-sweep snapshot across reconcile, unready candidates, and mergeable settle polls,
  //     and performs ONLY 1 live fetchPrMergeQueueState verification right before execGh(mergeArgs)
  let sweepOpenPrGqlCalls = 0;
  let sweepPollCount = 0;
  const sweepMerges = [];
  const baseSweepExec = mkLiveMockGh({
    prFixtures: { 2137: starvFixtures[2137], 1001: starvFixtures[1001] },
    mergeCalls: sweepMerges,
    mqResponse: {
      data: {
        repository: {
          mergeQueue: { entries: { totalCount: 0, nodes: [] } },
          pullRequest: { mergeQueueEntry: null },
          pullRequests: emptyOpenPrsConn([]),
        },
      },
    },
  });
  const sweepRes = enqueueMergeReadyPrs({
    repo: REPO,
    openPrs: [
      mkOpenGqlPr({
        number: 1001,
        headRefName: 'agent/issue-1001',
        headRefOid: mkUniqueSha('aa', 1001),
        mergeable: 'MERGEABLE',
        mergeStateStatus: 'CLEAN',
      }),
      mkOpenGqlPr({
        number: 2137,
        headRefName: 'agent/issue-2124',
        headRefOid: SHA_W_1,
        mergeable: 'MERGEABLE',
        mergeStateStatus: 'CLEAN',
      }),
    ],
    mergeQueueCount: 0,
    mergeQueueHasDependabot: false,
    enforcedChecks: ENFORCED_MQ,
    sleepFn: () => {},
    mergeablePollDelaysMs: [10, 10],
    execGh: (args) => {
      if (args[0] === 'api' && args[1] === 'graphql') {
        const q = args.find((a) => String(a).startsWith('query=')) ?? '';
        if (q.includes('pullRequests(states:OPEN')) sweepOpenPrGqlCalls++;
      }
      if (args[0] === 'api' && args[1] === `repos/${REPO}/pulls/2137`) {
        sweepPollCount++;
        if (sweepPollCount === 1) {
          return JSON.stringify(
            mkRestPr({
              number: 2137,
              login: WORKER_BOT_LOGIN,
              headRef: 'agent/issue-2124',
              headSha: SHA_W_1,
              mergeable: null,
              mergeable_state: 'unknown',
              mergeQueueEntry: undefined,
            }),
          );
        }
      }
      if (args[0] === 'api' && args[1] === `repos/${REPO}/issues/1001`) {
        return JSON.stringify({ number: 1001, state: 'open' });
      }
      if (args[0] === 'api' && args[1] === `repos/${REPO}/issues/2124`) {
        return JSON.stringify({ number: 2124, state: 'open' });
      }
      return baseSweepExec(args);
    },
  });
  assert.equal(sweepRes.find((r) => r.number === 2137)?.status, 'enqueued');
  assert.equal(
    sweepOpenPrGqlCalls,
    1,
    'enqueueMergeReadyPrs must use 0 open-PR pagination queries during unready eval/mergeable polls and exactly 1 pre-enqueue live verification',
  );

  // (f) Mid-sweep Dependabot arrival caught by pre-enqueue live fetchPrMergeQueueState:
  //     Start-of-sweep snapshot is empty, then Dependabot #2094 enters MQ before #2137 enqueues ->
  //     pre-enqueue live check detects #2094, defers #2137 as mq-busy-skipped (0 merge calls), AND short-circuits #2138!
  const midRaceMerges = [];
  let midRaceOpenPrGqlCalls = 0;
  const midRaceFixtures = {
    2137: starvFixtures[2137],
    2138: {
      ...starvFixtures[2137],
      pr: mkRestPr({
        number: 2138,
        login: WORKER_BOT_LOGIN,
        headRef: 'agent/issue-2125',
        headSha: SHA_W_2,
        mergeQueueEntry: undefined,
      }),
      reviews: [{ id: 2, state: 'APPROVED', commit_id: SHA_W_2, user: { login: REVIEW_BOT_LOGIN } }],
    },
  };
  const baseMidRaceExec = mkLiveMockGh({
    prFixtures: midRaceFixtures,
    mergeCalls: midRaceMerges,
    mqResponse: {
      data: {
        repository: {
          mergeQueue: { entries: { totalCount: 1, nodes: [mkMqPrNode({ number: 2094 })] } },
          pullRequest: { mergeQueueEntry: null },
          pullRequests: emptyOpenPrsConn([]),
        },
      },
    },
  });
  const midRaceRes = enqueueMergeReadyPrs({
    repo: REPO,
    openPrs: [
      mkOpenGqlPr({ number: 2137, headRefName: 'agent/issue-2124', headRefOid: SHA_W_1, mergeable: 'MERGEABLE', mergeStateStatus: 'CLEAN' }),
      mkOpenGqlPr({ number: 2138, headRefName: 'agent/issue-2125', headRefOid: SHA_W_2, mergeable: 'MERGEABLE', mergeStateStatus: 'CLEAN' }),
    ],
    mergeQueueCount: 0,
    mergeQueueHasDependabot: false,
    enforcedChecks: ENFORCED_MQ,
    execGh: (args) => {
      if (args[0] === 'api' && args[1] === 'graphql') {
        const q = args.find((a) => String(a).startsWith('query=')) ?? '';
        if (q.includes('pullRequests(states:OPEN')) midRaceOpenPrGqlCalls++;
      }
      if (args[0] === 'api' && args[1] === `repos/${REPO}/issues/2124`) {
        return JSON.stringify({ number: 2124, state: 'open' });
      }
      if (args[0] === 'api' && args[1] === `repos/${REPO}/issues/2125`) {
        return JSON.stringify({ number: 2125, state: 'open' });
      }
      return baseMidRaceExec(args);
    },
  });
  assert.deepEqual(
    midRaceRes.map((r) => ({ number: r.number, status: r.status })),
    [
      { number: 2137, status: 'mq-busy-skipped' },
      { number: 2138, status: 'mq-busy-skipped' },
    ],
  );
  assert.equal(midRaceMerges.length, 0);
  assert.equal(midRaceOpenPrGqlCalls, 1, 'second worker candidate short-circuits once pre-enqueue check detects Dependabot');

  // (g) Pre-enqueue live fetchPrMergeQueueState GraphQL failure fails closed as mq-busy-skipped with 0 merge calls
  const preEnqErrMerges = [];
  const basePreEnqErrExec = mkLiveMockGh({
    prFixtures: { 2137: starvFixtures[2137] },
    mergeCalls: preEnqErrMerges,
    mqResponse: { data: { repository: { pullRequest: { mergeQueueEntry: null } } } },
  });
  const preEnqErrRes = enqueueMergeReadyPrs({
    repo: REPO,
    openPrs: [
      mkOpenGqlPr({ number: 2137, headRefName: 'agent/issue-2124', headRefOid: SHA_W_1, mergeable: 'MERGEABLE', mergeStateStatus: 'CLEAN' }),
    ],
    mergeQueueCount: 0,
    mergeQueueHasDependabot: false,
    enforcedChecks: ENFORCED_MQ,
    execGh: (args) => {
      if (args[0] === 'api' && args[1] === 'graphql') {
        const q = args.find((a) => String(a).startsWith('query=')) ?? '';
        if (q.includes('pullRequests(states:OPEN')) throw new Error('HTTP 502 Bad Gateway');
      }
      if (args[0] === 'api' && args[1] === `repos/${REPO}/issues/2124`) {
        return JSON.stringify({ number: 2124, state: 'open' });
      }
      return basePreEnqErrExec(args);
    },
  });
  assert.equal(preEnqErrRes[0].status, 'mq-busy-skipped');
  assert.equal(preEnqErrMerges.length, 0);

  // 3. Non-enqueuing Auto-Merge Gate (pr-review) recheck (e.g. after source=dequeued) releases opposite-class PRs:
  //    Dequeued unarmed Dependabot PR #2094 fails CodeQL on recheck -> runCheckAndMerge releases waiting worker #2137!
  const depRecheckFixtures = {
    2094: {
      pr: mkRestPr({
        number: 2094,
        headSha: SHA_DEP_1,
        auto_merge: null,
        mergeQueueEntry: undefined,
      }),
      files: [{ filename: 'app/package.json' }],
      reviews: [{ id: 1, state: 'APPROVED', commit_id: SHA_DEP_1, user: { login: REVIEW_BOT_LOGIN } }],
      checkRuns: [
        ...mkGreenCheckRuns({ pendingCodeQl: true }),
        { id: 99, name: 'CodeQL', status: 'completed', conclusion: 'failure' },
      ],
      externalRunId: 9094,
    },
    2137: starvFixtures[2137],
  };
  const nonEnqMerges = [];
  const baseNonEnqExec = mkLiveMockGh({
    prFixtures: depRecheckFixtures,
    mergeCalls: nonEnqMerges,
    mqResponse: {
      data: {
        repository: {
          mergeQueue: { entries: { totalCount: 0, nodes: [] } },
          pullRequest: { mergeQueueEntry: null },
          pullRequests: emptyOpenPrsConn([
            mkOpenGqlPr({
              number: 2137,
              headRefName: 'agent/issue-2124',
              headRefOid: SHA_W_1,
              labels: { nodes: [] },
            }),
          ]),
        },
      },
    },
  });
  const nonEnqRes = runCheckAndMerge({
    repo: REPO,
    prNum: 2094,
    headSha: SHA_DEP_1,
    selfCheckName: 'Auto-Merge Gate (pr-review)',
    evaluate: (opts) => evaluateLivePrAutoMerge({ ...opts, enforcedChecks: ENFORCED_MQ }),
    execGh: (args) =>
      args[0] === 'api' && args[1] === `repos/${REPO}/issues/2124`
        ? JSON.stringify({ number: 2124, state: 'open' })
        : baseNonEnqExec(args),
  });
  assert.equal(nonEnqRes.decision.action, 'block');
  assert.deepEqual(nonEnqRes.releasedDeferredPrs?.released, [2137]);
  assert.deepEqual(nonEnqMerges, [
    ['pr', 'merge', '2137', '--repo', REPO, '--auto', '--merge', '--match-head-commit', SHA_W_1],
  ]);
});

test(
  'end-to-end zero-worker-event recovery: armed Dependabot PR CodeQL failure & bidirectional dequeues release deferred PRs',
  {
    skip: hasBridgeNodeModules
      ? false
      : 'pm-work/project-bridge/node_modules not installed (run npm ci --prefix pm-work/project-bridge)',
  },
  async () => {
  const { privateKey: bridgeTestKey } = crypto.generateKeyPairSync('rsa', {
    modulusLength: 2048,
    privateKeyEncoding: { type: 'pkcs1', format: 'pem' },
    publicKeyEncoding: { type: 'spki', format: 'pem' },
  });
  const webhookSecret = 'dependabot-disarm-test-secret';
  const env = {
    GITHUB_APP_ID: '999999',
    GITHUB_APP_INSTALLATION_ID: '888888',
    GITHUB_APP_PRIVATE_KEY: bridgeTestKey,
    GITHUB_WEBHOOK_SECRET: webhookSecret,
    KILL_SWITCH_KV: { get: async () => 'off' },
  };
  const signBody = (body) => `sha256=${crypto.createHmac('sha256', webhookSecret).update(body).digest('hex')}`;
  const sendBridgeWebhook = async (event, payload, { delivery = '', kv = undefined } = {}) => {
    const body = JSON.stringify(payload);
    const headers = { 'x-github-event': event, 'x-hub-signature-256': signBody(body) };
    if (delivery) headers['x-github-delivery'] = delivery;
    const reqEnv = kv ? { ...env, BRIDGE_STATE_KV: kv } : env;
    const res = await bridgeApp.request('/webhook', { method: 'POST', body, headers }, reqEnv);
    return { status: res.status, json: await res.json() };
  };
  const mkMockKv = () => {
    const store = new Map();
    return {
      store,
      get: async (k) => (store.has(k) ? store.get(k) : null),
      put: async (k, v) => {
        store.set(k, v);
      },
    };
  };

  // 1. Rule matching: all 6 failure conclusions on github-actions & github-advanced-security for dependabot/* heads
  const depBranch = 'dependabot/npm_and_yarn/app/wrangler-4.173.1';
  for (const appSlug of ['github-actions', 'github-advanced-security']) {
    for (const conclusion of ['failure', 'timed_out', 'action_required', 'startup_failure', 'cancelled', 'stale']) {
      const matched = matchRules('check_suite', {
        action: 'completed',
        repository: { full_name: REPO },
        check_suite: { app: { slug: appSlug }, conclusion, head_branch: depBranch, head_sha: SHA_DEP_1 },
      }).map((r) => r.name);
      assert.deepEqual(matched, ['dependabot-check-suite-failure-disarm'], `${appSlug}:${conclusion}`);
    }
  }
  assert.deepEqual(
    matchRules('check_suite', {
      action: 'completed',
      repository: { full_name: REPO },
      check_suite: { app: { slug: 'github-advanced-security' }, conclusion: 'failure', head_branch: 'main', head_sha: SHA_DEP_1 },
    }),
    [],
  );

  // 2. Full zero-worker-event scenario:
  //    - Start with Dependabot PR #2094 ARMED (auto_merge != null) with pending CodeQL
  //    - Worker PR #2137 & auto-merge harness PR #2156 previously ran their gates and exited 0 with wait/mq-busy
  //    - CodeQL FAILS on #2094 with ZERO events on #2137/#2156 and ZERO push:main sweep
  //    - oc-bridge routes failure -> posts dependabot:recheck -> dependabot-pr.mjs resolves ->
  //      runCheckAndMerge disarms #2094 AND immediately releases waiting #2137 & #2156 (leaving human/hold-merge untouched)
  const state = {
    depArmed: true,
    depCodeQlConclusion: 'failure',
    workerEnqueued: false,
    harnessEnqueued: false,
  };
  const sharedFixtures = {
    2094: {
      pr: mkRestPr({
        number: 2094,
        headRef: depBranch,
        headSha: SHA_DEP_1,
        auto_merge: { enabled_by: { login: WORKER_BOT_LOGIN } },
        mergeQueueEntry: undefined,
      }),
      files: [{ filename: 'app/package.json' }, { filename: 'app/package-lock.json' }],
      reviews: [{ id: 1, state: 'APPROVED', commit_id: SHA_DEP_1, user: { login: REVIEW_BOT_LOGIN } }],
      checkRuns: [
        ...mkGreenCheckRuns({ pendingCodeQl: true }),
        { id: 99, name: 'CodeQL', status: 'completed', conclusion: 'failure' },
      ],
      externalRunId: 9094,
    },
    2137: {
      pr: mkRestPr({
        number: 2137,
        login: WORKER_BOT_LOGIN,
        headRef: 'agent/issue-2124',
        headSha: SHA_W_1,
        auto_merge: null,
        mergeQueueEntry: undefined,
      }),
      files: [{ filename: 'app/src/main.ts' }],
      reviews: [{ id: 2, state: 'APPROVED', commit_id: SHA_W_1, user: { login: REVIEW_BOT_LOGIN } }],
      checkRuns: mkGreenCheckRuns(),
    },
    2156: {
      pr: mkRestPr({
        number: 2156,
        login: 'pycabbage',
        headRef: 'harness/fix-perf',
        headSha: SHA_H_1,
        labels: [{ name: AUTO_MERGE_LABEL }],
        auto_merge: null,
        mergeQueueEntry: undefined,
      }),
      files: [{ filename: 'tools/harness-v2/auto-merge-gate.mjs' }],
      reviews: [{ id: 3, state: 'APPROVED', commit_id: SHA_H_1, user: { login: REVIEW_BOT_LOGIN } }],
      checkRuns: mkGreenCheckRuns(),
    },
    2199: {
      pr: mkRestPr({
        number: 2199,
        login: 'pycabbage',
        headRef: 'harness/manual-no-label',
        headSha: '6'.repeat(40),
        labels: [],
        auto_merge: null,
        mergeQueueEntry: undefined,
      }),
      files: [{ filename: 'tools/harness-v2/auto-merge-gate.mjs' }],
      reviews: [{ id: 4, state: 'APPROVED', commit_id: '6'.repeat(40), user: { login: REVIEW_BOT_LOGIN } }],
      checkRuns: mkGreenCheckRuns(),
    },
  };
  const liveGqlSnapshot = () => ({
    data: {
      repository: {
        mergeQueue: { entries: { totalCount: 0, nodes: [] } },
        pullRequest: { mergeQueueEntry: null },
        pullRequests: emptyOpenPrsConn([
          mkOpenGqlPr({
            number: 2094,
            headRefName: depBranch,
            headRefOid: SHA_DEP_1,
            author: { __typename: 'Bot', login: 'dependabot' },
            autoMergeRequest: state.depArmed ? { enabledAt: '2026-12-16T02:00:00Z' } : null,
            labels: { nodes: [] },
          }),
          mkOpenGqlPr({
            number: 2137,
            headRefName: 'agent/issue-2124',
            headRefOid: SHA_W_1,
            author: { __typename: 'Bot', login: 'oc-worker-for-signature-studio' },
            autoMergeRequest: state.workerEnqueued ? { enabledAt: '2026-12-16T03:00:00Z' } : null,
            labels: { nodes: [] },
          }),
          mkOpenGqlPr({
            number: 2156,
            headRefName: 'harness/fix-perf',
            headRefOid: SHA_H_1,
            author: { __typename: 'User', login: 'pycabbage' },
            autoMergeRequest: state.harnessEnqueued ? { enabledAt: '2026-12-16T03:00:00Z' } : null,
            labels: { nodes: [{ name: AUTO_MERGE_LABEL }] },
          }),
          mkOpenGqlPr({
            number: 2199,
            headRefName: 'harness/manual-no-label',
            headRefOid: '6'.repeat(40),
            author: { __typename: 'User', login: 'pycabbage' },
            autoMergeRequest: null,
            labels: { nodes: [] },
          }),
        ]),
      },
    },
  });

  // Step 2a: Confirm worker #2137 evaluates to mq-busy (exit 0, 0 merges) while #2094 is armed with pending CodeQL
  const initialWorkerGate = evaluateLivePrAutoMerge({
    repo: REPO,
    prNum: 2137,
    headSha: SHA_W_1,
    enforcedChecks: ENFORCED_MQ,
    execGh: mkLiveMockGh({
      prFixtures: {
        ...sharedFixtures,
        2094: {
          ...sharedFixtures[2094],
          pr: structuredClone(sharedFixtures[2094].pr),
          checkRuns: mkGreenCheckRuns({ pendingCodeQl: true }),
        },
      },
      mqResponse: liveGqlSnapshot,
    }),
  });
  assert.equal(initialWorkerGate.decision.action, 'wait');
  assert.equal(initialWorkerGate.decision.waitKind, 'mq-busy');
  assert.equal(initialWorkerGate.mergeArgs, null);
  assert.equal(autoMergeExitCode(initialWorkerGate.decision), 0);
  assert.notEqual(sharedFixtures[2094].pr.auto_merge, null);

  // Step 2b: CodeQL fails on #2094 -> GitHub delivers check_suite failure webhook to oc-bridge (ZERO worker events!)
  const origFetch = globalThis.fetch;
  try {
    const bridgeCalls = [];
    const buildBridgePr = () => ({
      number: 2094,
      state: 'open',
      draft: false,
      changed_files: 2,
      auto_merge: state.depArmed ? { enabled_by: { login: WORKER_BOT_LOGIN } } : null,
      user: { login: BRIDGE_CONFIG.dependabotLogin },
      head: { ref: depBranch, sha: SHA_DEP_1, repo: { id: 1, full_name: REPO } },
      base: { ref: 'main', repo: { id: 1, full_name: REPO } },
    });
    globalThis.fetch = async (url, init) => {
      const u = String(url);
      const body = init?.body ? JSON.parse(String(init.body)) : undefined;
      bridgeCalls.push({ url: u, method: init?.method ?? 'GET', body });
      if (u.endsWith('/access_tokens')) return Response.json({ token: 'ghs_test' });
      if (u.endsWith('/pulls/2094')) return Response.json(buildBridgePr());
      if (u.includes(`/commits/${SHA_DEP_1}/pulls`)) return Response.json([buildBridgePr()]);
      if (u.includes(`/commits/${SHA_DEP_1}/check-runs`)) {
        return Response.json({
          check_runs: [
            { id: 1, name: CHECK_TIER0, status: 'completed', conclusion: 'success', app: { slug: 'github-actions' } },
            { id: 2, name: 'CodeQL', status: 'completed', conclusion: state.depCodeQlConclusion, app: { slug: 'github-advanced-security' } },
          ],
        });
      }
      if (u.includes('/pulls/2094/files')) return Response.json(sharedFixtures[2094].files);
      if (u.includes('/issues/2094/comments?')) return Response.json([]);
      return Response.json({ id: 101 });
    };

    const failWebhookPayload = {
      action: 'completed',
      repository: { full_name: REPO },
      check_suite: {
        id: 7001,
        app: { slug: 'github-advanced-security' },
        conclusion: 'failure',
        head_branch: depBranch,
        head_sha: SHA_DEP_1,
        pull_requests: [{ number: 2094, head: { ref: depBranch, sha: SHA_DEP_1, repo: { id: 1 } }, base: { ref: 'main', repo: { id: 1 } } }],
      },
    };
    const hookRes = await sendBridgeWebhook('check_suite', failWebhookPayload);
    assert.equal(hookRes.status, 200);
    assert.equal(hookRes.json.results[0].rule, 'dependabot-check-suite-failure-disarm');
    assert.deepEqual(hookRes.json.results[0].actions[0].triggered, [2094]);
    const postedComment = bridgeCalls.find((c) => c.method === 'POST' && c.url.endsWith('/issues/2094/comments'));
    assert.equal(postedComment?.body?.body, `<!-- project-bridge:dependabot:recheck ${SHA_DEP_1} -->`);

    // Step 2c: Feed exact posted comment through dependabot-pr.mjs resolver (--pr-review) -> Auto-Merge Gate (pr-review)
    const trigger = extractPrReviewEventTrigger('issue_comment', {
      action: 'created',
      issue: { number: 2094, pull_request: { url: `https://api.github.com/repos/${REPO}/pulls/2094` } },
      comment: { user: { type: 'Bot', login: BRIDGE_BOT_LOGIN }, body: postedComment.body.body },
    });
    assert.equal(trigger.ok, true);
    assert.equal(trigger.mode, 'recheck');
    assert.equal(trigger.prNumber, 2094);
    assert.equal(trigger.expectedSha, SHA_DEP_1);
    const resolved = validateDependabotPrPayload({
      pr: sharedFixtures[2094].pr,
      files: sharedFixtures[2094].files,
      repo: REPO,
      expectedSha: trigger.expectedSha,
      mode: trigger.mode,
    });
    assert.equal(resolved.ok, true);
    assert.equal(resolved.mode, 'recheck');

    // Step 2d: Auto-Merge Gate runs on #2094 -> disarms #2094 AND immediately releases waiting worker #2137 & harness #2156!
    const disarms = [];
    const releasedMerges = [];
    const baseExec = mkLiveMockGh({
      prFixtures: sharedFixtures,
      disarmCalls: disarms,
      mergeCalls: releasedMerges,
      mqResponse: liveGqlSnapshot,
    });
    const statefulExec = (args) => {
      if (args[0] === 'api' && args[1] === `repos/${REPO}/issues/2124`) {
        return JSON.stringify({ number: 2124, state: 'open' });
      }
      const out = baseExec(args);
      if (args[0] === 'pr' && args[1] === 'merge' && args.includes('--disable-auto') && args[2] === '2094') {
        state.depArmed = false;
      }
      if (args[0] === 'pr' && args[1] === 'merge' && args.includes('--auto')) {
        if (args[2] === '2137') state.workerEnqueued = true;
        if (args[2] === '2156') state.harnessEnqueued = true;
      }
      return out;
    };
    const depGateRes = runCheckAndMerge({
      repo: REPO,
      prNum: resolved.prNumber,
      headSha: resolved.headSha,
      evaluate: (opts) => evaluateLivePrAutoMerge({ ...opts, enforcedChecks: ENFORCED_MQ }),
      execGh: statefulExec,
    });
    assert.equal(depGateRes.decision.action, 'block');
    assert.equal(autoMergeExitCode(depGateRes.decision), 0);
    assert.equal(depGateRes.autoMergeDisarm?.disarmed, true);
    assert.deepEqual(disarms, [['pr', 'merge', '2094', '--repo', REPO, '--disable-auto']]);
    assert.equal(state.depArmed, false);
    assert.deepEqual(depGateRes.releasedDeferredPrs?.released, [2137, 2156]);
    assert.deepEqual(releasedMerges, [
      ['pr', 'merge', '2137', '--repo', REPO, '--auto', '--merge', '--match-head-commit', SHA_W_1],
      ['pr', 'merge', '2156', '--repo', REPO, '--auto', '--merge', '--match-head-commit', SHA_H_1],
    ]);

    // Step 2e: Subsequent failure webhook on now-disarmed #2094 is an immediate no-op (zero loops, zero /check-runs calls)
    bridgeCalls.length = 0;
    const secondHookRes = await sendBridgeWebhook('check_suite', failWebhookPayload);
    assert.equal(secondHookRes.status, 200);
    assert.equal(secondHookRes.json.results[0].actions[0].skipped, true);
    assert.equal(secondHookRes.json.results[0].actions[0].reason, 'auto-merge-not-armed');
    assert.equal(bridgeCalls.some((c) => c.method === 'POST' && c.url.includes('/comments')), false);
    assert.equal(bridgeCalls.some((c) => c.url.includes('/check-runs')), false);

    // 3. Guard matrix for oc-bridge dependabot-check-suite-failure-disarm
    const mkGuardFetch = (
      calls,
      {
        armed = true,
        checkRuns = [
          { id: 1, name: CHECK_TIER0, status: 'completed', conclusion: 'success' },
          { id: 2, name: 'CodeQL', status: 'completed', conclusion: 'failure' },
        ],
        checkRunsTotalCount = undefined,
        files = [{ filename: 'app/package.json' }],
        comments = [],
      } = {},
    ) => async (url, init) => {
      const u = String(url);
      const body = init?.body ? JSON.parse(String(init.body)) : undefined;
      calls.push({ url: u, method: init?.method ?? 'GET', body });
      if (u.endsWith('/access_tokens')) return Response.json({ token: 'ghs_test' });
      const pr = {
        number: 2094,
        state: 'open',
        draft: false,
        changed_files: files.length,
        auto_merge: armed ? { enabled_by: { login: WORKER_BOT_LOGIN } } : null,
        user: { login: BRIDGE_CONFIG.dependabotLogin },
        head: { ref: depBranch, sha: SHA_DEP_1, repo: { id: 1, full_name: REPO } },
        base: { ref: 'main', repo: { id: 1, full_name: REPO } },
      };
      if (u.endsWith('/pulls/2094')) return Response.json(pr);
      if (u.includes(`/commits/${SHA_DEP_1}/pulls`)) return Response.json([pr]);
      if (u.includes(`/commits/${SHA_DEP_1}/check-runs`)) {
        return Response.json({
          ...(checkRunsTotalCount !== undefined ? { total_count: checkRunsTotalCount } : {}),
          check_runs: checkRuns,
        });
      }
      if (u.includes('/pulls/2094/files')) return Response.json(files);
      if (u.includes('/issues/2094/comments?')) return Response.json(comments);
      return Response.json({ id: 202 });
    };
    const recentRecheckCmt = {
      user: { type: 'Bot', login: BRIDGE_BOT_LOGIN },
      body: `<!-- project-bridge:dependabot:recheck ${SHA_DEP_1} -->`,
      created_at: new Date(Date.now() - 30_000).toISOString(),
    };
    for (const [label, cfg, expectPosted, expectReason] of [
      ['unarmed-skipped', { armed: false }, false, 'auto-merge-not-armed'],
      [
        'stale-failure-when-checks-ready-skipped',
        {
          checkRuns: [
            { id: 1, name: CHECK_TIER0, status: 'completed', conclusion: 'success' },
            { id: 2, name: 'CodeQL', status: 'completed', conclusion: 'success' },
          ],
        },
        false,
        'checks-ready',
      ],
      ['disallowed-github-workflow-skipped', { files: [{ filename: '.github/workflows/app-ci.yml' }] }, false, 'dependabot-disallowed-files'],
      ['within-120s-cooldown-skipped', { comments: [recentRecheckCmt] }, false, 'dependabot-recheck-cooldown'],
      ['truncated-check-runs-fail-closed', { checkRunsTotalCount: 2000, checkRuns: Array.from({ length: 100 }, (_, i) => ({ id: i + 1, name: `c-${i}`, status: 'completed', conclusion: 'failure' })) }, false, 'unverified-check-runs'],
      [
        'pending-sibling-check-still-disarms',
        {
          checkRuns: [
            { id: 1, name: CHECK_TIER0, status: 'completed', conclusion: 'success' },
            { id: 2, name: 'Analyze (javascript-typescript)', status: 'completed', conclusion: 'failure' },
            { id: 3, name: 'CodeQL', status: 'in_progress', conclusion: null },
          ],
        },
        true,
        null,
      ],
      [
        'unapproved-failed-llm-review-still-disarms',
        {
          checkRuns: [
            { id: 1, name: CHECK_TIER0, status: 'completed', conclusion: 'success' },
            { id: 2, name: CHECK_LLM_REVIEW, status: 'completed', conclusion: 'failure' },
          ],
        },
        true,
        null,
      ],
    ]) {
      const calls = [];
      globalThis.fetch = mkGuardFetch(calls, cfg);
      const r = await sendBridgeWebhook('check_suite', {
        ...failWebhookPayload,
        check_suite: { ...failWebhookPayload.check_suite, app: { slug: 'github-actions' }, conclusion: 'timed_out' },
      });
      const posted = calls.find((c) => c.method === 'POST' && c.url.endsWith('/issues/2094/comments'));
      assert.equal(Boolean(posted), expectPosted, label);
      if (!expectPosted) {
        assert.equal(r.json.results[0].actions[0].reason, expectReason, label);
      }
    }
  } finally {
    globalThis.fetch = origFetch;
  }

  // 4. releaseDeferredPrsAfterDisarm fail-closed guards & symmetric worker-disarm 1-at-a-time Dependabot release
  const blockedMerges = [];
  const stillBlocked = releaseDeferredPrsAfterDisarm({
    repo: REPO,
    disarmedPrNum: 2094,
    disarmedIsDependabot: true,
    enforcedChecks: ENFORCED_MQ,
    execGh: mkLiveMockGh({
      prFixtures: sharedFixtures,
      mergeCalls: blockedMerges,
      mqResponse: {
        data: {
          repository: {
            mergeQueue: {
              entries: {
                totalCount: 1,
                nodes: [mkMqPrNode({ number: 2095, headRefName: 'dependabot/npm_and_yarn/app/other', author: { __typename: 'Bot', login: 'dependabot' } })],
              },
            },
            pullRequest: { mergeQueueEntry: null },
            pullRequests: emptyOpenPrsConn([
              mkOpenGqlPr({ number: 2137, headRefName: 'agent/issue-2124', headRefOid: SHA_W_1, labels: { nodes: [] } }),
            ]),
          },
        },
      },
    }),
  });
  assert.equal(stillBlocked.skippedReason, 'dependabot-still-blocking');
  assert.equal(blockedMerges.length, 0);

  const truncRelease = releaseDeferredPrsAfterDisarm({
    repo: REPO,
    disarmedPrNum: 2094,
    disarmedIsDependabot: true,
    enforcedChecks: ENFORCED_MQ,
    execGh: mkLiveMockGh({
      prFixtures: sharedFixtures,
      mqResponse: {
        data: {
          repository: {
            mergeQueue: { entries: { totalCount: 51, nodes: [] } },
            pullRequest: { mergeQueueEntry: null },
            pullRequests: emptyOpenPrsConn(),
          },
        },
      },
    }),
  });
  assert.equal(truncRelease.skippedReason, 'mq-truncated');

  // Symmetric: when an armed worker PR #2137 self-disarms and MQ is empty, at most 1 waiting Dependabot PR is released
  const depReleaseMerges = [];
  const depFixtures = {
    2094: {
      pr: mkRestPr({ number: 2094, headSha: SHA_DEP_1, auto_merge: null, mergeQueueEntry: undefined }),
      files: [{ filename: 'app/package.json' }],
      reviews: [{ id: 1, state: 'APPROVED', commit_id: SHA_DEP_1, user: { login: REVIEW_BOT_LOGIN } }],
      checkRuns: mkGreenCheckRuns(),
      externalRunId: 9194,
    },
    2095: {
      pr: mkRestPr({ number: 2095, headSha: SHA_DEP_2, auto_merge: null, mergeQueueEntry: undefined }),
      files: [{ filename: 'app/package.json' }],
      reviews: [{ id: 2, state: 'APPROVED', commit_id: SHA_DEP_2, user: { login: REVIEW_BOT_LOGIN } }],
      checkRuns: mkGreenCheckRuns(),
      externalRunId: 9195,
    },
  };
  const symRelease = releaseDeferredPrsAfterDisarm({
    repo: REPO,
    disarmedPrNum: 2137,
    disarmedIsDependabot: false,
    enforcedChecks: ENFORCED_MQ,
    execGh: mkLiveMockGh({
      prFixtures: depFixtures,
      mergeCalls: depReleaseMerges,
      mqResponse: {
        data: {
          repository: {
            mergeQueue: { entries: { totalCount: 0, nodes: [] } },
            pullRequest: { mergeQueueEntry: null },
            pullRequests: emptyOpenPrsConn([
              mkOpenGqlPr({ number: 2095, headRefName: 'dependabot/npm_and_yarn/app/pkg-2095', headRefOid: SHA_DEP_2, author: { __typename: 'Bot', login: 'dependabot' }, labels: { nodes: [] } }),
              mkOpenGqlPr({ number: 2094, headRefName: 'dependabot/npm_and_yarn/app/pkg-2094', headRefOid: SHA_DEP_1, author: { __typename: 'Bot', login: 'dependabot' }, labels: { nodes: [] } }),
            ]),
          },
        },
      },
    }),
  });
  assert.deepEqual(symRelease.released, [2094]);
  assert.deepEqual(depReleaseMerges, [
    ['pr', 'merge', '2094', '--repo', REPO, '--auto', '--merge', '--match-head-commit', SHA_DEP_1],
  ]);

  const occupiedMerges = [];
  const stillOccupied = releaseDeferredPrsAfterDisarm({
    repo: REPO,
    disarmedPrNum: 2137,
    disarmedIsDependabot: false,
    enforcedChecks: ENFORCED_MQ,
    execGh: mkLiveMockGh({
      prFixtures: depFixtures,
      mergeCalls: occupiedMerges,
      mqResponse: {
        data: {
          repository: {
            mergeQueue: { entries: { totalCount: 1, nodes: [mkWorkerMqNode(2138)] } },
            pullRequest: { mergeQueueEntry: null },
            pullRequests: emptyOpenPrsConn([
              mkOpenGqlPr({ number: 2094, headRefName: 'dependabot/npm_and_yarn/app/pkg-2094', headRefOid: SHA_DEP_1, author: { __typename: 'Bot', login: 'dependabot' }, labels: { nodes: [] } }),
            ]),
          },
        },
      },
    }),
  });
  assert.equal(stillOccupied.skippedReason, 'mq-still-occupied');
  assert.equal(occupiedMerges.length, 0);

  // 5. Dependabot dequeue release: queued Dependabot PR #2094 defers worker #2137 as mq-busy, then #2094 is dequeued
  //    without merging -> oc-bridge dependabot-pr-dequeued posts auto-merge:recheck for #2137 (deduping duplicate
  //    webhook deliveries via KV keyed on PR + delivery while never dropping distinct D2 dequeues even within 3s,
  //    and failing closed if another Dependabot PR remains queued/armed) -> dependabot-pr.mjs resolves -> #2137 enqueues!
  const deqState = { depInMq: true };
  const deqWorkerInitial = evaluateLivePrAutoMerge({
    repo: REPO,
    prNum: 2137,
    headSha: SHA_W_1,
    enforcedChecks: ENFORCED_MQ,
    execGh: mkLiveMockGh({
      prFixtures: sharedFixtures,
      mqResponse: () => ({
        data: {
          repository: {
            mergeQueue: {
              entries: deqState.depInMq
                ? { totalCount: 1, nodes: [mkMqPrNode({ number: 2094, headRefName: depBranch })] }
                : { totalCount: 0, nodes: [] },
            },
            pullRequest: { mergeQueueEntry: null },
            pullRequests: emptyOpenPrsConn([
              mkOpenGqlPr({ number: 2137, headRefName: 'agent/issue-2124', headRefOid: SHA_W_1, labels: { nodes: [] } }),
            ]),
          },
        },
      }),
    }),
  });
  assert.equal(deqWorkerInitial.decision.action, 'wait');
  assert.equal(deqWorkerInitial.decision.waitKind, 'mq-busy');
  assert.equal(autoMergeExitCode(deqWorkerInitial.decision), 0);

  deqState.depInMq = false;
  const origFetchDeq = globalThis.fetch;
  try {
    const mkDeqBridgeFetch = (
      calls,
      {
        mqEntries = { totalCount: 0, nodes: [] },
        extraOpenPrs = [],
        issue2124Comments = [],
        liveDepPrOverrides = { mergeable: false, mergeable_state: 'dirty' },
      } = {},
    ) => async (url, init) => {
      const u = String(url);
      const body = init?.body ? JSON.parse(String(init.body)) : undefined;
      calls.push({ url: u, method: init?.method ?? 'GET', body });
      if (u.endsWith('/access_tokens')) return Response.json({ token: 'ghs_test' });
      if (u.endsWith('/pulls/2094')) {
        return Response.json({
          number: 2094,
          state: 'open',
          merged: false,
          draft: false,
          auto_merge: null,
          changed_files: 2,
          user: { login: BRIDGE_CONFIG.dependabotLogin },
          head: { ref: depBranch, sha: SHA_DEP_1, repo: { full_name: REPO } },
          base: { ref: 'main', repo: { full_name: REPO } },
          ...liveDepPrOverrides,
        });
      }
      if (u.endsWith('/graphql')) {
        return Response.json({
          data: {
            repository: {
              mergeQueue: { entries: mqEntries },
              pullRequests: emptyOpenPrsConn([
                mkOpenGqlPr({
                  number: 2137,
                  headRefName: 'agent/issue-2124',
                  headRefOid: SHA_W_1,
                  mergeQueueEntry: null,
                  autoMergeRequest: null,
                }),
                ...extraOpenPrs,
              ]),
            },
          },
        });
      }
      if (u.includes('/pulls/2137/reviews')) {
        return Response.json([
          {
            user: { type: 'Bot', login: REVIEW_BOT_LOGIN },
            state: 'APPROVED',
            commit_id: SHA_W_1,
            submitted_at: '2026-12-16T03:00:00Z',
          },
        ]);
      }
      if (u.includes(`/commits/${SHA_W_1}/check-runs`)) {
        return Response.json({
          check_runs: [
            { id: 1, name: CHECK_TIER0, status: 'completed', conclusion: 'success', app: { slug: 'github-actions' } },
            { id: 2, name: 'CodeQL', status: 'completed', conclusion: 'success', app: { slug: 'github-advanced-security' } },
          ],
        });
      }
      if (u.includes('/issues/2124/comments?')) return Response.json(issue2124Comments);
      return Response.json({ id: 303 });
    };

    const deqWebhookPayload = {
      action: 'dequeued',
      reason: 'MERGE_CONFLICT',
      repository: { full_name: REPO },
      pull_request: {
        number: 2094,
        state: 'open',
        merged: false,
        draft: false,
        user: { login: BRIDGE_CONFIG.dependabotLogin },
        head: { ref: depBranch, sha: SHA_DEP_1, repo: { full_name: REPO } },
        base: { ref: 'main', repo: { full_name: REPO } },
      },
    };
    const deqCalls = [];
    globalThis.fetch = mkDeqBridgeFetch(deqCalls);
    const deqHookRes = await sendBridgeWebhook('pull_request', deqWebhookPayload);
    assert.equal(deqHookRes.status, 200);
    assert.equal(deqHookRes.json.results[0].rule, 'dependabot-pr-dequeued');
    assert.equal(deqHookRes.json.results[0].actions[0].reason, 'dependabot-conflicting-await-rebase');
    assert.deepEqual(deqHookRes.json.results[0].actions[0].releasedWorkers, [2137]);
    const workerRecheckPost = deqCalls.find((c) => c.method === 'POST' && c.url.endsWith('/issues/2124/comments'));
    assert.equal(workerRecheckPost?.body?.body, `<!-- project-bridge:auto-merge:recheck pr=#2137 sha=${SHA_W_1} -->`);

    // Feed posted auto-merge:recheck comment through dependabot-pr.mjs -> runCheckAndMerge -> #2137 enqueues!
    const workerTrigger = extractPrReviewEventTrigger('issue_comment', {
      action: 'created',
      issue: { number: 2124 },
      comment: { user: { type: 'Bot', login: BRIDGE_BOT_LOGIN }, body: workerRecheckPost.body.body },
    });
    assert.equal(workerTrigger.ok, true);
    assert.equal(workerTrigger.mode, 'recheck');
    assert.equal(workerTrigger.prNumber, 2137);
    const workerResolved = validatePrReviewCommentPayload({
      pr: sharedFixtures[2137].pr,
      repo: REPO,
      expectedSha: workerTrigger.expectedSha,
      expectedIssueNumber: workerTrigger.issueNumber,
      expectedPrNumber: workerTrigger.prNumber,
      mode: workerTrigger.mode,
      kind: workerTrigger.kind,
    });
    assert.equal(workerResolved.ok, true);
    const deqReleasedMerges = [];
    const baseDeqExec = mkLiveMockGh({
      prFixtures: sharedFixtures,
      mergeCalls: deqReleasedMerges,
      mqResponse: {
        data: {
          repository: {
            mergeQueue: { entries: { totalCount: 0, nodes: [] } },
            pullRequest: { mergeQueueEntry: null },
            pullRequests: emptyOpenPrsConn([
              mkOpenGqlPr({ number: 2137, headRefName: 'agent/issue-2124', headRefOid: SHA_W_1, labels: { nodes: [] } }),
            ]),
          },
        },
      },
    });
    const workerAfterDeqRes = runCheckAndMerge({
      repo: REPO,
      prNum: workerResolved.prNumber,
      headSha: workerResolved.headSha,
      evaluate: (opts) => evaluateLivePrAutoMerge({ ...opts, enforcedChecks: ENFORCED_MQ }),
      execGh: (args) =>
        args[0] === 'api' && args[1] === `repos/${REPO}/issues/2124`
          ? JSON.stringify({ number: 2124, state: 'open' })
          : baseDeqExec(args),
    });
    assert.equal(workerAfterDeqRes.decision.action, 'merge-now');
    assert.deepEqual(deqReleasedMerges, [
      ['pr', 'merge', '2137', '--repo', REPO, '--auto', '--merge', '--match-head-commit', SHA_W_1],
    ]);

    // Delivery-keyed KV dedupe: duplicate redelivery of D1 (#2094, same x-github-delivery) is suppressed with 0 GraphQL/comment calls,
    // while a distinct Dependabot PR D2 (#2095) dequeuing just 3 seconds later (even with a 3s-old auto-merge:recheck on #2124!)
    // AND a new dequeue delivery of D1 (#2094) BOTH immediately release W (#2137)!
    const deqKv = mkMockKv();
    const firstD1Calls = [];
    globalThis.fetch = mkDeqBridgeFetch(firstD1Calls);
    const firstD1Res = await sendBridgeWebhook('pull_request', deqWebhookPayload, {
      delivery: 'del-d1-001',
      kv: deqKv,
    });
    assert.deepEqual(firstD1Res.json.results[0].actions[0].releasedWorkers, [2137]);

    const dupD1Calls = [];
    globalThis.fetch = mkDeqBridgeFetch(dupD1Calls);
    const dupD1Res = await sendBridgeWebhook('pull_request', deqWebhookPayload, {
      delivery: 'del-d1-001',
      kv: deqKv,
    });
    assert.equal(dupD1Res.json.results[0].actions[0].releasedWorkers, undefined);
    assert.equal(dupD1Calls.some((c) => c.url.endsWith('/graphql')), false);
    assert.equal(dupD1Calls.some((c) => c.method === 'POST' && c.url.includes('/comments')), false);

    // D1 (#2094) -> W (#2137) recheck at t0 -> D2 (#2095) dequeues at t0+3s (within 10s AND within 120s, same KV!):
    // keyed on dequeued PR + delivery, so W MUST be released immediately!
    const d2Calls = [];
    const baseD2Fetch = mkDeqBridgeFetch(d2Calls, {
      issue2124Comments: [
        {
          user: { type: 'Bot', login: BRIDGE_BOT_LOGIN },
          body: `<!-- project-bridge:auto-merge:recheck pr=#2137 sha=${SHA_W_1} -->`,
          created_at: new Date(Date.now() - 3_000).toISOString(),
        },
      ],
    });
    globalThis.fetch = async (url, init) => {
      const u = String(url);
      if (u.endsWith('/pulls/2095')) {
        return Response.json({
          number: 2095,
          state: 'open',
          merged: false,
          draft: false,
          mergeable: false,
          mergeable_state: 'dirty',
          auto_merge: null,
          changed_files: 2,
          user: { login: BRIDGE_CONFIG.dependabotLogin },
          head: { ref: 'dependabot/npm_and_yarn/app/pkg-2095', sha: SHA_DEP_2, repo: { full_name: REPO } },
          base: { ref: 'main', repo: { full_name: REPO } },
        });
      }
      return baseD2Fetch(url, init);
    };
    const d2DeqPayload = {
      ...deqWebhookPayload,
      pull_request: {
        ...deqWebhookPayload.pull_request,
        number: 2095,
        head: { ref: 'dependabot/npm_and_yarn/app/pkg-2095', sha: SHA_DEP_2, repo: { full_name: REPO } },
      },
    };
    const d2DeqRes = await sendBridgeWebhook('pull_request', d2DeqPayload, {
      delivery: 'del-d2-001',
      kv: deqKv,
    });
    assert.deepEqual(d2DeqRes.json.results[0].actions[0].releasedWorkers, [2137]);
    assert.equal(
      d2Calls.find((c) => c.method === 'POST' && c.url.endsWith('/issues/2124/comments'))?.body?.body,
      `<!-- project-bridge:auto-merge:recheck pr=#2137 sha=${SHA_W_1} -->`,
    );

    // A genuinely new second dequeue of D1 (#2094, new delivery UUID) ALSO releases W (#2137) immediately
    const secondD1Calls = [];
    globalThis.fetch = mkDeqBridgeFetch(secondD1Calls);
    const secondD1Res = await sendBridgeWebhook('pull_request', deqWebhookPayload, {
      delivery: 'del-d1-002',
      kv: deqKv,
    });
    assert.deepEqual(secondD1Res.json.results[0].actions[0].releasedWorkers, [2137]);

    // Fail closed when another Dependabot PR remains queued in MQ or armed
    const otherDepQueuedCalls = [];
    globalThis.fetch = mkDeqBridgeFetch(otherDepQueuedCalls, {
      mqEntries: {
        totalCount: 1,
        nodes: [mkMqPrNode({ number: 2095, headRefName: 'dependabot/npm_and_yarn/app/pkg-2095' })],
      },
    });
    const otherDepQueuedRes = await sendBridgeWebhook('pull_request', deqWebhookPayload);
    assert.equal(otherDepQueuedRes.json.results[0].actions[0].releasedWorkers, undefined);
    assert.equal(otherDepQueuedCalls.some((c) => c.method === 'POST' && c.url.includes('/comments')), false);

    const otherDepArmedCalls = [];
    globalThis.fetch = mkDeqBridgeFetch(otherDepArmedCalls, {
      extraOpenPrs: [
        mkOpenGqlPr({
          number: 2095,
          headRefName: 'dependabot/npm_and_yarn/app/pkg-2095',
          headRefOid: SHA_DEP_2,
          author: { __typename: 'Bot', login: 'dependabot' },
          autoMergeRequest: { enabledAt: '2026-12-16T03:00:00Z' },
        }),
      ],
    });
    const otherDepArmedRes = await sendBridgeWebhook('pull_request', deqWebhookPayload);
    assert.equal(otherDepArmedRes.json.results[0].actions[0].releasedWorkers, undefined);
    assert.equal(otherDepArmedCalls.some((c) => c.method === 'POST' && c.url.includes('/comments')), false);

    // 10 lower-numbered unapproved agent PRs (#1001..#1010) ahead of approved, green, deferred PR #2137:
    // capping posted triggers (not inspections) + SubrequestCounter budget ensures #2137 is still released!
    const lowUnapprovedPrs = Array.from({ length: 10 }, (_, i) => {
      const n = 1001 + i;
      return mkOpenGqlPr({
        number: n,
        headRefName: `agent/issue-${n}`,
        headRefOid: mkUniqueSha('bb', n),
        mergeQueueEntry: null,
        autoMergeRequest: null,
      });
    });
    const manyUnapprovedCalls = [];
    const baseManyFetch = mkDeqBridgeFetch(manyUnapprovedCalls, { extraOpenPrs: lowUnapprovedPrs });
    globalThis.fetch = async (url, init) => {
      const u = String(url);
      if (/\/pulls\/10(?:0[1-9]|10)\/reviews/.test(u)) {
        manyUnapprovedCalls.push({ url: u, method: init?.method ?? 'GET' });
        return Response.json([]);
      }
      return baseManyFetch(url, init);
    };
    const manyUnapprovedRes = await sendBridgeWebhook('pull_request', deqWebhookPayload);
    assert.deepEqual(manyUnapprovedRes.json.results[0].actions[0].releasedWorkers, [2137]);
    assert.equal(
      manyUnapprovedCalls.find((c) => c.method === 'POST' && c.url.endsWith('/issues/2124/comments'))?.body?.body,
      `<!-- project-bridge:auto-merge:recheck pr=#2137 sha=${SHA_W_1} -->`,
    );
    assert.equal(
      manyUnapprovedCalls.some((c) => c.url.includes('/check-runs') && !c.url.includes(SHA_W_1)),
      false,
      'unapproved lower-numbered PRs should stop after /reviews with zero wasted /check-runs calls',
    );

    // Bounded replica-lag retry: match on MQ GraphQL query body; attempt 1 still lists ONLY #2094 in MQ -> retry once & release #2137
    const origSleep = bridgeRuntime.sleep;
    let sleepCount = 0;
    let mqGqlAttempt = 0;
    bridgeRuntime.sleep = async () => {
      sleepCount++;
    };
    try {
      const lagCalls = [];
      const baseLagFetch = mkDeqBridgeFetch(lagCalls);
      globalThis.fetch = async (url, init) => {
        const u = String(url);
        const reqBody = init?.body ? JSON.parse(String(init.body)) : undefined;
        if (u.endsWith('/graphql') && String(reqBody?.query ?? '').includes('mergeQueue(branch: "main")')) {
          mqGqlAttempt++;
          if (mqGqlAttempt === 1) {
            lagCalls.push({ url: u, method: init?.method ?? 'GET' });
            return Response.json({
              data: {
                repository: {
                  mergeQueue: { entries: { totalCount: 1, nodes: [mkMqPrNode({ number: 2094, headRefName: depBranch })] } },
                  pullRequests: emptyOpenPrsConn([
                    mkOpenGqlPr({ number: 2137, headRefName: 'agent/issue-2124', headRefOid: SHA_W_1 }),
                  ]),
                },
              },
            });
          }
        }
        return baseLagFetch(url, init);
      };
      const lagRes = await sendBridgeWebhook('pull_request', deqWebhookPayload);
      assert.equal(mqGqlAttempt, 2);
      assert.equal(sleepCount, 1);
      assert.deepEqual(lagRes.json.results[0].actions[0].releasedWorkers, [2137]);
    } finally {
      bridgeRuntime.sleep = origSleep;
    }

    // Kill-switch suppression: dependabot-check-suite-failure-disarm must be suppressed with 0 GitHub API calls when KILL_SWITCH_KV is on
    const ksEnv = { ...env, KILL_SWITCH_KV: { get: async () => 'on' } };
    const ksCalls = [];
    globalThis.fetch = async (url) => {
      ksCalls.push(String(url));
      return Response.json({});
    };
    const ksBody = JSON.stringify({
      action: 'completed',
      repository: { full_name: REPO },
      check_suite: {
        id: 7099,
        app: { slug: 'github-advanced-security' },
        conclusion: 'failure',
        head_branch: depBranch,
        head_sha: SHA_DEP_1,
        pull_requests: [{ number: 2094 }],
      },
    });
    const ksResRaw = await bridgeApp.request(
      '/webhook',
      {
        method: 'POST',
        body: ksBody,
        headers: { 'x-github-event': 'check_suite', 'x-hub-signature-256': signBody(ksBody) },
      },
      ksEnv,
    );
    const ksResJson = await ksResRaw.json();
    assert.equal(ksResRaw.status, 200);
    assert.equal(ksResJson.killSwitch, true);
    assert.equal(ksResJson.results[0].actions[0].reason, 'kill-switch');
    assert.equal(ksCalls.length, 0);

    // Repeat dequeue of same Dependabot PR #2094 within 120s (hitting dependabot-recheck-cooldown) still releases #2137
    const repeatDepDeqCalls = [];
    const baseRepeatDepFetch = mkDeqBridgeFetch(repeatDepDeqCalls, {
      liveDepPrOverrides: { mergeable: true, mergeable_state: 'clean' },
    });
    globalThis.fetch = async (url, init) => {
      const u = String(url);
      if (u.includes('/pulls/2094/files')) {
        return Response.json([{ filename: 'app/package.json' }, { filename: 'app/package-lock.json' }]);
      }
      if (u.includes('/pulls/2094/reviews')) {
        return Response.json([
          { user: { type: 'Bot', login: REVIEW_BOT_LOGIN }, state: 'APPROVED', commit_id: SHA_DEP_1, submitted_at: '2026-12-16T03:00:00Z' },
        ]);
      }
      if (u.includes(`/commits/${SHA_DEP_1}/check-runs`)) {
        return Response.json({
          check_runs: [
            { id: 1, name: CHECK_TIER0, status: 'completed', conclusion: 'success', app: { slug: 'github-actions' } },
            { id: 2, name: 'CodeQL', status: 'completed', conclusion: 'success', app: { slug: 'github-advanced-security' } },
          ],
        });
      }
      if (u.endsWith(`/commits/${SHA_DEP_1}/status`)) return Response.json({ state: 'success', total_count: 0 });
      if (u.includes('/issues/2094/comments?')) {
        return Response.json([
          {
            user: { type: 'Bot', login: BRIDGE_BOT_LOGIN },
            body: `<!-- project-bridge:dependabot:recheck ${SHA_DEP_1} source=dequeued -->`,
            created_at: new Date(Date.now() - 30_000).toISOString(),
          },
        ]);
      }
      return baseRepeatDepFetch(url, init);
    };
    const repeatDepDeqRes = await sendBridgeWebhook('pull_request', deqWebhookPayload);
    assert.equal(repeatDepDeqRes.json.results[0].actions[0].reason, 'dependabot-recheck-cooldown');
    assert.deepEqual(repeatDepDeqRes.json.results[0].actions[0].releasedWorkers, [2137]);
  } finally {
    globalThis.fetch = origFetchDeq;
  }

  // 6. Reconcile-disarm multi-PR release: two waiting worker PRs #2137 & #2138 behind one stale armed Dependabot PR #2094;
  //    #2138 runs -> disarms #2094, enqueues #2138, AND releases #2137 in the same pass!
  const recState = { depArmed: true, w2138Enqueued: false, w2137Enqueued: false };
  const recFixtures = {
    2094: {
      ...sharedFixtures[2094],
      pr: mkRestPr({
        number: 2094,
        headRef: depBranch,
        headSha: SHA_DEP_1,
        auto_merge: { enabled_by: { login: WORKER_BOT_LOGIN } },
        mergeQueueEntry: undefined,
      }),
    },
    2137: sharedFixtures[2137],
    2138: {
      pr: mkRestPr({
        number: 2138,
        login: WORKER_BOT_LOGIN,
        headRef: 'agent/issue-2125',
        headSha: SHA_W_2,
        auto_merge: null,
        mergeQueueEntry: undefined,
      }),
      files: [{ filename: 'app/src/other.ts' }],
      reviews: [{ id: 5, state: 'APPROVED', commit_id: SHA_W_2, user: { login: REVIEW_BOT_LOGIN } }],
      checkRuns: mkGreenCheckRuns(),
    },
  };
  const recDisarms = [];
  const recMerges = [];
  const recBaseExec = mkLiveMockGh({
    prFixtures: recFixtures,
    disarmCalls: recDisarms,
    mergeCalls: recMerges,
    mqResponse: () => ({
      data: {
        repository: {
          mergeQueue: { entries: { totalCount: 0, nodes: [] } },
          pullRequest: { mergeQueueEntry: null },
          pullRequests: emptyOpenPrsConn([
            mkOpenGqlPr({
              number: 2094,
              headRefName: depBranch,
              headRefOid: SHA_DEP_1,
              author: { __typename: 'Bot', login: 'dependabot' },
              autoMergeRequest: recState.depArmed ? { enabledAt: '2026-12-16T02:00:00Z' } : null,
              labels: { nodes: [] },
            }),
            mkOpenGqlPr({
              number: 2137,
              headRefName: 'agent/issue-2124',
              headRefOid: SHA_W_1,
              autoMergeRequest: recState.w2137Enqueued ? { enabledAt: '2026-12-16T03:00:00Z' } : null,
              labels: { nodes: [] },
            }),
            mkOpenGqlPr({
              number: 2138,
              headRefName: 'agent/issue-2125',
              headRefOid: SHA_W_2,
              autoMergeRequest: recState.w2138Enqueued ? { enabledAt: '2026-12-16T03:00:00Z' } : null,
              labels: { nodes: [] },
            }),
          ]),
        },
      },
    }),
  });
  const recExec = (args) => {
    if (args[0] === 'api' && (args[1] === `repos/${REPO}/issues/2124` || args[1] === `repos/${REPO}/issues/2125`)) {
      return JSON.stringify({ state: 'open' });
    }
    const out = recBaseExec(args);
    if (args[0] === 'pr' && args[1] === 'merge' && args.includes('--disable-auto') && args[2] === '2094') {
      recState.depArmed = false;
    }
    if (args[0] === 'pr' && args[1] === 'merge' && args.includes('--auto')) {
      if (args[2] === '2138') recState.w2138Enqueued = true;
      if (args[2] === '2137') recState.w2137Enqueued = true;
    }
    return out;
  };
  const recRunRes = runCheckAndMerge({
    repo: REPO,
    prNum: 2138,
    headSha: SHA_W_2,
    evaluate: (opts) => evaluateLivePrAutoMerge({ ...opts, enforcedChecks: ENFORCED_MQ }),
    execGh: recExec,
  });
  assert.equal(recRunRes.decision.action, 'merge-now');
  assert.deepEqual(recDisarms, [['pr', 'merge', '2094', '--repo', REPO, '--disable-auto']]);
  assert.deepEqual(recRunRes.releasedDeferredPrs?.released, [2137]);
  assert.deepEqual(recMerges, [
    ['pr', 'merge', '2138', '--repo', REPO, '--auto', '--merge', '--match-head-commit', SHA_W_2],
    ['pr', 'merge', '2137', '--repo', REPO, '--auto', '--merge', '--match-head-commit', SHA_W_1],
  ]);

  // 7. Non-blocking polish assertions:
  //    (a) shouldDisarmArmedPr disarms armed Dependabot PR on skip (hold-merge / disallowed files), never human-armed PRs
  const armedDepPr = mkRestPr({ number: 2094, headRef: depBranch, headSha: SHA_DEP_1, auto_merge: { enabled_by: {} }, mergeQueueEntry: null });
  const armedHumanPr = mkRestPr({ number: 2199, login: 'pycabbage', headRef: 'harness/manual', headSha: SHA_H_1, auto_merge: { enabled_by: {} }, mergeQueueEntry: null });
  assert.equal(shouldDisarmArmedPr({ action: 'skip', reason: 'held by hold-merge label' }, armedDepPr), true);
  assert.equal(shouldDisarmArmedPr({ action: 'skip', reason: 'dependabot PR modifies files outside dependency allowlist; requires human merge' }, armedDepPr), true);
  assert.equal(shouldDisarmArmedPr({ action: 'skip', reason: 'PR auto-merge is already enabled' }, armedDepPr), false);
  assert.equal(shouldDisarmArmedPr({ action: 'skip', reason: 'non-worker PR (pycabbage) without auto-merge label' }, armedHumanPr), false);

  //    (b) reconcileStaleArmedPrs prioritizes armed Dependabot PRs ahead of >10 armed workers so heavy worker traffic never starves Dependabot disarm
  const prioDisarms = [];
  const prioFixtures = {
    2094: {
      ...sharedFixtures[2094],
      pr: mkRestPr({ number: 2094, headRef: depBranch, headSha: SHA_DEP_1, auto_merge: { enabled_by: {} }, mergeQueueEntry: undefined }),
    },
  };
  const manyArmed = [];
  for (let i = 0; i < 12; i++) {
    const num = 3000 + i;
    const sha = mkUniqueSha('cc', num);
    manyArmed.push({ number: num, headRef: `agent/issue-${num}`, headSha: sha, isDependabot: false });
    prioFixtures[num] = {
      pr: mkRestPr({ number: num, login: WORKER_BOT_LOGIN, headRef: `agent/issue-${num}`, headSha: sha, auto_merge: { enabled_by: {} }, mergeQueueEntry: undefined }),
      files: [{ filename: 'app/src/main.ts' }],
      reviews: [{ id: num, state: 'APPROVED', commit_id: sha, user: { login: REVIEW_BOT_LOGIN } }],
      checkRuns: mkGreenCheckRuns({ pendingCodeQl: true }),
    };
  }
  manyArmed.push({ number: 2094, headRef: depBranch, headSha: SHA_DEP_1, isDependabot: true });
  const prioRes = reconcileStaleArmedPrs({
    repo: REPO,
    armedPrs: manyArmed,
    enforcedChecks: ENFORCED_MQ,
    execGh: mkLiveMockGh({
      prFixtures: prioFixtures,
      disarmCalls: prioDisarms,
      mqResponse: {
        data: {
          repository: {
            mergeQueue: { entries: { totalCount: 0, nodes: [] } },
            pullRequest: { mergeQueueEntry: null },
            pullRequests: emptyOpenPrsConn(),
          },
        },
      },
    }),
  });
  assert.equal(prioRes.disarmedNumbers.has(2094), true, 'Dependabot PR at index 12 must be prioritized ahead of 12 armed workers');
  assert.deepEqual(prioDisarms, [['pr', 'merge', '2094', '--repo', REPO, '--disable-auto']]);

  //    (c) shouldDisarmArmedPr fails closed on unverified mergeQueueEntry (undefined) under hasMergeQueue: true
  assert.equal(
    shouldDisarmArmedPr(
      { action: 'block' },
      mkRestPr({ number: 2094, headRef: depBranch, headSha: SHA_DEP_1, auto_merge: { enabled_by: {} }, mergeQueueEntry: undefined }),
      null,
      { hasMergeQueue: true },
    ),
    false,
  );
  assert.equal(
    shouldDisarmArmedPr(
      { action: 'block' },
      mkRestPr({ number: 2094, headRef: depBranch, headSha: SHA_DEP_1, auto_merge: { enabled_by: {} }, mergeQueueEntry: null }),
      null,
      { hasMergeQueue: true },
    ),
    true,
  );

  // 8. Symmetric end-to-end worker-dequeue Dependabot release:
  //    Queue worker PR #2137 in main MQ -> Dependabot PR #2094 defers as mq-busy (exit 0) ->
  //    #2137 is dequeued without merge (DIRTY) -> oc-bridge agent-pr-dequeued-recovery posts
  //    merge-conflict on #2124 AND releases strictly 1 ready Dependabot PR (#2094, not #2095) via
  //    dependabot:recheck -> dependabot-pr.mjs resolves -> runCheckAndMerge enqueues #2094!
  const depDeferredOnWorker = evaluateLivePrAutoMerge({
    repo: REPO,
    prNum: 2094,
    headSha: SHA_DEP_1,
    enforcedChecks: ENFORCED_MQ,
    execGh: mkLiveMockGh({
      prFixtures: depFixtures,
      mqResponse: {
        data: {
          repository: {
            mergeQueue: { entries: { totalCount: 1, nodes: [mkWorkerMqNode(2137)] } },
            pullRequest: { mergeQueueEntry: null },
            pullRequests: emptyOpenPrsConn([
              mkOpenGqlPr({ number: 2094, headRefName: depBranch, headRefOid: SHA_DEP_1, author: { __typename: 'Bot', login: 'dependabot' } }),
            ]),
          },
        },
      },
    }),
  });
  assert.equal(depDeferredOnWorker.decision.action, 'wait');
  assert.equal(depDeferredOnWorker.decision.waitKind, 'mq-busy');
  assert.equal(autoMergeExitCode(depDeferredOnWorker.decision), 0);

  const origFetchWorkerDeq = globalThis.fetch;
  try {
    const mkWorkerDeqFetch = (
      calls,
      { mqEntries = { totalCount: 0, nodes: [] }, extraOpenPrs = [], dep2094Comments = [] } = {},
    ) => async (url, init) => {
      const u = String(url);
      const body = init?.body ? JSON.parse(String(init.body)) : undefined;
      calls.push({ url: u, method: init?.method ?? 'GET', body });
      if (u.endsWith('/access_tokens')) return Response.json({ token: 'ghs_test' });
      if (u.endsWith('/pulls/2137')) {
        return Response.json({
          number: 2137,
          state: 'open',
          merged: false,
          draft: false,
          mergeable: false,
          mergeable_state: 'dirty',
          auto_merge: null,
          user: { type: 'Bot', login: WORKER_BOT_LOGIN },
          head: { ref: 'agent/issue-2124', sha: SHA_W_1, repo: { full_name: REPO } },
          base: { ref: 'main', repo: { full_name: REPO } },
        });
      }
      if (u.endsWith('/graphql')) {
        const q = String(body?.query ?? '');
        if (q.includes('issue(number: $number)')) {
          return Response.json({
            data: {
              repository: {
                issue: {
                  id: 'I_2124',
                  number: 2124,
                  state: 'OPEN',
                  author: { __typename: 'User', login: 'pycabbage' },
                  repository: { nameWithOwner: REPO },
                  issueType: { name: 'Task' },
                  subIssues: { totalCount: 0 },
                  labels: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] },
                  blockedBy: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] },
                  projectItems: {
                    pageInfo: { hasNextPage: false, endCursor: null },
                    nodes: [
                      {
                        isArchived: false,
                        project: { id: BRIDGE_CONFIG.projectId },
                        fieldValueByName: { optionId: BRIDGE_CONFIG.statusOptions['In review'] },
                      },
                    ],
                  },
                  comments: {
                    pageInfo: { hasPreviousPage: false, startCursor: null },
                    nodes: [
                      {
                        createdAt: new Date(Date.now() - 15 * 60 * 1000).toISOString(),
                        author: { __typename: 'Bot', login: 'oc-worker-for-signature-studio' },
                        body: '<!-- harness-v2:pr-opened --> PR #2137',
                      },
                    ],
                  },
                },
              },
            },
          });
        }
        if (q.includes('updateProjectV2ItemFieldValue')) {
          return Response.json({ data: { updateProjectV2ItemFieldValue: { projectV2Item: { id: 'PVTI_2124' } } } });
        }
        if (q.includes('addProjectV2ItemById')) {
          return Response.json({ data: { addProjectV2ItemById: { item: { id: 'PVTI_2124' } } } });
        }
        return Response.json({
          data: {
            repository: {
              mergeQueue: { entries: mqEntries },
              pullRequests: emptyOpenPrsConn([
                mkOpenGqlPr({
                  number: 2094,
                  headRefName: depBranch,
                  headRefOid: SHA_DEP_1,
                  author: { __typename: 'Bot', login: 'dependabot' },
                  mergeQueueEntry: null,
                  autoMergeRequest: null,
                }),
                mkOpenGqlPr({
                  number: 2095,
                  headRefName: 'dependabot/npm_and_yarn/app/pkg-2095',
                  headRefOid: SHA_DEP_2,
                  author: { __typename: 'Bot', login: 'dependabot' },
                  mergeQueueEntry: null,
                  autoMergeRequest: null,
                }),
                ...extraOpenPrs,
              ]),
            },
          },
        });
      }
      if (u.includes('/pulls/2094/files') || u.includes('/pulls/2095/files')) {
        return Response.json([{ filename: 'app/package.json' }]);
      }
      if (u.includes('/pulls/2094/reviews')) {
        return Response.json([
          { user: { type: 'Bot', login: REVIEW_BOT_LOGIN }, state: 'APPROVED', commit_id: SHA_DEP_1, submitted_at: '2026-12-16T03:00:00Z' },
        ]);
      }
      if (u.includes('/pulls/2095/reviews')) {
        return Response.json([
          { user: { type: 'Bot', login: REVIEW_BOT_LOGIN }, state: 'APPROVED', commit_id: SHA_DEP_2, submitted_at: '2026-12-16T03:00:00Z' },
        ]);
      }
      if (u.includes(`/commits/${SHA_DEP_1}/check-runs`) || u.includes(`/commits/${SHA_DEP_2}/check-runs`)) {
        return Response.json({
          check_runs: [
            { id: 1, name: CHECK_TIER0, status: 'completed', conclusion: 'success', app: { slug: 'github-actions' } },
            { id: 2, name: 'CodeQL', status: 'completed', conclusion: 'success', app: { slug: 'github-advanced-security' } },
          ],
        });
      }
      if (u.includes('/issues/2094/comments?')) return Response.json(dep2094Comments);
      if (u.includes('/issues/2095/comments?')) return Response.json([]);
      return Response.json({ id: 404 });
    };

    const workerDeqPayload = {
      action: 'dequeued',
      reason: 'MERGE_CONFLICT',
      repository: { full_name: REPO },
      pull_request: {
        number: 2137,
        state: 'open',
        merged: false,
        draft: false,
        user: { type: 'Bot', login: WORKER_BOT_LOGIN },
        head: { ref: 'agent/issue-2124', sha: SHA_W_1, repo: { full_name: REPO } },
        base: { ref: 'main', repo: { full_name: REPO } },
      },
    };
    const wDeqCalls = [];
    globalThis.fetch = mkWorkerDeqFetch(wDeqCalls);
    const wDeqRes = await sendBridgeWebhook('pull_request', workerDeqPayload);
    assert.equal(wDeqRes.status, 200);
    assert.equal(wDeqRes.json.results[0].rule, 'agent-pr-dequeued-recovery');
    assert.deepEqual(wDeqRes.json.results[0].actions[0].releasedDependabot, [2094]);
    const depRecheckPost = wDeqCalls.find((c) => c.method === 'POST' && c.url.endsWith('/issues/2094/comments'));
    assert.equal(depRecheckPost?.body?.body, `<!-- project-bridge:dependabot:recheck ${SHA_DEP_1} -->`);
    assert.equal(
      wDeqCalls.some((c) => c.method === 'POST' && c.url.endsWith('/issues/2095/comments')),
      false,
      'worker dequeue must release at most 1 Dependabot PR at a time',
    );

    // Feed posted dependabot:recheck through dependabot-pr.mjs -> runCheckAndMerge -> #2094 enqueues!
    const depTrigger = extractPrReviewEventTrigger('issue_comment', {
      action: 'created',
      issue: { number: 2094, pull_request: { url: `https://api.github.com/repos/${REPO}/pulls/2094` } },
      comment: { user: { type: 'Bot', login: BRIDGE_BOT_LOGIN }, body: depRecheckPost.body.body },
    });
    assert.equal(depTrigger.ok, true);
    const depResolved = validateDependabotPrPayload({
      pr: depFixtures[2094].pr,
      files: depFixtures[2094].files,
      repo: REPO,
      expectedSha: depTrigger.expectedSha,
      mode: depTrigger.mode,
    });
    assert.equal(depResolved.ok, true);
    const depReleasedMerges = [];
    const depAfterWorkerDeq = runCheckAndMerge({
      repo: REPO,
      prNum: depResolved.prNumber,
      headSha: depResolved.headSha,
      evaluate: (opts) => evaluateLivePrAutoMerge({ ...opts, enforcedChecks: ENFORCED_MQ }),
      execGh: mkLiveMockGh({
        prFixtures: depFixtures,
        mergeCalls: depReleasedMerges,
        mqResponse: {
          data: {
            repository: {
              mergeQueue: { entries: { totalCount: 0, nodes: [] } },
              pullRequest: { mergeQueueEntry: null },
              pullRequests: emptyOpenPrsConn(),
            },
          },
        },
      }),
    });
    assert.equal(depAfterWorkerDeq.decision.action, 'merge-now');
    assert.deepEqual(depReleasedMerges, [
      ['pr', 'merge', '2094', '--repo', REPO, '--auto', '--merge', '--match-head-commit', SHA_DEP_1],
    ]);

    // Fail closed when another worker PR remains queued in MQ or armed
    const otherWQueuedCalls = [];
    globalThis.fetch = mkWorkerDeqFetch(otherWQueuedCalls, {
      mqEntries: { totalCount: 1, nodes: [mkWorkerMqNode(2138)] },
    });
    const otherWQueuedRes = await sendBridgeWebhook('pull_request', workerDeqPayload);
    assert.equal(otherWQueuedRes.json.results[0].actions[0].releasedDependabot, undefined);
    assert.equal(otherWQueuedCalls.some((c) => c.method === 'POST' && c.url.endsWith('/issues/2094/comments')), false);

    const otherWArmedCalls = [];
    globalThis.fetch = mkWorkerDeqFetch(otherWArmedCalls, {
      extraOpenPrs: [
        mkOpenGqlPr({
          number: 2138,
          headRefName: 'agent/issue-2125',
          headRefOid: SHA_W_2,
          autoMergeRequest: { enabledAt: '2026-12-16T03:00:00Z' },
        }),
      ],
    });
    const otherWArmedRes = await sendBridgeWebhook('pull_request', workerDeqPayload);
    assert.equal(otherWArmedRes.json.results[0].actions[0].releasedDependabot, undefined);
    assert.equal(otherWArmedCalls.some((c) => c.method === 'POST' && c.url.endsWith('/issues/2094/comments')), false);

    // Repeat dequeue of same worker PR #2137 within 120s (hitting auto-merge-recheck-cooldown) still releases #2094
    const repeatWDeqCalls = [];
    const baseRepeatWFetch = mkWorkerDeqFetch(repeatWDeqCalls);
    globalThis.fetch = async (url, init) => {
      const u = String(url);
      const body = init?.body ? JSON.parse(String(init.body)) : undefined;
      if (u.endsWith('/pulls/2137')) {
        return Response.json({
          number: 2137,
          state: 'open',
          merged: false,
          draft: false,
          mergeable: true,
          mergeable_state: 'clean',
          auto_merge: null,
          changed_files: 1,
          user: { type: 'Bot', login: WORKER_BOT_LOGIN },
          head: { ref: 'agent/issue-2124', sha: SHA_W_1, repo: { full_name: REPO } },
          base: { ref: 'main', repo: { full_name: REPO } },
        });
      }
      if (u.includes('/pulls/2137/files')) return Response.json([{ filename: 'README.md' }]);
      if (u.includes('/pulls/2137/reviews')) {
        return Response.json([
          { user: { type: 'Bot', login: REVIEW_BOT_LOGIN }, state: 'APPROVED', commit_id: SHA_W_1, submitted_at: '2026-12-16T03:00:00Z' },
        ]);
      }
      if (u.includes(`/commits/${SHA_W_1}/check-runs`)) {
        return Response.json({
          check_runs: [
            { id: 1, name: CHECK_TIER0, status: 'completed', conclusion: 'success', app: { slug: 'github-actions' } },
            { id: 2, name: 'CodeQL', status: 'completed', conclusion: 'success', app: { slug: 'github-advanced-security' } },
          ],
        });
      }
      if (u.endsWith(`/commits/${SHA_W_1}/status`)) return Response.json({ state: 'success', total_count: 0 });
      if (u.endsWith('/graphql') && String(body?.query ?? '').includes('issue(number: $number)')) {
        return Response.json({
          data: {
            repository: {
              issue: {
                id: 'I_2124',
                number: 2124,
                state: 'OPEN',
                author: { __typename: 'User', login: 'pycabbage' },
                repository: { nameWithOwner: REPO },
                issueType: { name: 'Task' },
                subIssues: { totalCount: 0 },
                labels: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] },
                blockedBy: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] },
                projectItems: {
                  pageInfo: { hasNextPage: false, endCursor: null },
                  nodes: [
                    {
                      isArchived: false,
                      project: { id: BRIDGE_CONFIG.projectId },
                      fieldValueByName: { optionId: BRIDGE_CONFIG.statusOptions['In review'] },
                    },
                  ],
                },
                comments: {
                  pageInfo: { hasPreviousPage: false, startCursor: null },
                  nodes: [
                    {
                      createdAt: new Date(Date.now() - 15 * 60 * 1000).toISOString(),
                      author: { __typename: 'Bot', login: 'oc-worker-for-signature-studio' },
                      body: '<!-- harness-v2:pr-opened --> PR #2137',
                    },
                    {
                      createdAt: new Date(Date.now() - 30_000).toISOString(),
                      author: { __typename: 'Bot', login: 'oc-bridge-for-signature-studio' },
                      body: `<!-- project-bridge:auto-merge:recheck pr=#2137 sha=${SHA_W_1} source=dequeued -->`,
                    },
                  ],
                },
              },
            },
          },
        });
      }
      return baseRepeatWFetch(url, init);
    };
    const repeatWDeqRes = await sendBridgeWebhook('pull_request', workerDeqPayload);
    assert.equal(repeatWDeqRes.json.results[0].actions[0].reason, 'auto-merge-recheck-cooldown');
    assert.deepEqual(repeatWDeqRes.json.results[0].actions[0].releasedDependabot, [2094]);

    // Early stale-dequeued-pr (closed or draft dequeued agent PR) MUST ALSO release deferred Dependabot PR #2094!
    for (const stalePatch of [
      { state: 'closed', draft: false },
      { state: 'open', draft: true },
    ]) {
      const staleWCalls = [];
      const baseStaleWFetch = mkWorkerDeqFetch(staleWCalls);
      globalThis.fetch = async (url, init) => {
        const u = String(url);
        if (u.endsWith('/pulls/2137')) {
          return Response.json({
            number: 2137,
            state: stalePatch.state,
            merged: false,
            draft: stalePatch.draft,
            mergeable: false,
            mergeable_state: 'dirty',
            auto_merge: null,
            user: { type: 'Bot', login: WORKER_BOT_LOGIN },
            head: { ref: 'agent/issue-2124', sha: SHA_W_1, repo: { full_name: REPO } },
            base: { ref: 'main', repo: { full_name: REPO } },
          });
        }
        return baseStaleWFetch(url, init);
      };
      const staleWRes = await sendBridgeWebhook('pull_request', workerDeqPayload);
      assert.equal(staleWRes.json.results[0].actions[0].reason, 'stale-dequeued-pr');
      assert.deepEqual(staleWRes.json.results[0].actions[0].releasedDependabot, [2094]);
    }

    // Symmetric delivery-keyed KV dedupe on worker dequeue: duplicate delivery of W1 (#2137) is suppressed,
    // while distinct W2 (#2138) dequeuing 3s later immediately releases Dependabot PR #2094!
    const wDeqKv = mkMockKv();
    const w1Calls = [];
    globalThis.fetch = mkWorkerDeqFetch(w1Calls);
    const w1Res = await sendBridgeWebhook('pull_request', workerDeqPayload, {
      delivery: 'del-w1-001',
      kv: wDeqKv,
    });
    assert.deepEqual(w1Res.json.results[0].actions[0].releasedDependabot, [2094]);

    const dupW1Calls = [];
    globalThis.fetch = mkWorkerDeqFetch(dupW1Calls);
    const dupW1Res = await sendBridgeWebhook('pull_request', workerDeqPayload, {
      delivery: 'del-w1-001',
      kv: wDeqKv,
    });
    assert.equal(dupW1Res.json.results[0].actions[0].releasedDependabot, undefined);
    assert.equal(dupW1Calls.some((c) => c.method === 'POST' && c.url.endsWith('/issues/2094/comments')), false);

    const w2Calls = [];
    const baseW2Fetch = mkWorkerDeqFetch(w2Calls);
    globalThis.fetch = async (url, init) => {
      const u = String(url);
      if (u.endsWith('/pulls/2138')) {
        return Response.json({
          number: 2138,
          state: 'closed',
          merged: false,
          draft: false,
          auto_merge: null,
          user: { type: 'Bot', login: WORKER_BOT_LOGIN },
          head: { ref: 'agent/issue-2125', sha: SHA_W_2, repo: { full_name: REPO } },
          base: { ref: 'main', repo: { full_name: REPO } },
        });
      }
      return baseW2Fetch(url, init);
    };
    const w2Payload = {
      ...workerDeqPayload,
      pull_request: {
        ...workerDeqPayload.pull_request,
        number: 2138,
        head: { ref: 'agent/issue-2125', sha: SHA_W_2, repo: { full_name: REPO } },
      },
    };
    const w2Res = await sendBridgeWebhook('pull_request', w2Payload, {
      delivery: 'del-w2-001',
      kv: wDeqKv,
    });
    assert.deepEqual(w2Res.json.results[0].actions[0].releasedDependabot, [2094]);

    // Conflicting top-ranked Dependabot PR #2094 MUST be skipped (slot NOT wasted!) so next clean Dependabot PR #2095 IS released!
    const conflictDepCalls = [];
    const baseConflictDepFetch = mkWorkerDeqFetch(conflictDepCalls, {
      extraOpenPrs: [
        mkOpenGqlPr({
          number: 2095,
          headRefName: 'dependabot/npm_and_yarn/app/pkg-2095',
          headRefOid: SHA_DEP_2,
          mergeable: 'MERGEABLE',
          author: { __typename: 'Bot', login: 'dependabot' },
          autoMergeRequest: null,
          latestReviews: {
            nodes: [
              {
                state: 'APPROVED',
                author: { __typename: 'Bot', login: 'oc-pm-for-signature-studio' },
                commit: { oid: SHA_DEP_2 },
              },
            ],
          },
          commits: { nodes: [{ commit: { statusCheckRollup: { state: 'SUCCESS' } } }] },
        }),
      ],
    });
    globalThis.fetch = async (url, init) => {
      const u = String(url);
      const body = init?.body ? JSON.parse(String(init.body)) : undefined;
      if (u.endsWith('/graphql') && String(body?.query ?? '').includes('mergeQueue(branch: "main")')) {
        return Response.json({
          data: {
            repository: {
              mergeQueue: { entries: { totalCount: 0, nodes: [] } },
              pullRequests: emptyOpenPrsConn([
                mkOpenGqlPr({
                  number: 2094,
                  headRefName: depBranch,
                  headRefOid: SHA_DEP_1,
                  mergeable: 'CONFLICTING',
                  author: { __typename: 'Bot', login: 'dependabot' },
                  autoMergeRequest: null,
                  latestReviews: {
                    nodes: [
                      {
                        state: 'APPROVED',
                        author: { __typename: 'Bot', login: 'oc-pm-for-signature-studio' },
                        commit: { oid: SHA_DEP_1 },
                      },
                    ],
                  },
                  commits: { nodes: [{ commit: { statusCheckRollup: { state: 'SUCCESS' } } }] },
                }),
                mkOpenGqlPr({
                  number: 2095,
                  headRefName: 'dependabot/npm_and_yarn/app/pkg-2095',
                  headRefOid: SHA_DEP_2,
                  mergeable: 'MERGEABLE',
                  author: { __typename: 'Bot', login: 'dependabot' },
                  autoMergeRequest: null,
                  latestReviews: {
                    nodes: [
                      {
                        state: 'APPROVED',
                        author: { __typename: 'Bot', login: 'oc-pm-for-signature-studio' },
                        commit: { oid: SHA_DEP_2 },
                      },
                    ],
                  },
                  commits: { nodes: [{ commit: { statusCheckRollup: { state: 'SUCCESS' } } }] },
                }),
              ]),
            },
          },
        });
      }
      if (u.includes('/pulls/2095/files')) {
        return Response.json([{ filename: 'app/package.json' }, { filename: 'app/package-lock.json' }]);
      }
      if (u.includes('/pulls/2095/reviews')) {
        return Response.json([
          { user: { type: 'Bot', login: REVIEW_BOT_LOGIN }, state: 'APPROVED', commit_id: SHA_DEP_2, submitted_at: '2026-12-16T03:00:00Z' },
        ]);
      }
      if (u.includes(`/commits/${SHA_DEP_2}/check-runs`)) {
        return Response.json({
          check_runs: [
            { id: 1, name: CHECK_TIER0, status: 'completed', conclusion: 'success', app: { slug: 'github-actions' } },
            { id: 2, name: 'CodeQL', status: 'completed', conclusion: 'neutral', app: { slug: 'github-advanced-security' } },
          ],
        });
      }
      if (u.endsWith('/issues/2095/comments') && init?.method === 'POST') {
        conflictDepCalls.push({ url: u, method: 'POST', body });
        return Response.json({ id: 9095 });
      }
      return baseConflictDepFetch(url, init);
    };
    const conflictDepRes = await sendBridgeWebhook('pull_request', workerDeqPayload);
    assert.deepEqual(conflictDepRes.json.results[0].actions[0].releasedDependabot, [2095]);
    assert.equal(
      conflictDepCalls.some((c) => c.method === 'POST' && c.url.endsWith('/issues/2094/comments')),
      false,
      'CONFLICTING Dependabot PR #2094 must not consume the release slot',
    );
    assert.equal(
      conflictDepCalls.find((c) => c.method === 'POST' && c.url.endsWith('/issues/2095/comments'))?.body?.body,
      `<!-- project-bridge:dependabot:recheck ${SHA_DEP_2} -->`,
    );
  } finally {
    globalThis.fetch = origFetchWorkerDeq;
  }
  },
);
