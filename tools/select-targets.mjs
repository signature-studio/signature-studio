#!/usr/bin/env node
// tools/select-targets.mjs select | claim TARGETS : 作業フロー(.github/workflows/agent-v2.yml)が起動する Issue を決める。
// チケット・エージェントの状態は全て GitHub Project #3 と pm-work/project-bridge で管理する(ready/pm-hold/running/failed ラベルや /retry は廃止)。
// 起動トリガーは Bridge App (oc-bridge-for-signature-studio[bot]) が投稿した <!-- project-bridge:run --> / <!-- project-bridge:run:dead-worker-recovery --> / <!-- project-bridge:run:sendback --> / <!-- project-bridge:run:llm-sendback --> / <!-- project-bridge:run:retry --> / <!-- project-bridge:run:merge-conflict --> / <!-- project-bridge:run:unblocked-retry --> / <!-- project-bridge:run:ci-failure sha=<40hex> --> コメントのみ。
import { readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { BRIDGE_BOT_LOGIN, TRUSTED_OPERATOR_LOGINS, WORKER_BOT_LOGIN } from './harness-v2/constants.mjs';

export const BRIDGE_RUN_MARKER = '<!-- project-bridge:run -->';
export const BRIDGE_DEAD_WORKER_RECOVERY_MARKER = '<!-- project-bridge:run:dead-worker-recovery -->';
export const BRIDGE_SENDBACK_MARKER = '<!-- project-bridge:run:sendback -->';
export const BRIDGE_LLM_SENDBACK_MARKER = '<!-- project-bridge:run:llm-sendback -->';
export const BRIDGE_RETRY_MARKER = '<!-- project-bridge:run:retry -->';
export const BRIDGE_MERGE_CONFLICT_MARKER = '<!-- project-bridge:run:merge-conflict -->';
export const BRIDGE_UNBLOCKED_RETRY_MARKER = '<!-- project-bridge:run:unblocked-retry -->';
export const BRIDGE_CI_FAILURE_RE = /^<!-- project-bridge:run:ci-failure sha=([0-9a-f]{40}) -->$/i;

const maxBuffer = 256 * 1024 * 1024;
export const DEFAULT_GH_RETRY_DELAYS_MS = [2000, 4000, 8000, 15000, 30000, 45000, 60000];
const TRANSIENT_GH_ERROR_RE =
  /\b(?:HTTP\s+(?:499|50[0234])|(?:499|500|502|503|504)\s+(?:Bad Gateway|Service Unavailable|Gateway Timeout|Internal Server Error|Client Closed Request)|No server is currently available|Bad Gateway|Service Unavailable|Gateway Timeout|Internal Server Error|ECONNRESET|ETIMEDOUT|ECONNREFUSED|EAI_AGAIN|ENOTFOUND|EPIPE|connection reset|connection refused|socket hang up|TLS handshake timeout|i\/o timeout|unexpected EOF|unexpected end of JSON input|temporary failure|dial tcp|context deadline exceeded|EOF)\b|"status"\s*:\s*"?(?:499|50[0234])"?/i;

const defaultSyncSleep = (ms) => {
  if (ms > 0) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
};

const readErrStream = (v) => (Buffer.isBuffer(v) ? v.toString('utf8') : typeof v === 'string' ? v : '');

export function isTransientGhError(err) {
  if (!err) return false;
  const text = [readErrStream(err.stderr), readErrStream(err.stdout), String(err.message ?? ''), String(err.code ?? '')].join('\n');
  return TRANSIENT_GH_ERROR_RE.test(text);
}

export function execGhWithRetry(
  args,
  {
    execFn = execFileSync,
    sleepFn = defaultSyncSleep,
    retryDelaysMs = DEFAULT_GH_RETRY_DELAYS_MS,
    logFn = log,
    stderrWrite = (chunk) => process.stderr.write(chunk),
  } = {},
) {
  const maxAttempts = retryDelaysMs.length + 1;
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    try {
      return execFn('gh', args, { encoding: 'utf8', maxBuffer, stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (err) {
      const stderr = readErrStream(err?.stderr);
      if (isTransientGhError(err) && attempt < retryDelaysMs.length) {
        const delayMs = retryDelaysMs[attempt];
        logFn(`gh ${args[0] ?? ''} transient failure (attempt ${attempt + 1}/${maxAttempts}); retrying in ${delayMs}ms`);
        sleepFn(delayMs);
        continue;
      }
      if (stderr) stderrWrite(stderr);
      throw err;
    }
  }
  throw new Error('gh retry loop exhausted unexpectedly');
}

const gh = (...args) => execGhWithRetry(args);
const api = (path, jq) => JSON.parse(gh('api', path, ...(jq ? ['--jq', jq] : [])));
const names = (issue) => new Set((issue.labels ?? []).map((l) => l.name));
const log = (message) => process.stderr.write(`select: ${message}\n`);

export function computeTriggerSinceIso(createdAt, skewMs = 60_000) {
  if (typeof createdAt !== 'string' || !createdAt.trim()) return null;
  const ms = Date.parse(createdAt);
  if (Number.isNaN(ms)) return null;
  return new Date(Math.max(0, ms - skewMs)).toISOString();
}

export function parseTriggerComment(comment) {
  if (!comment || comment.user?.type !== 'Bot' || comment.user?.login !== BRIDGE_BOT_LOGIN) {
    return { ok: false, sendback: false };
  }
  const body = String(comment.body ?? '').trim();
  if (body === BRIDGE_RUN_MARKER || body === BRIDGE_DEAD_WORKER_RECOVERY_MARKER) {
    return { ok: true, sendback: false };
  }
  if (
    body === BRIDGE_SENDBACK_MARKER ||
    body === BRIDGE_LLM_SENDBACK_MARKER ||
    body === BRIDGE_RETRY_MARKER ||
    body === BRIDGE_MERGE_CONFLICT_MARKER ||
    body === BRIDGE_UNBLOCKED_RETRY_MARKER ||
    BRIDGE_CI_FAILURE_RE.test(body)
  ) {
    return { ok: true, sendback: true };
  }
  return { ok: false, sendback: false };
}

export function isTrustedIssueUser(user) {
  if (!user || typeof user.login !== 'string') return false;
  if (user.type === 'User') return TRUSTED_OPERATOR_LOGINS.has(user.login);
  return user.type === 'Bot' && user.login === WORKER_BOT_LOGIN;
}

export function isWorkerAgentPull(pr, repo, issueNumber) {
  if (!pr || String(pr.state ?? '').toLowerCase() !== 'open') return false;
  if (pr.user?.type !== 'Bot' || pr.user?.login !== WORKER_BOT_LOGIN) return false;
  const num = Number(issueNumber);
  if (!Number.isInteger(num) || num <= 0) return false;
  if (String(pr.head?.ref ?? '') !== `agent/issue-${num}`) return false;
  const repoLower = String(repo ?? '').trim().toLowerCase();
  const headRepo = String(pr.head?.repo?.full_name ?? '').trim().toLowerCase();
  const baseRepo = String(pr.base?.repo?.full_name ?? '').trim().toLowerCase();
  return Boolean(repoLower && headRepo === repoLower && baseRepo === repoLower);
}

export function isTriggerSuperseded(comments, triggerCommentId, { sendback = false } = {}) {
  if (typeof triggerCommentId !== 'number' || !Array.isArray(comments)) return false;
  for (const c of comments) {
    if (typeof c?.id !== 'number' || c.id <= triggerCommentId) continue;
    if (c.user?.type !== 'Bot') continue;
    const login = c.user?.login;
    const body = String(c.body ?? '').trim();
    if (login === BRIDGE_BOT_LOGIN) {
      const parsed = parseTriggerComment(c);
      // Plain `run` is rejected on open-PR issues (and serialized with sendback by agent-v2.yml concurrency), so it must not supersede a sendback trigger.
      if (parsed.ok && (!sendback || parsed.sendback)) {
        return true;
      }
    }
    if (login === WORKER_BOT_LOGIN && body.startsWith('<!-- harness-v2:status:in-progress')) {
      return true;
    }
  }
  return false;
}

export function reason(issue, { openBlockers, subIssues, openAgentPrs = 0, superseded = false, sendback = false }) {
  if (issue.pull_request) return 'PR である';
  if (issue.state !== 'open') return '閉じている';
  if (issue.type?.name !== 'Task') return `Issue の Type が Task でない(${issue.type?.name ?? '無し'})`;
  if (issue.user !== undefined && !isTrustedIssueUser(issue.user)) return '信頼済み作成者でない';
  if (subIssues > 0) return 'sub-issue を持つ(親)';
  if (openBlockers > 0) return `blocked by の open が ${openBlockers} 件ある`;
  if (superseded) return '後続の起動または実行で置き換え済み';
  if (!sendback && openAgentPrs > 0) return '既に open な agent PR がある';
  return '';
}

function readEventContext() {
  if (!process.env.GITHUB_EVENT_PATH) return { triggerCommentId: null, triggerSinceIso: null, sendback: false };
  const ev = JSON.parse(readFileSync(process.env.GITHUB_EVENT_PATH, 'utf8'));
  const trig = parseTriggerComment(ev?.comment);
  return {
    triggerCommentId: typeof ev?.comment?.id === 'number' ? ev.comment.id : null,
    triggerSinceIso: computeTriggerSinceIso(ev?.comment?.created_at),
    sendback: trig.sendback,
  };
}

function state(repo, n, ctx = {}) {
  const issue = api(`repos/${repo}/issues/${n}`, '{number, state, pull_request, type, user: (.user // null | if . == null then null else {login, type} end), labels: [.labels[]? | {name}]}');
  const sendback = Boolean(ctx.sendback);
  if (issue.pull_request || issue.state !== 'open' || issue.type?.name !== 'Task' || !isTrustedIssueUser(issue.user)) {
    return { issue, openBlockers: 0, subIssues: 0, openAgentPrs: 0, superseded: false, sendback };
  }
  const blocked = api(`repos/${repo}/issues/${n}/dependencies/blocked_by?per_page=100`, '[.[] | {number, state}]');
  const subs = api(`repos/${repo}/issues/${n}/sub_issues?per_page=100`, '[.[] | {number}]');
  const commentsPath = ctx.triggerSinceIso
    ? `repos/${repo}/issues/${n}/comments?since=${encodeURIComponent(ctx.triggerSinceIso)}&per_page=100`
    : `repos/${repo}/issues/${n}/comments?per_page=100`;
  const comments = ctx.triggerCommentId
    ? JSON.parse(gh('api', '--paginate', '--slurp', commentsPath)).flat()
    : [];
  const superseded = isTriggerSuperseded(comments, ctx.triggerCommentId, { sendback });
  let openAgentPrs = 0;
  if (!sendback) {
    const owner = String(repo).split('/')[0];
    const ref = `agent/issue-${n}`;
    const pulls = api(`repos/${repo}/pulls?state=open&head=${encodeURIComponent(`${owner}:${ref}`)}&per_page=10`);
    openAgentPrs = Array.isArray(pulls)
      ? pulls.filter((p) => isWorkerAgentPull(p, repo, n)).length
      : 0;
  }
  return { issue, openBlockers: blocked.filter((b) => b.state === 'open').length, subIssues: subs.length, openAgentPrs, superseded, sendback };
}

export function candidates(eventName, event) {
  if (eventName !== 'issue_comment' || event?.issue?.pull_request) {
    return { numbers: [], sendback: false };
  }
  const trigger = parseTriggerComment(event.comment);
  if (!trigger.ok) {
    log(`対象外のコメントのため起動しない(sender=${event.sender?.login ?? '(不明)'})`);
    return { numbers: [], sendback: false };
  }
  return { numbers: [event.issue.number], sendback: trigger.sendback };
}

function select(repo) {
  const event = JSON.parse(readFileSync(process.env.GITHUB_EVENT_PATH, 'utf8'));
  const { numbers, sendback } = candidates(process.env.GITHUB_EVENT_NAME, event);
  const ctx = {
    triggerCommentId: typeof event?.comment?.id === 'number' ? event.comment.id : null,
    triggerSinceIso: computeTriggerSinceIso(event?.comment?.created_at),
    sendback,
  };
  const targets = [];
  const labels = new Set();
  const issueLabels = {};
  for (const n of [...new Set(numbers)].sort((a, b) => a - b)) {
    const s = state(repo, n, ctx);
    const why = reason(s.issue, s);
    if (why) log(`#${n} は起動しない: ${why}`);
    else {
      targets.push(n);
      const mine = [...names(s.issue)].sort();
      mine.forEach((l) => labels.add(l));
      issueLabels[n] = mine.join(',');
    }
  }
  return { targets, sendback, labels: [...labels].sort().join(','), issue_labels: issueLabels };
}

function claim(repo, targets) {
  const ctx = readEventContext();
  const claimed = [];
  for (const n of targets) {
    const s = state(repo, n, ctx);
    const why = reason(s.issue, s);
    if (why) {
      log(`#${n} は起動しない: ${why}`);
      continue;
    }
    claimed.push(n);
    log(`#${n} を起動する`);
  }
  return { claimed };
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const repo = process.env.GH_REPO || process.env.GITHUB_REPOSITORY;
  const [mode, targets = '[]'] = process.argv.slice(2);
  if (mode === 'select') process.stdout.write(`${JSON.stringify(select(repo))}\n`);
  else if (mode === 'claim') process.stdout.write(`${JSON.stringify(claim(repo, JSON.parse(targets)))}\n`);
  else {
    process.stderr.write('usage: select-targets.mjs select | claim TARGETS\n');
    process.exit(2);
  }
}
