#!/usr/bin/env node
// tools/harness-v2/model-router.mjs route | handoff | should-handoff | write-worker-config | select-failing-jobs | format-check-runs
// L-113/L-117 2-variable non-halting model routing (OPENCODE_MODEL primary; single-shot OPENCODE_MODEL_SLOW after 4/5/6 substantive failures;
// unlimited post-slow OPENCODE_MODEL continuation + non-halting decompose-request; infra/open-pr/merge-conflict excluded).
import { createHash } from 'node:crypto';
import { closeSync, existsSync, lstatSync, mkdirSync, openSync, readFileSync, readSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  isAutoMergeCheck,
  isNonBlockingPreviewCheck,
  isTrustedHumanActor,
  latestCheckRunsByName,
} from './auto-merge-gate.mjs';
import { BRIDGE_BOT_LOGIN, MODEL_REF_RE, REVIEW_BOT_LOGIN, WORKER_BOT_LOGIN, isValidModelRef } from './constants.mjs';

export { MODEL_REF_RE, isValidModelRef };
export const ATTEMPT_MARKER = '<!-- harness-v2:attempt';
export const STATUS_IN_PROGRESS_MARKER = '<!-- harness-v2:status:in-progress -->';
export const DECOMPOSE_REQUEST_MARKER = '<!-- harness-v2:decompose-request -->';
export const SENDBACK_MARKER = '<!-- project-bridge:run:sendback -->';
export const LLM_SENDBACK_MARKER = '<!-- project-bridge:run:llm-sendback -->';
export const RETRY_MARKER = '<!-- project-bridge:run:retry -->';
export const MERGE_CONFLICT_MARKER = '<!-- project-bridge:run:merge-conflict -->';
export const UNBLOCKED_RETRY_MARKER = '<!-- project-bridge:run:unblocked-retry -->';
export const CI_FAILURE_MARKER_RE = /<!--\s*project-bridge:run:ci-failure\s+sha=([0-9a-f]{40})\s*-->/i;
export const LLM_REVIEW_CHANGES_REQUESTED_MARKER = '<!-- harness-v2:llm-review:changes-requested -->';

export const PRIMARY_BUILD_FAILURE_THRESHOLD = 4;
export const PRIMARY_REVIEW_FAILURE_THRESHOLD = 5;
export const PRIMARY_TOTAL_FAILURE_THRESHOLD = 6;
export const DECOMPOSE_RETRIGGER_INTERVAL = 3;
export const MAX_DECOMPOSE_PER_ISSUE = 3;

const ATTEMPT_PR_OPENED_RE = /<!--\s*harness-v2:attempt:pr-opened\s+tier=(primary|slow)\s*-->/;
const ATTEMPT_FAILED_RE = /<!--\s*harness-v2:attempt:failed\s+tier=(primary|slow)\s+stage=(infra|agent|judge|export|open-pr|diff-review)\s*-->/;
const INFRA_STAGES = new Set(['infra', 'open-pr']);
const OPENCODE_POLICY_TEMPLATE_URL = new URL('./opencode-v2.jsonc', import.meta.url);

export function loadTier2Policies() {
  const raw = readFileSync(OPENCODE_POLICY_TEMPLATE_URL, 'utf8');
  const stripped = raw.replace(/^\s*\/\/.*$/gm, '');
  const parsed = JSON.parse(stripped);
  if (!Array.isArray(parsed?.policies) || parsed.policies.length === 0) {
    throw new Error('opencode-v2.jsonc must define non-empty Tier-2 policies');
  }
  return parsed.policies;
}

export function buildWorkerOpenCodeConfig(tier, models = {}) {
  if (tier !== 'primary' && tier !== 'slow') {
    throw new Error(`invalid worker model tier: ${JSON.stringify(tier)} (expected "primary" or "slow")`);
  }
  const primary = typeof models.primary === 'string' ? models.primary : '';
  if (!isValidModelRef(primary)) {
    throw new Error(`invalid OPENCODE_MODEL reference: ${JSON.stringify(models.primary)}`);
  }
  const slow = typeof models.slow === 'string' ? models.slow : '';
  if (tier === 'slow' && !isValidModelRef(slow)) {
    throw new Error(`invalid OPENCODE_MODEL_SLOW reference: ${JSON.stringify(models.slow)}`);
  }
  const workerModel = tier === 'slow' ? slow : primary;
  return {
    model: workerModel,
    policies: loadTier2Policies(),
    agents: {
      worker: {
        model: workerModel,
        permissions: [{ action: 'question', resource: '*', effect: 'deny' }],
      },
      title: { model: primary },
      summary: { model: primary },
    },
  };
}

function hashNormalizedSignature(text) {
  return text ? createHash('sha256').update(text).digest('hex') : '';
}

