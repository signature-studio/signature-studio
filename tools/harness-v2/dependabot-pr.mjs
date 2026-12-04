#!/usr/bin/env node
// tools/harness-v2/dependabot-pr.mjs resolve [EVENT_PATH] [--pr-review] | halt-rerun-crash PR_NUMBER HEAD_SHA
// Fail-closed resolver & validator for project-bridge PR issue_comment triggers and pr-review rerun crash halt.
import { execFileSync } from 'node:child_process';
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  AUTO_MERGE_LABEL,
  REVIEW_BOT_LOGIN,
  detectPrScope,
  isDependabotAllowedFiles,
  isDependabotPr,
} from './auto-merge-gate.mjs';
import { BRIDGE_BOT_LOGIN, DEPENDABOT_LOGIN, WORKER_BOT_LOGIN } from './constants.mjs';
import {
  ATTEMPT_MARKER,
  CIRCUIT_BREAKER_MARKER,
  LLM_REVIEW_CHANGES_REQUESTED_MARKER,
  SENDBACK_MARKER,
  STATUS_IN_PROGRESS_MARKER,
  UNBLOCKED_RETRY_MARKER,
} from './model-router.mjs';

export const DEPENDABOT_RUN_RE = /^<!-- project-bridge:dependabot:(run|recheck) ([0-9a-f]{40}) -->$/i;
export const PR_AUTO_MERGE_RECHECK_RE = /^<!-- project-bridge:auto-merge:recheck ([0-9a-f]{40}) -->$/i;
export const PR_REVIEW_RERUN_RE = /^<!-- project-bridge:pr-review:rerun ([0-9a-f]{40}) -->$/i;
const STACKED_BASE_REF_RE = /^agent\/issue-[1-9][0-9]*$/;
const AGENT_ISSUE_REF_RE = /^agent\/issue-([1-9][0-9]*)$/;
const REQUEUE_MARKER = '<!-- project-bridge:requeue-unmerged-pr -->';
const LEASE_WINDOW_MS = 130 * 60 * 1000;

export function parseDependabotTriggerComment(comment = {}) {
  if (String(comment?.user?.login ?? '') !== BRIDGE_BOT_LOGIN) {
    return { ok: false, reason: `untrusted comment author: ${String(comment?.user?.login ?? '')}` };
  }
  const body = String(comment?.body ?? '').trim();
  const m = DEPENDABOT_RUN_RE.exec(body);
  if (!m) {
    return { ok: false, reason: 'comment body does not match dependabot trigger marker' };
  }
  return { ok: true, mode: m[1].toLowerCase(), headSha: m[2].toLowerCase() };
}

export function extractDependabotEventTrigger(eventName, event = {}) {
  if (eventName !== 'issue_comment') {
    return { ok: false, reason: `unsupported event_name: ${eventName}` };
  }
  if (String(event?.action ?? '') !== 'created') {
    return { ok: false, reason: `unsupported action: ${String(event?.action ?? '')}` };
  }
  if (!event?.issue?.pull_request) {
    return { ok: false, reason: 'issue_comment is not on a pull request' };
  }
  const prNumber = Number(event?.issue?.number);
  if (!Number.isInteger(prNumber) || prNumber <= 0) {
    return { ok: false, reason: `invalid PR number: ${String(event?.issue?.number ?? '')}` };
  }
  const parsed = parseDependabotTriggerComment(event?.comment);
  if (!parsed.ok) return parsed;
  return { ok: true, mode: parsed.mode, prNumber, expectedSha: parsed.headSha };
}

export function parsePrReviewTriggerComment(comment = {}) {
  if (String(comment?.user?.login ?? '') !== BRIDGE_BOT_LOGIN) {
    return { ok: false, reason: `untrusted comment author: ${String(comment?.user?.login ?? '')}` };
  }
  if (comment?.user?.type && String(comment.user.type) !== 'Bot') {
    return { ok: false, reason: `untrusted comment author type: ${String(comment.user.type)}` };
  }
  const body = String(comment?.body ?? '').trim();
  const recheck = PR_AUTO_MERGE_RECHECK_RE.exec(body);
  if (recheck) {
    return { ok: true, kind: 'auto-merge-recheck', mode: 'recheck', headSha: recheck[1].toLowerCase() };
  }
  const rerun = PR_REVIEW_RERUN_RE.exec(body);
  if (rerun) {
    return { ok: true, kind: 'pr-review-rerun', mode: 'run', headSha: rerun[1].toLowerCase() };
  }
  return { ok: false, reason: 'comment body does not match pr-review trigger marker' };
}

