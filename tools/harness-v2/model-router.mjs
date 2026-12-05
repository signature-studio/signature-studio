#!/usr/bin/env node
// tools/harness-v2/model-router.mjs route | handoff | should-handoff | write-worker-config | select-failing-jobs | format-check-runs
// Deterministic L-113 2-variable model routing (OPENCODE_MODEL primary; OPENCODE_MODEL_SLOW last-resort single-shot),
// stage-aware failure & circuit-breaker accounting, worker OpenCode config writer, and structured retry handoff generator.
// Strict 2-variable cost policy (L-113):
// - ONLY OPENCODE_MODEL and OPENCODE_MODEL_SLOW are permitted as model variables.
// - OPENCODE_MODEL handles 100% of initial attempts, human send-backs, merge-conflict retries, and first retries.
// - OPENCODE_MODEL_SLOW is strictly single-shot (max 1 per cycle) ONLY after OPENCODE_MODEL is definitively confirmed
//   unable to complete the task (>=2 primary build/guard/diff-review failures, >=2 distinct-SHA LLM review rejections,
//   or >=3 mixed substantive primary failures). Pre-agent infra, open-pr, and merge-conflict retries NEVER escalate to OPENCODE_MODEL_SLOW.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  REVIEW_BOT_LOGIN,
  isAutoMergeCheck,
  isNonBlockingPreviewCheck,
  isTrustedHumanActor,
  latestCheckRunsByName,
} from './auto-merge-gate.mjs';
import { BRIDGE_BOT_LOGIN, MODEL_REF_RE, WORKER_BOT_LOGIN, isValidModelRef } from './constants.mjs';

export { MODEL_REF_RE, isValidModelRef };
export const ATTEMPT_MARKER = '<!-- harness-v2:attempt';
export const STATUS_IN_PROGRESS_MARKER = '<!-- harness-v2:status:in-progress -->';
export const CIRCUIT_BREAKER_MARKER = '<!-- harness-v2:circuit-breaker -->';
export const SENDBACK_MARKER = '<!-- project-bridge:run:sendback -->';
export const LLM_SENDBACK_MARKER = '<!-- project-bridge:run:llm-sendback -->';
export const MERGE_CONFLICT_MARKER = '<!-- project-bridge:run:merge-conflict -->';
export const UNBLOCKED_RETRY_MARKER = '<!-- project-bridge:run:unblocked-retry -->';
export const CI_FAILURE_MARKER_RE = /<!--\s*project-bridge:run:ci-failure\s+sha=([0-9a-f]{40})\s*-->/i;
export const LLM_REVIEW_CHANGES_REQUESTED_MARKER = '<!-- harness-v2:llm-review:changes-requested -->';

export const PRIMARY_BUILD_FAILURE_THRESHOLD = 2;
export const PRIMARY_REVIEW_FAILURE_THRESHOLD = 2;
export const PRIMARY_TOTAL_FAILURE_THRESHOLD = 3;
export const MAX_SLOW_FAILURES = 1;
export const MAX_INFRA_FAILURES = 2;
export const MAX_CONFLICT_RETRIES = 2;
export const MAX_CI_FAILURE_RETRIES = 2;
export const MAX_UNBLOCKED_RETRIES = 1;
export const MAX_FAILED_ATTEMPTS = 3;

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