export function normalizeAttemptFailureSignature(body = '', kind = 'attempt') {
  const raw = String(body ?? '').replace(/\r/g, '').trim();
  if (!raw) return '';
  if (kind === 'review') {
    const afterMarker = raw
      .replace(/^<!--\s*harness-v2:llm-review:changes-requested\s*-->\s*/i, '')
      .replace(/\bPR\s+#\d+\s*\([0-9a-f]{7,40}\)\s*:?\s*/gi, '')
      .replace(/https?:\/\/\S+/gi, '<url>')
      .replace(/\b[0-9a-f]{7,40}\b/gi, '<sha>')
      .replace(/\s+/g, ' ')
      .trim()
      .toLowerCase();
    return hashNormalizedSignature(afterMarker);
  }
  const hasDiagSection = /^###\s+(?:judge\.txt|diff-review\.md)\s*$/im.test(raw);
  if (hasDiagSection) {
    const excerpt = formatAttemptFailureExcerpt(raw, { maxLines: 40, maxChars: 6000 });
    const diagOnly = excerpt
      .replace(/^[\s\S]*?(?=^###\s+(?:judge\.txt|diff-review\.md)\b)/im, '')
      .replace(/https?:\/\/\S+/gi, '<url>')
      .replace(/\b\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z\b/g, '<ts>')
      .replace(/\b[0-9a-f]{7,40}\b/gi, '<sha>')
      .replace(/\s+/g, ' ')
      .trim()
      .toLowerCase();
    if (diagOnly) return hashNormalizedSignature(diagOnly);
  }
  const afterMarker = raw
    .replace(/^<!--\s*harness-v2:attempt:failed\b[^>]*-->\s*/i, '')
    .replace(/\btier=(?:primary|slow)\b/gi, 'tier=<tier>')
    .replace(/\bRun:\s*https?:\/\/\S+/gi, '')
    .replace(/https?:\/\/\S+/gi, '<url>')
    .replace(/\b\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z\b/g, '<ts>')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
  return hashNormalizedSignature(afterMarker);
}

export function analyzeAttemptHistory(comments = []) {
  let primaryBuildFailures = 0;
  let primaryReviewFailures = 0;
  let primaryTotalFailures = 0;
  let slowFailures = 0;
  let slowSubstantiveAttempts = 0;
  let postSlowPrimaryFailures = 0;
  let slowUsedBeforeUnblock = false;
  let infraFailures = 0;
  let conflictRetries = 0;
  let conflictFailures = 0;
  let ciFailureRetries = 0;
  let unblockedRetries = 0;
  let lastAttemptTier = 'primary';
  let activeMergeConflict = false;
  let mergeConflictCycle = false;
  let decomposeRequestedSeen = false;
  let decomposeRequestCount = 0;
  let totalDecomposeRequests = 0;
  let lastSubstantiveFailureSig = '';
  let decomposeRequestFailureSig = '';
  let pmDecomposedCount = 0;
  let pmDecomposedSinceUnblock = false;
  let substantiveFailuresSinceDecomposeRequest = 0;
  const seenReviewHeads = new Set();

  if (Array.isArray(comments)) {
    for (const c of comments) {
      const body = typeof c?.body === 'string' ? c.body : '';
      const login = String(c?.user?.login ?? '');

      if (login === BRIDGE_BOT_LOGIN) {
        if (body.includes(SENDBACK_MARKER)) {
          primaryBuildFailures = 0;
          primaryReviewFailures = 0;
          primaryTotalFailures = 0;
          slowFailures = 0;
          slowSubstantiveAttempts = 0;
          postSlowPrimaryFailures = 0;
          slowUsedBeforeUnblock = false;
          infraFailures = 0;
          conflictRetries = 0;
          conflictFailures = 0;
          ciFailureRetries = 0;
          unblockedRetries = 0;
          lastAttemptTier = 'primary';
          activeMergeConflict = false;
          mergeConflictCycle = false;
          decomposeRequestedSeen = false;
          decomposeRequestCount = 0;
          lastSubstantiveFailureSig = '';
          decomposeRequestFailureSig = '';
          substantiveFailuresSinceDecomposeRequest = 0;
          seenReviewHeads.clear();
          continue;
        }
        if (body.includes(UNBLOCKED_RETRY_MARKER)) {
          // L-113: automatic post-prerequisite unblock resets primary failure counters for a fresh OPENCODE_MODEL run
          // while preserving OPENCODE_MODEL_SLOW single-shot consumption (never grants a second automatic SLOW run).
          slowSubstantiveAttempts = Math.max(slowSubstantiveAttempts, slowFailures);
          if (slowSubstantiveAttempts >= 1) slowUsedBeforeUnblock = true;
          primaryBuildFailures = 0;
          primaryReviewFailures = 0;
          primaryTotalFailures = 0;
          slowFailures = 0;
          postSlowPrimaryFailures = 0;
          infraFailures = 0;
          conflictRetries = 0;
          conflictFailures = 0;
          ciFailureRetries = 0;
          unblockedRetries++;
          lastAttemptTier = 'primary';
          activeMergeConflict = false;
          mergeConflictCycle = false;
          decomposeRequestedSeen = false;
          decomposeRequestCount = 0;
          lastSubstantiveFailureSig = '';
          decomposeRequestFailureSig = '';
          pmDecomposedSinceUnblock = false;
          substantiveFailuresSinceDecomposeRequest = 0;
          seenReviewHeads.clear();
          continue;
        }
        if (body.includes(MERGE_CONFLICT_MARKER)) {
          conflictRetries++;
          activeMergeConflict = true;
          mergeConflictCycle = true;
          continue;
        }
        if (CI_FAILURE_MARKER_RE.test(body)) {
          ciFailureRetries++;
          activeMergeConflict = false;
          mergeConflictCycle = false;
          continue;
        }
        if (body.includes(LLM_SENDBACK_MARKER) || body.includes('<!-- project-bridge:run')) {
          activeMergeConflict = false;
          if (!body.includes(RETRY_MARKER)) {
            mergeConflictCycle = false;
          }
          continue;
        }
      }

      if (login === WORKER_BOT_LOGIN) {
        if (body.trimStart().startsWith(DECOMPOSE_REQUEST_MARKER)) {
          decomposeRequestedSeen = true;
          decomposeRequestCount++;
          totalDecomposeRequests++;
          decomposeRequestFailureSig = lastSubstantiveFailureSig;
          substantiveFailuresSinceDecomposeRequest = 0;
          continue;
        }
        if (body.includes('<!-- harness-v2:pm-decomposed') || body.includes('<!-- harness-v2:pm-replenished')) {
          decomposeRequestedSeen = true;
          decomposeRequestCount = 0;
          decomposeRequestFailureSig = '';
          pmDecomposedCount++;
          pmDecomposedSinceUnblock = true;
          substantiveFailuresSinceDecomposeRequest = 0;
          continue;
        }
        if (body.includes('<!-- harness-v2:pm-unblocked')) {
          decomposeRequestedSeen = false;
          decomposeRequestCount = 0;
          decomposeRequestFailureSig = '';
          pmDecomposedSinceUnblock = false;
          substantiveFailuresSinceDecomposeRequest = 0;
          continue;
        }
        if (body.startsWith(STATUS_IN_PROGRESS_MARKER)) {
          const tm = /\btier[= ](primary|slow)\b/.exec(body);
          if (tm) lastAttemptTier = tm[1];
          continue;
        }
        const prOpenedMatch = ATTEMPT_PR_OPENED_RE.exec(body);
        if (prOpenedMatch) {
          const tier = prOpenedMatch[1];
          if (tier === 'slow') slowSubstantiveAttempts++;
          lastAttemptTier = tier;
          conflictRetries = 0;
          activeMergeConflict = false;
          mergeConflictCycle = false;
          continue;
        }
        const failedMatch = ATTEMPT_FAILED_RE.exec(body);
        if (failedMatch) {
          const tier = failedMatch[1];
          const stage = failedMatch[2];
          if (INFRA_STAGES.has(stage)) {
            infraFailures++;
            if (tier === 'slow' && stage === 'open-pr') {
              slowSubstantiveAttempts++;
            }
          } else if (tier === 'slow') {
            slowFailures++;
            slowSubstantiveAttempts++;
            lastSubstantiveFailureSig = normalizeAttemptFailureSignature(body, 'attempt');
            if (decomposeRequestedSeen) substantiveFailuresSinceDecomposeRequest++;
          } else if (activeMergeConflict) {
            conflictFailures++;
          } else if (slowSubstantiveAttempts >= 1 && !slowUsedBeforeUnblock) {
            postSlowPrimaryFailures++;
            lastSubstantiveFailureSig = normalizeAttemptFailureSignature(body, 'attempt');
            if (decomposeRequestedSeen) substantiveFailuresSinceDecomposeRequest++;
          } else {
            primaryBuildFailures++;
            primaryTotalFailures++;
            lastSubstantiveFailureSig = normalizeAttemptFailureSignature(body, 'attempt');
            if (decomposeRequestedSeen) substantiveFailuresSinceDecomposeRequest++;
          }
          lastAttemptTier = tier;
          activeMergeConflict = false;
          continue;
        }
      }

      if (login === REVIEW_BOT_LOGIN && body.startsWith(LLM_REVIEW_CHANGES_REQUESTED_MARKER)) {
        mergeConflictCycle = false;
        const m = /PR #(\d+) \(([0-9a-f]{7,40})\)/.exec(body);
        if (m) {
          const key = `${m[1]}:${m[2]}`;
          if (seenReviewHeads.has(key)) continue;
          seenReviewHeads.add(key);
        }
        if (lastAttemptTier === 'slow') {
          slowFailures++;
          slowSubstantiveAttempts = Math.max(slowSubstantiveAttempts, 1);
        } else if (slowSubstantiveAttempts >= 1 && !slowUsedBeforeUnblock) {
          postSlowPrimaryFailures++;
        } else {
          primaryReviewFailures++;
          primaryTotalFailures++;
        }
        lastSubstantiveFailureSig = normalizeAttemptFailureSignature(body, 'review');
        if (decomposeRequestedSeen) substantiveFailuresSinceDecomposeRequest++;
      }
    }
  }

  const failedAttempts = primaryTotalFailures + slowFailures + postSlowPrimaryFailures;
  const confirmedPrimaryUnable =
    primaryBuildFailures >= PRIMARY_BUILD_FAILURE_THRESHOLD ||
    primaryReviewFailures >= PRIMARY_REVIEW_FAILURE_THRESHOLD ||
    primaryTotalFailures >= PRIMARY_TOTAL_FAILURE_THRESHOLD;
  const hasPostSlowSubstantiveFailure =
    slowFailures >= 1 ||
    postSlowPrimaryFailures >= 1 ||
    (slowUsedBeforeUnblock && primaryTotalFailures >= 1);
  const sameUnresolvedFailure =
    decomposeRequestedSeen &&
    Boolean(decomposeRequestFailureSig) &&
    lastSubstantiveFailureSig === decomposeRequestFailureSig;
  const requestDecompose =
    !activeMergeConflict &&
    slowSubstantiveAttempts >= 1 &&
    hasPostSlowSubstantiveFailure &&
    pmDecomposedCount < MAX_DECOMPOSE_PER_ISSUE &&
    decomposeRequestCount < MAX_DECOMPOSE_PER_ISSUE &&
    !pmDecomposedSinceUnblock &&
    !sameUnresolvedFailure &&
    (!decomposeRequestedSeen || substantiveFailuresSinceDecomposeRequest >= DECOMPOSE_RETRIGGER_INTERVAL);

  return {
    failedAttempts,
    primaryBuildFailures,
    primaryReviewFailures,
    primaryTotalFailures,
    slowFailures,
    slowSubstantiveAttempts,
    postSlowPrimaryFailures,
    slowUsedBeforeUnblock,
    infraFailures,
    conflictRetries,
    conflictFailures,
    ciFailureRetries,
    unblockedRetries,
    lastAttemptTier,
    activeMergeConflict,
    mergeConflictCycle,
    decomposeRequestedSeen,
    decomposeRequestCount,
    totalDecomposeRequests,
    sameUnresolvedFailure,
    pmDecomposedCount,
    pmDecomposedSinceUnblock,
    substantiveFailuresSinceDecomposeRequest,
    confirmedPrimaryUnable,
    requestDecompose,
  };
}

export function countFailedAttempts(comments = []) {
  return analyzeAttemptHistory(comments).failedAttempts;
}

function inspectPrReviewVerdicts(prReviews = [], headSha = '') {
  if (!Array.isArray(prReviews) || prReviews.length === 0) {
    return { hasApproved: false, hasPendingChangesRequested: false };
  }
  const targetSha = /^[0-9a-f]{40}$/i.test(String(headSha ?? '')) ? String(headSha).toLowerCase() : '';
  const latestByAuthor = new Map();
  for (const r of prReviews) {
    const login = String(r?.user?.login ?? '');
    if (!login || (login !== REVIEW_BOT_LOGIN && !isTrustedHumanActor(r?.user, r?.author_association))) continue;
    const state = String(r?.state ?? '').toUpperCase();
    if (state !== 'APPROVED' && state !== 'CHANGES_REQUESTED') continue;
    const prev = latestByAuthor.get(login);
    if (!prev || Number(r?.id ?? 0) >= Number(prev.id ?? 0)) latestByAuthor.set(login, r);
  }
  let hasApproved = false;
  let hasPendingChangesRequested = false;
  for (const r of latestByAuthor.values()) {
    const state = String(r?.state ?? '').toUpperCase();
    if (state === 'CHANGES_REQUESTED') hasPendingChangesRequested = true;
    else if (state === 'APPROVED') {
      const commitId = String(r?.commit_id ?? '').toLowerCase();
      if (!targetSha || commitId === targetSha) hasApproved = true;
    }
  }
  return { hasApproved, hasPendingChangesRequested };
}

function hasPendingChangesRequested(prReviews = []) {
  return inspectPrReviewVerdicts(prReviews).hasPendingChangesRequested;
}

export function isCleanMergeEligible(comments = [], prReviews = [], checkRuns = []) {
  const history = analyzeAttemptHistory(comments);
  if (!history.activeMergeConflict || history.conflictRetries > 1) return false;
  if (hasPendingChangesRequested(prReviews)) return false;
  if (extractReviewFeedback(comments, prReviews).length > 0) return false;
  if (formatFailingCheckRunsSummary(checkRuns)) return false;
  return true;
}

export function isUpToDateMergeConflictRecovery(comments = [], prReviews = [], checkRuns = [], headSha = '') {
  const history = analyzeAttemptHistory(comments);
  if (!history.mergeConflictCycle) return false;
  const verdicts = inspectPrReviewVerdicts(prReviews, headSha);
  if (!verdicts.hasApproved || verdicts.hasPendingChangesRequested) return false;
  if (extractReviewFeedback(comments, prReviews).length > 0) return false;
  if (formatFailingCheckRunsSummary(checkRuns)) return false;
  return true;
}

export function isCiRerunEligible(comments = [], prReviews = [], checkRuns = []) {
  if (hasPendingChangesRequested(prReviews)) return false;
  if (extractReviewFeedback(comments, prReviews).length > 0) return false;
  if (!formatFailingCheckRunsSummary(checkRuns)) return false;
  return true;
}

const CI_FAIL_CONCLUSIONS = new Set(['failure', 'timed_out', 'action_required', 'startup_failure']);
const MERGE_GATE_CHECK_RE = /^Merge Gate\b/i;
const ACTIONS_JOB_URL_RE = /^https:\/\/github\.com\/[^/\s]+\/[^/\s]+\/actions\/runs\/\d+\/job\/(\d+)(?:[/?#]|$)/;
const LOG_TIMESTAMP_RE = /^\uFEFF?\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z\s?/;
const LOG_NOISE_LINE_RE =
  /^(?:##\[(?:group|endgroup|debug|command|start-action|end-action)(?:\]|\s)|Post job cleanup\b|Cleaning up orphan processes\b|Complete job name:|Shell:\s|Run actions\/|Evaluating:|Waiting for all )/i;
const LOG_META_GROUP_RE =
  /^##\[group\](?:Runner Image Provisioner|Operating System|Runner Image|GITHUB_TOKEN Permissions)\b/i;
const LOG_RUN_GROUP_RE = /^##\[group\]Run\s+/i;
const LOG_ACTION_RUN_GROUP_RE = /^##\[group\]Run\s+(?:[A-Za-z0-9_.-]+\/[A-Za-z0-9_./-]+@\S+|\.\/\S+)/i;
const LOG_GROUP_META_MARKER_RE = /^(?:with:|shell:\s)/i;
const LOG_CONCRETE_FAIL_RE =
  /(?:^Diff in .+:\d+:|^error(?:\[E\d+\])?:\s+(?!null\b|none\b|false\b|0\b)|^[×✖]\s+\S|(?<![-_])\b(?:FAIL|FAILED)\b(?![-_])|\b(?:ok false|not ok \d+|AssertionError|FATAL:|panicked at|timed out|did not reach engine-idle|error\[E\d+\]|error TS\d+|SyntaxError:|TypeError:|ReferenceError:|RangeError:|UnhandledPromiseRejection|ECONNREFUSED|ENOENT:|Format issues found|Found [1-9]\d* warnings? and \d+ errors?|Found \d+ warnings? and [1-9]\d* errors?|Found [1-9]\d* errors?))/i;
const LOG_EXIT_ERR_RE = /^##\[error\]|Process completed with exit code [1-9]/i;

function sanitizeCheckText(text = '', maxLen = 240) {
  return String(text ?? '')
    .replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, '')
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, '')
    .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, '')
    .replace(/`{3,}/g, "'''")
    .replace(/<!--/g, '< !--')
    .replace(/--!?>/g, '-- >')
    .replace(/(?:gh[pousr]_|github_pat_)[A-Za-z0-9_]{10,}/g, '[REDACTED_TOKEN]')
    .replace(/\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g, '[REDACTED_TOKEN]')
    .replace(/Bearer\s+[A-Za-z0-9._-]{16,}/gi, 'Bearer [REDACTED_TOKEN]')
    .replace(/eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/g, '[REDACTED_TOKEN]')
    .replace(/https?:\/\/[0-9a-f]{32}\.[A-Za-z0-9.-]+/gi, '[REDACTED_URL]')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, maxLen);
}

export function extractActionJobId(run) {
  const rawUrl = String(run?.details_url ?? '');
  const m = ACTIONS_JOB_URL_RE.exec(rawUrl);
  return m ? m[1] : '';
}

export function selectFailingActionJobIds(checkRuns = [], maxJobs = 3) {
  if (!Array.isArray(checkRuns) || checkRuns.length === 0 || maxJobs <= 0) return [];
  const latest = latestCheckRunsByName(checkRuns);
  const candidates = [];
  for (const [name, run] of latest.entries()) {
    if (isAutoMergeCheck(name) || isNonBlockingPreviewCheck(name) || MERGE_GATE_CHECK_RE.test(name)) continue;
    if (run?.status !== 'completed') continue;
    const conclusion = String(run?.conclusion ?? '').toLowerCase();
    if (!CI_FAIL_CONCLUSIONS.has(conclusion)) continue;
    const id = extractActionJobId(run);
    if (!id) continue;
    candidates.push({ id, name });
  }
  candidates.sort((a, b) => a.name.localeCompare(b.name));
  const out = [];
  const seen = new Set();
  for (const item of candidates) {
    if (seen.has(item.id)) continue;
    seen.add(item.id);
    out.push(item);
    if (out.length >= maxJobs) break;
  }
  return out;
}

export function extractFailureLogExcerpt(rawLog = '', { maxLines = 14, maxChars = 950 } = {}) {
  const text = String(rawLog ?? '');
  if (!text.trim()) return '';
  const cleaned = [];
  let group = null;
  const flushGroup = () => {
    if (!group) return;
    for (const gl of group.lines) {
      if (!LOG_NOISE_LINE_RE.test(gl)) cleaned.push(gl);
    }
    group = null;
  };
  for (const rawLine of text.split(/\r?\n/)) {
    const noTs = rawLine.replace(LOG_TIMESTAMP_RE, '');
    const line = sanitizeCheckText(noTs, 220);
    if (!line) continue;
    if (/^Post job cleanup\b/i.test(line)) {
      flushGroup();
      break;
    }
    if (group) {
      if (/^##\[endgroup\]/i.test(line)) {
        const dropGroup = group.kind === 'meta' || group.isActionRef || group.hasMetaMarker;
        if (!dropGroup) flushGroup();
        else group = null;
        continue;
      }
      if (/^##\[group\]/i.test(line)) {
        flushGroup();
      } else {
        if (LOG_GROUP_META_MARKER_RE.test(line)) group.hasMetaMarker = true;
        group.lines.push(line);
        continue;
      }
    }
    if (LOG_META_GROUP_RE.test(line)) {
      group = { kind: 'meta', isActionRef: false, hasMetaMarker: false, lines: [] };
      continue;
    }
    if (LOG_RUN_GROUP_RE.test(line)) {
      group = {
        kind: 'run',
        isActionRef: LOG_ACTION_RUN_GROUP_RE.test(line),
        hasMetaMarker: false,
        lines: [],
      };
      continue;
    }
    if (LOG_NOISE_LINE_RE.test(line)) continue;
    cleaned.push(line);
  }
  flushGroup();
  if (cleaned.length === 0) return '';

  const concreteIdx = [];
  const exitErrIdx = [];
  for (let i = 0; i < cleaned.length; i++) {
    const l = cleaned[i];
    const isGenericExit = /^##\[error\]Process completed with exit code \d+/i.test(l);
    if (LOG_CONCRETE_FAIL_RE.test(l) || (/^##\[error\]/i.test(l) && !isGenericExit)) {
      concreteIdx.push(i);
    } else if (LOG_EXIT_ERR_RE.test(l)) {
      exitErrIdx.push(i);
    }
  }

  const lastExitErr = exitErrIdx.length > 0 ? exitErrIdx[exitErrIdx.length - 1] : -1;
  const lastConcrete = concreteIdx.length > 0 ? concreteIdx[concreteIdx.length - 1] : -1;
  const hasTrailingExit = lastExitErr >= 0 && lastConcrete >= 0 && lastExitErr > lastConcrete + 4;
  let selectedIndices = [];
  if (concreteIdx.length > 0) {
    const windows = [];
    const mergeWindow = (start, end) => {
      if (windows.length > 0 && start <= windows[windows.length - 1][1] + 1) {
        windows[windows.length - 1][1] = Math.max(windows[windows.length - 1][1], end);
      } else {
        windows.push([start, end]);
      }
    };
    for (const idx of concreteIdx.slice(-3)) {
      mergeWindow(Math.max(0, idx - 3), Math.min(cleaned.length - 1, idx + 4));
    }
    if (hasTrailingExit) {
      const tailBudget = Math.min(maxLines, Math.max(6, Math.ceil(maxLines / 2)));
      mergeWindow(Math.max(0, lastExitErr - (tailBudget - 1)), lastExitErr);
    }
    for (const [start, end] of windows) {
      for (let i = start; i <= end; i++) selectedIndices.push(i);
    }
    if (selectedIndices.length > maxLines) {
      selectedIndices = selectedIndices.slice(-maxLines);
    }
  } else if (lastExitErr >= 0) {
    const start = Math.max(0, lastExitErr - (maxLines - 1));
    for (let i = start; i <= lastExitErr; i++) selectedIndices.push(i);
  } else {
    const start = Math.max(0, cleaned.length - maxLines);
    for (let i = start; i < cleaned.length; i++) selectedIndices.push(i);
  }

  const outLines = [];
  let prevIdx = -1;
  for (const idx of selectedIndices) {
    if (prevIdx >= 0 && idx > prevIdx + 1) outLines.push('...');
    outLines.push(cleaned[idx]);
    prevIdx = idx;
  }
  const bounded = outLines.length > maxLines ? outLines.slice(-maxLines) : outLines;
  if (bounded[0] === '...') bounded.shift();
  const clipped = bounded.join('\n');
  if (clipped.length <= maxChars) return clipped;
  if (hasTrailingExit) return `... [truncated]\n${clipped.slice(-(maxChars - 16))}`;
  return `${clipped.slice(0, maxChars - 16)}\n... [truncated]`;
}

export function formatFailingCheckRunsSummary(
  checkRuns = [],
  { prNum = '', headSha = '', maxRuns = 10, maxChars = 4800, jobLogs = null } = {},
) {
  if (!Array.isArray(checkRuns) || checkRuns.length === 0) return '';
  const latest = latestCheckRunsByName(checkRuns);
  const failing = [];
  for (const [name, run] of latest.entries()) {
    if (isAutoMergeCheck(name) || isNonBlockingPreviewCheck(name)) continue;
    if (run?.status !== 'completed') continue;
    const conclusion = String(run?.conclusion ?? '').toLowerCase();
    if (!CI_FAIL_CONCLUSIONS.has(conclusion)) continue;
    failing.push({ name, conclusion, run });
  }
  if (failing.length === 0) return '';
  failing.sort((a, b) => a.name.localeCompare(b.name));
  const shaShort = String(headSha ?? '').slice(0, 12);
  const header = prNum
    ? `Failing CI check runs on PR #${prNum}${shaShort ? ` (${shaShort})` : ''}:`
    : `Failing CI check runs${shaShort ? ` (${shaShort})` : ''}:`;
  const lines = [header];
  const lookupLog = (id) => {
    if (!id || !jobLogs) return '';
    if (jobLogs instanceof Map) return String(jobLogs.get(id) ?? '');
    if (typeof jobLogs === 'object' && Object.prototype.hasOwnProperty.call(jobLogs, id)) {
      return String(jobLogs[id] ?? '');
    }
    return '';
  };
  let excerptsIncluded = 0;
  for (const item of failing.slice(0, maxRuns)) {
    const title = sanitizeCheckText(item.run?.output?.title ?? '', 120);
    const summary = sanitizeCheckText(item.run?.output?.summary ?? '', 220);
    const rawUrl = String(item.run?.details_url ?? '');
    const safeUrl = /^https:\/\/github\.com\/[^\s)]+$/.test(rawUrl) ? rawUrl : '';
    let line = `- **${sanitizeCheckText(item.name, 120)}** (\`${item.conclusion}\`)`;
    if (title) line += ` — ${title}`;
    if (safeUrl) line += ` (${safeUrl})`;
    if (summary && summary !== title) line += `: ${summary}`;
    lines.push(line);
    if (excerptsIncluded < 3 && !MERGE_GATE_CHECK_RE.test(item.name)) {
      const jobId = extractActionJobId(item.run);
      const rawLog = lookupLog(jobId);
      if (rawLog) {
        const excerpt = extractFailureLogExcerpt(rawLog, { maxLines: 14, maxChars: 950 });
        if (excerpt) {
          excerptsIncluded++;
          lines.push('  Log excerpt:');
          for (const el of excerpt.split('\n')) {
            lines.push(`  > ${el}`);
          }
        }
      }
    }
  }
  if (failing.length > maxRuns) {
    lines.push(`- ... (+${failing.length - maxRuns} more failing check runs)`);
  }
  const joined = lines.join('\n');
  return joined.length > maxChars ? `${joined.slice(0, maxChars - 16)}\n... [truncated]` : joined;
}

export function formatPrReviewExcerpt(cleanedBody, maxLines = 40, maxChars = 3500) {
  const text = String(cleanedBody ?? '').trim();
  if (!text) return '';
  const allLines = text.split('\n');
  if (allLines.length <= maxLines && text.length <= maxChars) return text;
  const m = /^###\s+Blocking Findings\b/m.exec(text);
  if (!m) return allLines.slice(0, maxLines).join('\n').slice(0, maxChars);

  const headPart = text.slice(0, m.index).trim();
  const rest = text.slice(m.index);
  const afterHeading = rest.slice(m[0].length);
  const nextSection = /\n(?:###\s+|<sub>)/m.exec(afterHeading);
  const blockingSection = (nextSection ? rest.slice(0, m[0].length + nextSection.index) : rest).trim();
  const blockingExcerpt = blockingSection.split('\n').slice(0, maxLines).join('\n').slice(0, maxChars);
  const remLines = maxLines - blockingExcerpt.split('\n').length - 1;
  const remChars = maxChars - blockingExcerpt.length - 2;
  if (headPart && remLines > 0 && remChars > 40) {
    const headClipped = headPart.split('\n').slice(0, remLines).join('\n').slice(0, remChars).trimEnd();
    if (headClipped) return `${headClipped}\n\n${blockingExcerpt}`;
  }
  return blockingExcerpt;
}

export function extractReviewFeedback(comments = [], prReviews = []) {
  let latestPrFeedback = null;
  let latestPrVerdictState = null;
  if (Array.isArray(prReviews) && prReviews.length > 0) {
    let latestVerdict = null;
    for (const r of prReviews) {
      const login = String(r?.user?.login ?? '');
      if (login !== REVIEW_BOT_LOGIN && !isTrustedHumanActor(r?.user, r?.author_association)) continue;
      const state = String(r?.state ?? '').toUpperCase();
      if (state !== 'APPROVED' && state !== 'CHANGES_REQUESTED') continue;
      if (!latestVerdict || Number(r?.id ?? 0) >= Number(latestVerdict.id ?? 0)) {
        latestVerdict = r;
      }
    }
    if (latestVerdict) {
      latestPrVerdictState = String(latestVerdict.state ?? '').toUpperCase();
      if (latestPrVerdictState === 'CHANGES_REQUESTED') {
        const rawBody = typeof latestVerdict.body === 'string' ? latestVerdict.body.trim() : '';
        const cleanedBody = rawBody.replace(/^<!--\s*harness-v2:llm-review:[^>]*-->\s*/, '').trim();
        if (cleanedBody) {
          latestPrFeedback = {
            author: latestVerdict?.user?.login ?? 'pr-reviewer',
            createdAt: latestVerdict.submitted_at ?? '',
            excerpt: formatPrReviewExcerpt(cleanedBody),
          };
        }
      }
    }
  }
  const out = [];
  if (Array.isArray(comments)) {
    for (const c of comments) {
      const body = typeof c?.body === 'string' ? c.body.trim() : '';
      if (!body) continue;
      const login = String(c?.user?.login ?? '');
      const isLlmChangesRequested = login === REVIEW_BOT_LOGIN && body.startsWith(LLM_REVIEW_CHANGES_REQUESTED_MARKER);
      if (isLlmChangesRequested && (latestPrFeedback || latestPrVerdictState === 'APPROVED')) continue;
      if (!isLlmChangesRequested && !isTrustedHumanActor(c?.user, c?.author_association)) continue;
      if (
        !isLlmChangesRequested &&
        (
          body.startsWith('<!-- project-bridge:') ||
          body.startsWith('<!-- harness-v2:')
        )
      ) {
        continue;
      }
      const cleanedBody = isLlmChangesRequested
        ? body.slice(LLM_REVIEW_CHANGES_REQUESTED_MARKER.length).trim()
        : body;
      if (!cleanedBody) continue;
      out.push({
        author: c?.user?.login ?? 'reviewer',
        createdAt: c.created_at ?? '',
        excerpt: cleanedBody.split('\n').slice(0, 20).join('\n').slice(0, 1500),
      });
    }
  }
  if (latestPrFeedback) out.push(latestPrFeedback);
  return out.slice(-5);
}

export function shouldGenerateHandoff({ attempts = 0, comments = [], prReviews = [] } = {}) {
  if (Number(attempts) > 0) return true;
  const history = analyzeAttemptHistory(comments);
  if (history.failedAttempts > 0 || history.infraFailures > 0 || history.conflictRetries > 0 || history.conflictFailures > 0 || history.ciFailureRetries > 0 || history.unblockedRetries > 0) return true;
  return extractReviewFeedback(comments, prReviews).length > 0;
}

const JUDGE_BENIGN_WINDOW_BODY =
  String.raw`handle 0x[0-9a-f]+\s+lid \d+\s+class "|` +
  String.raw`surface of top-level window lid \d+:|` +
  String.raw`first non-background pixel on a drawing surface\b|` +
  String.raw`window table:\s+\d+ entries\b`;
const JUDGE_BENIGN_BOOT_TELEMETRY_BODY =
  String.raw`filedlg:\s+THE\s+(?:SELECTION|SAVE TARGET)\s+WAS\s+(?:GIVEN BY THE HARNESS|MADE BY THE PERSON)\b|` +
  String.raw`fle:\s+act1-net\b.*(?:->\s*(?:handle\s+0x[0-9a-f]+|HTTP\s+2\d\d\b)|\tInternetOpenUrlW\t[^\n]*\theaders=(?:given|NULL)\tflags=(?:0x[0-9a-f]+|0)\b)|` +
  String.raw`first drawing call discarded because its window is not visible \(decision 0126, S-draw-hidden\):|` +
  String.raw`input:\s+WM_DISPLAYCHANGE\s+\d+x\d+\s+dpi\s+\d+\s+to\s+\d+\s+top-level windows\b|` +
  String.raw`fle:\s+display-change:\s+thread\s+\d+\s+holds\s+0\s+libc mutex\(es\);|` +
  String.raw`fle:\s+webview2 area:\s+\d+\s+pixels given the desk colour (?:when the surface of lid \d+ was made|after a write to lid \d+) \(Issue #1483\)`;
const JUDGE_NOISE_WINDOW_RE = new RegExp(
  String.raw`^\s*(?:\[err\]\s+)?(?:${JUDGE_BENIGN_WINDOW_BODY})|^\s*\[err\]\s+(?:${JUDGE_BENIGN_BOOT_TELEMETRY_BODY})|^(?:sigengine:\s+)?runtime message:\s+first non-background pixel\b|^sigengine:\s+the host object is at\b`,
  'i',
);
const JUDGE_NOISE_ASSET_LIST_RE = /\brequested=(?:true|false)\b.*\brequested=(?:true|false)\b/i;
const JUDGE_TRUNC_MARKER_RE = /^\.\.\.\s*\(earlier output truncated\)$/i;
const JUDGE_TIER1_FAIL_RE =
  /(?:^engine stop:|^(?:sigengine:\s*)?(?:== stop:(?!\s*returned from entry\b)|runtime message:(?!\s*first non-background pixel\b)|abort kind:|guest stack at rsp\b)|^run:\s+.*(?:processed false|instantiated false|scene error|engine stop|error\b)|^judge:\s+|^Diff in .+:\d+:|^error(?:\[E\d+\])?:\s+(?!null\b|none\b|false\b|0\b)|^##\[error\]|^[×✖]\s+\S|(?<!\b0\s)(?<![-_])\b(?:FAIL|FAILED)\b(?![-_])|\b(?:ok false|not ok \d+|AssertionError|FATAL:|panicked at|timed out|did not reach engine-idle|error\[E\d+\]|error TS\d+|SyntaxError:|TypeError:|ReferenceError:|RangeError:|UnhandledPromiseRejection|ECONNREFUSED|ENOENT:|Format issues found|Found [1-9]\d* warnings? and \d+ errors?|Found \d+ warnings? and [1-9]\d* errors?|Found [1-9]\d* errors?))/i;
const JUDGE_DIAG_FAIL_RE = new RegExp(
  String.raw`(?:^\[err\]\s+(?!missing-path:|missing-proc:|enum-dir:|webview2:|env:|${JUDGE_BENIGN_WINDOW_BODY}|${JUDGE_BENIGN_BOOT_TELEMETRY_BODY})|${JUDGE_TIER1_FAIL_RE.source})`,
  'i',
);
const JUDGE_ENGINE_STOP_RE = /^engine stop:/i;
const JUDGE_ENGINE_STOP_PLUGIN_RE = /\bplugin\s+("(?:[^"\\]|\\.)*")/;
const JUDGE_ENGINE_STOP_EXIT_RE = /\bexit\s+(null|\{[^}]*\})/;
const JUDGE_ENGINE_STOP_STOP_RE = /\bstop\s+("(?:[^"\\]|\\.)*")/;
const JUDGE_ENGINE_STOP_RET_RE = /\breturnAddress\s+("(?:[^"\\]|\\.)*")/;
const JUDGE_REGS_KEY_RE = /^\[err\]\s+fle:\s*regs\b/i;
const JUDGE_ACT1_NET_RE = /^\[err\]\s+fle:\s+act1-net\b/i;

function act1NetDedupeKey(trimmed) {
  if (!JUDGE_ACT1_NET_RE.test(trimmed)) return null;
  return trimmed
    .replace(/\s+#\d+\s+/, '\t')
    .replace(/\?<\d+>/g, '?<len>')
    .replace(/\(\d+ bytes\)/g, '(<bytes>)')
    .replace(/\b0x[0-9a-f]+\b/gi, '0xHEX');
}

function engineStopDedupeKey(trimmed) {
  if (!JUDGE_ENGINE_STOP_RE.test(trimmed)) return null;
  const plugin = JUDGE_ENGINE_STOP_PLUGIN_RE.exec(trimmed)?.[1] ?? '';
  const exit = JUDGE_ENGINE_STOP_EXIT_RE.exec(trimmed)?.[1] ?? '';
  const stop = JUDGE_ENGINE_STOP_STOP_RE.exec(trimmed)?.[1] ?? '';
  const ret = JUDGE_ENGINE_STOP_RET_RE.exec(trimmed)?.[1] ?? '';
  if (!plugin && !exit && !stop && !ret) return null;
  return `engine stop:${plugin}|${exit}|${stop}|${ret}`;
}
const DIFF_REVIEW_PASS_RE = /##\s*Harness V2 Independent Diff Review:\s*PASS\b/i;
const DIFF_REVIEW_NON_PASS_RE = /\b(?:BLOCKED|FAIL|VIOLATION)\b/i;

function sanitizeDiagLine(raw = '', maxLineLen = 300) {
  let s = String(raw ?? '')
    .replace(/^\uFEFF/, '')
    .replace(/\r/g, '')
    .replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, '')
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, '')
    .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, '')
    .replace(/`{3,}/g, "'''")
    .replace(/<!--/g, '< !--')
    .replace(/--!?>/g, '-- >')
    .replace(/<\/(\s*details)/gi, '< /$1')
    .replace(/(?:gh[pousr]_|github_pat_)[A-Za-z0-9_]{10,}/g, '[REDACTED_TOKEN]')
    .replace(/\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g, '[REDACTED_TOKEN]')
    .replace(/Bearer\s+[A-Za-z0-9._-]{16,}/gi, 'Bearer [REDACTED_TOKEN]')
    .replace(/eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/g, '[REDACTED_TOKEN]')
    .replace(/https?:\/\/[0-9a-f]{32}\.[A-Za-z0-9.-]+/gi, '[REDACTED_URL]')
    .trimEnd();
  if (maxLineLen > 0 && s.length > maxLineLen) {
    s = `${s.slice(0, maxLineLen - 3)}...`;
  }
  return s;
}

export function extractJudgeDiagnostics(rawText = '', { maxLines = 35, maxChars = 3200 } = {}) {
  const text = String(rawText ?? '');
  if (!text.trim()) return '';
  const filtered = [];
  let anyLineClipped = false;
  for (const rawLine of text.split(/\r?\n/)) {
    const cleanFull = sanitizeDiagLine(rawLine, 0);
    if (!cleanFull.trim()) continue;
    if (JUDGE_TRUNC_MARKER_RE.test(cleanFull.trim())) continue;
    if (JUDGE_NOISE_WINDOW_RE.test(cleanFull)) continue;
    if (JUDGE_NOISE_ASSET_LIST_RE.test(cleanFull)) continue;
    let line = cleanFull;
    if (line.length > 300) {
      line = `${Array.from(line).slice(0, 297).join('')}...`;
      anyLineClipped = true;
    }
    filtered.push(line);
  }
  if (filtered.length === 0) return '';

  const lineCap = Math.max(1, Number(maxLines) || 35);
  const charCap = Math.max(120, Number(maxChars) || 3200);

  let selectedEntries = [];
  if (filtered.length <= lineCap) {
    selectedEntries = filtered.map((line, idx) => ({
      idx,
      line,
      tier: JUDGE_TIER1_FAIL_RE.test(line.trimStart()) ? 1 : 2,
    }));
  } else {
    const tailCount = Math.min(filtered.length, Math.max(4, Math.floor(lineCap / 6)));
    const tailStart = filtered.length - tailCount;
    const lastFailByKey = new Map();
    for (let i = 0; i < tailStart; i++) {
      const l = filtered[i];
      const trimmed = l.trimStart();
      if (JUDGE_DIAG_FAIL_RE.test(trimmed)) {
        const stopKey = engineStopDedupeKey(trimmed);
        const key = stopKey
          ?? act1NetDedupeKey(trimmed)
          ?? (JUDGE_REGS_KEY_RE.test(trimmed)
            ? '[err] fle: regs'
            : l);
        lastFailByKey.set(key, i);
      }
    }
    const tier1Indices = [];
    const tier2Indices = [];
    for (const idx of lastFailByKey.values()) {
      if (JUDGE_TIER1_FAIL_RE.test(filtered[idx].trimStart())) tier1Indices.push(idx);
      else tier2Indices.push(idx);
    }
    tier1Indices.sort((a, b) => a - b);
    tier2Indices.sort((a, b) => a - b);
    const maxFailBeforeTail = Math.max(0, lineCap - tailCount);
    const keptTier1 = tier1Indices.length > maxFailBeforeTail
      ? tier1Indices.slice(-maxFailBeforeTail)
      : tier1Indices;
    const rem = Math.max(0, maxFailBeforeTail - keptTier1.length);
    const keptTier2 = rem === 0
      ? []
      : tier2Indices.length > rem
        ? tier2Indices.slice(-rem)
        : tier2Indices;
    const keptFailEntries = [
      ...keptTier1.map((idx) => ({ idx, line: filtered[idx], tier: 1 })),
      ...keptTier2.map((idx) => ({ idx, line: filtered[idx], tier: 2 })),
    ].sort((a, b) => a.idx - b.idx);
    selectedEntries = [
      ...keptFailEntries,
      ...Array.from({ length: filtered.length - tailStart }, (_, off) => {
        const idx = tailStart + off;
        return { idx, line: filtered[idx], tier: 0 };
      }),
    ];
  }

  let truncated = anyLineClipped || selectedEntries.length < filtered.length;
  const prefix = '... (earlier output truncated)\n';
  const joined = selectedEntries.map((e) => e.line).join('\n');
  if (joined.length + (truncated ? prefix.length : 0) <= charCap) {
    return truncated ? `${prefix}${joined}` : joined;
  }
  const budget = Math.max(80, charCap - prefix.length);
  const keptEntries = [];
  let used = 0;
  // Reserve char budget in strict priority order: tail (tier 0) -> structural crash/result lines (tier 1) -> supporting [err] lines (tier 2), newest first within each tier, then restore chronological order.
  for (const tier of [0, 1, 2]) {
    for (let i = selectedEntries.length - 1; i >= 0; i--) {
      const entry = selectedEntries[i];
      if (entry.tier !== tier) continue;
      const add = keptEntries.length === 0 ? entry.line.length : entry.line.length + 1;
      if (used + add > budget) {
        truncated = true;
        continue;
      }
      keptEntries.push(entry);
      used += add;
    }
  }
  if (keptEntries.length === 0 && selectedEntries.length > 0) {
    const last = selectedEntries[selectedEntries.length - 1];
    keptEntries.push({ idx: last.idx, line: Array.from(last.line).slice(-budget).join(''), tier: last.tier });
    truncated = true;
  }
  keptEntries.sort((a, b) => a.idx - b.idx);
  return `${prefix}${keptEntries.map((e) => e.line).join('\n')}`;
}

function stripCodeFence(text = '') {
  const lines = String(text ?? '').replace(/\r/g, '').trim().split('\n');
  if (lines.length >= 2 && /^```/.test(lines[0].trim()) && /^```\s*$/.test(lines[lines.length - 1].trim())) {
    return lines.slice(1, -1).join('\n');
  }
  return lines.join('\n');
}

export function formatAttemptFailureExcerpt(body = '', { maxLines = 28, maxChars = 2400 } = {}) {
  const raw = String(body ?? '').replace(/\r/g, '').trim();
  if (!raw) return '';
  const lineCap = Math.max(4, Number(maxLines) || 28);
  const charCap = Math.max(200, Number(maxChars) || 2400);

  const lines = raw.split('\n');
  const sections = new Map();
  const headerLines = [];
  let curSection = null;
  let curBuf = [];
  for (const line of lines) {
    const secMatch = /^###\s+(judge\.txt|diff-review\.md)\s*$/i.exec(line.trim());
    if (secMatch) {
      if (curSection) sections.set(curSection, curBuf.join('\n'));
      curSection = secMatch[1].toLowerCase();
      curBuf = [];
    } else if (curSection) {
      curBuf.push(line);
    } else {
      headerLines.push(line);
    }
  }
  if (curSection) sections.set(curSection, curBuf.join('\n'));

  if (sections.size === 0) {
    const nonEmpty = lines.map((l) => l.trimEnd()).filter((l) => l.trim());
    if (nonEmpty.length === 0) return '';
    const first = nonEmpty[0].slice(0, Math.min(500, charCap));
    if (nonEmpty.length === 1) return first;
    const restDiag = extractJudgeDiagnostics(nonEmpty.slice(1).join('\n'), {
      maxLines: Math.max(1, lineCap - 1),
      maxChars: Math.max(120, charCap - first.length - 2),
    });
    const combined = restDiag ? `${first}\n${restDiag}` : first;
    return combined.length <= charCap ? combined : combined.slice(0, charCap);
  }

  const header = headerLines
    .map((l) => l.trimEnd())
    .filter((l) => l.trim())
    .slice(0, 3)
    .join('\n')
    .slice(0, 500);

  let diffBlock = '';
  const rawDiff = sections.get('diff-review.md');
  if (rawDiff) {
    const innerDiff = stripCodeFence(rawDiff).trim();
    const isRedundantPass = DIFF_REVIEW_PASS_RE.test(innerDiff) && !DIFF_REVIEW_NON_PASS_RE.test(innerDiff);
    if (innerDiff && !isRedundantPass) {
      const diffDiag = extractJudgeDiagnostics(innerDiff, {
        maxLines: Math.min(12, Math.max(4, Math.floor(lineCap / 3))),
        maxChars: Math.min(900, Math.floor(charCap * 0.4)),
      });
      if (diffDiag) {
        diffBlock = `### diff-review.md\n\`\`\`text\n${diffDiag}\n\`\`\``;
      }
    }
  }

  let judgeBlock = '';
  const rawJudge = sections.get('judge.txt');
  if (rawJudge) {
    const innerJudge = stripCodeFence(rawJudge);
    const usedLines = (header ? header.split('\n').length : 0) + (diffBlock ? diffBlock.split('\n').length + 1 : 0) + 4;
    const usedChars = header.length + (diffBlock ? diffBlock.length + 2 : 0) + 28;
    const judgeMaxLines = Math.max(6, lineCap - usedLines);
    const judgeMaxChars = Math.max(200, charCap - usedChars);
    const judgeDiag = extractJudgeDiagnostics(innerJudge, {
      maxLines: judgeMaxLines,
      maxChars: judgeMaxChars,
    });
    if (judgeDiag) {
      judgeBlock = `### judge.txt\n\`\`\`text\n${judgeDiag}\n\`\`\``;
    }
  }

  return [header, judgeBlock, diffBlock].filter(Boolean).join('\n\n');
}

