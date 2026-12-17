#!/usr/bin/env node
// tools/harness/auto-merge-gate.mjs check-and-merge PR_NUMBER HEAD_SHA [SELF_CHECK_NAME]
// Deterministic Harness V3 auto-merge gate:
// Enforces HRN-01 locked path hold (human merge required), TST-12 perf-gate baseline anti-ratchet,
// native oc-pm[bot] APPROVED review on exact HEAD SHA, scope-matched CI/E2E/Perf checks,
// Dependabot dual-path external run verification (L-110/L-128), CodeQL arm-auto, GitHub 3000-file
// cap fail-closed guard, fail-closed bidirectional Merge Queue isolation via GraphQL lookup,
// and stale armed-PR disarm/reconciliation so failed armed PRs never freeze opposite-class PRs.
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
import { PERF_BASELINE_PATH, checkBaselineRatchet } from './diff-review.mjs';

export const AUTO_MERGE_LABEL = 'auto-merge';
export const HOLD_MERGE_LABEL = 'do-not-merge';

export const CHECK_TIER0 = 'Tier-0 Fast Gate';
export const CHECK_BUILD_ENGINE = 'Build Engine & Bundle';
export const CHECK_RESOLVE_DEPENDABOT_ENGINE = 'Resolve Dependabot Engine Target';
export const CHECK_BUILD_DEPENDABOT_ENGINE = 'Build Dependabot Rust & App (Zero-Secret)';
export const CHECK_BUNDLE_DEPENDABOT_ENGINE = 'Bundle Dependabot Engine (Zero-emsdk Cached)';
export const CHECK_VERIFY_DEPENDABOT_ENGINE = 'Verify Dependabot Engine Bundle (Trusted Main)';
export const CHECK_LLM_REVIEW = 'LLM Code Review';
export const TIER1_CHECKS = Object.freeze([
  'Tier-1 E2E (smoke-dpr1)',
  'Tier-1 E2E (smoke-dpr2)',
  'Tier-1 E2E (regression-dpr1)',
  'Tier-1 E2E (regression-dpr2)',
  'Tier-1 Perf Gate',
]);

const FAILING_CONCLUSIONS = new Set([
  'failure',
  'cancelled',
  'timed_out',
  'action_required',
  'stale',
  'startup_failure',
]);
export const TRUSTED_REVIEW_ASSOC = new Set(['OWNER', 'MEMBER', 'COLLABORATOR']);
// Strictly L-110 dependency manifest/lockfile allowlist (never includes HRN-01 locked pm-work/project-bridge/).
const DEPENDABOT_ALLOWED_FILE_RE =
  /^(?:app\/package(?:-lock)?\.json|lift\/(?:(?!\.{1,2}(?:\/|$))[A-Za-z0-9._-]+\/)*Cargo\.(?:toml|lock))$/;

export const FAST_SETTLING_CHECKS = new Set([
  'Merge Gate (app-ci)',
  'Merge Gate (engine-build)',
  'Submit LLM Review Verdict',
  'Detect Scope',
]);

export const DEFAULT_MAX_SETTLE_MS = 120_000;
export const DEFAULT_SETTLE_POLL_DELAYS_MS = [5_000, 10_000, 15_000];
export const DEFAULT_MERGE_RETRY_DELAYS_MS = [3_000, 6_000, 12_000];
const MAX_ARMED_RECONCILE_PER_PASS = 10;
const HEX_SHA_RE = /^[0-9a-f]{40}$/i;

const ALREADY_MERGED_RE = /already merged/i;
const ALREADY_QUEUED_RE = /already in(?: the)? merge queue|already enabled/i;
const STALE_PR_RE = /not open|head branch was modified|(?:head|commit)[^.\n]*does not match/i;
const NOT_ARMED_RE = /auto-merge is not enabled|not enabled for this pull request/i;
const ALREADY_CLOSED_PR_RE = /pull request is (?:closed|merged)|not open/i;
const DEPENDABOT_SHORT = DEPENDABOT_LOGIN.replace(/\[bot\]$/i, '');

const PR_MERGE_QUEUE_STATE_QUERY =
  'query($owner:String!,$name:String!,$number:Int!,$baseRef:String!,$cursor:String){repository(owner:$owner,name:$name){mergeQueue(branch:$baseRef){entries(first:50){totalCount nodes{pullRequest{number baseRefName headRefName author{__typename login} headRepository{nameWithOwner} baseRepository{nameWithOwner}}}}} pullRequest(number:$number){mergeQueueEntry{id state position}} pullRequests(states:OPEN,baseRefName:$baseRef,first:100,after:$cursor){pageInfo{hasNextPage endCursor} nodes{number isDraft baseRefName headRefName headRefOid author{__typename login} headRepository{nameWithOwner} baseRepository{nameWithOwner} mergeQueueEntry{id} autoMergeRequest{enabledAt}}}}}';
