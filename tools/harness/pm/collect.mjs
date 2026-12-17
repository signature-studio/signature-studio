// tools/harness/pm/collect.mjs
// Harness V3 PM snapshot collectors (open issues, closed issues, open PRs, decompose target, client errors)
// and deterministic precheck budget evaluator.
import { execFileSync } from 'node:child_process';
import { BRIDGE_BOT_LOGIN, TRUSTED_OPERATOR_LOGINS, WORKER_BOT_LOGIN } from '../constants.mjs';
import { CLIENT_ERROR_BATCH_SIZE, hasClientErrorTriageMarker, hasExistingClientErrorVerdict } from './client-error.mjs';

export const PROJECT_ORG = 'signature-studio';
export const PROJECT_NUMBER = 3;
export const MAX_ISSUES_PER_RUN = 20;
export const MAX_UNBLOCKS_PER_RUN = 15;
export const MAX_SPLITS_PER_RUN = 5;
export const MAX_ISSUES_PER_DECOMPOSE = 1;
export const MAX_DECOMPOSE_PER_ISSUE = 3;
export const CLOSED_DEDUP_WINDOW = 100;

export const PM_DECOMPOSED_MARKER_RE = /<!--\s*harness-v3:pm-decomposed\b/i;
const PM_DECOMPOSED_PREREQ_RE = /<!--\s*harness-v3:pm-decomposed\s+prereq=#([1-9][0-9]*)\s*-->/gi;
const WORKER_BOT_SHORT = WORKER_BOT_LOGIN.replace(/\[bot\]$/i, '');

export function isTrustedIssueAuthor(user) {
  const login = String(user?.login ?? user ?? '').trim();
  return TRUSTED_OPERATOR_LOGINS.has(login) || login === WORKER_BOT_LOGIN;
}

function isWorkerBotLogin(login = '') {
  const s = String(login ?? '').trim();
  return s === WORKER_BOT_LOGIN || s === WORKER_BOT_SHORT;
}

export function countPmDecomposedComments(comments = []) {
  let count = 0;
  for (const c of comments ?? []) {
    if (!isWorkerBotLogin(c?.user?.login ?? c?.author?.login ?? '')) continue;
    if (PM_DECOMPOSED_MARKER_RE.test(String(c?.body ?? ''))) count += 1;
  }
  return count;
}

export function extractDecomposedPrereqs(comments = []) {
  const prereqs = new Set();
  for (const c of comments ?? []) {
    if (!isWorkerBotLogin(c?.user?.login ?? c?.author?.login ?? '')) continue;
    for (const m of String(c?.body ?? '').matchAll(PM_DECOMPOSED_PREREQ_RE)) {
      const n = Number(m[1]);
      if (Number.isInteger(n) && n > 0) prereqs.add(n);
    }
  }
  return [...prereqs].sort((a, b) => a - b);
}

export function isTransientGqlError(err) {
  const msg = String(err?.stderr ?? err?.message ?? err);
  return /\b(?:502|503|504|429|ECONNRESET|ETIMEDOUT|EAI_AGAIN|socket hang up|Something went wrong)\b/i.test(msg);
}

function defaultGh(args) {
  return execFileSync('gh', args, { encoding: 'utf8', maxBuffer: 32 * 1024 * 1024 });
}

export function ghGql(query, variables = {}, { execGh = defaultGh } = {}) {
  const args = ['api', 'graphql', '-f', `query=${query}`];
  for (const [k, v] of Object.entries(variables)) {
    if (v === undefined || v === null) continue;
    // Pass string variables via `-f` (raw string) so leading `@` never reads local files
    // and numeric/boolean-looking strings are never coerced; use `-F` only for typed non-strings (Int/Boolean).
    const flag = typeof v === 'string' ? '-f' : '-F';
    args.push(flag, `${k}=${v}`);
  }
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    try {
      const parsed = JSON.parse(execGh(args));
      if (Array.isArray(parsed?.errors) && parsed.errors.length > 0) {
        throw new Error(`GraphQL error: ${parsed.errors.map((e) => e?.message ?? String(e)).join('; ')}`);
      }
      return parsed.data;
    } catch (err) {
      if (attempt < 3 && isTransientGqlError(err)) {
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, attempt * 2000);
        continue;
      }
      throw err;
    }
  }
  return null;
}