export function analyzeAttemptHistory(comments = []) {
  let primaryBuildFailures = 0;
  let primaryReviewFailures = 0;
  let primaryTotalFailures = 0;
  let slowFailures = 0;
  let slowSubstantiveAttempts = 0;
  let infraFailures = 0;
  let conflictRetries = 0;
  let conflictFailures = 0;
  let ciFailureRetries = 0;
  let unblockedRetries = 0;
  let lastAttemptTier = 'primary';
  let activeMergeConflict = false;
  let breakerCommentSeen = false;
  const seenReviewHeads = new Set();

  if (Array.isArray(comments)) {
    for (const c of comments) {
      const body = typeof c?.body === 'string' ? c.body : '';
      const login = String(c?.user?.login ?? '');

      if (login === BRIDGE_BOT_LOGIN) {
        if (body.startsWith(CIRCUIT_BREAKER_MARKER)) {
          breakerCommentSeen = true;
          activeMergeConflict = false;
          continue;
        }
        if (body.includes(SENDBACK_MARKER)) {
          primaryBuildFailures = 0;
          primaryReviewFailures = 0;
          primaryTotalFailures = 0;
          slowFailures = 0;
          slowSubstantiveAttempts = 0;
          infraFailures = 0;
          conflictRetries = 0;
          conflictFailures = 0;
          ciFailureRetries = 0;
          unblockedRetries = 0;
          lastAttemptTier = 'primary';
          activeMergeConflict = false;
          breakerCommentSeen = false;
          seenReviewHeads.clear();
          continue;
        }
        if (body.includes(UNBLOCKED_RETRY_MARKER)) {
          // L-113: automatic post-prerequisite unblock resets primary/breaker state for a fresh OPENCODE_MODEL run
          // while preserving OPENCODE_MODEL_SLOW single-shot consumption (never grants a second automatic SLOW run).
          slowSubstantiveAttempts = Math.max(slowSubstantiveAttempts, slowFailures);
          primaryBuildFailures = 0;
          primaryReviewFailures = 0;
          primaryTotalFailures = 0;
          slowFailures = 0;
          infraFailures = 0;
          conflictRetries = 0;
          conflictFailures = 0;
          ciFailureRetries = 0;
          unblockedRetries++;
          lastAttemptTier = 'primary';
          activeMergeConflict = false;
          breakerCommentSeen = false;
          seenReviewHeads.clear();
          continue;
        }
        if (body.includes(MERGE_CONFLICT_MARKER)) {
          conflictRetries++;
          activeMergeConflict = true;
          continue;
        }
        if (CI_FAILURE_MARKER_RE.test(body)) {
          ciFailureRetries++;
          activeMergeConflict = false;
          continue;
        }
        if (body.includes(LLM_SENDBACK_MARKER) || body.includes('<!-- project-bridge:run')) {
          activeMergeConflict = false;
          continue;
        }
      }

      if (login === WORKER_BOT_LOGIN) {
        if (body.startsWith(CIRCUIT_BREAKER_MARKER)) {
          breakerCommentSeen = true;
          activeMergeConflict = false;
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
          activeMergeConflict = false;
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
          } else if (activeMergeConflict) {
            conflictFailures++;
          } else {
            primaryBuildFailures++;
            primaryTotalFailures++;
          }
          lastAttemptTier = tier;
          activeMergeConflict = false;
          continue;
        }
      }

      if (login === REVIEW_BOT_LOGIN && body.startsWith(LLM_REVIEW_CHANGES_REQUESTED_MARKER)) {
        const m = /PR #(\d+) \(([0-9a-f]{7,40})\)/.exec(body);
        if (m) {
          const key = `${m[1]}:${m[2]}`;
          if (seenReviewHeads.has(key)) continue;
          seenReviewHeads.add(key);
        }
        if (lastAttemptTier === 'slow') {
          slowFailures++;
          slowSubstantiveAttempts = Math.max(slowSubstantiveAttempts, 1);
        } else {
          primaryReviewFailures++;
          primaryTotalFailures++;
        }
      }
    }
  }

  const failedAttempts = primaryTotalFailures + slowFailures;
  const confirmedPrimaryUnable =
    primaryBuildFailures >= PRIMARY_BUILD_FAILURE_THRESHOLD ||
    primaryReviewFailures >= PRIMARY_REVIEW_FAILURE_THRESHOLD ||
    primaryTotalFailures >= PRIMARY_TOTAL_FAILURE_THRESHOLD;

  let breakerReason = '';
  if (slowFailures >= MAX_SLOW_FAILURES) {
    breakerReason = `circuit-breaker: OPENCODE_MODEL_SLOW single-shot failed (${slowFailures} >= ${MAX_SLOW_FAILURES}); moved to In review — decompose task instead of retrying OPENCODE_MODEL_SLOW`;
  } else if (infraFailures >= MAX_INFRA_FAILURES) {
    breakerReason = `circuit-breaker: ${infraFailures} infra/open-pr failures reached limit (${MAX_INFRA_FAILURES}); halted without escalating to OPENCODE_MODEL_SLOW`;
  } else if (conflictRetries > MAX_CONFLICT_RETRIES || conflictFailures >= MAX_CONFLICT_RETRIES) {
    breakerReason = `circuit-breaker: merge-conflict retries (${conflictRetries}) / failures (${conflictFailures}) reached limit (${MAX_CONFLICT_RETRIES}); halted without escalating to OPENCODE_MODEL_SLOW`;
  } else if (ciFailureRetries > MAX_CI_FAILURE_RETRIES) {
    breakerReason = `circuit-breaker: ci-failure retries (${ciFailureRetries}) exceeded limit (${MAX_CI_FAILURE_RETRIES}); halted until human send-back`;
  } else if (unblockedRetries > MAX_UNBLOCKED_RETRIES) {
    breakerReason = `circuit-breaker: unblocked-retry limit (${unblockedRetries} > ${MAX_UNBLOCKED_RETRIES}) exceeded; halted until human send-back`;
  } else if (breakerCommentSeen) {
    breakerReason = 'circuit-breaker: already tripped in current cycle; awaiting human send-back before retrying';
  } else if (confirmedPrimaryUnable && slowSubstantiveAttempts >= 1 && !activeMergeConflict) {
    breakerReason = `circuit-breaker: OPENCODE_MODEL exhausted (${primaryBuildFailures} build, ${primaryReviewFailures} review) and OPENCODE_MODEL_SLOW single-shot already used in this cycle`;
  }

  return {
    failedAttempts,
    primaryBuildFailures,
    primaryReviewFailures,
    primaryTotalFailures,
    slowFailures,
    slowSubstantiveAttempts,
    infraFailures,
    conflictRetries,
    conflictFailures,
    ciFailureRetries,
    unblockedRetries,
    lastAttemptTier,
    activeMergeConflict,
    breakerCommentSeen,
    confirmedPrimaryUnable,
    breakerTripped: Boolean(breakerReason),
    breakerReason,
  };
}

