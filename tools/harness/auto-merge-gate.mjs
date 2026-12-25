#!/usr/bin/env node
// tools/harness/auto-merge-gate.mjs check-and-merge PR_NUMBER HEAD_SHA [SELF_CHECK_NAME]
// Deterministic Harness V3 auto-merge gate:
// Enforces HRN-01 locked path + V2 REVIEW_GATE_FILES holds (human merge required), non-worker tools/e2e/ hold,
// TST-12 perf-gate baseline anti-ratchet, native oc-pm[bot] APPROVED review on exact HEAD SHA (non-Dependabot),
// scope-matched CI/E2E/Perf checks, Dependabot dual-path external run verification (L-110/L-128),
// CodeQL arm-auto, GitHub 3000-file cap fail-closed guard, fail-closed bidirectional Merge Queue isolation,
// selective blocking-armed reconciliation, release-after-disarm re-enqueue, and merge-conflict recovery / orphan closure.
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

export const CHECK_TIER0 = 'Tier-0 Fast Gate (<3m, App Build + Guards + Diff Review)';
export const CHECK_BUILD_ENGINE = 'Build Engine & Bundle (Zero-emsdk Cached)';
export const CHECK_RESOLVE_DEPENDABOT_ENGINE = 'Resolve Dependabot Engine Target';
export const CHECK_BUILD_DEPENDABOT_ENGINE = 'Build Dependabot Rust & App (Zero-Secret)';
export const CHECK_BUNDLE_DEPENDABOT_ENGINE = 'Bundle Dependabot Engine (Zero-emsdk Cached)';
export const CHECK_VERIFY_DEPENDABOT_ENGINE = 'Verify Dependabot Engine Bundle (Trusted Main)';
export const CHECK_LLM_REVIEW = 'LLM Code Review';
export const LLM_REVIEW_CHECK_NAMES = new Set([CHECK_LLM_REVIEW, 'Submit LLM Review Verdict', 'Resolve Review Target']);
const LLM_REVIEW_CHECK_NAMES_LOWER = new Set([...LLM_REVIEW_CHECK_NAMES].map((n) => n.toLowerCase()));

export function isLlmReviewCheck(name = '', run = null) {
  const lower = String(name ?? '')
    .trim()
    .toLowerCase();
  if (!LLM_REVIEW_CHECK_NAMES_LOWER.has(lower)) return false;
  return (
    String(run?.app?.slug ?? '')
      .trim()
      .toLowerCase() === 'github-actions'
  );
}

export const CHECK_PERF_GATE = 'Tier-1 Perf Gate (L-105)';
export const TIER1_E2E_CHECKS = Object.freeze([
  'Tier-1 E2E (smoke-dpr1-1of2)',
  'Tier-1 E2E (smoke-dpr1-2of2)',
  'Tier-1 E2E (smoke-dpr2-1of2)',
  'Tier-1 E2E (smoke-dpr2-2of2)',
  'Tier-1 E2E (regression-dpr1-1of3)',
  'Tier-1 E2E (regression-dpr1-2of3)',
  'Tier-1 E2E (regression-dpr1-3of3)',
  'Tier-1 E2E (regression-dpr2-1of3)',
  'Tier-1 E2E (regression-dpr2-2of3)',
  'Tier-1 E2E (regression-dpr2-3of3)',
]);
export const ENGINE_E2E_CHECKS = Object.freeze([...TIER1_E2E_CHECKS, CHECK_PERF_GATE]);
export const APP_E2E_CHECKS = Object.freeze([...TIER1_E2E_CHECKS, CHECK_PERF_GATE]);

const FAILING_CONCLUSIONS = new Set([
  'failure',
  'cancelled',
  'timed_out',
  'action_required',
  'stale',
  'startup_failure',
]);
export const TRUSTED_REVIEW_ASSOC = new Set(['OWNER', 'MEMBER', 'COLLABORATOR']);

// V3 review/token-minting/E2E-gating/external-extra human-merge hold set (always skipped, even with auto-merge label).
export const REVIEW_GATE_FILES = new Set([
  '.github/workflows/review.yml',
  '.github/workflows/dispatch.yml',
  '.github/actions/run-e2e/action.yml',
  '.github/actions/run-perf-gate/action.yml',
  '.github/actions/run-perf-gate/resolve-perf-gate-mode.sh',
  '.github/actions/run-perf-gate/run-gate.sh',
  '.github/actions/setup-external-extra/action.yml',
  '.github/actions/setup-external-extra/manifest-groups.sh',
  '.github/actions/restore-external-extra/action.yml',
  '.github/actions/restore-external-extra/verify-restored.sh',
  'tools/harness/mint-app-token.sh',
  'tools/harness/mint-app-token.mjs',
  'tools/harness/extract-external-extra.sh',
  'tools/harness/external-extra-mode.mjs',
  'ci/external-extra.tsv',
  'ci/external-installers.txt',
  'ci/artifacts.lock',
  'inputs/external-plugins.tsv',
  'tools/e2e/run.mjs',
  'tools/e2e/judge.jq',
  'tools/e2e/judge-coverage.jq',
  'tools/e2e/lib/scenario.mjs',
  'tools/e2e/scenarios/smoke/index.mjs',
  'tools/e2e/scenarios/regression/index.mjs',
  'tools/perf-gate/run.mjs',
  'tools/perf-gate/eval.mjs',
]);

// Strictly L-110 dependency manifest/lockfile allowlist (never includes HRN-01 locked pm-work/project-bridge/).
const DEPENDABOT_ALLOWED_FILE_RE =
  /^(?:app\/package(?:-lock)?\.json|lift\/(?:(?!\.{1,2}(?:\/|$))[A-Za-z0-9._-]+\/)*Cargo\.(?:toml|lock))$/;

export const FAST_SETTLING_CHECKS = new Set([
  'Merge Gate (app-ci)',
  'Merge Gate (engine-build)',
  'Submit LLM Review Verdict',
  'Detect Scope',
  'Plan Tier-1 Mode',
  'Resolve Review Target',
]);

export const DEFAULT_MAX_SETTLE_MS = 150_000;
export const DEFAULT_SETTLE_POLL_DELAYS_MS = [5_000, 10_000, 10_000, 15_000];
export const DEFAULT_MERGE_RETRY_DELAYS_MS = [3_000, 6_000, 12_000];
export const MAX_RELEASE_AFTER_DISARM = 20;
export const MAX_RELEASE_INSPECT_AFTER_DISARM = 200;
export const MERGE_CONFLICT_DEDUPE_WINDOW_MS = 15 * 60 * 1000;
const MAX_ARMED_RECONCILE_PER_PASS = 10;
const HEX_SHA_RE = /^[0-9a-f]{40}$/i;
const WORKER_BRANCH_ISSUE_RE = /^agent\/issue-([1-9][0-9]*)$/;

const ALREADY_MERGED_RE = /already merged/i;
const ALREADY_QUEUED_RE = /already in(?: the)? merge queue|already enabled/i;
const STALE_PR_RE =
  /not open|head branch was modified|(?:head|commit)[^.\n]*does not match|does not match[^.\n]*(?:head|commit)/i;