export function extractPrReviewEventTrigger(eventName, event = {}) {
  const dep = extractDependabotEventTrigger(eventName, event);
  if (dep.ok) return { ...dep, kind: 'dependabot' };
  if (eventName !== 'issue_comment') {
    return { ok: false, reason: `unsupported event_name: ${eventName}` };
  }
  if (String(event?.action ?? '') !== 'created') {
    return { ok: false, reason: `unsupported action: ${String(event?.action ?? '')}` };
  }
  if (!event?.issue?.pull_request) {
    return { ok: false, reason: 'issue_comment is not on a pull request' };
  }
  const prNumber = Number(event?.issue?.number);
  if (!Number.isInteger(prNumber) || prNumber <= 0) {
    return { ok: false, reason: `invalid PR number: ${String(event?.issue?.number ?? '')}` };
  }
  const parsed = parsePrReviewTriggerComment(event?.comment);
  if (!parsed.ok) return parsed;
  return { ok: true, kind: parsed.kind, mode: parsed.mode, prNumber, expectedSha: parsed.headSha };
}

export function validatePrReviewCommentPayload({
  pr = {},
  repo = '',
  expectedSha = '',
  mode = '',
  kind = '',
} = {}) {
  const baseFail = {
    ok: false,
    kind,
    mode: mode === 'run' || mode === 'recheck' ? mode : '',
    prNumber: Number.isInteger(Number(pr?.number)) && Number(pr?.number) > 0 ? Number(pr.number) : null,
    headSha: '',
    baseRef: '',
    engineChanged: false,
    appOrHarnessChanged: false,
    allowedFiles: false,
  };
  if (kind !== 'auto-merge-recheck' && kind !== 'pr-review-rerun') {
    return { ...baseFail, reason: `invalid trigger kind: ${String(kind)}` };
  }
  const expectedMode = kind === 'auto-merge-recheck' ? 'recheck' : 'run';
  if (mode !== expectedMode) {
    return { ...baseFail, reason: `mode mismatch for ${kind}: ${String(mode)}` };
  }
  if (String(pr?.state ?? '').toLowerCase() !== 'open') {
    return { ...baseFail, reason: `PR is not open (${String(pr?.state ?? '')})` };
  }
  if (pr?.draft) {
    return { ...baseFail, reason: 'PR is draft' };
  }
  if (String(pr?.user?.login ?? '') === DEPENDABOT_LOGIN) {
    return { ...baseFail, reason: 'Dependabot PR must use project-bridge:dependabot trigger' };
  }
  const headRepo = String(pr?.head?.repo?.full_name ?? '');
  const baseRepo = String(pr?.base?.repo?.full_name ?? '');
  if (!headRepo || headRepo !== baseRepo || (repo && baseRepo !== repo)) {
    return { ...baseFail, reason: `fork or repository mismatch (${headRepo} -> ${baseRepo})` };
  }
  const actualSha = String(pr?.head?.sha ?? '').toLowerCase();
  const targetSha = String(expectedSha ?? '').toLowerCase();
  if (!/^[0-9a-f]{40}$/.test(actualSha) || actualSha !== targetSha) {
    return { ...baseFail, reason: `stale or mismatched head SHA (${actualSha} != ${targetSha})` };
  }
  const headRef = String(pr?.head?.ref ?? '');
  const labels = new Set((pr?.labels ?? []).map((l) => (typeof l === 'string' ? l : l?.name)).filter(Boolean));
  if (!headRef.startsWith('agent/issue-') && !labels.has(AUTO_MERGE_LABEL)) {
    return { ...baseFail, headSha: actualSha, reason: `PR is neither agent/issue-* nor labeled ${AUTO_MERGE_LABEL}` };
  }
  const baseRef = String(pr?.base?.ref ?? '');
  if (kind === 'auto-merge-recheck') {
    if (baseRef !== 'main') {
      return { ...baseFail, headSha: actualSha, baseRef, reason: `auto-merge recheck requires base main (got ${baseRef})` };
    }
  } else if (baseRef !== 'main' && !STACKED_BASE_REF_RE.test(baseRef)) {
    return { ...baseFail, headSha: actualSha, baseRef, reason: `unsupported base ref for pr-review rerun: ${baseRef}` };
  }
  return {
    ok: true,
    kind,
    mode,
    prNumber: Number(pr.number),
    headSha: actualSha,
    baseRef,
    engineChanged: false,
    appOrHarnessChanged: false,
    allowedFiles: false,
  };
}

