// tools/harness/pm/collect.mjs
// Harness V3 PM snapshot collectors (open issues, closed issues, open PRs, decompose target, client errors)
// and deterministic precheck budget evaluator.
import { execFileSync } from 'node:child_process';
import { BRIDGE_BOT_LOGIN, TRUSTED_OPERATOR_LOGINS, WORKER_BOT_LOGIN } from '../constants.mjs';
import {
  CLIENT_ERROR_BATCH_SIZE,
  findExistingClientErrorVerdict,
  hasClientErrorTriageMarker,
} from './client-error.mjs';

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

/** Normalizes GraphQL actor objects (`{ __typename: 'Bot', login: 'foo' }`) to REST-shaped `{ type, login }` with `[bot]` suffix. */
export function normalizeGraphqlIssueAuthor(author) {
  if (!author || typeof author !== 'object') return null;
  const rawLogin = String(author.login ?? '').trim();
  if (!rawLogin) return null;
  const typename = String(author.__typename ?? author.type ?? '');
  if (typename === 'Bot') {
    const login = rawLogin.endsWith('[bot]') ? rawLogin : `${rawLogin}[bot]`;
    return { type: 'Bot', login };
  }
  if (typename === 'User') {
    return { type: 'User', login: rawLogin };
  }
  return { type: typename, login: rawLogin };
}

export function isTrustedIssueAuthor(user) {
  if (typeof user === 'string') {
    const login = user.trim();
    return TRUSTED_OPERATOR_LOGINS.has(login) || login === WORKER_BOT_LOGIN;
  }
  if (!user || typeof user !== 'object') return false;
  const normalized = user.__typename ? normalizeGraphqlIssueAuthor(user) : user;
  const login = String(normalized?.login ?? '').trim();
  if (!login) return false;
  const actorType = String(normalized?.type ?? '');
  if (actorType === 'User') return TRUSTED_OPERATOR_LOGINS.has(login);
  if (actorType === 'Bot') return login === WORKER_BOT_LOGIN;
  return TRUSTED_OPERATOR_LOGINS.has(login) || login === WORKER_BOT_LOGIN;
}

function isWorkerCommentAuthor(comment) {
  const actor = comment?.user ?? normalizeGraphqlIssueAuthor(comment?.author);
  if (!actor) return false;
  if (actor.type && actor.type !== 'Bot') return false;
  return String(actor.login ?? '').trim() === WORKER_BOT_LOGIN;
}

export function countPmDecomposedComments(comments = []) {
  let count = 0;
  for (const c of comments ?? []) {
    if (!isWorkerCommentAuthor(c)) continue;
    if (PM_DECOMPOSED_MARKER_RE.test(String(c?.body ?? ''))) count += 1;
  }
  return count;
}