const CLEAN_STATUS_RE = /in clean status/i;
const NOT_ARMED_RE = /auto-?merge(?:\s+is)?\s+(?:not enabled|already disabled)|does not have auto-?merge enabled/i;
const ALREADY_CLOSED_PR_RE = /already closed|already merged|not open/i;
const GITHUB_ADVANCED_SECURITY_LOGIN = 'github-advanced-security[bot]';
const CODEQL_ALERT_URL_RE = /\/security\/code-scanning\/([1-9][0-9]*)\b/;
const ALERT_SEVERITY_RANK = Object.freeze({ error: 3, warning: 2, note: 1 });
const ALERT_THRESHOLD_MIN_RANK = Object.freeze({
  none: Number.POSITIVE_INFINITY,
  errors: 3,
  errors_and_warnings: 2,
  all: 1,
});
const SEC_SEVERITY_RANK = Object.freeze({ critical: 4, high: 3, medium: 2, low: 1 });
const SEC_THRESHOLD_MIN_RANK = Object.freeze({
  none: Number.POSITIVE_INFINITY,
  critical: 4,
  high_or_higher: 3,
  medium_or_higher: 2,
  all: 1,
});
const DEPENDABOT_SHORT = DEPENDABOT_LOGIN.replace(/\[bot\]$/i, '');
const REVIEW_BOT_SHORT = REVIEW_BOT_LOGIN.replace(/\[bot\]$/i, '');

const PR_MERGE_QUEUE_STATE_QUERY =
  'query($owner:String!,$name:String!,$number:Int!,$baseRef:String!,$cursor:String){repository(owner:$owner,name:$name){mergeQueue(branch:$baseRef){entries(first:50){totalCount nodes{pullRequest{number baseRefName headRefName author{__typename login} headRepository{nameWithOwner} baseRepository{nameWithOwner}}}}} pullRequest(number:$number){mergeQueueEntry{id state position}} pullRequests(states:OPEN,baseRefName:$baseRef,first:100,after:$cursor){pageInfo{hasNextPage endCursor} nodes{number isDraft baseRefName headRefName headRefOid author{__typename login} headRepository{nameWithOwner} baseRepository{nameWithOwner} labels(first:20){nodes{name}} latestReviews(first:20){nodes{state author{__typename login} authorAssociation commit{oid}}} commits(last:1){nodes{commit{statusCheckRollup{state}}}} mergeQueueEntry{id} autoMergeRequest{enabledAt}}}}}';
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

export function extractWorkerIssueNumber(headRef = '') {
  const m = WORKER_BRANCH_ISSUE_RE.exec(String(headRef ?? '').trim());
  return m ? Number(m[1]) : null;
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

const PLUGIN_TSV_RE = /^lift\/plugins\/(?:.+\/)?plugin\.tsv$/;
const BUILTIN_PLUGIN_GUEST_RE = /^(?:Plugins|Shared|System)\\/i;

/**
 * Fail-closed human-merge hold for external plugin manifest activations (OP-B4 / ADR-016):
 * Returns true if any PR file adds/modifies a non-FL-builtin row (outside Plugins\, Shared\, System\)
 * in lift/plugins/<folder>/plugin.tsv, renames a plugin.tsv, or omits/truncates its diff patch.
 * Built-in FL Studio plugin.tsv edits and pure removals remain eligible for auto-merge.
 */
export function touchesExternalPluginManifest(files = []) {
  for (const f of files ?? []) {
    const names = fileNames(f);
    if (!names.some((name) => PLUGIN_TSV_RE.test(name))) continue;
    if (typeof f !== 'object' || f === null) return true;
    const status = String(f.status ?? '').toLowerCase();
    if (status === 'removed') continue;
    if (status === 'renamed') return true;
    if (typeof f.patch !== 'string' || f.patch.trim().length === 0) return true;
    for (const line of f.patch.split(/\r?\n/)) {
      if (!line.startsWith('+') || line.startsWith('+++')) continue;
      const body = line.slice(1);
      if (!body || /^\s*$/.test(body) || body.startsWith('#')) continue;
      const cols = body.split('\t');
      if (cols[0] === 'key' && cols[1] === 'guest') continue;
      if (cols.length < 5) return true;
      if (!BUILTIN_PLUGIN_GUEST_RE.test(cols[1] ?? '')) return true;
    }
  }
  return false;
}

export function touchesReviewGateFiles(files = []) {
  return (
    files.some((f) => fileNames(f).some((name) => REVIEW_GATE_FILES.has(name))) || touchesExternalPluginManifest(files)
  );
}

export function touchesProtectedHarness(files = []) {
  return files.some((f) =>
    fileNames(f).some((name) => name.startsWith('.github/') || REVIEW_GATE_FILES.has(name) || isLockedGatingPath(name)),
  );
}

const CI_EXECUTED_HARNESS_FILES = new Set([
  'tools/harness/setup-trusted-ref.sh',
  'tools/harness/read-endpoint.mjs',
  'tools/harness/verify-deploy-head.sh',
  'tools/harness/post-deploy-check.sh',
  'tools/harness/ci-plan.sh',
  'tools/harness/merge-gate.sh',
  'tools/harness/detect-engine-scope.sh',
  'tools/harness/verify-merge-group.mjs',
  'tools/harness/verify-push-merge-group.sh',
  'tools/harness/external-extra-mode.mjs',
  'tools/harness/constants.mjs',
  'tools/harness/run-scrubbed.sh',
  'tools/harness/run-tier0.sh',
  'tools/harness/dependabot-pr.mjs',
]);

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
      p.startsWith('.github/actions/') ||
      /^tools\/harness\/(?:run-engine-|extract-|bundle-cache-key|verify-engine-bundle).*\.sh$/.test(p),
  );
  const appOrHarnessChanged = names.some(
    (p) =>
      p.startsWith('app/') ||
      p.startsWith('tools/e2e/') ||
      p.startsWith('tools/ab/') ||
      p.startsWith('tools/perf-gate/') ||
      p.startsWith('tools/boot-check/') ||
      p.startsWith('tools/smoke/') ||
      p === '.github/workflows/ci.yml' ||
      p.startsWith('.github/actions/') ||
      CI_EXECUTED_HARNESS_FILES.has(p) ||
      /^tools\/harness\/run-dependabot-[^/]+\.sh$/.test(p),
  );
  return { engineChanged, appOrHarnessChanged };
}

export function requiredChecksForScope({ engineChanged, appOrHarnessChanged }) {
  const req = [CHECK_TIER0, CHECK_LLM_REVIEW];
  if (engineChanged) req.push(CHECK_BUILD_ENGINE, ...ENGINE_E2E_CHECKS);
  else if (appOrHarnessChanged) req.push(...APP_E2E_CHECKS);
  return req;
}