export function validateDependabotPrPayload({
  pr = {},
  files = [],
  repo = '',
  expectedSha = '',
  mode = '',
  prAfter = null,
} = {}) {
  const baseFail = {
    ok: false,
    mode: mode === 'run' || mode === 'recheck' ? mode : '',
    prNumber: Number.isInteger(Number(pr?.number)) && Number(pr?.number) > 0 ? Number(pr.number) : null,
    headSha: '',
    baseRef: '',
    engineChanged: false,
    appOrHarnessChanged: false,
    allowedFiles: false,
  };
  if (mode !== 'run' && mode !== 'recheck') {
    return { ...baseFail, reason: `invalid mode: ${String(mode)}` };
  }
  if (String(pr?.state ?? '').toLowerCase() !== 'open') {
    return { ...baseFail, reason: `PR is not open (${String(pr?.state ?? '')})` };
  }
  if (pr?.draft) {
    return { ...baseFail, reason: 'PR is draft' };
  }
  if (!isDependabotPr(pr)) {
    return { ...baseFail, reason: 'PR is not a same-repo main-targeting dependabot[bot] dependabot/* PR' };
  }
  if (repo && String(pr?.base?.repo?.full_name ?? '') !== repo) {
    return { ...baseFail, reason: `repository mismatch (${String(pr?.base?.repo?.full_name ?? '')} != ${repo})` };
  }
  const actualSha = String(pr?.head?.sha ?? '').toLowerCase();
  const targetSha = String(expectedSha ?? '').toLowerCase();
  if (!/^[0-9a-f]{40}$/.test(actualSha) || actualSha !== targetSha) {
    return { ...baseFail, reason: `stale or mismatched head SHA (${actualSha} != ${targetSha})` };
  }
  if (prAfter != null) {
    const afterSha = String(prAfter?.head?.sha ?? '').toLowerCase();
    if (afterSha !== actualSha) {
      return {
        ...baseFail,
        reason: `PR head SHA changed while fetching files (${actualSha} -> ${afterSha})`,
      };
    }
  }
  const baseRef = String(pr?.base?.ref ?? '');
  if (!/^[A-Za-z0-9._/-]+$/.test(baseRef)) {
    return { ...baseFail, reason: `invalid base ref: ${baseRef}` };
  }
  if (Array.isArray(files) && files.length >= 3000) {
    return {
      ...baseFail,
      headSha: actualSha,
      baseRef,
      reason: `PR file list truncated at API limit (${files.length} >= 3000)`,
    };
  }
  if (Array.isArray(files) && Number.isInteger(pr?.changed_files) && files.length !== pr.changed_files) {
    return {
      ...baseFail,
      headSha: actualSha,
      baseRef,
      reason: `PR file list incomplete (${files.length} != ${pr.changed_files})`,
    };
  }
  if (!isDependabotAllowedFiles(files)) {
    return {
      ...baseFail,
      headSha: actualSha,
      baseRef,
      reason: 'PR modifies files outside Dependabot dependency allowlist',
    };
  }
  const scope = detectPrScope(files);
  return {
    ok: true,
    mode,
    prNumber: Number(pr.number),
    headSha: actualSha,
    baseRef,
    engineChanged: scope.engineChanged,
    appOrHarnessChanged: scope.appOrHarnessChanged,
    allowedFiles: true,
  };
}

