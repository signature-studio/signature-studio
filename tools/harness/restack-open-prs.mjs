#!/usr/bin/env node
// tools/harness/restack-open-prs.mjs [BEFORE_SHA] [AFTER_SHA]
// Invoked on push: main to retarget stacked child agent/issue-* PRs ONLY when their exact parent branch
// is verified as merged into main and open PR pagination completes without truncation (fail-closed).
import { execFileSync } from 'node:child_process';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { WORKER_BOT_LOGIN } from './constants.mjs';

const AGENT_BRANCH_RE = /^agent\/issue-([1-9][0-9]*)$/;
const SHA_RE = /^[0-9a-f]{40}$/i;
const WORKER_BOT_SHORT = WORKER_BOT_LOGIN.replace(/\[bot\]$/i, '');
export const MAX_OPEN_PR_PAGES = 10;

const OPEN_PRS_QUERY =
  'query($owner:String!,$name:String!,$cursor:String){repository(owner:$owner,name:$name){pullRequests(states:OPEN,first:100,after:$cursor){pageInfo{hasNextPage endCursor} nodes{number isDraft baseRefName headRefName headRefOid author{__typename login}}}}}';

function gh(args) {
  return execFileSync('gh', args, { encoding: 'utf8', maxBuffer: 32 * 1024 * 1024 });
}

function isWorkerAuthor(pr) {
  if (pr?.user?.login) {
    return String(pr.user.login) === WORKER_BOT_LOGIN;
  }
  if (pr?.author) {
    const login = String(pr.author.login ?? '').replace(/\[bot\]$/i, '');
    if (pr.author.__typename && pr.author.__typename !== 'Bot') return false;
    return login === WORKER_BOT_SHORT;
  }
  return false;
}

export function findStackedChildPrs(openPrs = [], mergedBranches = new Set()) {
  if (!(mergedBranches instanceof Set) || mergedBranches.size === 0) return [];
  const out = [];
  for (const pr of openPrs ?? []) {
    if (!pr || pr.draft || pr.isDraft) continue;
    const headRef = String(pr.head?.ref ?? pr.headRefName ?? '');
    const baseRef = String(pr.base?.ref ?? pr.baseRefName ?? '');
    if (!isWorkerAuthor(pr)) continue;
    if (!AGENT_BRANCH_RE.test(headRef) || !AGENT_BRANCH_RE.test(baseRef)) continue;
    if (!mergedBranches.has(baseRef)) continue;
    out.push({ number: Number(pr.number), headRef, baseRef, headSha: String(pr.head?.sha ?? pr.headRefOid ?? '') });
  }
  return out;
}

export function fetchOpenPrsPaginated(repo, { execGh = gh, maxPages = MAX_OPEN_PR_PAGES } = {}) {
  const [owner, name] = String(repo ?? '').split('/');
  if (!owner || !name) {
    throw new Error(`invalid repository for open PR lookup: ${repo}`);
  }
  const nodes = [];
  let cursor = null;
  let truncated = false;
  let truncationReason = '';
  const limit = Math.max(1, Number(maxPages) || MAX_OPEN_PR_PAGES);

  for (let page = 0; page < limit; page += 1) {
    const args = ['api', 'graphql', '-f', `owner=${owner}`, '-f', `name=${name}`, '-f', `query=${OPEN_PRS_QUERY}`];
    if (cursor) args.push('-f', `cursor=${cursor}`);
    let raw;
    try {
      raw = execGh(args);
    } catch (err) {
      if (page > 0) {
        truncated = true;
        truncationReason = `graphql-error-page-${page + 1}`;
        process.stderr.write(
          `restack-open-prs: GraphQL error on page ${page + 1} (${String(err?.message ?? err).slice(0, 200)}); failing closed and skipping retargeting\n`,
        );
        break;
      }
      throw err;
    }
    const parsed = JSON.parse(raw);
    if (Array.isArray(parsed?.errors) && parsed.errors.length > 0) {
      const msg = parsed.errors.map((e) => e?.message ?? String(e)).join('; ');
      if (page === 0 && !parsed?.data?.repository?.pullRequests) {
        throw new Error(`openPrs GraphQL error: ${msg}`);
      }
      truncated = true;
      truncationReason = `graphql-partial-error-page-${page + 1}`;
      process.stderr.write(
        `restack-open-prs: GraphQL partial error on page ${page + 1} (${msg}); failing closed and skipping retargeting\n`,
      );
      break;
    }
    const conn = parsed?.data?.repository?.pullRequests;
    if (!conn || !Array.isArray(conn.nodes)) {
      truncated = true;
      truncationReason = `missing-connection-page-${page + 1}`;
      process.stderr.write(
        `restack-open-prs: open PR pagination missing pullRequests connection on page ${page + 1}; failing closed and skipping retargeting\n`,
      );
      break;
    }
    nodes.push(...conn.nodes);
    if (!conn.pageInfo?.hasNextPage) break;
    if (!conn.pageInfo?.endCursor) {
      truncated = true;
      truncationReason = `missing-end-cursor-page-${page + 1}`;
      process.stderr.write(
        `restack-open-prs: open PR pagination missing endCursor on page ${page + 1} (${nodes.length} PRs fetched); failing closed and skipping retargeting\n`,
      );
      break;
    }
    if (page === limit - 1) {
      truncated = true;
      truncationReason = `pagination-cap-reached-${limit}`;
      process.stderr.write(
        `restack-open-prs: open PR pagination cap reached at page ${page + 1} (${nodes.length} PRs fetched); failing closed and skipping retargeting\n`,
      );
      break;
    }
    cursor = conn.pageInfo.endCursor;
  }
  return { nodes, truncated, truncationReason };
}

