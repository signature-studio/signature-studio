#!/usr/bin/env node
// tools/harness-v2/pm-triage.mjs precheck | build-prompt | validate | apply
// Event-driven Actions PM issue-filing controller (zero schedule, zero sticky session).
// Enforces hard anti-runaway caps, duplicate suppression, valid single-line ```accept blocks,
// and Project #3 placement (Ready when unblocked with zero active tasks, otherwise Backlog).
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { LEGACY_FL_NAME_RE } from './diff-review.mjs';
import { extractJsonBlock } from './llm-review.mjs';

export const PM_MARKER = '<!-- harness-v2:pm-triage -->';
export const MAX_ISSUES_PER_RUN = 2;
export const MAX_OPEN_TASKS = 8;
export const MAX_PM_ISSUES_24H = 4;
export const MAX_PLAN_CHARS = 40000;
export const MAX_INSTRUCTIONS_CHARS = 16000;
export const VALID_SIZES = ['S', 'M', 'L', 'XL'];
export const PROJECT_ORG = 'signature-studio';
export const PROJECT_NUMBER = 3;

const GLOBAL_LEGACY_FL_RE = new RegExp(LEGACY_FL_NAME_RE.source, `${LEGACY_FL_NAME_RE.flags.replace(/g/g, '')}g`);

export function sanitizePromptLegacyTokens(text = '') {
  let out = String(text ?? '');
  if (!out) return '';
  for (let pass = 0; pass < 5 && LEGACY_FL_NAME_RE.test(out); pass++) {
    const next = out.replace(GLOBAL_LEGACY_FL_RE, (match) => {
      let lead = '';
      let core = match;
      if (core.length > 1 && /[^A-Za-z0-9_]/.test(core[0]) && LEGACY_FL_NAME_RE.test(core.slice(1))) {
        lead = core[0];
        core = core.slice(1);
      }
      let trail = '';
      if (core.length > 1 && /[^A-Za-z0-9_]/.test(core[core.length - 1]) && LEGACY_FL_NAME_RE.test(core.slice(0, -1))) {
        trail = core[core.length - 1];
      }
      return `${lead}[retired-legacy-name]${trail}`;
    });
    if (next === out) break;
    out = next;
  }
  return out;
}

const Q_PROJECT =
  'query($login: String!, $number: Int!) { organization(login: $login) { projectV2(number: $number) { id fields(first: 50) { nodes { ... on ProjectV2SingleSelectField { id name options { id name } } } } } } }';
const Q_ACTIVE_ISSUES =
  'query($owner: String!, $name: String!, $cursor: String) { repository(owner: $owner, name: $name) { issues(states: OPEN, first: 50, after: $cursor) { pageInfo { hasNextPage endCursor } nodes { projectItems(first: 20) { pageInfo { hasNextPage } nodes { isArchived project { id } fieldValueByName(name: "Status") { ... on ProjectV2ItemFieldSingleSelectValue { name } } } } } } } }';
const M_ADD =
  'mutation($project: ID!, $content: ID!) { addProjectV2ItemById(input: { projectId: $project, contentId: $content }) { item { id } } }';
const M_SET =
  'mutation($project: ID!, $item: ID!, $field: ID!, $option: String!) { updateProjectV2ItemFieldValue(input: { projectId: $project, itemId: $item, fieldId: $field, value: { singleSelectOptionId: $option } }) { projectV2Item { id } } }';
const MAX_ACTIVE_PAGES = 20;

export function selectInitialProjectStatus({ blockedBy = [], activeCount = 0, truncated = false } = {}) {
  if (truncated) return 'Backlog';
  if (!Array.isArray(blockedBy) || blockedBy.length > 0) return 'Backlog';
  if (!Number.isFinite(activeCount) || activeCount !== 0) return 'Backlog';
  return 'Ready';
}

