#!/usr/bin/env node
// tools/harness-v2/restack-open-prs.mjs [BEFORE_SHA] [AFTER_SHA]
// Invoked on push: main (via oc-worker App token) to retarget and update-branch ONLY true stacked
// child agent/issue-* PRs whose parent branch just merged into main. Never spams unrelated parallel PRs.
import { execFileSync } from 'node:child_process';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ZERO_SHA = '0000000000000000000000000000000000000000';
const SHA_RE = /^[0-9a-f]{40}$/i;
const RETARGET_CLOCK_SKEW_MS = 60 * 1000;
const RETARGET_WINDOW_MS = 30 * 60 * 1000;

const OPEN_PRS_QUERY = `query($owner: String!, $name: String!, $cursor: String) {
  repository(owner: $owner, name: $name) {
    pullRequests(states: OPEN, first: 50, after: $cursor) {
      pageInfo { hasNextPage endCursor }
      nodes {
        number
        isDraft
        baseRefName
        headRefName
        headRefOid
        headRepository { nameWithOwner }
        baseRepository { nameWithOwner }
        mergeQueueEntry { id }
        timelineItems(last: 10, itemTypes: [AUTOMATIC_BASE_CHANGE_SUCCEEDED_EVENT, BASE_REF_CHANGED_EVENT]) {
          nodes {
            __typename
            ... on AutomaticBaseChangeSucceededEvent { oldBase newBase createdAt }
            ... on BaseRefChangedEvent { previousRefName currentRefName createdAt }
          }
        }
      }
    }
  }
}`;

export function extractMergedParentBranches(closedPrs = [], pushedShas = new Set()) {
  const parents = new Map();
  for (const pr of closedPrs) {
    if (!pr?.merged_at) continue;
    if (String(pr.base?.ref ?? '') !== 'main') continue;
    const mergeSha = String(pr.merge_commit_sha ?? '');
    if (!mergeSha || !pushedShas.has(mergeSha)) continue;
    const headRef = String(pr.head?.ref ?? '');
    if (!headRef || headRef === 'main') continue;
    const mergedAtMs = Date.parse(String(pr.merged_at));
    if (!Number.isFinite(mergedAtMs)) continue;
    const prev = parents.get(headRef);
    if (!prev || mergedAtMs >= prev.mergedAtMs) {
      parents.set(headRef, { number: Number(pr.number), mergedAtMs });
    }
  }
  return parents;
}

export function selectRestackTargets({ repo = '', mergedParents = new Map(), openPrs = [] } = {}) {
  if (!(mergedParents instanceof Map) || mergedParents.size === 0) return [];
  const targets = [];
  for (const pr of openPrs) {
    if (!pr || pr.isDraft) continue;
    if (pr.mergeQueueEntry != null) continue;
    const headRef = String(pr.headRefName ?? '');
    if (!headRef.startsWith('agent/issue-')) continue;
    const headRepo = String(pr.headRepository?.nameWithOwner ?? '');
    const baseRepo = String(pr.baseRepository?.nameWithOwner ?? '');
    if (!headRepo || headRepo !== baseRepo || (repo && headRepo !== repo)) continue;
    const headSha = String(pr.headRefOid ?? '');
    if (!SHA_RE.test(headSha)) continue;

    const baseRef = String(pr.baseRefName ?? '');
    if (baseRef !== 'main' && mergedParents.has(baseRef)) {
      const parent = mergedParents.get(baseRef);
      targets.push({
        number: Number(pr.number),
        headRef,
        headSha,
        parentBranch: baseRef,
        parentNumber: parent.number,
        needsRetarget: true,
        reason: `still targeting merged parent branch ${baseRef}`,
      });
      continue;
    }

    if (baseRef !== 'main') continue;
    const events = pr.timelineItems?.nodes ?? [];
    for (let i = events.length - 1; i >= 0; i--) {
      const ev = events[i];
      if (!ev) continue;
      const type = String(ev.__typename ?? '');
      let oldBase = '';
      let newBase = '';
      if (type === 'AutomaticBaseChangeSucceededEvent') {
        oldBase = String(ev.oldBase ?? '');
        newBase = String(ev.newBase ?? '');
      } else if (type === 'BaseRefChangedEvent') {
        oldBase = String(ev.previousRefName ?? '');
        newBase = String(ev.currentRefName ?? '');
      } else {
        continue;
      }
      if (newBase !== 'main' || !oldBase || !mergedParents.has(oldBase)) continue;
      const parent = mergedParents.get(oldBase);
      const evMs = Date.parse(String(ev.createdAt ?? ''));
      if (!Number.isFinite(evMs)) continue;
      if (evMs < parent.mergedAtMs - RETARGET_CLOCK_SKEW_MS || evMs > parent.mergedAtMs + RETARGET_WINDOW_MS) {
        continue;
      }
      targets.push({
        number: Number(pr.number),
        headRef,
        headSha,
        parentBranch: oldBase,
        parentNumber: parent.number,
        needsRetarget: false,
        reason: `retargeted from merged parent ${oldBase} via ${type}`,
      });
      break;
    }
  }
  return targets;
}