const Q_OPEN_ISSUES = `
query($owner: String!, $name: String!, $cursor: String) {
  repository(owner: $owner, name: $name) {
    issues(states: OPEN, first: 100, after: $cursor, orderBy: { field: CREATED_AT, direction: ASC }) {
      pageInfo { hasNextPage endCursor }
      nodes {
        number
        title
        body
        createdAt
        author { login }
        issueType { name }
        labels(first: 20) { nodes { name } }
        blockedBy(first: 20) { pageInfo { hasNextPage } nodes { number state } }
        blocking(first: 20) { pageInfo { hasNextPage } nodes { number state } }
        comments(last: 50) { totalCount nodes { author { login } body } }
      }
    }
  }
}`;

const Q_CLOSED_ISSUES = `
query($owner: String!, $name: String!) {
  repository(owner: $owner, name: $name) {
    issues(states: CLOSED, first: 100, orderBy: { field: UPDATED_AT, direction: DESC }) {
      nodes {
        number
        title
        stateReason
        closedAt
        author { login }
      }
    }
  }
}`;

const Q_OPEN_PRS = `
query($owner: String!, $name: String!) {
  repository(owner: $owner, name: $name) {
    pullRequests(states: OPEN, first: 100, orderBy: { field: UPDATED_AT, direction: DESC }) {
      nodes {
        number
        title
        headRefName
        baseRefName
        isDraft
        author { login }
      }
    }
  }
}`;

export function mapOpenIssueNode(node) {
  const login = String(node?.author?.login ?? '');
  const openBlockers = (node?.blockedBy?.nodes ?? [])
    .filter((b) => String(b?.state ?? '').toUpperCase() === 'OPEN')
    .map((b) => Number(b.number))
    .filter((n) => Number.isInteger(n) && n > 0);
  const openBlocking = (node?.blocking?.nodes ?? [])
    .filter((b) => String(b?.state ?? '').toUpperCase() === 'OPEN')
    .map((b) => Number(b.number))
    .filter((n) => Number.isInteger(n) && n > 0);
  const commentNodes = Array.isArray(node?.comments?.nodes) ? node.comments.nodes : [];
  return {
    number: Number(node.number),
    title: String(node.title ?? ''),
    body: String(node.body ?? ''),
    authorLogin: login,
    trustedAuthor: isTrustedIssueAuthor(login),
    issueType: String(node?.issueType?.name ?? ''),
    labels: (node?.labels?.nodes ?? []).map((l) => String(l?.name ?? '')).filter(Boolean),
    blockedBy: openBlockers,
    openBlockers,
    openBlocking,
    blockedTruncated: Boolean(node?.blockedBy?.pageInfo?.hasNextPage),
    blockingTruncated: Boolean(node?.blocking?.pageInfo?.hasNextPage),
    decomposedPrereqs: extractDecomposedPrereqs(commentNodes),
    commentsCount: Number(node?.comments?.totalCount ?? 0),
    createdAt: String(node.createdAt ?? ''),
  };
}

export function collectOpenIssues(repo, deps = {}) {
  const [owner, name] = String(repo).split('/');
  const out = [];
  let cursor = null;
  for (let page = 0; page < 10; page += 1) {
    const data = ghGql(Q_OPEN_ISSUES, { owner, name, cursor }, deps);
    const conn = data?.repository?.issues;
    if (!conn) break;
    for (const node of conn.nodes ?? []) out.push(mapOpenIssueNode(node));
    if (!conn.pageInfo?.hasNextPage || !conn.pageInfo?.endCursor) break;
    cursor = conn.pageInfo.endCursor;
  }
  return out;
}

export function collectClosedIssues(repo, deps = {}) {
  const [owner, name] = String(repo).split('/');
  const data = ghGql(Q_CLOSED_ISSUES, { owner, name }, deps);
  return (data?.repository?.issues?.nodes ?? []).slice(0, CLOSED_DEDUP_WINDOW).map((n) => ({
    number: Number(n.number),
    title: String(n.title ?? ''),
    stateReason: String(n.stateReason ?? ''),
    closedAt: String(n.closedAt ?? ''),
    authorLogin: String(n?.author?.login ?? ''),
    trustedAuthor: isTrustedIssueAuthor(n?.author?.login ?? ''),
  }));
}