export function countFailedAttempts(comments = []) {
  return analyzeAttemptHistory(comments).failedAttempts;
}

function hasPendingChangesRequested(prReviews = []) {
  if (!Array.isArray(prReviews) || prReviews.length === 0) return false;
  const latestByAuthor = new Map();
  for (const r of prReviews) {
    const login = String(r?.user?.login ?? '');
    if (!login || (login !== REVIEW_BOT_LOGIN && !isTrustedHumanActor(r?.user, r?.author_association))) continue;
    const state = String(r?.state ?? '').toUpperCase();
    if (state !== 'APPROVED' && state !== 'CHANGES_REQUESTED') continue;
    const prev = latestByAuthor.get(login);
    if (!prev || Number(r?.id ?? 0) >= Number(prev.id ?? 0)) latestByAuthor.set(login, r);
  }
  for (const r of latestByAuthor.values()) {
    if (String(r?.state ?? '').toUpperCase() === 'CHANGES_REQUESTED') return true;
  }
  return false;
}

export function isCleanMergeEligible(comments = [], prReviews = [], checkRuns = []) {
  const history = analyzeAttemptHistory(comments);
  if (!history.activeMergeConflict || history.conflictRetries > 1 || history.breakerTripped) return false;
  if (hasPendingChangesRequested(prReviews)) return false;
  if (extractReviewFeedback(comments, prReviews).length > 0) return false;
  if (formatFailingCheckRunsSummary(checkRuns)) return false;
  return true;
}