export function countActiveProjectIssues(nodes = [], projectId) {
  let count = 0;
  for (const node of nodes ?? []) {
    if (!node) {
      count++;
      continue;
    }
    if (node.projectItems?.pageInfo?.hasNextPage !== false) {
      count++;
      continue;
    }
    const items = node.projectItems?.nodes ?? [];
    const active = items.some((item) => {
      if (!item || item.project?.id !== projectId || item.isArchived === true) return false;
      const name = item.fieldValueByName?.name;
      return name === 'Ready' || name === 'In progress';
    });
    if (active) count++;
  }
  return count;
}

export function extractSingleAcceptCommand(body = '') {
  const lines = String(body).replace(/\r/g, '').split('\n');
  const fence = /^```accept[ \t]*$/;
  const close = /^```[ \t]*$/;
  const blocks = [];
  for (let i = 0; i < lines.length; i++) {
    if (!fence.test(lines[i])) continue;
    let j = i + 1;
    while (j < lines.length && !close.test(lines[j])) j++;
    blocks.push(j < lines.length ? lines.slice(i + 1, j) : null);
    i = j;
  }
  if (blocks.length !== 1 || blocks[0] === null) return null;
  const cmds = blocks[0].map((l) => l.trim()).filter(Boolean);
  return cmds.length === 1 ? cmds[0] : null;
}

export function tokenizeTitle(title = '') {
  return new Set(
    String(title)
      .toLowerCase()
      .replace(/[^\p{L}\p{N}]+/gu, ' ')
      .split(/\s+/)
      .filter((t) => t.length >= 2),
  );
}

export function titleSimilarity(a, b) {
  const sa = tokenizeTitle(a);
  const sb = tokenizeTitle(b);
  if (sa.size === 0 || sb.size === 0) return 0;
  let common = 0;
  for (const tok of sa) if (sb.has(tok)) common++;
  return common / (sa.size + sb.size - common);
}

export function checkBudget({ openIssues = [], closedIssues = [], recentIssues24h = null, nowMs = Date.now() } = {}) {
  const nonPrOpen = openIssues.filter((i) => !i?.pull_request);
  const openTaskCount = nonPrOpen.length;
  const cutoff = nowMs - 24 * 60 * 60 * 1000;
  const byNumber = new Map();
  const recentPool = Array.isArray(recentIssues24h) ? recentIssues24h : [...openIssues, ...closedIssues];
  for (const item of recentPool) {
    if (!item || item.pull_request) continue;
    const key = item.number ?? `${item.title ?? ''}:${item.created_at ?? ''}`;
    if (!byNumber.has(key)) byNumber.set(key, item);
  }
  let recentPmCount = 0;
  for (const i of byNumber.values()) {
    const created = Date.parse(i.created_at ?? '');
    if (Number.isFinite(created) && created >= cutoff && String(i.body ?? '').includes(PM_MARKER)) {
      recentPmCount++;
    }
  }
  const openSlots = Math.max(0, MAX_OPEN_TASKS - openTaskCount);
  const dailySlots = Math.max(0, MAX_PM_ISSUES_24H - recentPmCount);
  const remainingSlots = Math.min(MAX_ISSUES_PER_RUN, openSlots, dailySlots);
  if (remainingSlots <= 0) {
    return {
      allow: false,
      reason: `budget cap reached (open=${openTaskCount}/${MAX_OPEN_TASKS}, pm24h=${recentPmCount}/${MAX_PM_ISSUES_24H})`,
      openTaskCount,
      recentPmCount,
      remainingSlots: 0,
    };
  }
  return {
    allow: true,
    reason: `budget available (open=${openTaskCount}/${MAX_OPEN_TASKS}, pm24h=${recentPmCount}/${MAX_PM_ISSUES_24H}, maxNew=${remainingSlots})`,
    openTaskCount,
    recentPmCount,
    remainingSlots,
  };
}

