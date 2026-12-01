#!/usr/bin/env node
// tools/harness-v2/llm-review.mjs build-prompt | parse
// Stateless LLM Pull Request code reviewer parser, validator, and prompt builder.
// Enforces fail-closed verdict parsing so malformed output or any blocking finding never approves a PR.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const REVIEW_MARKER_PREFIX = '<!-- harness-v2:llm-review:';
export const MAX_DIFF_CHARS = 160000;
export const MAX_ISSUE_CHARS = 6000;
export const MAX_DISPLAY_FINDINGS = 20;

export function buildReadOnlyOpenCodeConfig(agentName, model) {
  return {
    model,
    policies: [
      { action: 'tool.use', resource: 'shell:*', effect: 'deny' },
      { action: 'tool.use', resource: 'bash*', effect: 'deny' },
      { action: 'tool.use', resource: 'webfetch*', effect: 'deny' },
      { action: 'websearch.use', resource: '*', effect: 'deny' },
      { action: 'mcp.use', resource: '*', effect: 'deny' },
      { action: 'skill.use', resource: '*', effect: 'deny' },
      { action: 'plugin.use', resource: '*', effect: 'deny' },
    ],
    agents: {
      [agentName]: {
        model,
        permissions: [
          { action: 'edit', resource: '*', effect: 'deny' },
          { action: 'bash', resource: '*', effect: 'deny' },
          { action: 'webfetch', resource: '*', effect: 'deny' },
          { action: 'websearch', resource: '*', effect: 'deny' },
          { action: 'question', resource: '*', effect: 'deny' },
          { action: 'task', resource: '*', effect: 'deny' },
          { action: 'external_directory', resource: '*', effect: 'deny' },
          { action: 'todowrite', resource: '*', effect: 'deny' },
          { action: 'skill', resource: '*', effect: 'deny' },
        ],
      },
      title: { model },
      summary: { model },
    },
  };
}

export function extractLinkedIssueNumber(pr = {}) {
  const body = String(pr.body ?? '');
  const closeMatch = /\b(?:closes|fixes|resolves)\s+#(\d+)\b/i.exec(body);
  if (closeMatch) return Number(closeMatch[1]);
  const headRef = String(pr.head?.ref ?? pr.headRefName ?? '');
  const branchMatch = /^agent\/issue-(\d+)$/.exec(headRef);
  if (branchMatch) return Number(branchMatch[1]);
  return null;
}

export function extractJsonBlock(rawText) {
  const text = String(rawText ?? '').trim();
  if (!text) return null;
  const fenced = [...text.matchAll(/```(?:json)?\s*\n([\s\S]*?)```/gi)];
  for (let i = fenced.length - 1; i >= 0; i--) {
    try {
      return JSON.parse(fenced[i][1].trim());
    } catch {
      /* continue searching earlier blocks */
    }
  }
  const first = text.indexOf('{');
  const last = text.lastIndexOf('}');
  if (first >= 0 && last > first) {
    try {
      return JSON.parse(text.slice(first, last + 1));
    } catch {
      return null;
    }
  }
  return null;
}