export function evaluatePrReviewRerunHalt({
  pr = {},
  reviews = null,
  issueComments = null,
  repo = '',
  expectedSha = '',
  nowMs = Date.now(),
} = {}) {
  const prNumber = Number(pr?.number);
  if (!Number.isInteger(prNumber) || prNumber <= 0) {
    return { shouldHalt: false, reason: 'invalid-pr-number' };
  }
  if (String(pr?.state ?? '').toLowerCase() !== 'open') {
    return { shouldHalt: false, reason: 'pr-not-open' };
  }
  if (pr?.draft) {
    return { shouldHalt: false, reason: 'pr-draft' };
  }
  const headRepo = String(pr?.head?.repo?.full_name ?? '');
  const baseRepo = String(pr?.base?.repo?.full_name ?? '');
  if (!headRepo || headRepo !== baseRepo || (repo && baseRepo !== repo)) {
    return { shouldHalt: false, reason: 'repo-mismatch' };
  }
  const actualSha = String(pr?.head?.sha ?? '').toLowerCase();
  const targetSha = String(expectedSha ?? '').toLowerCase();
  if (!/^[0-9a-f]{40}$/.test(actualSha) || actualSha !== targetSha) {
    return { shouldHalt: false, reason: 'stale-sha' };
  }
  const branchMatch = AGENT_ISSUE_REF_RE.exec(String(pr?.head?.ref ?? ''));
  if (!branchMatch) {
    return { shouldHalt: false, reason: 'not-agent-issue-pr' };
  }
  const issueNumber = Number(branchMatch[1]);
  if (!Array.isArray(reviews)) {
    return { shouldHalt: false, reason: 'unverified-reviews' };
  }
  if (!Array.isArray(issueComments)) {
    return { shouldHalt: false, reason: 'unverified-comments' };
  }
  const isReviewBot = (u) => u?.type === 'Bot' && String(u?.login ?? '') === REVIEW_BOT_LOGIN;
  const approvedOnSha = reviews.some(
    (r) => isReviewBot(r?.user) && String(r?.commit_id ?? '').toLowerCase() === actualSha && r?.state === 'APPROVED',
  );
  if (approvedOnSha) {
    return { shouldHalt: false, reason: 'review-submitted' };
  }
  const changesRequestedOnSha = reviews.some(
    (r) =>
      isReviewBot(r?.user) &&
      String(r?.commit_id ?? '').toLowerCase() === actualSha &&
      r?.state === 'CHANGES_REQUESTED',
  );
  const shortSha = actualSha.slice(0, 12);
  const prShaNeedle = `pr #${prNumber} (${shortSha})`;
  let hasLlmReviewSendbackComment = false;
  let haltedByBreaker = false;
  let leaseActive = false;
  let latestLeaseStartMs = null;
  for (const c of issueComments) {
    if (!c || typeof c !== 'object') continue;
    const type = String(c?.user?.type ?? '');
    const login = String(c?.user?.login ?? '');
    const body = String(c?.body ?? '');
    const trimmed = body.trim();
    if (type !== 'Bot') continue;
    const rawTime = c?.created_at ?? c?.createdAt;
    const parsedMs = typeof rawTime === 'string' ? Date.parse(rawTime) : Number.NaN;
    const effectiveMs = Number.isNaN(parsedMs) ? nowMs : parsedMs;
    if (login === REVIEW_BOT_LOGIN) {
      if (
        trimmed.startsWith(LLM_REVIEW_CHANGES_REQUESTED_MARKER) &&
        trimmed.toLowerCase().includes(prShaNeedle)
      ) {
        hasLlmReviewSendbackComment = true;
      }
      continue;
    }
    if (login === BRIDGE_BOT_LOGIN) {
      if (trimmed.startsWith(CIRCUIT_BREAKER_MARKER)) {
        haltedByBreaker = true;
        leaseActive = false;
      } else if (trimmed.startsWith(REQUEUE_MARKER)) {
        leaseActive = false;
      } else if (trimmed.startsWith('<!-- project-bridge:run')) {
        leaseActive = true;
        latestLeaseStartMs = latestLeaseStartMs === null ? effectiveMs : Math.max(latestLeaseStartMs, effectiveMs);
        if (trimmed === SENDBACK_MARKER || trimmed === UNBLOCKED_RETRY_MARKER) {
          haltedByBreaker = false;
        }
      }
      continue;
    }
    if (login === WORKER_BOT_LOGIN) {
      if (trimmed.startsWith(STATUS_IN_PROGRESS_MARKER)) {
        leaseActive = true;
        latestLeaseStartMs = latestLeaseStartMs === null ? effectiveMs : Math.max(latestLeaseStartMs, effectiveMs);
      } else if (trimmed.startsWith(CIRCUIT_BREAKER_MARKER)) {
        haltedByBreaker = true;
        leaseActive = false;
      } else if (trimmed.startsWith(`${ATTEMPT_MARKER}:`)) {
        leaseActive = false;
      }
    }
  }
  if (changesRequestedOnSha && hasLlmReviewSendbackComment) {
    return { shouldHalt: false, reason: 'review-submitted' };
  }
  if (haltedByBreaker) {
    return { shouldHalt: false, reason: 'already-halted' };
  }
  const inFlightLease = leaseActive && latestLeaseStartMs !== null && nowMs - latestLeaseStartMs < LEASE_WINDOW_MS;
  if (inFlightLease) {
    return { shouldHalt: false, reason: 'in-flight-lease' };
  }
  return {
    shouldHalt: true,
    issueNumber,
    prNumber,
    headSha: actualSha,
    body: `${CIRCUIT_BREAKER_MARKER} Halted after pr-review failure rerun on sha ${shortSha}; move back to In progress or comment to reset.`,
  };
}