export function validatePmPlan(rawPlan, { openIssues = [], closedIssues = [], recentIssues24h = null, nowMs = Date.now() } = {}) {
  if (!rawPlan || typeof rawPlan !== 'object' || Array.isArray(rawPlan)) {
    return { ok: false, error: 'PM plan must be a JSON object' };
  }
  const action = String(rawPlan.action ?? '').trim().toLowerCase();
  const reason = String(rawPlan.reason ?? '').trim();
  if (!reason) return { ok: false, error: 'reason must be a non-empty string' };
  if (action === 'noop') {
    return { ok: true, action: 'noop', reason: reason.slice(0, 1000), issues: [] };
  }
  if (action !== 'create') {
    return { ok: false, error: `invalid action: ${JSON.stringify(rawPlan.action)}` };
  }
  const budget = checkBudget({ openIssues, closedIssues, recentIssues24h, nowMs });
  if (!budget.allow) {
    return { ok: true, action: 'noop', reason: `suppressed by budget cap: ${budget.reason}`, issues: [] };
  }
  if (!Array.isArray(rawPlan.issues) || rawPlan.issues.length === 0) {
    return { ok: false, error: 'action=create requires a non-empty issues array' };
  }
  if (rawPlan.issues.length > budget.remainingSlots) {
    return { ok: false, error: `proposed ${rawPlan.issues.length} issues exceeds remaining slot limit (${budget.remainingSlots})` };
  }

  const existingTitles = [
    ...openIssues.filter((i) => !i?.pull_request).map((i) => String(i.title ?? '')),
    ...closedIssues.slice(0, 30).filter((i) => !i?.pull_request).map((i) => String(i.title ?? '')),
  ];
  const openIssueNums = new Set(openIssues.filter((i) => !i?.pull_request).map((i) => Number(i.number)));

  const validated = [];
  const acceptedTitles = [];
  const rejected = [];
  for (const item of rawPlan.issues) {
    if (!item || typeof item !== 'object') return { ok: false, error: 'issue entry must be an object' };
    const title = String(item.title ?? '').trim();
    const body = String(item.body ?? '').trim();
    const size = String(item.size ?? 'L').trim().toUpperCase();
    if (title.length < 10 || title.length > 160) {
      return { ok: false, error: `issue title length out of bounds (10..160): ${title}` };
    }
    if (!VALID_SIZES.includes(size)) {
      return { ok: false, error: `invalid size ${JSON.stringify(size)}; expected ${VALID_SIZES.join('/')}` };
    }
    if (!extractSingleAcceptCommand(body)) {
      return { ok: false, error: `issue "${title}" missing valid single-line \`\`\`accept block` };
    }
    const legacyHit = LEGACY_FL_NAME_RE.exec(title) ?? LEGACY_FL_NAME_RE.exec(body);
    if (legacyHit || title.includes('[retired-legacy-name]') || body.includes('[retired-legacy-name]')) {
      const token = legacyHit ? legacyHit[0].trim() : '[retired-legacy-name]';
      rejected.push(
        `issue "${title}" contains retired legacy naming (${JSON.stringify(token)}); expected Signature Studio / ss-* naming (L-104)`,
      );
      continue;
    }
    const duplicate = [...existingTitles, ...acceptedTitles].find((t) => titleSimilarity(t, title) >= 0.65);
    if (duplicate) {
      return { ok: false, error: `issue "${title}" duplicates existing issue "${duplicate}"` };
    }
    const blockedBy = Array.isArray(item.blocked_by)
      ? [...new Set(item.blocked_by.map(Number).filter((n) => Number.isInteger(n) && openIssueNums.has(n)))]
      : [];
    acceptedTitles.push(title);
    validated.push({
      title,
      type: 'Task',
      size,
      blocked_by: blockedBy,
      body: body.includes(PM_MARKER) ? body : `${body}\n\n${PM_MARKER}`,
    });
  }

  if (validated.length === 0) {
    return { ok: false, error: rejected.join('; ') || 'no valid issues proposed' };
  }
  return {
    ok: true,
    action: 'create',
    reason: reason.slice(0, 1000),
    issues: validated,
    ...(rejected.length > 0 ? { skipped: rejected } : {}),
  };
}