const CI_FAIL_CONCLUSIONS = new Set(['failure', 'timed_out', 'action_required', 'startup_failure']);
const MERGE_GATE_CHECK_RE = /^Merge Gate\b/i;
const ACTIONS_JOB_URL_RE = /^https:\/\/github\.com\/[^/\s]+\/[^/\s]+\/actions\/runs\/\d+\/job\/(\d+)(?:[/?#]|$)/;
const LOG_TIMESTAMP_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z\s?/;
const LOG_NOISE_LINE_RE =
  /^(?:##\[(?:group|endgroup|debug|command)\]|Post job cleanup\b|Cleaning up orphan processes\b|Complete job name:|Shell:\s|Run actions\/|Evaluating:|Waiting for all )/i;
const LOG_CONCRETE_FAIL_RE =
  /\b(?:ok false|not ok \d+|AssertionError|FAIL\b|FAILED\b|FATAL:|panicked at|timed out|did not reach engine-idle|error\[E\d+\]|error TS\d+|SyntaxError:|TypeError:|ReferenceError:|RangeError:|UnhandledPromiseRejection|ECONNREFUSED|ENOENT:)/i;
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
  for (const rawLine of text.split(/\r?\n/)) {
    const noTs = rawLine.replace(LOG_TIMESTAMP_RE, '');
    const line = sanitizeCheckText(noTs, 220);
    if (!line) continue;
    if (/^Post job cleanup\b/i.test(line)) break;
    if (LOG_NOISE_LINE_RE.test(line)) continue;
    cleaned.push(line);
  }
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

  let selectedIndices = [];
  if (concreteIdx.length > 0) {
    const windows = [];
    for (const idx of concreteIdx.slice(-3)) {
      const start = Math.max(0, idx - 3);
      const end = Math.min(cleaned.length - 1, idx + 4);
      if (windows.length > 0 && start <= windows[windows.length - 1][1] + 1) {
        windows[windows.length - 1][1] = Math.max(windows[windows.length - 1][1], end);
      } else {
        windows.push([start, end]);
      }
    }
    for (const [start, end] of windows) {
      for (let i = start; i <= end; i++) selectedIndices.push(i);
    }
    if (selectedIndices.length > maxLines) {
      selectedIndices = selectedIndices.slice(-maxLines);
    }
  } else if (exitErrIdx.length > 0) {
    const lastErr = exitErrIdx[exitErrIdx.length - 1];
    const start = Math.max(0, lastErr - (maxLines - 1));
    for (let i = start; i <= lastErr; i++) selectedIndices.push(i);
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
  const clipped = outLines.slice(0, maxLines).join('\n');
  return clipped.length > maxChars ? `${clipped.slice(0, maxChars - 16)}\n... [truncated]` : clipped;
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

export function extractFailedSummaries(comments = []) {
  if (!Array.isArray(comments)) return [];
  const out = [];
  for (const c of comments) {
    const body = typeof c?.body === 'string' ? c.body : '';
    const login = String(c?.user?.login ?? '');
    if (login === WORKER_BOT_LOGIN && ATTEMPT_FAILED_RE.test(body)) {
      out.push({
        createdAt: c.created_at ?? '',
        excerpt: body.split('\n').slice(0, 14).join('\n').slice(0, 1200),
      });
    }
  }
  return out.slice(-3);
}

const NON_GOALS_HEADING_RE =
  /^(?:\d+[.)]\s*)?(?:non[- ]?goals?|out[- ]?of[- ]?scope|not[- ]?in[- ]?scope|invariants?|対象外|非対象|スコープ外|やらないこと|不変条件)(?:$|\s*(?:[/&・、,+|(:（—–-]|\band\b))/i;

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

export function detectLayer(issue = {}) {
  const labels = new Set((issue.labels ?? []).map((l) => (typeof l === 'string' ? l : l.name)).filter(Boolean));
  const text = `${issue.title ?? ''}\n${stripNonGoalsSections(issue.body ?? '')}`;
  const touchesLift = labels.has('lift') || labels.has('runtime') || labels.has('plugin-builtin')
    || labels.has('plugin-external') || labels.has('audio')
    || /\blift\/|ss_[a-z0-9_]+\.c|ss-build|ss-wasmgen|ss-interp|ss-rt-rust/.test(text);
  const touchesApp = labels.has('ui') || labels.has('app') || /\bapp\/(src|index\.html|worker)/.test(text);
  if (touchesLift) return 'engine';
  if (touchesApp) return 'app';
  return 'harness';
}

export function routeTask({ issue = {}, comments = [], models = {} } = {}) {
  const history = analyzeAttemptHistory(comments);
  const layer = detectLayer(issue);
  const primary = typeof models.primary === 'string' ? models.primary : '';
  const slow = typeof models.slow === 'string' ? models.slow : '';

  const stats = {
    layer,
    failedAttempts: history.failedAttempts,
    primaryBuildFailures: history.primaryBuildFailures,
    primaryReviewFailures: history.primaryReviewFailures,
    primaryTotalFailures: history.primaryTotalFailures,
    slowFailures: history.slowFailures,
    slowSubstantiveAttempts: history.slowSubstantiveAttempts,
    infraFailures: history.infraFailures,
    conflictRetries: history.conflictRetries,
    conflictFailures: history.conflictFailures,
    ciFailureRetries: history.ciFailureRetries,
    unblockedRetries: history.unblockedRetries,
    maxAttempts: MAX_FAILED_ATTEMPTS,
  };

  if (history.breakerTripped) {
    return {
      action: 'escalate-split',
      tier: history.slowFailures >= MAX_SLOW_FAILURES ? 'slow' : 'primary',
      model: '',
      ...stats,
      budgetNote: 'circuit-breaker tripped; decompose issue or inspect root cause before retrying',
      reason: history.breakerReason,
    };
  }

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
      reason: `merge-conflict retry ${history.conflictRetries}/${MAX_CONFLICT_RETRIES} on OPENCODE_MODEL (excluded from OPENCODE_MODEL_SLOW escalation)`,
    };
  }

  if (history.confirmedPrimaryUnable) {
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

  const attemptNum = history.failedAttempts + 1;
  return {
    action: 'run',
    tier: 'primary',
    model: primary,
    ...stats,
    budgetNote: 'OPENCODE_MODEL primary budget (scoped diff, fail fast if blocked)',
    reason: attemptNum === 1
      ? `OPENCODE_MODEL primary tier (${layer} attempt 1)`
      : `OPENCODE_MODEL primary retry (attempt ${attemptNum} with .handoff.md; ${history.primaryBuildFailures} build, ${history.primaryReviewFailures} review failures)`,
  };
}

export function buildHandoffMarkdown({ issueNumber, attempt, tier, priorSummary = '', diffStat = '', failReason = '' }) {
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
    '4. If blocked on a deeper architectural defect, document exact evidence and stop so the circuit breaker splits the task.',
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
  process.stderr.write('usage: model-router.mjs route [ISSUE_JSON] [COMMENTS_JSON] | write-worker-config TIER OUT_PATH | handoff ISSUE ATTEMPT TIER [COMMENTS_JSON] [PR_REVIEWS_JSON] | should-handoff [COMMENTS_JSON] [PR_REVIEWS_JSON] | check-clean-merge [COMMENTS_JSON] [PR_REVIEWS_JSON] [CHECK_RUNS_JSON] | select-failing-jobs [CHECK_RUNS_JSON] [MAX_JOBS] | format-check-runs [CHECK_RUNS_JSON] [PR_NUM] [HEAD_SHA] [JOB_LOGS_DIR]\n');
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
