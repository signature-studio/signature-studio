#!/usr/bin/env node
// tools/harness/resolve-base-branch.mjs ISSUE_NUMBER [--json]
// Resolves PR base branch for a worker issue (main by default, or agent/issue-<P> when stacked on single open blocker PR).
import { execFileSync } from 'node:child_process';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { WORKER_BOT_LOGIN } from './constants.mjs';

const BASE_BRANCH_RE = /^(?:main|agent\/issue-[1-9][0-9]*)$/;
const maxBuffer = 64 * 1024 * 1024;

export function isValidBaseBranch(ref) {
  return typeof ref === 'string' && BASE_BRANCH_RE.test(ref);
}

export function isWorkerBotPullAuthor(pr) {
  return Boolean(
    pr?.user && typeof pr.user === 'object' && pr.user.type === 'Bot' && pr.user.login === WORKER_BOT_LOGIN,
  );
}

export function resolveBaseBranch({ issueNumber = null, repo = '', blockers = [], openPrs = [] } = {}) {
  const selfBranch =
    Number.isInteger(Number(issueNumber)) && Number(issueNumber) > 0 ? `agent/issue-${Number(issueNumber)}` : '';
  const openMap = new Map();
  for (const b of Array.isArray(blockers) ? blockers : []) {
    const num = Number(b?.number);
    if (String(b?.state ?? '').toLowerCase() !== 'open' || !Number.isInteger(num) || num <= 0) continue;
    openMap.set(num, b);
  }
  const openNums = [...openMap.keys()].sort((a, b) => a - b);
  if (openNums.length !== 1) {
    return {
      baseBranch: 'main',
      parentIssue: null,
      parentPr: null,
      reason:
        openNums.length === 0 ? 'no open blocked_by parent' : `multiple open blocked_by parents (${openNums.length})`,
    };
  }
  const parentIssue = openNums[0];
  const expectedHead = `agent/issue-${parentIssue}`;
  if (expectedHead === selfBranch) {
    return { baseBranch: 'main', parentIssue: null, parentPr: null, reason: 'self-referential blocker ignored' };
  }
  const repoLower = String(repo ?? '')
    .trim()
    .toLowerCase();
  const matches = (Array.isArray(openPrs) ? openPrs : []).filter((pr) => {
    if (String(pr?.state ?? '').toLowerCase() !== 'open' || pr?.draft === true) return false;
    if (!isWorkerBotPullAuthor(pr)) return false;
    if (String(pr?.head?.ref ?? '') !== expectedHead) return false;
    const headRepo = String(pr?.head?.repo?.full_name ?? '')
      .trim()
      .toLowerCase();
    const baseRepo = String(pr?.base?.repo?.full_name ?? '')
      .trim()
      .toLowerCase();
    return Boolean(headRepo && baseRepo && headRepo === baseRepo && (!repoLower || headRepo === repoLower));
  });
  if (matches.length !== 1) {
    return {
      baseBranch: 'main',
      parentIssue,
      parentPr: null,
      reason:
        matches.length === 0
          ? `parent #${parentIssue} has no open same-repo PR`
          : `ambiguous open PRs (${matches.length})`,
    };
  }
  return {
    baseBranch: expectedHead,
    parentIssue,
    parentPr: Number(matches[0].number) || null,
    reason: `stacked on single open blocker #${parentIssue} PR #${matches[0].number ?? '?'}`,
  };
}

function ghApiPaginated(endpoint) {
  const pages = JSON.parse(
    execFileSync('gh', ['api', '--paginate', '--slurp', endpoint], {
      encoding: 'utf8',
      maxBuffer,
      stdio: ['ignore', 'pipe', 'pipe'],
    }),
  );
  return Array.isArray(pages) ? pages.flatMap((p) => (Array.isArray(p) ? p : [])) : [];
}

function main(argv) {
  let issueRaw = '';
  let asJson = false;
  for (const arg of argv) {
    if (arg === '--json') asJson = true;
    else if (!issueRaw) issueRaw = arg;
    else {
      process.stderr.write('usage: resolve-base-branch.mjs ISSUE_NUMBER [--json]\n');
      return 2;
    }
  }
  if (!/^[1-9][0-9]*$/.test(issueRaw)) {
    process.stderr.write('usage: resolve-base-branch.mjs ISSUE_NUMBER [--json]\n');
    return 2;
  }
  const issueNumber = Number(issueRaw);
  const repo = process.env.GH_REPO || process.env.GITHUB_REPOSITORY || '';
  if (!/^[^/\s]+\/[^/\s]+$/.test(repo)) {
    process.stderr.write('resolve-base-branch: GH_REPO or GITHUB_REPOSITORY is required\n');
    return 2;
  }
  const blockers = ghApiPaginated(`repos/${repo}/issues/${issueNumber}/dependencies/blocked_by?per_page=100`);
  const probe = resolveBaseBranch({ issueNumber, repo, blockers, openPrs: [] });
  let result = probe;
  if (probe.parentIssue !== null) {
    const headQuery = `${encodeURIComponent(repo.split('/')[0])}:${encodeURIComponent(`agent/issue-${probe.parentIssue}`)}`;
    result = resolveBaseBranch({
      issueNumber,
      repo,
      blockers,
      openPrs: ghApiPaginated(`repos/${repo}/pulls?state=open&head=${headQuery}&per_page=10`),
    });
  }
  if (!isValidBaseBranch(result.baseBranch)) {
    process.stderr.write(`resolve-base-branch: invalid resolved base branch: ${result.baseBranch}\n`);
    return 1;
  }
  process.stdout.write(asJson ? `${JSON.stringify(result)}\n` : `${result.baseBranch}\n`);
  return 0;
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  try {
    process.exitCode = main(process.argv.slice(2));
  } catch (err) {
    process.stderr.write(`resolve-base-branch: ${err?.message ?? err}\n`);
    process.exitCode = 1;
  }
}
