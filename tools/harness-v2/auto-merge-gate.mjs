#!/usr/bin/env node
// tools/harness-v2/auto-merge-gate.mjs check-and-merge PR_NUMBER HEAD_SHA SELF_CHECK_NAME
// Deterministic, race-free auto-merge gate invoked at the end of PR CI and LLM review workflows.
// Merges (or arms GitHub auto-merge when only CodeQL remains pending) strictly AFTER Tier-0,
// scope-matched Tier-1 E2E (4 shards), Tier-1 Perf Gate (L-105), and LLM Code Review all succeed.
import { execFileSync } from 'node:child_process';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  BRIDGE_BOT_LOGIN,
  DEPENDABOT_LOGIN,
  REVIEW_BOT_LOGIN,
  TRUSTED_OPERATOR_LOGINS,
  WORKER_BOT_LOGIN,
  isLockedGatingPath,
} from './constants.mjs';

export const AUTO_MERGE_LABEL = 'auto-merge';
export const HOLD_MERGE_LABEL = 'do-not-merge';

export const CHECK_TIER0 = 'Tier-0 Fast Gate (<3m, App Build + Guards + Diff Review)';
export const CHECK_RESOLVE_DEPENDABOT_ENGINE = 'Resolve Dependabot Engine Target';
export const CHECK_BUILD_DEPENDABOT_ENGINE = 'Build Dependabot Rust & App (Zero-Secret)';
export const CHECK_BUNDLE_DEPENDABOT_ENGINE = 'Bundle Dependabot Engine (Zero-emsdk Cached)';
export const CHECK_VERIFY_DEPENDABOT_ENGINE = 'Verify Dependabot Engine Bundle (Trusted Main)';
export const CHECK_LLM_REVIEW = 'LLM Code Review';
export const LLM_REVIEW_CHECK_NAMES = new Set([
  CHECK_LLM_REVIEW,
  'Submit LLM Review Verdict',
  'resolve',
]);
const LLM_REVIEW_CHECK_NAMES_LOWER = new Set([...LLM_REVIEW_CHECK_NAMES].map((n) => n.toLowerCase()));

export function isLlmReviewCheck(name = '', run = null) {
  const lower = String(name ?? '').trim().toLowerCase();
  if (!LLM_REVIEW_CHECK_NAMES_LOWER.has(lower)) return false;
  return String(run?.app?.slug ?? '').trim().toLowerCase() === 'github-actions';
}
export const CHECK_BUILD_ENGINE = 'Build Engine & Bundle (Zero-emsdk Cached)';
export const ENGINE_E2E_CHECKS = [
  'Tier-1 E2E (smoke-dpr1)',
  'Tier-1 E2E (smoke-dpr2)',
  'Tier-1 E2E (regression-dpr1)',
  'Tier-1 E2E (regression-dpr2)',
  'Tier-1 Perf Gate (L-105)',
];
export const APP_E2E_CHECKS = [
  'Tier-1 E2E (smoke-dpr1, Reusing Cached WASM)',
  'Tier-1 E2E (smoke-dpr2, Reusing Cached WASM)',
  'Tier-1 E2E (regression-dpr1, Reusing Cached WASM)',
  'Tier-1 E2E (regression-dpr2, Reusing Cached WASM)',
  'Tier-1 Perf Gate (L-105, Cached WASM)',
];

const FAILING_CONCLUSIONS = new Set([
  'failure',
  'cancelled',
  'timed_out',
  'action_required',
  'stale',
  'startup_failure',
]);
export const TRUSTED_REVIEW_ASSOC = new Set(['OWNER', 'MEMBER', 'COLLABORATOR']);
const REVIEW_GATE_FILES = new Set([
  '.github/workflows/pr-review.yml',
  '.github/actions/run-e2e/action.yml',
  '.github/actions/setup-external-extra/action.yml',
  'tools/harness-v2/mint-app-token.sh',
  'tools/harness-v2/mint-app-token.mjs',
  'tools/harness-v2/extract-external-extra.sh',
  'tools/harness-v2/external-extra-mode.mjs',
  'ci/external-extra.tsv',
  'ci/artifacts.lock',
  'tools/e2e/run.mjs',
  'tools/e2e/judge.jq',
  'tools/e2e/judge-coverage.jq',
  'tools/e2e/lib/scenario.mjs',
  'tools/e2e/scenarios/smoke/index.mjs',
  'tools/e2e/scenarios/regression/index.mjs',
]);
const DEPENDABOT_ALLOWED_FILE_RE =
  /^(?:app\/package(?:-lock)?\.json|lift\/(?:(?!\.{1,2}(?:\/|$))[A-Za-z0-9._-]+\/)*Cargo\.(?:toml|lock))$/;

function fileNames(f) {
  if (typeof f === 'string') return [f];
  return [f?.filename, f?.previous_filename].filter(Boolean).map(String);
}

export function isDependabotPr(pr = {}) {
  const headRepo = String(pr.head?.repo?.full_name ?? '');
  const baseRepo = String(pr.base?.repo?.full_name ?? '');
  return (
    String(pr.user?.login ?? '') === DEPENDABOT_LOGIN &&
    String(pr.head?.ref ?? '').startsWith('dependabot/') &&
    String(pr.base?.ref ?? '') === 'main' &&
    Boolean(headRepo) &&
    headRepo === baseRepo
  );
}

export function isDependabotAllowedFiles(files = []) {
  if (!Array.isArray(files) || files.length === 0 || files.length >= 3000) return false;
  return files.every((f) => {
    if (typeof f === 'object' && f !== null && String(f.status ?? '').toLowerCase() === 'removed') {
      return false;
    }
    const names = fileNames(f);
    return names.length > 0 && names.every((name) => DEPENDABOT_ALLOWED_FILE_RE.test(name));
  });
}

export function matchesDependabotRunTitle(title = '', prNumber, headSha) {
  const s = String(title ?? '');
  const num = Number(prNumber);
  if (!s || !Number.isInteger(num) || num <= 0 || !/^[0-9a-f]{40}$/i.test(String(headSha ?? ''))) {
    return false;
  }
  const prRe = new RegExp(`(?:^|\\s)#${num}(?:\\s|$)`);
  const shaLower = String(headSha).toLowerCase();
  const markerRe = new RegExp(
    `<!-- project-bridge:dependabot:(?:run ${shaLower}|recheck ${shaLower}(?: source=dequeued)?) -->`,
    'i',
  );
  return prRe.test(s) && markerRe.test(s);
}

const DEPENDABOT_RECHECK_TITLE_RE =
  /<!-- project-bridge:dependabot:recheck [0-9a-f]{40}(?: source=dequeued)? -->/i;
const NOOP_RECHECK_CONCLUSIONS = new Set(['', 'skipped', 'neutral', 'success']);

export function selectDependabotExternalRunJobs(matchingRuns = [], fetchJobs = (r) => r?.jobs ?? []) {
  const sorted = [...matchingRuns].sort((a, b) => Number(b?.id ?? 0) - Number(a?.id ?? 0));
  let fallbackJobs = null;
  for (const run of sorted) {
    const runJobs = fetchJobs(run) ?? [];
    if (fallbackJobs === null) fallbackJobs = runJobs;
    const isRecheck = DEPENDABOT_RECHECK_TITLE_RE.test(String(run?.display_title ?? ''));
    const isCompleted = String(run?.status ?? '').toLowerCase() === 'completed';
    const conclusion = String(run?.conclusion ?? '').toLowerCase();
    const hasExecutedJob = runJobs.some((j) => String(j?.conclusion ?? '').toLowerCase() !== 'skipped');
    if (isRecheck && isCompleted && NOOP_RECHECK_CONCLUSIONS.has(conclusion) && !hasExecutedJob) continue;
    if (
      isCompleted &&
      FAILING_CONCLUSIONS.has(conclusion) &&
      !runJobs.some((j) => FAILING_CONCLUSIONS.has(String(j?.conclusion ?? '').toLowerCase()))
    ) {
      return [
        ...runJobs,
        {
          id: Number(run?.id ?? 0),
          name: String(run?.name || run?.display_title || 'Dependabot External Run'),
          status: 'completed',
          conclusion,
        },
      ];
    }
    return runJobs;
  }
  return fallbackJobs ?? [];
}

export function touchesProtectedHarness(files = []) {
  return files.some((f) => fileNames(f).some((name) => name.startsWith('.github/') || isLockedGatingPath(name)));
}

export function touchesReviewGateFiles(files = []) {
  return files.some((f) => fileNames(f).some((name) => REVIEW_GATE_FILES.has(name) || name.startsWith('.opencode/')));
}

export function detectPrScope(files = []) {
  const names = files.flatMap(fileNames);
  const engineChanged = names.some(
    (p) =>
      p.startsWith('lift/') ||
      p.startsWith('ci/') ||
      p.startsWith('inputs/') ||
      p.startsWith('app/scripts/') ||
      p.startsWith('app/src/bundle/') ||
      /^tools\/installer-[^/]+\.mjs$/.test(p) ||
      p.startsWith('tools/external-inputs/') ||
      p.startsWith('tools/plugin-layout/') ||
      p === '.github/workflows/engine-build.yml' ||
      p.startsWith('.github/actions/') ||
      /^tools\/harness-v2\/(?:run-engine-|extract-).*\.sh$/.test(p),
  );
  const appOrHarnessChanged = names.some(
    (p) =>
      p.startsWith('app/') ||
      p.startsWith('guard/') ||
      p.startsWith('tools/e2e/') ||
      p.startsWith('tools/ab/') ||
      p.startsWith('tools/harness-v2/') ||
      p.startsWith('tools/perf-gate/') ||
      p.startsWith('spec/') ||
      p === '.github/workflows/app-ci.yml' ||
      p.startsWith('.github/actions/'),
  );
  return { engineChanged, appOrHarnessChanged };
}

export function requiredChecksForScope({ engineChanged, appOrHarnessChanged }) {
  const req = [CHECK_TIER0, CHECK_LLM_REVIEW];
  if (engineChanged) {
    req.push(CHECK_BUILD_ENGINE, ...ENGINE_E2E_CHECKS);
  } else if (appOrHarnessChanged) {
    req.push(...APP_E2E_CHECKS);
  }
  return req;
}

export function latestCheckRunsByName(checkRuns = []) {
  const map = new Map();
  for (const run of checkRuns) {
    if (!run?.name) continue;
    const prev = map.get(run.name);
    if (!prev || Number(run.id ?? 0) >= Number(prev.id ?? 0)) {
      map.set(run.name, run);
    }
  }
  return map;
}

export function isTrustedHumanActor(user, authorAssociation) {
  const login = String(user?.login ?? '');
  if (!login) return false;
  if (String(user?.type ?? '').toLowerCase() === 'bot' || login.toLowerCase().endsWith('[bot]')) {
    return false;
  }
  const assoc = String(authorAssociation ?? '').toUpperCase();
  return TRUSTED_OPERATOR_LOGINS.has(login) || TRUSTED_REVIEW_ASSOC.has(assoc);
}

