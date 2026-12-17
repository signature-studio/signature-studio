#!/usr/bin/env node
// tools/harness/worker-handoff.mjs
// Harness V3 helper for worker OpenCode config generation (loading full Tier-2 policies from opencode-v3.jsonc),
// failure signature normalization, tiered judge diagnostic extraction, sanitized CI check/job-log summaries,
// trusted human + oc-pm review feedback extraction, structured .handoff.md generation, and HMAC report signing.
import { createHash, createHmac } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  isAutoMergeCheck,
  isNonBlockingPreviewCheck,
  isTrustedHumanActor,
  latestCheckRunsByName,
} from './auto-merge-gate.mjs';
import { REVIEW_BOT_LOGIN, isValidModelRef } from './constants.mjs';

const OPENCODE_POLICY_TEMPLATE_URL = new URL('./opencode-v3.jsonc', import.meta.url);
const ACTIONS_JOB_URL_RE = /^https:\/\/github\.com\/[^/\s]+\/[^/\s]+\/actions\/runs\/\d+\/job\/(\d+)(?:[/?#]|$)/;
const MERGE_GATE_CHECK_RE = /^Merge Gate\b/i;
const LOG_TIMESTAMP_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z\s+/;
const LOG_CONCRETE_FAIL_RE =
  /(?:AssertionError|TypeError|ReferenceError|SyntaxError|RangeError|ERR_ASSERTION|FAIL\s+|✖|panic|panicked at|error\[E\d+\]|judge:|diff-review:|scan:|flags:|engineStop|stopped here|SuspendError)/i;
const LOG_EXIT_ERR_RE = /^##\[error\]|Process completed with exit code [1-9]\d*/i;
const JUDGE_TIER1_FAIL_RE =
  /^(?:judge:|diff-review:|scan:|flags:|error\[E\d+\]|FAIL\b|✖|AssertionError|panic|panicked at|.*(?:engineStop|stopped here|SuspendError|thread \d+ failed|\[err\]))/i;
const JUDGE_DIAG_FAIL_RE =
  /(?:error|fail|failed|violation|blocked|mismatch|missing|exception|panic|assert|exit code [1-9]|rejected|denied|timeout|timed out)/i;
const JUDGE_NOISE_WINDOW_RE =
  /(?:handle 0x[0-9a-f]+\s+lid \d+\s+class "|surface of top-level window lid \d+:|first non-background pixel on a drawing surface\b|window table:\s+\d+ entries\b)/i;
const JUDGE_NOISE_ASSET_LIST_RE = /^(?:copying|unpacking|staged|loaded)\s+\d+\s+(?:files|assets|entries)\b/i;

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

/** Tiered judge diagnostic extractor: filters benign noise and retains earlier high-signal failure lines + tail. */
export function extractJudgeDiagnostics(rawText = '', { maxLines = 35, maxChars = 3200 } = {}) {
  const text = String(rawText ?? '');
  if (!text.trim()) return '';
  const filtered = [];
  for (const rawLine of text.split(/\r?\n/)) {
    const clean = sanitizeDiagLine(rawLine, 300);
    if (!clean.trim()) continue;
    if (JUDGE_NOISE_WINDOW_RE.test(clean) || JUDGE_NOISE_ASSET_LIST_RE.test(clean)) continue;
    filtered.push(clean);
  }
  if (filtered.length === 0) return '';

  const lineCap = Math.max(1, Number(maxLines) || 35);
  const charCap = Math.max(120, Number(maxChars) || 3200);
  let selected = [];
  if (filtered.length <= lineCap) {
    selected = filtered;
  } else {
    const tailCount = Math.min(filtered.length, Math.max(4, Math.floor(lineCap / 6)));
    const tailStart = filtered.length - tailCount;
    const tier1Idx = [];
    const tier2Idx = [];
    const seenLine = new Set();
    for (let i = 0; i < tailStart; i += 1) {
      const l = filtered[i];
      if (seenLine.has(l)) continue;
      if (JUDGE_TIER1_FAIL_RE.test(l.trimStart())) {
        seenLine.add(l);
        tier1Idx.push(i);
      } else if (JUDGE_DIAG_FAIL_RE.test(l)) {
        seenLine.add(l);
        tier2Idx.push(i);
      }
    }
    const maxFail = Math.max(0, lineCap - tailCount);
    const kept1 = tier1Idx.slice(-maxFail);
    const rem = Math.max(0, maxFail - kept1.length);
    const kept2 = rem > 0 ? tier2Idx.slice(-rem) : [];
    const keptIdx = [...kept1, ...kept2].sort((a, b) => a - b);
    selected = [...keptIdx.map((i) => filtered[i]), ...filtered.slice(tailStart)];
  }

  const truncated = selected.length < filtered.length;
  const prefix = truncated ? '... (earlier output truncated)\n' : '';
  const joined = selected.join('\n');
  if (prefix.length + joined.length <= charCap) return `${prefix}${joined}`;
  return `... (truncated)\n${joined.slice(-(charCap - 20))}`;
}

const FAILING_CONCLUSIONS = new Set([
  'failure',
  'cancelled',
  'timed_out',
  'action_required',
  'startup_failure',
  'stale',
]);

export function extractActionJobId(run) {
  const m = ACTIONS_JOB_URL_RE.exec(String(run?.details_url ?? ''));
  return m ? m[1] : '';
}

export function selectFailingActionJobIds(checkRuns = [], maxJobs = 3) {
  if (!Array.isArray(checkRuns) || checkRuns.length === 0 || maxJobs <= 0) return [];
  const latest = latestCheckRunsByName(checkRuns);
  const candidates = [];
  for (const [name, run] of latest.entries()) {
    if (isAutoMergeCheck(name) || isNonBlockingPreviewCheck(name) || MERGE_GATE_CHECK_RE.test(name)) continue;
    if (run?.status !== 'completed') continue;
    if (!FAILING_CONCLUSIONS.has(String(run?.conclusion ?? '').toLowerCase())) continue;
    const id = extractActionJobId(run);
    if (id) candidates.push({ id, name });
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
    if (/^##\[(?:group|endgroup)\]/i.test(line)) continue;
    cleaned.push(line);
  }
  if (cleaned.length === 0) return '';
  const concreteIdx = [];
  const exitIdx = [];
  for (let i = 0; i < cleaned.length; i += 1) {
    if (LOG_CONCRETE_FAIL_RE.test(cleaned[i])) concreteIdx.push(i);
    else if (LOG_EXIT_ERR_RE.test(cleaned[i])) exitIdx.push(i);
  }
  const indices = new Set();
  if (concreteIdx.length > 0) {
    for (const idx of concreteIdx.slice(-3)) {
      for (let j = Math.max(0, idx - 2); j <= Math.min(cleaned.length - 1, idx + 3); j += 1) indices.add(j);
    }
  } else if (exitIdx.length > 0) {
    const last = exitIdx[exitIdx.length - 1];
    for (let j = Math.max(0, last - maxLines + 1); j <= last; j += 1) indices.add(j);
  } else {
    for (let j = Math.max(0, cleaned.length - maxLines); j < cleaned.length; j += 1) indices.add(j);
  }
  const picked = [...indices]
    .sort((a, b) => a - b)
    .slice(-maxLines)
    .map((i) => cleaned[i]);
  const joined = picked.join('\n');
  return joined.length > maxChars ? `${joined.slice(0, maxChars - 16)}\n... [truncated]` : joined;
}

export function formatFailingCheckRuns(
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
  const lookupLog = (id) => {
    if (!id || !jobLogs) return '';
    if (jobLogs instanceof Map) return String(jobLogs.get(id) ?? '');
    if (typeof jobLogs === 'object' && Object.prototype.hasOwnProperty.call(jobLogs, id))
      return String(jobLogs[id] ?? '');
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
      const rawLog = lookupLog(extractActionJobId(item.run));
      if (rawLog) {
        const excerpt = extractFailureLogExcerpt(rawLog, { maxLines: 14, maxChars: 950 });
        if (excerpt) {
          excerptsIncluded += 1;
          lines.push('  Log excerpt:');
          for (const el of excerpt.split('\n')) lines.push(`  > ${el}`);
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

export function extractReviewFeedback(comments = [], prReviews = []) {
  let latestPrFeedback = null;
  if (Array.isArray(prReviews) && prReviews.length > 0) {
    let latestVerdict = null;
    for (const r of prReviews) {
      const login = String(r?.user?.login ?? '');
      if (login !== REVIEW_BOT_LOGIN && !isTrustedHumanActor(r?.user, r?.author_association)) continue;
      const state = String(r?.state ?? '').toUpperCase();
      if (state !== 'APPROVED' && state !== 'CHANGES_REQUESTED') continue;
      if (!latestVerdict || Number(r?.id ?? 0) >= Number(latestVerdict.id ?? 0)) latestVerdict = r;
    }
    if (latestVerdict && String(latestVerdict.state ?? '').toUpperCase() === 'CHANGES_REQUESTED') {
      const cleanedBody = String(latestVerdict.body ?? '')
        .replace(/^<!--\s*harness-v3:llm-review:[^>]*-->\s*/, '')
        .trim();
      if (cleanedBody) {
        latestPrFeedback = {
          author: String(latestVerdict?.user?.login ?? 'pr-reviewer'),
          createdAt: String(latestVerdict?.submitted_at ?? ''),
          excerpt: extractJudgeDiagnostics(cleanedBody, { maxLines: 40, maxChars: 3500 }),
        };
      }
    }
  }
  const out = [];
  for (const c of Array.isArray(comments) ? comments : []) {
    const body = String(c?.body ?? '').trim();
    if (!body) continue;
    if (!isTrustedHumanActor(c?.user, c?.author_association)) continue;
    if (body.startsWith('<!-- project-bridge:') || body.startsWith('<!-- harness-v3:')) continue;
    out.push({
      author: String(c?.user?.login ?? 'reviewer'),
      createdAt: String(c?.created_at ?? ''),
      excerpt: extractJudgeDiagnostics(body, { maxLines: 20, maxChars: 1500 }),
    });
  }
  if (latestPrFeedback) out.push(latestPrFeedback);
  return out.slice(-5);
}

export function buildHandoffMarkdown({
  issueNumber,
  attempt = 1,
  tier = 'primary',
  reason = '',
  priorSummary = '',
  diffStat = '',
  failReason = '',
  comments = [],
  prReviews = [],
  allowUnchangedPrDiff = false,
} = {}) {
  const feedback = extractReviewFeedback(comments, prReviews);
  const feedbackBlocks = feedback.map(
    (f) => `### Feedback from @${f.author}${f.createdAt ? ` (${f.createdAt})` : ''}\n${f.excerpt}`,
  );
  const priorNotes = [priorSummary ? String(priorSummary).trim() : '', ...feedbackBlocks].filter(Boolean).join('\n\n');

  const lines = [
    `# Structured Handoff — Issue #${issueNumber} (Attempt ${attempt}, tier: ${tier})`,
    '',
    'Read this BEFORE editing any files. Do NOT repeat previously failed hypotheses.',
    'Budget rule: If running on last-resort `OPENCODE_MODEL_SLOW` (`slow` tier), resolve the exact root cause in minimal turns and commit cleanly (single-shot cap).',
    ...(reason ? [`- Dispatch reason: \`${sanitizeCheckText(reason, 120)}\``] : []),
    '',
    '## Failure Summary from Previous Attempt',
    failReason ? extractJudgeDiagnostics(failReason, { maxLines: 45, maxChars: 5500 }) : '(none recorded)',
    '',
    '## Prior Diff Stat on Branch',
    '```text',
    diffStat ? sanitizeDiagLine(diffStat, 2000) : '(no prior commits on PR branch)',
    '```',
    '',
    '## Prior Attempt Notes / Review Feedback',
    priorNotes ? priorNotes.slice(0, 8000) : '(first retry)',
    '',
    '## Mandatory Rules for This Attempt',
    '1. Address the root cause directly; do NOT weaken tests, add `expectFail`/`expectStop`, or move goalposts.',
    '2. Keep changes strictly inside Issue scope and Non-Goals/Invariants (do NOT remove OPFS File->Open or unrelated UX).',
    '3. Commit clean incremental work to the PR branch; do NOT push directly to `main`.',
    '4. If blocked on a deeper architectural defect outside Issue scope, document exact verified file paths and failure evidence so PM prerequisite decomposition can split out the blocker cleanly.',
    ...(allowUnchangedPrDiff
      ? [
          '5. CI-rerun note: fix and commit any real bug, or if local verification confirms the CI failure was purely transient jitter on an already-approved PR diff, leave a clean working tree and exit `0` so the harness runs full `judge` and pushes a fresh CI run without dummy edits.',
        ]
      : []),
    '',
  ];
  return `${lines.join('\n')}`;
}

function loadJobLogsFromDir(dirPath, checkRuns) {
  if (!dirPath || !existsSync(dirPath)) return null;
  const map = new Map();
  for (const item of selectFailingActionJobIds(checkRuns, 10)) {
    const file = join(dirPath, `${item.id}.log`);
    if (existsSync(file)) map.set(item.id, readFileSync(file, 'utf8'));
  }
  return map.size > 0 ? map : null;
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
  if (cmd === 'select-failing-jobs') {
    const [checkRunsFile = '', maxJobsRaw = '3'] = rest;
    const checkRuns = checkRunsFile && existsSync(checkRunsFile) ? JSON.parse(readFileSync(checkRunsFile, 'utf8')) : [];
    for (const item of selectFailingActionJobIds(checkRuns, Number(maxJobsRaw) || 3)) {
      process.stdout.write(`${item.id}\n`);
    }
    return 0;
  }
  if (cmd === 'handoff') {
    const [issueNumber, attempt, tier, reviewsFile = '', commentsFile = ''] = rest;
    const prReviews = reviewsFile && existsSync(reviewsFile) ? JSON.parse(readFileSync(reviewsFile, 'utf8')) : [];
    const comments = commentsFile && existsSync(commentsFile) ? JSON.parse(readFileSync(commentsFile, 'utf8')) : [];
    process.stdout.write(
      buildHandoffMarkdown({
        issueNumber,
        attempt: Number(attempt) || 1,
        tier: tier || 'primary',
        reason: process.env.DISPATCH_REASON || '',
        priorSummary: process.env.PRIOR_ATTEMPT_SUMMARY || '',
        diffStat: process.env.PRIOR_DIFF_STAT || '',
        failReason: process.env.PRIOR_FAIL_REASON || '',
        comments,
        prReviews,
        allowUnchangedPrDiff: process.env.ALLOW_UNCHANGED_PR_DIFF === 'true',
      }),
    );
    return 0;
  }
  if (cmd === 'format-check-runs') {
    const [checkRunsFile = '', prNum = '', headSha = '', jobLogsDir = ''] = rest;
    const checkRuns = checkRunsFile && existsSync(checkRunsFile) ? JSON.parse(readFileSync(checkRunsFile, 'utf8')) : [];
    const jobLogs = loadJobLogsFromDir(jobLogsDir, checkRuns);
    const out = formatFailingCheckRuns(checkRuns, { prNum, headSha, jobLogs });
    if (out) process.stdout.write(`${out}\n`);
    return 0;
  }
  process.stderr.write(
    'usage: worker-handoff.mjs write-worker-config|failure-sig|extract-judge-diag|sign-payload|select-failing-jobs|handoff|format-check-runs ...\n',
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
