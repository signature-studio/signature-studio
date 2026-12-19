#!/usr/bin/env node
// tools/harness/worker-handoff.mjs
// Harness V3 helper for worker OpenCode config generation (loading full Tier-2 policies from opencode-v3.jsonc),
// failure signature normalization, V2-faithful tiered judge diagnostic extraction (tier-ordered char budget eviction,
// benign boot/window/asset filtering, crash/act1-net/regs dedup), section-aware PR review & mirror comment feedback,
// failed-attempt summary extraction, sanitized CI check/job-log summaries, .handoff.md generation, and HMAC signing.
import { createHash, createHmac } from 'node:crypto';
import { closeSync, existsSync, lstatSync, mkdirSync, openSync, readFileSync, readSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  isAutoMergeCheck,
  isNonBlockingPreviewCheck,
  isTrustedHumanActor,
  latestCheckRunsByName,
} from './auto-merge-gate.mjs';
import { BRIDGE_BOT_LOGIN, REVIEW_BOT_LOGIN, WORKER_BOT_LOGIN, isValidModelRef } from './constants.mjs';

export const LLM_REVIEW_CHANGES_REQUESTED_MARKER = '<!-- harness-v3:llm-review:changes-requested -->';
const BRIDGE_DISPATCH_MARKER_RE = /^<!-- harness-v3:dispatch (\{[^\r\n]*\}) -->/;
const WORKER_REPORT_MARKER_RE = /^<!--\s*harness-v3:report\s+(\{[^\n]*\})\s*-->\s*/;
const CODEQL_BLOCKED_MARKER_RE = /^<!--\s*harness-v3:codeql-blocked\s+pr=#([1-9]\d*)\s+sha=([0-9a-f]{40})\s*-->\s*/i;

const MERGE_CONFLICT_RESET_REASONS = new Set([
  'operator-sendback',
  'unblocked',
  'unblocked-retry',
  'operator-reset',
  'moved-to-ready',
]);
const MERGE_CONFLICT_RETRY_PREFIXES = ['worker-', 'stale-lease-', 'pm-failed'];

export function parseBridgeWorkerDispatch(body = '') {
  const firstLine = String(body ?? '')
    .split('\n', 1)[0]
    .replace(/\r$/, '')
    .trimStart();
  const m = BRIDGE_DISPATCH_MARKER_RE.exec(firstLine);
  if (!m) return null;
  try {
    const parsed = JSON.parse(m[1]);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed) || parsed.target !== 'worker') return null;
    return {
      issue: typeof parsed.issue === 'number' ? parsed.issue : null,
      attempt: typeof parsed.attempt === 'number' ? parsed.attempt : null,
      modelTier: typeof parsed.model_tier === 'string' ? parsed.model_tier : null,
      reason: typeof parsed.reason === 'string' ? parsed.reason : '',
      idempotencyKey: typeof parsed.idempotency_key === 'string' ? parsed.idempotency_key : '',
    };
  } catch {
    return null;
  }
}