export function collectOpenPrs(repo, deps = {}) {
  const [owner, name] = String(repo).split('/');
  const data = ghGql(Q_OPEN_PRS, { owner, name }, deps);
  return (data?.repository?.pullRequests?.nodes ?? []).map((p) => ({
    number: Number(p.number),
    title: String(p.title ?? ''),
    headRefName: String(p.headRefName ?? ''),
    baseRefName: String(p.baseRefName ?? ''),
    isDraft: Boolean(p.isDraft),
    authorLogin: String(p?.author?.login ?? ''),
  }));
}

export function collectDecomposeTarget(repo, issueNum, { execGh = defaultGh } = {}) {
  const num = Number(issueNum);
  const issue = JSON.parse(execGh(['api', `repos/${repo}/issues/${num}`]));
  const comments = JSON.parse(
    execGh(['api', '--paginate', '--slurp', `repos/${repo}/issues/${num}/comments?per_page=100`]),
  ).flat();
  const pmDecomposedCount = countPmDecomposedComments(comments);
  return {
    number: num,
    title: String(issue.title ?? ''),
    body: String(issue.body ?? ''),
    state: String(issue.state ?? ''),
    issueType: String(issue?.type?.name ?? ''),
    authorLogin: String(issue?.user?.login ?? ''),
    trustedAuthor: isTrustedIssueAuthor(issue?.user?.login ?? ''),
    pmDecomposedCount,
    comments: comments.slice(-12).map((c) => ({
      author: String(c?.user?.login ?? ''),
      createdAt: String(c?.created_at ?? ''),
      body: String(c?.body ?? '').slice(0, 1200),
    })),
  };
}

export function collectClientErrorTargets(repo, triggerIssueNum = null, { execGh = defaultGh } = {}) {
  const openRaw = JSON.parse(
    execGh(['api', `repos/${repo}/issues?state=open&creator=${encodeURIComponent(BRIDGE_BOT_LOGIN)}&per_page=50`]),
  );
  const candidates = (Array.isArray(openRaw) ? openRaw : []).filter(
    (i) => !i.pull_request && hasClientErrorTriageMarker(i.body ?? ''),
  );
  const targets = [];
  for (const issue of candidates) {
    if (targets.length >= CLIENT_ERROR_BATCH_SIZE) break;
    const comments = JSON.parse(execGh(['api', `repos/${repo}/issues/${issue.number}/comments?per_page=100`]));
    if (hasExistingClientErrorVerdict(comments)) continue;
    targets.push({
      number: Number(issue.number),
      title: String(issue.title ?? ''),
      body: String(issue.body ?? ''),
      createdAt: String(issue.created_at ?? ''),
      isTrigger: Number(triggerIssueNum) === Number(issue.number),
    });
  }
  return targets;
}

export function checkBudget({
  mode = 'replenish',
  openIssues = [],
  decomposeTarget = null,
  clientErrorTargets = null,
} = {}) {
  if (mode === 'client-error') {
    const targets = Array.isArray(clientErrorTargets) ? clientErrorTargets : [];
    return {
      allow: targets.length > 0,
      mode: 'client-error',
      reason:
        targets.length > 0 ? `${targets.length} untriaged client-error issue(s)` : 'no untriaged client-error issues',
      targetIssues: targets.map((t) => t.number),
    };
  }
  if (mode === 'decompose') {
    if (!decomposeTarget || decomposeTarget.state !== 'open') {
      return { allow: false, mode: 'decompose', reason: 'decompose target is missing or not open' };
    }
    const decomposedCount = Number(decomposeTarget.pmDecomposedCount ?? 0);
    if (decomposedCount >= MAX_DECOMPOSE_PER_ISSUE) {
      return {
        allow: false,
        mode: 'decompose',
        reason: `issue #${decomposeTarget.number} already reached MAX_DECOMPOSE_PER_ISSUE (${decomposedCount}/${MAX_DECOMPOSE_PER_ISSUE})`,
      };
    }
    return {
      allow: true,
      mode: 'decompose',
      reason: `eligible for prerequisite decomposition (${decomposedCount}/${MAX_DECOMPOSE_PER_ISSUE})`,
      maxIssues: MAX_ISSUES_PER_DECOMPOSE,
    };
  }
  const openTasks = (openIssues ?? []).filter((i) => !hasClientErrorTriageMarker(i.body ?? ''));
  return {
    allow: true,
    mode: 'replenish',
    reason: `backlog replenish active (${openTasks.length} open task(s))`,
    maxIssues: MAX_ISSUES_PER_RUN,
    maxUnblocks: MAX_UNBLOCKS_PER_RUN,
    maxSplits: MAX_SPLITS_PER_RUN,
  };
}