export function extractDecomposedPrereqs(comments = []) {
  const prereqs = new Set();
  for (const c of comments ?? []) {
    if (!isWorkerCommentAuthor(c)) continue;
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
        author { __typename login }
        issueType { name }
        labels(first: 20) { nodes { name } }
        projectItems(first: 10) {
          nodes {
            project { number }
            fieldValueByName(name: "Status") {
              ... on ProjectV2ItemFieldSingleSelectValue { name }
            }
          }
        }
        blockedBy(first: 20) { pageInfo { hasNextPage } nodes { number state } }
        blocking(first: 20) { pageInfo { hasNextPage } nodes { number state } }
        comments(last: 50) { totalCount nodes { author { __typename login } body } }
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
        author { __typename login }
      }
    }
  }
}`;

const Q_OPEN_PRS = `
query($owner: String!, $name: String!, $cursor: String) {
  repository(owner: $owner, name: $name) {
    pullRequests(states: OPEN, first: 100, after: $cursor, orderBy: { field: UPDATED_AT, direction: DESC }) {
      pageInfo { hasNextPage endCursor }
      nodes {
        number
        title
        headRefName
        baseRefName
        isDraft
        author { __typename login }
      }
    }
  }
}`;

export function mapOpenIssueNode(node) {
  const normalizedAuthor = normalizeGraphqlIssueAuthor(node?.author);
  const openBlockers = (node?.blockedBy?.nodes ?? [])
    .filter((b) => String(b?.state ?? '').toUpperCase() === 'OPEN')
    .map((b) => Number(b.number))
    .filter((n) => Number.isInteger(n) && n > 0);
  const openBlocking = (node?.blocking?.nodes ?? [])
    .filter((b) => String(b?.state ?? '').toUpperCase() === 'OPEN')
    .map((b) => Number(b.number))
    .filter((n) => Number.isInteger(n) && n > 0);
  const commentNodes = Array.isArray(node?.comments?.nodes) ? node.comments.nodes : [];
  const rawCommentsCount = Number(node?.comments?.totalCount ?? commentNodes.length);
  const commentsCount =
    Number.isFinite(rawCommentsCount) && rawCommentsCount >= 0 ? rawCommentsCount : commentNodes.length;
  const projItem = (node?.projectItems?.nodes ?? []).find((item) => Number(item?.project?.number) === PROJECT_NUMBER);
  const projectStatus =
    typeof projItem?.fieldValueByName?.name === 'string' && projItem.fieldValueByName.name.trim()
      ? projItem.fieldValueByName.name.trim()
      : null;
  let recentFailedWindowCount = 0;
  for (const c of commentNodes) {
    const cAuthor = normalizeGraphqlIssueAuthor(c?.author);
    if (cAuthor?.login !== WORKER_BOT_LOGIN) continue;
    const m = /^<!--\s*harness-v3:report\s+(\{[^\n]*\})\s*-->/.exec(String(c?.body ?? ''));
    if (!m) continue;
    try {
      const payload = JSON.parse(m[1]);
      if (payload?.event === 'worker.failed' && payload?.stage !== 'infra') recentFailedWindowCount += 1;
    } catch {
      /* ignore malformed marker */
    }
  }
  return {
    number: Number(node.number),
    title: String(node.title ?? ''),
    body: String(node.body ?? ''),
    authorLogin: normalizedAuthor?.login ?? '',
    trustedAuthor: isTrustedIssueAuthor(normalizedAuthor),
    issueType: String(node?.issueType?.name ?? ''),
    projectStatus,
    labels: (node?.labels?.nodes ?? []).map((l) => String(l?.name ?? '')).filter(Boolean),
    blockedBy: openBlockers,
    openBlocking,
    blockedTruncated: Boolean(node?.blockedBy?.pageInfo?.hasNextPage),
    blockingTruncated: Boolean(node?.blocking?.pageInfo?.hasNextPage),
    decomposedPrereqs: extractDecomposedPrereqs(commentNodes),
    decomposedPrereqsTruncated: commentsCount > commentNodes.length,
    recentFailedWindowCount,
    recentFailedWindowTruncated: commentsCount > commentNodes.length,
    commentsCount,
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
  return (data?.repository?.issues?.nodes ?? []).slice(0, CLOSED_DEDUP_WINDOW).map((n) => {
    const normalizedAuthor = normalizeGraphqlIssueAuthor(n?.author);
    return {
      number: Number(n.number),
      title: String(n.title ?? ''),
      stateReason: String(n.stateReason ?? ''),
      closedAt: String(n.closedAt ?? ''),
      authorLogin: normalizedAuthor?.login ?? '',
      trustedAuthor: isTrustedIssueAuthor(normalizedAuthor),
    };
  });
}

export function collectOpenPrsPaginated(repo, deps = {}) {
  const [owner, name] = String(repo).split('/');
  const maxPages = Math.max(1, Number(deps.maxPages) || 10);
  const pullRequests = [];
  let truncated = false;
  let cursor = null;
  for (let page = 0; page < maxPages; page += 1) {
    const data = ghGql(Q_OPEN_PRS, { owner, name, cursor }, deps);
    const conn = data?.repository?.pullRequests;
    if (!conn) break;
    for (const p of conn.nodes ?? []) {
      const normalizedAuthor = normalizeGraphqlIssueAuthor(p?.author);
      pullRequests.push({
        number: Number(p.number),
        title: String(p.title ?? ''),
        headRefName: String(p.headRefName ?? ''),
        baseRefName: String(p.baseRefName ?? ''),
        isDraft: Boolean(p.isDraft),
        authorLogin: normalizedAuthor?.login ?? '',
      });
    }
    if (!conn.pageInfo?.hasNextPage) break;
    if (!conn.pageInfo?.endCursor || page === maxPages - 1) {
      truncated = true;
      break;
    }
    cursor = conn.pageInfo.endCursor;
  }
  return { pullRequests, truncated };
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
    trustedAuthor: isTrustedIssueAuthor(issue?.user),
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
    // Keep open client-error reports even when an existing worker verdict comment is already present
    // so a transient PATCH close failure can resume and close idempotently without stranding the report open.
    const existingVerdict = findExistingClientErrorVerdict(comments);
    targets.push({
      number: Number(issue.number),
      title: String(issue.title ?? ''),
      body: String(issue.body ?? ''),
      createdAt: String(issue.created_at ?? ''),
      isTrigger: Number(triggerIssueNum) === Number(issue.number),
      comments,
      ...(existingVerdict
        ? { existingVerdict: { verdict: existingVerdict.verdict, createdAt: existingVerdict.createdAt } }
        : {}),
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
    const resumingVerdicts = targets
      .map((t) => {
        const ev = t?.existingVerdict ?? findExistingClientErrorVerdict(t?.comments);
        return ev ? { issue: Number(t.number), verdict: ev.verdict } : null;
      })
      .filter(Boolean);
    return {
      allow: targets.length > 0,
      mode: 'client-error',
      reason: targets.length > 0 ? `${targets.length} open client-error issue(s)` : 'no open client-error issues',
      targetIssues: targets.map((t) => t.number),
      ...(resumingVerdicts.length > 0 ? { resumingVerdicts } : {}),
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