export function latestCheckRunsByName(checkRuns = []) {
  const map = new Map();
  for (const run of checkRuns) {
    if (!run?.name) continue;
    const name = String(run.name).trim();
    const prev = map.get(name);
    if (!prev || Number(run.id ?? 0) >= Number(prev.id ?? 0)) {
      map.set(name, run);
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

export function isCancelledMatrixPlaceholderCheck(name = '', run = null, enforcedChecks = null) {
  const s = String(name ?? '');
  return (
    run?.status === 'completed' &&
    String(run?.conclusion ?? '').toLowerCase() === 'cancelled' &&
    /\$\{\{\s*matrix\.[^}]+\}\}/.test(s) &&
    !enforcedChecks?.requiredContexts?.has(s)
  );
}

export function extractEnforcedBranchChecks(branchRules = []) {
  let hasCodeScanningCodeQl = false;
  let codeQlTool = null;
  let hasMergeQueue = false;
  const requiredContexts = new Set();
  for (const rule of branchRules) {
    if (rule?.type === 'code_scanning') {
      const tools = rule?.parameters?.code_scanning_tools ?? [];
      const match = tools.find((t) => String(t?.tool ?? '').toLowerCase() === 'codeql');
      if (match) {
        hasCodeScanningCodeQl = true;
        const nextAlerts = String(match.alerts_threshold ?? 'errors').toLowerCase();
        const nextSec = String(match.security_alerts_threshold ?? 'high_or_higher').toLowerCase();
        if (!codeQlTool) {
          codeQlTool = { alertsThreshold: nextAlerts, securityAlertsThreshold: nextSec };
        } else {
          if (
            (ALERT_THRESHOLD_MIN_RANK[nextAlerts] ?? Number.POSITIVE_INFINITY) <
            (ALERT_THRESHOLD_MIN_RANK[codeQlTool.alertsThreshold] ?? Number.POSITIVE_INFINITY)
          ) {
            codeQlTool.alertsThreshold = nextAlerts;
          }
          if (
            (SEC_THRESHOLD_MIN_RANK[nextSec] ?? Number.POSITIVE_INFINITY) <
            (SEC_THRESHOLD_MIN_RANK[codeQlTool.securityAlertsThreshold] ?? Number.POSITIVE_INFINITY)
          ) {
            codeQlTool.securityAlertsThreshold = nextSec;
          }
        }
      }
    } else if (rule?.type === 'required_status_checks') {
      for (const chk of rule?.parameters?.required_status_checks ?? []) {
        if (chk?.context) requiredContexts.add(String(chk.context));
      }
    } else if (rule?.type === 'merge_queue') {
      hasMergeQueue = true;
    }
  }
  return { hasCodeScanningCodeQl, codeQlTool, hasMergeQueue, requiredContexts };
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

export function isBlockedPr(pr = {}) {
  return (
    String(pr?.mergeable_state ?? '').toLowerCase() === 'blocked' ||
    String(pr?.mergeStateStatus ?? '').toUpperCase() === 'BLOCKED'
  );
}

export function hasEnforcedCodeQlThreshold(codeQlTool = null) {
  const alertsThreshold = String(codeQlTool?.alertsThreshold ?? 'errors').toLowerCase();
  const secThreshold = String(codeQlTool?.securityAlertsThreshold ?? 'high_or_higher').toLowerCase();
  return alertsThreshold !== 'none' || secThreshold !== 'none';
}

export function isCodeQlAlertBlocking(alert = {}, codeQlTool = null) {
  const state = String(alert?.state ?? 'open').toLowerCase();
  if (state !== 'open') return false;
  const alertsThreshold = String(codeQlTool?.alertsThreshold ?? 'errors').toLowerCase();
  const secThreshold = String(codeQlTool?.securityAlertsThreshold ?? 'high_or_higher').toLowerCase();
  const sevRank = ALERT_SEVERITY_RANK[String(alert?.rule?.severity ?? '').toLowerCase()] ?? 0;
  const secRank = SEC_SEVERITY_RANK[String(alert?.rule?.security_severity_level ?? '').toLowerCase()] ?? 0;
  const minSev = ALERT_THRESHOLD_MIN_RANK[alertsThreshold] ?? ALERT_THRESHOLD_MIN_RANK.errors;
  const minSec = SEC_THRESHOLD_MIN_RANK[secThreshold] ?? SEC_THRESHOLD_MIN_RANK.high_or_higher;
  return sevRank >= minSev || secRank >= minSec;
}

export function findCompletedCodeQlCheckRun(checkRunsOrMap) {
  const runs =
    checkRunsOrMap instanceof Map ? [...checkRunsOrMap.values()] : [...latestCheckRunsByName(checkRunsOrMap).values()];
  return (
    runs.find(
      (r) =>
        r?.status === 'completed' &&
        String(r?.conclusion ?? '').toLowerCase() === 'success' &&
        (String(r?.app?.slug ?? '').toLowerCase() === 'github-advanced-security' ||
          String(r?.name ?? '')
            .trim()
            .toLowerCase() === 'codeql'),
    ) ?? null
  );
}

function sanitizeAlertField(raw = '', maxLen = 180) {
  return String(raw ?? '')
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, maxLen);
}

function formatCodeQlAlertLine(alert = {}) {
  const loc = alert.path
    ? `\`${sanitizeAlertField(alert.path, 160)}${alert.line ? `:${alert.line}` : ''}\``
    : 'PR diff';
  const title = sanitizeAlertField(alert.title || alert.ruleId || 'CodeQL alert', 120);
  const meta = [];
  if (alert.ruleId) meta.push(`\`${sanitizeAlertField(alert.ruleId, 80)}\``);
  if (alert.number) meta.push(`alert #${alert.number}`);
  if (alert.severity) meta.push(`severity=${sanitizeAlertField(alert.severity, 30)}`);
  if (alert.securitySeverity) meta.push(`security=${sanitizeAlertField(alert.securitySeverity, 30)}`);
  const msg = sanitizeAlertField(alert.message || '', 220);
  const metaSuffix = meta.length > 0 ? ` (${meta.join(', ')})` : '';
  return `- ${loc} — **${title}**${metaSuffix}${msg ? `: ${msg}` : ''}`;
}

function formatCodeQlBlockedReason(pr, alerts = []) {
  const names = alerts
    .slice(0, 3)
    .map((a) => {
      const id = a.ruleId || a.title || 'CodeQL alert';
      const num = a.number ? `#${a.number}` : '';
      const loc = a.path ? `${a.path}${a.line ? `:${a.line}` : ''}` : '';
      return [id, num, loc].filter(Boolean).join(' ');
    })
    .filter(Boolean);
  const detail = names.length > 0 ? ` (${names.join('; ')})` : '';
  return `PR #${pr?.number ?? '?'} is BLOCKED by GitHub CodeQL ruleset despite passing CI checks and oc-pm approval${detail}`;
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
  return ['dispatch.yml'];
}

const DEPENDABOT_RECHECK_TITLE_RE = /"reason":"[^"]*recheck[^"]*"/i;
const NOOP_RECHECK_CONCLUSIONS = new Set(['', 'skipped', 'neutral', 'success']);

export function matchesDependabotRunTitle(title = '', prNum, headSha = '') {
  const s = String(title ?? '');
  const sha = String(headSha ?? '').toLowerCase();
  const num = Number(prNum);
  if (!s || !Number.isInteger(num) || num <= 0 || !HEX_SHA_RE.test(sha)) return false;
  const prRe = new RegExp(`(?:^|\\s)#${num}(?:\\s|$)`);
  const targetRe = /"target"\s*:\s*"dependabot-ci"/;
  const shaRe = new RegExp(`"head_sha"\\s*:\\s*"${sha}"`, 'i');
  return prRe.test(s) && targetRe.test(s) && shaRe.test(s);
}

export function normalizeDependabotExternalJobName(name = '') {
  return String(name ?? '')
    .trim()
    .replace(/^dependabot-ci\s*\/\s*/, '');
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

export function selectDependabotExternalRunJobs(matchingRuns = [], fetchJobs = (r) => r?.jobs ?? []) {
  const sorted = [...matchingRuns].sort((a, b) => Number(b?.id ?? 0) - Number(a?.id ?? 0));
  const normalizeJobs = (jobs) =>
    jobs.map((j) =>
      j && typeof j === 'object' && j.name ? { ...j, name: normalizeDependabotExternalJobName(j.name) } : j,
    );
  let fallbackJobs = null;
  for (const run of sorted) {
    const runJobs = normalizeJobs(fetchJobs(run) ?? []);
    if (fallbackJobs === null) fallbackJobs = runJobs;
    const isRecheck = DEPENDABOT_RECHECK_TITLE_RE.test(String(run?.display_title ?? ''));
    const isCompleted = String(run?.status ?? '').toLowerCase() === 'completed';
    const conclusion = String(run?.conclusion ?? '').toLowerCase();
    const hasExecutedJob = runJobs.some((j) => String(j?.conclusion ?? '').toLowerCase() !== 'skipped');
    // Skip no-op recheck runs (completed, in_progress with all-skipped jobs, or queued/pending with 0 jobs)
    // so they fall through to an earlier completed run on the same SHA; fallbackJobs returns [] if none exists.
    const isNoopRecheck =
      isRecheck &&
      !FAILING_CONCLUSIONS.has(conclusion) &&
      !hasExecutedJob &&
      (!isCompleted || NOOP_RECHECK_CONCLUSIONS.has(conclusion));
    if (isNoopRecheck) continue;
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
  skipIfAutoMergeArmed = false,
  codeQlBlock = null,
  confirmUnverifiedCodeQlBlock = false,
}) {
  const state = String(pr.state ?? '').toLowerCase();
  if (state !== 'open') return { action: 'skip', reason: `PR state is ${state}` };
  if (pr.draft) return { action: 'skip', reason: 'PR is draft' };
  if (pr.mergeQueueEntry != null) return { action: 'skip', reason: 'PR is already in merge queue' };
  if (skipIfAutoMergeArmed && pr.auto_merge != null) {
    return { action: 'skip', reason: 'PR auto-merge is already enabled' };
  }
  const baseRef = String(pr.base?.ref ?? '');
  if (baseRef !== 'main') return { action: 'skip', reason: `base ref is ${baseRef} (not main)` };
  const headRepo = String(pr.head?.repo?.full_name ?? '');
  const baseRepo = String(pr.base?.repo?.full_name ?? '');
  if (!headRepo || headRepo !== baseRepo) return { action: 'skip', reason: 'fork PR is never auto-merged' };

  const labels = new Set((pr.labels ?? []).map((l) => (typeof l === 'string' ? l : l?.name)).filter(Boolean));
  if (labels.has(HOLD_MERGE_LABEL)) return { action: 'skip', hold: true, reason: `held by ${HOLD_MERGE_LABEL} label` };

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
      hold: true,
      reason: `PR file list unavailable or reached GitHub 3000-file cap (${Array.isArray(files) ? files.length : 0}); requires human merge`,
    };
  }
  if (Number.isInteger(pr.changed_files) && pr.changed_files >= 3000) {
    return {
      action: 'skip',
      hold: true,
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

  // V2 + V3 human-merge holds: review/token-minting/E2E-gating/external-extra data files & non-worker tools/e2e/ changes.
  if (touchesReviewGateFiles(files)) {
    return {
      action: 'skip',
      hold: true,
      reason: 'PR modifies review/token-minting/E2E-gating/external-extra harness; requires human merge',
    };
  }
  if (!isWorkerPr && files.some((f) => fileNames(f).some((name) => name.startsWith('tools/e2e/')))) {
    return {
      action: 'skip',
      hold: true,
      reason: 'non-worker PR modifies tools/e2e/; requires human merge',
    };
  }

  // HRN-01: Any PR touching locked governance/gating/harness/perf-gate paths requires human merge.
  if (touchesProtectedHarness(files)) {
    return {
      action: 'skip',
      hold: true,
      reason: 'PR touches HRN-01 locked governance/harness/gating surface; requires human merge',
    };
  }
  if (dependabotPr && !isDependabotAllowedFiles(files)) {
    return {
      action: 'skip',
      hold: true,
      reason: 'dependabot PR modifies files outside dependency allowlist; requires human merge',
    };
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

  // L-110: ruleset #28476868 requires 0 approvals and review.yml never reviews Dependabot PRs, so allowlisted
  // Dependabot PRs are gated by the trusted-main dependabot-ci run (guards, npm audit, E2E/Perf) instead.
  if (!dependabotPr && !approvedBy.includes(REVIEW_BOT_LOGIN)) {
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

  const required = requiredChecksForScope(scope);
  const latest = latestCheckRunsByName(checkRuns);
  const externalLatest = latestCheckRunsByName(externalCheckRuns);
  const ocPmApprovedOnHead = approvedBy.includes(REVIEW_BOT_LOGIN);
  const hasPendingLlmReviewCheck = [latest, externalLatest].some((runMap) =>
    [...runMap.entries()].some(([name, run]) => isLlmReviewCheck(name, run) && run.status !== 'completed'),
  );
  const llmReviewSatisfiedByApproval = !dependabotPr && ocPmApprovedOnHead && !hasPendingLlmReviewCheck;

  const failing = [];
  const pendingNonCodeQl = [];
  const pendingCodeQl = [];
  let sawCodeQl = false;

  const inspectMap = (map, labelPrefix = '') => {
    for (const [name, run] of map.entries()) {
      if (isAutoMergeCheck(name, selfCheckName)) continue;
      if (isNonBlockingPreviewCheck(name) && !enforcedChecks?.requiredContexts?.has(name)) continue;
      if (isCancelledMatrixPlaceholderCheck(name, run, enforcedChecks)) continue;
      if (isCodeQlCheck(name)) sawCodeQl = true;
      if (run.status !== 'completed') {
        if (isCodeQlCheck(name)) {
          const enforced =
            enforcedChecks != null &&
            (Boolean(enforcedChecks.requiredContexts?.has(name)) || Boolean(enforcedChecks.hasCodeScanningCodeQl));
          if (enforced) pendingCodeQl.push(name);
          else pendingNonCodeQl.push(`${labelPrefix}${name}`);
        } else {
          pendingNonCodeQl.push(`${labelPrefix}${name}`);
        }
      } else if (FAILING_CONCLUSIONS.has(String(run.conclusion ?? '').toLowerCase())) {
        if (
          isLlmReviewCheck(name, run) &&
          llmReviewSatisfiedByApproval &&
          !enforcedChecks?.requiredContexts?.has(name)
        ) {
          continue;
        }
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
    if (ctx && ctx !== selfCheckName && !latest.has(ctx)) pendingNonCodeQl.push(ctx);
  }
  if (failing.length > 0) {
    return { action: 'block', reason: `failing check runs: ${failing.join(', ')}` };
  }

  const isSuccess = (r) => Boolean(r && r.status === 'completed' && String(r.conclusion).toLowerCase() === 'success');
  const missing = [];
  for (const req of required) {
    if (req === CHECK_LLM_REVIEW) {
      // Dependabot: no LLM review; a pending/failing review check is still caught by inspectMap above.
      if (dependabotPr) continue;
      if (llmReviewSatisfiedByApproval || isSuccess(latest.get(req))) continue;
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
      settleable:
        pending.length > 0 &&
        pending.every((n) => FAST_SETTLING_CHECKS.has(n) || (enforcedChecks === null && isCodeQlCheck(n))),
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

  if (
    enforcedChecks.hasCodeScanningCodeQl &&
    hasEnforcedCodeQlThreshold(enforcedChecks.codeQlTool) &&
    isBlockedPr(pr)
  ) {
    const completedCodeQlRun = findCompletedCodeQlCheckRun(latest);
    const alertsThreshold = String(enforcedChecks.codeQlTool?.alertsThreshold ?? 'errors').toLowerCase();
    let confirmedAlerts = null;
    if (codeQlBlock?.verified === true) {
      if (Array.isArray(codeQlBlock.alerts) && codeQlBlock.alerts.length > 0) {
        confirmedAlerts = codeQlBlock.alerts;
      }
    } else {
      // GitHub emits annotation_level="warning" even for rule.severity="error" medium-security alerts (e.g. PR #2559 #280);
      // drop pure notice-level annotations unless alerts_threshold="all", and confirm BLOCKED state across a settle poll.
      const fallbackAlerts = (Array.isArray(codeQlBlock?.alerts) ? codeQlBlock.alerts : []).filter((a) => {
        const lvl = String(a?.severity ?? '').toLowerCase();
        return !(lvl === 'notice' && alertsThreshold !== 'all');
      });
      const hasFilteredFallback = Array.isArray(codeQlBlock?.alerts) && codeQlBlock.alerts.length > 0;
      const annotationCount = hasFilteredFallback ? 0 : Number(completedCodeQlRun?.output?.annotations_count ?? 0);
      if (fallbackAlerts.length > 0 || annotationCount > 0) {
        if (!confirmUnverifiedCodeQlBlock) {
          return {
            action: 'wait',
            reason: 'waiting to confirm CodeQL ruleset BLOCKED state after checks settled',
            waitKind: 'codeql-settle',
            settleable: true,
          };
        }
        confirmedAlerts =
          fallbackAlerts.length > 0
            ? fallbackAlerts
            : [
                {
                  number: null,
                  ruleId: '',
                  title: sanitizeAlertField(completedCodeQlRun?.output?.title || 'CodeQL alert', 120),
                  severity: 'error',
                  securitySeverity: '',
                  path: '',
                  line: null,
                  message: sanitizeAlertField(
                    String(completedCodeQlRun?.output?.summary ?? '').split('\n')[0] || '',
                    220,
                  ),
                  url: '',
                },
              ];
      }
    }
    if (confirmedAlerts && confirmedAlerts.length > 0) {
      const reason = formatCodeQlBlockedReason(pr, confirmedAlerts);
      if (isWorkerPr) {
        const issueNumber = extractWorkerIssueNumber(headRef);
        if (issueNumber) {
          return {
            action: 'codeql-blocked',
            reason,
            issueNumber,
            prNumber: Number(pr.number ?? 0) || null,
            headSha,
            codeQlAlerts: confirmedAlerts,
            approvedBy,
            scope,
            hasMergeQueue,
          };
        }
      }
      return {
        action: 'block',
        reason,
        codeQlAlerts: confirmedAlerts,
      };
    }
  }

  return {
    action: 'merge-now',
    reason: dependabotPr
      ? 'all required trusted dependabot-ci, E2E, Perf Gate, and CodeQL checks passed'
      : 'all required CI, E2E, Perf Gate, CodeQL, and native oc-pm APPROVED checks passed',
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
        const pageRuns = ghApiPaginateArray(
          `repos/${repo}/actions/workflows/${workflowFile}/runs?event=issue_comment&branch=main&actor=${actor}&status=${status}`,
          'workflow_runs',
          execGh,
        );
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
    const selectedJobs = selectDependabotExternalRunJobs(matching, (run) =>
      ghApiPaginateArray(`repos/${repo}/actions/runs/${run.id}/jobs`, 'jobs', execGh),
    );
    jobs.push(...selectedJobs);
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
      '-f',
      `owner=${owner}`,
      '-f',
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
  if (!parsed?.data?.repository) {
    throw new Error(`mergeQueue GraphQL lookup returned no repository data for ${repo} PR #${prNum}`);
  }
  return parsed.data.repository.pullRequest?.mergeQueueEntry ?? null;
}

export function fetchPrMergeQueueState(repo, prNum, baseRef = 'main', execGh = gh, { excludePrNumbers = null } = {}) {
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
      '-f',
      `owner=${owner}`,
      '-f',
      `name=${name}`,
      '-F',
      `number=${Number(prNum)}`,
      '-f',
      `baseRef=${resolvedBaseRef}`,
      '-f',
      `query=${PR_MERGE_QUEUE_STATE_QUERY}`,
    ];
    if (cursor) args.push('-f', `cursor=${cursor}`);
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

export function fetchEnforcedBranchChecks(repo, baseRef = 'main', { execGh = gh } = {}) {
  for (let attempt = 1; attempt <= 2; attempt += 1) {
    try {
      const rules = ghApiPaginateArray(`repos/${repo}/rules/branches/${encodeURIComponent(baseRef)}`, null, execGh);
      return extractEnforcedBranchChecks(rules);
    } catch {
      /* retry once on transient API error */
    }
  }
  return null;
}

export function shouldDisarmArmedPr(decision, pr, baseMergeQueue = null) {
  if (!pr || pr.auto_merge == null) return false;
  // Treat only a known non-null mergeQueueEntry as 'in queue' so a failed MQ lookup (undefined)
  // still disarms armed PRs carrying do-not-merge, HRN-01 holds, blocks, or merge-conflicts.
  if (pr.mergeQueueEntry != null) return false;
  if (decision?.action === 'block' || decision?.action === 'merge-conflict' || decision?.action === 'codeql-blocked') {
    return true;
  }
  if (decision?.action === 'skip' && decision?.hold === true) return true;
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

export function fetchCodeQlBlockingDetails(repo, prNum, headSha, codeQlRun = null, codeQlTool = null, execGh = gh) {
  const num = Number(prNum);
  const shaLower = String(headSha ?? '').toLowerCase();
  try {
    const rawAlerts = [];
    let allRefsVerified = true;
    let anyRefSucceeded = false;
    for (const refKind of ['head', 'merge']) {
      try {
        const refAlerts = ghApiPaginateArray(
          `repos/${repo}/code-scanning/alerts?ref=${encodeURIComponent(`refs/pull/${num}/${refKind}`)}&state=open&tool_name=CodeQL`,
          null,
          execGh,
        );
        rawAlerts.push(...refAlerts);
        anyRefSucceeded = true;
      } catch (err) {
        const msg = String(err?.stderr ?? err?.message ?? err);
        if (/\b(?:401|403)\b|resource not accessible|must have/i.test(msg)) throw err;
        if (!/\b(?:404|422)\b|not found|no analysis found/i.test(msg)) {
          allRefsVerified = false;
        }
      }
    }
    const mergedByKey = new Map();
    for (const a of rawAlerts) {
      if (!isCodeQlAlertBlocking(a, codeQlTool)) continue;
      const key = Number.isInteger(a?.number)
        ? `num:${a.number}`
        : `${String(a?.rule?.id ?? '')}:${String(a?.most_recent_instance?.location?.path ?? '')}:${Number(a?.most_recent_instance?.location?.start_line ?? 0)}`;
      if (!mergedByKey.has(key)) mergedByKey.set(key, a);
    }
    const alerts = [...mergedByKey.values()].map((a) => ({
      number: Number.isInteger(a?.number) ? a.number : null,
      ruleId: String(a?.rule?.id ?? ''),
      title: String(a?.rule?.description || a?.rule?.name || a?.rule?.id || 'CodeQL alert'),
      severity: String(a?.rule?.severity ?? ''),
      securitySeverity: String(a?.rule?.security_severity_level ?? ''),
      path: String(a?.most_recent_instance?.location?.path ?? ''),
      line: Number(a?.most_recent_instance?.location?.start_line ?? 0) || null,
      message: String(a?.most_recent_instance?.message?.text ?? ''),
      url: String(a?.html_url ?? ''),
    }));
    if (alerts.length > 0 || (allRefsVerified && anyRefSucceeded)) {
      return { verified: true, alerts };
    }
    // Transient error or missing analysis on refs with 0 confirmed alerts -> fall through to unverified fallback.
  } catch {
    // Fallback when App lacks security_events:read — use check-run annotations & github-advanced-security PR comments.
  }

  const alerts = [];
  const ghasComments = [];
  try {
    const prComments = ghApiPaginateArray(`repos/${repo}/pulls/${num}/comments`, null, execGh);
    for (const c of prComments) {
      if (String(c?.user?.login ?? '').toLowerCase() !== GITHUB_ADVANCED_SECURITY_LOGIN) continue;
      const body = String(c?.body ?? '');
      if (!/codeql|code-scanning/i.test(body)) continue;
      const sameCommit = shaLower && String(c?.commit_id ?? '').toLowerCase() === shaLower;
      if (!sameCommit && c?.line == null) continue;
      const alertMatch = CODEQL_ALERT_URL_RE.exec(body);
      const firstHeading = body
        .split('\n')
        .map((l) => l.trim())
        .find((l) => l.startsWith('## '));
      const detailLine = body
        .split('\n')
        .map((l) => l.trim())
        .find((l) => l && !l.startsWith('## ') && !l.startsWith('[Show more'));
      ghasComments.push({
        number: alertMatch ? Number(alertMatch[1]) : null,
        ruleId: '',
        title: firstHeading ? firstHeading.replace(/^##\s*(?:CodeQL\s*\/\s*)?/i, '').trim() : 'CodeQL alert',
        severity: '',
        securitySeverity: '',
        path: String(c?.path ?? ''),
        line: Number(c?.line ?? c?.original_line ?? 0) || null,
        message: detailLine || '',
        url: alertMatch ? `https://github.com/${repo}/security/code-scanning/${alertMatch[1]}` : '',
      });
    }
  } catch {
    /* best-effort fallback */
  }

  if (codeQlRun?.id && Number(codeQlRun?.output?.annotations_count ?? 0) > 0) {
    try {
      const anns = ghApiPaginateArray(`repos/${repo}/check-runs/${codeQlRun.id}/annotations`, null, execGh);
      for (const ann of anns) {
        const path = String(ann?.path ?? '');
        const line = Number(ann?.start_line ?? 0) || null;
        const title = String(ann?.title ?? 'CodeQL alert');
        const matchedComment = ghasComments.find(
          (c) => c.path === path && (!c.title || c.title.toLowerCase() === title.toLowerCase()),
        );
        alerts.push({
          number: matchedComment?.number ?? null,
          ruleId: '',
          title,
          severity: String(ann?.annotation_level ?? ''),
          securitySeverity: '',
          path,
          line,
          message: String(ann?.message ?? ''),
          url: matchedComment?.url ?? '',
        });
      }
    } catch {
      /* best-effort fallback */
    }
  }

  if (alerts.length === 0 && ghasComments.length > 0) {
    alerts.push(...ghasComments);
  }
  return { verified: false, alerts };
}

export function notifyCodeQlBlocked({
  repo,
  issueNumber,
  prNum,
  headSha = '',
  alerts = [],
  execGh = gh,
  issueState = undefined,
} = {}) {
  const issueNum = Number(issueNumber);
  const prNumber = Number(prNum);
  const shaLower = String(headSha ?? '').toLowerCase();
  if (
    !repo ||
    !Number.isInteger(issueNum) ||
    issueNum <= 0 ||
    !Number.isInteger(prNumber) ||
    prNumber <= 0 ||
    !HEX_SHA_RE.test(shaLower)
  ) {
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
        headSha: shaLower,
      };
    }
  }
  const marker = `<!-- harness-v3:codeql-blocked pr=#${prNumber} sha=${shaLower} -->`;
  const comments = ghApiPaginateArray(`repos/${repo}/issues/${issueNum}/comments`, null, execGh);
  for (let i = comments.length - 1; i >= 0; i -= 1) {
    const c = comments[i];
    if (c?.user?.type !== 'Bot' || String(c?.user?.login ?? '') !== WORKER_BOT_LOGIN) continue;
    if (
      String(c?.body ?? '')
        .trim()
        .startsWith(marker)
    ) {
      return {
        notified: false,
        skipped: true,
        reason: 'already-notified-sha',
        issueNumber: issueNum,
        prNumber,
        headSha: shaLower,
      };
    }
  }
  const alertLines = (Array.isArray(alerts) ? alerts : []).slice(0, 5).map(formatCodeQlAlertLine);
  const body = [
    marker,
    `PR #${prNumber} (\`agent/issue-${issueNum}\`, head \`${shaLower.slice(0, 12)}\`) is \`BLOCKED\` by GitHub CodeQL ruleset despite passing CI checks and \`oc-pm\` approval; requesting worker fix.`,
    ...(alertLines.length > 0 ? ['', 'Blocking CodeQL alerts:', ...alertLines] : []),
  ].join('\n');
  execGh(['issue', 'comment', String(issueNum), '--repo', repo, '--body', body]);
  return {
    notified: true,
    skipped: false,
    reason: 'posted-codeql-blocked',
    issueNumber: issueNum,
    prNumber,
    headSha: shaLower,
  };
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
  const shaShort = String(headSha ?? '')
    .slice(0, 12)
    .toLowerCase();
  const marker = `<!-- harness-v3:restack-conflict pr=#${prNumber} -->`;
  const comments = ghApiPaginateArray(`repos/${repo}/issues/${issueNum}/comments`, null, execGh);
  for (let i = comments.length - 1; i >= 0; i -= 1) {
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

export function evaluateLivePrAutoMerge({
  repo,
  prNum,
  headSha,
  selfCheckName = '',
  enforcedChecks = undefined,
  prefetchedBaseMergeQueue = undefined,
  skipIfAutoMergeArmed = false,
  confirmUnverifiedCodeQlBlock = false,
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
    resolvedEnforced = fetchEnforcedBranchChecks(repo, baseRef, { execGh });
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

  let codeQlBlock = null;
  if (
    resolvedEnforced?.hasCodeScanningCodeQl &&
    isBlockedPr(pr) &&
    !isConflictingPr(pr) &&
    String(pr.state ?? '').toLowerCase() === 'open' &&
    !pr.draft &&
    baseRef === 'main'
  ) {
    const completedCodeQlRun = findCompletedCodeQlCheckRun(checkRuns);
    const { approvedBy } = summarizeReviews(reviews, headSha);
    if (completedCodeQlRun && (isDependabotPr(pr) || approvedBy.includes(REVIEW_BOT_LOGIN))) {
      codeQlBlock = fetchCodeQlBlockingDetails(
        repo,
        prNum,
        headSha,
        completedCodeQlRun,
        resolvedEnforced.codeQlTool,
        execGh,
      );
    }
  }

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
    skipIfAutoMergeArmed,
    codeQlBlock,
    confirmUnverifiedCodeQlBlock,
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
  baseMergeQueueForPr = null,
  execGh = gh,
  nowMs = Date.now(),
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
    const headRef = String(p?.headRef ?? p?.headRefName ?? '');
    if (!Number.isInteger(num) || num <= 0 || !HEX_SHA_RE.test(headSha)) continue;
    try {
      const prefetchedBaseMergeQueue =
        typeof baseMergeQueueForPr === 'function'
          ? baseMergeQueueForPr(num, disarmedNumbers)
          : rawMergeQueue && Array.isArray(openPrs)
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
        skipIfAutoMergeArmed: false,
        prefetchedBaseMergeQueue,
        externalRunsCache,
        execGh,
      });
      if (evalRes.pr && evalRes.pr.auto_merge == null && evalRes.pr.mergeQueueEntry == null) {
        disarmedNumbers.add(num);
        continue;
      }
      if (shouldDisarmArmedPr(evalRes.decision, evalRes.pr, evalRes.baseMergeQueue)) {
        const disarm = disarmStaleAutoMerge({ repo, prNum: num, execGh });
        if (disarm.disarmed) disarmedNumbers.add(num);
        if (evalRes.decision?.action === 'merge-conflict' && evalRes.decision.issueNumber) {
          const notif = notifyMergeConflict({
            repo,
            issueNumber: evalRes.decision.issueNumber,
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
            disarmed: disarm.disarmed,
            reason: notif.closedPr ? notif.reason : evalRes.decision.reason,
          });
        } else if (evalRes.decision?.action === 'codeql-blocked' && evalRes.decision.issueNumber) {
          const notif = notifyCodeQlBlocked({
            repo,
            issueNumber: evalRes.decision.issueNumber,
            prNum: num,
            headSha,
            alerts: evalRes.decision.codeQlAlerts,
            execGh,
          });
          entries.push({
            number: num,
            headRef,
            headSha,
            action: notif.closedPr ? 'close-orphan' : 'codeql-blocked',
            status: notif.closedPr ? 'orphan-closed' : notif.notified ? 'codeql-notified' : 'codeql-deduped',
            disarmed: disarm.disarmed,
            reason: notif.closedPr ? notif.reason : evalRes.decision.reason,
          });
        } else {
          entries.push({ number: num, headRef, headSha, action: evalRes.decision?.action, disarm });
        }
      }
    } catch (err) {
      process.stderr.write(`auto-merge-gate: reconcile armed PR #${num} failed: ${err?.message ?? err}\n`);
    }
  }
  return { disarmedNumbers, entries };
}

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
        r.author?.__typename === 'Bot' && String(r.author?.login ?? '').replace(/\[bot\]$/i, '') === REVIEW_BOT_SHORT;
      const isTrustedHuman =
        !isDep && isTrustedHumanActor({ login: r.author?.login, type: r.author?.__typename }, r.authorAssociation);
      if (isOcPm || isTrustedHuman) approvedOnHead = true;
    }
  }
  if (changesRequestedOnHead || rollupState === 'FAILURE' || rollupState === 'ERROR') return 3;
  if (approvedOnHead || isDep) return rollupState === 'SUCCESS' || rollupState === 'EXPECTED' ? 0 : 1;
  return 3;
}

function sleepSync(ms) {
  if (!Number.isFinite(ms) || ms <= 0) return;
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, Math.floor(ms));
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
}) {
  let currentArgs = [...mergeArgs];
  let fellBackToDirect = false;
  for (let attempt = 0; ; attempt += 1) {
    try {
      execGh(currentArgs);
      const isAuto = currentArgs.includes('--auto');
      const status = isAuto ? 'queued-or-armed' : fellBackToDirect ? 'merged-direct-fallback' : 'merged';
      return {
        ok: true,
        outcome: status,
        merged: !isAuto,
        queued: isAuto,
        status,
        attempts: attempt + 1,
        args: currentArgs,
      };
    } catch (err) {
      const msg = String(err?.stderr ?? err?.message ?? err).trim();
      if (ALREADY_MERGED_RE.test(msg)) {
        return {
          ok: true,
          outcome: 'already-merged',
          merged: true,
          queued: false,
          status: 'already-merged',
          attempts: attempt + 1,
          message: msg,
        };
      }
      if (ALREADY_QUEUED_RE.test(msg)) {
        return {
          ok: true,
          outcome: 'already-queued-or-armed',
          merged: false,
          queued: true,
          status: 'already-queued-or-armed',
          attempts: attempt + 1,
          message: msg,
        };
      }
      if (STALE_PR_RE.test(msg)) {
        return {
          ok: true,
          outcome: 'skipped-stale-race',
          merged: false,
          queued: false,
          status: 'skipped-stale-race',
          attempts: attempt + 1,
          message: msg,
        };
      }
      if (
        !fellBackToDirect &&
        !decision?.hasMergeQueue &&
        currentArgs.includes('--auto') &&
        CLEAN_STATUS_RE.test(msg)
      ) {
        const directArgs = buildMergeCommandArgs({
          prNum,
          repo,
          headSha,
          action: 'merge-now',
          hasMergeQueue: false,
        });
        if (directArgs) {
          currentArgs = directArgs;
          fellBackToDirect = true;
          continue;
        }
      }
      if (attempt < retryDelaysMs.length) {
        sleepFn(retryDelaysMs[attempt]);
        continue;
      }
      throw err;
    }
  }
}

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
    disarmedPrNumbers ? [...disarmedPrNumbers].map(Number).filter((n) => Number.isInteger(n) && n > 0) : [],
  );
  if (Number.isInteger(disarmedNum) && disarmedNum > 0) disarmedExcluded.add(disarmedNum);
  let mqState;
  try {
    mqState = fetchPrMergeQueueState(repo, disarmedPrNum, 'main', execGh, { excludePrNumbers: disarmedExcluded });
  } catch (err) {
    const msg = String(err?.stderr ?? err?.message ?? err)
      .trim()
      .slice(0, 200);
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
    excludePrNumbers ? [...excludePrNumbers].map(Number).filter((n) => Number.isInteger(n) && n > 0) : [],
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
    if (released.length >= maxRelease || inspected >= maxInspect) break;
    inspected += 1;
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
        results.push({ number: cand.number, status: 'mq-busy-skipped', reason: candEval.decision.reason });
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
            action: notif.closedPr ? 'close-orphan' : 'merge-conflict',
            status: notif.closedPr ? 'orphan-closed' : notif.notified ? 'conflict-notified' : 'conflict-deduped',
            reason: notif.closedPr ? notif.reason : candEval.decision.reason,
          });
          continue;
        }
        if (candEval.decision?.action === 'codeql-blocked' && candEval.decision.issueNumber) {
          const notif = notifyCodeQlBlocked({
            repo,
            issueNumber: candEval.decision.issueNumber,
            prNum: cand.number,
            headSha: cand.headSha,
            alerts: candEval.decision.codeQlAlerts,
            execGh,
          });
          results.push({
            number: cand.number,
            action: notif.closedPr ? 'close-orphan' : 'codeql-blocked',
            status: notif.closedPr ? 'orphan-closed' : notif.notified ? 'codeql-notified' : 'codeql-deduped',
            reason: notif.closedPr ? notif.reason : candEval.decision.reason,
          });
          continue;
        }
        results.push({
          number: cand.number,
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
          const orphan = closeOrphanPrIfIssueClosed({ repo, issueNumber: workerIssueNum, prNum: cand.number, execGh });
          if (orphan.closed) {
            orphanClosed = true;
            results.push({ number: cand.number, status: 'orphan-closed', reason: orphan.reason });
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
        action: candEval.decision.action,
        status: 'enqueued',
        mergeArgs: outcome.args ?? candEval.mergeArgs,
      });
      if (!disarmedIsDependabot) break;
    } catch (err) {
      const msg = String(err?.stderr ?? err?.message ?? err).trim();
      const isBenign = ALREADY_MERGED_RE.test(msg) || ALREADY_QUEUED_RE.test(msg) || STALE_PR_RE.test(msg);
      results.push({ number: cand.number, status: isBenign ? 'race-skipped' : 'error', error: msg.slice(0, 300) });
      if (!disarmedIsDependabot && ALREADY_QUEUED_RE.test(msg)) break;
    }
  }
  return { attempted: true, evaluated: inspected, released, results };
}

