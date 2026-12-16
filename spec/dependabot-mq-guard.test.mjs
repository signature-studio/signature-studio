import assert from 'node:assert/strict';
import test from 'node:test';
import {
  APP_E2E_CHECKS,
  AUTO_MERGE_LABEL,
  CHECK_LLM_REVIEW,
  CHECK_TIER0,
  autoMergeExitCode,
  evaluateAutoMerge,
  evaluateLivePrAutoMerge,
  extractEnforcedBranchChecks,
  fetchPrMergeQueueState,
  isGraphqlDependabotPr,
  runCheckAndMerge,
  summarizeBaseMergeQueue,
} from '../tools/harness-v2/auto-merge-gate.mjs';
import {
  BRIDGE_BOT_LOGIN,
  DEPENDABOT_LOGIN,
  REVIEW_BOT_LOGIN,
  WORKER_BOT_LOGIN,
} from '../tools/harness-v2/constants.mjs';
import {
  applyRestackTargets,
  enqueueMergeReadyPrs,
  fetchOpenPrsGraphql,
  restackExitCode,
  selectRestackTargets,
} from '../tools/harness-v2/restack-open-prs.mjs';

const REPO = 'signature-studio/signature-studio';
const SHA_DEP_1 = '1'.repeat(40);
const SHA_DEP_2 = '2'.repeat(40);
const SHA_W_1 = '3'.repeat(40);
const SHA_W_2 = '4'.repeat(40);
const SHA_H_1 = '5'.repeat(40);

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