export function validateReviewVerdict(raw, { truncated = false } = {}) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, error: 'review output must be a JSON object' };
  }
  const rawVerdict = String(raw.verdict ?? '').trim().toUpperCase();
  if (rawVerdict !== 'APPROVE' && rawVerdict !== 'REQUEST_CHANGES') {
    return { ok: false, error: `invalid verdict: ${JSON.stringify(raw.verdict)}` };
  }
  const summary = String(raw.summary ?? '').trim();
  if (!summary) {
    return { ok: false, error: 'summary must be a non-empty string' };
  }
  const rawFindings = Array.isArray(raw.findings) ? raw.findings : [];
  const blocking = [];
  const nits = [];
  for (const item of rawFindings) {
    if (typeof item === 'string') {
      const msg = item.trim();
      if (msg) blocking.push({ severity: 'blocking', file: '(general)', message: msg.slice(0, 500) });
      continue;
    }
    if (!item || typeof item !== 'object') {
      blocking.push({ severity: 'blocking', file: '(general)', message: '(malformed finding entry)' });
      continue;
    }
    const sev = String(item.severity ?? '').trim().toLowerCase();
    const severity = sev === 'nit' ? 'nit' : 'blocking';
    const file = String(item.file ?? '(general)').trim() || '(general)';
    const message = String(item.message ?? '').trim();
    if (!message) {
      if (severity === 'blocking') {
        blocking.push({ severity: 'blocking', file, message: '(blocking finding without detail)' });
      }
      continue;
    }
    const entry = { severity, file, message: message.slice(0, 500) };
    if (severity === 'blocking') blocking.push(entry);
    else nits.push(entry);
  }
  if (truncated && rawVerdict === 'APPROVE' && blocking.length === 0) {
    blocking.push({
      severity: 'blocking',
      file: '(diff)',
      message: `PR diff exceeded ${MAX_DIFF_CHARS} characters and was truncated; refusing automated APPROVE on partially inspected diff.`,
    });
  }
  const hasBlocking = blocking.length > 0;
  const verdict = hasBlocking ? 'REQUEST_CHANGES' : rawVerdict;
  const displayBlocking = blocking.slice(0, MAX_DISPLAY_FINDINGS);
  if (blocking.length > MAX_DISPLAY_FINDINGS) {
    displayBlocking[MAX_DISPLAY_FINDINGS - 1] = {
      severity: 'blocking',
      file: '(summary)',
      message: `${blocking.length - MAX_DISPLAY_FINDINGS + 1} additional blocking finding(s) omitted for brevity`,
    };
  }
  const remainingSlots = Math.max(0, MAX_DISPLAY_FINDINGS - displayBlocking.length);
  const findings = [...displayBlocking, ...nits.slice(0, remainingSlots)];
  return {
    ok: true,
    verdict,
    summary: summary.slice(0, 2000),
    findings,
    blockingCount: blocking.length,
  };
}

export function formatReviewBody(result, { headSha = '', model = '' } = {}) {
  const marker = `${REVIEW_MARKER_PREFIX}${headSha.slice(0, 12)} -->`;
  const statusLabel = result.verdict === 'APPROVE' ? 'APPROVED' : 'CHANGES REQUESTED';
  const lines = [
    marker,
    `## Automated LLM Code Review: ${statusLabel}`,
    '',
    result.summary,
  ];
  const blocking = result.findings.filter((f) => f.severity === 'blocking');
  const nits = result.findings.filter((f) => f.severity !== 'blocking');
  if (blocking.length > 0) {
    lines.push('', '### Blocking Findings');
    for (const f of blocking) lines.push(`- \`${f.file}\`: ${f.message}`);
  }
  if (nits.length > 0) {
    lines.push('', '### Non-Blocking Notes');
    for (const f of nits) lines.push(`- \`${f.file}\`: ${f.message}`);
  }
  if (model || headSha) {
    lines.push('', `<sub>commit: \`${headSha.slice(0, 12)}\`${model ? ` · model: \`${model}\`` : ''}</sub>`);
  }
  return `${lines.join('\n')}\n`;
}

export function buildReviewPrompt({ agentsMd = '', pr = {}, issue = null, diffStat = '', commits = '', diffPatch = '' }) {
  const clippedDiff = diffPatch.length > MAX_DIFF_CHARS
    ? `${diffPatch.slice(0, MAX_DIFF_CHARS)}\n\n... [diff truncated at ${MAX_DIFF_CHARS} chars; use read-only file inspection if needed] ...`
    : diffPatch;
  const issueSection = issue
    ? [
        `## Linked Issue #${issue.number}: ${issue.title ?? ''}`,
        String(issue.body ?? '').slice(0, MAX_ISSUE_CHARS),
      ].join('\n\n')
    : '## Linked Issue\n(none linked)';

  return [
    'You are the automated, read-only LLM Code Reviewer for Signature Studio.',
    'Review this Pull Request strictly against repository rules in AGENTS.md and the linked Issue specification.',
    '',
    '### Mandatory Audit Checklist',
    '1. Correctness & Regressions: logic bugs, race conditions, null/bounds safety, missing error handling, or regressions.',
    '2. Zero Backwards-Compatibility Shims per Commit (L-103 / L-108): reject any legacy fallback, alias, or temporary compat shim.',
    '3. Scope & Non-Goals: reject unrequested feature deletion, OPFS bypasses, fake metrics, or test/gate weakening.',
    '4. Product Invariants: L-104 (Signature Studio naming), L-105 (perf-gate intact), L-106 (no unauthorized custom UI, no hidden DOM/comments in app/index.html, no offline-mode fallbacks), L-107 (zero-copy WebGL2 rendering in app/src/), L-002 (no new product flags/env vars).',
    '5. Workflow Policy: zero workflow_run, workflow_dispatch, workflow_call, schedule, or pull_request_target; SHA-pinned actions only.',
    '',
    '### Output Format (REQUIRED)',
    'Respond with ONLY a single JSON code block matching this exact schema:',
    '```json',
    '{',
    '  "verdict": "APPROVE" | "REQUEST_CHANGES",',
    '  "summary": "Concise 1-3 sentence technical assessment",',
    '  "findings": [',
    '    { "severity": "blocking" | "nit", "file": "path/to/file", "message": "Specific actionable issue" }',
    '  ]',
    '}',
    '```',
    'Use "REQUEST_CHANGES" ONLY for concrete correctness, security, invariant, or policy defects (never for minor style preferences).',
    '',
    '---',
    '## AGENTS.md',
    agentsMd,
    '',
    '---',
    `## Pull Request #${pr.number ?? '?'}: ${pr.title ?? ''}`,
    `Head: \`${pr.head?.ref ?? ''}\` -> Base: \`${pr.base?.ref ?? 'main'}\``,
    '',
    String(pr.body ?? '').slice(0, 4000),
    '',
    '---',
    issueSection,
    '',
    '---',
    '## Commits',
    commits || '(none)',
    '',
    '---',
    '## Diff Stat',
    diffStat || '(empty)',
    '',
    '---',
    '## Unified Diff',
    '```diff',
    clippedDiff,
    '```',
    '',
  ].join('\n');
}