export function summarizeReviews(reviews = [], headSha = '') {
  const latestByUser = new Map();
  for (const r of reviews) {
    const state = String(r?.state ?? '').toUpperCase();
    if (state !== 'APPROVED' && state !== 'CHANGES_REQUESTED' && state !== 'DISMISSED') continue;
    const login = String(r?.user?.login ?? '');
    if (!login) continue;
    const trusted = login === REVIEW_BOT_LOGIN || isTrustedHumanActor(r?.user, r?.author_association);
    if (!trusted) continue;
    const prev = latestByUser.get(login);
    if (!prev || Number(r.id ?? 0) >= Number(prev.id ?? 0)) {
      latestByUser.set(login, { state, commitId: String(r?.commit_id ?? ''), login, id: Number(r.id ?? 0) });
    }
  }
  const approvedBy = [];
  const changesRequestedBy = [];
  for (const r of latestByUser.values()) {
    if (r.state === 'CHANGES_REQUESTED') {
      changesRequestedBy.push(r.login);
    } else if (r.state === 'APPROVED' && (!headSha || r.commitId === headSha)) {
      approvedBy.push(r.login);
    }
  }
  return { approvedBy, changesRequestedBy };
}

export function isCodeQlCheck(name = '') {
  const s = String(name).trim();
  return /codeql/i.test(s) || /^Analyze \([^)]+\)$/i.test(s);
}

export function extractEnforcedBranchChecks(branchRules = []) {
  let hasCodeScanningCodeQl = false;
  let hasMergeQueue = false;
  const requiredContexts = new Set();
  for (const rule of branchRules) {
    if (rule?.type === 'code_scanning') {
      const tools = rule?.parameters?.code_scanning_tools ?? [];
      if (tools.some((t) => String(t?.tool ?? '').toLowerCase() === 'codeql')) {
        hasCodeScanningCodeQl = true;
      }
    } else if (rule?.type === 'required_status_checks') {
      for (const chk of rule?.parameters?.required_status_checks ?? []) {
        if (chk?.context) requiredContexts.add(String(chk.context));
      }
    } else if (rule?.type === 'merge_queue') {
      hasMergeQueue = true;
    }
  }
  return { hasCodeScanningCodeQl, hasMergeQueue, requiredContexts };
}

export function isAutoMergeCheck(name = '', selfCheckName = '') {
  if (selfCheckName && name === selfCheckName) return true;
  return String(name).startsWith('Auto-Merge Gate');
}

export function isNonBlockingPreviewCheck(name = '') {
  return String(name).startsWith('Deploy PR Worker Preview');
}

export function isCancelledMatrixPlaceholderCheck(name = '', run = null, enforcedChecks = null) {
  const s = String(name ?? '');
  return (
    run?.status === 'completed' &&
    String(run?.conclusion ?? '').toLowerCase() === 'cancelled' &&
    /\$\{\{\s*matrix\.[^}]+\}\}/.test(s) &&
    !enforcedChecks?.requiredContexts?.has(s)
  );
}

export const FAST_SETTLING_CHECKS = new Set([
  'Merge Gate (app-ci)',
  'Merge Gate (engine-build)',
  'Submit LLM Review Verdict',
  'Detect Engine Scope',
  'resolve',
]);
export const DEFAULT_MAX_SETTLE_MS = 150_000;
export const DEFAULT_SETTLE_POLL_DELAYS_MS = [5_000, 10_000, 10_000, 15_000];
export const DEFAULT_MERGE_RETRY_DELAYS_MS = [3_000, 6_000, 12_000];
const ALREADY_MERGED_RE = /already merged/i;
const ALREADY_CLOSED_PR_RE = /already closed|already merged|not open/i;
const ALREADY_QUEUED_RE = /already in(?: the)? merge queue|already enabled/i;
const NOT_ARMED_RE =
  /auto-?merge(?:\s+is)?\s+(?:not enabled|already disabled)|does not have auto-?merge enabled/i;
const STALE_PR_RE =
  /not open|head branch was modified|(?:head|commit)[^.\n]*does not match|does not match[^.\n]*(?:head|commit)/i;
const CLEAN_STATUS_RE = /in clean status/i;
export const MERGE_CONFLICT_DEDUPE_WINDOW_MS = 15 * 60 * 1000;

export function extractWorkerIssueNumber(headRef = '') {
  const m = /^agent\/issue-([1-9]\d*)$/.exec(String(headRef ?? ''));
  return m ? Number(m[1]) : null;
}

export function isConflictingPr(pr = {}) {
  if (!pr || typeof pr !== 'object') return false;
  if (pr.mergeable === false) return true;
  if (String(pr.mergeable ?? '').toUpperCase() === 'CONFLICTING') return true;
  if (String(pr.mergeable_state ?? '').toLowerCase() === 'dirty') return true;
  if (String(pr.mergeStateStatus ?? '').toUpperCase() === 'DIRTY') return true;
  return false;
}

export function isUnknownMergeability(pr = {}) {
  if (!pr || typeof pr !== 'object') return false;
  if (isConflictingPr(pr)) return false;
  if (pr.mergeable === null) return true;
  if (String(pr.mergeable ?? '').toUpperCase() === 'UNKNOWN') return true;
  if (String(pr.mergeable_state ?? '').toLowerCase() === 'unknown') return true;
  if (String(pr.mergeStateStatus ?? '').toUpperCase() === 'UNKNOWN') return true;
  return false;
}

export function isFastSettlingWait(decision) {
  if (!decision || decision.action !== 'wait') return false;
  if (typeof decision.settleable === 'boolean') return decision.settleable;
  if (Array.isArray(decision.pending) && decision.pending.length > 0) {
    return decision.pending.every((name) => FAST_SETTLING_CHECKS.has(name));
  }
  return false;
}

function sleepSync(ms) {
  if (!Number.isFinite(ms) || ms <= 0) return;
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, Math.floor(ms));
}

export function buildMergeCommandArgs({ prNum, repo, headSha, action, hasMergeQueue = false }) {
  if (action !== 'merge-now' && action !== 'arm-auto') return null;
  if (hasMergeQueue || action === 'arm-auto') {
    return ['pr', 'merge', String(prNum), '--repo', repo, '--auto', '--merge', '--match-head-commit', headSha];
  }
  return ['pr', 'merge', String(prNum), '--repo', repo, '--merge', '--match-head-commit', headSha];
}