function sleepSync(ms) {
  if (!Number.isFinite(ms) || ms <= 0) return;
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, Math.floor(ms));
}

export function executePrReviewRerunHalt({
  prNumber,
  headSha,
  repo,
  fetchPr,
  fetchReviews,
  fetchIssueComments,
  postIssueComment,
  sleepFn = sleepSync,
  nowMs = Date.now(),
  retryDelaysMs = [2000, 4000],
}) {
  const pr = fetchPr(prNumber);
  const preCheck = evaluatePrReviewRerunHalt({
    pr,
    reviews: [],
    issueComments: [],
    repo,
    expectedSha: headSha,
    nowMs,
  });
  if (!preCheck.shouldHalt) {
    return { ok: true, halted: false, reason: preCheck.reason };
  }
  const reviews = fetchReviews(prNumber);
  const issueComments = fetchIssueComments(preCheck.issueNumber);
  const decision = evaluatePrReviewRerunHalt({
    pr,
    reviews,
    issueComments,
    repo,
    expectedSha: headSha,
    nowMs,
  });
  if (!decision.shouldHalt) {
    return { ok: true, halted: false, reason: decision.reason };
  }
  const maxAttempts = retryDelaysMs.length + 1;
  let lastErr = null;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    if (attempt > 1) {
      try {
        const freshPr = fetchPr(prNumber);
        const freshReviews = fetchReviews(prNumber);
        const freshComments = fetchIssueComments(decision.issueNumber);
        const recheck = evaluatePrReviewRerunHalt({
          pr: freshPr,
          reviews: freshReviews,
          issueComments: freshComments,
          repo,
          expectedSha: headSha,
          nowMs,
        });
        if (!recheck.shouldHalt) {
          return { ok: true, halted: recheck.reason === 'already-halted', reason: recheck.reason };
        }
      } catch (readErr) {
        lastErr = readErr;
        if (attempt < maxAttempts) {
          sleepFn(retryDelaysMs[attempt - 1]);
          continue;
        }
        throw readErr;
      }
    }
    try {
      postIssueComment(decision.issueNumber, decision.body);
      return {
        ok: true,
        halted: true,
        issueNumber: decision.issueNumber,
        prNumber: decision.prNumber,
        headSha: decision.headSha,
      };
    } catch (postErr) {
      lastErr = postErr;
      if (attempt < maxAttempts) {
        sleepFn(retryDelaysMs[attempt - 1]);
      }
    }
  }
  throw lastErr;
}

function writeResolveOutputs(result) {
  const outPath = process.env.GITHUB_OUTPUT;
  if (outPath) {
    const lines = [
      `ok=${Boolean(result.ok)}`,
      `mode=${result.mode ?? ''}`,
      `pr_number=${result.prNumber ?? ''}`,
      `head_sha=${result.headSha ?? ''}`,
      `base_ref=${result.baseRef ?? ''}`,
      `engine_changed=${Boolean(result.engineChanged)}`,
      `app_or_harness_changed=${Boolean(result.appOrHarnessChanged)}`,
      `allowed_files=${Boolean(result.allowedFiles)}`,
    ];
    appendFileSync(outPath, `${lines.join('\n')}\n`, 'utf8');
  }
  const runnerTemp = process.env.RUNNER_TEMP;
  if (runnerTemp) {
    const resolvePath = join(runnerTemp, 'resolve.json');
    mkdirSync(dirname(resolvePath), { recursive: true });
    writeFileSync(resolvePath, `${JSON.stringify(result, null, 2)}\n`, 'utf8');
  }
}