export function collectMergedAgentBranches({
  repo = '',
  beforeSha = '',
  afterSha = '',
  execGh = gh,
  execGit = null,
} = {}) {
  const mergedBranches = new Set();
  if (!SHA_RE.test(beforeSha) || !SHA_RE.test(afterSha)) return mergedBranches;
  const runGit =
    execGit ??
    ((args) =>
      execFileSync('git', args, {
        encoding: 'utf8',
        maxBuffer: 16 * 1024 * 1024,
      }));
  try {
    const log = runGit(['log', '--format=%H%x1f%s', `${beforeSha}..${afterSha}`]);
    for (const line of log.split('\n').filter(Boolean)) {
      const [sha, subject = ''] = line.split('\x1f');
      for (const m of subject.matchAll(/Merge pull request #(\d+) from [^/\s]+\/(agent\/issue-[1-9][0-9]*)/g)) {
        mergedBranches.add(m[2]);
      }
      if (repo && SHA_RE.test(sha)) {
        try {
          const associated = JSON.parse(execGh(['api', `repos/${repo}/commits/${sha}/pulls`]));
          if (Array.isArray(associated)) {
            for (const p of associated) {
              const ref = String(p?.head?.ref ?? '');
              if (p?.merged_at && AGENT_BRANCH_RE.test(ref)) mergedBranches.add(ref);
            }
          }
        } catch {
          /* continue with remaining commits */
        }
      }
    }
  } catch (err) {
    process.stderr.write(
      `restack-open-prs: unable to inspect ${beforeSha}..${afterSha} (fail-closed): ${err?.message ?? err}\n`,
    );
    return new Set();
  }
  return mergedBranches;
}

export function runRestack({
  repo = '',
  beforeSha = '',
  afterSha = '',
  execGh = gh,
  execGit = null,
  maxPages = MAX_OPEN_PR_PAGES,
} = {}) {
  const mergedBranches = collectMergedAgentBranches({ repo, beforeSha, afterSha, execGh, execGit });
  if (mergedBranches.size === 0) {
    return { retargeted: [], skipped: 'no-merged-agent-parents' };
  }
  const { nodes, truncated, truncationReason } = fetchOpenPrsPaginated(repo, { execGh, maxPages });
  if (truncated) {
    return { retargeted: [], skipped: 'open-prs-truncated', reason: truncationReason };
  }
  const targets = findStackedChildPrs(nodes, mergedBranches);
  const results = [];
  for (const t of targets) {
    try {
      execGh(['api', '-X', 'PATCH', `repos/${repo}/pulls/${t.number}`, '-f', 'base=main']);
      try {
        execGh([
          'api',
          '-X',
          'PUT',
          `repos/${repo}/pulls/${t.number}/update-branch`,
          '-f',
          `expected_head_sha=${t.headSha}`,
        ]);
        results.push({ pr: t.number, status: 'retargeted-and-updated' });
      } catch (err) {
        results.push({ pr: t.number, status: 'retargeted-conflict', error: String(err?.message ?? err).slice(0, 200) });
      }
    } catch (err) {
      results.push({ pr: t.number, status: 'retarget-failed', error: String(err?.message ?? err).slice(0, 200) });
    }
  }
  return { retargeted: results };
}

function main(argv) {
  const [beforeSha = '', afterSha = ''] = argv;
  const repo = process.env.GH_REPO || process.env.GITHUB_REPOSITORY || '';
  if (!repo) {
    process.stderr.write('restack-open-prs: GH_REPO or GITHUB_REPOSITORY required\n');
    return 2;
  }
  const out = runRestack({ repo, beforeSha, afterSha });
  process.stdout.write(`${JSON.stringify(out, null, 2)}\n`);
  return 0;
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  try {
    process.exitCode = main(process.argv.slice(2));
  } catch (err) {
    process.stderr.write(`restack-open-prs: ${err?.message ?? err}\n`);
    process.exitCode = 1;
  }
}