export function clipPlanMd(planMd = '', maxChars = MAX_PLAN_CHARS) {
  const text = String(planMd ?? '');
  if (text.length <= maxChars) return text;
  const headChars = Math.floor(maxChars * 0.6);
  const tailChars = maxChars - headChars;
  return `${text.slice(0, headChars)}\n\n... [middle truncated at ${maxChars} chars to preserve roadmap tail] ...\n\n${text.slice(-tailChars)}`;
}

export function clipInstructionsTail(instructionsTail = '', maxChars = MAX_INSTRUCTIONS_CHARS) {
  const text = String(instructionsTail ?? '');
  if (text.length <= maxChars) return text;
  const sliced = text.slice(-maxChars);
  const nl = sliced.indexOf('\n');
  return nl >= 0 ? sliced.slice(nl + 1) : sliced;
}

export function buildPmPrompt({ agentsMd = '', planMd = '', instructionsTail = '', snapshot = {} }) {
  const openSummary = (snapshot.openIssues ?? [])
    .filter((i) => !i?.pull_request)
    .map((i) => `- #${i.number}: ${i.title}`)
    .join('\n') || '(none)';
  const closedSummary = (snapshot.closedIssues ?? [])
    .slice(0, 15)
    .filter((i) => !i?.pull_request)
    .map((i) => `- #${i.number}: ${i.title}`)
    .join('\n') || '(none)';
  const openPrSummary = (snapshot.openPrs ?? [])
    .map((p) => `- PR #${p.number} (${p.headRefName ?? p.head?.ref ?? ''}): ${p.title}`)
    .join('\n') || '(none)';
  const budget = checkBudget({
    openIssues: snapshot.openIssues ?? [],
    closedIssues: snapshot.closedIssues ?? [],
    recentIssues24h: snapshot.recentIssues24h ?? null,
  });

  return [
    'You are the stateless, read-only Event-Driven PM Planner for Signature Studio.',
    `Trigger: ${snapshot.trigger ?? 'issue/pr closed'}.`,
    `Budget: at most ${budget.remainingSlots} new Task issue(s) this run (open=${budget.openTaskCount}/${MAX_OPEN_TASKS}).`,
    '',
    '### Planning Rules',
    '1. Only propose a new Task issue when a concrete unaddressed gap remains in pm-work/plan.md or recent owner instructions AND is not already covered by an open Issue or PR.',
    '2. If existing open issues already cover the active roadmap cleanly, return `{"action":"noop","reason":"...","issues":[]}`.',
    '3. Every Task must be high-granularity (user-visible feature or architectural milestone, L-037 — never tiny 2-line edits).',
    '4. Every Task body MUST be self-contained (Goal, Concrete File Pointers, Non-Goals/Invariants, and exactly ONE ```accept code block containing a single-line verification command).',
    '5. Newly filed issues enter GitHub Project #3 as Status=Ready when unblocked and no Ready/In progress task exists, otherwise Status=Backlog (promoted automatically as active tasks close).',
    '6. Use standard modern Japanese IT terms (no coined jargon) and follow AGENTS.md (L-103..L-108).',
    '7. Use normalized Signature Studio paths and identifiers (L-104: e.g. `lift/out-app/bundle/raw/ss-Oz`, `ss-build`, `ss-interp`, `ss-engine`, `ss_*`); NEVER copy retired legacy names or `[retired-legacy-name]` placeholders into issue titles, bodies, or accept blocks.',
    '',
    '### Output Format (REQUIRED)',
    'Respond with ONLY a single JSON code block:',
    '```json',
    '{',
    '  "action": "noop" | "create",',
    '  "reason": "Concise explanation of why creating or skipping",',
    '  "issues": [',
    '    {',
    '      "title": "Concise Task title (10-160 chars)",',
    '      "size": "M" | "L" | "XL",',
    '      "blocked_by": [],',
    '      "body": "Self-contained Markdown with exactly one single-line ```accept block"',
    '    }',
    '  ]',
    '}',
    '```',
    '',
    '---',
    '## Current Open Issues',
    openSummary,
    '',
    '## Current Open PRs',
    openPrSummary,
    '',
    '## Recently Closed Issues',
    closedSummary,
    '',
    '---',
    '## AGENTS.md',
    agentsMd,
    '',
    '---',
    '## pm-work/plan.md',
    clipPlanMd(sanitizePromptLegacyTokens(planMd)),
    '',
    '---',
    '## Recent Owner Instructions (pm-work/ledger/instructions.tsv tail)',
    clipInstructionsTail(sanitizePromptLegacyTokens(instructionsTail)),
    '',
  ].join('\n');
}

