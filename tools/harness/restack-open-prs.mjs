#!/usr/bin/env node
// tools/harness/restack-open-prs.mjs [BEFORE_SHA] [AFTER_SHA]
// Invoked on push: main to retarget stacked child agent/issue-* PRs ONLY when their exact parent branch
// is verified as merged into main (fail-closed: an empty mergedBranches set produces zero targets).
import { execFileSync } from 'node:child_process';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { WORKER_BOT_LOGIN } from './constants.mjs';

const AGENT_BRANCH_RE = /^agent\/issue-([1-9][0-9]*)$/;
const SHA_RE = /^[0-9a-f]{40}$/i;

function gh(args) {
  return execFileSync('gh', args, { encoding: 'utf8', maxBuffer: 32 * 1024 * 1024 });
}

export function findStackedChildPrs(openPrs = [], mergedBranches = new Set()) {
  if (!(mergedBranches instanceof Set) || mergedBranches.size === 0) return [];
  const out = [];
  for (const pr of openPrs ?? []) {
    if (!pr || pr.draft) continue;
    const headRef = String(pr.head?.ref ?? pr.headRefName ?? '');
    const baseRef = String(pr.base?.ref ?? pr.baseRefName ?? '');
    const author = String(pr.user?.login ?? pr.author?.login ?? '');
    if (author !== WORKER_BOT_LOGIN) continue;
    if (!AGENT_BRANCH_RE.test(headRef) || !AGENT_BRANCH_RE.test(baseRef)) continue;
    if (!mergedBranches.has(baseRef)) continue;
    out.push({ number: Number(pr.number), headRef, baseRef, headSha: String(pr.head?.sha ?? pr.headRefOid ?? '') });
  }
  return out;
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

function main(argv) {
  const [beforeSha = '', afterSha = ''] = argv;
  const repo = process.env.GH_REPO || process.env.GITHUB_REPOSITORY || '';
  if (!repo) {
    process.stderr.write('restack-open-prs: GH_REPO or GITHUB_REPOSITORY required\n');
    return 2;
  }
  const mergedBranches = collectMergedAgentBranches({ repo, beforeSha, afterSha });
  if (mergedBranches.size === 0) {
    process.stdout.write(`${JSON.stringify({ retargeted: [], skipped: 'no-merged-agent-parents' }, null, 2)}\n`);
    return 0;
  }
  const openPrs = JSON.parse(gh(['api', `repos/${repo}/pulls?state=open&per_page=100`]));
  const targets = findStackedChildPrs(openPrs, mergedBranches);
  const results = [];
  for (const t of targets) {
    try {
      gh(['api', '-X', 'PATCH', `repos/${repo}/pulls/${t.number}`, '-f', 'base=main']);
      try {
        gh([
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
  process.stdout.write(`${JSON.stringify({ retargeted: results }, null, 2)}\n`);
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
