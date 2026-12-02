#!/usr/bin/env node
// tools/harness-v2/model-router.mjs route | handoff | should-handoff
// Deterministic Haiku-primary model-tier routing, 2-failure circuit breaker, and structured retry handoff generator.
// Budget constraint (Project Crucible):
// - Haiku 5.5 (`worker-standard` / `OPENCODE_MODEL`) carries 90%+ of implementation tokens on attempt 1
//   (kept accurate via small scoped issues, fast incremental builds, unfakeable gates, and `.handoff.md`).
// - Sonnet 5.5 (`escalated`) is strictly capped to single retry attempt 2 (with `.handoff.md`) or explicit
//   `escalate-sonnet` label — NEVER default worker, NEVER sticky session, NEVER >2 blind retries.
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { REVIEW_BOT_LOGIN, TRUSTED_REVIEW_ASSOC } from './auto-merge-gate.mjs';
import { BRIDGE_BOT_LOGIN, WORKER_BOT_LOGIN } from './constants.mjs';

export const ATTEMPT_MARKER = '<!-- harness-v2:attempt';
export const SENDBACK_MARKER = '<!-- project-bridge:run:sendback -->';
export const LLM_SENDBACK_MARKER = '<!-- project-bridge:run:llm-sendback -->';
export const LLM_REVIEW_CHANGES_REQUESTED_MARKER = '<!-- harness-v2:llm-review:changes-requested -->';
export const MAX_FAILED_ATTEMPTS = 2;

const FAST_TIER_LABELS = new Set(['docs', 'chore', 'copy', 'style']);
const EXPLICIT_ESCALATION_LABELS = new Set(['escalate-sonnet', 'needs-sonnet']);

export function countFailedAttempts(comments = []) {
  if (!Array.isArray(comments)) return 0;
  let count = 0;
  const seenReviewHeads = new Set();
  for (const c of comments) {
    const body = typeof c?.body === 'string' ? c.body : '';
    const login = String(c?.user?.login ?? '');
    if (body.includes(SENDBACK_MARKER) && login === BRIDGE_BOT_LOGIN) {
      count = 0;
      seenReviewHeads.clear();
      continue;
    }
    if (body.includes(`${ATTEMPT_MARKER}:failed`) && login === WORKER_BOT_LOGIN) count++;
    else if (body.startsWith(LLM_REVIEW_CHANGES_REQUESTED_MARKER) && login === REVIEW_BOT_LOGIN) {
      const m = /PR #(\d+) \(([0-9a-f]{7,40})\)/.exec(body);
      if (m) {
        const key = `${m[1]}:${m[2]}`;
        if (seenReviewHeads.has(key)) continue;
        seenReviewHeads.add(key);
      }
      count++;
    }
  }
  return count;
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
      const assoc = String(r?.author_association ?? '').toUpperCase();
      if (login !== REVIEW_BOT_LOGIN && !TRUSTED_REVIEW_ASSOC.has(assoc)) continue;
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
      if (c?.user?.type === 'Bot' && !isLlmChangesRequested) continue;
      if (!isLlmChangesRequested) {
        const assoc = String(c?.author_association ?? '').toUpperCase();
        if (!TRUSTED_REVIEW_ASSOC.has(assoc)) continue;
      }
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
  return extractReviewFeedback(comments, prReviews).length > 0;
}

export function extractFailedSummaries(comments = []) {
  if (!Array.isArray(comments)) return [];
  const out = [];
  for (const c of comments) {
    const body = typeof c?.body === 'string' ? c.body : '';
    const login = String(c?.user?.login ?? '');
    if (login === WORKER_BOT_LOGIN && body.includes(`${ATTEMPT_MARKER}:failed`)) {
      out.push({
        createdAt: c.created_at ?? '',
        excerpt: body.split('\n').slice(0, 14).join('\n').slice(0, 1200),
      });
    }
  }
  return out.slice(-3);
}

export function detectLayer(issue = {}) {
  const labels = new Set((issue.labels ?? []).map((l) => (typeof l === 'string' ? l : l.name)).filter(Boolean));
  const text = `${issue.title ?? ''}\n${issue.body ?? ''}`;
  const touchesLift = labels.has('lift') || labels.has('runtime') || labels.has('plugin-builtin')
    || labels.has('plugin-external') || labels.has('audio')
    || /\blift\/|ss_[a-z0-9_]+\.c|ss-build|ss-wasmgen|ss-interp|ss-rt-rust/.test(text);
  const touchesApp = labels.has('ui') || labels.has('app') || /\bapp\/(src|index\.html|worker)/.test(text);
  if (touchesLift) return 'engine';
  if (touchesApp) return 'app';
  return 'harness';
}