function gh(args, input) {
  return execFileSync('gh', args, {
    encoding: 'utf8',
    input,
    stdio: [input === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'],
    maxBuffer: 64 * 1024 * 1024,
  });
}

function ghApi(method, path, body) {
  const args = ['api', '-X', method, path];
  if (body !== undefined) args.push('--input', '-');
  const out = gh(args, body === undefined ? undefined : JSON.stringify(body));
  return out.trim() ? JSON.parse(out) : null;
}

function ghGql(query, variables) {
  const res = ghApi('POST', 'graphql', { query, variables });
  if (res?.errors?.length) throw new Error(res.errors.map((e) => e.message).join('; '));
  return res.data;
}

function fetchActiveProjectCount(repo, projectId) {
  const [owner, name] = String(repo).split('/');
  const nodes = [];
  let cursor = null;
  let truncated = false;
  for (let page = 0; page < MAX_ACTIVE_PAGES; page++) {
    const data = ghGql(Q_ACTIVE_ISSUES, { owner, name, cursor });
    const conn = data?.repository?.issues;
    if (!conn || !Array.isArray(conn.nodes) || typeof conn.pageInfo?.hasNextPage !== 'boolean') {
      truncated = true;
      break;
    }
    for (const node of conn.nodes) {
      nodes.push(node);
    }
    if (!conn.pageInfo.hasNextPage) break;
    if (page === MAX_ACTIVE_PAGES - 1 || !conn.pageInfo.endCursor) {
      truncated = true;
      break;
    }
    cursor = conn.pageInfo.endCursor;
  }
  return { activeCount: countActiveProjectIssues(nodes, projectId), truncated };
}

function applyPlan(repo, plan) {
  if (plan.action !== 'create' || plan.issues.length === 0) {
    console.log(JSON.stringify({ applied: [], reason: plan.reason }));
    return;
  }
  const proj = ghGql(Q_PROJECT, { login: PROJECT_ORG, number: PROJECT_NUMBER }).organization?.projectV2;
  if (!proj) throw new Error(`Project ${PROJECT_ORG}/${PROJECT_NUMBER} not accessible`);
  const statusField = proj.fields.nodes.find((f) => f?.name === 'Status' && f.options);
  const sizeField = proj.fields.nodes.find((f) => f?.name === 'Size' && f.options);
  const statusOpts = new Map((statusField?.options ?? []).map((o) => [o.name, o.id]));
  if (!statusField || !statusOpts.get('Ready') || !statusOpts.get('Backlog')) {
    throw new Error(`Project ${PROJECT_ORG}/${PROJECT_NUMBER} Status field missing Ready/Backlog options`);
  }
  let { activeCount, truncated } = fetchActiveProjectCount(repo, proj.id);

  const created = [];
  for (const item of plan.issues) {
    const issue = ghApi('POST', `repos/${repo}/issues`, {
      title: item.title,
      body: item.body,
      type: item.type,
    });
    for (const blockerNum of item.blocked_by ?? []) {
      const blocker = ghApi('GET', `repos/${repo}/issues/${blockerNum}`);
      if (blocker?.id) {
        ghApi('POST', `repos/${repo}/issues/${issue.number}/dependencies/blocked_by`, { issue_id: blocker.id });
      }
    }
    const added = ghGql(M_ADD, { project: proj.id, content: issue.node_id });
    const itemId = added.addProjectV2ItemById.item.id;
    const sizeOpt = sizeField?.options.find((o) => o.name === item.size)?.id;
    if (sizeField && sizeOpt) {
      ghGql(M_SET, { project: proj.id, item: itemId, field: sizeField.id, option: sizeOpt });
    }
    const targetStatus = selectInitialProjectStatus({
      blockedBy: item.blocked_by ?? [],
      activeCount,
      truncated,
    });
    ghGql(M_SET, { project: proj.id, item: itemId, field: statusField.id, option: statusOpts.get(targetStatus) });
    if (targetStatus === 'Ready') activeCount++;
    created.push({ number: issue.number, title: item.title, size: item.size, status: targetStatus });
  }
  console.log(JSON.stringify({ applied: created, reason: plan.reason }, null, 2));
}

function readOpt(filePath) {
  return filePath && existsSync(filePath) ? readFileSync(filePath, 'utf8') : '';
}

function main(argv) {
  const [cmd, ...rest] = argv;
  if (cmd === 'precheck') {
    const snapshot = JSON.parse(readFileSync(rest[0], 'utf8'));
    const budget = checkBudget({
    openIssues: snapshot.openIssues ?? [],
    closedIssues: snapshot.closedIssues ?? [],
    recentIssues24h: snapshot.recentIssues24h ?? null,
  });
    process.stdout.write(`${JSON.stringify(budget)}\n`);
    return 0;
  }
  if (cmd === 'build-prompt') {
    const [agentsFile, planFile, instructionsFile, snapshotFile] = rest;
    const snapshot = JSON.parse(readFileSync(snapshotFile, 'utf8'));
    const instLines = readOpt(instructionsFile).split('\n').slice(-120).join('\n');
    process.stdout.write(
      buildPmPrompt({
        agentsMd: readOpt(agentsFile),
        planMd: readOpt(planFile),
        instructionsTail: instLines,
        snapshot,
      }),
    );
    return 0;
  }
  if (cmd === 'validate') {
    const [rawFile, snapshotFile] = rest;
    const rawText = readFileSync(rawFile, 'utf8');
    const snapshot = JSON.parse(readFileSync(snapshotFile, 'utf8'));
    const parsed = extractJsonBlock(rawText);
    const validated = validatePmPlan(parsed, {
      openIssues: snapshot.openIssues ?? [],
      closedIssues: snapshot.closedIssues ?? [],
      recentIssues24h: snapshot.recentIssues24h ?? null,
    });
    if (!validated.ok) {
      process.stderr.write(`pm-triage: validation failed (${validated.error})\n`);
      return 1;
    }
    process.stdout.write(`${JSON.stringify(validated, null, 2)}\n`);
    return 0;
  }
  if (cmd === 'apply') {
    const [planFile] = rest;
    const repo = process.env.GH_REPO || process.env.GITHUB_REPOSITORY;
    if (!repo) {
      process.stderr.write('pm-triage: GH_REPO or GITHUB_REPOSITORY is required\n');
      return 2;
    }
    const plan = JSON.parse(readFileSync(planFile, 'utf8'));
    applyPlan(repo, plan);
    return 0;
  }
  process.stderr.write('usage: pm-triage.mjs precheck SNAP | build-prompt AGENTS PLAN INST SNAP | validate RAW SNAP | apply PLAN\n');
  return 2;
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  try {
    process.exitCode = main(process.argv.slice(2));
  } catch (err) {
    process.stderr.write(`pm-triage: ${err?.message ?? err}\n`);
    process.exitCode = 1;
  }
}