const OPENCODE_POLICY_TEMPLATE_URL = new URL('./opencode-v3.jsonc', import.meta.url);
const ACTIONS_JOB_URL_RE = /^https:\/\/github\.com\/[^/\s]+\/[^/\s]+\/actions\/runs\/\d+\/job\/(\d+)(?:[/?#]|$)/;
const MERGE_GATE_CHECK_RE = /^Merge Gate\b/i;
const LOG_TIMESTAMP_RE = /^\uFEFF?\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z\s?/;
const LOG_NOISE_LINE_RE =
  /^(?:##\[(?:group|endgroup|debug|command|start-action|end-action)(?:\]|\s)|Post job cleanup\b|Cleaning up orphan processes\b|Complete job name:|Shell:\s|Run actions\/|Evaluating:|Waiting for all )/i;
const LOG_META_GROUP_RE =
  /^##\[group\](?:Runner Image Provisioner|Operating System|Runner Image|GITHUB_TOKEN Permissions)\b/i;
const LOG_RUN_GROUP_RE = /^##\[group\]Run\s+/i;
const LOG_ACTION_RUN_GROUP_RE = /^##\[group\]Run\s+(?:[A-Za-z0-9_.-]+\/[A-Za-z0-9_./-]+@\S+|\.\/\S+)/i;
const LOG_GROUP_META_MARKER_RE = /^(?:with:|shell:\s)/i;
const LOG_CONCRETE_FAIL_RE =
  /(?:^Diff in .+:\d+:|^error(?:\[E\d+\])?:\s+(?!null\b|none\b|false\b|0\b)|^[×✖]\s+\S|(?<![-_])\b(?:FAIL|FAILED)\b(?![-_])|\b(?:ok false|not ok \d+|AssertionError|ERR_ASSERTION|FATAL:|panicked at|timed out|did not reach engine-idle|error\[E\d+\]|error TS\d+|SyntaxError:|TypeError:|ReferenceError:|RangeError:|UnhandledPromiseRejection|ECONNREFUSED|ENOENT:|Format issues found|Found [1-9]\d* warnings? and \d+ errors?|Found \d+ warnings? and [1-9]\d* errors?|Found [1-9]\d* errors?|SuspendError)|judge:|diff-review:|scan:|flags:|engine stop:|== stop:|abort kind:|guest stack at rsp\b)/i;
const LOG_EXIT_ERR_RE = /^##\[error\]|Process completed with exit code [1-9]/i;

// V2-faithful benign window & boot telemetry filters (model-router.mjs:706-722).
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

// V2-faithful Tier-1 structural crash/failure classifier (model-router.mjs:724-725):
// Explicitly covers per-plugin crash addresses (engine stop:, == stop:, abort kind:, guest stack at rsp, runtime message:)
// and NEVER classifies generic `[err]` chatter as Tier-1 (generic `[err]` stays Tier-2 in JUDGE_DIAG_FAIL_RE).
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
const DIFF_REVIEW_PASS_RE = /##\s*Harness V3 Independent Diff Review:\s*PASS\b/i;
const DIFF_REVIEW_NON_PASS_RE = /\b(?:BLOCKED|FAIL|VIOLATION)\b/i;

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

export function loadTier2Policies() {
  const raw = readFileSync(OPENCODE_POLICY_TEMPLATE_URL, 'utf8');
  const stripped = raw.replace(/^\s*\/\/.*$/gm, '');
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

/**
 * V2-faithful tiered judge diagnostic extractor (model-router.mjs:782-890):
 * - Filters benign window/boot telemetry and multi-requested asset lists.
 * - Deduplicates repeated engine stop / act1-net / regs lines (keeping latest occurrence).
 * - Prioritizes tail (tier 0) -> structural crash/failure lines (tier 1) -> supporting [err] lines (tier 2)
 *   for BOTH line cap AND character cap eviction, then restores chronological order.
 */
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
    for (let i = 0; i < tailStart; i += 1) {
      const l = filtered[i];
      const trimmed = l.trimStart();
      if (JUDGE_DIAG_FAIL_RE.test(trimmed)) {
        const stopKey = engineStopDedupeKey(trimmed);
        const key = stopKey ?? act1NetDedupeKey(trimmed) ?? (JUDGE_REGS_KEY_RE.test(trimmed) ? '[err] fle: regs' : l);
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
    const keptTier1 = tier1Indices.length > maxFailBeforeTail ? tier1Indices.slice(-maxFailBeforeTail) : tier1Indices;
    const rem = Math.max(0, maxFailBeforeTail - keptTier1.length);
    const keptTier2 = rem === 0 ? [] : tier2Indices.length > rem ? tier2Indices.slice(-rem) : tier2Indices;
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
  // Reserve char budget in strict priority order: tail (0) -> Tier-1 crash/failure (1) -> Tier-2 [err] (2), newest first.
  for (const tier of [0, 1, 2]) {
    for (let i = selectedEntries.length - 1; i >= 0; i -= 1) {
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
  const lines = String(text ?? '')
    .replace(/\r/g, '')
    .trim()
    .split('\n');
  if (lines.length >= 2 && lines[0].trim().startsWith('```') && /^```\s*$/.test(lines[lines.length - 1].trim())) {
    return lines.slice(1, -1).join('\n');
  }
  return lines.join('\n');
}

/** Section-aware PR review excerpt preserving `### Blocking Findings` even after long summaries (model-router.mjs:614-635). */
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

/** Section-aware attempt failure excerpt preserving header, `### judge.txt`, and non-PASS `### diff-review.md` (model-router.mjs:900-979). */
export function formatAttemptFailureExcerpt(body = '', { maxLines = 28, maxChars = 2400 } = {}) {
  const raw = String(body ?? '')
    .replace(/\r/g, '')
    .trim();
  if (!raw) return '';
  const lineCap = Math.max(4, Number(maxLines) || 28);
  const charCap = Math.max(200, Number(maxChars) || 2400);

  if (/^Failing CI check runs\b/i.test(raw)) {
    const lines = raw.split('\n').slice(0, lineCap).join('\n');
    return lines.length <= charCap ? lines : `${lines.slice(0, charCap - 16)}\n... [truncated]`;
  }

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
      if (diffDiag) diffBlock = `### diff-review.md\n\`\`\`text\n${diffDiag}\n\`\`\``;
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
    if (judgeDiag) judgeBlock = `### judge.txt\n\`\`\`text\n${judgeDiag}\n\`\`\``;
  }

  return [header, judgeBlock, diffBlock].filter(Boolean).join('\n\n');
}

function parseWorkerReport(body = '') {
  const m = WORKER_REPORT_MARKER_RE.exec(body);
  if (!m) return null;
  try {
    const parsed = JSON.parse(m[1]);
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

function parseWorkerReportEvent(body = '') {
  const parsed = parseWorkerReport(body);
  return typeof parsed?.event === 'string' ? parsed.event : null;
}

function isFailedWorkerComment(body = '') {
  return parseWorkerReportEvent(body) === 'worker.failed';
}

export function analyzeMergeConflictHistory(comments = []) {
  let conflictRetries = 0;
  let activeMergeConflict = false;
  let mergeConflictCycle = false;
  if (Array.isArray(comments)) {
    for (const c of comments) {
      const body = typeof c?.body === 'string' ? c.body : '';
      const login = String(c?.user?.login ?? '');
      if (login === BRIDGE_BOT_LOGIN) {
        const dispatch = parseBridgeWorkerDispatch(body);
        if (!dispatch) continue;
        const { reason } = dispatch;
        if (MERGE_CONFLICT_RESET_REASONS.has(reason)) {
          conflictRetries = 0;
          activeMergeConflict = false;
          mergeConflictCycle = false;
          continue;
        }
        if (reason === 'merge-conflict') {
          conflictRetries += 1;
          activeMergeConflict = true;
          mergeConflictCycle = true;
          continue;
        }
        if (
          reason === 'ci-failure' ||
          reason === 'ci-failure-slow' ||
          reason === 'review-sendback' ||
          reason === 'review-sendback-slow'
        ) {
          activeMergeConflict = false;
          mergeConflictCycle = false;
          continue;
        }
        activeMergeConflict = false;
        const preservesCycle = MERGE_CONFLICT_RETRY_PREFIXES.some((p) => reason.startsWith(p));
        if (!preservesCycle) mergeConflictCycle = false;
        continue;
      }
      if (login === WORKER_BOT_LOGIN) {
        const ev = parseWorkerReportEvent(body);
        if (ev === 'worker.pr_opened') {
          conflictRetries = 0;
          activeMergeConflict = false;
          mergeConflictCycle = false;
          continue;
        }
        if (ev === 'worker.failed') {
          activeMergeConflict = false;
          continue;
        }
      }
      if (login === REVIEW_BOT_LOGIN && body.trim().startsWith(LLM_REVIEW_CHANGES_REQUESTED_MARKER)) {
        mergeConflictCycle = false;
      }
    }
  }
  return { conflictRetries, activeMergeConflict, mergeConflictCycle };
}

export function inspectPrReviewVerdicts(prReviews = [], headSha = '') {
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

export function extractActiveCodeQlBlocked(comments = [], headSha = '') {
  if (!Array.isArray(comments)) return null;
  const expectedHeadSha = typeof headSha === 'string' ? headSha.trim().toLowerCase() : '';
  let latestPrSha = '';
  let active = null;
  for (let i = 0; i < comments.length; i += 1) {
    const c = comments[i];
    const login = String(c?.user?.login ?? '');
    if (login !== WORKER_BOT_LOGIN) continue;
    const body = typeof c?.body === 'string' ? c.body.trim() : '';
    if (!body) continue;
    const report = parseWorkerReport(body);
    const ev = typeof report?.event === 'string' ? report.event : null;
    if (ev === 'worker.pr_opened') {
      active = null;
      latestPrSha = typeof report?.head_sha === 'string' ? report.head_sha.trim().toLowerCase() : '';
      continue;
    }
    if (ev === 'worker.failed' && active) {
      active = { ...active, supersededByFailure: true };
      continue;
    }
    const m = CODEQL_BLOCKED_MARKER_RE.exec(body);
    if (!m) continue;
    const markerSha = m[2].toLowerCase();
    if (latestPrSha && markerSha !== latestPrSha) continue;
    if (expectedHeadSha && markerSha !== expectedHeadSha) continue;
    const detail = body.slice(m[0].length).trim();
    if (!detail) continue;
    const sanitizedExcerpt = detail
      .split('\n')
      .slice(0, 20)
      .map((line) => sanitizeCheckText(line, 240))
      .filter(Boolean)
      .join('\n')
      .slice(0, 1500);
    if (!sanitizedExcerpt) continue;
    active = {
      prNumber: Number(m[1]),
      headSha: markerSha,
      createdAt: String(c?.created_at ?? ''),
      excerpt: sanitizedExcerpt,
      supersededByFailure: false,
    };
  }
  return active;
}

export function isCleanMergeEligible(comments = [], prReviews = [], checkRuns = []) {
  const history = analyzeMergeConflictHistory(comments);
  if (!history.activeMergeConflict || history.conflictRetries > 1) return false;
  if (inspectPrReviewVerdicts(prReviews).hasPendingChangesRequested) return false;
  if (extractReviewFeedback(comments, prReviews).length > 0) return false;
  if (extractActiveCodeQlBlocked(comments)) return false;
  if (formatFailingCheckRuns(checkRuns)) return false;
  return true;
}

export function isUpToDateMergeConflictRecovery(comments = [], prReviews = [], checkRuns = [], headSha = '') {
  const history = analyzeMergeConflictHistory(comments);
  if (!history.mergeConflictCycle) return false;
  const verdicts = inspectPrReviewVerdicts(prReviews, headSha);
  if (!verdicts.hasApproved || verdicts.hasPendingChangesRequested) return false;
  if (extractReviewFeedback(comments, prReviews).length > 0) return false;
  if (extractActiveCodeQlBlocked(comments, headSha)) return false;
  if (formatFailingCheckRuns(checkRuns)) return false;
  return true;
}

export function isCiRerunEligible(comments = [], prReviews = [], checkRuns = []) {
  if (inspectPrReviewVerdicts(prReviews).hasPendingChangesRequested) return false;
  if (extractReviewFeedback(comments, prReviews).length > 0) return false;
  if (extractActiveCodeQlBlocked(comments)) return false;
  if (!formatFailingCheckRuns(checkRuns)) return false;
  return true;
}

export function shouldGenerateHandoff(comments = [], prReviews = []) {
  return (
    extractReviewFeedback(comments, prReviews).length > 0 ||
    extractFailedSummaries(comments).length > 0 ||
    Boolean(extractActiveCodeQlBlocked(comments))
  );
}

/** Extracts up to the 3 most recent failed worker attempt summaries from Issue comments (model-router.mjs:981-995). */
export function extractFailedSummaries(comments = []) {
  if (!Array.isArray(comments)) return [];
  const out = [];
  for (const c of comments) {
    const body = typeof c?.body === 'string' ? c.body.trim() : '';
    const login = String(c?.user?.login ?? '');
    if (login !== WORKER_BOT_LOGIN || !isFailedWorkerComment(body)) continue;
    const cleaned = body.replace(WORKER_REPORT_MARKER_RE, '').trim();
    const excerpt = formatAttemptFailureExcerpt(cleaned);
    if (!excerpt) continue;
    out.push({
      createdAt: String(c?.created_at ?? ''),
      excerpt,
    });
  }
  return out.slice(-3);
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
  for (let i = 0; i < cleaned.length; i += 1) {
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
      for (let i = start; i <= end; i += 1) selectedIndices.push(i);
    }
    if (selectedIndices.length > maxLines) {
      selectedIndices = selectedIndices.slice(-maxLines);
    }
  } else if (lastExitErr >= 0) {
    const start = Math.max(0, lastExitErr - (maxLines - 1));
    for (let i = start; i <= lastExitErr; i += 1) selectedIndices.push(i);
  } else {
    const start = Math.max(0, cleaned.length - maxLines);
    for (let i = start; i < cleaned.length; i += 1) selectedIndices.push(i);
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

/**
 * Extracts trusted PR review feedback (using section-aware formatPrReviewExcerpt so ### Blocking Findings survives),
 * first-20-line excerpts of trusted human comments, and REVIEW_BOT_LOGIN issue-comment mirrors when no usable PR verdict exists.
 */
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
      if (!latestVerdict || Number(r?.id ?? 0) >= Number(latestVerdict.id ?? 0)) latestVerdict = r;
    }
    if (latestVerdict) {
      latestPrVerdictState = String(latestVerdict.state ?? '').toUpperCase();
      if (latestPrVerdictState === 'CHANGES_REQUESTED') {
        const cleanedBody = String(latestVerdict.body ?? '')
          .replace(/^<!--\s*harness-v3:llm-review:[^>]*-->\s*/, '')
          .trim();
        if (cleanedBody) {
          latestPrFeedback = {
            author: String(latestVerdict?.user?.login ?? 'pr-reviewer'),
            createdAt: String(latestVerdict?.submitted_at ?? ''),
            excerpt: formatPrReviewExcerpt(cleanedBody),
          };
        }
      }
    }
  }
  const out = [];
  for (const c of Array.isArray(comments) ? comments : []) {
    const body = typeof c?.body === 'string' ? c.body.trim() : '';
    if (!body) continue;
    const login = String(c?.user?.login ?? '');
    const isLlmChangesRequested = login === REVIEW_BOT_LOGIN && body.startsWith(LLM_REVIEW_CHANGES_REQUESTED_MARKER);
    if (isLlmChangesRequested && (latestPrFeedback || latestPrVerdictState === 'APPROVED')) continue;
    if (!isLlmChangesRequested && !isTrustedHumanActor(c?.user, c?.author_association)) continue;
    if (!isLlmChangesRequested && (body.startsWith('<!-- project-bridge:') || body.startsWith('<!-- harness-v3:'))) {
      continue;
    }
    const cleanedBody = isLlmChangesRequested ? body.slice(LLM_REVIEW_CHANGES_REQUESTED_MARKER.length).trim() : body;
    if (!cleanedBody) continue;
    out.push({
      author: login || 'reviewer',
      createdAt: String(c?.created_at ?? ''),
      excerpt: isLlmChangesRequested
        ? formatPrReviewExcerpt(cleanedBody, 20, 1500)
        : cleanedBody.split('\n').slice(0, 20).join('\n').slice(0, 1500),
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
  // Reverse feedback to newest-first so the latest blocking PR review survives 8,000-char truncation (matching V2).
  const feedback = extractReviewFeedback(comments, prReviews).reverse();
  const failedSummaries = extractFailedSummaries(comments);
  const activeCodeQlBlocked = extractActiveCodeQlBlocked(comments);
  const codeQlBlocks = activeCodeQlBlocked
    ? [
        `### CodeQL Ruleset Block on PR #${activeCodeQlBlocked.prNumber}${activeCodeQlBlocked.createdAt ? ` (${activeCodeQlBlocked.createdAt})` : ''}\n${activeCodeQlBlocked.excerpt}`,
      ]
    : [];
  const feedbackBlocks = feedback.map(
    (f) => `### Feedback from @${f.author}${f.createdAt ? ` (${f.createdAt})` : ''}\n${f.excerpt}`,
  );
  const failedBlocks = failedSummaries.map(
    (f) => `### Prior Failed Attempt${f.createdAt ? ` (${f.createdAt})` : ''}\n${f.excerpt}`,
  );
  const effectiveFailureSummary = failReason
    ? formatAttemptFailureExcerpt(failReason, { maxLines: 45, maxChars: 5500 })
    : activeCodeQlBlocked && !activeCodeQlBlocked.supersededByFailure
      ? activeCodeQlBlocked.excerpt
      : failedSummaries.length > 0
        ? failedSummaries[failedSummaries.length - 1].excerpt
        : activeCodeQlBlocked
          ? activeCodeQlBlocked.excerpt
          : '(none recorded)';
  const priorNotes = [
    priorSummary ? String(priorSummary).trim() : '',
    ...codeQlBlocks,
    ...feedbackBlocks,
    ...failedBlocks,
  ]
    .filter(Boolean)
    .join('\n\n');

  const lines = [
    `# Structured Handoff — Issue #${issueNumber} (Attempt ${attempt}, tier: ${tier})`,
    '',
    'Read this BEFORE editing any files. Do NOT repeat previously failed hypotheses.',
    'Budget rule: If running on last-resort `OPENCODE_MODEL_SLOW` (`slow` tier), resolve the exact root cause in minimal turns and commit cleanly (single-shot cap).',
    ...(reason ? [`- Dispatch reason: \`${sanitizeCheckText(reason, 120)}\``] : []),
    '',
    '## Failure Summary from Previous Attempt',
    effectiveFailureSummary,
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
    const file = resolve(dirPath, `${item.id}.log`);
    if (existsSync(file)) map.set(item.id, readFileSync(file, 'utf8'));
  }
  return map.size > 0 ? map : null;
}

function readJsonArg(filePath, fallback) {
  if (!filePath || filePath === '-') return fallback;
  return JSON.parse(readFileSync(filePath, 'utf8'));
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
    const text = file && file !== '-' ? readFileSync(file, 'utf8') : '';
    process.stdout.write(`${normalizeFailureSignature(stage, text)}\n`);
    return 0;
  }
  if (cmd === 'extract-judge-diag') {
    const [filePath = '', maxLines = '35', maxChars = '3200'] = rest;
    if (!filePath || !existsSync(filePath)) return 0;
    // Refuse symlinks and non-regular files (prevents leaking arbitrary host files via symlinked judge.txt)
    // and bound reads to the last 512 KiB.
    const st = lstatSync(filePath);
    if (!st.isFile()) return 0;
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
    const out = extractJudgeDiagnostics(raw, {
      maxLines: Math.max(1, Number(maxLines) || 35),
      maxChars: Math.max(120, Number(maxChars) || 3200),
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
    const checkRuns = readJsonArg(checkRunsFile, []);
    for (const item of selectFailingActionJobIds(checkRuns, Number(maxJobsRaw) || 3)) {
      process.stdout.write(`${item.id}\n`);
    }
    return 0;
  }
  if (cmd === 'handoff') {
    const [issueNumber, attempt, tier, commentsFile = '', reviewsFile = ''] = rest;
    const comments = readJsonArg(commentsFile, []);
    const prReviews = readJsonArg(reviewsFile, []);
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
    const checkRuns = readJsonArg(checkRunsFile, []);
    const jobLogs = loadJobLogsFromDir(jobLogsDir, checkRuns);
    const out = formatFailingCheckRuns(checkRuns, { prNum, headSha, jobLogs });
    if (out) process.stdout.write(`${out}\n`);
    return 0;
  }
  if (cmd === 'check-clean-merge') {
    const [commentsFile = '', reviewsFile = '', checkRunsFile = ''] = rest;
    const comments = readJsonArg(commentsFile, []);
    const prReviews = readJsonArg(reviewsFile, []);
    const checkRuns = readJsonArg(checkRunsFile, []);
    process.stdout.write(`${isCleanMergeEligible(comments, prReviews, checkRuns)}\n`);
    return 0;
  }
  if (cmd === 'check-up-to-date-merge-recovery') {
    const [commentsFile = '', reviewsFile = '', checkRunsFile = '', headSha = ''] = rest;
    const comments = readJsonArg(commentsFile, []);
    const prReviews = readJsonArg(reviewsFile, []);
    const checkRuns = readJsonArg(checkRunsFile, []);
    process.stdout.write(`${isUpToDateMergeConflictRecovery(comments, prReviews, checkRuns, headSha)}\n`);
    return 0;
  }
  if (cmd === 'check-ci-rerun-eligible') {
    const [commentsFile = '', reviewsFile = '', checkRunsFile = ''] = rest;
    const comments = readJsonArg(commentsFile, []);
    const prReviews = readJsonArg(reviewsFile, []);
    const checkRuns = readJsonArg(checkRunsFile, []);
    process.stdout.write(`${isCiRerunEligible(comments, prReviews, checkRuns)}\n`);
    return 0;
  }
  if (cmd === 'should-handoff') {
    const [commentsFile = '', reviewsFile = ''] = rest;
    const comments = readJsonArg(commentsFile, []);
    const prReviews = readJsonArg(reviewsFile, []);
    process.stdout.write(`${shouldGenerateHandoff(comments, prReviews)}\n`);
    return 0;
  }
  process.stderr.write(
    'usage: worker-handoff.mjs write-worker-config|failure-sig|extract-judge-diag|sign-payload|select-failing-jobs|handoff|format-check-runs|check-clean-merge|check-up-to-date-merge-recovery|check-ci-rerun-eligible|should-handoff ...\n',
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