export function evaluateAutoMerge({
  pr = {},
  files = [],
  reviews = [],
  checkRuns = [],
  externalCheckRuns = [],
  selfCheckName = '',
  enforcedChecks = null,
  mergeQueueLookupFailed = false,
  baseMergeQueue,
}) {
  const state = String(pr.state ?? '').toLowerCase();
  if (state !== 'open') return { action: 'skip', reason: `PR state is ${state}` };
  if (pr.draft) return { action: 'skip', reason: 'PR is draft' };
  if (pr.mergeQueueEntry != null) return { action: 'skip', reason: 'PR is already in merge queue' };
  const baseRef = String(pr.base?.ref ?? '');
  if (baseRef !== 'main') return { action: 'skip', reason: `base ref is ${baseRef} (not main)` };
  const headRepo = String(pr.head?.repo?.full_name ?? '');
  const baseRepo = String(pr.base?.repo?.full_name ?? '');
  if (!headRepo || headRepo !== baseRepo) return { action: 'skip', reason: 'fork PR is never auto-merged' };

  const labels = new Set((pr.labels ?? []).map((l) => (typeof l === 'string' ? l : l?.name)).filter(Boolean));
  if (labels.has(HOLD_MERGE_LABEL)) return { action: 'skip', reason: `held by ${HOLD_MERGE_LABEL} label` };

  const headRef = String(pr.head?.ref ?? '');
  const author = String(pr.user?.login ?? '');
  const isWorkerPr = headRef.startsWith('agent/issue-') && author === WORKER_BOT_LOGIN;
  const dependabotPr = isDependabotPr(pr);
  if (!isWorkerPr && !dependabotPr && !labels.has(AUTO_MERGE_LABEL)) {
    return { action: 'skip', reason: `non-worker PR (${author}) without ${AUTO_MERGE_LABEL} label` };
  }
  if (touchesReviewGateFiles(files)) {
    return { action: 'skip', reason: 'PR modifies review/token-minting/E2E-gating/external-extra harness; requires human merge' };
  }
  if (!isWorkerPr && files.some((f) => fileNames(f).some((name) => name.startsWith('tools/e2e/')))) {
    return { action: 'skip', reason: 'non-worker PR modifies tools/e2e/; requires human merge' };
  }
  if (dependabotPr && !isDependabotAllowedFiles(files)) {
    return { action: 'skip', reason: 'dependabot PR modifies files outside dependency allowlist; requires human merge' };
  }
  if ((dependabotPr || !labels.has(AUTO_MERGE_LABEL)) && touchesProtectedHarness(files)) {
    return { action: 'skip', reason: 'PR touches protected CI/harness surface; requires human merge' };
  }

  const headSha = String(pr.head?.sha ?? '');
  const { approvedBy, changesRequestedBy } = summarizeReviews(reviews, headSha);
  if (changesRequestedBy.length > 0) {
    return { action: 'block', reason: `changes requested by: ${changesRequestedBy.join(', ')}` };
  }
  const scope = detectPrScope(files);
  if (isWorkerPr && isConflictingPr(pr)) {
    const issueNumber = extractWorkerIssueNumber(headRef);
    if (issueNumber) {
      if (enforcedChecks === null) {
        return {
          action: 'wait',
          reason: 'waiting: branch protection rules unavailable (fail-closed; re-run auto-merge job to retry)',
          waitKind: 'lookup',
          settleable: true,
        };
      }
      const hasMergeQueue = Boolean(enforcedChecks.hasMergeQueue);
      if (hasMergeQueue && mergeQueueLookupFailed) {
        return {
          action: 'wait',
          reason: 'waiting: mergeQueueEntry lookup unavailable (fail-closed; re-run auto-merge job to retry)',
          waitKind: 'lookup',
          settleable: true,
        };
      }
      return {
        action: 'merge-conflict',
        reason: `PR #${pr.number ?? '?'} (${headRef}) has merge conflicts with ${baseRef} (DIRTY/CONFLICTING); skipping auto-merge and requesting merge-conflict recovery`,
        issueNumber,
        prNumber: Number(pr.number ?? 0) || null,
        headSha,
        approvedBy,
        scope,
        hasMergeQueue,
      };
    }
  }
  const latest = latestCheckRunsByName(checkRuns);
  const externalLatest = dependabotPr ? latestCheckRunsByName(externalCheckRuns) : new Map();
  if (approvedBy.length === 0 || (dependabotPr && !approvedBy.includes(REVIEW_BOT_LOGIN))) {
    const combinedChecks = latestCheckRunsByName([...checkRuns, ...(dependabotPr ? externalCheckRuns : [])]);
    const llmCheck = combinedChecks.get(CHECK_LLM_REVIEW);
    const submitCheck = combinedChecks.get('Submit LLM Review Verdict');
    const hasLongRunningActive = [...combinedChecks.entries()].some(
      ([name, run]) =>
        run.status !== 'completed' &&
        !isAutoMergeCheck(name, selfCheckName) &&
        !isNonBlockingPreviewCheck(name) &&
        !isCodeQlCheck(name) &&
        !FAST_SETTLING_CHECKS.has(name),
    );
    const settleable =
      !hasLongRunningActive &&
      Boolean(llmCheck && llmCheck.status === 'completed' && String(llmCheck.conclusion).toLowerCase() === 'success') &&
      !(
        submitCheck &&
        submitCheck.status === 'completed' &&
        FAILING_CONCLUSIONS.has(String(submitCheck.conclusion ?? '').toLowerCase())
      );
    return {
      action: 'wait',
      reason:
        approvedBy.length === 0
          ? 'waiting for APPROVED review on HEAD SHA'
          : `waiting for ${REVIEW_BOT_LOGIN} APPROVED review on HEAD SHA`,
      waitKind: 'review',
      settleable,
    };
  }

  const required = requiredChecksForScope(scope);
  const ocPmApprovedOnHead = approvedBy.includes(REVIEW_BOT_LOGIN);
  const hasPendingLlmReviewCheck = [latest, externalLatest].some((runMap) =>
    [...runMap.entries()].some(([name, run]) => isLlmReviewCheck(name, run) && run.status !== 'completed'),
  );
  const llmReviewSatisfiedByApproval = !dependabotPr && ocPmApprovedOnHead && !hasPendingLlmReviewCheck;

  const failing = [];
  const pendingNonCodeQl = [];
  const pendingCodeQl = [];

  let sawCodeQlSummary = false;
  for (const runMap of [latest, externalLatest]) {
    for (const [name, run] of runMap.entries()) {
      if (isAutoMergeCheck(name, selfCheckName)) continue;
      if (isNonBlockingPreviewCheck(name) && !enforcedChecks?.requiredContexts?.has(name)) continue;
      if (isCancelledMatrixPlaceholderCheck(name, run, enforcedChecks)) continue;
      if (runMap === latest && String(name).trim().toLowerCase() === 'codeql') {
        sawCodeQlSummary = true;
      }
      if (run.status !== 'completed') {
        if (isCodeQlCheck(name)) {
          const enforced =
            enforcedChecks != null &&
            (Boolean(enforcedChecks.requiredContexts?.has(name)) ||
              Boolean(enforcedChecks.hasCodeScanningCodeQl));
          if (enforced) pendingCodeQl.push(name);
          else pendingNonCodeQl.push(name);
        } else {
          pendingNonCodeQl.push(name);
        }
      } else if (FAILING_CONCLUSIONS.has(String(run.conclusion ?? '').toLowerCase())) {
        if (isLlmReviewCheck(name, run) && llmReviewSatisfiedByApproval && !enforcedChecks?.requiredContexts?.has(name)) {
          continue;
        }
        failing.push(`${name}=${run.conclusion}`);
      }
    }
  }

  if (enforcedChecks?.hasCodeScanningCodeQl && !sawCodeQlSummary) {
    pendingCodeQl.push('CodeQL');
  }

  for (const ctx of enforcedChecks?.requiredContexts ?? []) {
    if (ctx && ctx !== selfCheckName && !latest.has(ctx)) {
      pendingNonCodeQl.push(ctx);
    }
  }

  if (failing.length > 0) {
    return { action: 'block', reason: `failing check runs: ${failing.join(', ')}` };
  }

  const isSuccessRun = (r) =>
    Boolean(r && r.status === 'completed' && String(r.conclusion).toLowerCase() === 'success');
  const missingOrUnmet = [];
  for (const name of required) {
    if (name === CHECK_LLM_REVIEW && dependabotPr) {
      const run = latest.get(name);
      const extRun = externalLatest.get(name);
      const failedOrPendingRun = [run, extRun].some(
        (r) => r && (r.status !== 'completed' || FAILING_CONCLUSIONS.has(String(r.conclusion ?? '').toLowerCase())),
      );
      if (failedOrPendingRun || !approvedBy.includes(REVIEW_BOT_LOGIN)) {
        missingOrUnmet.push(name);
      }
      continue;
    }
    if (name === CHECK_LLM_REVIEW) {
      if (llmReviewSatisfiedByApproval || isSuccessRun(latest.get(name))) continue;
      missingOrUnmet.push(name);
      continue;
    }
    if (dependabotPr) {
      if (name === CHECK_TIER0) {
        if (!isSuccessRun(externalLatest.get(name)) || !isSuccessRun(latest.get(name))) {
          missingOrUnmet.push(name);
        }
      } else if (name === CHECK_BUILD_ENGINE) {
        for (const depEngineCheck of [
          CHECK_RESOLVE_DEPENDABOT_ENGINE,
          CHECK_BUILD_DEPENDABOT_ENGINE,
          CHECK_BUNDLE_DEPENDABOT_ENGINE,
          CHECK_VERIFY_DEPENDABOT_ENGINE,
        ]) {
          if (!isSuccessRun(externalLatest.get(depEngineCheck))) {
            missingOrUnmet.push(depEngineCheck);
          }
        }
      } else if (!isSuccessRun(externalLatest.get(name))) {
        missingOrUnmet.push(name);
      }
      continue;
    }
    if (!isSuccessRun(latest.get(name))) missingOrUnmet.push(name);
  }

  if (missingOrUnmet.length > 0 || pendingNonCodeQl.length > 0) {
    const pending = [...new Set([...missingOrUnmet, ...pendingNonCodeQl])];
    const settleable =
      pending.length > 0 &&
      pending.every((name) => FAST_SETTLING_CHECKS.has(name) || (enforcedChecks === null && isCodeQlCheck(name)));
    return {
      action: 'wait',
      reason: `waiting for required/active checks: ${pending.join(', ')}`,
      pending,
      waitKind: 'checks',
      settleable,
    };
  }

  if (enforcedChecks === null) {
    return {
      action: 'wait',
      reason: 'waiting: branch protection rules unavailable (fail-closed; re-run auto-merge job to retry)',
      waitKind: 'lookup',
      settleable: true,
    };
  }

  const hasMergeQueue = Boolean(enforcedChecks.hasMergeQueue);
  if (hasMergeQueue && mergeQueueLookupFailed) {
    return {
      action: 'wait',
      reason: 'waiting: mergeQueueEntry lookup unavailable (fail-closed; re-run auto-merge job to retry)',
      waitKind: 'lookup',
      settleable: true,
    };
  }
  if (isUnknownMergeability(pr)) {
    return {
      action: 'wait',
      reason: 'waiting: PR mergeability is still being computed by GitHub (UNKNOWN)',
      waitKind: 'mergeable',
      settleable: true,
    };
  }
  if (isConflictingPr(pr)) {
    return {
      action: 'block',
      reason: `PR has merge conflicts with ${baseRef} (DIRTY/CONFLICTING); skipping auto-merge`,
    };
  }
  // Bidirectional Dependabot / non-Dependabot MQ isolation (fail-closed if main MQ or armed-PR state is unavailable).
  // Accounts for both queued (mergeQueue.entries) and armed (autoMergeRequest != null) same-repo main PRs so neither
  // class enters MQ while the opposite class is queued or armed awaiting CodeQL; any narrow concurrent check-then-act
  // window between GraphQL read and `gh pr merge --auto` remains guarded fail-closed by verify-merge-group.mjs and
  // recovered by oc-bridge dequeued recheck / next push: main sweep.
  if (hasMergeQueue) {
    const validBaseMq =
      baseMergeQueue !== null &&
      typeof baseMergeQueue === 'object' &&
      typeof baseMergeQueue.totalCount === 'number' &&
      Number.isInteger(baseMergeQueue.totalCount) &&
      baseMergeQueue.totalCount >= 0 &&
      typeof baseMergeQueue.hasDependabot === 'boolean' &&
      typeof baseMergeQueue.armedCount === 'number' &&
      Number.isInteger(baseMergeQueue.armedCount) &&
      baseMergeQueue.armedCount >= 0 &&
      typeof baseMergeQueue.hasArmedDependabot === 'boolean' &&
      typeof baseMergeQueue.truncated === 'boolean';
    if (!validBaseMq) {
      return {
        action: 'wait',
        reason: 'waiting: main merge queue state unavailable (fail-closed; re-run auto-merge job to retry)',
        waitKind: 'lookup',
        settleable: true,
      };
    }
    if (dependabotPr && (baseMergeQueue.totalCount > 0 || baseMergeQueue.armedCount > 0 || baseMergeQueue.truncated)) {
      return {
        action: 'wait',
        reason:
          'waiting: deferring Dependabot PR while main merge queue or armed auto-merge PRs are active (prevents mixed-batch verify-merge-group rejections)',
        waitKind: 'mq-busy',
        settleable: false,
      };
    }
    if (
      !dependabotPr &&
      (baseMergeQueue.hasDependabot || baseMergeQueue.hasArmedDependabot || baseMergeQueue.truncated)
    ) {
      return {
        action: 'wait',
        reason:
          'waiting: deferring non-Dependabot PR while a Dependabot PR is queued or armed for main merge queue (prevents mixed-batch verify-merge-group rejections)',
        waitKind: 'mq-busy',
        settleable: false,
      };
    }
  }
  if (pendingCodeQl.length > 0) {
    if (hasMergeQueue && dependabotPr) {
      return {
        action: 'wait',
        reason: `all CI + E2E + Perf + LLM Review gates passed; waiting for CodeQL (${pendingCodeQl.join(', ')}) before entering Dependabot merge queue (re-checked automatically on CodeQL completion; avoids armed Dependabot PRs blocking non-Dependabot PRs)`,
        pending: pendingCodeQl,
        waitKind: 'checks',
        settleable: false,
      };
    }
    return {
      action: 'arm-auto',
      reason: `all CI + E2E + Perf + LLM Review gates passed; arming auto-merge for pending CodeQL (${pendingCodeQl.join(', ')})`,
      approvedBy,
      scope,
      hasMergeQueue,
    };
  }

  return {
    action: 'merge-now',
    reason: hasMergeQueue
      ? 'all required CI, E2E, Perf Gate, CodeQL, and LLM Review checks passed; enabling auto-merge for merge queue'
      : 'all required CI, E2E, Perf Gate, CodeQL, and LLM Review checks passed',
    approvedBy,
    scope,
    hasMergeQueue,
  };
}