export function extractFailedSummaries(comments = []) {
  if (!Array.isArray(comments)) return [];
  const out = [];
  for (const c of comments) {
    const body = typeof c?.body === 'string' ? c.body : '';
    const login = String(c?.user?.login ?? '');
    if (login === WORKER_BOT_LOGIN && ATTEMPT_FAILED_RE.test(body)) {
      out.push({
        createdAt: c.created_at ?? '',
        excerpt: formatAttemptFailureExcerpt(body),
      });
    }
  }
  return out.slice(-3);
}

const NON_GOALS_HEADING_RE =
  /^(?:\d+[.)]\s*)?(?:non[- ]?goals?|out[- ]?of[- ]?scope|not[- ]?in[- ]?scope|invariants?|対象外|非対象|非目標|スコープ外|やらないこと|不変条件|制約)(?:$|\s*(?:[/&・、,+|(:（—–-]|\band\b|と|および|及び))/i;

export function stripNonGoalsSections(body = '') {
  const lines = String(body ?? '').split(/\r?\n/);
  const kept = [];
  let fenceChar = '';
  let fenceLen = 0;
  let skipLevel = 0;

  for (const line of lines) {
    const trimmed = line.trimStart();
    if (fenceChar) {
      const closeRe = fenceChar === '`' ? /^`+\s*$/ : /^~+\s*$/;
      if (trimmed.startsWith(fenceChar) && closeRe.test(trimmed) && trimmed.trimEnd().length >= fenceLen) {
        fenceChar = '';
        fenceLen = 0;
      }
      if (!skipLevel) kept.push(line);
      continue;
    }
    const openFence = /^(`{3,}|~{3,})/.exec(trimmed);
    if (openFence) {
      fenceChar = openFence[1][0];
      fenceLen = openFence[1].length;
      if (!skipLevel) kept.push(line);
      continue;
    }
    const heading = /^(#{1,6})\s+(\S.*)$/.exec(trimmed);
    if (heading) {
      const level = heading[1].length;
      let title = heading[2].trimEnd();
      let hashEnd = title.length;
      while (hashEnd > 0 && title[hashEnd - 1] === '#') hashEnd--;
      if (hashEnd === 0 || title[hashEnd - 1] === ' ' || title[hashEnd - 1] === '\t') {
        title = title.slice(0, hashEnd).trimEnd();
      }
      if (skipLevel && level <= skipLevel) {
        skipLevel = 0;
      }
      if (!skipLevel && NON_GOALS_HEADING_RE.test(title)) {
        skipLevel = level;
        continue;
      }
    }
    if (!skipLevel) kept.push(line);
  }
  return kept.join('\n');
}

export const EXTERNAL_EXTRA_GROUPS = ['small', 'massive-xl', 'kilohearts', 'bundles', 'softube'];
const EXTERNAL_EXTRA_GROUP_MATCHERS = [
  ['small', /\b(?:fresh\s*air|gclip|maim|valhalla\s*(?:room|freq\s*echo|space\s*modulator|supermassive)|sylenth1?|sublab\s*xl)\b|external-extra\/small/i],
  ['massive-xl', /\bmassive\s*xl\b|external-extra\/massive-xl/i],
  ['kilohearts', /\bkilohearts\b|\bheartcore\b|\bkhs(?:[\s_-]|$)|\b(?:carve\s*eq|disperser|faturator|multipass|phase\s*plant|slice\s*eq|snap\s*heap)\b|external-extra\/kilohearts/i],
  ['bundles', /\b(?:fab\s*filter|pro-(?:q\s*\d+|l\s*2|c\s*2|mb|r\s*2|ds)|kickstart\s*2|u-?he[\s_-]*(?:(?:all\s*)?effects|satin|presswerk|twangstrom|colour\s*copy|filterscape|uhbik|protoverb|bundle|installer|plugin|vst[23]?|プラグイン|バンドル|外部|統合)|presswerk|twangstrom|colour\s*copy|filterscape|uhbik|protoverb|aom\s+(?:total\s+bundle|invisible\s+limiter|tranquilizr|stereo\s+imager|cyclic\s+panner|sakura\s+dither|wave\s+shredder|nu\s+compressor|koko\s+filter))\b|(?<![a-z0-9])a\.o\.m\.?(?![a-z0-9])|external-extra\/bundles/i],
  ['softube', /\b(?:softube|amp\s*room(?:\s*cab\s*loader)?|amproomcabloader|flow\s*mixing\s*suite|loadir|saturation\s*knob|volume\s*pan\s*utility)\b|external-extra\/softube/i],
];

export function detectExternalGroups(issue = {}) {
  const text = `${issue.title ?? ''}\n${stripNonGoalsSections(issue.body ?? '')}`;
  const groups = [];
  for (const [group, re] of EXTERNAL_EXTRA_GROUP_MATCHERS) {
    if (re.test(text)) groups.push(group);
  }
  return groups;
}

export function detectLayer(issue = {}) {
  const labels = new Set((issue.labels ?? []).map((l) => (typeof l === 'string' ? l : l.name)).filter(Boolean));
  const text = `${issue.title ?? ''}\n${stripNonGoalsSections(issue.body ?? '')}`;
  const touchesLift = labels.has('lift') || labels.has('runtime') || labels.has('plugin-builtin')
    || labels.has('plugin-external') || labels.has('audio')
    || /\blift\/|ss_[a-z0-9_]+\.c|ss-build|ss-wasmgen|ss-interp|ss-rt-rust|ci\/external-extra\.tsv|inputs\/external-plugins\.tsv/.test(text);
  const touchesApp = labels.has('ui') || labels.has('app') || /\bapp\/(src|index\.html|worker)/.test(text);
  if (touchesLift) return 'engine';
  if (touchesApp) return 'app';
  return 'harness';
}

export function routeTask({ issue = {}, comments = [], models = {} } = {}) {
  const history = analyzeAttemptHistory(comments);
  const layer = detectLayer(issue);
  const externalGroups = detectExternalGroups(issue);
  const primary = typeof models.primary === 'string' ? models.primary : '';
  const slow = typeof models.slow === 'string' ? models.slow : '';

  const stats = {
    layer,
    externalGroups,
    failedAttempts: history.failedAttempts,
    primaryBuildFailures: history.primaryBuildFailures,
    primaryReviewFailures: history.primaryReviewFailures,
    primaryTotalFailures: history.primaryTotalFailures,
    slowFailures: history.slowFailures,
    slowSubstantiveAttempts: history.slowSubstantiveAttempts,
    postSlowPrimaryFailures: history.postSlowPrimaryFailures,
    infraFailures: history.infraFailures,
    conflictRetries: history.conflictRetries,
    conflictFailures: history.conflictFailures,
    ciFailureRetries: history.ciFailureRetries,
    unblockedRetries: history.unblockedRetries,
    decomposeRequestCount: history.decomposeRequestCount,
    totalDecomposeRequests: history.totalDecomposeRequests,
    sameUnresolvedFailure: history.sameUnresolvedFailure,
    pmDecomposedCount: history.pmDecomposedCount,
    pmDecomposedSinceUnblock: history.pmDecomposedSinceUnblock,
    substantiveFailuresSinceDecomposeRequest: history.substantiveFailuresSinceDecomposeRequest,
    requestDecompose: history.requestDecompose,
  };

  if (history.activeMergeConflict) {
    if (!isValidModelRef(primary)) {
      throw new Error(`invalid OPENCODE_MODEL reference: ${JSON.stringify(models.primary)}`);
    }
    return {
      action: 'run',
      tier: 'primary',
      model: primary,
      ...stats,
      budgetNote: 'OPENCODE_MODEL merge-conflict resolution (rebase/resolve conflicts cleanly without escalating)',
      reason: `merge-conflict retry #${history.conflictRetries} on OPENCODE_MODEL (excluded from OPENCODE_MODEL_SLOW escalation)`,
    };
  }

  if (history.confirmedPrimaryUnable && history.slowSubstantiveAttempts === 0) {
    if (!isValidModelRef(primary)) {
      throw new Error(`invalid OPENCODE_MODEL reference: ${JSON.stringify(models.primary)}`);
    }
    if (!isValidModelRef(slow)) {
      throw new Error(`invalid OPENCODE_MODEL_SLOW reference: ${JSON.stringify(models.slow)}`);
    }
    return {
      action: 'run',
      tier: 'slow',
      model: slow,
      ...stats,
      budgetNote: 'LAST-RESORT OPENCODE_MODEL_SLOW single-shot (read .handoff.md first, resolve exact root cause in minimal turns)',
      reason: `confirmed OPENCODE_MODEL unable to continue (${history.primaryBuildFailures} build, ${history.primaryReviewFailures} review, ${history.primaryTotalFailures} total failures); single-shot escalation to OPENCODE_MODEL_SLOW`,
    };
  }

  if (!isValidModelRef(primary)) {
    throw new Error(`invalid OPENCODE_MODEL reference: ${JSON.stringify(models.primary)}`);
  }

  if (history.slowSubstantiveAttempts >= 1 && !history.slowUsedBeforeUnblock) {
    return {
      action: 'run',
      tier: 'primary',
      model: primary,
      ...stats,
      budgetNote: 'OPENCODE_MODEL post-slow continuation (single-shot OPENCODE_MODEL_SLOW already used)',
      reason: `post-slow OPENCODE_MODEL continuation #${history.postSlowPrimaryFailures + 1}${history.requestDecompose ? ' (requesting PM prerequisite check)' : ''}`,
    };
  }

  const attemptNum = history.failedAttempts + 1;
  return {
    action: 'run',
    tier: 'primary',
    model: primary,
    ...stats,
    budgetNote: 'OPENCODE_MODEL primary budget (scoped diff, verify empirically on current HEAD)',
    reason: attemptNum === 1
      ? `OPENCODE_MODEL primary tier (${layer} attempt 1)`
      : `OPENCODE_MODEL primary retry (attempt ${attemptNum} with .handoff.md; ${history.primaryBuildFailures} build, ${history.primaryReviewFailures} review failures)${history.requestDecompose ? ' (requesting PM prerequisite check)' : ''}`,
  };
}

export function buildHandoffMarkdown({ issueNumber, attempt, tier, priorSummary = '', diffStat = '', failReason = '', allowUnchangedPrDiff = false }) {
  const lines = [
    `# Structured Handoff — Issue #${issueNumber} (Attempt ${attempt}, tier: ${tier})`,
    '',
    'Read this BEFORE editing any files. Do NOT repeat previously failed hypotheses.',
    'Budget rule: If running on last-resort `OPENCODE_MODEL_SLOW` (`slow` tier), resolve the exact root cause in minimal turns and commit cleanly (single-shot cap).',
    '',
    '## Failure Summary from Previous Attempt',
    failReason ? failReason.trim().slice(0, 5500) : '(none recorded)',
    '',
    '## Prior Diff Stat on Branch',
    '```',
    diffStat ? diffStat.trim().slice(0, 2000) : '(no prior commits on PR branch)',
    '```',
    '',
    '## Prior Attempt Notes / Comments',
    priorSummary ? priorSummary.trim().slice(0, 8000) : '(first retry)',
    '',
    '## Mandatory Rules for This Attempt',
    '1. Address the root cause directly; do NOT weaken tests, add `expectFail`/`expectStop`, or move goalposts.',
    '2. Keep changes strictly inside Issue scope and Non-Goals/Invariants (do NOT remove OPFS File->Open or unrelated UX).',
    '3. Commit clean incremental work to the PR branch; do NOT push directly to `main`.',
    '4. If blocked on a deeper architectural defect outside Issue scope, document exact verified file paths and failure evidence so PM prerequisite decomposition can split out the blocker cleanly.',
    ...(allowUnchangedPrDiff
      ? ['5. CI-rerun note: fix and commit any real bug, or if local verification confirms the CI failure was purely transient jitter on an already-approved PR diff, leave a clean working tree and exit `0` so the harness runs full `judge` and pushes a fresh CI run without dummy edits.']
      : []),
    '',
  ];
  return lines.join('\n');
}

function readJsonArg(filePath, fallback) {
  if (!filePath || filePath === '-') return fallback;
  return JSON.parse(readFileSync(filePath, 'utf8'));
}

function main(argv) {
  const [cmd, ...rest] = argv;
  if (cmd === 'route') {
    const issueFile = rest[0];
    const commentsFile = rest[1];
    const issue = issueFile ? readJsonArg(issueFile, {}) : JSON.parse(readFileSync(0, 'utf8'));
    const comments = commentsFile ? readJsonArg(commentsFile, []) : [];
    const decision = routeTask({
      issue,
      comments,
      models: {
        primary: process.env.OPENCODE_MODEL || '',
        slow: process.env.OPENCODE_MODEL_SLOW || '',
      },
    });
    process.stdout.write(`${JSON.stringify(decision)}\n`);
    return 0;
  }
  if (cmd === 'write-worker-config') {
    const [tier, outPath] = rest;
    if (!tier || !outPath) {
      process.stderr.write('usage: model-router.mjs write-worker-config TIER OUT_PATH\n');
      return 2;
    }
    const cfg = buildWorkerOpenCodeConfig(tier, {
      primary: process.env.OPENCODE_MODEL || '',
      slow: process.env.OPENCODE_MODEL_SLOW || '',
    });
    mkdirSync(dirname(outPath), { recursive: true });
    writeFileSync(outPath, `${JSON.stringify(cfg)}\n`, 'utf8');
    return 0;
  }
  if (cmd === 'handoff') {
    const [issueNumber = '0', attempt = '2', tier = 'primary', commentsFile = '', prReviewsFile = ''] = rest;
    const comments = commentsFile ? readJsonArg(commentsFile, []) : [];
    const prReviews = prReviewsFile ? readJsonArg(prReviewsFile, []) : [];
    const failedText = extractFailedSummaries(comments).map((s) => `### Failed Attempt (${s.createdAt})\n${s.excerpt}`).join('\n\n');
    const feedbackText = extractReviewFeedback(comments, prReviews).reverse().map((f) => `### Reviewer Feedback (@${f.author}, ${f.createdAt})\n${f.excerpt}`).join('\n\n');
    const summaries = [feedbackText, failedText].filter(Boolean).join('\n\n');
    const md = buildHandoffMarkdown({
      issueNumber,
      attempt,
      tier,
      priorSummary: summaries,
      diffStat: process.env.PRIOR_DIFF_STAT || '',
      failReason: process.env.PRIOR_FAIL_REASON || '',
      allowUnchangedPrDiff: process.env.ALLOW_UNCHANGED_PR_DIFF === 'true',
    });
    process.stdout.write(md);
    return 0;
  }
  if (cmd === 'should-handoff') {
    const [commentsFile = '', prReviewsFile = ''] = rest;
    const comments = commentsFile ? readJsonArg(commentsFile, []) : [];
    const prReviews = prReviewsFile ? readJsonArg(prReviewsFile, []) : [];
    process.stdout.write(`${shouldGenerateHandoff({ comments, prReviews })}\n`);
    return 0;
  }
  if (cmd === 'check-clean-merge') {
    const [commentsFile = '', prReviewsFile = '', checkRunsFile = ''] = rest;
    const comments = commentsFile ? readJsonArg(commentsFile, []) : [];
    const prReviews = prReviewsFile ? readJsonArg(prReviewsFile, []) : [];
    const checkRuns = checkRunsFile ? readJsonArg(checkRunsFile, []) : [];
    process.stdout.write(`${isCleanMergeEligible(comments, prReviews, checkRuns)}\n`);
    return 0;
  }
  if (cmd === 'check-up-to-date-merge-recovery') {
    const [commentsFile = '', prReviewsFile = '', checkRunsFile = '', headSha = ''] = rest;
    const comments = commentsFile ? readJsonArg(commentsFile, []) : [];
    const prReviews = prReviewsFile ? readJsonArg(prReviewsFile, []) : [];
    const checkRuns = checkRunsFile ? readJsonArg(checkRunsFile, []) : [];
    process.stdout.write(`${isUpToDateMergeConflictRecovery(comments, prReviews, checkRuns, headSha)}\n`);
    return 0;
  }
  if (cmd === 'check-ci-rerun-eligible') {
    const [commentsFile = '', prReviewsFile = '', checkRunsFile = ''] = rest;
    const comments = commentsFile ? readJsonArg(commentsFile, []) : [];
    const prReviews = prReviewsFile ? readJsonArg(prReviewsFile, []) : [];
    const checkRuns = checkRunsFile ? readJsonArg(checkRunsFile, []) : [];
    process.stdout.write(`${isCiRerunEligible(comments, prReviews, checkRuns)}\n`);
    return 0;
  }
  if (cmd === 'select-failing-jobs') {
    const [checkRunsFile = '', maxJobsRaw = '3'] = rest;
    const checkRuns = checkRunsFile ? readJsonArg(checkRunsFile, []) : [];
    const maxJobs = Math.max(1, Math.min(10, Number(maxJobsRaw) || 3));
    const jobs = selectFailingActionJobIds(checkRuns, maxJobs);
    if (jobs.length > 0) process.stdout.write(`${jobs.map((j) => j.id).join('\n')}\n`);
    return 0;
  }
  if (cmd === 'format-check-runs') {
    const [checkRunsFile = '', prNum = '', headSha = '', jobLogsDir = ''] = rest;
    const checkRuns = checkRunsFile ? readJsonArg(checkRunsFile, []) : [];
    const jobLogs = new Map();
    if (jobLogsDir && existsSync(jobLogsDir)) {
      for (const job of selectFailingActionJobIds(checkRuns, 3)) {
        if (!/^\d+$/.test(job.id)) continue;
        const p = join(jobLogsDir, `${job.id}.log`);
        if (existsSync(p)) {
          try {
            jobLogs.set(job.id, readFileSync(p, 'utf8'));
          } catch {
            // Best-effort log excerpt; keep summary even if a log file cannot be read.
          }
        }
      }
    }
    const summary = formatFailingCheckRunsSummary(checkRuns, {
      prNum,
      headSha,
      jobLogs: jobLogs.size > 0 ? jobLogs : null,
    });
    if (summary) process.stdout.write(`${summary}\n`);
    return 0;
  }
  if (cmd === 'extract-judge-diag') {
    const [filePath = '', maxLinesRaw = '35', maxCharsRaw = '3200'] = rest;
    if (!filePath || !existsSync(filePath)) {
      return 0;
    }
    const st = lstatSync(filePath);
    if (!st.isFile()) {
      return 0;
    }
    const maxBytes = 524288;
    let raw = '';
    if (st.size > maxBytes) {
      const fd = openSync(filePath, 'r');
      try {
        const buf = Buffer.alloc(maxBytes);
        const bytesRead = readSync(fd, buf, 0, maxBytes, st.size - maxBytes);
        raw = buf.subarray(0, bytesRead).toString('utf8');
        const firstNl = raw.indexOf('\n');
        if (firstNl >= 0) raw = raw.slice(firstNl + 1);
      } finally {
        closeSync(fd);
      }
    } else {
      raw = readFileSync(filePath, 'utf8');
    }
    const diag = extractJudgeDiagnostics(raw, {
      maxLines: Math.max(1, Number(maxLinesRaw) || 35),
      maxChars: Math.max(120, Number(maxCharsRaw) || 3200),
    });
    if (diag) process.stdout.write(`${diag}\n`);
    return 0;
  }
  process.stderr.write('usage: model-router.mjs route [ISSUE_JSON] [COMMENTS_JSON] | write-worker-config TIER OUT_PATH | handoff ISSUE ATTEMPT TIER [COMMENTS_JSON] [PR_REVIEWS_JSON] | should-handoff [COMMENTS_JSON] [PR_REVIEWS_JSON] | check-clean-merge [COMMENTS_JSON] [PR_REVIEWS_JSON] [CHECK_RUNS_JSON] | check-up-to-date-merge-recovery [COMMENTS_JSON] [PR_REVIEWS_JSON] [CHECK_RUNS_JSON] [HEAD_SHA] | check-ci-rerun-eligible [COMMENTS_JSON] [PR_REVIEWS_JSON] [CHECK_RUNS_JSON] | select-failing-jobs [CHECK_RUNS_JSON] [MAX_JOBS] | format-check-runs [CHECK_RUNS_JSON] [PR_NUM] [HEAD_SHA] [JOB_LOGS_DIR] | extract-judge-diag FILE [MAX_LINES] [MAX_CHARS]\n');
  return 2;
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  try {
    process.exitCode = main(process.argv.slice(2));
  } catch (err) {
    process.stderr.write(`model-router: ${err?.message ?? err}\n`);
    process.exitCode = 1;
  }
}
