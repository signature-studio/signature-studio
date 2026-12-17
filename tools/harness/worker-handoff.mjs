#!/usr/bin/env node
// tools/harness/worker-handoff.mjs
// Compact Harness V3 helper for worker OpenCode config generation (loading full Tier-2 policies from opencode-v3.jsonc),
// failure signature normalization (for BridgeStateDO deadlock halting), sanitized CI check/judge diagnostic excerpts,
// and HMAC report signing.
import { createHash, createHmac } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isAutoMergeCheck, isNonBlockingPreviewCheck, latestCheckRunsByName } from './auto-merge-gate.mjs';
import { REVIEW_BOT_LOGIN, isValidModelRef } from './constants.mjs';

const OPENCODE_POLICY_TEMPLATE_URL = new URL('./opencode-v3.jsonc', import.meta.url);

export function loadTier2Policies() {
  const raw = readFileSync(OPENCODE_POLICY_TEMPLATE_URL, 'utf8');
  const stripped = raw.replace(/^\s*\/\/.*$/gm, '').replace(/,(\s*[}\]])/g, '$1');
  const parsed = JSON.parse(stripped);
  if (!Array.isArray(parsed?.policies) || parsed.policies.length === 0) {
    throw new Error('opencode-v3.jsonc must define non-empty Tier-2 policies');
  }
  const workerPerms = Array.isArray(parsed?.agents?.worker?.permissions)
    ? parsed.agents.worker.permissions
    : [
        { action: 'question', resource: '*', effect: 'deny' },
        { action: 'edit', resource: '.opencode/*', effect: 'deny' },
      ];
  return { policies: parsed.policies, workerPermissions: workerPerms };
}

/** Fail-closed L-113 worker OpenCode config builder (strict primary/slow tier validation + full Tier-2 policies). */
export function buildWorkerOpenCodeConfig(tier, models = {}) {
  if (tier !== 'primary' && tier !== 'slow') {
    throw new Error(`worker-handoff: invalid worker model tier ${JSON.stringify(tier)} (expected "primary" or "slow")`);
  }
  const primary = String(models.primary ?? process.env.OPENCODE_MODEL ?? '').trim();
  if (!isValidModelRef(primary)) {
    throw new Error(`worker-handoff: invalid OPENCODE_MODEL reference: ${JSON.stringify(primary)}`);
  }
  const slow = String(models.slow ?? process.env.OPENCODE_MODEL_SLOW ?? '').trim();
  if (tier === 'slow' && !isValidModelRef(slow)) {
    throw new Error(`worker-handoff: invalid OPENCODE_MODEL_SLOW reference for slow tier: ${JSON.stringify(slow)}`);
  }
  const workerModel = tier === 'slow' ? slow : primary;
  const { policies, workerPermissions } = loadTier2Policies();
  return {
    model: workerModel,
    policies,
    agents: {
      worker: {
        model: workerModel,
        permissions: workerPermissions,
      },
      title: { model: primary },
      summary: { model: primary },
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

export function sanitizeDiagLine(raw = '', maxLineLen = 300) {
  let s = String(raw ?? '')
    .replace(/^\uFEFF/, '')
    .replace(/\r/g, '')
    // oxlint-disable-next-line no-control-regex
    .replace(/\u001b\[[0-9;?]*[ -/]*[@-~]/g, '')
    // oxlint-disable-next-line no-control-regex
    .replace(/\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)/g, '')
    // oxlint-disable-next-line no-control-regex
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '')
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

export function sanitizeCheckText(raw = '', maxLen = 220) {
  return sanitizeDiagLine(raw, 0).replace(/\s+/g, ' ').trim().slice(0, maxLen);
}

export function extractJudgeDiagnostics(rawText = '', { maxLines = 35, maxChars = 3200 } = {}) {
  const text = String(rawText ?? '');
  if (!text.trim()) return '';
  const lines = [];
  for (const rawLine of text.split(/\r?\n/)) {
    const clean = sanitizeDiagLine(rawLine, 300);
    if (clean.trim().length > 0) lines.push(clean);
  }
  if (lines.length === 0) return '';
  const tail = lines.slice(-Math.max(1, maxLines)).join('\n');
  if (tail.length <= maxChars) return tail;
  return `... (truncated)\n${tail.slice(-(maxChars - 20))}`;
}

const FAILING_CONCLUSIONS = new Set([
  'failure',
  'cancelled',
  'timed_out',
  'action_required',
  'startup_failure',
  'stale',
]);

export function formatFailingCheckRuns(
  checkRuns = [],
  { prNum = '', headSha = '', maxRuns = 10, maxChars = 4800 } = {},
) {
  if (!Array.isArray(checkRuns) || checkRuns.length === 0) return '';
  const latest = latestCheckRunsByName(checkRuns);
  const failing = [];
  for (const [name, run] of latest.entries()) {
    if (isAutoMergeCheck(name) || isNonBlockingPreviewCheck(name)) continue;
    if (run?.status !== 'completed') continue;
    const conclusion = String(run?.conclusion ?? '').toLowerCase();
    if (!FAILING_CONCLUSIONS.has(conclusion)) continue;
    failing.push({ name, conclusion, run });
  }
  if (failing.length === 0) return '';
  failing.sort((a, b) => a.name.localeCompare(b.name));
  const shaShort = String(headSha ?? '').slice(0, 12);
  const header = prNum
    ? `Failing CI check runs on PR #${prNum}${shaShort ? ` (${shaShort})` : ''}:`
    : `Failing CI check runs${shaShort ? ` (${shaShort})` : ''}:`;
  const lines = [header];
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
  }
  if (failing.length > maxRuns) {
    lines.push(`- ... (+${failing.length - maxRuns} more failing check runs)`);
  }
  const joined = lines.join('\n');
  return joined.length > maxChars ? `${joined.slice(0, maxChars - 16)}\n... [truncated]` : joined;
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
    ...(reason ? [`- Dispatch reason: \`${sanitizeCheckText(reason, 120)}\``] : []),
    ...(allowUnchangedPrDiff
      ? [
          '- Existing PR diff is clean and up to date; if local checks confirm no defect, exit 0 cleanly without dummy edits.',
        ]
      : []),
  ];
  if (diffStat) {
    sections.push('', '### Existing Branch Diff Stat', '```text', sanitizeDiagLine(diffStat, 2000), '```');
  }
  if (failReason) {
    sections.push(
      '',
      '### Prior Failure Diagnostics',
      extractJudgeDiagnostics(failReason, { maxLines: 45, maxChars: 3500 }),
    );
  }
  const latestCr = [...(Array.isArray(prReviews) ? prReviews : [])]
    .reverse()
    .find((r) => r?.user?.login === REVIEW_BOT_LOGIN && String(r?.state ?? '').toUpperCase() === 'CHANGES_REQUESTED');
  if (latestCr?.body) {
    sections.push(
      '',
      '### Latest oc-pm Review Feedback',
      extractJudgeDiagnostics(latestCr.body, { maxLines: 50, maxChars: 3500 }),
    );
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
