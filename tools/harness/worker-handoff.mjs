#!/usr/bin/env node
// tools/harness/worker-handoff.mjs
// Compact Harness V3 helper for worker OpenCode config generation, failure signature normalization
// (for BridgeStateDO deadlock halting), CI check/judge diagnostic excerpts, and HMAC report signing.
import { createHash, createHmac } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { REVIEW_BOT_LOGIN, isValidModelRef } from './constants.mjs';

export function buildWorkerOpenCodeConfig(tier, models = {}) {
  const primary = String(models.primary ?? process.env.OPENCODE_MODEL ?? '').trim();
  const slow = String(models.slow ?? process.env.OPENCODE_MODEL_SLOW ?? '').trim();
  const selected = tier === 'slow' && slow ? slow : primary;
  if (!isValidModelRef(selected)) {
    throw new Error(`worker-handoff: invalid OpenCode model reference for tier=${tier}: ${JSON.stringify(selected)}`);
  }
  return {
    model: selected,
    policies: [
      { action: 'plugin.use', resource: '/*', effect: 'deny' },
      { action: 'plugin.use', resource: 'file://*', effect: 'deny' },
      { action: 'plugin.use', resource: './*', effect: 'deny' },
      { action: 'plugin.use', resource: '../*', effect: 'deny' },
    ],
    agents: {
      worker: { model: selected },
      title: { model: selected },
      summary: { model: selected },
    },
  };
}