const SINGLE_PR_MERGE_QUEUE_ENTRY_QUERY =
  'query($owner:String!,$name:String!,$number:Int!){repository(owner:$owner,name:$name){pullRequest(number:$number){mergeQueueEntry{id state position}}}}';

export const DEPENDABOT_EXTERNAL_RUN_STATUSES = new Set([
  'completed',
  'in_progress',
  'queued',
  'waiting',
  'requested',
  'pending',
]);
export const DEPENDABOT_EXTERNAL_RUN_QUERY_STATUSES = Object.freeze([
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
]);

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
    if (typeof f === 'object' && f !== null && String(f.status ?? '').toLowerCase() === 'removed') return false;
    const names = fileNames(f);
    return names.length > 0 && names.every((name) => DEPENDABOT_ALLOWED_FILE_RE.test(name));
  });
}

export function touchesProtectedHarness(files = []) {
  return files.some((f) => fileNames(f).some((name) => name.startsWith('.github/') || isLockedGatingPath(name)));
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
      p === 'tools/place-plugin-dlls.mjs' ||
      p.startsWith('tools/external-inputs/') ||
      p.startsWith('tools/plugin-layout/') ||
      p === '.github/workflows/ci.yml' ||
      p === '.github/workflows/app-ci.yml' ||
      p === '.github/workflows/engine-build.yml' ||
      p.startsWith('.github/actions/') ||
      /^tools\/harness\/(?:run-engine-|extract-|bundle-cache-key|verify-engine-bundle).*\.sh$/.test(p),
  );
  const appOrHarnessChanged = names.some(
    (p) =>
      p.startsWith('app/') ||
      p.startsWith('guard/') ||
      p.startsWith('tools/e2e/') ||
      p.startsWith('tools/ab/') ||
      p.startsWith('tools/harness/') ||
      p.startsWith('tools/perf-gate/') ||
      p.startsWith('spec/') ||
      p === '.github/workflows/ci.yml' ||
      p === '.github/workflows/app-ci.yml' ||
      p === '.github/workflows/engine-build.yml' ||
      p.startsWith('.github/actions/'),
  );
  return { engineChanged, appOrHarnessChanged };
}

export function requiredChecksForScope({ engineChanged, appOrHarnessChanged }) {
  const req = [CHECK_TIER0, CHECK_LLM_REVIEW];
  if (engineChanged) req.push(CHECK_BUILD_ENGINE, ...TIER1_CHECKS);
  else if (appOrHarnessChanged) req.push(...TIER1_CHECKS);
  return req;
}

function normalizeCheckName(name = '') {
  const s = String(name).trim();
  if (s.startsWith('Tier-0 Fast Gate')) return CHECK_TIER0;
  if (s.startsWith('Build Engine & Bundle')) return CHECK_BUILD_ENGINE;
  if (s.startsWith('Tier-1 Perf Gate')) return 'Tier-1 Perf Gate';
  const e2eMatch = /^Tier-1 E2E \((smoke-dpr1|smoke-dpr2|regression-dpr1|regression-dpr2)(?:,[^)]*)?\)$/.exec(s);
  if (e2eMatch) return `Tier-1 E2E (${e2eMatch[1]})`;
  return s;
}

export function latestCheckRunsByName(checkRuns = []) {
  const map = new Map();
  for (const run of checkRuns) {
    if (!run?.name) continue;
    const canonical = normalizeCheckName(run.name);
    const prev = map.get(canonical);
    if (!prev || Number(run.id ?? 0) >= Number(prev.id ?? 0)) {
      map.set(canonical, run);
    }
  }
  return map;
}

export function isTrustedHumanActor(user, authorAssociation) {
  const login = String(user?.login ?? '');
  if (!login) return false;
  if (String(user?.type ?? '').toLowerCase() === 'bot' || login.toLowerCase().endsWith('[bot]')) return false;
  return TRUSTED_OPERATOR_LOGINS.has(login) || TRUSTED_REVIEW_ASSOC.has(String(authorAssociation ?? '').toUpperCase());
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
    if (r.state === 'CHANGES_REQUESTED') changesRequestedBy.push(r.login);
    else if (r.state === 'APPROVED' && (!headSha || r.commitId === headSha)) approvedBy.push(r.login);
  }
  return { approvedBy, changesRequestedBy };
}

