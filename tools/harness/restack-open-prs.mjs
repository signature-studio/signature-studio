#!/usr/bin/env node
// tools/harness/restack-open-prs.mjs [BEFORE_SHA] [AFTER_SHA]
// Invoked on push: main to retarget stacked child agent/issue-* PRs whose parent branch merged into main,
// and attempt clean GitHub branch updates.
import { execFileSync } from 'node:child_process';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { WORKER_BOT_LOGIN } from './constants.mjs';

const AGENT_BRANCH_RE = /^agent\/issue-([1-9][0-9]*)$/;

function gh(args) {
  return execFileSync('gh', args, { encoding: 'utf8', maxBuffer: 32 * 1024 * 1024 });
}

export function findStackedChildPrs(openPrs = [], mergedBranches = new Set()) {
  const out = [];
  for (const pr of openPrs ?? []) {
    if (!pr || pr.draft) continue;
    const headRef = String(pr.head?.ref ?? pr.headRefName ?? '');
    const baseRef = String(pr.base?.ref ?? pr.baseRefName ?? '');
    const author = String(pr.user?.login ?? pr.author?.login ?? '');
    if (author !== WORKER_BOT_LOGIN) continue;
    if (!AGENT_BRANCH_RE.test(headRef) || !AGENT_BRANCH_RE.test(baseRef)) continue;
    if (mergedBranches.size > 0 && !mergedBranches.has(baseRef)) continue;
    out.push({ number: Number(pr.number), headRef, baseRef, headSha: String(pr.head?.sha ?? pr.headRefOid ?? '') });
  }
  return out;
}

function main(argv) {
  const [beforeSha = '', afterSha = ''] = argv;
  const repo = process.env.GH_REPO || process.env.GITHUB_REPOSITORY || '';
  if (!repo) {
    process.stderr.write('restack-open-prs: GH_REPO or GITHUB_REPOSITORY required\n');
    return 2;
  }
  const mergedBranches = new Set();
  if (/^[0-9a-f]{40}$/i.test(beforeSha) && /^[0-9a-f]{40}$/i.test(afterSha)) {
    try {
      const log = execFileSync('git', ['log', '--format=%s', `${beforeSha}..${afterSha}`], { encoding: 'utf8' });
      for (const m of log.matchAll(/Merge pull request #(\d+) from [^/\s]+\/(agent\/issue-[1-9][0-9]*)/g)) {
        mergedBranches.add(m[2]);
      }
    } catch {
      /* fall through to checking closed merged parent PRs */
    }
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