function gh(args) {
  return execFileSync('gh', args, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
}

function ghApiJson(path) {
  return JSON.parse(gh(['api', path]));
}

function ghApiPaginateArray(path) {
  const sep = path.includes('?') ? '&' : '?';
  const raw = gh(['api', '--paginate', '--slurp', `${path}${sep}per_page=100`]);
  const pages = JSON.parse(raw || '[]');
  if (!Array.isArray(pages) || !pages.every(Array.isArray)) {
    throw new Error(`unexpected non-array paginated response for ${path}`);
  }
  return pages.flat();
}

function main(argv) {
  const [cmd, ...rest] = argv;
  if (cmd === 'halt-rerun-crash') {
    const [prArg, shaArg, extra] = rest;
    const prNumber = Number(prArg);
    const repo = process.env.GH_REPO || process.env.GITHUB_REPOSITORY;
    if (!Number.isInteger(prNumber) || prNumber <= 0 || !/^[0-9a-f]{40}$/i.test(String(shaArg ?? '')) || extra) {
      process.stderr.write('usage: dependabot-pr.mjs halt-rerun-crash PR_NUMBER HEAD_SHA\n');
      return 2;
    }
    if (!repo) {
      process.stderr.write('dependabot-pr: GH_REPO or GITHUB_REPOSITORY is required\n');
      return 2;
    }
    const result = executePrReviewRerunHalt({
      prNumber,
      headSha: String(shaArg).toLowerCase(),
      repo,
      fetchPr: (n) => ghApiJson(`repos/${repo}/pulls/${n}`),
      fetchReviews: (n) => ghApiPaginateArray(`repos/${repo}/pulls/${n}/reviews`),
      fetchIssueComments: (n) => ghApiPaginateArray(`repos/${repo}/issues/${n}/comments`),
      postIssueComment: (issueNum, body) =>
        gh(['issue', 'comment', String(issueNum), '--repo', repo, '--body', body]),
    });
    process.stdout.write(`${JSON.stringify(result)}\n`);
    return 0;
  }
  let allowPrReview = false;
  let eventPathArg = '';
  for (const arg of rest) {
    if (arg === '--pr-review') allowPrReview = true;
    else if (!eventPathArg) eventPathArg = arg;
    else {
      process.stderr.write(
        'usage: dependabot-pr.mjs resolve [EVENT_PATH] [--pr-review] | halt-rerun-crash PR_NUMBER HEAD_SHA\n',
      );
      return 2;
    }
  }
  if (cmd !== 'resolve') {
    process.stderr.write(
      'usage: dependabot-pr.mjs resolve [EVENT_PATH] [--pr-review] | halt-rerun-crash PR_NUMBER HEAD_SHA\n',
    );
    return 2;
  }
  const eventPath = eventPathArg || process.env.GITHUB_EVENT_PATH;
  const eventName = process.env.GITHUB_EVENT_NAME;
  const repo = process.env.GH_REPO || process.env.GITHUB_REPOSITORY;
  if (!eventPath || !eventName || !repo) {
    process.stderr.write(
      'dependabot-pr: GITHUB_EVENT_PATH, GITHUB_EVENT_NAME, and GH_REPO/GITHUB_REPOSITORY are required\n',
    );
    return 2;
  }
  const event = JSON.parse(readFileSync(eventPath, 'utf8'));
  const trigger = allowPrReview
    ? extractPrReviewEventTrigger(eventName, event)
    : extractDependabotEventTrigger(eventName, event);
  if (!trigger.ok) {
    const out = {
      ok: false,
      mode: '',
      prNumber: null,
      headSha: '',
      baseRef: '',
      engineChanged: false,
      appOrHarnessChanged: false,
      allowedFiles: false,
      reason: trigger.reason,
    };
    writeResolveOutputs(out);
    process.stderr.write(`dependabot-pr: skip (${trigger.reason})\n`);
    process.stdout.write(`${JSON.stringify(out, null, 2)}\n`);
    return 0;
  }
  const pr = ghApiJson(`repos/${repo}/pulls/${trigger.prNumber}`);
  let validated;
  if (trigger.kind === 'auto-merge-recheck' || trigger.kind === 'pr-review-rerun') {
    validated = validatePrReviewCommentPayload({
      pr,
      repo,
      expectedSha: trigger.expectedSha,
      mode: trigger.mode,
      kind: trigger.kind,
    });
  } else {
    const files = ghApiPaginateArray(`repos/${repo}/pulls/${trigger.prNumber}/files`);
    const prAfter = ghApiJson(`repos/${repo}/pulls/${trigger.prNumber}`);
    validated = validateDependabotPrPayload({
      pr,
      files,
      repo,
      expectedSha: trigger.expectedSha,
      mode: trigger.mode,
      prAfter,
    });
  }
  writeResolveOutputs(validated);
  if (!validated.ok) {
    process.stderr.write(`dependabot-pr: skip (${validated.reason})\n`);
  }
  process.stdout.write(`${JSON.stringify(validated, null, 2)}\n`);
  return 0;
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  try {
    process.exitCode = main(process.argv.slice(2));
  } catch (err) {
    process.stderr.write(`dependabot-pr: ${err?.message ?? err}\n`);
    process.exitCode = 1;
  }
}