function gh(args) {
  return execFileSync('gh', args, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
}

function ghApiJson(path, execGh = gh) {
  return JSON.parse(execGh(['api', path]));
}

function ghApiPaginateArray(path, field = null, execGh = gh) {
  const sep = path.includes('?') ? '&' : '?';
  const raw = execGh(['api', '--paginate', '--slurp', `${path}${sep}per_page=100`]);
  const pages = JSON.parse(raw || '[]');
  if (field) return pages.flatMap((p) => p?.[field] ?? []);
  return pages.flatMap((p) => (Array.isArray(p) ? p : [p]));
}

export function dependabotExternalWorkflows({ engineChanged = false, appOrHarnessChanged = false } = {}) {
  if (!engineChanged && !appOrHarnessChanged) return [];
  const workflows = ['app-ci.yml'];
  if (engineChanged) workflows.push('engine-build.yml');
  return workflows;
}

export const DEPENDABOT_EXTERNAL_RUN_STATUSES = new Set([
  'completed',
  'in_progress',
  'queued',
  'waiting',
  'requested',
  'pending',
]);

export const DEPENDABOT_EXTERNAL_RUN_QUERY_STATUSES = [
  'success',
  'neutral',
  'failure',
  'cancelled',
  'timed_out',
  'action_required',
  'stale',
  'startup_failure',
  'in_progress',
  'queued',
  'waiting',
  'requested',
  'pending',
];

export function filterDependabotExternalRuns(runs = [], prNum, headSha) {
  return runs.filter(
    (r) =>
      r?.head_branch === 'main' &&
      r?.actor?.login === BRIDGE_BOT_LOGIN &&
      DEPENDABOT_EXTERNAL_RUN_STATUSES.has(r?.status) &&
      matchesDependabotRunTitle(r?.display_title, prNum, headSha),
  );
}

export function fetchDependabotExternalCheckRuns(
  repo,
  pr,
  files,
  prNum,
  headSha,
  execGh = gh,
  { externalRunsCache = null } = {},
) {
  if (!isDependabotPr(pr) || !isDependabotAllowedFiles(files)) {
    return [];
  }
  const workflows = dependabotExternalWorkflows(detectPrScope(files));
  if (workflows.length === 0) return [];
  const actor = encodeURIComponent(BRIDGE_BOT_LOGIN);
  const jobs = [];
  for (const workflowFile of workflows) {
    const cacheKey = `${repo}:${workflowFile}`;
    let workflowRuns = externalRunsCache instanceof Map ? externalRunsCache.get(cacheKey) : undefined;
    if (!workflowRuns) {
      const byId = new Map();
      const withoutId = [];
      for (const status of DEPENDABOT_EXTERNAL_RUN_QUERY_STATUSES) {
        const pageRuns = ghApiPaginateArray(
          `repos/${repo}/actions/workflows/${workflowFile}/runs?event=issue_comment&branch=main&actor=${actor}&status=${status}`,
          'workflow_runs',
          execGh,
        );
        for (const r of pageRuns) {
          if (r?.id != null) {
            const prev = byId.get(r.id);
            if (!prev || prev.status !== 'completed' || r.status === 'completed') {
              byId.set(r.id, r);
            }
          } else {
            withoutId.push(r);
          }
        }
      }
      workflowRuns = [...byId.values(), ...withoutId];
      if (externalRunsCache instanceof Map) externalRunsCache.set(cacheKey, workflowRuns);
    }
    const matchingRuns = filterDependabotExternalRuns(workflowRuns, prNum, headSha);
    if (matchingRuns.length > 0) {
      jobs.push(
        ...selectDependabotExternalRunJobs(matchingRuns, (r) =>
          ghApiPaginateArray(`repos/${repo}/actions/runs/${r.id}/jobs`, 'jobs', execGh),
        ),
      );
    }
  }
  return jobs;
}

const DEPENDABOT_SHORT = DEPENDABOT_LOGIN.replace(/\[bot\]$/i, '');
const REVIEW_BOT_SHORT = REVIEW_BOT_LOGIN.replace(/\[bot\]$/i, '');
const PR_MERGE_QUEUE_STATE_QUERY =
  'query($owner:String!,$name:String!,$number:Int!,$baseRef:String!,$cursor:String){repository(owner:$owner,name:$name){mergeQueue(branch:$baseRef){entries(first:50){totalCount nodes{pullRequest{number baseRefName headRefName author{__typename login} headRepository{nameWithOwner} baseRepository{nameWithOwner}}}}} pullRequest(number:$number){mergeQueueEntry{id state position}} pullRequests(states:OPEN,baseRefName:$baseRef,first:100,after:$cursor){pageInfo{hasNextPage endCursor} nodes{number isDraft baseRefName headRefName headRefOid author{__typename login} headRepository{nameWithOwner} baseRepository{nameWithOwner} labels(first:20){nodes{name}} mergeQueueEntry{id} autoMergeRequest{enabledAt} latestReviews(last:20){nodes{state authorAssociation author{__typename login} commit{oid}}} commits(last:1){nodes{commit{statusCheckRollup{state}}}}}}}}';
const SINGLE_PR_MERGE_QUEUE_ENTRY_QUERY =
  'query($owner:String!,$name:String!,$number:Int!){repository(owner:$owner,name:$name){pullRequest(number:$number){mergeQueueEntry{id state position}}}}';
const MAX_ARMED_RECONCILE_PER_PASS = 10;
const HEX_SHA_RE = /^[0-9a-f]{40}$/i;

export function isGraphqlDependabotPr(pr, { baseRef = 'main', repo = '' } = {}) {
  if (!pr || typeof pr !== 'object') return false;
  if (String(pr.baseRefName ?? '') !== baseRef) return false;
  if (!String(pr.headRefName ?? '').startsWith('dependabot/')) return false;
  const headRepo = String(pr.headRepository?.nameWithOwner ?? '');
  const baseRepo = String(pr.baseRepository?.nameWithOwner ?? '');
  if (!headRepo || headRepo !== baseRepo || (repo && headRepo !== repo)) return false;
  if (pr.author?.__typename !== 'Bot') return false;
  return String(pr.author?.login ?? '').replace(/\[bot\]$/i, '') === DEPENDABOT_SHORT;
}

function collectArmedSameRepoPrs(openPrs, { baseRef = 'main', repo = '', excludePrNumber = null } = {}) {
  const excludeNum = Number(excludePrNumber);
  const armed = [];
  for (const pr of openPrs ?? []) {
    if (!pr || typeof pr !== 'object' || pr.isDraft) continue;
    const num = Number(pr.number);
    if (!Number.isInteger(num) || num <= 0) continue;
    if (Number.isInteger(excludeNum) && excludeNum > 0 && num === excludeNum) continue;
    if (pr.mergeQueueEntry != null || pr.autoMergeRequest == null) continue;
    if (String(pr.baseRefName ?? '') !== baseRef) continue;
    const headRepo = String(pr.headRepository?.nameWithOwner ?? '');
    const baseRepo = String(pr.baseRepository?.nameWithOwner ?? '');
    if (!headRepo || headRepo !== baseRepo || (repo && headRepo !== repo)) continue;
    const headSha = String(pr.headRefOid ?? '');
    if (!HEX_SHA_RE.test(headSha)) continue;
    armed.push({
      number: num,
      headRef: String(pr.headRefName ?? ''),
      headSha,
      isDependabot: isGraphqlDependabotPr(pr, { baseRef, repo }),
    });
  }
  return armed;
}

export function summarizeBaseMergeQueue(
  mergeQueue,
  {
    baseRef = 'main',
    repo = '',
    openPrs = null,
    openPrsTruncated = false,
    excludePrNumber = null,
    excludePrNumbers = null,
  } = {},
) {
  const entries = mergeQueue?.entries;
  const rawTotal = entries?.totalCount;
  const totalCount = typeof rawTotal === 'number' ? rawTotal : Number.NaN;
  const nodes = entries?.nodes;
  if (!Number.isInteger(totalCount) || totalCount < 0 || !Array.isArray(nodes)) {
    throw new Error(`mergeQueue entries unavailable for ${repo || 'repository'}@${baseRef}`);
  }
  if (!Array.isArray(openPrs)) {
    throw new Error(`open pullRequests unavailable for ${repo || 'repository'}@${baseRef}`);
  }
  let hasDependabot = false;
  let hasUnknownEntry = false;
  for (const node of nodes) {
    const pr = node?.pullRequest;
    if (!pr) {
      hasUnknownEntry = true;
      continue;
    }
    if (isGraphqlDependabotPr(pr, { baseRef, repo })) {
      hasDependabot = true;
    }
  }
  const excludedSet = new Set(
    excludePrNumbers ? [...excludePrNumbers].map((n) => Number(n)).filter((n) => Number.isInteger(n) && n > 0) : [],
  );
  const excludeNum = Number(excludePrNumber);
  if (Number.isInteger(excludeNum) && excludeNum > 0) excludedSet.add(excludeNum);
  let armedCount = 0;
  let hasArmedDependabot = false;
  for (const pr of openPrs) {
    if (!pr || typeof pr !== 'object') {
      hasUnknownEntry = true;
      continue;
    }
    if (excludedSet.has(Number(pr.number))) continue;
    if (pr.autoMergeRequest == null) continue;
    if (String(pr.baseRefName ?? '') !== baseRef) continue;
    const headRepo = String(pr.headRepository?.nameWithOwner ?? '');
    const baseRepo = String(pr.baseRepository?.nameWithOwner ?? '');
    if (!headRepo || headRepo !== baseRepo || (repo && headRepo !== repo)) continue;
    armedCount += 1;
    if (isGraphqlDependabotPr(pr, { baseRef, repo })) {
      hasArmedDependabot = true;
    }
  }
  return {
    totalCount,
    hasDependabot,
    armedCount,
    hasArmedDependabot,
    truncated: totalCount > nodes.length || hasUnknownEntry || Boolean(openPrsTruncated),
  };
}

export function fetchSinglePrMergeQueueEntry(repo, prNum, execGh = gh) {
  const [owner, name] = String(repo).split('/');
  if (!owner || !name) {
    throw new Error(`invalid repository for mergeQueue lookup: ${repo}`);
  }
  const parsed = JSON.parse(
    execGh([
      'api',
      'graphql',
      '-F',
      `owner=${owner}`,
      '-F',
      `name=${name}`,
      '-F',
      `number=${Number(prNum)}`,
      '-f',
      `query=${SINGLE_PR_MERGE_QUEUE_ENTRY_QUERY}`,
    ]),
  );
  if (Array.isArray(parsed?.errors) && parsed.errors.length > 0) {
    throw new Error(`mergeQueue GraphQL error: ${parsed.errors.map((e) => e?.message ?? String(e)).join('; ')}`);
  }
  const repoNode = parsed?.data?.repository;
  if (!repoNode || typeof repoNode !== 'object') {
    throw new Error(`mergeQueue repository data unavailable for ${repo}`);
  }
  return repoNode.pullRequest?.mergeQueueEntry ?? null;
}

export function fetchPrMergeQueueState(
  repo,
  prNum,
  baseRef = 'main',
  execGh = gh,
  { excludePrNumbers = null } = {},
) {
  const [owner, name] = String(repo).split('/');
  if (!owner || !name) {
    throw new Error(`invalid repository for mergeQueue lookup: ${repo}`);
  }
  const resolvedBaseRef = String(baseRef || 'main');
  let mergeQueueEntry = null;
  let rawMergeQueue;
  const openPrs = [];
  let openPrsTruncated = false;
  let cursor = null;
  for (let page = 0; page < 10; page++) {
    const args = [
      'api',
      'graphql',
      '-F',
      `owner=${owner}`,
      '-F',
      `name=${name}`,
      '-F',
      `number=${Number(prNum)}`,
      '-F',
      `baseRef=${resolvedBaseRef}`,
      '-f',
      `query=${PR_MERGE_QUEUE_STATE_QUERY}`,
    ];
    if (cursor) args.push('-F', `cursor=${cursor}`);
    const parsed = JSON.parse(execGh(args));
    if (Array.isArray(parsed?.errors) && parsed.errors.length > 0) {
      throw new Error(`mergeQueue GraphQL error: ${parsed.errors.map((e) => e?.message ?? String(e)).join('; ')}`);
    }
    const repoNode = parsed?.data?.repository;
    if (!repoNode || typeof repoNode !== 'object') {
      throw new Error(`mergeQueue repository data unavailable for ${repo}`);
    }
    if (page === 0) {
      mergeQueueEntry = repoNode.pullRequest?.mergeQueueEntry ?? null;
      rawMergeQueue = repoNode.mergeQueue;
    }
    const conn = repoNode.pullRequests;
    if (!conn || !Array.isArray(conn.nodes)) {
      throw new Error(`open pullRequests unavailable for ${repo}@${resolvedBaseRef}`);
    }
    openPrs.push(...conn.nodes);
    if (!conn.pageInfo?.hasNextPage) break;
    if (!conn.pageInfo?.endCursor || page === 9) {
      openPrsTruncated = true;
      break;
    }
    cursor = conn.pageInfo.endCursor;
  }
  return {
    mergeQueueEntry,
    baseMergeQueue: summarizeBaseMergeQueue(rawMergeQueue, {
      baseRef: resolvedBaseRef,
      repo: String(repo),
      openPrs,
      openPrsTruncated,
      excludePrNumber: Number(prNum),
      excludePrNumbers,
    }),
    armedPrs: collectArmedSameRepoPrs(openPrs, {
      baseRef: resolvedBaseRef,
      repo: String(repo),
      excludePrNumber: Number(prNum),
    }),
    rawMergeQueue,
    openPrs,
    openPrsTruncated,
  };
}

export function fetchEnforcedBranchChecks(repo, baseRef = 'main', { execGh = gh } = {}) {
  for (let attempt = 1; attempt <= 2; attempt++) {
    try {
      const branchRules = ghApiPaginateArray(
        `repos/${repo}/rules/branches/${encodeURIComponent(baseRef)}`,
        null,
        execGh,
      );
      return extractEnforcedBranchChecks(branchRules);
    } catch (err) {
      process.stderr.write(
        `auto-merge-gate: failed to read branch rules for ${baseRef} (attempt ${attempt}/2): ${err?.message ?? err}\n`,
      );
    }
  }
  return null;
}

export function evaluateLivePrAutoMerge({
  repo,
  prNum,
  headSha,
  selfCheckName = '',
  enforcedChecks = undefined,
  skipIfAutoMergeArmed = false,
  externalRunsCache = null,
  prefetchedBaseMergeQueue = undefined,
  execGh = gh,
}) {
  const pr = ghApiJson(`repos/${repo}/pulls/${prNum}`, execGh);
  if (pr.head?.sha !== headSha) {
    return { decision: { action: 'skip', reason: `PR head moved (${headSha} -> ${pr.head?.sha})` }, mergeArgs: null };
  }
  if (skipIfAutoMergeArmed && pr.auto_merge != null) {
    if (isUnknownMergeability(pr)) {
      return {
        decision: {
          action: 'wait',
          reason: 'waiting: PR mergeability is still being computed by GitHub (UNKNOWN)',
          waitKind: 'mergeable',
          settleable: true,
        },
        mergeArgs: null,
        pr,
      };
    }
    if (!isConflictingPr(pr)) {
      return { decision: { action: 'skip', reason: 'PR auto-merge is already enabled' }, mergeArgs: null, pr };
    }
  }
  const files = ghApiPaginateArray(`repos/${repo}/pulls/${prNum}/files`, null, execGh);
  const reviews = ghApiPaginateArray(`repos/${repo}/pulls/${prNum}/reviews`, null, execGh);
  const checkRuns = ghApiPaginateArray(`repos/${repo}/commits/${headSha}/check-runs`, 'check_runs', execGh);
  const baseRef = String(pr.base?.ref ?? 'main');
  const resolvedEnforced =
    enforcedChecks !== undefined ? enforcedChecks : fetchEnforcedBranchChecks(repo, baseRef, { execGh });

  const prLabels = new Set((pr.labels ?? []).map((l) => (typeof l === 'string' ? l : l?.name)).filter(Boolean));
  const headRepo = String(pr.head?.repo?.full_name ?? '');
  const baseRepo = String(pr.base?.repo?.full_name ?? '');
  const prHeadRef = String(pr.head?.ref ?? '');
  const prAuthor = String(pr.user?.login ?? '');
  const isEarlySkipUnarmed =
    pr.auto_merge == null &&
    (pr.draft === true ||
      !headRepo ||
      headRepo !== baseRepo ||
      prLabels.has(HOLD_MERGE_LABEL) ||
      (!(prHeadRef.startsWith('agent/issue-') && prAuthor === WORKER_BOT_LOGIN) &&
        !isDependabotPr(pr) &&
        !prLabels.has(AUTO_MERGE_LABEL)));
  let mergeQueueLookupFailed = false;
  let baseMergeQueue;
  let armedPrs = [];
  let rawMergeQueue;
  let openPrs;
  let openPrsTruncated = false;
  if (resolvedEnforced?.hasMergeQueue && baseRef === 'main' && pr.mergeQueueEntry == null && !isEarlySkipUnarmed) {
    let fetched = false;
    for (let attempt = 1; attempt <= 2; attempt++) {
      try {
        if (prefetchedBaseMergeQueue !== undefined) {
          pr.mergeQueueEntry = fetchSinglePrMergeQueueEntry(repo, prNum, execGh);
          baseMergeQueue = prefetchedBaseMergeQueue;
        } else {
          const mqState = fetchPrMergeQueueState(repo, prNum, baseRef, execGh);
          pr.mergeQueueEntry = mqState.mergeQueueEntry;
          baseMergeQueue = mqState.baseMergeQueue;
          armedPrs = mqState.armedPrs ?? [];
          rawMergeQueue = mqState.rawMergeQueue;
          openPrs = mqState.openPrs;
          openPrsTruncated = Boolean(mqState.openPrsTruncated);
        }
        fetched = true;
        break;
      } catch (err) {
        process.stderr.write(
          `auto-merge-gate: failed to read mergeQueue state for PR #${prNum} (attempt ${attempt}/2): ${err?.message ?? err}\n`,
        );
      }
    }
    if (!fetched) mergeQueueLookupFailed = true;
  }

  const decision = evaluateAutoMerge({
    pr,
    files,
    reviews,
    checkRuns,
    externalCheckRuns: fetchDependabotExternalCheckRuns(repo, pr, files, prNum, headSha, execGh, {
      externalRunsCache,
    }),
    selfCheckName,
    enforcedChecks: resolvedEnforced,
    mergeQueueLookupFailed,
    baseMergeQueue,
  });
  const mergeArgs = buildMergeCommandArgs({
    prNum,
    repo,
    headSha,
    action: decision.action,
    hasMergeQueue: Boolean(decision.hasMergeQueue),
  });
  return {
    decision,
    mergeArgs,
    pr,
    baseMergeQueue,
    armedPrs,
    rawMergeQueue,
    openPrs,
    openPrsTruncated,
    enforcedChecks: resolvedEnforced,
  };
}

export function disarmStaleAutoMerge({ repo, prNum, execGh = gh } = {}) {
  const num = Number(prNum);
  if (!repo || !Number.isInteger(num) || num <= 0) {
    return { disarmed: false, alreadyDisarmed: false, reason: 'invalid-target' };
  }
  try {
    execGh(['pr', 'merge', String(num), '--repo', repo, '--disable-auto']);
    return { disarmed: true, alreadyDisarmed: false, reason: 'disabled-auto-merge' };
  } catch (err) {
    const msg = String(err?.stderr ?? err?.message ?? err).trim();
    if (NOT_ARMED_RE.test(msg) || ALREADY_CLOSED_PR_RE.test(msg)) {
      return { disarmed: true, alreadyDisarmed: true, reason: 'already-disarmed-or-closed', message: msg };
    }
    process.stderr.write(
      `auto-merge-gate: failed to disable stale auto-merge on PR #${num} (${msg.slice(0, 200)})\n`,
    );
    return { disarmed: false, alreadyDisarmed: false, reason: 'disarm-failed', message: msg };
  }
}

export function shouldDisarmArmedPr(decision, pr, baseMergeQueue = null, { hasMergeQueue = false } = {}) {
  if (!pr || pr.auto_merge == null) return false;
  if (hasMergeQueue ? pr.mergeQueueEntry !== null : pr.mergeQueueEntry != null) return false;
  if (decision?.action === 'block' || decision?.action === 'merge-conflict') return true;
  if (decision?.action === 'wait' && decision?.waitKind === 'mq-busy') {
    return Boolean(baseMergeQueue && !baseMergeQueue.truncated);
  }
  if (isDependabotPr(pr)) {
    if (decision?.action === 'skip' && decision?.reason !== 'PR auto-merge is already enabled') {
      return true;
    }
    if (decision?.action === 'wait' && (decision?.waitKind === 'checks' || decision?.waitKind === 'review')) {
      return true;
    }
  }
  return false;
}

// Re-evaluates and disarms stale armed non-MQ PRs (whose gates moved to block, merge-conflict, mq-busy, or for
// Dependabot PRs skip/wait checks/review) so a failed check on an armed Dependabot or worker PR never freezes
// opposite-class PRs even when no push: main sweep runs. Prioritizes armed Dependabot PRs ahead of armed workers
// before bounding to maxCheck so heavy worker traffic never starves Dependabot disarming.
// Non-worker, non-Dependabot human-armed PRs without the `auto-merge` label evaluate to `skip` and are never disarmed.
export function reconcileStaleArmedPrs({
  repo,
  armedPrs = [],
  enforcedChecks,
  externalRunsCache = null,
  rawMergeQueue = undefined,
  openPrs = null,
  openPrsTruncated = false,
  baseMergeQueueForPr = null,
  execGh = gh,
  nowMs = Date.now(),
  maxCheck = MAX_ARMED_RECONCILE_PER_PASS,
} = {}) {
  const disarmedNumbers = new Set();
  const entries = [];
  const rawList = Array.isArray(armedPrs) ? [...armedPrs] : [];
  const isDepEntry = (p) => Boolean(p?.isDependabot || isGraphqlDependabotPr(p, { baseRef: 'main', repo }));
  rawList.sort((a, b) => {
    const depDiff = Number(isDepEntry(b)) - Number(isDepEntry(a));
    if (depDiff !== 0) return depDiff;
    return Number(a?.number ?? 0) - Number(b?.number ?? 0);
  });
  if (rawList.length > maxCheck) {
    process.stderr.write(
      `auto-merge-gate: armed PR reconcile capped at ${maxCheck}/${rawList.length} (prioritizing armed Dependabot PRs first)\n`,
    );
  }
  const list = rawList.slice(0, maxCheck);
  for (const p of list) {
    const num = Number(p?.number);
    const headSha = String(p?.headSha ?? p?.headRefOid ?? '');
    const headRef = String(p?.headRef ?? p?.headRefName ?? '');
    if (!Number.isInteger(num) || num <= 0 || !HEX_SHA_RE.test(headSha)) continue;
    try {
      let prefetchedBaseMergeQueue;
      if (typeof baseMergeQueueForPr === 'function') {
        prefetchedBaseMergeQueue = baseMergeQueueForPr(num, disarmedNumbers);
      } else if (rawMergeQueue !== undefined && Array.isArray(openPrs)) {
        prefetchedBaseMergeQueue = summarizeBaseMergeQueue(rawMergeQueue, {
          baseRef: 'main',
          repo: String(repo),
          openPrs,
          openPrsTruncated: Boolean(openPrsTruncated),
          excludePrNumbers: new Set([num, ...disarmedNumbers]),
        });
      }
      const evalRes = evaluateLivePrAutoMerge({
        repo,
        prNum: num,
        headSha,
        enforcedChecks,
        skipIfAutoMergeArmed: false,
        externalRunsCache,
        prefetchedBaseMergeQueue,
        execGh,
      });
      const { decision, pr: livePr, baseMergeQueue: liveBaseMq } = evalRes;
      if (livePr && livePr.auto_merge == null && livePr.mergeQueueEntry == null) {
        disarmedNumbers.add(num);
        continue;
      }
      if (shouldDisarmArmedPr(decision, livePr, liveBaseMq, { hasMergeQueue: Boolean(enforcedChecks?.hasMergeQueue) })) {
        const disarm = disarmStaleAutoMerge({ repo, prNum: num, execGh });
        if (disarm.disarmed) disarmedNumbers.add(num);
        if (decision?.action === 'merge-conflict' && decision.issueNumber) {
          const notif = notifyMergeConflict({
            repo,
            issueNumber: decision.issueNumber,
            prNum: num,
            headSha,
            execGh,
            nowMs,
          });
          entries.push({
            number: num,
            headRef,
            headSha,
            action: notif.closedPr ? 'close-orphan' : 'merge-conflict',
            status: notif.closedPr ? 'orphan-closed' : notif.notified ? 'conflict-notified' : 'conflict-deduped',
            conflictNotified: notif.notified,
            disarmed: disarm.disarmed,
            reason: notif.closedPr ? notif.reason : decision.reason,
          });
        } else if (disarm.disarmed) {
          entries.push({
            number: num,
            headRef,
            headSha,
            action: 'disarm-auto',
            status: 'disarmed',
            reason: `${decision.reason}; disabled stale auto-merge`,
          });
        }
      }
    } catch (err) {
      const msg = String(err?.stderr ?? err?.message ?? err).trim().slice(0, 300);
      process.stderr.write(
        `auto-merge-gate: failed to re-evaluate armed PR #${num} (${msg}); keeping fail-closed MQ deferral\n`,
      );
    }
  }
  return { disarmedNumbers, entries };
}

export const MAX_RELEASE_AFTER_DISARM = 20;
export const MAX_RELEASE_INSPECT_AFTER_DISARM = 200;

function releaseCandidateEligibilityRank(pr, isDep = false) {
  const lowerSha = String(pr?.headRefOid ?? '').toLowerCase();
  const rollupState = String(pr?.commits?.nodes?.[0]?.commit?.statusCheckRollup?.state ?? '').toUpperCase();
  const revNodes = pr?.latestReviews?.nodes;
  if (!Array.isArray(revNodes)) {
    if (rollupState === 'FAILURE' || rollupState === 'ERROR') return 3;
    return 2;
  }
  let approvedOnHead = false;
  let changesRequestedOnHead = false;
  for (const r of revNodes) {
    if (!r || String(r.commit?.oid ?? '').toLowerCase() !== lowerSha) continue;
    const state = String(r.state ?? '').toUpperCase();
    if (state === 'CHANGES_REQUESTED') changesRequestedOnHead = true;
    else if (state === 'APPROVED') {
      const isOcPm =
        r.author?.__typename === 'Bot' &&
        String(r.author?.login ?? '').replace(/\[bot\]$/i, '') === REVIEW_BOT_SHORT;
      const isTrustedHuman =
        !isDep &&
        isTrustedHumanActor(
          { login: r.author?.login, type: r.author?.__typename },
          r.authorAssociation,
        );
      if (isOcPm || isTrustedHuman) approvedOnHead = true;
    }
  }
  if (changesRequestedOnHead || rollupState === 'FAILURE' || rollupState === 'ERROR') return 3;
  if (approvedOnHead) {
    return rollupState === 'SUCCESS' || rollupState === 'EXPECTED' ? 0 : 1;
  }
  return 3;
}

// Releases waiting opposite-class PRs immediately after a stale armed PR self-disarms, is disarmed via reconcile,
// or completes an Auto-Merge Gate (pr-review) recheck without re-enqueuing, so a Dependabot PR whose CodeQL fails
// or leaves MQ never leaves waiting worker or auto-merge-labeled PRs frozen until the next push: main sweep.
// Ranks candidates by GraphQL review/rollup eligibility signals ahead of ascending PR number, then caps successful
// enqueues at maxRelease and REST inspections separately at maxInspect so unready lower-numbered PRs never starve
// higher-numbered ready PRs.
export function releaseDeferredPrsAfterDisarm({
  repo,
  disarmedPrNum,
  disarmedIsDependabot = true,
  excludePrNumbers = null,
  disarmedPrNumbers = null,
  enforcedChecks,
  execGh = gh,
  nowMs = Date.now(),
  sleepFn = sleepSync,
  retryDelaysMs = [1_000, 2_000],
  maxRelease = MAX_RELEASE_AFTER_DISARM,
  maxInspect = MAX_RELEASE_INSPECT_AFTER_DISARM,
} = {}) {
  if (!repo || !enforcedChecks?.hasMergeQueue) {
    return { attempted: false, released: [], results: [], skippedReason: 'no-merge-queue' };
  }
  const disarmedNum = Number(disarmedPrNum);
  const disarmedExcluded = new Set(
    disarmedPrNumbers
      ? [...disarmedPrNumbers].map((n) => Number(n)).filter((n) => Number.isInteger(n) && n > 0)
      : [],
  );
  if (Number.isInteger(disarmedNum) && disarmedNum > 0) disarmedExcluded.add(disarmedNum);
  let mqState;
  try {
    mqState = fetchPrMergeQueueState(repo, disarmedPrNum, 'main', execGh, {
      excludePrNumbers: disarmedExcluded,
    });
  } catch (err) {
    const msg = String(err?.stderr ?? err?.message ?? err).trim().slice(0, 200);
    process.stderr.write(
      `auto-merge-gate: failed to read mergeQueue state before releasing deferred PRs after disarming #${disarmedPrNum} (${msg})\n`,
    );
    return { attempted: true, released: [], results: [], skippedReason: 'lookup-error' };
  }
  const baseMq = mqState.baseMergeQueue;
  if (!baseMq || baseMq.truncated) {
    return { attempted: true, released: [], results: [], skippedReason: 'mq-truncated' };
  }
  if (disarmedIsDependabot) {
    if (baseMq.hasDependabot || baseMq.hasArmedDependabot) {
      return { attempted: true, released: [], results: [], skippedReason: 'dependabot-still-blocking' };
    }
  } else if (baseMq.totalCount > 0 || baseMq.armedCount > 0) {
    return { attempted: true, released: [], results: [], skippedReason: 'mq-still-occupied' };
  }
  const excluded = new Set(
    excludePrNumbers ? [...excludePrNumbers].map((n) => Number(n)).filter((n) => Number.isInteger(n) && n > 0) : [],
  );
  for (const n of disarmedExcluded) excluded.add(n);
  const candidates = [];
  for (const p of mqState.openPrs ?? []) {
    if (!p || p.isDraft) continue;
    const num = Number(p.number);
    if (!Number.isInteger(num) || num <= 0 || excluded.has(num)) continue;
    if (p.mergeQueueEntry != null || p.autoMergeRequest != null) continue;
    if (String(p.baseRefName ?? '') !== 'main') continue;
    const headRepo = String(p.headRepository?.nameWithOwner ?? '');
    const baseRepo = String(p.baseRepository?.nameWithOwner ?? '');
    if (!headRepo || headRepo !== baseRepo || headRepo !== repo) continue;
    const headSha = String(p.headRefOid ?? '');
    if (!HEX_SHA_RE.test(headSha)) continue;
    const headRef = String(p.headRefName ?? '');
    const labelNames = (p.labels?.nodes ?? []).map((l) => String(l?.name ?? ''));
    if (labelNames.includes(HOLD_MERGE_LABEL)) continue;
    const isDep = isGraphqlDependabotPr(p, { baseRef: 'main', repo });
    if (disarmedIsDependabot) {
      if (isDep) continue;
      if (!headRef.startsWith('agent/issue-') && !labelNames.includes(AUTO_MERGE_LABEL)) continue;
    } else if (!isDep) {
      continue;
    }
    candidates.push({
      number: num,
      headRef,
      headSha,
      isDependabot: isDep,
      rank: releaseCandidateEligibilityRank(p, isDep),
    });
  }
  candidates.sort((a, b) => a.rank - b.rank || a.number - b.number);
  const externalRunsCache = new Map();
  const loopBaseMq = { ...baseMq };
  const released = [];
  const results = [];
  let inspected = 0;
  for (const cand of candidates) {
    if (released.length >= maxRelease) break;
    if (inspected >= maxInspect) break;
    inspected++;
    try {
      const candEval = evaluateLivePrAutoMerge({
        repo,
        prNum: cand.number,
        headSha: cand.headSha,
        enforcedChecks,
        skipIfAutoMergeArmed: true,
        externalRunsCache,
        prefetchedBaseMergeQueue: loopBaseMq,
        execGh,
      });
      if (candEval.decision?.waitKind === 'mq-busy') {
        results.push({
          number: cand.number,
          headRef: cand.headRef,
          headSha: cand.headSha,
          status: 'mq-busy-skipped',
          reason: candEval.decision.reason,
        });
        break;
      }
      if (!candEval.mergeArgs) {
        if (candEval.decision?.action === 'merge-conflict' && candEval.decision.issueNumber) {
          const notif = notifyMergeConflict({
            repo,
            issueNumber: candEval.decision.issueNumber,
            prNum: cand.number,
            headSha: cand.headSha,
            execGh,
            nowMs,
          });
          results.push({
            number: cand.number,
            headRef: cand.headRef,
            headSha: cand.headSha,
            action: notif.closedPr ? 'close-orphan' : 'merge-conflict',
            status: notif.closedPr ? 'orphan-closed' : notif.notified ? 'conflict-notified' : 'conflict-deduped',
            reason: notif.closedPr ? notif.reason : candEval.decision.reason,
          });
          continue;
        }
        results.push({
          number: cand.number,
          headRef: cand.headRef,
          headSha: cand.headSha,
          status: candEval.decision?.action ?? 'skip',
          reason: candEval.decision?.reason ?? '',
        });
        continue;
      }
      const workerIssueNum =
        String(candEval.pr?.user?.login ?? '') === WORKER_BOT_LOGIN
          ? extractWorkerIssueNumber(candEval.pr?.head?.ref ?? '')
          : null;
      if (workerIssueNum) {
        let orphanClosed = false;
        try {
          const orphan = closeOrphanPrIfIssueClosed({
            repo,
            issueNumber: workerIssueNum,
            prNum: cand.number,
            execGh,
          });
          if (orphan.closed) {
            orphanClosed = true;
            results.push({
              number: cand.number,
              headRef: cand.headRef,
              headSha: cand.headSha,
              status: 'orphan-closed',
              reason: orphan.reason,
            });
          }
        } catch (err) {
          process.stderr.write(
            `auto-merge-gate: failed to check linked issue #${workerIssueNum} before releasing deferred PR #${cand.number} (${String(err?.message ?? err).slice(0, 200)}); continuing\n`,
          );
        }
        if (orphanClosed) continue;
      }
      const outcome = executeMergeWithRetry({
        mergeArgs: candEval.mergeArgs,
        decision: candEval.decision,
        prNum: cand.number,
        repo,
        headSha: cand.headSha,
        execGh,
        sleepFn,
        retryDelaysMs,
      });
      if (
        outcome.outcome === 'already-queued-or-armed' ||
        outcome.outcome === 'already-merged' ||
        outcome.outcome === 'skipped-stale-race'
      ) {
        results.push({
          number: cand.number,
          headRef: cand.headRef,
          headSha: cand.headSha,
          status: 'race-skipped',
          error: String(outcome.message ?? '').slice(0, 300),
        });
        if (outcome.outcome === 'already-queued-or-armed') {
          loopBaseMq.totalCount += 1;
          if (cand.isDependabot) loopBaseMq.hasDependabot = true;
          if (!disarmedIsDependabot) break;
        }
        continue;
      }
      released.push(cand.number);
      loopBaseMq.totalCount += 1;
      if (cand.isDependabot) loopBaseMq.hasDependabot = true;
      results.push({
        number: cand.number,
        headRef: cand.headRef,
        headSha: cand.headSha,
        action: candEval.decision.action,
        status: 'enqueued',
        mergeArgs: outcome.args ?? candEval.mergeArgs,
      });
      if (!disarmedIsDependabot) break;
    } catch (err) {
      const msg = String(err?.stderr ?? err?.message ?? err).trim();
      const isBenign = ALREADY_MERGED_RE.test(msg) || ALREADY_QUEUED_RE.test(msg) || STALE_PR_RE.test(msg);
      results.push({
        number: cand.number,
        headRef: cand.headRef,
        headSha: cand.headSha,
        status: isBenign ? 'race-skipped' : 'error',
        error: msg.slice(0, 300),
      });
      if (!disarmedIsDependabot && ALREADY_QUEUED_RE.test(msg)) break;
    }
  }
  return { attempted: true, evaluated: inspected, released, results };
}

export function closeOrphanPrIfIssueClosed({ repo, issueNumber, prNum, execGh = gh } = {}) {
  const issueNum = Number(issueNumber);
  const prNumber = Number(prNum);
  if (!repo || !Number.isInteger(issueNum) || issueNum <= 0 || !Number.isInteger(prNumber) || prNumber <= 0) {
    return { closed: false, issueState: null };
  }
  const issue = ghApiJson(`repos/${repo}/issues/${issueNum}`, execGh);
  const issueState = String(issue?.state ?? '').toLowerCase();
  if (issueState !== 'closed') {
    return { closed: false, issueState: issueState || null };
  }
  const comment = `Closing orphan PR #${prNumber} (\`agent/issue-${issueNum}\`): linked issue #${issueNum} is already closed.`;
  try {
    execGh(['pr', 'close', String(prNumber), '--repo', repo, '--comment', comment]);
    return {
      closed: true,
      issueState: 'closed',
      issueNumber: issueNum,
      prNumber,
      reason: 'linked-issue-closed',
    };
  } catch (err) {
    const msg = String(err?.stderr ?? err?.message ?? err).trim();
    if (ALREADY_CLOSED_PR_RE.test(msg)) {
      return {
        closed: true,
        alreadyClosed: true,
        issueState: 'closed',
        issueNumber: issueNum,
        prNumber,
        reason: 'linked-issue-closed',
      };
    }
    throw err;
  }
}

export function notifyMergeConflict({
  repo,
  issueNumber,
  prNum,
  headSha = '',
  execGh = gh,
  nowMs = Date.now(),
  dedupeWindowMs = MERGE_CONFLICT_DEDUPE_WINDOW_MS,
  issueState = undefined,
} = {}) {
  const issueNum = Number(issueNumber);
  const prNumber = Number(prNum);
  if (!repo || !Number.isInteger(issueNum) || issueNum <= 0 || !Number.isInteger(prNumber) || prNumber <= 0) {
    return { notified: false, skipped: true, reason: 'invalid-target' };
  }
  if (String(issueState ?? '').toLowerCase() !== 'open') {
    const orphan = closeOrphanPrIfIssueClosed({ repo, issueNumber: issueNum, prNum: prNumber, execGh });
    if (orphan.closed) {
      return {
        notified: false,
        skipped: true,
        closedPr: true,
        reason: 'linked-issue-closed',
        issueNumber: issueNum,
        prNumber,
        headSha,
      };
    }
  }
  const shaShort = String(headSha ?? '').slice(0, 12).toLowerCase();
  const marker = `<!-- harness-v2:restack-conflict pr=#${prNumber} -->`;
  const comments = ghApiPaginateArray(`repos/${repo}/issues/${issueNum}/comments`, null, execGh);
  for (let i = comments.length - 1; i >= 0; i--) {
    const c = comments[i];
    if (c?.user?.type !== 'Bot' || String(c?.user?.login ?? '') !== WORKER_BOT_LOGIN) continue;
    const body = String(c?.body ?? '').trim();
    if (!body.startsWith(marker)) continue;
    if (shaShort && !body.toLowerCase().includes(shaShort)) continue;
    const createdMs = Date.parse(String(c?.created_at ?? ''));
    if (Number.isFinite(createdMs) && nowMs - createdMs < dedupeWindowMs) {
      return {
        notified: false,
        skipped: true,
        reason: 'recent-conflict-notified',
        issueNumber: issueNum,
        prNumber,
        headSha,
      };
    }
  }
  const body = `${marker} PR #${prNumber} (\`agent/issue-${issueNum}\`, head \`${shaShort || 'unknown'}\`) has merge conflicts with \`main\`; requesting merge-conflict recovery.`;
  execGh(['issue', 'comment', String(issueNum), '--repo', repo, '--body', body]);
  return {
    notified: true,
    skipped: false,
    reason: 'posted-restack-conflict',
    issueNumber: issueNum,
    prNumber,
    headSha,
  };
}

export function executeMergeWithRetry({
  mergeArgs,
  decision = {},
  prNum,
  repo,
  headSha,
  execGh = gh,
  sleepFn = sleepSync,
  retryDelaysMs = DEFAULT_MERGE_RETRY_DELAYS_MS,
} = {}) {
  let currentArgs = [...mergeArgs];
  let fellBackToDirect = false;
  let attempt = 0;
  for (;;) {
    try {
      execGh(currentArgs);
      const isAuto = currentArgs.includes('--auto');
      const status = isAuto ? 'queued-or-armed' : fellBackToDirect ? 'merged-direct-fallback' : 'merged';
      return {
        ok: true,
        outcome: status,
        merged: !isAuto,
        queued: isAuto,
        attempts: attempt + 1,
        args: currentArgs,
        status,
      };
    } catch (err) {
      const msg = String(err?.stderr ?? err?.message ?? err).trim();
      if (ALREADY_MERGED_RE.test(msg)) {
        process.stderr.write(`auto-merge-gate: already merged (${msg.slice(0, 200)}); treating as completed merge\n`);
        return {
          ok: true,
          outcome: 'already-merged',
          merged: true,
          queued: false,
          attempts: attempt + 1,
          args: currentArgs,
          status: 'already-merged',
          message: msg,
        };
      }
      if (ALREADY_QUEUED_RE.test(msg)) {
        process.stderr.write(`auto-merge-gate: already queued or auto-merge armed (${msg.slice(0, 200)})\n`);
        return {
          ok: true,
          outcome: 'already-queued-or-armed',
          merged: false,
          queued: true,
          attempts: attempt + 1,
          args: currentArgs,
          status: 'already-queued-or-armed',
          message: msg,
        };
      }
      if (STALE_PR_RE.test(msg)) {
        process.stderr.write(`auto-merge-gate: skipped merge (PR closed or head superseded: ${msg.slice(0, 200)})\n`);
        return {
          ok: true,
          outcome: 'skipped-stale-race',
          merged: false,
          queued: false,
          attempts: attempt + 1,
          args: currentArgs,
          status: 'skipped-stale-race',
          message: msg,
        };
      }
      if (!fellBackToDirect && !decision?.hasMergeQueue && currentArgs.includes('--auto') && CLEAN_STATUS_RE.test(msg)) {
        const directArgs = buildMergeCommandArgs({
          prNum,
          repo,
          headSha,
          action: 'merge-now',
          hasMergeQueue: false,
        });
        if (directArgs) {
          process.stderr.write(
            `auto-merge-gate: --auto rejected as clean status without merge queue; retrying with direct --merge\n`,
          );
          currentArgs = directArgs;
          fellBackToDirect = true;
          continue;
        }
      }
      if (attempt < retryDelaysMs.length) {
        const delayMs = retryDelaysMs[attempt];
        process.stderr.write(
          `auto-merge-gate: gh pr merge attempt ${attempt + 1}/${retryDelaysMs.length + 1} failed (${msg.slice(0, 200)}); retrying in ${Math.round(delayMs / 1000)}s\n`,
        );
        sleepFn(delayMs);
        attempt++;
        continue;
      }
      throw err;
    }
  }
}

export function runCheckAndMerge({
  repo,
  prNum,
  headSha,
  selfCheckName = '',
  evaluate = evaluateLivePrAutoMerge,
  execGh = gh,
  sleepFn = sleepSync,
  nowFn = Date.now,
  maxSettleMs = DEFAULT_MAX_SETTLE_MS,
  pollDelaysMs = DEFAULT_SETTLE_POLL_DELAYS_MS,
  retryDelaysMs = DEFAULT_MERGE_RETRY_DELAYS_MS,
} = {}) {
  const startedAt = nowFn();
  let polls = 0;
  let result;
  let cachedBaseMergeQueue;
  let usedCachedBaseMqOnFinal = false;
  for (;;) {
    const useCached = polls > 0 && cachedBaseMergeQueue !== undefined;
    result = evaluate({
      repo,
      prNum,
      headSha,
      selfCheckName,
      execGh,
      ...(useCached ? { prefetchedBaseMergeQueue: cachedBaseMergeQueue } : {}),
    });
    usedCachedBaseMqOnFinal = useCached;
    if (!useCached && result.baseMergeQueue && !result.baseMergeQueue.truncated) {
      cachedBaseMergeQueue = result.baseMergeQueue;
    }
    if (!isFastSettlingWait(result.decision)) break;
    const elapsed = nowFn() - startedAt;
    if (elapsed >= maxSettleMs) break;
    const baseDelay = pollDelaysMs[Math.min(polls, pollDelaysMs.length - 1)] ?? 10_000;
    const delayMs = Math.min(baseDelay, Math.max(0, maxSettleMs - elapsed));
    if (delayMs <= 0) break;
    process.stderr.write(
      `auto-merge-gate: fast-settling wait (${result.decision.reason}); retrying in ${Math.round(delayMs / 1000)}s (${Math.round(elapsed / 1000)}s/${Math.round(maxSettleMs / 1000)}s)\n`,
    );
    sleepFn(delayMs);
    polls++;
  }
  if (usedCachedBaseMqOnFinal && (result.mergeArgs || result.decision?.waitKind === 'mq-busy')) {
    result = evaluate({ repo, prNum, headSha, selfCheckName, execGh });
    polls++;
  }
  let reconciledArmed = null;
  let reconciledBlockingArmed = [];
  if (
    result.decision?.action === 'wait' &&
    result.decision?.waitKind === 'mq-busy' &&
    result.baseMergeQueue &&
    !result.baseMergeQueue.truncated &&
    Array.isArray(result.armedPrs) &&
    result.armedPrs.length > 0
  ) {
    const depSelf = isDependabotPr(result.pr ?? {});
    const blockingArmed = depSelf
      ? result.baseMergeQueue.totalCount === 0
        ? result.armedPrs
        : []
      : !result.baseMergeQueue.hasDependabot
        ? result.armedPrs.filter((p) => p.isDependabot)
        : [];
    if (blockingArmed.length > 0) {
      reconciledBlockingArmed = blockingArmed;
      reconciledArmed = reconcileStaleArmedPrs({
        repo,
        armedPrs: blockingArmed,
        enforcedChecks: result.enforcedChecks,
        rawMergeQueue: result.rawMergeQueue,
        openPrs: result.openPrs,
        openPrsTruncated: result.openPrsTruncated,
        execGh,
        nowMs: nowFn(),
      });
      if (reconciledArmed.disarmedNumbers.size > 0) {
        result = evaluate({ repo, prNum, headSha, selfCheckName, execGh });
        polls++;
      }
    }
  }
  let mergeOutcome = null;
  let conflictNotification = null;
  let orphanClosure = null;
  let autoMergeDisarm = null;
  let releasedDeferredPrs = null;
  if (
    shouldDisarmArmedPr(result.decision, result.pr, result.baseMergeQueue, {
      hasMergeQueue: Boolean(result.enforcedChecks?.hasMergeQueue),
    })
  ) {
    autoMergeDisarm = disarmStaleAutoMerge({ repo, prNum, execGh });
    if (autoMergeDisarm?.disarmed && result.enforcedChecks?.hasMergeQueue) {
      releasedDeferredPrs = releaseDeferredPrsAfterDisarm({
        repo,
        disarmedPrNum: Number(prNum),
        disarmedIsDependabot: isDependabotPr(result.pr ?? {}),
        enforcedChecks: result.enforcedChecks,
        execGh,
        sleepFn,
        retryDelaysMs,
      });
    }
  }
  if (result.decision?.action === 'merge-conflict' && result.decision.issueNumber) {
    let checkedIssueState;
    try {
      const orphan = closeOrphanPrIfIssueClosed({
        repo,
        issueNumber: result.decision.issueNumber,
        prNum,
        execGh,
      });
      if (orphan.closed) orphanClosure = orphan;
      checkedIssueState = orphan.issueState ?? undefined;
    } catch (err) {
      process.stderr.write(
        `auto-merge-gate: failed to check linked issue #${result.decision.issueNumber} state before conflict notification (${String(err?.message ?? err).slice(0, 200)}); continuing\n`,
      );
    }
    if (orphanClosure) {
      conflictNotification = {
        notified: false,
        skipped: true,
        closedPr: true,
        reason: orphanClosure.reason,
        issueNumber: orphanClosure.issueNumber,
        prNumber: orphanClosure.prNumber,
        headSha,
      };
    } else {
      conflictNotification = notifyMergeConflict({
        repo,
        issueNumber: result.decision.issueNumber,
        prNum,
        headSha,
        execGh,
        nowMs: nowFn(),
        issueState: checkedIssueState ?? 'open',
      });
    }
  } else if (result.mergeArgs) {
    const workerIssueNumber =
      String(result.pr?.user?.login ?? '') === WORKER_BOT_LOGIN
        ? extractWorkerIssueNumber(result.pr?.head?.ref ?? '')
        : null;
    if (workerIssueNumber) {
      try {
        const orphan = closeOrphanPrIfIssueClosed({ repo, issueNumber: workerIssueNumber, prNum, execGh });
        if (orphan.closed) orphanClosure = orphan;
      } catch (err) {
        process.stderr.write(
          `auto-merge-gate: failed to check linked issue #${workerIssueNumber} state before merge (${String(err?.message ?? err).slice(0, 200)}); continuing\n`,
        );
      }
    }
    if (!orphanClosure) {
      mergeOutcome = executeMergeWithRetry({
        mergeArgs: result.mergeArgs,
        decision: result.decision,
        prNum,
        repo,
        headSha,
        execGh,
        sleepFn,
        retryDelaysMs,
      });
    }
  }
  if (reconciledArmed?.disarmedNumbers.size > 0 && result.enforcedChecks?.hasMergeQueue) {
    const disarmedEntries = reconciledBlockingArmed.filter((p) => reconciledArmed.disarmedNumbers.has(Number(p?.number)));
    const disarmedDep = disarmedEntries.find((p) => Boolean(p?.isDependabot));
    const disarmedNonDep = disarmedEntries.find((p) => !p?.isDependabot);
    const excludePrNumbers = new Set([
      Number(prNum),
      ...reconciledArmed.disarmedNumbers,
      ...(releasedDeferredPrs?.released ?? []),
    ]);
    const disarmedPrNumbers = new Set([
      ...reconciledArmed.disarmedNumbers,
      ...(autoMergeDisarm?.disarmed ? [Number(prNum)] : []),
    ]);
    let reconcileRelease = null;
    if (disarmedDep) {
      reconcileRelease = releaseDeferredPrsAfterDisarm({
        repo,
        disarmedPrNum: Number(disarmedDep.number),
        disarmedIsDependabot: true,
        excludePrNumbers,
        disarmedPrNumbers,
        enforcedChecks: result.enforcedChecks,
        execGh,
        sleepFn,
        retryDelaysMs,
      });
    } else if (disarmedNonDep && !mergeOutcome?.queued) {
      reconcileRelease = releaseDeferredPrsAfterDisarm({
        repo,
        disarmedPrNum: Number(disarmedNonDep.number),
        disarmedIsDependabot: false,
        excludePrNumbers,
        disarmedPrNumbers,
        enforcedChecks: result.enforcedChecks,
        execGh,
        sleepFn,
        retryDelaysMs,
      });
    }
    if (reconcileRelease) {
      releasedDeferredPrs = releasedDeferredPrs
        ? {
            attempted: Boolean(releasedDeferredPrs.attempted || reconcileRelease.attempted),
            evaluated: (releasedDeferredPrs.evaluated ?? 0) + (reconcileRelease.evaluated ?? 0),
            released: [...new Set([...(releasedDeferredPrs.released ?? []), ...(reconcileRelease.released ?? [])])],
            results: [...(releasedDeferredPrs.results ?? []), ...(reconcileRelease.results ?? [])],
          }
        : reconcileRelease;
    }
  }
  if (
    !releasedDeferredPrs &&
    selfCheckName === 'Auto-Merge Gate (pr-review)' &&
    !result.mergeArgs &&
    !autoMergeDisarm?.disarmed &&
    result.enforcedChecks?.hasMergeQueue &&
    result.pr?.mergeQueueEntry === null &&
    result.pr?.auto_merge == null &&
    result.decision?.waitKind !== 'mq-busy' &&
    result.decision?.waitKind !== 'lookup' &&
    result.decision?.waitKind !== 'mergeable'
  ) {
    releasedDeferredPrs = releaseDeferredPrsAfterDisarm({
      repo,
      disarmedPrNum: Number(prNum),
      disarmedIsDependabot: isDependabotPr(result.pr ?? {}),
      enforcedChecks: result.enforcedChecks,
      execGh,
      sleepFn,
      retryDelaysMs,
    });
  }
  return {
    ...result,
    polls: polls + 1,
    mergeOutcome,
    conflictNotification,
    orphanClosure,
    autoMergeDisarm,
    reconciledArmed,
    releasedDeferredPrs,
  };
}

export function autoMergeExitCode(decision = {}) {
  if (decision?.action === 'wait' && (decision.waitKind === 'lookup' || decision.waitKind === 'mergeable')) {
    return 1;
  }
  return 0;
}

function main(argv) {
  const [cmd, prNum, headSha, selfCheckName = ''] = argv;
  if (cmd !== 'check-and-merge' || !prNum || !headSha) {
    process.stderr.write('usage: auto-merge-gate.mjs check-and-merge PR_NUMBER HEAD_SHA [SELF_CHECK_NAME]\n');
    return 2;
  }
  const repo = process.env.GH_REPO || process.env.GITHUB_REPOSITORY;
  if (!repo) {
    process.stderr.write('auto-merge-gate: GH_REPO or GITHUB_REPOSITORY is required\n');
    return 2;
  }

  const { decision, mergeOutcome, conflictNotification, orphanClosure, autoMergeDisarm, releasedDeferredPrs } =
    runCheckAndMerge({
      repo,
      prNum,
      headSha,
      selfCheckName,
    });
  if (autoMergeDisarm) {
    process.stderr.write(
      `auto-merge-gate: auto-merge-disarmed=${Boolean(autoMergeDisarm.disarmed)} reason=${autoMergeDisarm.reason}\n`,
    );
  }
  if (releasedDeferredPrs?.attempted) {
    process.stderr.write(
      `auto-merge-gate: released-deferred-prs=${releasedDeferredPrs.released.length}${releasedDeferredPrs.skippedReason ? ` skipped=${releasedDeferredPrs.skippedReason}` : ''}\n`,
    );
  }
  if (conflictNotification) {
    process.stderr.write(
      `auto-merge-gate: conflict-notified=${Boolean(conflictNotification.notified)} reason=${conflictNotification.reason} issue=#${conflictNotification.issueNumber ?? '?'}\n`,
    );
  }
  if (orphanClosure) {
    process.stderr.write(
      `auto-merge-gate: orphan-pr-closed=${Boolean(orphanClosure.closed)} reason=${orphanClosure.reason} issue=#${orphanClosure.issueNumber ?? '?'}\n`,
    );
  }
  if (mergeOutcome) {
    process.stderr.write(
      `auto-merge-gate: outcome=${mergeOutcome.outcome} merged=${Boolean(mergeOutcome.merged)} queued=${Boolean(mergeOutcome.queued)} attempts=${mergeOutcome.attempts}\n`,
    );
  }
  const output = {
    ...decision,
    ...(autoMergeDisarm ? { autoMergeDisarm } : {}),
    ...(releasedDeferredPrs ? { releasedDeferredPrs } : {}),
    ...(conflictNotification ? { conflictNotification } : {}),
    ...(orphanClosure ? { orphanClosure } : {}),
    ...(mergeOutcome
      ? {
          mergeOutcome: {
            status: mergeOutcome.status,
            outcome: mergeOutcome.outcome,
            merged: Boolean(mergeOutcome.merged),
            queued: Boolean(mergeOutcome.queued),
            attempts: mergeOutcome.attempts,
          },
        }
      : {}),
  };
  console.log(JSON.stringify(output, null, 2));
  const exitCode = autoMergeExitCode(decision);
  if (exitCode !== 0) {
    process.stderr.write(
      `auto-merge-gate: settle loop exhausted on transient waitKind=${decision.waitKind}; exiting ${exitCode} to trigger cooldown-gated auto-merge:recheck\n`,
    );
  }
  return exitCode;
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  try {
    process.exitCode = main(process.argv.slice(2));
  } catch (err) {
    process.stderr.write(`auto-merge-gate: ${err?.message ?? err}\n`);
    process.exitCode = 1;
  }
}