export function routeTask({ issue = {}, comments = [], models = {}, maxAttempts = MAX_FAILED_ATTEMPTS } = {}) {
  const labels = new Set((issue.labels ?? []).map((l) => (typeof l === 'string' ? l : l.name)).filter(Boolean));
  const failedAttempts = countFailedAttempts(comments);
  const layer = detectLayer(issue);

  if (failedAttempts >= maxAttempts) {
    return {
      action: 'escalate-split',
      tier: 'escalated',
      model: models.escalated ?? models.standard ?? '',
      layer,
      failedAttempts,
      maxAttempts,
      budgetNote: 'circuit-breaker tripped; decompose issue before retrying',
      reason: `circuit-breaker: ${failedAttempts} failed attempts reached limit (${maxAttempts}); moved to In review — decompose task instead of blind retries`,
    };
  }

  // Haiku-primary budget: attempt 1 defaults to `standard` (Haiku 5.5, 90%+ of coding tokens).
  // Sonnet (`escalated`) is reserved strictly for attempt 2 with `.handoff.md` or explicit `escalate-sonnet`.
  let tier = 'standard';
  let reason = `Haiku-primary standard tier (${layer} attempt 1)`;
  let budgetNote = 'Haiku-primary standard budget (scoped diff, fail fast if blocked)';

  if (failedAttempts > 0) {
    tier = 'escalated';
    reason = `escalated to capped Sonnet tier after ${failedAttempts} prior failure(s) with .handoff.md`;
    budgetNote = 'CAPPED Sonnet retry budget (read .handoff.md first, target root cause in minimal turns, <=45m)';
  } else if ([...labels].some((l) => EXPLICIT_ESCALATION_LABELS.has(l))) {
    tier = 'escalated';
    reason = 'explicit escalate-sonnet label (capped Sonnet budget)';
    budgetNote = 'CAPPED Sonnet budget (explicit escalation, minimal focused turns, <=45m)';
  } else if (labels.size > 0 && [...labels].every((l) => FAST_TIER_LABELS.has(l))) {
    tier = 'fast';
    reason = 'Haiku fast tier for mechanical/docs-only scoped task';
    budgetNote = 'Haiku fast budget (docs/chore scoped edit)';
  }

  const resolvedModel = tier === 'fast'
    ? (models.fast || models.standard || '')
    : tier === 'escalated'
      ? (models.escalated || models.standard || '')
      : (models.standard || models.fast || '');

  return {
    action: 'run',
    tier,
    model: resolvedModel,
    layer,
    failedAttempts,
    maxAttempts,
    budgetNote,
    reason,
  };
}

export function buildHandoffMarkdown({ issueNumber, attempt, tier, priorSummary = '', diffStat = '', failReason = '' }) {
  const lines = [
    `# Structured Handoff — Issue #${issueNumber} (Attempt ${attempt}, tier: ${tier})`,
    '',
    'Read this BEFORE editing any files. Do NOT repeat previously failed hypotheses.',
    'Budget rule: If running on escalated Sonnet tier, resolve the exact root cause in minimal turns and commit cleanly.',
    '',
    '## Failure Summary from Previous Attempt',
    failReason ? failReason.trim().slice(0, 2000) : '(none recorded)',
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
        fast: process.env.HARNESS_MODEL_FAST || process.env.OPENCODE_MODEL || '',
        standard: process.env.HARNESS_MODEL_STANDARD || process.env.OPENCODE_MODEL || '',
        escalated: process.env.HARNESS_MODEL_ESCALATED || process.env.OPENCODE_MODEL || '',
      },
      maxAttempts: Number(process.env.HARNESS_MAX_ATTEMPTS || MAX_FAILED_ATTEMPTS),
    });
    process.stdout.write(`${JSON.stringify(decision)}\n`);
    return 0;
  }
  if (cmd === 'handoff') {
    const [issueNumber = '0', attempt = '2', tier = 'escalated', commentsFile = '', prReviewsFile = ''] = rest;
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
  process.stderr.write('usage: model-router.mjs route [ISSUE_JSON] [COMMENTS_JSON] | handoff ISSUE ATTEMPT TIER [COMMENTS_JSON] [PR_REVIEWS_JSON] | should-handoff [COMMENTS_JSON] [PR_REVIEWS_JSON]\n');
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