function readOpt(filePath) {
  return filePath && existsSync(filePath) ? readFileSync(filePath, 'utf8') : '';
}

function main(argv) {
  const [cmd, ...rest] = argv;
  if (cmd === 'write-readonly-config') {
    const [agentName, model, outPath] = rest;
    if (!agentName || !model || !outPath) {
      process.stderr.write('usage: llm-review.mjs write-readonly-config AGENT_NAME MODEL OUT_PATH\n');
      return 2;
    }
    mkdirSync(dirname(outPath), { recursive: true });
    writeFileSync(outPath, `${JSON.stringify(buildReadOnlyOpenCodeConfig(agentName, model))}\n`, 'utf8');
    return 0;
  }
  if (cmd === 'linked-issue') {
    const pr = JSON.parse(readFileSync(rest[0], 'utf8'));
    const num = extractLinkedIssueNumber(pr);
    if (num !== null) process.stdout.write(`${num}\n`);
    return 0;
  }
  if (cmd === 'build-prompt') {
    const [agentsFile, prFile, diffStatFile, commitsFile, diffFile, issueFile] = rest;
    const pr = JSON.parse(readFileSync(prFile, 'utf8'));
    const issue = issueFile && existsSync(issueFile) ? JSON.parse(readFileSync(issueFile, 'utf8')) : null;
    process.stdout.write(
      buildReviewPrompt({
        agentsMd: readOpt(agentsFile),
        pr,
        issue,
        diffStat: readOpt(diffStatFile),
        commits: readOpt(commitsFile),
        diffPatch: readOpt(diffFile),
      }),
    );
    return 0;
  }
  if (cmd === 'parse') {
    let truncated = false;
    let diffFile = null;
    const pos = [];
    for (let i = 0; i < rest.length; i++) {
      if (rest[i] === '--truncated') truncated = true;
      else if (rest[i] === '--diff-file') diffFile = rest[++i];
      else pos.push(rest[i]);
    }
    if (diffFile && existsSync(diffFile) && readFileSync(diffFile, 'utf8').length > MAX_DIFF_CHARS) {
      truncated = true;
    }
    const [rawFile, headSha = '', model = ''] = pos;
    const rawText = readFileSync(rawFile, 'utf8');
    const parsed = extractJsonBlock(rawText);
    const validated = validateReviewVerdict(parsed, { truncated });
    if (!validated.ok) {
      process.stderr.write(`llm-review: fail-closed (${validated.error})\n`);
      return 1;
    }
    const markdown = formatReviewBody(validated, { headSha, model });
    process.stdout.write(`${JSON.stringify({ ...validated, markdown }, null, 2)}\n`);
    return 0;
  }
  process.stderr.write('usage: llm-review.mjs linked-issue PR_JSON | build-prompt AGENTS PR STAT COMMITS DIFF [ISSUE] | parse [--truncated] [--diff-file DIFF] RAW_OUT HEAD_SHA MODEL\n');
  return 2;
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  try {
    process.exitCode = main(process.argv.slice(2));
  } catch (err) {
    process.stderr.write(`llm-review: ${err?.message ?? err}\n`);
    process.exitCode = 1;
  }
}