function mkRestPr({
  number = 2094,
  login = DEPENDABOT_LOGIN,
  headRef = 'dependabot/npm_and_yarn/app/wrangler-4.173.1',
  headSha = SHA_DEP_1,
  labels = [],
  mergeable = true,
  mergeable_state = 'clean',
  mergeQueueEntry = undefined,
} = {}) {
  const pr = {
    number,
    state: 'open',
    draft: false,
    auto_merge: null,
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

function mkLiveMockGh({ prFixtures, mqResponse, mergeCalls = [], graphqlCalls = [], conflictComments = [] }) {
  return (args) => {
    if (args[0] === 'pr' && args[1] === 'merge') {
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

test('auto-merge-gate: isGraphqlDependabotPr, summarizeBaseMergeQueue, and fetchPrMergeQueueState', () => {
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

  assert.throws(() => summarizeBaseMergeQueue(undefined, { repo: REPO }), /mergeQueue entries unavailable/);
  assert.deepEqual(summarizeBaseMergeQueue({ entries: { totalCount: 0, nodes: [] } }, { repo: REPO }), {
    totalCount: 0,
    hasDependabot: false,
    truncated: false,
  });
  assert.deepEqual(
    summarizeBaseMergeQueue({ entries: { totalCount: 2, nodes: [mkWorkerMqNode(1), mkMqPrNode({ number: 2 })] } }, { repo: REPO }),
    { totalCount: 2, hasDependabot: true, truncated: false },
  );
  assert.deepEqual(
    summarizeBaseMergeQueue({ entries: { totalCount: 55, nodes: [mkWorkerMqNode(1)] } }, { repo: REPO }),
    { totalCount: 55, hasDependabot: false, truncated: true },
  );
  assert.deepEqual(
    summarizeBaseMergeQueue({ entries: { totalCount: 1, nodes: [{ pullRequest: null }] } }, { repo: REPO }),
    { totalCount: 1, hasDependabot: false, truncated: true },
  );
  assert.throws(() => summarizeBaseMergeQueue(null, { repo: REPO }), /mergeQueue entries unavailable/);
  assert.throws(() => summarizeBaseMergeQueue({ entries: { totalCount: null, nodes: [] } }), /mergeQueue entries unavailable/);

  // Single GraphQL call returns both mergeQueueEntry and baseMergeQueue; missing owner/name or omitted mergeQueue fails closed
  const calls = [];
  const state = fetchPrMergeQueueState(REPO, 2094, 'main', (args) => {
    calls.push(args);
    return JSON.stringify({
      data: {
        repository: {
          mergeQueue: { entries: { totalCount: 2, nodes: [mkWorkerMqNode(2137), mkMqPrNode({ number: 2094 })] } },
          pullRequest: { mergeQueueEntry: { id: 'MQE_2094', state: 'AWAITING_CHECKS', position: 2 } },
        },
      },
    });
  });
  assert.equal(calls.length, 1);
  assert.ok(calls[0].includes('baseRef=main'));
  assert.deepEqual(state, {
    mergeQueueEntry: { id: 'MQE_2094', state: 'AWAITING_CHECKS', position: 2 },
    baseMergeQueue: { totalCount: 2, hasDependabot: true, truncated: false },
  });

  assert.throws(() => fetchPrMergeQueueState('invalid-repo-no-slash', 2094, 'main', () => '{}'), /invalid repository/);
  assert.throws(
    () =>
      fetchPrMergeQueueState(REPO, 2094, 'main', () =>
        JSON.stringify({ data: { repository: { pullRequest: { mergeQueueEntry: null } } } }),
      ),
    /mergeQueue entries unavailable/,
  );
  assert.throws(
    () => fetchPrMergeQueueState(REPO, 2094, 'main', () => JSON.stringify({ errors: [{ message: 'rate limited' }] })),
    /mergeQueue GraphQL error/,
  );
  assert.throws(
    () =>
      fetchPrMergeQueueState(REPO, 2094, 'main', () =>
        JSON.stringify({ data: { repository: { mergeQueue: null, pullRequest: { mergeQueueEntry: null } } } }),
      ),
    /mergeQueue entries unavailable/,
  );
});

test('auto-merge-gate: evaluateAutoMerge enforces bidirectional Dependabot / non-Dependabot MQ isolation', () => {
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

  // 1. Dependabot PR defers on BOTH merge-now AND arm-auto (pending CodeQL) when main MQ has totalCount >= 1
  for (const pendingCodeQl of [false, true]) {
    for (const baseMergeQueue of [
      { totalCount: 1, hasDependabot: false, truncated: false },
      { totalCount: 1, hasDependabot: true, truncated: false },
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

  // 2. Dependabot PR proceeds cleanly (merge-now & arm-auto) when main MQ is empty (totalCount === 0)
  const depReady = evaluateAutoMerge({
    pr: depPr,
    files: depFiles,
    reviews: depReviews,
    checkRuns: mkGreenCheckRuns({ pendingCodeQl: false }),
    externalCheckRuns: mkDepExternalRuns(),
    enforcedChecks: ENFORCED_MQ,
    baseMergeQueue: { totalCount: 0, hasDependabot: false, truncated: false },
  });
  assert.equal(depReady.action, 'merge-now');
  assert.equal(depReady.hasMergeQueue, true);

  const depArm = evaluateAutoMerge({
    pr: depPr,
    files: depFiles,
    reviews: depReviews,
    checkRuns: mkGreenCheckRuns({ pendingCodeQl: true }),
    externalCheckRuns: mkDepExternalRuns(),
    enforcedChecks: ENFORCED_MQ,
    baseMergeQueue: { totalCount: 0, hasDependabot: false, truncated: false },
  });
  assert.equal(depArm.action, 'arm-auto');
  assert.equal(depArm.hasMergeQueue, true);

  // 3. Worker PR AND auto-merge-labeled PR defer when MQ contains a Dependabot PR or is truncated
  for (const [pr, files, reviews] of [
    [workerPr, workerFiles, workerReviews],
    [harnessPr, harnessFiles, harnessReviews],
  ]) {
    for (const pendingCodeQl of [false, true]) {
      for (const baseMergeQueue of [
        { totalCount: 1, hasDependabot: true, truncated: false },
        { totalCount: 55, hasDependabot: false, truncated: true },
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

  // 4. Non-Dependabot worker & auto-merge PRs STILL batch normally when MQ has ONLY non-Dependabot PRs
  const workerBatched = evaluateAutoMerge({
    pr: workerPr,
    files: workerFiles,
    reviews: workerReviews,
    checkRuns: mkGreenCheckRuns(),
    enforcedChecks: ENFORCED_MQ,
    baseMergeQueue: { totalCount: 5, hasDependabot: false, truncated: false },
  });
  assert.equal(workerBatched.action, 'merge-now');

  const harnessBatched = evaluateAutoMerge({
    pr: harnessPr,
    files: harnessFiles,
    reviews: harnessReviews,
    checkRuns: mkGreenCheckRuns({ pendingCodeQl: true }),
    enforcedChecks: ENFORCED_MQ,
    baseMergeQueue: { totalCount: 5, hasDependabot: false, truncated: false },
  });
  assert.equal(harnessBatched.action, 'arm-auto');

  // 5. Conflicting worker PR STILL triggers merge-conflict recovery even when a Dependabot PR is in MQ
  const conflictingWorker = evaluateAutoMerge({
    pr: { ...workerPr, mergeable: false, mergeable_state: 'dirty' },
    files: workerFiles,
    reviews: workerReviews,
    checkRuns: mkGreenCheckRuns(),
    enforcedChecks: ENFORCED_MQ,
    baseMergeQueue: { totalCount: 1, hasDependabot: true, truncated: false },
  });
  assert.equal(conflictingWorker.action, 'merge-conflict');
  assert.equal(conflictingWorker.issueNumber, 2124);
  assert.equal(autoMergeExitCode(conflictingWorker), 0);

  // 6. Missing or null baseMergeQueue under hasMergeQueue: true fails closed (waitKind: 'lookup', exit 1; never fail-open)
  for (const badMq of [undefined, null, { totalCount: -1, hasDependabot: false, truncated: false }]) {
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

test('auto-merge-gate: evaluateLivePrAutoMerge and runCheckAndMerge enforce MQ isolation with 1 GraphQL call, exit 0, and fail-closed on null mergeQueue', () => {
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

  // 1. Dependabot PR blocked when MQ has non-Dependabot worker PR -> zero gh pr merge, 1 poll (no sleep), exit 0
  const depMerges = [];
  const depGql = [];
  let sleeps = 0;
  const depLive = runCheckAndMerge({
    repo: REPO,
    prNum: 2094,
    headSha: SHA_DEP_1,
    sleepFn: () => {
      sleeps++;
    },
    evaluate: (opts) => evaluateLivePrAutoMerge({ ...opts, enforcedChecks: ENFORCED_MQ }),
    execGh: mkLiveMockGh({
      prFixtures,
      mergeCalls: depMerges,
      graphqlCalls: depGql,
      mqResponse: {
        data: {
          repository: {
            mergeQueue: { entries: { totalCount: 2, nodes: [mkWorkerMqNode(2137), mkWorkerMqNode(1946)] } },
            pullRequest: { mergeQueueEntry: null },
          },
        },
      },
    }),
  });
  assert.equal(depLive.decision.action, 'wait');
  assert.equal(depLive.decision.waitKind, 'mq-busy');
  assert.equal(depLive.decision.settleable, false);
  assert.equal(autoMergeExitCode(depLive.decision), 0);
  assert.equal(depLive.polls, 1);
  assert.equal(sleeps, 0);
  assert.equal(depMerges.length, 0);
  assert.equal(depGql.length, 1);

  // 2. Worker PR blocked when MQ has Dependabot PR -> zero gh pr merge, 1 poll, exit 0
  const workerMerges = [];
  const workerBlocked = runCheckAndMerge({
    repo: REPO,
    prNum: 2137,
    headSha: SHA_W_1,
    sleepFn: () => {
      sleeps++;
    },
    evaluate: (opts) => evaluateLivePrAutoMerge({ ...opts, enforcedChecks: ENFORCED_MQ }),
    execGh: mkLiveMockGh({
      prFixtures,
      mergeCalls: workerMerges,
      mqResponse: {
        data: {
          repository: {
            mergeQueue: { entries: { totalCount: 1, nodes: [mkMqPrNode({ number: 2094 })] } },
            pullRequest: { mergeQueueEntry: null },
          },
        },
      },
    }),
  });
  assert.equal(workerBlocked.decision.action, 'wait');
  assert.equal(workerBlocked.decision.waitKind, 'mq-busy');
  assert.equal(autoMergeExitCode(workerBlocked.decision), 0);
  assert.equal(workerBlocked.polls, 1);
  assert.equal(sleeps, 0);
  assert.equal(workerMerges.length, 0);

  // 3. Worker PR proceeds cleanly when MQ has ONLY other worker PRs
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
          },
        },
      },
    }),
  });
  assert.equal(nullMqEval.decision.action, 'wait');
  assert.equal(nullMqEval.decision.waitKind, 'lookup');
  assert.equal(autoMergeExitCode(nullMqEval.decision), 1);
  assert.equal(nullMqMerges.length, 0);
});

test('restack-open-prs: fetchOpenPrsGraphql and enqueueMergeReadyPrs enforce bidirectional MQ isolation', () => {
  // 1. fetchOpenPrsGraphql extracts mergeQueueCount + mergeQueueHasDependabot (including truncated fail-closed)
  const qDep = fetchOpenPrsGraphql(REPO, () =>
    JSON.stringify({
      data: {
        repository: {
          mergeQueue: { entries: { totalCount: 1, nodes: [mkMqPrNode({ number: 2094 })] } },
          pullRequests: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] },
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
          pullRequests: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] },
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
          pullRequests: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] },
        },
      },
    }),
  );
  assert.deepEqual(qTruncated, { nodes: [], mergeQueueCount: 55, mergeQueueHasDependabot: true });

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

  // 3. Even when mergeQueueCount/mergeQueueHasDependabot are omitted under hasMergeQueue: true, enqueueMergeReadyPrs
  //    fails closed (mq-busy-skipped, zero merge calls), and a Dependabot PR in openPrs with mergeQueueEntry != null
  //    defers workers even when mergeQueueHasDependabot is explicitly false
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

  const mergesInferred = [];
  const resInferred = enqueueMergeReadyPrs({
    repo: REPO,
    openPrs: [
      mkOpenDep(2094, SHA_DEP_1, { mergeQueueEntry: { id: 'MQE_2094' } }),
      mkOpenWorker(2137, 2124, SHA_W_1),
      mkOpenDep(2095, SHA_DEP_2),
    ],
    mergeQueueCount: 1,
    mergeQueueHasDependabot: false,
    enforcedChecks: ENFORCED_MQ,
    execGh: mkLiveMockGh({
      prFixtures,
      mergeCalls: mergesInferred,
      mqResponse: {
        data: {
          repository: {
            mergeQueue: { entries: { totalCount: 1, nodes: [mkMqPrNode({ number: 2094 })] } },
            pullRequest: { mergeQueueEntry: null },
          },
        },
      },
    }),
  });
  assert.deepEqual(
    resInferred.map((r) => ({ number: r.number, status: r.status })),
    [
      { number: 2137, status: 'mq-busy-skipped' },
      { number: 2095, status: 'mq-busy-skipped' },
    ],
  );
  assert.equal(mergesInferred.length, 0);

  // 3b. Partial GraphQL error in fetchOpenPrsGraphql (unusable mergeQueue, usable pullRequests):
  //     does NOT throw, preserves stacked-child restacking (selectRestackTargets + applyRestackTargets),
  //     and fails closed on enqueues (mq-busy-skipped, zero gh pr merge calls)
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
  const partialRes = fetchOpenPrsGraphql(REPO, () =>
    JSON.stringify({
      errors: [{ message: 'mergeQueue temporarily unavailable' }],
      data: {
        repository: {
          mergeQueue: null,
          pullRequests: {
            pageInfo: { hasNextPage: false, endCursor: null },
            nodes: [stackedChild, mkOpenWorker(2137, 2124, SHA_W_1), mkOpenDep(2094, SHA_DEP_1)],
          },
        },
      },
    }),
  );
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
      mqResponse: { data: { repository: { mergeQueue: null, pullRequest: { mergeQueueEntry: null } } } },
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

  // 4. Once MQ has NO Dependabot PR (empty or workers-only), ALL worker candidates enqueue normally while Dependabot defers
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

  // 5. Empty MQ with only Dependabot PRs enqueues at most 1 and defers the second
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

  // 6. Mid-sweep race: MQ was empty at sweep start, then Dependabot PR enters MQ before worker #2137 is evaluated ->
  //    #2137 defers via live baseMergeQueue AND marks sweep hasDependabotInMq so #2138 skips with zero extra API calls
  const mergesMidSweep = [];
  const gqlMidSweep = [];
  const resMidSweep = enqueueMergeReadyPrs({
    repo: REPO,
    openPrs: [mkOpenWorker(2137, 2124, SHA_W_1), mkOpenWorker(2138, 2125, SHA_W_2)],
    mergeQueueCount: 0,
    mergeQueueHasDependabot: false,
    enforcedChecks: ENFORCED_MQ,
    execGh: mkLiveMockGh({
      prFixtures,
      mergeCalls: mergesMidSweep,
      graphqlCalls: gqlMidSweep,
      mqResponse: {
        data: {
          repository: {
            mergeQueue: { entries: { totalCount: 1, nodes: [mkMqPrNode({ number: 2094 })] } },
            pullRequest: { mergeQueueEntry: null },
          },
        },
      },
    }),
  });
  assert.deepEqual(
    resMidSweep.map((r) => ({ number: r.number, status: r.status })),
    [
      { number: 2137, status: 'mq-busy-skipped' },
      { number: 2138, status: 'mq-busy-skipped' },
    ],
  );
  assert.equal(mergesMidSweep.length, 0);
  assert.equal(gqlMidSweep.length, 1, 'second worker candidate should short-circuit after first detects Dependabot in MQ');
});
