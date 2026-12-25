import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  APP_E2E_CHECKS,
  CHECK_BUILD_DEPENDABOT_ENGINE,
  CHECK_BUILD_ENGINE,
  CHECK_BUNDLE_DEPENDABOT_ENGINE,
  CHECK_LLM_REVIEW,
  CHECK_PERF_GATE,
  CHECK_RESOLVE_DEPENDABOT_ENGINE,
  CHECK_TIER0,
  CHECK_VERIFY_DEPENDABOT_ENGINE,
  ENGINE_E2E_CHECKS,
  TIER1_E2E_CHECKS,
  autoMergeExitCode,
  buildMergeCommandArgs,
  closeOrphanPrIfIssueClosed,
  dependabotExternalWorkflows,
  detectPrScope,
  disarmStaleAutoMerge,
  evaluateAutoMerge,
  evaluateLivePrAutoMerge,
  executeMergeWithRetry,
  extractEnforcedBranchChecks,
  fetchCodeQlBlockingDetails,
  fetchDependabotExternalCheckRuns,
  fetchSinglePrMergeQueueEntry,
  isCancelledMatrixPlaceholderCheck,
  isCodeQlAlertBlocking,
  isDependabotAllowedFiles,
  isDependabotPr,
  isLlmReviewCheck,
  matchesDependabotRunTitle,
  notifyCodeQlBlocked,
  notifyMergeConflict,
  reconcileStaleArmedPrs,
  releaseDeferredPrsAfterDisarm,
  requiredChecksForScope,
  runCheckAndMerge,
  selectBlockingArmedPrs,
  selectDependabotExternalRunJobs,
  shouldDisarmArmedPr,
  summarizeReviews,
  touchesProtectedHarness,
  touchesExternalPluginManifest,
  touchesReviewGateFiles,
} from '../../tools/harness/auto-merge-gate.mjs';
import {
  DEPENDABOT_LOGIN,
  REGRESSION_INDEX_FILE,
  REVIEW_BOT_LOGIN,
  WORKER_BOT_LOGIN,
} from '../../tools/harness/constants.mjs';
import { validateDependabotPrPayload } from '../../tools/harness/dependabot-pr.mjs';
import { PERF_BASELINE_PATH } from '../../tools/harness/diff-review.mjs';
import {
  collectQueuePrNumbersUpToHead,
  createReadFileAtRef,
  evaluateMergeGroupTrust,
  extractMergeGroupPrNumbers,
} from '../../tools/harness/verify-merge-group.mjs';

const REPO = 'signature-studio/signature-studio';
const HEAD_SHA = 'a'.repeat(40);
const OLD_SHA = 'b'.repeat(40);

function makeWorkerPr(overrides = {}) {
  return {
    number: 901,
    state: 'open',
    draft: false,
    mergeable: true,
    mergeable_state: 'clean',
    user: { login: WORKER_BOT_LOGIN, type: 'Bot' },
    head: { ref: 'agent/issue-42', sha: HEAD_SHA, repo: { full_name: REPO } },
    base: { ref: 'main', sha: OLD_SHA, repo: { full_name: REPO } },
    labels: [],
    ...overrides,
  };
}

function makeDependabotPr(overrides = {}) {
  return {
    number: 902,
    state: 'open',
    draft: false,
    mergeable: true,
    mergeable_state: 'clean',
    user: { login: DEPENDABOT_LOGIN, type: 'Bot' },
    head: { ref: 'dependabot/npm_and_yarn/app/vite-6.0.0', sha: HEAD_SHA, repo: { full_name: REPO } },
    base: { ref: 'main', sha: OLD_SHA, repo: { full_name: REPO } },
    labels: [],
    ...overrides,
  };
}

function makeApproval(sha = HEAD_SHA, login = REVIEW_BOT_LOGIN, state = 'APPROVED', id = 10) {
  return { id, state, commit_id: sha, user: { login, type: login.endsWith('[bot]') ? 'Bot' : 'User' } };
}

function greenChecks(names) {
  return names.map((name, idx) => ({ id: idx + 1, name, status: 'completed', conclusion: 'success' }));
}

const ENFORCED_BASE = { hasCodeScanningCodeQl: false, hasMergeQueue: true, requiredContexts: new Set() };
const EMPTY_MQ = { totalCount: 0, armedCount: 0, hasDependabot: false, hasArmedDependabot: false, truncated: false };