function gh(args) {
  return execFileSync('gh', args, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
}

function ghApiJson(path) {
  return JSON.parse(gh(['api', path]));
}

function fetchPushedShas(repo, beforeSha, afterSha) {
  const shas = new Set();
  if (SHA_RE.test(afterSha)) shas.add(afterSha);
  if (SHA_RE.test(beforeSha) && beforeSha !== ZERO_SHA && SHA_RE.test(afterSha) && beforeSha !== afterSha) {
    const cmp = ghApiJson(`repos/${repo}/compare/${beforeSha}...${afterSha}`);
    const commits = Array.isArray(cmp?.commits) ? cmp.commits : [];
    if (Number.isInteger(cmp?.total_commits) && cmp.total_commits > commits.length) {
      throw new Error(`compare ${beforeSha}...${afterSha} truncated (${commits.length}/${cmp.total_commits} commits)`);
    }
    for (const c of commits) {
      if (c?.sha && SHA_RE.test(String(c.sha))) shas.add(String(c.sha));
    }
  }
  return shas;
}

function fetchOpenPrsGraphql(repo) {
  const [owner, name] = String(repo).split('/');
  if (!owner || !name) throw new Error(`invalid GH_REPO: ${repo}`);
  const nodes = [];
  let cursor = null;
  for (let page = 0; page < 10; page++) {
    const args = ['api', 'graphql', '-F', `owner=${owner}`, '-F', `name=${name}`, '-f', `query=${OPEN_PRS_QUERY}`];
    if (cursor) args.push('-F', `cursor=${cursor}`);
    const data = JSON.parse(gh(args));
    const conn = data?.data?.repository?.pullRequests;
    if (!conn) break;
    nodes.push(...(conn.nodes ?? []));
    if (!conn.pageInfo?.hasNextPage || !conn.pageInfo?.endCursor) break;
    cursor = conn.pageInfo.endCursor;
  }
  return nodes;
}

export function applyRestackTargets(repo, targets, execGh = gh) {
  const results = [];
  for (const t of targets) {
    let retargeted = false;
    let phase = 'retarget';
    try {
      if (t.needsRetarget) {
        execGh(['api', '-X', 'PATCH', `repos/${repo}/pulls/${t.number}`, '-f', 'base=main']);
        retargeted = true;
      }
      phase = 'update-branch';
      execGh([
        'api',
        '-X',
        'PUT',
        `repos/${repo}/pulls/${t.number}/update-branch`,
        '-f',
        `expected_head_sha=${t.headSha}`,
      ]);
      results.push({ number: t.number, headRef: t.headRef, parentBranch: t.parentBranch, retargeted, status: 'updated' });
    } catch (err) {
      const msg = String(err?.stderr ?? err?.message ?? err).trim().slice(0, 300);
      // On a Case A update-branch 422 merge conflict, base is retargeted to main and the PR remains
      // unmergeable until a conflict-resolution push fires pull_request: synchronize and re-evaluates gates.
      const status = phase === 'update-branch' && /merge conflict|422/i.test(msg) ? 'conflict-or-skipped' : 'error';
      results.push({ number: t.number, headRef: t.headRef, parentBranch: t.parentBranch, retargeted, status, error: msg });
    }
  }
  return results;
}

export function restackExitCode(results = []) {
  return results.some((r) => r?.status === 'error') ? 1 : 0;
}

function main(argv) {
  const [beforeSha = '', afterSha = ''] = argv;
  const repo = process.env.GH_REPO || process.env.GITHUB_REPOSITORY;
  if (!repo || !SHA_RE.test(afterSha)) {
    process.stderr.write('usage: restack-open-prs.mjs [BEFORE_SHA] AFTER_SHA (requires GH_REPO or GITHUB_REPOSITORY)\n');
    return 2;
  }
  const pushedShas = fetchPushedShas(repo, beforeSha, afterSha);
  const closedPrs = ghApiJson(`repos/${repo}/pulls?state=closed&base=main&sort=updated&direction=desc&per_page=100`);
  const mergedParents = extractMergedParentBranches(Array.isArray(closedPrs) ? closedPrs : [], pushedShas);
  if (mergedParents.size === 0) {
    console.log(JSON.stringify({ mergedParents: [], targets: [], results: [] }));
    return 0;
  }
  const openPrs = fetchOpenPrsGraphql(repo);
  const targets = selectRestackTargets({ repo, mergedParents, openPrs });
  const results = applyRestackTargets(repo, targets);
  console.log(
    JSON.stringify(
      {
        mergedParents: [...mergedParents.entries()].map(([branch, info]) => ({ branch, ...info })),
        targets,
        results,
      },
      null,
      2,
    ),
  );
  return restackExitCode(results);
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