/** Deterministic normalized failure signature hash for BridgeStateDO consecutive-identical-failure halting. */
export function normalizeFailureSignature(stage = 'agent', detail = '') {
  const normalized = String(detail ?? '')
    .toLowerCase()
    .replace(/\b[0-9a-f]{7,40}\b/g, '<sha>')
    .replace(/\b\d{4}-\d{2}-\d{2}[t ]\d{2}:\d{2}:\d{2}(?:\.\d+)?z?\b/g, '<ts>')
    .replace(/\/tmp\/[^\s:'"]+/g, '<tmp>')
    .replace(/\/home\/runner\/work\/[^\s:'"]+/g, '<work>')
    .replace(/:\d+:\d+/g, ':<line>')
    .replace(/\b\d{4,}\b/g, '<num>')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 600);
  const input = `${String(stage || 'agent')
    .trim()
    .toLowerCase()}:${normalized}`;
  return createHash('sha256').update(input).digest('hex').slice(0, 16);
}

export function signBridgePayload(bodyText, secret) {
  const key = String(secret ?? '');
  if (!key) throw new Error('worker-handoff: BRIDGE_INTERNAL_SECRET is required to sign report payload');
  return `sha256=${createHmac('sha256', key)
    .update(String(bodyText ?? ''))
    .digest('hex')}`;
}

export function extractJudgeDiagnostics(rawText = '', { maxLines = 35, maxChars = 3200 } = {}) {
  const clean = String(rawText ?? '')
    .replace(/\r/g, '')
    // oxlint-disable-next-line no-control-regex
    .replace(/\u001b\[[0-9;?]*[ -/]*[@-~]/g, '')
    // oxlint-disable-next-line no-control-regex
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '')
    .replace(/```+/g, "'''")
    .replace(/<!--/g, '< !--')
    .replace(/--!?>/g, '-- >')
    .replace(/(gh[pousr]_|github_pat_)[A-Za-z0-9_]{10,}/g, '[REDACTED_TOKEN]')
    .replace(/Bearer\s+[A-Za-z0-9._-]{16,}/gi, 'Bearer [REDACTED_TOKEN]');
  const lines = clean.split('\n').filter((l) => l.trim().length > 0);
  if (lines.length === 0) return '';
  const tail = lines.slice(-Math.max(1, maxLines)).join('\n');
  if (tail.length <= maxChars) return tail;
  return `... (truncated)\n${tail.slice(-(maxChars - 20))}`;
}

const FAILING_CONCLUSIONS = new Set(['failure', 'cancelled', 'timed_out', 'action_required', 'startup_failure']);

export function formatFailingCheckRuns(checkRuns = [], { prNum = '', headSha = '' } = {}) {
  const failing = (Array.isArray(checkRuns) ? checkRuns : []).filter(
    (r) => r?.status === 'completed' && FAILING_CONCLUSIONS.has(String(r?.conclusion ?? '').toLowerCase()),
  );
  if (failing.length === 0) return '';
  const lines = [`Failing checks on PR #${prNum || '?'} (${String(headSha).slice(0, 12)}):`];
  for (const r of failing.slice(0, 8)) {
    const summary = String(r.output?.title || r.output?.summary || '')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 200);
    lines.push(`- ${r.name}: ${r.conclusion}${summary ? ` — ${summary}` : ''}`);
  }
  return lines.join('\n');
}

export function buildHandoffMarkdown({
  issueNumber,
  attempt = 1,
  tier = 'primary',
  reason = '',
  diffStat = '',
  failReason = '',
  prReviews = [],
  allowUnchangedPrDiff = false,
} = {}) {
  const sections = [
    `## Worker Handoff (Issue #${issueNumber}, Attempt ${attempt}, Tier ${tier})`,
    ...(reason ? [`- Dispatch reason: \`${reason}\``] : []),
    ...(allowUnchangedPrDiff
      ? [
          '- Existing PR diff is clean and up to date; if local checks confirm no defect, exit 0 cleanly without dummy edits.',
        ]
      : []),
  ];
  if (diffStat) {
    sections.push('', '### Existing Branch Diff Stat', '```text', String(diffStat).trim().slice(0, 2000), '```');
  }
  if (failReason) {
    sections.push('', '### Prior Failure Diagnostics', String(failReason).trim().slice(0, 3500));
  }
  const latestCr = [...(Array.isArray(prReviews) ? prReviews : [])]
    .reverse()
    .find((r) => r?.user?.login === REVIEW_BOT_LOGIN && String(r?.state ?? '').toUpperCase() === 'CHANGES_REQUESTED');
  if (latestCr?.body) {
    sections.push('', '### Latest oc-pm Review Feedback', String(latestCr.body).trim().slice(0, 3500));
  }
  return `${sections.join('\n')}\n`;
}

function main(argv) {
  const [cmd, ...rest] = argv;
  if (cmd === 'write-worker-config') {
    const [tier, outPath] = rest;
    if (!tier || !outPath) {
      process.stderr.write('usage: worker-handoff.mjs write-worker-config TIER OUT_PATH\n');
      return 2;
    }
    mkdirSync(dirname(outPath), { recursive: true });
    writeFileSync(outPath, `${JSON.stringify(buildWorkerOpenCodeConfig(tier))}\n`, 'utf8');
    return 0;
  }
  if (cmd === 'failure-sig') {
    const [stage = 'agent', file = ''] = rest;
    const text = file && existsSync(file) ? readFileSync(file, 'utf8') : '';
    process.stdout.write(`${normalizeFailureSignature(stage, text)}\n`);
    return 0;
  }
  if (cmd === 'extract-judge-diag') {
    const [file = '', maxLines = '35', maxChars = '3200'] = rest;
    if (!file || !existsSync(file)) return 0;
    const out = extractJudgeDiagnostics(readFileSync(file, 'utf8'), {
      maxLines: Number(maxLines) || 35,
      maxChars: Number(maxChars) || 3200,
    });
    if (out) process.stdout.write(`${out}\n`);
    return 0;
  }
  if (cmd === 'sign-payload') {
    const [bodyFile] = rest;
    const body = bodyFile ? readFileSync(bodyFile, 'utf8') : readFileSync(0, 'utf8');
    process.stdout.write(`${signBridgePayload(body, process.env.BRIDGE_INTERNAL_SECRET)}\n`);
    return 0;
  }
  if (cmd === 'handoff') {
    const [issueNumber, attempt, tier, reviewsFile = ''] = rest;
    const prReviews = reviewsFile && existsSync(reviewsFile) ? JSON.parse(readFileSync(reviewsFile, 'utf8')) : [];
    process.stdout.write(
      buildHandoffMarkdown({
        issueNumber,
        attempt: Number(attempt) || 1,
        tier: tier || 'primary',
        reason: process.env.DISPATCH_REASON || '',
        diffStat: process.env.PRIOR_DIFF_STAT || '',
        failReason: process.env.PRIOR_FAIL_REASON || '',
        prReviews,
        allowUnchangedPrDiff: process.env.ALLOW_UNCHANGED_PR_DIFF === 'true',
      }),
    );
    return 0;
  }
  if (cmd === 'format-check-runs') {
    const [checkRunsFile = '', prNum = '', headSha = ''] = rest;
    const checkRuns = checkRunsFile && existsSync(checkRunsFile) ? JSON.parse(readFileSync(checkRunsFile, 'utf8')) : [];
    const out = formatFailingCheckRuns(checkRuns, { prNum, headSha });
    if (out) process.stdout.write(`${out}\n`);
    return 0;
  }
  process.stderr.write(
    'usage: worker-handoff.mjs write-worker-config|failure-sig|extract-judge-diag|sign-payload|handoff|format-check-runs ...\n',
  );
  return 2;
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  try {
    process.exitCode = main(process.argv.slice(2));
  } catch (err) {
    process.stderr.write(`${err?.message ?? err}\n`);
    process.exitCode = 1;
  }
}