describe('auto-merge-gate: HRN-01 locked paths & TST-12 anti-ratchet', () => {
  it('holds any PR touching HRN-01 locked governance/gating/harness paths for human merge', () => {
    const lockedSamples = [
      'AGENTS.md',
      'docs/DECISIONS.md',
      'docs/HARNESS_V3.md',
      'pm-work/ledger/instructions.tsv',
      'pm-work/project-bridge/src/index.ts',
      'tools/harness/constants.mjs',
      'tools/harness-v2/auto-merge-gate.mjs',
      'tools/task-accept.mjs',
      'tools/perf-gate/run.mjs',
      'lefthook.yml',
      '.github/CODEOWNERS',
      '.github/workflows/ci.yml',
      '.github/actions/setup-r2/action.yml',
      '.opencode/opencode.jsonc',
      'guard/scan.sh',
      'spec/harness/auto-merge.test.mjs',
      'spec/bridge/cron.test.mjs',
      'spec/ci/guard.test.mjs',
    ];
    for (const filename of lockedSamples) {
      assert.equal(touchesProtectedHarness([{ filename }]), true, `expected locked: ${filename}`);
      const res = evaluateAutoMerge({
        pr: makeWorkerPr(),
        files: [{ filename, status: 'modified' }],
        reviews: [makeApproval()],
        checkRuns: greenChecks([CHECK_TIER0, CHECK_LLM_REVIEW, ...APP_E2E_CHECKS]),
        enforcedChecks: ENFORCED_BASE,
      });
      assert.equal(res.action, 'skip', `locked path ${filename} must skip auto-merge`);
      assert.match(res.reason, /HRN-01|human merge/i);
    }
  });

  it('blocks PRs that loosen tools/perf-gate/baseline.json thresholds (TST-12)', () => {
    const base = {
      p1: {
        engineIdleMs: { baseline: 3000, absMax: 4500, maxRatio: 1.5 },
      },
    };
    const loosened = {
      p1: {
        engineIdleMs: { baseline: 3000, absMax: 6000, maxRatio: 1.5 },
      },
    };
    const res = evaluateAutoMerge({
      pr: makeWorkerPr(),
      files: [{ filename: PERF_BASELINE_PATH, status: 'modified' }],
      reviews: [makeApproval()],
      checkRuns: greenChecks([CHECK_TIER0, CHECK_LLM_REVIEW, ...APP_E2E_CHECKS]),
      enforcedChecks: ENFORCED_BASE,
      baselineDiff: { base, head: loosened },
    });
    assert.equal(res.action, 'block');
    assert.match(res.reason, /TST-12|anti-ratchet/i);
  });

  it('holds tightened tools/perf-gate/baseline.json for human merge (HRN-01) instead of blocking', () => {
    const base = { p1: { engineIdleMs: { baseline: 3000, absMax: 4500 } } };
    const tightened = { p1: { engineIdleMs: { baseline: 2800, absMax: 4000 } } };
    const res = evaluateAutoMerge({
      pr: makeWorkerPr(),
      files: [{ filename: PERF_BASELINE_PATH, status: 'modified' }],
      reviews: [makeApproval()],
      checkRuns: greenChecks([CHECK_TIER0, CHECK_LLM_REVIEW, ...APP_E2E_CHECKS]),
      enforcedChecks: ENFORCED_BASE,
      baselineDiff: { base, head: tightened },
    });
    assert.equal(res.action, 'skip');
    assert.match(res.reason, /HRN-01/);
  });

  it('holds V3 REVIEW_GATE_FILES (ci/external-extra.tsv, ci/external-installers.txt, ci/artifacts.lock, inputs/external-plugins.tsv) and non-worker tools/e2e/ even with auto-merge label', () => {
    for (const filename of [
      'ci/external-extra.tsv',
      'ci/external-installers.txt',
      'ci/artifacts.lock',
      'inputs/external-plugins.tsv',
      '.github/actions/setup-external-extra/action.yml',
      '.github/actions/setup-external-extra/manifest-groups.sh',
      '.github/actions/restore-external-extra/action.yml',
      '.github/actions/restore-external-extra/verify-restored.sh',
      '.github/actions/run-perf-gate/action.yml',
      '.github/actions/run-perf-gate/resolve-perf-gate-mode.sh',
      '.github/actions/run-perf-gate/run-gate.sh',
      '.github/workflows/review.yml',
      '.github/workflows/dispatch.yml',
      'tools/harness/mint-app-token.sh',
      'tools/harness/external-extra-mode.mjs',
      'tools/e2e/run.mjs',
      'tools/e2e/judge.jq',
      'tools/perf-gate/run.mjs',
      'tools/perf-gate/eval.mjs',
    ]) {
      assert.equal(touchesReviewGateFiles([{ filename }]), true, `expected review-gate file: ${filename}`);
      const res = evaluateAutoMerge({
        pr: makeWorkerPr({
          user: { login: 'pycabbage', type: 'User' },
          head: { ref: 'feat/data', sha: HEAD_SHA, repo: { full_name: REPO } },
          labels: [{ name: 'auto-merge' }],
        }),
        files: [{ filename, status: 'modified' }],
        reviews: [makeApproval()],
        checkRuns: greenChecks([CHECK_TIER0, CHECK_LLM_REVIEW, CHECK_BUILD_ENGINE, ...APP_E2E_CHECKS]),
        enforcedChecks: ENFORCED_BASE,
        baseMergeQueue: EMPTY_MQ,
      });
      assert.equal(res.action, 'skip', `${filename} must skip auto-merge even with auto-merge label`);
      assert.match(res.reason, /human merge/i);
    }

    // Non-worker PR modifying ANY file under tools/e2e/ (even non-locked scenarios/plugins/*) requires human merge
    const nonWorkerE2e = evaluateAutoMerge({
      pr: makeWorkerPr({
        user: { login: 'pycabbage', type: 'User' },
        head: { ref: 'feat/e2e-plugin', sha: HEAD_SHA, repo: { full_name: REPO } },
        labels: [{ name: 'auto-merge' }],
      }),
      files: [{ filename: 'tools/e2e/scenarios/plugins/sytrus.mjs', status: 'modified' }],
      reviews: [makeApproval()],
      checkRuns: greenChecks([CHECK_TIER0, CHECK_LLM_REVIEW, ...APP_E2E_CHECKS]),
      enforcedChecks: ENFORCED_BASE,
      baseMergeQueue: EMPTY_MQ,
    });
    assert.equal(nonWorkerE2e.action, 'skip');
    assert.match(nonWorkerE2e.reason, /non-worker PR modifies tools\/e2e\//);

    // OP-B4 / ADR-016: Worker PRs adding external plugin.tsv rows (e.g. carve-eq reusing an existing kilohearts SHA,
    // ProgramData shared cores, or other VST3 paths), renaming plugin.tsv, or omitting patches require human merge,
    // while built-in FL Studio plugin.tsv edits (Plugins\, Shared\, System\) remain eligible for auto-merge.
    const externalPatches = [
      {
        filename: 'lift/plugins/carve-eq/plugin.tsv',
        status: 'added',
        patch:
          '@@ -0,0 +1,2 @@\n+key\tguest\trole\tsha256\tsize\thook\targs\tomit\n+effects.carve-eq.carve_eq.dll\tVST3\\Carve EQ.vst3\t本体\t3df9eefebfee607caef9f0bbe7ecd914258c90ff131901fac6d8bb306142d609\t247296\tnone\t--pdata\t-',
      },
      {
        filename: 'lift/plugins/khs-filter/plugin.tsv',
        status: 'added',
        patch:
          '@@ -0,0 +1,1 @@\n+effects.khs-filter.heartcore.dll\tProgramData\\Kilohearts\\HeartCore.core_64\t補助\td55ce8b4c0ad7ebedf1a4a1f74443a91d255596be887a514e54269ec8751441e\t76642304\tnone\t--pdata\t-',
      },
      {
        filename: 'lift/plugins/serum2/plugin.tsv',
        status: 'added',
        patch:
          '@@ -0,0 +1,1 @@\n+generators.serum2.serum2.dll\tVST3\\Serum2.vst3\t本体\t501e7bb3dd9cafe416b3412df3d4e084c01b7468201e5690b9009d7ecd4e5283\t19236864\tnone\t--pdata\t-',
      },
      {
        filename: 'lift/plugins/opaque/plugin.tsv',
        status: 'modified',
      },
      {
        filename: 'lift/plugins/moved/plugin.tsv',
        previous_filename: 'lift/plugins/ott/plugin.tsv',
        status: 'renamed',
        patch: '@@ -1,1 +1,2 @@\n+# note',
      },
    ];
    for (const fileEntry of externalPatches) {
      assert.equal(touchesExternalPluginManifest([fileEntry]), true, `expected hold for ${fileEntry.filename}`);
      assert.equal(touchesReviewGateFiles([fileEntry]), true);
      const held = evaluateAutoMerge({
        pr: makeWorkerPr(),
        files: [fileEntry],
        reviews: [makeApproval()],
        checkRuns: greenChecks([CHECK_TIER0, CHECK_LLM_REVIEW, CHECK_BUILD_ENGINE, ...ENGINE_E2E_CHECKS]),
        enforcedChecks: ENFORCED_BASE,
        baseMergeQueue: EMPTY_MQ,
      });
      assert.equal(held.action, 'skip', `${fileEntry.filename} must require human merge`);
      assert.match(held.reason, /human merge/i);
    }

    const builtinFile = {
      filename: 'lift/plugins/maximus/plugin.tsv',
      status: 'added',
      patch:
        '@@ -0,0 +1,2 @@\n+key\tguest\trole\tsha256\tsize\thook\targs\tomit\n+effects.maximus.maximus_x64.dll\tPlugins\\Fruity\\Effects\\Maximus\\Maximus_x64.dll\t本体\t' +
        'a'.repeat(64) +
        '\t1024000\t0x1000,0x2000,0x3000\t--pdata\t-',
    };
    assert.equal(touchesExternalPluginManifest([builtinFile]), false);
    assert.equal(touchesReviewGateFiles([builtinFile]), false);
    const removedPlugin = { filename: 'lift/plugins/carve-eq/plugin.tsv', status: 'removed' };
    assert.equal(touchesExternalPluginManifest([removedPlugin]), false);
  });
});

describe('auto-merge-gate: selective armed reconcile, release-after-disarm, and merge-conflict recovery', () => {
  it('selectBlockingArmedPrs preserves healthy armed worker PRs while Dependabot is in MQ', () => {
    const armed = [
      { number: 901, headSha: HEAD_SHA, isDependabot: false },
      { number: 902, headSha: HEAD_SHA, isDependabot: true },
    ];
    // Worker waiting while Dependabot is actively in MQ -> blockingArmed is EMPTY (healthy armed workers stay armed)
    assert.deepEqual(
      selectBlockingArmedPrs(
        makeWorkerPr({ number: 903 }),
        { totalCount: 1, armedCount: 1, hasDependabot: true, hasArmedDependabot: false, truncated: false },
        armed,
      ),
      [],
    );
    // Worker waiting while NO Dependabot is in MQ, only an armed Dependabot -> reconcile ONLY the armed Dependabot
    assert.deepEqual(
      selectBlockingArmedPrs(
        makeWorkerPr({ number: 903 }),
        { totalCount: 0, armedCount: 2, hasDependabot: false, hasArmedDependabot: true, truncated: false },
        armed,
      ),
      [{ number: 902, headSha: HEAD_SHA, isDependabot: true }],
    );
  });

  it('releaseDeferredPrsAfterDisarm re-enqueues waiting ready worker PR after Dependabot disarm', () => {
    const mergeCalls = [];
    const mockGh = (args) => {
      if (args[0] === 'pr' && args[1] === 'merge') {
        mergeCalls.push(args);
        return '';
      }
      if (args[0] === 'api' && args[1] === 'graphql') {
        const q = args.find((a) => a.startsWith('query=')) || '';
        if (q.includes('pullRequests(')) {
          return JSON.stringify({
            data: {
              repository: {
                mergeQueue: { entries: { totalCount: 0, nodes: [] } },
                pullRequest: { mergeQueueEntry: null },
                pullRequests: {
                  pageInfo: { hasNextPage: false, endCursor: null },
                  nodes: [
                    {
                      number: 910,
                      isDraft: false,
                      baseRefName: 'main',
                      headRefName: 'agent/issue-42',
                      headRefOid: HEAD_SHA,
                      author: { __typename: 'Bot', login: WORKER_BOT_LOGIN.replace(/\[bot\]$/, '') },
                      headRepository: { nameWithOwner: REPO },
                      baseRepository: { nameWithOwner: REPO },
                      labels: { nodes: [] },
                      latestReviews: { nodes: [] },
                      commits: { nodes: [{ commit: { statusCheckRollup: { state: 'SUCCESS' } } }] },
                      mergeQueueEntry: null,
                      autoMergeRequest: null,
                    },
                  ],
                },
              },
            },
          });
        }
        return JSON.stringify({ data: { repository: { pullRequest: { mergeQueueEntry: null } } } });
      }
      const endpoint = args[args.length - 1];
      if (endpoint === `repos/${REPO}/pulls/910`) return JSON.stringify(makeWorkerPr({ number: 910 }));
      if (endpoint === `repos/${REPO}/issues/42`) return JSON.stringify({ number: 42, state: 'open' });
      if (endpoint.startsWith(`repos/${REPO}/pulls/910/files`)) {
        return JSON.stringify([[{ filename: 'app/src/ui/panel.ts', status: 'modified' }]]);
      }
      if (endpoint.startsWith(`repos/${REPO}/pulls/910/reviews`)) return JSON.stringify([[makeApproval()]]);
      if (endpoint.startsWith(`repos/${REPO}/commits/${HEAD_SHA}/check-runs`)) {
        return JSON.stringify([{ check_runs: greenChecks([CHECK_TIER0, CHECK_LLM_REVIEW, ...APP_E2E_CHECKS]) }]);
      }
      throw new Error(`unexpected gh: ${args.join(' ')}`);
    };

    const rel = releaseDeferredPrsAfterDisarm({
      repo: REPO,
      disarmedPrNum: 902,
      disarmedIsDependabot: true,
      enforcedChecks: ENFORCED_BASE,
      execGh: mockGh,
      sleepFn: () => {},
      retryDelaysMs: [0],
    });
    assert.equal(rel.attempted, true);
    assert.deepEqual(rel.released, [910]);
    assert.equal(mergeCalls.length, 1);
    assert.ok(mergeCalls[0].includes('910') && mergeCalls[0].includes('--auto'));
  });

  it('handles worker merge-conflict via notification (deduped) and closes orphan PR when linked issue is closed', () => {
    const conflictDecision = evaluateAutoMerge({
      pr: makeWorkerPr({ mergeable: false, mergeable_state: 'dirty' }),
      files: [{ filename: 'app/src/ui/panel.ts', status: 'modified' }],
      reviews: [],
      checkRuns: [],
      enforcedChecks: ENFORCED_BASE,
      baseMergeQueue: EMPTY_MQ,
    });
    assert.equal(conflictDecision.action, 'merge-conflict');
    assert.equal(conflictDecision.issueNumber, 42);

    // 1. Open issue -> posts restack-conflict comment via runCheckAndMerge
    const ghCalls = [];
    const runConflict = runCheckAndMerge({
      repo: REPO,
      prNum: 901,
      headSha: HEAD_SHA,
      evaluate: () => ({
        decision: conflictDecision,
        mergeArgs: null,
        pr: makeWorkerPr({ mergeable: false, mergeable_state: 'dirty' }),
        baseMergeQueue: EMPTY_MQ,
        armedPrs: [],
        enforcedChecks: ENFORCED_BASE,
      }),
      execGh: (args) => {
        ghCalls.push(args);
        const last = args[args.length - 1];
        if (last === `repos/${REPO}/issues/42`) return JSON.stringify({ number: 42, state: 'open' });
        if (last.startsWith(`repos/${REPO}/issues/42/comments`)) return JSON.stringify([[]]);
        return '';
      },
      sleepFn: () => {},
    });
    assert.equal(runConflict.conflictNotification?.notified, true);
    assert.ok(ghCalls.some((a) => a[0] === 'issue' && a[1] === 'comment' && a[2] === '42'));

    // 2. Dedupe when identical conflict marker was recently posted
    const now = Date.parse('2026-12-18T00:00:00Z');
    const deduped = notifyMergeConflict({
      repo: REPO,
      issueNumber: 42,
      prNum: 901,
      headSha: HEAD_SHA,
      nowMs: now,
      issueState: 'open',
      execGh: (args) => {
        if (args[args.length - 1].startsWith(`repos/${REPO}/issues/42/comments`)) {
          return JSON.stringify([
            [
              {
                user: { type: 'Bot', login: WORKER_BOT_LOGIN },
                created_at: '2026-12-17T23:50:00Z',
                body: `<!-- harness-v3:restack-conflict pr=#901 --> head \`${HEAD_SHA.slice(0, 12)}\``,
              },
            ],
          ]);
        }
        throw new Error(`should not post duplicate comment: ${args.join(' ')}`);
      },
    });
    assert.equal(deduped.notified, false);
    assert.equal(deduped.reason, 'recent-conflict-notified');

    // 3. Closed linked issue -> closes orphan PR cleanly
    const closeCalls = [];
    const orphan = closeOrphanPrIfIssueClosed({
      repo: REPO,
      issueNumber: 42,
      prNum: 901,
      execGh: (args) => {
        closeCalls.push(args);
        if (args[0] === 'api') return JSON.stringify({ number: 42, state: 'closed' });
        return '';
      },
    });
    assert.equal(orphan.closed, true);
    assert.ok(closeCalls.some((a) => a[0] === 'pr' && a[1] === 'close' && a[2] === '901'));
  });
});

describe('auto-merge-gate: native oc-pm APPROVED & check gating', () => {
  it('waits when oc-pm APPROVED is missing or on a stale commit SHA', () => {
    const noReview = evaluateAutoMerge({
      pr: makeWorkerPr(),
      files: [{ filename: 'app/src/ui/panel.ts', status: 'modified' }],
      reviews: [{ id: 1, state: 'APPROVED', commit_id: HEAD_SHA, user: { login: 'pycabbage', type: 'User' } }],
      checkRuns: greenChecks([CHECK_TIER0, ...APP_E2E_CHECKS]),
      enforcedChecks: ENFORCED_BASE,
    });
    assert.equal(noReview.action, 'wait');
    assert.equal(noReview.waitKind, 'review');

    const staleReview = evaluateAutoMerge({
      pr: makeWorkerPr(),
      files: [{ filename: 'app/src/ui/panel.ts', status: 'modified' }],
      reviews: [makeApproval(OLD_SHA)],
      checkRuns: greenChecks([CHECK_TIER0, ...APP_E2E_CHECKS]),
      enforcedChecks: ENFORCED_BASE,
    });
    assert.equal(staleReview.action, 'wait');
    assert.equal(staleReview.waitKind, 'review');
  });

  it('blocks immediately on CHANGES_REQUESTED from oc-pm or trusted operator', () => {
    const res = evaluateAutoMerge({
      pr: makeWorkerPr(),
      files: [{ filename: 'app/src/ui/panel.ts', status: 'modified' }],
      reviews: [makeApproval(HEAD_SHA, REVIEW_BOT_LOGIN, 'CHANGES_REQUESTED', 20)],
      checkRuns: greenChecks([CHECK_TIER0, ...APP_E2E_CHECKS]),
      enforcedChecks: ENFORCED_BASE,
    });
    assert.equal(res.action, 'block');
    assert.match(res.reason, /changes requested/i);
  });

  it('ignores reviews from untrusted external users', () => {
    const summary = summarizeReviews(
      [
        {
          id: 1,
          state: 'CHANGES_REQUESTED',
          commit_id: HEAD_SHA,
          author_association: 'NONE',
          user: { login: 'random', type: 'User' },
        },
      ],
      HEAD_SHA,
    );
    assert.deepEqual(summary, { approvedBy: [], changesRequestedBy: [] });
  });

  it('returns merge-now when all scope-required checks and oc-pm APPROVED pass', () => {
    const res = evaluateAutoMerge({
      pr: makeWorkerPr(),
      files: [{ filename: 'app/src/ui/panel.ts', status: 'modified' }],
      reviews: [makeApproval()],
      checkRuns: greenChecks([CHECK_TIER0, CHECK_LLM_REVIEW, ...APP_E2E_CHECKS, 'CodeQL']),
      enforcedChecks: { hasCodeScanningCodeQl: true, hasMergeQueue: true, requiredContexts: new Set() },
      baseMergeQueue: EMPTY_MQ,
    });
    assert.equal(res.action, 'merge-now');
    assert.equal(res.hasMergeQueue, true);
  });

  it('fails closed when Merge Queue state lookup fails or PR hits 3000-file API cap', () => {
    const mqFail = evaluateAutoMerge({
      pr: makeWorkerPr(),
      files: [{ filename: 'app/src/ui/panel.ts', status: 'modified' }],
      reviews: [makeApproval()],
      checkRuns: greenChecks([CHECK_TIER0, CHECK_LLM_REVIEW, ...APP_E2E_CHECKS]),
      enforcedChecks: ENFORCED_BASE,
      baseMergeQueue: null,
      mergeQueueLookupFailed: true,
    });
    assert.equal(mqFail.action, 'wait');
    assert.equal(mqFail.waitKind, 'lookup');
    assert.equal(autoMergeExitCode(mqFail), 1);

    const capped = evaluateAutoMerge({
      pr: makeWorkerPr({ changed_files: 3000 }),
      files: [{ filename: 'app/src/ui/panel.ts', status: 'modified' }],
      reviews: [makeApproval()],
      checkRuns: greenChecks([CHECK_TIER0, CHECK_LLM_REVIEW, ...APP_E2E_CHECKS]),
      enforcedChecks: ENFORCED_BASE,
      baseMergeQueue: EMPTY_MQ,
    });
    assert.equal(capped.action, 'skip');
    assert.match(capped.reason, /3000/);
  });

  it('evaluateLivePrAutoMerge wires GraphQL Merge Queue lookup and live TST-12 baseline diff from API', () => {
    const mockGh = (args) => {
      if (args[0] === 'api' && args[1] === 'graphql') {
        return JSON.stringify({
          data: {
            repository: {
              mergeQueue: {
                entries: {
                  totalCount: 1,
                  nodes: [
                    {
                      pullRequest: {
                        number: 999,
                        baseRefName: 'main',
                        headRefName: 'dependabot/npm_and_yarn/app/vite-6',
                        author: { __typename: 'Bot', login: 'dependabot' },
                        headRepository: { nameWithOwner: REPO },
                        baseRepository: { nameWithOwner: REPO },
                      },
                    },
                  ],
                },
              },
              pullRequest: { mergeQueueEntry: null },
              pullRequests: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] },
            },
          },
        });
      }
      const endpoint = args[args.length - 1];
      if (endpoint === `repos/${REPO}/pulls/901`) return JSON.stringify(makeWorkerPr());
      if (endpoint.startsWith(`repos/${REPO}/pulls/901/files`)) {
        return JSON.stringify([[{ filename: 'app/src/ui/panel.ts', status: 'modified' }]]);
      }
      if (endpoint.startsWith(`repos/${REPO}/pulls/901/reviews`)) return JSON.stringify([[makeApproval()]]);
      if (endpoint.startsWith(`repos/${REPO}/commits/${HEAD_SHA}/check-runs`)) {
        return JSON.stringify([{ check_runs: greenChecks([CHECK_TIER0, CHECK_LLM_REVIEW, ...APP_E2E_CHECKS]) }]);
      }
      if (endpoint.startsWith(`repos/${REPO}/rules/branches/main`)) {
        return JSON.stringify([[{ type: 'merge_queue' }]]);
      }
      throw new Error(`unexpected gh api: ${args.join(' ')}`);
    };

    const liveMq = evaluateLivePrAutoMerge({ repo: REPO, prNum: 901, headSha: HEAD_SHA, execGh: mockGh });
    assert.equal(liveMq.decision.action, 'wait');
    assert.equal(liveMq.decision.waitKind, 'mq-busy');

    // Baseline diff wiring: loosened baseline.json blocks via live fetch
    const mockGhBaseline = (args) => {
      const endpoint = args[args.length - 1];
      if (endpoint.startsWith(`repos/${REPO}/pulls/901/files`)) {
        return JSON.stringify([[{ filename: PERF_BASELINE_PATH, status: 'modified' }]]);
      }
      if (endpoint.startsWith(`repos/${REPO}/contents/${PERF_BASELINE_PATH}?ref=${OLD_SHA}`)) {
        const b64 = Buffer.from(JSON.stringify({ p1: { bootMs: { absMax: 4000 } } })).toString('base64');
        return JSON.stringify({ encoding: 'base64', content: b64 });
      }
      if (endpoint.startsWith(`repos/${REPO}/contents/${PERF_BASELINE_PATH}?ref=${HEAD_SHA}`)) {
        const b64 = Buffer.from(JSON.stringify({ p1: { bootMs: { absMax: 9000 } } })).toString('base64');
        return JSON.stringify({ encoding: 'base64', content: b64 });
      }
      return mockGh(args);
    };
    const liveRatchet = evaluateLivePrAutoMerge({ repo: REPO, prNum: 901, headSha: HEAD_SHA, execGh: mockGhBaseline });
    assert.equal(liveRatchet.decision.action, 'block');
    assert.match(liveRatchet.decision.reason, /TST-12/);
  });

  it('requires Build Engine & Bundle when lift/ changes', () => {
    const scope = detectPrScope([{ filename: 'lift/crates/ss-interp/src/lib.rs' }]);
    assert.equal(scope.engineChanged, true);
    assert.ok(requiredChecksForScope(scope).includes(CHECK_BUILD_ENGINE));

    const waiting = evaluateAutoMerge({
      pr: makeWorkerPr(),
      files: [{ filename: 'lift/crates/ss-interp/src/lib.rs', status: 'modified' }],
      reviews: [makeApproval()],
      checkRuns: greenChecks([CHECK_TIER0, ...APP_E2E_CHECKS]),
      enforcedChecks: ENFORCED_BASE,
    });
    assert.equal(waiting.action, 'wait');
    assert.ok(waiting.pending.includes(CHECK_BUILD_ENGINE));
  });

  it('arms auto-merge only for enforced pending CodeQL, exempts cancelled matrix placeholders, and uses exact check names', () => {
    const enforcedCodeQl = evaluateAutoMerge({
      pr: makeWorkerPr(),
      files: [{ filename: 'app/src/ui/panel.ts', status: 'modified' }],
      reviews: [makeApproval()],
      checkRuns: [
        ...greenChecks([CHECK_TIER0, ...APP_E2E_CHECKS]),
        { id: 99, name: 'Analyze (javascript-typescript)', status: 'in_progress', conclusion: null },
      ],
      enforcedChecks: { hasCodeScanningCodeQl: true, hasMergeQueue: true, requiredContexts: new Set() },
      baseMergeQueue: EMPTY_MQ,
    });
    assert.equal(enforcedCodeQl.action, 'arm-auto');

    // Non-enforced pending CodeQL (hasCodeScanningCodeQl=false, not in requiredContexts) MUST wait rather than arm-auto
    const nonEnforcedCodeQl = evaluateAutoMerge({
      pr: makeWorkerPr(),
      files: [{ filename: 'app/src/ui/panel.ts', status: 'modified' }],
      reviews: [makeApproval()],
      checkRuns: [
        ...greenChecks([CHECK_TIER0, ...APP_E2E_CHECKS]),
        { id: 99, name: 'Analyze (javascript-typescript)', status: 'in_progress', conclusion: null },
      ],
      enforcedChecks: ENFORCED_BASE,
      baseMergeQueue: EMPTY_MQ,
    });
    assert.equal(nonEnforcedCodeQl.action, 'wait');
    assert.equal(nonEnforcedCodeQl.waitKind, 'checks');

    // Exact check name matching: prefix-spoofed check runs MUST NOT satisfy required checks
    const prefixSpoof = evaluateAutoMerge({
      pr: makeWorkerPr(),
      files: [{ filename: 'app/src/ui/panel.ts', status: 'modified' }],
      reviews: [makeApproval()],
      checkRuns: greenChecks([`${CHECK_TIER0} spoofed`, CHECK_LLM_REVIEW, ...APP_E2E_CHECKS]),
      enforcedChecks: ENFORCED_BASE,
      baseMergeQueue: EMPTY_MQ,
    });
    assert.equal(prefixSpoof.action, 'wait');
    assert.ok(prefixSpoof.pending.includes(CHECK_TIER0));

    // Every required check-name constant MUST match an actual job emitted by live V3 .github/workflows/*.yml
    const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
    const ciYml = readFileSync(join(repoRoot, '.github', 'workflows', 'ci.yml'), 'utf8');
    const revYml = readFileSync(join(repoRoot, '.github', 'workflows', 'review.yml'), 'utf8');
    assert.ok(ciYml.includes(`name: ${CHECK_TIER0}`), `missing ${CHECK_TIER0} in ci.yml`);
    assert.ok(ciYml.includes(`name: ${CHECK_PERF_GATE}`), `missing ${CHECK_PERF_GATE} in ci.yml`);
    assert.ok(ciYml.includes(`name: ${CHECK_BUILD_ENGINE}`), `missing ${CHECK_BUILD_ENGINE} in ci.yml`);
    assert.ok(APP_E2E_CHECKS.includes(CHECK_PERF_GATE), 'APP_E2E_CHECKS must include Perf Gate');
    assert.ok(ENGINE_E2E_CHECKS.includes(CHECK_PERF_GATE), 'ENGINE_E2E_CHECKS must include Perf Gate');
    for (const shardCheck of TIER1_E2E_CHECKS) {
      const m = /^Tier-1 E2E \(([^)]+)\)$/.exec(shardCheck);
      assert.ok(m && ciYml.includes(`name: ${m[1]}`), `missing E2E shard ${shardCheck} in ci.yml`);
    }
    for (const depJob of [
      CHECK_RESOLVE_DEPENDABOT_ENGINE,
      CHECK_BUILD_DEPENDABOT_ENGINE,
      CHECK_BUNDLE_DEPENDABOT_ENGINE,
      CHECK_VERIFY_DEPENDABOT_ENGINE,
    ]) {
      assert.ok(ciYml.includes(`name: ${depJob}`), `missing ${depJob} in ci.yml`);
    }
    assert.ok(revYml.includes(`name: ${CHECK_LLM_REVIEW}`), `missing ${CHECK_LLM_REVIEW} in review.yml`);

    // Narrowed E2E scope: pure spec/bridge/docs/guard/non-CI harness diffs require Tier-0 + LLM Review only (zero browser E2E);
    // runtime/app/e2e/perf-gate/boot-check/smoke AND all CI-executed Tier-1/deploy harness scripts still require all 11 sharded Tier-1 E2E checks + Perf Gate.
    for (const fastPath of [
      'docs/HARNESS_V3.md',
      'pm-work/project-bridge/src/index.ts',
      'spec/bridge/github.test.mjs',
      'spec/ci/workflows.test.mjs',
      'spec/harness/auto-merge.test.mjs',
      'guard/scan.sh',
      'tools/harness/diff-review.mjs',
      'tools/harness/llm-review.mjs',
      'tools/harness/worker/route.mjs',
      'tools/harness/pm/index.mjs',
    ]) {
      const s = detectPrScope([{ filename: fastPath }]);
      assert.deepEqual(s, { engineChanged: false, appOrHarnessChanged: false }, `${fastPath} must stay Tier-0 only`);
      assert.deepEqual(requiredChecksForScope(s), [CHECK_TIER0, CHECK_LLM_REVIEW]);
    }
    for (const runtimePath of [
      'app/src/ui/panel.ts',
      'tools/e2e/scenarios/page/html-title.mjs',
      'tools/perf-gate/run.mjs',
      'tools/boot-check/boot-bundle.mjs',
      'tools/smoke/welcome-flow.mjs',
      'tools/harness/setup-trusted-ref.sh',
      'tools/harness/read-endpoint.mjs',
      'tools/harness/verify-deploy-head.sh',
      'tools/harness/post-deploy-check.sh',
      'tools/harness/ci-plan.sh',
      'tools/harness/merge-gate.sh',
      'tools/harness/verify-push-merge-group.sh',
      'tools/harness/run-dependabot-tier0.sh',
    ]) {
      const s = detectPrScope([{ filename: runtimePath }]);
      assert.equal(s.appOrHarnessChanged, true, `${runtimePath} must require Tier-1 E2E + Perf Gate`);
      assert.ok(requiredChecksForScope(s).includes(CHECK_PERF_GATE));
      assert.ok(requiredChecksForScope(s).includes(TIER1_E2E_CHECKS[0]));
    }

    // Strict sharded E2E check matching: missing any shard (10/11) MUST wait; no legacy fallback (L-103/L-108).
    const shardedPartial = evaluateAutoMerge({
      pr: makeWorkerPr(),
      files: [{ filename: 'app/src/ui/panel.ts', status: 'modified' }],
      reviews: [makeApproval()],
      checkRuns: greenChecks([CHECK_TIER0, CHECK_LLM_REVIEW, ...TIER1_E2E_CHECKS.slice(0, -1), CHECK_PERF_GATE]),
      enforcedChecks: ENFORCED_BASE,
      baseMergeQueue: EMPTY_MQ,
    });
    assert.equal(shardedPartial.action, 'wait');
    assert.ok(shardedPartial.pending.includes(TIER1_E2E_CHECKS.at(-1)));

    // Failing github-actions LLM review check is tolerated once oc-pm APPROVED HEAD; spoofed app slug still blocks
    assert.equal(isLlmReviewCheck(CHECK_LLM_REVIEW, { app: { slug: 'github-actions' } }), true);
    assert.equal(isLlmReviewCheck(CHECK_LLM_REVIEW, { app: { slug: 'other-app' } }), false);
    const toleratedLlmFail = evaluateAutoMerge({
      pr: makeWorkerPr(),
      files: [{ filename: 'app/src/ui/panel.ts', status: 'modified' }],
      reviews: [makeApproval()],
      checkRuns: [
        ...greenChecks([CHECK_TIER0, ...APP_E2E_CHECKS]),
        {
          id: 115,
          name: CHECK_LLM_REVIEW,
          status: 'completed',
          conclusion: 'failure',
          app: { slug: 'github-actions' },
        },
      ],
      enforcedChecks: ENFORCED_BASE,
      baseMergeQueue: EMPTY_MQ,
    });
    assert.equal(toleratedLlmFail.action, 'merge-now');
    const spoofedLlmFail = evaluateAutoMerge({
      pr: makeWorkerPr(),
      files: [{ filename: 'app/src/ui/panel.ts', status: 'modified' }],
      reviews: [makeApproval()],
      checkRuns: [
        ...greenChecks([CHECK_TIER0, ...APP_E2E_CHECKS]),
        {
          id: 116,
          name: CHECK_LLM_REVIEW,
          status: 'completed',
          conclusion: 'failure',
          app: { slug: 'other-app' },
        },
      ],
      enforcedChecks: ENFORCED_BASE,
      baseMergeQueue: EMPTY_MQ,
    });
    assert.equal(spoofedLlmFail.action, 'block');

    // Pending CodeQL is settleable when enforcedChecks === null (V2 parity)
    const nullEnforcedCodeQl = evaluateAutoMerge({
      pr: makeWorkerPr(),
      files: [{ filename: 'app/src/ui/panel.ts', status: 'modified' }],
      reviews: [makeApproval()],
      checkRuns: [
        ...greenChecks([CHECK_TIER0, CHECK_LLM_REVIEW, ...APP_E2E_CHECKS]),
        { id: 117, name: 'Analyze (javascript-typescript)', status: 'in_progress', conclusion: null },
      ],
      enforcedChecks: null,
      baseMergeQueue: EMPTY_MQ,
    });
    assert.equal(nullEnforcedCodeQl.action, 'wait');
    assert.equal(nullEnforcedCodeQl.settleable, true);

    // fetchSinglePrMergeQueueEntry fails closed when GraphQL response omits data.repository
    assert.throws(
      () => fetchSinglePrMergeQueueEntry(REPO, 901, () => JSON.stringify({ data: {} })),
      /returned no repository data/,
    );

    // Cancelled unexpanded matrix placeholder check is exempt unless required; real cancelled checks still block
    const placeholderRun = {
      id: 120,
      name: 'Tier-1 E2E (${{ matrix.name }})',
      status: 'completed',
      conclusion: 'cancelled',
    };
    assert.equal(isCancelledMatrixPlaceholderCheck(placeholderRun.name, placeholderRun, ENFORCED_BASE), true);
    assert.equal(
      isCancelledMatrixPlaceholderCheck(placeholderRun.name, placeholderRun, {
        ...ENFORCED_BASE,
        requiredContexts: new Set([placeholderRun.name]),
      }),
      false,
    );
    assert.equal(
      isCancelledMatrixPlaceholderCheck(
        'Tier-1 E2E (smoke-dpr1)',
        { id: 121, name: 'Tier-1 E2E (smoke-dpr1)', status: 'completed', conclusion: 'cancelled' },
        ENFORCED_BASE,
      ),
      false,
    );
    const withPlaceholder = evaluateAutoMerge({
      pr: makeWorkerPr(),
      files: [{ filename: 'app/src/ui/panel.ts', status: 'modified' }],
      reviews: [makeApproval()],
      checkRuns: [...greenChecks([CHECK_TIER0, CHECK_LLM_REVIEW, ...APP_E2E_CHECKS]), placeholderRun],
      enforcedChecks: ENFORCED_BASE,
      baseMergeQueue: EMPTY_MQ,
    });
    assert.equal(withPlaceholder.action, 'merge-now');

    const realCancelled = evaluateAutoMerge({
      pr: makeWorkerPr(),
      files: [{ filename: 'app/src/ui/panel.ts', status: 'modified' }],
      reviews: [makeApproval()],
      checkRuns: [
        ...greenChecks([CHECK_TIER0, CHECK_LLM_REVIEW, ...APP_E2E_CHECKS]),
        { id: 122, name: 'Extra Check', status: 'completed', conclusion: 'cancelled' },
      ],
      enforcedChecks: ENFORCED_BASE,
      baseMergeQueue: EMPTY_MQ,
    });
    assert.equal(realCancelled.action, 'block');
    assert.match(realCancelled.reason, /Extra Check=cancelled/);

    // Dependabot external workflow selection matches Path B dispatch.yml (which calls ci.yml via workflow_call)
    assert.deepEqual(dependabotExternalWorkflows({ appOrHarnessChanged: false, engineChanged: false }), []);
    assert.deepEqual(dependabotExternalWorkflows({ appOrHarnessChanged: true, engineChanged: false }), [
      'dispatch.yml',
    ]);
    assert.deepEqual(dependabotExternalWorkflows({ appOrHarnessChanged: true, engineChanged: true }), ['dispatch.yml']);
  });

  it('enforces Dependabot allowlist and bidirectional Merge Queue isolation', () => {
    assert.equal(isDependabotPr(makeDependabotPr()), true);
    assert.equal(isDependabotAllowedFiles([{ filename: 'app/package-lock.json', status: 'modified' }]), true);
    assert.equal(isDependabotAllowedFiles([{ filename: 'app/src/main.ts', status: 'modified' }]), false);

    // Dependabot waits when MQ has non-dependabot traffic
    const depChecks = [CHECK_TIER0, ...APP_E2E_CHECKS];
    const depWait = evaluateAutoMerge({
      pr: makeDependabotPr(),
      files: [{ filename: 'app/package-lock.json', status: 'modified' }],
      reviews: [makeApproval()],
      checkRuns: greenChecks([CHECK_TIER0, 'CodeQL']),
      externalCheckRuns: greenChecks(depChecks),
      enforcedChecks: ENFORCED_BASE,
      baseMergeQueue: {
        totalCount: 1,
        armedCount: 0,
        hasDependabot: false,
        hasArmedDependabot: false,
        truncated: false,
      },
    });
    assert.equal(depWait.action, 'wait');
    assert.equal(depWait.waitKind, 'mq-busy');

    // Dependabot MUST wait when head checks pass but external runs are missing (L-110/L-128)
    const depMissingExternal = evaluateAutoMerge({
      pr: makeDependabotPr(),
      files: [{ filename: 'lift/Cargo.lock', status: 'modified' }],
      reviews: [makeApproval()],
      checkRuns: greenChecks([CHECK_TIER0, CHECK_BUILD_ENGINE, ...APP_E2E_CHECKS, 'CodeQL']),
      externalCheckRuns: [],
      enforcedChecks: ENFORCED_BASE,
      baseMergeQueue: EMPTY_MQ,
    });
    assert.equal(depMissingExternal.action, 'wait');
    assert.ok(depMissingExternal.pending.includes(CHECK_VERIFY_DEPENDABOT_ENGINE));

    // Dependabot merges when both head Tier-0 and external Dependabot engine + E2E jobs pass (Analyze satisfies CodeQL)
    const depAllGreen = evaluateAutoMerge({
      pr: makeDependabotPr(),
      files: [{ filename: 'lift/Cargo.lock', status: 'modified' }],
      reviews: [makeApproval()],
      checkRuns: greenChecks([CHECK_TIER0, 'Analyze (rust)']),
      externalCheckRuns: greenChecks([
        CHECK_TIER0,
        CHECK_RESOLVE_DEPENDABOT_ENGINE,
        CHECK_BUILD_DEPENDABOT_ENGINE,
        CHECK_BUNDLE_DEPENDABOT_ENGINE,
        CHECK_VERIFY_DEPENDABOT_ENGINE,
        ...ENGINE_E2E_CHECKS,
      ]),
      enforcedChecks: { hasCodeScanningCodeQl: true, hasMergeQueue: true, requiredContexts: new Set() },
      baseMergeQueue: EMPTY_MQ,
    });
    assert.equal(depAllGreen.action, 'merge-now');

    // #1378 catch-22: ruleset requires 0 approvals and review.yml skips Dependabot, so an allowlisted Dependabot
    // PR with NO oc-pm review merges on trusted dependabot-ci alone; worker PRs still wait for oc-pm APPROVED.
    const appDepExternal = greenChecks([CHECK_TIER0, ...APP_E2E_CHECKS]);
    const depNoReview = evaluateAutoMerge({
      pr: makeDependabotPr(),
      files: [{ filename: 'app/package-lock.json', status: 'modified' }],
      reviews: [],
      checkRuns: greenChecks([CHECK_TIER0, 'CodeQL']),
      externalCheckRuns: appDepExternal,
      enforcedChecks: ENFORCED_BASE,
      baseMergeQueue: EMPTY_MQ,
    });
    assert.equal(depNoReview.action, 'merge-now', depNoReview.reason);
    assert.match(depNoReview.reason, /trusted dependabot-ci/);
    const depNoReviewNoCi = evaluateAutoMerge({
      pr: makeDependabotPr(),
      files: [{ filename: 'app/package-lock.json', status: 'modified' }],
      reviews: [],
      checkRuns: greenChecks([CHECK_TIER0, 'CodeQL']),
      externalCheckRuns: [],
      enforcedChecks: ENFORCED_BASE,
      baseMergeQueue: EMPTY_MQ,
    });
    assert.equal(depNoReviewNoCi.action, 'wait');
    assert.equal(depNoReviewNoCi.waitKind, 'checks');
    assert.ok(!depNoReviewNoCi.pending.includes(CHECK_LLM_REVIEW));
    const depChangesRequested = evaluateAutoMerge({
      pr: makeDependabotPr(),
      files: [{ filename: 'app/package-lock.json', status: 'modified' }],
      reviews: [makeApproval(HEAD_SHA, REVIEW_BOT_LOGIN, 'CHANGES_REQUESTED')],
      checkRuns: greenChecks([CHECK_TIER0, 'CodeQL']),
      externalCheckRuns: appDepExternal,
      enforcedChecks: ENFORCED_BASE,
      baseMergeQueue: EMPTY_MQ,
    });
    assert.equal(depChangesRequested.action, 'block');
    const depDisallowed = evaluateAutoMerge({
      pr: makeDependabotPr(),
      files: [{ filename: 'app/src/main.ts', status: 'modified' }],
      reviews: [],
      checkRuns: greenChecks([CHECK_TIER0, 'CodeQL']),
      externalCheckRuns: appDepExternal,
      enforcedChecks: ENFORCED_BASE,
      baseMergeQueue: EMPTY_MQ,
    });
    assert.equal(depDisallowed.action, 'skip');
    assert.equal(depDisallowed.hold, true);
    const workerNoReview = evaluateAutoMerge({
      pr: makeWorkerPr(),
      files: [{ filename: 'app/src/ui/panel.ts', status: 'modified' }],
      reviews: [],
      checkRuns: greenChecks([CHECK_TIER0, CHECK_LLM_REVIEW, ...APP_E2E_CHECKS]),
      enforcedChecks: ENFORCED_BASE,
      baseMergeQueue: EMPTY_MQ,
    });
    assert.equal(workerNoReview.action, 'wait');
    assert.equal(workerNoReview.waitKind, 'review');

    // Fail closed: per-status API errors in fetchDependabotExternalCheckRuns MUST propagate (never silently drop a failed/in_progress status)
    assert.throws(
      () =>
        fetchDependabotExternalCheckRuns(
          REPO,
          makeDependabotPr(),
          [{ filename: 'app/package-lock.json', status: 'modified' }],
          902,
          HEAD_SHA,
          (args) => {
            const url = args[args.length - 1];
            if (url.includes('status=failure')) throw new Error('HTTP 502 Bad Gateway');
            return JSON.stringify([{ workflow_runs: [] }]);
          },
        ),
      /502 Bad Gateway/,
    );

    // matchesDependabotRunTitle requires whole-token #N and V3 dispatch.yml target=dependabot-ci + head_sha
    const runTitle = `dispatch #902 <!-- harness-v3:dispatch {"target":"dependabot-ci","pr":902,"head_sha":"${HEAD_SHA}","idempotency_key":"dep:902:1"} -->`;
    const recheckTitle = `dispatch #902 <!-- harness-v3:dispatch {"target":"dependabot-ci","pr":902,"head_sha":"${HEAD_SHA}","reason":"recheck","idempotency_key":"dep:902:2"} -->`;
    assert.equal(matchesDependabotRunTitle(runTitle, 902, HEAD_SHA), true);
    assert.equal(matchesDependabotRunTitle(recheckTitle, 902, HEAD_SHA), true);
    assert.equal(
      matchesDependabotRunTitle(
        `dispatch #9021 <!-- harness-v3:dispatch {"target":"dependabot-ci","pr":9021,"head_sha":"${HEAD_SHA}","idempotency_key":"dep:9021:1"} -->`,
        902,
        HEAD_SHA,
      ),
      false,
    );
    assert.equal(matchesDependabotRunTitle(`unrelated comment #902 ${HEAD_SHA.slice(0, 12)}`, 902, HEAD_SHA), false);

    // selectDependabotExternalRunJobs normalizes workflow_call `dependabot-ci / ` job prefix and skips no-op rechecks
    const keptSuccessJobs = selectDependabotExternalRunJobs(
      [
        { id: 100, display_title: runTitle, status: 'completed', conclusion: 'success' },
        { id: 200, display_title: recheckTitle, status: 'completed', conclusion: 'success' },
      ],
      (run) =>
        run.id === 200
          ? [{ id: 9001, name: `dependabot-ci / ${CHECK_TIER0}`, status: 'completed', conclusion: 'skipped' }]
          : [{ id: 1001, name: `dependabot-ci / ${CHECK_TIER0}`, status: 'completed', conclusion: 'success' }],
    );
    assert.equal(keptSuccessJobs.length, 1);
    assert.equal(keptSuccessJobs[0].id, 1001);
    assert.equal(keptSuccessJobs[0].name, CHECK_TIER0);
    assert.equal(keptSuccessJobs[0].conclusion, 'success');

    const keptAcrossInProgressNoop = selectDependabotExternalRunJobs(
      [
        { id: 100, display_title: runTitle, status: 'completed', conclusion: 'success' },
        { id: 250, display_title: recheckTitle, status: 'in_progress', conclusion: null },
      ],
      (run) =>
        run.id === 250
          ? [{ id: 9050, name: CHECK_TIER0, status: 'completed', conclusion: 'skipped' }]
          : [{ id: 1001, name: CHECK_TIER0, status: 'completed', conclusion: 'success' }],
    );
    assert.equal(keptAcrossInProgressNoop.length, 1);
    assert.equal(keptAcrossInProgressNoop[0].id, 1001);
    assert.equal(keptAcrossInProgressNoop[0].conclusion, 'success');

    // Queued/pending recheck with 0 jobs created yet ALSO falls through to earlier completed run (and returns [] when none exists)
    const keptAcrossQueuedEmptyRecheck = selectDependabotExternalRunJobs(
      [
        { id: 100, display_title: runTitle, status: 'completed', conclusion: 'success' },
        { id: 255, display_title: recheckTitle, status: 'queued', conclusion: null },
      ],
      (run) => (run.id === 255 ? [] : [{ id: 1001, name: CHECK_TIER0, status: 'completed', conclusion: 'success' }]),
    );
    assert.equal(keptAcrossQueuedEmptyRecheck.length, 1);
    assert.equal(keptAcrossQueuedEmptyRecheck[0].id, 1001);
    assert.deepEqual(
      selectDependabotExternalRunJobs(
        [{ id: 255, display_title: recheckTitle, status: 'queued', conclusion: null }],
        () => [],
      ),
      [],
    );

    // Genuine in-progress recheck with a running job (conclusion: null) MUST NOT be skipped
    const activeInProgressRecheck = selectDependabotExternalRunJobs(
      [
        { id: 100, display_title: runTitle, status: 'completed', conclusion: 'success' },
        { id: 260, display_title: recheckTitle, status: 'in_progress', conclusion: null },
      ],
      (run) =>
        run.id === 260
          ? [{ id: 9060, name: CHECK_TIER0, status: 'in_progress', conclusion: null }]
          : [{ id: 1001, name: CHECK_TIER0, status: 'completed', conclusion: 'success' }],
    );
    assert.equal(activeInProgressRecheck.length, 1);
    assert.equal(activeInProgressRecheck[0].id, 9060);
    assert.equal(activeInProgressRecheck[0].status, 'in_progress');

    // selectDependabotExternalRunJobs synthesizes a failing check when newest run fails with 0 failing job rows (e.g. startup_failure)
    const synthFailJobs = selectDependabotExternalRunJobs(
      [
        { id: 100, display_title: runTitle, status: 'completed', conclusion: 'success' },
        { id: 300, name: 'App CI', display_title: runTitle, status: 'completed', conclusion: 'startup_failure' },
      ],
      (run) => (run.id === 300 ? [] : [{ id: 1001, name: CHECK_TIER0, status: 'completed', conclusion: 'success' }]),
    );
    assert.equal(synthFailJobs.length, 1);
    assert.equal(synthFailJobs[0].conclusion, 'startup_failure');
    const blockedByStartupFailure = evaluateAutoMerge({
      pr: makeDependabotPr(),
      files: [{ filename: 'app/package-lock.json', status: 'modified' }],
      reviews: [makeApproval()],
      checkRuns: greenChecks([CHECK_TIER0, 'CodeQL']),
      externalCheckRuns: synthFailJobs,
      enforcedChecks: ENFORCED_BASE,
      baseMergeQueue: EMPTY_MQ,
    });
    assert.equal(blockedByStartupFailure.action, 'block');
    assert.match(blockedByStartupFailure.reason, /startup_failure/);

    // Armed PR disarming: blocks, merge-conflicts, AND human-merge holds (do-not-merge, HRN-01, review-gate, non-worker tools/e2e, 3000-file cap)
    const armedBlockedPr = makeWorkerPr({ auto_merge: { enabled_at: '2026-12-17T00:00:00Z' }, mergeQueueEntry: null });
    assert.equal(shouldDisarmArmedPr({ action: 'block', reason: 'failing check' }, armedBlockedPr, EMPTY_MQ), true);
    // When MQ GraphQL lookup fails (mergeQueueEntry is undefined), an armed PR with a skip-hold decision MUST still be disarmed
    const armedUnknownMqPr = makeWorkerPr({
      labels: [{ name: 'do-not-merge' }],
      auto_merge: { enabled_at: '2026-12-17T00:00:00Z' },
    });
    assert.equal(armedUnknownMqPr.mergeQueueEntry, undefined);
    const holdDecision = evaluateAutoMerge({
      pr: armedUnknownMqPr,
      files: [{ filename: 'app/src/ui/panel.ts', status: 'modified' }],
      reviews: [makeApproval()],
      checkRuns: greenChecks([CHECK_TIER0, CHECK_LLM_REVIEW, ...APP_E2E_CHECKS]),
      enforcedChecks: ENFORCED_BASE,
      baseMergeQueue: null,
      mergeQueueLookupFailed: true,
    });
    assert.equal(holdDecision.action, 'skip');
    assert.equal(holdDecision.hold, true);
    assert.equal(shouldDisarmArmedPr(holdDecision, armedUnknownMqPr, null), true);
    // Known non-null mergeQueueEntry (already in MQ) is NOT disarmed
    assert.equal(
      shouldDisarmArmedPr(holdDecision, { ...armedUnknownMqPr, mergeQueueEntry: { id: 'MQE_1' } }, null),
      false,
    );

    // Live runCheckAndMerge disarms an armed PR with do-not-merge even when MQ GraphQL lookup fails
    const outageDisarmCalls = [];
    const outageRun = runCheckAndMerge({
      repo: REPO,
      prNum: 901,
      headSha: HEAD_SHA,
      sleepFn: () => {},
      execGh: (args) => {
        if (args[0] === 'pr' && args.includes('--disable-auto')) {
          outageDisarmCalls.push(args);
          return '';
        }
        if (args[0] === 'api' && args[1] === 'graphql') {
          throw new Error('HTTP 502 mergeQueue outage');
        }
        const endpoint = args[args.length - 1];
        if (endpoint === `repos/${REPO}/pulls/901`) return JSON.stringify(armedUnknownMqPr);
        if (endpoint.startsWith(`repos/${REPO}/pulls/901/files`)) {
          return JSON.stringify([[{ filename: 'app/src/ui/panel.ts', status: 'modified' }]]);
        }
        if (endpoint.startsWith(`repos/${REPO}/pulls/901/reviews`)) return JSON.stringify([[makeApproval()]]);
        if (endpoint.startsWith(`repos/${REPO}/commits/${HEAD_SHA}/check-runs`)) {
          return JSON.stringify([{ check_runs: greenChecks([CHECK_TIER0, CHECK_LLM_REVIEW, ...APP_E2E_CHECKS]) }]);
        }
        if (endpoint.startsWith(`repos/${REPO}/rules/branches/main`)) {
          return JSON.stringify([[{ type: 'merge_queue' }]]);
        }
        throw new Error(`unexpected gh: ${args.join(' ')}`);
      },
    });
    assert.equal(outageRun.decision.action, 'skip');
    assert.equal(outageRun.decision.hold, true);
    assert.equal(outageRun.autoMergeDisarm?.disarmed, true);
    assert.equal(outageDisarmCalls.length, 1);

    const holdCases = [
      {
        label: 'do-not-merge label',
        pr: makeWorkerPr({ labels: [{ name: 'do-not-merge' }], auto_merge: { enabled_at: '2026-12-17T00:00:00Z' } }),
        files: [{ filename: 'app/src/ui/panel.ts', status: 'modified' }],
      },
      {
        label: 'HRN-01 locked path',
        pr: armedBlockedPr,
        files: [{ filename: 'tools/harness/constants.mjs', status: 'modified' }],
      },
      {
        label: 'review-gate file',
        pr: armedBlockedPr,
        files: [{ filename: 'ci/artifacts.lock', status: 'modified' }],
      },
      {
        label: 'non-worker tools/e2e/ with auto-merge label',
        pr: makeWorkerPr({
          user: { login: 'pycabbage', type: 'User' },
          head: { ref: 'feat/e2e', sha: HEAD_SHA, repo: { full_name: REPO } },
          labels: [{ name: 'auto-merge' }],
          auto_merge: { enabled_at: '2026-12-17T00:00:00Z' },
        }),
        files: [{ filename: 'tools/e2e/scenarios/plugins/sytrus.mjs', status: 'modified' }],
      },
      {
        label: '3000-file cap',
        pr: makeWorkerPr({ changed_files: 3000, auto_merge: { enabled_at: '2026-12-17T00:00:00Z' } }),
        files: [{ filename: 'app/src/ui/panel.ts', status: 'modified' }],
      },
    ];
    for (const hc of holdCases) {
      const dec = evaluateAutoMerge({
        pr: hc.pr,
        files: hc.files,
        reviews: [makeApproval()],
        checkRuns: greenChecks([CHECK_TIER0, CHECK_LLM_REVIEW, ...APP_E2E_CHECKS]),
        enforcedChecks: ENFORCED_BASE,
        baseMergeQueue: EMPTY_MQ,
      });
      assert.equal(dec.action, 'skip', `${hc.label} must evaluate to skip`);
      assert.equal(
        shouldDisarmArmedPr(dec, { ...hc.pr, mergeQueueEntry: null }, EMPTY_MQ),
        true,
        `${hc.label} must disarm armed PR`,
      );
    }
    // An operator-armed non-worker PR without the `auto-merge` label and without `do-not-merge` is outside harness
    // auto-merge scope (skip without hold=true), so the harness leaves operator auto-merge untouched; adding
    // `do-not-merge` or the `auto-merge` label brings it under hold disarm.
    const humanArmedPr = makeWorkerPr({
      user: { login: 'pycabbage', type: 'User' },
      head: { ref: 'v3/harness-scripts', sha: HEAD_SHA, repo: { full_name: REPO } },
      labels: [],
      auto_merge: { enabled_at: '2026-12-17T00:00:00Z' },
      mergeQueueEntry: null,
    });
    const humanSkip = evaluateAutoMerge({
      pr: humanArmedPr,
      files: [{ filename: 'tools/harness/constants.mjs', status: 'modified' }],
      reviews: [makeApproval()],
      checkRuns: greenChecks([CHECK_TIER0, CHECK_LLM_REVIEW, ...APP_E2E_CHECKS]),
      enforcedChecks: ENFORCED_BASE,
      baseMergeQueue: EMPTY_MQ,
    });
    assert.equal(humanSkip.action, 'skip');
    assert.equal(shouldDisarmArmedPr(humanSkip, humanArmedPr, EMPTY_MQ), false);
    const disarmCalls = [];
    const disarmed = disarmStaleAutoMerge({
      repo: REPO,
      prNum: 901,
      execGh: (args) => {
        disarmCalls.push(args);
        return '';
      },
    });
    assert.equal(disarmed.disarmed, true);
    assert.ok(disarmCalls[0].includes('--disable-auto'));

    const recDisarms = [];
    const rec = reconcileStaleArmedPrs({
      repo: REPO,
      armedPrs: [{ number: 901, headSha: HEAD_SHA, isDependabot: false }],
      enforcedChecks: ENFORCED_BASE,
      rawMergeQueue: { entries: { totalCount: 0, nodes: [] } },
      openPrs: [],
      execGh: (args) => {
        if (args[0] === 'pr' && args.includes('--disable-auto')) {
          recDisarms.push(args);
          return '';
        }
        if (args[0] === 'api' && args[1] === 'graphql') {
          return JSON.stringify({ data: { repository: { pullRequest: { mergeQueueEntry: null } } } });
        }
        const endpoint = args[args.length - 1];
        if (endpoint === `repos/${REPO}/pulls/901`) return JSON.stringify(armedBlockedPr);
        if (endpoint.startsWith(`repos/${REPO}/pulls/901/files`)) {
          return JSON.stringify([[{ filename: 'app/src/ui/panel.ts', status: 'modified' }]]);
        }
        if (endpoint.startsWith(`repos/${REPO}/pulls/901/reviews`)) {
          return JSON.stringify([[makeApproval(HEAD_SHA, REVIEW_BOT_LOGIN, 'CHANGES_REQUESTED', 50)]]);
        }
        if (endpoint.startsWith(`repos/${REPO}/commits/${HEAD_SHA}/check-runs`)) {
          return JSON.stringify([{ check_runs: greenChecks([CHECK_TIER0, ...APP_E2E_CHECKS]) }]);
        }
        throw new Error(`unexpected gh: ${args.join(' ')}`);
      },
    });
    assert.equal(rec.disarmedNumbers.has(901), true);
    assert.equal(recDisarms.length, 1);

    // dependabot-pr.mjs V3 payload validation (dispatch.mjs validates the issue_comment marker)
    const depPayloadOk = validateDependabotPrPayload({
      pr: makeDependabotPr({ changed_files: 1 }),
      files: [{ filename: 'app/package-lock.json', status: 'modified' }],
      repo: REPO,
      expectedSha: HEAD_SHA,
      mode: 'run',
    });
    assert.equal(depPayloadOk.ok, true);
    assert.equal(depPayloadOk.appOrHarnessChanged, true);

    // Worker PR waits when MQ has a Dependabot entry
    const workerWait = evaluateAutoMerge({
      pr: makeWorkerPr(),
      files: [{ filename: 'app/src/ui/panel.ts', status: 'modified' }],
      reviews: [makeApproval()],
      checkRuns: greenChecks([CHECK_TIER0, ...APP_E2E_CHECKS, 'CodeQL']),
      enforcedChecks: ENFORCED_BASE,
      baseMergeQueue: {
        totalCount: 1,
        armedCount: 0,
        hasDependabot: true,
        hasArmedDependabot: false,
        truncated: false,
      },
    });
    assert.equal(workerWait.action, 'wait');
    assert.equal(workerWait.waitKind, 'mq-busy');
  });

  it('builds merge args, retries transient failures, and handles race conditions cleanly', () => {
    assert.deepEqual(
      buildMergeCommandArgs({ prNum: 42, repo: REPO, headSha: HEAD_SHA, action: 'merge-now', hasMergeQueue: true }),
      ['pr', 'merge', '42', '--repo', REPO, '--auto', '--merge', '--match-head-commit', HEAD_SHA],
    );
    assert.equal(autoMergeExitCode({ action: 'wait', waitKind: 'lookup' }), 1);
    assert.equal(autoMergeExitCode({ action: 'wait', waitKind: 'checks' }), 0);

    let calls = 0;
    const retryRes = executeMergeWithRetry({
      mergeArgs: ['pr', 'merge', '42', '--auto'],
      retryDelaysMs: [0, 0],
      sleepFn: () => {},
      execGh: () => {
        calls += 1;
        if (calls === 1) throw new Error('temporary 502');
        return 'ok';
      },
    });
    assert.equal(retryRes.ok, true);
    assert.equal(retryRes.status, 'queued-or-armed');
    assert.equal(retryRes.attempts, 2);

    const alreadyQueued = executeMergeWithRetry({
      mergeArgs: ['pr', 'merge', '42', '--auto'],
      retryDelaysMs: [0],
      sleepFn: () => {},
      execGh: () => {
        throw new Error('Pull request is already in the merge queue');
      },
    });
    assert.equal(alreadyQueued.status, 'already-queued-or-armed');

    const rules = extractEnforcedBranchChecks([
      { type: 'code_scanning', parameters: { code_scanning_tools: [{ tool: 'CodeQL' }] } },
      { type: 'merge_queue' },
      { type: 'required_status_checks', parameters: { required_status_checks: [{ context: CHECK_TIER0 }] } },
    ]);
    assert.equal(rules.hasCodeScanningCodeQl, true);
    assert.equal(rules.hasMergeQueue, true);
    assert.equal(rules.requiredContexts.has(CHECK_TIER0), true);
  });

  it('Bug 2 (#1443): detects CodeQL ruleset split-brain (PR #2559 class), disarms armed PR, bounces worker once per SHA, and ignores non-blocking warnings', () => {
    // 1. Ruleset threshold matching: alert #280 (error + medium) blocks; alert #279 (warning + medium) does NOT block
    const rules28476868 = extractEnforcedBranchChecks([
      {
        type: 'code_scanning',
        parameters: {
          code_scanning_tools: [
            { tool: 'CodeQL', alerts_threshold: 'errors', security_alerts_threshold: 'high_or_higher' },
          ],
        },
      },
      { type: 'merge_queue' },
    ]);
    assert.deepEqual(rules28476868.codeQlTool, {
      alertsThreshold: 'errors',
      securityAlertsThreshold: 'high_or_higher',
    });
    const alert280 = {
      number: 280,
      state: 'open',
      rule: {
        id: 'js/bad-code-sanitization',
        description: 'Improper code sanitization',
        severity: 'error',
        security_severity_level: 'medium',
      },
      most_recent_instance: {
        location: { path: 'tools/e2e/scenarios/file/export-mp3.mjs', start_line: 50 },
        message: { text: 'Code construction depends on an improperly sanitized value.' },
      },
      html_url: `https://github.com/${REPO}/security/code-scanning/280`,
    };
    const alert279 = {
      number: 279,
      state: 'open',
      rule: {
        id: 'js/shell-command-injection-from-environment',
        description: 'Shell command built from environment values',
        severity: 'warning',
        security_severity_level: 'medium',
      },
      most_recent_instance: {
        location: { path: 'spec/ci/workflows.test.mjs', start_line: 10 },
        message: { text: 'warn' },
      },
    };
    assert.equal(isCodeQlAlertBlocking(alert280, rules28476868.codeQlTool), true);
    assert.equal(isCodeQlAlertBlocking(alert279, rules28476868.codeQlTool), false);
    assert.equal(isCodeQlAlertBlocking({ ...alert280, state: 'fixed' }, rules28476868.codeQlTool), false);

    // Both head and merge refs are queried and merged so a non-blocking alert on head never masks a blocking alert on merge
    const mergedRefAlerts = fetchCodeQlBlockingDetails(REPO, 2559, HEAD_SHA, null, rules28476868.codeQlTool, (args) => {
      const ep = args[args.length - 1];
      if (ep.includes(encodeURIComponent('refs/pull/2559/head'))) return JSON.stringify([[alert279]]);
      if (ep.includes(encodeURIComponent('refs/pull/2559/merge'))) return JSON.stringify([[alert280]]);
      throw new Error(`unexpected gh call: ${args.join(' ')}`);
    });
    assert.equal(mergedRefAlerts.verified, true);
    assert.equal(mergedRefAlerts.alerts.length, 1);
    assert.equal(mergedRefAlerts.alerts[0].number, 280);

    // Transient 502 on merge ref with 0 confirmed head alerts falls through to unverified fallback
    const mergeErrFallback = fetchCodeQlBlockingDetails(
      REPO,
      2559,
      HEAD_SHA,
      null,
      rules28476868.codeQlTool,
      (args) => {
        const ep = args[args.length - 1];
        if (ep.includes(encodeURIComponent('refs/pull/2559/head'))) return JSON.stringify([[]]);
        if (ep.includes(encodeURIComponent('refs/pull/2559/merge'))) throw new Error('HTTP 502 Bad Gateway');
        if (ep === `repos/${REPO}/pulls/2559/comments?per_page=100`) return JSON.stringify([[]]);
        throw new Error(`unexpected gh call: ${args.join(' ')}`);
      },
    );
    assert.equal(mergeErrFallback.verified, false);
    assert.equal(mergeErrFallback.alerts.length, 0);

    // 2. End-to-end runCheckAndMerge on armed worker PR #2559 blocked by CodeQL alert #280:
    //    disarms stale auto-merge and posts bounded <!-- harness-v3:codeql-blocked --> bounce on Issue #2174
    const pr2559 = makeWorkerPr({
      number: 2559,
      head: { ref: 'agent/issue-2174', sha: HEAD_SHA, repo: { full_name: REPO } },
      mergeable: true,
      mergeable_state: 'blocked',
      auto_merge: { enabled_at: '2026-12-19T15:48:16Z' },
    });
    const codeQlCheckWithAnn = {
      id: 155826525169,
      name: 'CodeQL',
      app: { slug: 'github-advanced-security' },
      status: 'completed',
      conclusion: 'success',
      output: {
        annotations_count: 1,
        title: '1 new alert including 1 medium severity security vulnerability',
        summary: '### New alerts',
      },
    };
    const postedBodies = [];
    const disarmedCalls = [];
    const execGhVerified = (args) => {
      if (args[0] === 'pr' && args[1] === 'merge' && args.includes('--disable-auto')) {
        disarmedCalls.push(args);
        return '';
      }
      if (args[0] === 'issue' && args[1] === 'comment') {
        postedBodies.push(args[args.indexOf('--body') + 1]);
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
      if (ep === `repos/${REPO}/pulls/2559`) return JSON.stringify(pr2559);
      if (ep.startsWith(`repos/${REPO}/pulls/2559/files`)) {
        return JSON.stringify([[{ filename: 'app/src/ui/export.ts', status: 'modified' }]]);
      }
      if (ep.startsWith(`repos/${REPO}/pulls/2559/reviews`)) return JSON.stringify([[makeApproval()]]);
      if (ep.startsWith(`repos/${REPO}/commits/${HEAD_SHA}/check-runs`)) {
        return JSON.stringify([{ check_runs: [...greenChecks([CHECK_TIER0, ...APP_E2E_CHECKS]), codeQlCheckWithAnn] }]);
      }
      if (ep.startsWith(`repos/${REPO}/rules/branches/main`)) {
        return JSON.stringify([
          [
            {
              type: 'code_scanning',
              parameters: {
                code_scanning_tools: [
                  { tool: 'CodeQL', alerts_threshold: 'errors', security_alerts_threshold: 'high_or_higher' },
                ],
              },
            },
            { type: 'merge_queue' },
          ],
        ]);
      }
      if (ep.includes('/code-scanning/alerts')) return JSON.stringify([[alert280]]);
      if (ep === `repos/${REPO}/issues/2174`) return JSON.stringify({ number: 2174, state: 'open' });
      if (ep.startsWith(`repos/${REPO}/issues/2174/comments`)) {
        return JSON.stringify([postedBodies.map((body) => ({ user: { login: WORKER_BOT_LOGIN, type: 'Bot' }, body }))]);
      }
      throw new Error(`unexpected gh call: ${args.join(' ')}`);
    };

    const run1 = runCheckAndMerge({
      repo: REPO,
      prNum: 2559,
      headSha: HEAD_SHA,
      execGh: execGhVerified,
      sleepFn: () => {},
    });
    assert.equal(run1.decision.action, 'codeql-blocked');
    assert.equal(run1.decision.issueNumber, 2174);
    assert.equal(disarmedCalls.length, 1);
    assert.equal(run1.autoMergeDisarm?.disarmed, true);
    assert.equal(run1.codeQlNotification?.notified, true);
    assert.equal(postedBodies.length, 1);
    assert.match(postedBodies[0], new RegExp(`^<!-- harness-v3:codeql-blocked pr=#2559 sha=${HEAD_SHA} -->`));
    assert.match(postedBodies[0], /js\/bad-code-sanitization/);
    assert.match(postedBodies[0], /alert #280/);
    assert.equal(autoMergeExitCode(run1.decision), 0);

    // Dedup: second notifyCodeQlBlocked on exact same PR+SHA is skipped (bounded bounce!)
    const dedupRes = notifyCodeQlBlocked({
      repo: REPO,
      issueNumber: 2174,
      prNum: 2559,
      headSha: HEAD_SHA,
      alerts: run1.decision.codeQlAlerts,
      execGh: execGhVerified,
      issueState: 'open',
    });
    assert.equal(dedupRes.notified, false);
    assert.equal(dedupRes.reason, 'already-notified-sha');
    assert.equal(postedBodies.length, 1);

    // 3. Verified non-blocking warning-only alert (#279) does NOT falsely bounce
    const nonBlockingDecision = evaluateAutoMerge({
      pr: makeWorkerPr({ mergeable_state: 'blocked' }),
      files: [{ filename: 'app/src/ui/export.ts', status: 'modified' }],
      reviews: [makeApproval()],
      checkRuns: [...greenChecks([CHECK_TIER0, ...APP_E2E_CHECKS]), codeQlCheckWithAnn],
      enforcedChecks: rules28476868,
      baseMergeQueue: EMPTY_MQ,
      codeQlBlock: { verified: true, alerts: [] },
    });
    assert.equal(nonBlockingDecision.action, 'merge-now');

    // 4. 403 fallback (no security_events permission): uses check-run annotations + github-advanced-security PR comments,
    //    settles once on poll 0 when auto_merge==null, and confirms codeql-blocked on poll 1!
    const fallbackDetails = fetchCodeQlBlockingDetails(
      REPO,
      2559,
      HEAD_SHA,
      codeQlCheckWithAnn,
      rules28476868.codeQlTool,
      (args) => {
        const ep = args[args.length - 1];
        if (ep.includes('/code-scanning/alerts')) throw new Error('HTTP 403 Resource not accessible by integration');
        if (ep.startsWith(`repos/${REPO}/pulls/2559/comments`)) {
          return JSON.stringify([
            [
              {
                user: { login: 'github-advanced-security[bot]' },
                commit_id: HEAD_SHA,
                path: 'tools/e2e/scenarios/file/export-mp3.mjs',
                line: 50,
                body: `## CodeQL / Improper code sanitization\n\nCode construction depends on an improperly sanitized value.\n\n[Show more details](https://github.com/${REPO}/security/code-scanning/280)`,
              },
            ],
          ]);
        }
        if (ep.startsWith(`repos/${REPO}/check-runs/155826525169/annotations`)) {
          return JSON.stringify([
            [
              {
                path: 'tools/e2e/scenarios/file/export-mp3.mjs',
                start_line: 50,
                annotation_level: 'warning',
                title: 'Improper code sanitization',
                message: 'Code construction depends on an improperly sanitized value.',
              },
            ],
          ]);
        }
        throw new Error(`unexpected fallback gh call: ${args.join(' ')}`);
      },
    );
    assert.equal(fallbackDetails.verified, false);
    assert.equal(fallbackDetails.alerts.length, 1);
    assert.equal(fallbackDetails.alerts[0].number, 280);

    const poll0 = evaluateAutoMerge({
      pr: makeWorkerPr({ mergeable_state: 'blocked', auto_merge: { enabled_at: '2026-12-19T15:48:16Z' } }),
      files: [{ filename: 'app/src/ui/export.ts', status: 'modified' }],
      reviews: [makeApproval()],
      checkRuns: [...greenChecks([CHECK_TIER0, ...APP_E2E_CHECKS]), codeQlCheckWithAnn],
      enforcedChecks: rules28476868,
      baseMergeQueue: EMPTY_MQ,
      codeQlBlock: fallbackDetails,
      confirmUnverifiedCodeQlBlock: false,
    });
    assert.equal(poll0.action, 'wait');
    assert.equal(poll0.waitKind, 'codeql-settle');
    assert.equal(poll0.settleable, true);

    const poll1 = evaluateAutoMerge({
      pr: makeWorkerPr({ mergeable_state: 'blocked', auto_merge: null }),
      files: [{ filename: 'app/src/ui/export.ts', status: 'modified' }],
      reviews: [makeApproval()],
      checkRuns: [...greenChecks([CHECK_TIER0, ...APP_E2E_CHECKS]), codeQlCheckWithAnn],
      enforcedChecks: rules28476868,
      baseMergeQueue: EMPTY_MQ,
      codeQlBlock: fallbackDetails,
      confirmUnverifiedCodeQlBlock: true,
    });
    assert.equal(poll1.action, 'codeql-blocked');
    assert.equal(poll1.codeQlAlerts[0].number, 280);

    // 4b. Unverified notice-only annotations do NOT trigger codeql-blocked when alertsThreshold is 'errors';
    //     and ruleset thresholds ('none', 'none') never trigger codeql-blocked
    const noticeOnlyFallback = evaluateAutoMerge({
      pr: makeWorkerPr({ mergeable_state: 'blocked', auto_merge: null }),
      files: [{ filename: 'app/src/ui/export.ts', status: 'modified' }],
      reviews: [makeApproval()],
      checkRuns: [...greenChecks([CHECK_TIER0, ...APP_E2E_CHECKS]), codeQlCheckWithAnn],
      enforcedChecks: rules28476868,
      baseMergeQueue: EMPTY_MQ,
      codeQlBlock: { verified: false, alerts: [{ number: null, title: 'Info note', severity: 'notice' }] },
      confirmUnverifiedCodeQlBlock: true,
    });
    assert.equal(noticeOnlyFallback.action, 'merge-now');

    const rulesDisabledThresholds = extractEnforcedBranchChecks([
      {
        type: 'code_scanning',
        parameters: {
          code_scanning_tools: [{ tool: 'CodeQL', alerts_threshold: 'none', security_alerts_threshold: 'none' }],
        },
      },
      { type: 'merge_queue' },
    ]);
    const noneThresholdDecision = evaluateAutoMerge({
      pr: makeWorkerPr({ mergeable_state: 'blocked', auto_merge: null }),
      files: [{ filename: 'app/src/ui/export.ts', status: 'modified' }],
      reviews: [makeApproval()],
      checkRuns: [...greenChecks([CHECK_TIER0, ...APP_E2E_CHECKS]), codeQlCheckWithAnn],
      enforcedChecks: rulesDisabledThresholds,
      baseMergeQueue: EMPTY_MQ,
      codeQlBlock: fallbackDetails,
      confirmUnverifiedCodeQlBlock: true,
    });
    assert.equal(noneThresholdDecision.action, 'merge-now');

    // 5. Non-worker PR hitting CodeQL split-brain blocks cleanly (and shouldDisarmArmedPr returns true)
    const nonWorkerBlocked = evaluateAutoMerge({
      pr: {
        ...makeWorkerPr({
          user: { login: 'pycabbage', type: 'User' },
          head: { ref: 'feat/human-pr', sha: HEAD_SHA, repo: { full_name: REPO } },
          labels: [{ name: 'auto-merge' }],
          mergeable_state: 'blocked',
          auto_merge: { enabled_at: '2026-12-19T15:48:16Z' },
        }),
      },
      files: [{ filename: 'app/src/ui/export.ts', status: 'modified' }],
      reviews: [makeApproval()],
      checkRuns: [...greenChecks([CHECK_TIER0, ...APP_E2E_CHECKS]), codeQlCheckWithAnn],
      enforcedChecks: rules28476868,
      baseMergeQueue: EMPTY_MQ,
      codeQlBlock: {
        verified: true,
        alerts: [
          {
            number: 280,
            ruleId: 'js/bad-code-sanitization',
            title: 'Improper code sanitization',
            path: 'app/src/ui/export.ts',
            line: 10,
          },
        ],
      },
    });
    assert.equal(nonWorkerBlocked.action, 'block');
    assert.equal(
      shouldDisarmArmedPr(nonWorkerBlocked, { auto_merge: { enabled_at: 'x' }, mergeQueueEntry: null }),
      true,
    );
    assert.equal(shouldDisarmArmedPr(poll1, { auto_merge: { enabled_at: 'x' }, mergeQueueEntry: null }), true);
  });
});