export function isCodeQlCheck(name = '') {
  const s = String(name).trim();
  return /codeql/i.test(s) || /^Analyze \([^)]+\)$/i.test(s);
}

export function isAutoMergeCheck(name = '', selfCheckName = '') {
  return Boolean(selfCheckName && name === selfCheckName) || String(name).startsWith('Auto-Merge Gate');
}

export function isNonBlockingPreviewCheck(name = '') {
  return String(name).startsWith('Deploy PR Worker Preview');
}

export function extractEnforcedBranchChecks(branchRules = []) {
  let hasCodeScanningCodeQl = false;
  let hasMergeQueue = false;
  const requiredContexts = new Set();
  for (const rule of branchRules) {
    if (rule?.type === 'code_scanning') {
      const tools = rule?.parameters?.code_scanning_tools ?? [];
      if (tools.some((t) => String(t?.tool ?? '').toLowerCase() === 'codeql')) hasCodeScanningCodeQl = true;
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
  const totalCount = typeof entries?.totalCount === 'number' ? entries.totalCount : Number.NaN;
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
    if (isGraphqlDependabotPr(pr, { baseRef, repo })) hasDependabot = true;
  }
  const excludedSet = new Set(
    excludePrNumbers ? [...excludePrNumbers].map(Number).filter((n) => Number.isInteger(n) && n > 0) : [],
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
    if (isGraphqlDependabotPr(pr, { baseRef, repo })) hasArmedDependabot = true;
  }
  return {
    totalCount,
    hasDependabot,
    armedCount,
    hasArmedDependabot,
    truncated: totalCount > nodes.length || hasUnknownEntry || Boolean(openPrsTruncated),
  };
}

export function isConflictingPr(pr = {}) {
  return (
    pr?.mergeable === false ||
    String(pr?.mergeable ?? '').toUpperCase() === 'CONFLICTING' ||
    String(pr?.mergeable_state ?? '').toLowerCase() === 'dirty' ||
    String(pr?.mergeStateStatus ?? '').toUpperCase() === 'DIRTY'
  );
}

export function isUnknownMergeability(pr = {}) {
  if (isConflictingPr(pr)) return false;
  return (
    pr?.mergeable === null ||
    String(pr?.mergeable ?? '').toUpperCase() === 'UNKNOWN' ||
    String(pr?.mergeable_state ?? '').toLowerCase() === 'unknown' ||
    String(pr?.mergeStateStatus ?? '').toUpperCase() === 'UNKNOWN'
  );
}

export function buildMergeCommandArgs({ prNum, repo, headSha, action, hasMergeQueue = false }) {
  if (action !== 'merge-now' && action !== 'arm-auto') return null;
  if (hasMergeQueue || action === 'arm-auto') {
    return ['pr', 'merge', String(prNum), '--repo', repo, '--auto', '--merge', '--match-head-commit', headSha];
  }
  return ['pr', 'merge', String(prNum), '--repo', repo, '--merge', '--match-head-commit', headSha];
}

export function dependabotExternalWorkflows({ engineChanged = false, appOrHarnessChanged = false } = {}) {
  if (!engineChanged && !appOrHarnessChanged) return [];
  const workflows = ['ci.yml', 'app-ci.yml'];
  if (engineChanged) workflows.push('engine-build.yml');
  return workflows;
}

export function matchesDependabotRunTitle(title = '', prNum, headSha = '') {
  const s = String(title ?? '');
  const sha = String(headSha ?? '').toLowerCase();
  const num = Number(prNum);
  if (!Number.isInteger(num) || num <= 0 || !HEX_SHA_RE.test(sha)) return false;
  return s.includes(`#${num}`) && s.toLowerCase().includes(sha.slice(0, 12));
}

export function filterDependabotExternalRuns(runs = [], prNum, headSha) {
  return runs.filter(
    (r) =>
      r?.head_branch === 'main' &&
      r?.actor?.login === BRIDGE_BOT_LOGIN &&
      DEPENDABOT_EXTERNAL_RUN_STATUSES.has(r?.status) &&
      matchesDependabotRunTitle(r?.display_title, prNum, headSha),
  );
}

export function evaluateAutoMerge({
  pr = {},
  files = [],
  reviews = [],
  checkRuns = [],
  externalCheckRuns = [],
  selfCheckName = '',
  enforcedChecks = null,
  baseMergeQueue = null,
  mergeQueueLookupFailed = false,
  baselineDiff = null,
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

  // Fail closed on GitHub's 3000-file REST pagination cap so locked files beyond page 30 cannot slip past HRN-01.
  if (!Array.isArray(files) || files.length === 0 || files.length >= 3000) {
    return {
      action: 'skip',
      reason: `PR file list unavailable or reached GitHub 3000-file cap (${Array.isArray(files) ? files.length : 0}); requires human merge`,
    };
  }
  if (Number.isInteger(pr.changed_files) && pr.changed_files >= 3000) {
    return {
      action: 'skip',
      reason: `PR changed_files=${pr.changed_files} exceeds 3000-file API cap; requires human merge`,
    };
  }

  // TST-12: Explicit anti-ratchet block on tools/perf-gate/baseline.json threshold regressions.
  const touchesBaseline = files.some((f) => fileNames(f).includes(PERF_BASELINE_PATH));
  if (touchesBaseline) {
    if (!baselineDiff || baselineDiff.error) {
      return {
        action: 'block',
        reason: `perf-baseline-anti-ratchet (TST-12): unable to load base/head ${PERF_BASELINE_PATH} (${baselineDiff?.error ?? 'missing diff'})`,
      };
    }
    const ratchet = checkBaselineRatchet(baselineDiff.base, baselineDiff.head);
    if (!ratchet.ok) {
      return {
        action: 'block',
        reason: `perf-baseline-anti-ratchet (TST-12): ${ratchet.regressions.slice(0, 3).join('; ')}`,
      };
    }
  }

  // HRN-01: Any PR touching locked governance/gating/harness/perf-gate paths requires human merge.
  if (touchesProtectedHarness(files)) {
    return {
      action: 'skip',
      reason: 'PR touches HRN-01 locked governance/harness/gating surface; requires human merge',
    };
  }
  if (dependabotPr && !isDependabotAllowedFiles(files)) {
    return {
      action: 'skip',
      reason: 'dependabot PR modifies files outside dependency allowlist; requires human merge',
    };
  }

  const headSha = String(pr.head?.sha ?? '');
  const { approvedBy, changesRequestedBy } = summarizeReviews(reviews, headSha);
  if (changesRequestedBy.length > 0) {
    return { action: 'block', reason: `changes requested by: ${changesRequestedBy.join(', ')}` };
  }
  if (!approvedBy.includes(REVIEW_BOT_LOGIN)) {
    return {
      action: 'wait',
      reason: `waiting for native ${REVIEW_BOT_LOGIN} APPROVED review on HEAD SHA`,
      waitKind: 'review',
      settleable: false,
    };
  }

  if (isConflictingPr(pr)) {
    return { action: 'block', reason: `PR has merge conflicts with ${baseRef}` };
  }
  if (isUnknownMergeability(pr)) {
    return { action: 'wait', reason: 'waiting for GitHub PR mergeability', waitKind: 'mergeable', settleable: true };
  }

  const scope = detectPrScope(files);
  const required = requiredChecksForScope(scope);
  const latest = latestCheckRunsByName(checkRuns);
  const externalLatest = latestCheckRunsByName(externalCheckRuns);

  const failing = [];
  const pendingNonCodeQl = [];
  const pendingCodeQl = [];
  let sawCodeQl = false;

  const inspectMap = (map, labelPrefix = '') => {
    for (const [name, run] of map.entries()) {
      if (isAutoMergeCheck(name, selfCheckName)) continue;
      if (isNonBlockingPreviewCheck(name) && !enforcedChecks?.requiredContexts?.has(name)) continue;
      if (isCodeQlCheck(name)) sawCodeQl = true;
      if (run.status !== 'completed') {
        if (isCodeQlCheck(name)) pendingCodeQl.push(name);
        else pendingNonCodeQl.push(`${labelPrefix}${name}`);
      } else if (FAILING_CONCLUSIONS.has(String(run.conclusion ?? '').toLowerCase())) {
        failing.push(`${labelPrefix}${name}=${run.conclusion}`);
      }
    }
  };
  inspectMap(latest);
  if (dependabotPr) inspectMap(externalLatest, 'external:');

  if (enforcedChecks?.hasCodeScanningCodeQl && !sawCodeQl) {
    pendingCodeQl.push('CodeQL');
  }
  for (const ctx of enforcedChecks?.requiredContexts ?? []) {
    const norm = normalizeCheckName(ctx);
    if (ctx && ctx !== selfCheckName && !latest.has(norm)) pendingNonCodeQl.push(ctx);
  }
  if (failing.length > 0) {
    return { action: 'block', reason: `failing check runs: ${failing.join(', ')}` };
  }

  const isSuccess = (r) => Boolean(r && r.status === 'completed' && String(r.conclusion).toLowerCase() === 'success');
  const missing = [];
  for (const req of required) {
    if (req === CHECK_LLM_REVIEW) {
      if (dependabotPr) {
        const run = latest.get(req);
        const extRun = externalLatest.get(req);
        const badRun = [run, extRun].some(
          (r) => r && (r.status !== 'completed' || FAILING_CONCLUSIONS.has(String(r.conclusion ?? '').toLowerCase())),
        );
        if (badRun || !approvedBy.includes(REVIEW_BOT_LOGIN)) missing.push(req);
        continue;
      }
      if (approvedBy.includes(REVIEW_BOT_LOGIN) || isSuccess(latest.get(req))) continue;
      missing.push(req);
      continue;
    }
    // L-110 / L-128: Dependabot PRs run without secrets on PR head, so verify BOTH head Tier-0 and
    // trusted bridge-dispatched external runs (incl. zero-secret Dependabot engine pipeline jobs).
    if (dependabotPr) {
      if (req === CHECK_TIER0) {
        if (!isSuccess(latest.get(req)) || !isSuccess(externalLatest.get(req))) missing.push(req);
      } else if (req === CHECK_BUILD_ENGINE) {
        for (const depJob of [
          CHECK_RESOLVE_DEPENDABOT_ENGINE,
          CHECK_BUILD_DEPENDABOT_ENGINE,
          CHECK_BUNDLE_DEPENDABOT_ENGINE,
          CHECK_VERIFY_DEPENDABOT_ENGINE,
        ]) {
          if (!isSuccess(externalLatest.get(depJob))) missing.push(depJob);
        }
      } else if (!isSuccess(externalLatest.get(req))) {
        missing.push(req);
      }
      continue;
    }
    if (!isSuccess(latest.get(req))) missing.push(req);
  }
  if (missing.length > 0 || pendingNonCodeQl.length > 0) {
    const pending = [...new Set([...missing, ...pendingNonCodeQl])];
    return {
      action: 'wait',
      reason: `waiting for required/active checks: ${pending.join(', ')}`,
      pending,
      waitKind: 'checks',
      settleable: pending.every((n) => FAST_SETTLING_CHECKS.has(n)),
    };
  }

  if (enforcedChecks === null) {
    return {
      action: 'wait',
      reason: 'waiting: branch protection rules unavailable',
      waitKind: 'lookup',
      settleable: true,
    };
  }

  const hasMergeQueue = Boolean(enforcedChecks.hasMergeQueue);
  if (hasMergeQueue) {
    if (mergeQueueLookupFailed || !baseMergeQueue) {
      return {
        action: 'wait',
        reason: 'waiting: Merge Queue state lookup failed or unavailable (fail-closed)',
        waitKind: 'lookup',
        settleable: true,
      };
    }
    if (dependabotPr && (baseMergeQueue.totalCount > 0 || baseMergeQueue.armedCount > 0 || baseMergeQueue.truncated)) {
      return {
        action: 'wait',
        reason: 'deferring Dependabot PR while main MQ is active',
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
        reason: 'deferring PR while Dependabot PR is in MQ',
        waitKind: 'mq-busy',
        settleable: false,
      };
    }
  }

  if (pendingCodeQl.length > 0) {
    if (hasMergeQueue && dependabotPr) {
      return {
        action: 'wait',
        reason: `waiting for CodeQL (${pendingCodeQl.join(', ')}) before Dependabot MQ enqueue`,
        pending: pendingCodeQl,
        waitKind: 'checks',
        settleable: false,
      };
    }
    return {
      action: 'arm-auto',
      reason: `all CI + Review gates passed; arming auto-merge for CodeQL (${pendingCodeQl.join(', ')})`,
      approvedBy,
      scope,
      hasMergeQueue,
    };
  }

  return {
    action: 'merge-now',
    reason: 'all required CI, E2E, Perf Gate, CodeQL, and native oc-pm APPROVED checks passed',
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
  const pages = JSON.parse(execGh(['api', '--paginate', '--slurp', `${path}${sep}per_page=100`]) || '[]');
  if (field) return pages.flatMap((p) => p?.[field] ?? []);
  return pages.flatMap((p) => (Array.isArray(p) ? p : [p]));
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
  if (!isDependabotPr(pr) || !isDependabotAllowedFiles(files)) return [];
  const workflows = dependabotExternalWorkflows(detectPrScope(files));
  if (workflows.length === 0) return [];
  const actor = encodeURIComponent(BRIDGE_BOT_LOGIN);
  const jobs = [];
  for (const workflowFile of workflows) {
    const cacheKey = `${repo}:${workflowFile}`;
    let workflowRuns = externalRunsCache instanceof Map ? externalRunsCache.get(cacheKey) : undefined;
    if (!workflowRuns) {
      const byId = new Map();
      for (const status of DEPENDABOT_EXTERNAL_RUN_QUERY_STATUSES) {
        let pageRuns = [];
        try {
          pageRuns = ghApiPaginateArray(
            `repos/${repo}/actions/workflows/${workflowFile}/runs?event=issue_comment&branch=main&actor=${actor}&status=${status}`,
            'workflow_runs',
            execGh,
          );
        } catch {
          continue;
        }
        for (const r of pageRuns) {
          if (r?.id != null) {
            const prev = byId.get(r.id);
            if (!prev || prev.status !== 'completed' || r.status === 'completed') byId.set(r.id, r);
          }
        }
      }
      workflowRuns = [...byId.values()];
      if (externalRunsCache instanceof Map) externalRunsCache.set(cacheKey, workflowRuns);
    }
    const matching = filterDependabotExternalRuns(workflowRuns, prNum, headSha);
    for (const run of matching) {
      jobs.push(...ghApiPaginateArray(`repos/${repo}/actions/runs/${run.id}/jobs`, 'jobs', execGh));
    }
  }
  return jobs;
}

export function fetchSinglePrMergeQueueEntry(repo, prNum, execGh = gh) {
  const [owner, name] = String(repo).split('/');
  if (!owner || !name) throw new Error(`invalid repository for mergeQueue lookup: ${repo}`);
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
  return parsed?.data?.repository?.pullRequest?.mergeQueueEntry ?? null;
}

export function fetchPrMergeQueueState(repo, prNum, baseRef = 'main', execGh = gh) {
  const [owner, name] = String(repo).split('/');
  if (!owner || !name) throw new Error(`invalid repository for mergeQueue lookup: ${repo}`);
  const resolvedBaseRef = String(baseRef || 'main');
  let mergeQueueEntry = null;
  let rawMergeQueue = null;
  const openPrs = [];
  let openPrsTruncated = false;
  let cursor = null;
  for (let page = 0; page < 10; page += 1) {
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

export function fetchBaselineDiff(repo, baseSha, headSha, execGh = gh) {
  const fetchJsonAtRef = (ref) => {
    const resp = ghApiJson(`repos/${repo}/contents/${PERF_BASELINE_PATH}?ref=${encodeURIComponent(ref)}`, execGh);
    if (resp?.encoding === 'base64' && typeof resp?.content === 'string') {
      return JSON.parse(Buffer.from(resp.content.replace(/\s+/g, ''), 'base64').toString('utf8'));
    }
    if (typeof resp?.content === 'string') return JSON.parse(resp.content);
    return resp;
  };
  try {
    const base = fetchJsonAtRef(baseSha);
    const head = fetchJsonAtRef(headSha);
    return { base, head, error: null };
  } catch (err) {
    return { base: null, head: null, error: String(err?.message ?? err) };
  }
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
    process.stderr.write(`auto-merge-gate: failed to disable stale auto-merge on PR #${num} (${msg.slice(0, 200)})\n`);
    return { disarmed: false, alreadyDisarmed: false, reason: 'disarm-failed', message: msg };
  }
}

export function shouldDisarmArmedPr(decision, pr, baseMergeQueue = null, { hasMergeQueue = false } = {}) {
  if (!pr || pr.auto_merge == null) return false;
  if (hasMergeQueue ? pr.mergeQueueEntry !== null : pr.mergeQueueEntry != null) return false;
  if (decision?.action === 'block') return true;
  if (decision?.action === 'wait' && decision?.waitKind === 'mq-busy') {
    return Boolean(baseMergeQueue && !baseMergeQueue.truncated);
  }
  if (isDependabotPr(pr)) {
    if (decision?.action === 'skip' && decision?.reason !== 'PR auto-merge is already enabled') return true;
    if (decision?.action === 'wait' && (decision?.waitKind === 'checks' || decision?.waitKind === 'review')) {
      return true;
    }
  }
  return false;
}

export function evaluateLivePrAutoMerge({
  repo,
  prNum,
  headSha,
  selfCheckName = '',
  enforcedChecks = undefined,
  prefetchedBaseMergeQueue = undefined,
  externalRunsCache = null,
  execGh = gh,
}) {
  const pr = ghApiJson(`repos/${repo}/pulls/${prNum}`, execGh);
  if (pr.head?.sha !== headSha) {
    return {
      decision: { action: 'skip', reason: `PR head moved (${headSha} -> ${pr.head?.sha})` },
      mergeArgs: null,
      pr,
    };
  }
  const files = ghApiPaginateArray(`repos/${repo}/pulls/${prNum}/files`, null, execGh);
  const reviews = ghApiPaginateArray(`repos/${repo}/pulls/${prNum}/reviews`, null, execGh);
  const checkRuns = ghApiPaginateArray(`repos/${repo}/commits/${headSha}/check-runs`, 'check_runs', execGh);
  const baseRef = String(pr.base?.ref || 'main');

  let resolvedEnforced = enforcedChecks;
  if (resolvedEnforced === undefined) {
    resolvedEnforced = null;
    for (let attempt = 1; attempt <= 2; attempt += 1) {
      try {
        const rules = ghApiPaginateArray(`repos/${repo}/rules/branches/${encodeURIComponent(baseRef)}`, null, execGh);
        resolvedEnforced = extractEnforcedBranchChecks(rules);
        break;
      } catch {
        resolvedEnforced = null;
      }
    }
  }

  let baselineDiff = null;
  if (files.some((f) => fileNames(f).includes(PERF_BASELINE_PATH))) {
    const baseSha = String(pr.base?.sha || baseRef);
    baselineDiff = fetchBaselineDiff(repo, baseSha, headSha, execGh);
  }

  let baseMergeQueue = null;
  let mergeQueueLookupFailed = false;
  let armedPrs = [];
  let rawMergeQueue = null;
  let openPrs = null;
  let openPrsTruncated = false;
  if (resolvedEnforced?.hasMergeQueue && baseRef === 'main') {
    let fetched = false;
    for (let attempt = 1; attempt <= 2; attempt += 1) {
      try {
        if (prefetchedBaseMergeQueue !== undefined) {
          pr.mergeQueueEntry = fetchSinglePrMergeQueueEntry(repo, prNum, execGh);
          baseMergeQueue = prefetchedBaseMergeQueue;
        } else {
          const mqState = fetchPrMergeQueueState(repo, prNum, baseRef, execGh);
          pr.mergeQueueEntry = mqState.mergeQueueEntry;
          baseMergeQueue = mqState.baseMergeQueue;
          armedPrs = mqState.armedPrs;
          rawMergeQueue = mqState.rawMergeQueue;
          openPrs = mqState.openPrs;
          openPrsTruncated = mqState.openPrsTruncated;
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

  const externalCheckRuns = fetchDependabotExternalCheckRuns(repo, pr, files, prNum, headSha, execGh, {
    externalRunsCache,
  });

  const decision = evaluateAutoMerge({
    pr,
    files,
    reviews,
    checkRuns,
    externalCheckRuns,
    selfCheckName,
    enforcedChecks: resolvedEnforced,
    baseMergeQueue,
    mergeQueueLookupFailed,
    baselineDiff,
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

export function reconcileStaleArmedPrs({
  repo,
  armedPrs = [],
  enforcedChecks,
  externalRunsCache = null,
  rawMergeQueue = null,
  openPrs = null,
  openPrsTruncated = false,
  execGh = gh,
  maxCheck = MAX_ARMED_RECONCILE_PER_PASS,
} = {}) {
  const disarmedNumbers = new Set();
  const entries = [];
  const rawList = Array.isArray(armedPrs) ? [...armedPrs] : [];
  rawList.sort(
    (a, b) =>
      Number(Boolean(b?.isDependabot)) - Number(Boolean(a?.isDependabot)) ||
      Number(a?.number ?? 0) - Number(b?.number ?? 0),
  );
  for (const p of rawList.slice(0, maxCheck)) {
    const num = Number(p?.number);
    const headSha = String(p?.headSha ?? p?.headRefOid ?? '');
    if (!Number.isInteger(num) || num <= 0 || !HEX_SHA_RE.test(headSha)) continue;
    try {
      const prefetchedBaseMergeQueue =
        rawMergeQueue && Array.isArray(openPrs)
          ? summarizeBaseMergeQueue(rawMergeQueue, {
              baseRef: 'main',
              repo: String(repo),
              openPrs,
              openPrsTruncated: Boolean(openPrsTruncated),
              excludePrNumbers: new Set([num, ...disarmedNumbers]),
            })
          : undefined;
      const evalRes = evaluateLivePrAutoMerge({
        repo,
        prNum: num,
        headSha,
        enforcedChecks,
        prefetchedBaseMergeQueue,
        externalRunsCache,
        execGh,
      });
      if (evalRes.pr && evalRes.pr.auto_merge == null && evalRes.pr.mergeQueueEntry == null) {
        disarmedNumbers.add(num);
        continue;
      }
      if (
        shouldDisarmArmedPr(evalRes.decision, evalRes.pr, evalRes.baseMergeQueue, {
          hasMergeQueue: Boolean(enforcedChecks?.hasMergeQueue),
        })
      ) {
        const disarm = disarmStaleAutoMerge({ repo, prNum: num, execGh });
        if (disarm.disarmed) disarmedNumbers.add(num);
        entries.push({ number: num, action: evalRes.decision?.action, disarm });
      }
    } catch (err) {
      process.stderr.write(`auto-merge-gate: reconcile armed PR #${num} failed: ${err?.message ?? err}\n`);
    }
  }
  return { disarmedNumbers, entries };
}

function sleepSync(ms) {
  if (!Number.isFinite(ms) || ms <= 0) return;
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, Math.floor(ms));
}

export function executeMergeWithRetry({
  mergeArgs,
  execGh = gh,
  sleepFn = sleepSync,
  retryDelaysMs = DEFAULT_MERGE_RETRY_DELAYS_MS,
}) {
  for (let attempt = 0; ; attempt += 1) {
    try {
      execGh(mergeArgs);
      const isAuto = mergeArgs.includes('--auto');
      return { ok: true, status: isAuto ? 'queued-or-armed' : 'merged', attempts: attempt + 1 };
    } catch (err) {
      const msg = String(err?.stderr ?? err?.message ?? err).trim();
      if (ALREADY_MERGED_RE.test(msg)) return { ok: true, status: 'already-merged', attempts: attempt + 1 };
      if (ALREADY_QUEUED_RE.test(msg)) return { ok: true, status: 'already-queued-or-armed', attempts: attempt + 1 };
      if (STALE_PR_RE.test(msg)) return { ok: true, status: 'skipped-stale-race', attempts: attempt + 1 };
      if (attempt < retryDelaysMs.length) {
        sleepFn(retryDelaysMs[attempt]);
        continue;
      }
      throw err;
    }
  }
}

export function autoMergeExitCode(decision = {}) {
  return decision?.action === 'wait' && (decision.waitKind === 'lookup' || decision.waitKind === 'mergeable') ? 1 : 0;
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

  const maxSettleMs = Number.isFinite(Number(process.env.AUTO_MERGE_MAX_SETTLE_MS))
    ? Number(process.env.AUTO_MERGE_MAX_SETTLE_MS)
    : DEFAULT_MAX_SETTLE_MS;
  const startedAt = Date.now();
  const externalRunsCache = new Map();
  let lastRes;
  for (let poll = 0; ; poll += 1) {
    lastRes = evaluateLivePrAutoMerge({ repo, prNum, headSha, selfCheckName, externalRunsCache });
    if (
      lastRes.decision?.action === 'wait' &&
      lastRes.decision?.waitKind === 'mq-busy' &&
      Array.isArray(lastRes.armedPrs) &&
      lastRes.armedPrs.length > 0
    ) {
      const rec = reconcileStaleArmedPrs({
        repo,
        armedPrs: lastRes.armedPrs,
        enforcedChecks: lastRes.enforcedChecks,
        externalRunsCache,
        rawMergeQueue: lastRes.rawMergeQueue,
        openPrs: lastRes.openPrs,
        openPrsTruncated: lastRes.openPrsTruncated,
      });
      if (rec.disarmedNumbers.size > 0) {
        lastRes = evaluateLivePrAutoMerge({ repo, prNum, headSha, selfCheckName, externalRunsCache });
      }
    }
    if (!lastRes.decision.settleable || Date.now() - startedAt >= maxSettleMs) break;
    const delayMs = DEFAULT_SETTLE_POLL_DELAYS_MS[Math.min(poll, DEFAULT_SETTLE_POLL_DELAYS_MS.length - 1)];
    sleepSync(delayMs);
  }

  let disarmOutcome = null;
  if (
    shouldDisarmArmedPr(lastRes.decision, lastRes.pr, lastRes.baseMergeQueue, {
      hasMergeQueue: Boolean(lastRes.enforcedChecks?.hasMergeQueue),
    })
  ) {
    disarmOutcome = disarmStaleAutoMerge({ repo, prNum });
  }

  let mergeOutcome = null;
  if (lastRes.mergeArgs) {
    mergeOutcome = executeMergeWithRetry({ mergeArgs: lastRes.mergeArgs });
  }
  console.log(
    JSON.stringify(
      {
        ...lastRes.decision,
        ...(disarmOutcome ? { disarmOutcome } : {}),
        ...(mergeOutcome ? { mergeOutcome } : {}),
      },
      null,
      2,
    ),
  );
  return autoMergeExitCode(lastRes.decision);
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