export function selectBlockingArmedPrs(pr = {}, baseMergeQueue = null, armedPrs = []) {
  if (!baseMergeQueue || baseMergeQueue.truncated || !Array.isArray(armedPrs) || armedPrs.length === 0) return [];
  const depSelf = isDependabotPr(pr);
  if (depSelf) return baseMergeQueue.totalCount === 0 ? armedPrs : [];
  return !baseMergeQueue.hasDependabot ? armedPrs.filter((p) => Boolean(p?.isDependabot)) : [];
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
  for (;;) {
    result = evaluate({
      repo,
      prNum,
      headSha,
      selfCheckName,
      confirmUnverifiedCodeQlBlock: polls > 0,
      externalRunsCache: new Map(),
      execGh,
    });
    if (!result.decision?.settleable) break;
    const elapsed = nowFn() - startedAt;
    if (elapsed >= maxSettleMs) break;
    const delayMs = Math.min(
      pollDelaysMs[Math.min(polls, pollDelaysMs.length - 1)] ?? 10_000,
      Math.max(0, maxSettleMs - elapsed),
    );
    if (delayMs <= 0) break;
    sleepFn(delayMs);
    polls += 1;
  }

  let reconciledArmed = null;
  let reconciledBlockingArmed = [];
  if (result.decision?.action === 'wait' && result.decision?.waitKind === 'mq-busy') {
    const blockingArmed = selectBlockingArmedPrs(result.pr, result.baseMergeQueue, result.armedPrs);
    if (blockingArmed.length > 0) {
      reconciledBlockingArmed = blockingArmed;
      reconciledArmed = reconcileStaleArmedPrs({
        repo,
        armedPrs: blockingArmed,
        enforcedChecks: result.enforcedChecks,
        externalRunsCache: new Map(),
        rawMergeQueue: result.rawMergeQueue,
        openPrs: result.openPrs,
        openPrsTruncated: result.openPrsTruncated,
        execGh,
        nowMs: nowFn(),
      });
      if (reconciledArmed.disarmedNumbers.size > 0) {
        result = evaluate({
          repo,
          prNum,
          headSha,
          selfCheckName,
          confirmUnverifiedCodeQlBlock: true,
          externalRunsCache: new Map(),
          execGh,
        });
        polls += 1;
      }
    }
  }

  let mergeOutcome = null;
  let conflictNotification = null;
  let codeQlNotification = null;
  let orphanClosure = null;
  let autoMergeDisarm = null;
  let releasedDeferredPrs = null;

  if (shouldDisarmArmedPr(result.decision, result.pr, result.baseMergeQueue)) {
    autoMergeDisarm = disarmStaleAutoMerge({ repo, prNum, execGh });
    if (autoMergeDisarm?.disarmed && result.enforcedChecks?.hasMergeQueue) {
      releasedDeferredPrs = releaseDeferredPrsAfterDisarm({
        repo,
        disarmedPrNum: Number(prNum),
        disarmedIsDependabot: isDependabotPr(result.pr ?? {}),
        enforcedChecks: result.enforcedChecks,
        execGh,
        nowMs: nowFn(),
        sleepFn,
        retryDelaysMs,
      });
    }
  }

  if (result.decision?.action === 'merge-conflict' && result.decision.issueNumber) {
    let checkedIssueState;
    try {
      const orphan = closeOrphanPrIfIssueClosed({ repo, issueNumber: result.decision.issueNumber, prNum, execGh });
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
  } else if (result.decision?.action === 'codeql-blocked' && result.decision.issueNumber) {
    let checkedIssueState;
    try {
      const orphan = closeOrphanPrIfIssueClosed({ repo, issueNumber: result.decision.issueNumber, prNum, execGh });
      if (orphan.closed) orphanClosure = orphan;
      checkedIssueState = orphan.issueState ?? undefined;
    } catch (err) {
      process.stderr.write(
        `auto-merge-gate: failed to check linked issue #${result.decision.issueNumber} state before CodeQL bounce (${String(err?.message ?? err).slice(0, 200)}); continuing\n`,
      );
    }
    if (orphanClosure) {
      codeQlNotification = {
        notified: false,
        skipped: true,
        closedPr: true,
        reason: orphanClosure.reason,
        issueNumber: orphanClosure.issueNumber,
        prNumber: orphanClosure.prNumber,
        headSha,
      };
    } else {
      codeQlNotification = notifyCodeQlBlocked({
        repo,
        issueNumber: result.decision.issueNumber,
        prNum,
        headSha,
        alerts: result.decision.codeQlAlerts,
        execGh,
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
    const disarmedEntries = reconciledBlockingArmed.filter((p) =>
      reconciledArmed.disarmedNumbers.has(Number(p?.number)),
    );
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
        nowMs: nowFn(),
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
        nowMs: nowFn(),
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

  return {
    ...result,
    polls,
    reconciledArmed,
    autoMergeDisarm,
    releasedDeferredPrs,
    orphanClosure,
    conflictNotification,
    codeQlNotification,
    mergeOutcome,
  };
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
  if (!/^[1-9][0-9]*$/.test(String(prNum).trim())) {
    process.stderr.write(`auto-merge-gate: invalid PR_NUMBER: ${prNum}\n`);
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
  const runRes = runCheckAndMerge({ repo, prNum, headSha, selfCheckName, maxSettleMs });
  console.log(
    JSON.stringify(
      {
        ...runRes.decision,
        ...(runRes.autoMergeDisarm ? { disarmOutcome: runRes.autoMergeDisarm } : {}),
        ...(runRes.releasedDeferredPrs ? { releasedDeferredPrs: runRes.releasedDeferredPrs } : {}),
        ...(runRes.conflictNotification ? { conflictNotification: runRes.conflictNotification } : {}),
        ...(runRes.codeQlNotification ? { codeQlNotification: runRes.codeQlNotification } : {}),
        ...(runRes.orphanClosure ? { orphanClosure: runRes.orphanClosure } : {}),
        ...(runRes.mergeOutcome ? { mergeOutcome: runRes.mergeOutcome } : {}),
      },
      null,
      2,
    ),
  );
  return autoMergeExitCode(runRes.decision);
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