describe('verify-merge-group: fail-closed trust gate', () => {
  it('extracts PR numbers from headRef, commit messages, and queue entries', () => {
    assert.deepEqual(
      extractMergeGroupPrNumbers({
        headRef: 'refs/heads/gh-readonly-queue/main/pr-42-deadbeef',
        commitMessages: ['Merge pull request #41 from sig/branch'],
        queuePrs: [42, 43],
      }),
      [41, 42, 43],
    );
    const q = collectQueuePrNumbersUpToHead(
      [
        { headCommit: { oid: OLD_SHA }, pullRequest: { number: 10 } },
        { headCommit: { oid: HEAD_SHA }, pullRequest: { number: 11 } },
        { headCommit: { oid: 'c'.repeat(40) }, pullRequest: { number: 12 } },
      ],
      HEAD_SHA,
    );
    assert.deepEqual(q, { found: true, prNumbers: [10, 11] });
  });

  it('accepts trusted operator, valid worker PR, and dependabot-only batches', () => {
    const op = evaluateMergeGroupTrust({
      repo: REPO,
      prs: [
        makeWorkerPr({ number: 1, user: { login: 'pycabbage' }, head: { ref: 'feat/x', repo: { full_name: REPO } } }),
      ],
    });
    assert.equal(op.ok, true);
    assert.equal(op.hasDependabot, false);

    const worker = evaluateMergeGroupTrust({
      repo: REPO,
      prs: [makeWorkerPr({ number: 2, changed_files: 1 })],
      filesByPr: new Map([[2, [{ filename: 'app/src/ui/a.ts', status: 'modified' }]]]),
    });
    assert.equal(worker.ok, true);
    assert.equal(worker.hasDependabot, false);

    const dep = evaluateMergeGroupTrust({
      repo: REPO,
      prs: [makeDependabotPr({ number: 3, changed_files: 1 })],
      filesByPr: new Map([[3, [{ filename: 'lift/Cargo.lock', status: 'modified' }]]]),
    });
    assert.equal(dep.ok, true);
    assert.equal(dep.hasDependabot, true);
  });

  it('rejects fork PRs, untrusted authors, mixed dependabot+worker batches, and worker edits to locked paths', () => {
    const fork = evaluateMergeGroupTrust({
      repo: REPO,
      prs: [makeWorkerPr({ number: 10, isCrossRepository: true })],
    });
    assert.equal(fork.ok, false);
    assert.match(fork.reason, /fork|cross-repo/i);

    const untrusted = evaluateMergeGroupTrust({
      repo: REPO,
      prs: [makeWorkerPr({ number: 11, user: { login: 'outsider' } })],
      filesByPr: new Map([[11, [{ filename: 'app/src/a.ts', status: 'modified' }]]]),
    });
    assert.equal(untrusted.ok, false);
    assert.match(untrusted.reason, /untrusted/i);

    const mixed = evaluateMergeGroupTrust({
      repo: REPO,
      prs: [makeWorkerPr({ number: 12, changed_files: 1 }), makeDependabotPr({ number: 13, changed_files: 1 })],
      filesByPr: new Map([
        [12, [{ filename: 'app/src/a.ts', status: 'modified' }]],
        [13, [{ filename: 'app/package-lock.json', status: 'modified' }]],
      ]),
    });
    assert.equal(mixed.ok, false);
    assert.match(mixed.reason, /mixed dependabot/i);

    const lockedEdit = evaluateMergeGroupTrust({
      repo: REPO,
      prs: [makeWorkerPr({ number: 14, changed_files: 1 })],
      filesByPr: new Map([[14, [{ filename: 'tools/harness/constants.mjs', status: 'modified' }]]]),
    });
    assert.equal(lockedEdit.ok, false);
    assert.match(lockedEdit.reason, /protected files/i);
  });

  it('allows C-03 strictly additive new regression scenario + index append for worker PRs', () => {
    const baseIdx = [
      "import first from './first.mjs';",
      "export { OPEN_ISSUES as ALLOWED_MARKS } from './common.mjs';",
      'export default [first];',
    ].join('\n');
    const headIdx = [
      "import first from './first.mjs';",
      "import second from './second.mjs';",
      "export { OPEN_ISSUES as ALLOWED_MARKS } from './common.mjs';",
      'export default [first, second];',
    ].join('\n');
    const newScenario =
      "import { sleep } from '../../lib/flow.mjs';\nexport default { name: 'second', async run() { await sleep(1); } };\n";
    const blobs = new Map([
      [`${OLD_SHA}:${REGRESSION_INDEX_FILE}`, { mode: '100644', text: baseIdx }],
      [`${HEAD_SHA}:${REGRESSION_INDEX_FILE}`, { mode: '100644', text: headIdx }],
      [`${HEAD_SHA}:tools/e2e/scenarios/regression/second.mjs`, { mode: '100644', text: newScenario }],
    ]);

    const okRes = evaluateMergeGroupTrust({
      repo: REPO,
      prs: [makeWorkerPr({ number: 20, changed_files: 2 })],
      filesByPr: new Map([
        [
          20,
          [
            { filename: 'tools/e2e/scenarios/regression/second.mjs', status: 'added' },
            { filename: REGRESSION_INDEX_FILE, status: 'modified' },
          ],
        ],
      ]),
      readFileAtRef: (sha, file) => blobs.get(`${sha}:${file}`) ?? null,
    });
    assert.equal(okRes.ok, true);
  });

  it('createReadFileAtRef hardens git flags and falls back to GitHub git/trees + git/blobs API when PR commits are absent locally', () => {
    const gitCalls = [];
    const readerLocal = createReadFileAtRef({
      repo: REPO,
      execGit: (args) => {
        gitCalls.push(args);
        if (args.includes('ls-tree')) return '100644 blob abcdef\ttools/e2e/scenarios/regression/second.mjs\0';
        return 'export default {};';
      },
      execGh: () => {
        throw new Error('API fallback must not run when local git succeeds');
      },
    });
    assert.deepEqual(readerLocal(HEAD_SHA, 'tools/e2e/scenarios/regression/second.mjs'), {
      mode: '100644',
      text: 'export default {};',
    });
    assert.equal(gitCalls.length, 2);
    for (const args of gitCalls) {
      assert.ok(args.includes('core.fsmonitor=false'), 'git call must disable fsmonitor');
      assert.ok(args.includes('core.hooksPath=/dev/null'), 'git call must neutralize hooksPath');
    }

    // Fallback to GitHub git/trees?recursive=1 + git/blobs base64 when local git fails
    const encoded = Buffer.from('export default { name: "api-fallback" };\n', 'utf8').toString('base64');
    const readerApi = createReadFileAtRef({
      repo: REPO,
      execGit: () => {
        throw new Error('fatal: bad object');
      },
      execGh: (args) => {
        const ep = args[1];
        if (ep === `repos/${REPO}/git/trees/${HEAD_SHA}?recursive=1`) {
          return JSON.stringify({
            truncated: false,
            tree: [{ path: 'tools/e2e/scenarios/regression/second.mjs', mode: '100644', type: 'blob', sha: 'BLOB_1' }],
          });
        }
        if (ep === `repos/${REPO}/git/blobs/BLOB_1`) {
          return JSON.stringify({ encoding: 'base64', content: encoded });
        }
        throw new Error(`unexpected gh api: ${ep}`);
      },
    });
    assert.deepEqual(readerApi(HEAD_SHA, 'tools/e2e/scenarios/regression/second.mjs'), {
      mode: '100644',
      text: 'export default { name: "api-fallback" };\n',
    });

    // Fail closed when git/trees response is truncated
    const readerTrunc = createReadFileAtRef({
      repo: REPO,
      execGit: () => {
        throw new Error('fatal: bad object');
      },
      execGh: () => JSON.stringify({ truncated: true, tree: [] }),
    });
    assert.equal(readerTrunc(HEAD_SHA, 'tools/e2e/scenarios/regression/second.mjs'), null);
  });
});
